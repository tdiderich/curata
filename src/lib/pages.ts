import yaml from "js-yaml";
import { track } from "@/lib/analytics";
import { createHash } from "crypto";
import { db } from "./db";
import type { Prisma } from "@/generated/prisma/client";
import { ensureComponentIds } from "./component-ids";
import { hasDashboardBlock, contextHeader } from "./glance-prompts";
import type { GlanceContext } from "./glance-prompts";
import { listPagesWhere, defaultPageVisibility } from "./access";
import { logAudit } from "./audit";
import { getEntitlements } from "./entitlements";
import { estimateTokens } from "./tokens";
import { pruneVersions } from "./version-retention";
import { extractSalientTerms } from "./salient-terms";
import { extractDeclaredPageType } from "./required-components";
import { makeApprovalRuleResolver, makeTrustModeResolver, resolveEffectiveTrustMode } from "./approval";
import { verifyAllEdgesForPage } from "./concepts";
import { syncPageScan } from "./scan";
import type { TrustMode } from "./approval";
import { actorDisplayName, isServiceUserId } from "./trusted-header";

/// npm dist-tag style read channel: "latest" is the current behavior (newest
/// version); "trusted" resolves to the version a human pinned via
/// markTrusted, falling back to latest (labeled untrusted) when nothing has
/// been marked yet. Every function below defaults to "latest" so existing
/// callers (web UI, export, public pages) are byte-identical unless they
/// opt in — only the MCP surface defaults its own calls to "trusted".
export type Channel = "trusted" | "latest";

export interface ChannelLabel {
  /** Is the served content the trusted version? */
  trusted: boolean;
  /** Is there a trusted pointer that the latest version has moved past? */
  trustedBehind: boolean;
}

/// Given a page's trust pointer and its latest version id, decide which
/// version id should be served for the requested channel and how to label
/// the result. Shared by every read path so the trust semantics can't drift
/// between read_page / list_pages / search_pages or the two MCP transports.
function resolveChannel(
  trustedVersionId: string | null,
  latestVersionId: string,
  channel: Channel,
  trustMode: TrustMode = "auto"
): { versionId: string; label: ChannelLabel } {
  if (trustMode === "auto") {
    return { versionId: latestVersionId, label: { trusted: true, trustedBehind: false } };
  }

  const hasTrusted = !!trustedVersionId;
  const trustedIsLatest = hasTrusted && trustedVersionId === latestVersionId;
  const trustedBehind = hasTrusted && !trustedIsLatest;

  if (channel === "trusted" && hasTrusted) {
    return { versionId: trustedVersionId as string, label: { trusted: true, trustedBehind } };
  }
  return { versionId: latestVersionId, label: { trusted: trustedIsLatest, trustedBehind } };
}

/// Whether the read-path trust banner should render for this page. Seeded
/// pages are system content, not a knowledge claim a human made, so the
/// banner is suppressed entirely — matching getReviewCandidates' exclusion.
export function shouldShowTrustBanner(seeded: boolean | null | undefined, trustMode: TrustMode = "auto"): boolean {
  if (seeded) return false;
  if (trustMode === "auto") return false;
  return true;
}

/// Who approved a page's trusted version, and when: the newest page.trust
/// audit entry for the slug. Null when no entry exists (trust set before the
/// audit log, or the page was renamed since).
export async function getTrustStamp(
  orgId: string,
  slug: string
): Promise<{ at: string; by: string | null } | null> {
  const entry = await db.auditLog.findFirst({
    where: { orgId, action: "page.trust", resourceType: "page", resourceId: slug },
    orderBy: { createdAt: "desc" },
    select: { actorId: true, createdAt: true },
  });
  if (!entry) return null;
  let by: string | null = null;
  if (entry.actorId === "agent") by = "an agent";
  else if (entry.actorId && entry.actorId !== "default") {
    const member = await db.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId: entry.actorId } },
      select: { email: true },
    });
    by = trustActorLabel(member?.email ?? entry.actorId);
  }
  return { at: entry.createdAt.toISOString(), by };
}

/// Short display name for an approver: the local part of an email, or the
/// raw id when it isn't one (opaque provider ids are cut to stay chip-sized).
export function trustActorLabel(identity: string): string {
  if (isServiceUserId(identity)) return actorDisplayName(identity);
  const at = identity.indexOf("@");
  if (at > 0) return identity.slice(0, at);
  return identity.length > 24 ? `${identity.slice(0, 24)}…` : identity;
}

export interface PageMeta {
  slug: string;
  title: string;
  annotationCount: number;
  pendingAnnotationCount: number;
  viewCount: number;
  updatedAt: Date;
  lastActivity: Date;
  lastEditedBy: string;
  folderId: string | null;
  visibility: string;
  snippet: string;
  createdBy: string;
  sortOrder: number | null;
  pinned: boolean;
  status: string;
  freshness: "fresh" | "due" | "overdue" | null;
  staleReason: string | null;
  trusted: boolean;
  trustedBehind: boolean;
}

/// Bump view stats without touching updatedAt. Prisma's @updatedAt fires on
/// every update, so a normal increment would make "recently updated" mean
/// "recently looked at" — raw SQL keeps the content clock honest.
export async function bumpViewCount(pageId: string): Promise<void> {
  await db.$executeRaw`UPDATE pages SET view_count = view_count + 1, last_viewed_at = now() WHERE id = ${pageId}`;
}

export interface AnnotationRow {
  id: string;
  text: string;
  author: string;
  section: string | null;
  target: string | null;
  kind: string;
  replacement: string | null;
  status: string;
  source: string;
  slide: string | null;
  visibility: string | null;
  createdAt: Date;
}

export async function listPages(
  orgId: string,
  userId?: string,
  channel: Channel = "latest"
): Promise<PageMeta[]> {
  const where = listPagesWhere(orgId, userId ?? null);

  const pages = await db.page.findMany({
    where,
    include: {
      _count: {
        select: {
          annotations: true,
          // Pending = anything a human hasn't dispositioned yet.
        },
      },
      annotations: {
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, status: true },
      },
      versions: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { id: true, jsonContent: true, createdBy: true },
      },
    },
    orderBy: [
      { sortOrder: { sort: "asc", nulls: "last" } },
      { title: "asc" },
    ],
  });

  // Batch-resolve the trusted version's content for any page whose trust
  // pointer has fallen behind latest — avoids an N+1 query per page.
  const overrideIds = channel === "trusted"
    ? pages
        .filter((p) => p.trustedVersionId && p.versions[0] && p.trustedVersionId !== p.versions[0].id)
        .map((p) => p.trustedVersionId as string)
    : [];
  const overrides = overrideIds.length > 0
    ? await db.pageVersion.findMany({
        where: { id: { in: overrideIds } },
        select: { id: true, pageId: true, jsonContent: true, createdBy: true },
      })
    : [];
  const overrideByPageId = new Map(overrides.map((v) => [v.pageId, v]));

  // Batch-resolve each page's effective trust mode (page > folder ancestry >
  // org > default "auto") the same way getReviewCandidates does — one folder
  // query, one org query, for the whole page list rather than per page.
  const [trustFolders, trustOrg] = await Promise.all([
    db.folder.findMany({ where: { orgId }, select: { id: true, parentId: true, name: true, rules: true } }),
    db.organization.findUnique({ where: { id: orgId }, select: { rules: true } }),
  ]);
  const resolveTrust = makeTrustModeResolver(trustFolders, trustOrg?.rules);

  const mapped = pages.map((p) => {
    const latestAnnotation = p.annotations[0]?.createdAt;
    const lastActivity = latestAnnotation && latestAnnotation > p.updatedAt
      ? latestAnnotation
      : p.updatedAt;
    const pendingAnnotationCount = p.annotations.filter(
      (a) => a.status !== "incorporated" && a.status !== "ignored"
    ).length;

    const latestVersion = p.versions[0];
    const override = overrideByPageId.get(p.id);
    const servedVersion = override ?? latestVersion;

    let snippet = p.title;
    if (servedVersion?.jsonContent) {
      const json = servedVersion.jsonContent as Record<string, unknown>;
      const raw = (json.subtitle as string) || (json.description as string) || "";
      if (raw) {
        snippet = raw.length > 120 ? raw.slice(0, 117) + "..." : raw;
      }
    }

    const [freshness, staleReason] = staleness(
      servedVersion?.jsonContent as Record<string, unknown> | null,
      p.updatedAt,
      p.lastViewedAt
    );

    const trustMode = resolveTrust(p.folderId, p.rules);
    const { label } = resolveChannel(p.trustedVersionId, latestVersion?.id ?? "", channel, trustMode);

    return {
      slug: p.slug,
      title: p.title,
      annotationCount: p._count.annotations,
      pendingAnnotationCount,
      viewCount: p.viewCount,
      updatedAt: p.updatedAt,
      lastActivity,
      lastEditedBy: servedVersion?.createdBy ?? p.createdBy,
      folderId: p.folderId,
      visibility: p.visibility,
      snippet,
      createdBy: p.createdBy,
      sortOrder: p.sortOrder,
      pinned: p.pinned,
      status: p.status,
      freshness,
      staleReason,
      trusted: label.trusted,
      trustedBehind: label.trustedBehind,
    };
  });

  return mapped;
}

/// True when the page content contains a task tree with unfinished nodes —
/// the signal that a "plan" page claims ongoing work.
function hasOpenTasks(json: Record<string, unknown> | null): boolean {
  if (!json) return false;
  let open = false;
  function walkNodes(nodes: unknown) {
    if (!Array.isArray(nodes) || open) return;
    for (const n of nodes as Record<string, unknown>[]) {
      const st = (n.status as string) ?? "default";
      if (st !== "completed") {
        open = true;
        return;
      }
      walkNodes(n.children);
    }
  }
  function walkComponents(comps: unknown) {
    if (!Array.isArray(comps) || open) return;
    for (const c of comps as Record<string, unknown>[]) {
      if (c.type === "tree") walkNodes(c.nodes);
      walkComponents(c.components);
      if (Array.isArray(c.tabs)) {
        for (const t of c.tabs as Record<string, unknown>[]) walkComponents(t.components);
      }
    }
  }
  walkComponents(json.components);
  return open;
}

const DAY_MS = 86400000;

/// Staleness signal: explicit freshness metadata wins; otherwise cheap
/// passive heuristics. Returns [state, human-readable reason]. These are
/// hints for the dashboard and seed data for the cleanup audit — they never
/// auto-flag anything.
function staleness(
  json: Record<string, unknown> | null,
  updatedAt: Date,
  lastViewedAt: Date | null
): ["fresh" | "due" | "overdue" | null, string | null] {
  const explicit = freshnessStatus(json, updatedAt);
  if (explicit) {
    return [
      explicit,
      explicit === "fresh" ? null : "past its review cadence",
    ];
  }
  const contentAgeDays = (Date.now() - updatedAt.getTime()) / DAY_MS;
  if (contentAgeDays > 60 && hasOpenTasks(json)) {
    return ["overdue", "open tasks but no content change in 60+ days"];
  }
  // Only trust the view signal once we have one — lastViewedAt ships null
  // for every page that predates the column.
  if (lastViewedAt && (Date.now() - lastViewedAt.getTime()) / DAY_MS > 60) {
    return ["due", "no views in 60+ days"];
  }
  return [null, null];
}

/// Freshness from the page's kazam metadata when present: `freshness.review_every`
/// (weekly/monthly/quarterly/yearly or Nd/Nw/Nm/Ny) measured against the page's
/// last content update. Pages without freshness metadata return null — no badge.
function freshnessStatus(
  json: Record<string, unknown> | null,
  updatedAt: Date
): "fresh" | "due" | "overdue" | null {
  const f = json?.freshness as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object") return null;
  const cadence = f.review_every as string | undefined;
  if (!cadence) return null;

  const cadenceMap: Record<string, number> = {
    weekly: 7, monthly: 30, quarterly: 90, yearly: 365, annually: 365,
  };
  let days = cadenceMap[cadence];
  if (!days) {
    const m = cadence.match(/^(\d+)(d|w|m|y)$/);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    days = m[2] === "d" ? n : m[2] === "w" ? n * 7 : m[2] === "m" ? n * 30 : n * 365;
  }

  const base = typeof f.updated === "string" ? new Date(f.updated) : updatedAt;
  const elapsed = (Date.now() - base.getTime()) / 86400000;
  if (elapsed > days) return "overdue";
  if (elapsed > days * 0.8) return "due";
  return "fresh";
}

export async function readPageYaml(
  orgId: string,
  slug: string,
  channel: Channel = "latest"
): Promise<{ yaml: string; contentHash: string } & ChannelLabel | null> {
  const page = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
    include: {
      versions: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });

  if (!page || page.versions.length === 0) return null;

  const latest = page.versions[0];
  const { mode: trustMode } = await resolveEffectiveTrustMode(orgId, page.folderId, page.rules);
  const { versionId, label } = resolveChannel(page.trustedVersionId, latest.id, channel, trustMode);

  let v = latest;
  if (versionId !== latest.id) {
    const trustedRow = await db.pageVersion.findUnique({ where: { id: versionId } });
    if (trustedRow) {
      v = trustedRow;
    } else {
      v = latest;
      label.trusted = false;
    }
  }

  return { yaml: v.yamlContent, contentHash: v.contentHash, ...label };
}

export async function readPage(
  orgId: string,
  slug: string,
  channel: Channel = "latest"
): Promise<{ json: Record<string, unknown>; contentHash: string; visibility: string; pageId: string; createdBy: string } & ChannelLabel | null> {
  const page = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
    include: {
      versions: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });

  if (!page || page.versions.length === 0) return null;

  const latest = page.versions[0];
  const { mode: trustMode } = await resolveEffectiveTrustMode(orgId, page.folderId, page.rules);
  const { versionId, label } = resolveChannel(page.trustedVersionId, latest.id, channel, trustMode);

  let v = latest;
  if (versionId !== latest.id) {
    const trustedRow = await db.pageVersion.findUnique({ where: { id: versionId } });
    if (trustedRow) {
      v = trustedRow;
    } else {
      // Dangling pointer (trusted version row is gone) — fall back to latest,
      // and the served content is not actually the trusted one.
      v = latest;
      label.trusted = false;
    }
  }

  const json = v.jsonContent
    ? (v.jsonContent as Record<string, unknown>)
    : (yaml.load(v.yamlContent) as Record<string, unknown>);
  // pageId/createdBy ride along so callers (component-refs.ts's ref
  // expansion) can run resolvePageAccess against the *referenced* page
  // without a second round-trip query.
  return { json, contentHash: v.contentHash, visibility: page.visibility, pageId: page.id, createdBy: page.createdBy, ...label };
}

export interface SearchResult {
  slug: string;
  title: string;
  matches: string[];
  type: "page" | "prompt";
  prompt?: string;
  trusted?: boolean;
  trustedBehind?: boolean;
}

export interface SearchIndexEntry {
  slug: string;
  title: string;
  /** Raw YAML content of the served version (respects the requested channel). */
  content: string;
  json: Record<string, unknown> | null;
  dashboardEnabled: boolean;
  label: ChannelLabel;
}

/**
 * Loads every page in `orgId` this caller can see, resolved to whichever
 * version the requested channel should serve — one DB round trip (plus, for
 * "trusted", a second batch fetch of trusted-pointer overrides) regardless of
 * how many queries the caller then runs against it in memory.
 *
 * Factored out of searchPages so callers that need to run several queries
 * against the same org (capture-dedup's phrase/term passes) can fetch this
 * once instead of once per query — the trust-channel resolution here is
 * byte-identical to what searchPages does inline.
 */
export async function loadSearchIndex(
  orgId: string,
  userId?: string,
  channel: Channel = "latest"
): Promise<SearchIndexEntry[]> {
  const where = listPagesWhere(orgId, userId ?? null);

  const pages = await db.page.findMany({
    where,
    select: {
      id: true,
      slug: true,
      title: true,
      dashboardEnabled: true,
      trustedVersionId: true,
      folderId: true,
      rules: true,
      versions: { orderBy: { createdAt: "desc" as const }, take: 1, select: { id: true, yamlContent: true, jsonContent: true } },
    },
  });

  // Batch-resolve each page's effective trust mode the same way listPages/
  // getReviewCandidates do — one folder query, one org query, for the whole
  // page list rather than per page.
  const [trustFolders, trustOrg] = await Promise.all([
    db.folder.findMany({ where: { orgId }, select: { id: true, parentId: true, name: true, rules: true } }),
    db.organization.findUnique({ where: { id: orgId }, select: { rules: true } }),
  ]);
  const resolveTrust = makeTrustModeResolver(trustFolders, trustOrg?.rules);

  // Batch-resolve trusted-channel overrides the same way listPages does.
  const overrideIds = channel === "trusted"
    ? pages
        .filter((p) => p.trustedVersionId && p.versions[0] && p.trustedVersionId !== p.versions[0].id)
        .map((p) => p.trustedVersionId as string)
    : [];
  const overrides = overrideIds.length > 0
    ? await db.pageVersion.findMany({
        where: { id: { in: overrideIds } },
        select: { id: true, pageId: true, yamlContent: true, jsonContent: true },
      })
    : [];
  const overrideByPageId = new Map(overrides.map((v) => [v.pageId, v]));

  const entries: SearchIndexEntry[] = [];
  for (const page of pages) {
    if (page.versions.length === 0) continue;
    const latestV = page.versions[0];
    const override = overrideByPageId.get(page.id);
    const servedV = override ?? latestV;
    const trustMode = resolveTrust(page.folderId, page.rules);
    const { label } = resolveChannel(page.trustedVersionId, latestV.id, channel, trustMode);
    entries.push({
      slug: page.slug,
      title: page.title,
      content: servedV.yamlContent,
      json: servedV.jsonContent as Record<string, unknown> | null,
      dashboardEnabled: page.dashboardEnabled,
      label,
    });
  }
  return entries;
}

export async function searchPages(
  orgId: string,
  query: string,
  userId?: string,
  glanceCtx: GlanceContext = {},
  channel: Channel = "latest"
): Promise<SearchResult[]> {
  const entries = await loadSearchIndex(orgId, userId, channel);

  const q = query.toLowerCase();
  const results: SearchResult[] = [];

  for (const entry of entries) {
    const content = entry.content;
    const json = entry.json;
    const label = entry.label;

    const titleMatch = entry.title.toLowerCase().includes(q);
    const contentMatch = content.toLowerCase().includes(q);
    if (!titleMatch && !contentMatch) continue;

    const lines = content.split("\n");
    const matches = lines
      .filter((l) => l.toLowerCase().includes(q))
      .slice(0, 5)
      .map((l) => l.trim());

    const isDashboard = entry.dashboardEnabled && json && hasDashboardBlock(json);
    const dashBlock = isDashboard ? (json!.dashboard as { prompt: string; title?: string; description?: string }) : null;

    const rawPrompt = dashBlock?.prompt;
    const wrappedPrompt = rawPrompt
      ? `${contextHeader(glanceCtx)}\n\nWorkflow page: read_page("${entry.slug}") for full steps.\n\n${rawPrompt.trim()}`
      : undefined;

    results.push({
      slug: entry.slug,
      title: dashBlock?.title ?? entry.title,
      matches: titleMatch && matches.length === 0 ? [dashBlock?.description ?? entry.title] : matches,
      type: isDashboard ? "prompt" : "page",
      prompt: wrappedPrompt,
      trusted: label.trusted,
      trustedBehind: label.trustedBehind,
    });

    if (entry.slug === "home" && json) {
      const prompts = json.prompts as Array<{ title: string; prompt: string; description?: string }> | undefined;
      if (Array.isArray(prompts)) {
        for (const p of prompts) {
          if (!p?.title || !p?.prompt) continue;
          const pMatch = p.title.toLowerCase().includes(q) ||
            (p.description ?? "").toLowerCase().includes(q) ||
            p.prompt.toLowerCase().includes(q);
          if (!pMatch) continue;
          results.push({
            slug: "home",
            title: p.title,
            matches: [p.description ?? "Custom prompt"],
            type: "prompt",
            prompt: `${contextHeader(glanceCtx)}\n\n${p.prompt.trim()}`,
            trusted: label.trusted,
            trustedBehind: label.trustedBehind,
          });
        }
      }
    }
  }

  if (results.length === 0) {
    return salientTermFallback(entries, query, glanceCtx);
  }

  results.sort((a, b) => {
    const aTitle = a.title.toLowerCase().includes(q) ? 1 : 0;
    const bTitle = b.title.toLowerCase().includes(q) ? 1 : 0;
    return bTitle - aTitle;
  });

  return results;
}

/**
 * Fallback for search_pages when the literal whole-query substring match
 * (above) finds nothing — the common failure mode for multi-word queries
 * like "getting started onboarding", where no page contains that exact
 * phrase even though a page titled "Getting Started with Curata" is
 * obviously the answer. Splits the query into distinctive terms (the same
 * extraction capture-dedup uses for paraphrase matching) and scores pages by
 * how many of those terms they contain, requiring at least 2 distinct hits
 * (or the single term, if the query only yields one) so a lone generic word
 * doesn't turn into noise. Literal-first is unchanged: this only runs when
 * that pass returns zero results, so single-phrase queries that already
 * match verbatim keep their exact current behavior.
 */
function salientTermFallback(
  entries: SearchIndexEntry[],
  query: string,
  glanceCtx: GlanceContext
): SearchResult[] {
  const terms = extractSalientTerms(query);
  if (terms.length === 0) return [];
  const minHits = terms.length === 1 ? 1 : 2;

  const scored: { entry: SearchIndexEntry; matchedTerms: string[] }[] = [];
  for (const entry of entries) {
    const titleLower = entry.title.toLowerCase();
    const contentLower = entry.content.toLowerCase();
    const matchedTerms = terms.filter((t) => titleLower.includes(t) || contentLower.includes(t));
    if (matchedTerms.length >= minHits) scored.push({ entry, matchedTerms });
  }
  scored.sort((a, b) => b.matchedTerms.length - a.matchedTerms.length);

  const results: SearchResult[] = [];
  for (const { entry, matchedTerms } of scored) {
    const content = entry.content;
    const json = entry.json;
    const label = entry.label;

    const lines = content.split("\n");
    const matches = lines
      .filter((l) => {
        const lower = l.toLowerCase();
        return matchedTerms.some((t) => lower.includes(t));
      })
      .slice(0, 5)
      .map((l) => l.trim());

    const isDashboard = entry.dashboardEnabled && json && hasDashboardBlock(json);
    const dashBlock = isDashboard ? (json!.dashboard as { prompt: string; title?: string; description?: string }) : null;

    const rawPrompt = dashBlock?.prompt;
    const wrappedPrompt = rawPrompt
      ? `${contextHeader(glanceCtx)}\n\nWorkflow page: read_page("${entry.slug}") for full steps.\n\n${rawPrompt.trim()}`
      : undefined;

    results.push({
      slug: entry.slug,
      title: dashBlock?.title ?? entry.title,
      matches: matches.length === 0 ? [dashBlock?.description ?? entry.title] : matches,
      type: isDashboard ? "prompt" : "page",
      prompt: wrappedPrompt,
      trusted: label.trusted,
      trustedBehind: label.trustedBehind,
    });
  }
  return results;
}


/**
 * Total estimated tokens ("brain size") across an org's non-archived pages.
 * Archived pages don't count — archiving is one of the ways an over-cap org
 * gets back under it, so it has to actually shrink the total.
 *
 * Pre-existing pages may have a null tokenCount (written before this column
 * existed); those are backfilled lazily here from their latest version's
 * content rather than in a one-off migration script, so the number is always
 * correct the moment anyone asks for it.
 */
export async function getBrainUsage(orgId: string): Promise<number> {
  // Seeded pages ship with the product and are excluded — only content
  // the org itself created counts against its brain cap.
  const pages = await db.page.findMany({
    where: {
      orgId,
      status: { not: "archived" },
      seeded: false,
    },
    select: { id: true, tokenCount: true },
  });

  let total = 0;
  for (const page of pages) {
    if (page.tokenCount !== null) {
      total += page.tokenCount;
      continue;
    }
    const latest = await db.pageVersion.findFirst({
      where: { pageId: page.id },
      orderBy: { createdAt: "desc" },
      select: { yamlContent: true },
    });
    const tokens = latest ? estimateTokens(latest.yamlContent) : 0;
    await db.page.update({ where: { id: page.id }, data: { tokenCount: tokens } });
    total += tokens;
  }
  return total;
}

async function _writePageInternal(
  orgId: string,
  orgSlug: string,
  slug: string,
  yamlContent: string,
  jsonContent: Prisma.InputJsonValue | undefined,
  title: string,
  createdBy: string,
  expectedHash?: string,
  sortOrder?: number | null,
  visibility?: string
): Promise<{ ok: true; slug: string; contentHash: string } | { ok: false; error: string }> {
  const contentHash = createHash("sha256").update(yamlContent).digest("hex");
  const dashboardEnabled = jsonContent
    ? hasDashboardBlock(jsonContent as Record<string, unknown>)
    : false;

  const existing = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
    include: {
      versions: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });

  if (existing?.seeded) {
    return { ok: false, error: "cannot edit: page is seeded by curata and will be overwritten on next sync (view + copy only)" };
  }

  if (expectedHash && existing && existing.versions.length > 0) {
    if (existing.versions[0].contentHash !== expectedHash) {
      return { ok: false, error: "conflict: page was modified since last read" };
    }
  }

  if (existing) {
    if (existing.versions.length > 0 && existing.versions[0].contentHash === contentHash && sortOrder === undefined) {
      return { ok: true, slug, contentHash };
    }
  }

  // Brain-size cap: single choke point for create_page/write_page/patch_page
  // (all three funnel through _writePageInternal). Only a write that grows
  // this page's own footprint can be rejected — a shrinking or same-size
  // edit always goes through, even on an org that's already over its cap,
  // or there'd be no way back under it once over.
  const newTokens = estimateTokens(yamlContent);
  const oldTokens =
    existing && existing.status !== "archived"
      ? existing.tokenCount ?? (existing.versions[0] ? estimateTokens(existing.versions[0].yamlContent) : 0)
      : 0;

  const { maxBrainTokens } = await getEntitlements(orgId);
  if (Number.isFinite(maxBrainTokens) && newTokens > oldTokens) {
    const currentTotal = await getBrainUsage(orgId);
    const newTotal = currentTotal - oldTokens + newTokens;
    if (newTotal > maxBrainTokens) {
      return {
        ok: false,
        error: `This brain is using about ${currentTotal} of ${maxBrainTokens} tokens. Upgrade or add teammates on the billing page to grow the cap, or contact support to request an increase.`,
      };
    }
  }

  let pageId: string;

  if (existing) {
    const pageType = extractDeclaredPageType(yamlContent) ?? null;
    const pageUpdateData: Record<string, unknown> = { title, updatedAt: new Date(), dashboardEnabled, tokenCount: newTokens, pageType };
    if (sortOrder !== undefined) pageUpdateData.sortOrder = sortOrder;

    await db.$transaction([
      db.pageVersion.create({
        data: { pageId: existing.id, yamlContent, jsonContent, contentHash, createdBy },
      }),
      db.page.update({
        where: { id: existing.id },
        data: pageUpdateData,
      }),
    ]);
    pageId = existing.id;
    // Writing is verifying: whoever just rewrote the page looked at it, for
    // every concept it carries. Edges tagged in this same call are created
    // afterwards by upsertConcepts and start fresh anyway.
    await verifyAllEdgesForPage(pageId);
  } else {
    const pageType = extractDeclaredPageType(yamlContent) ?? null;
    const createData: Record<string, unknown> = {
      orgId,
      slug,
      title,
      createdBy,
      visibility: visibility ?? defaultPageVisibility(),
      dashboardEnabled,
      tokenCount: newTokens,
      pageType,
      versions: {
        create: { yamlContent, jsonContent, contentHash, createdBy },
      },
    };
    if (sortOrder !== undefined && sortOrder !== null) createData.sortOrder = sortOrder;

    const created = await db.page.create({ data: createData as Parameters<typeof db.page.create>[0]["data"] });
    pageId = created.id;
    track("page_created", orgId, createdBy, {
      page_type: created.pageType ?? null,
      visibility: created.visibility,
    });
  }

  // Version retention prune, inline on every write so version rows never
  // grow unbounded between weekly sweeps. Runs AFTER the version above is
  // committed so "newest" unambiguously means the version just written. Must
  // never take the write down with it — a prune failure logs and the write
  // (already committed above) still succeeds.
  try {
    await pruneVersions(pageId);
  } catch (err) {
    console.error(`[version-retention] pruneVersions failed for page ${pageId}:`, err);
  }

  // Free edges: embeds + external URL inventory. Same rule as the prune, a
  // scan failure never takes a committed write down with it.
  try {
    const doc = jsonContent ?? (yaml.load(yamlContent) as unknown);
    await syncPageScan(orgId, pageId, doc, createdBy);
  } catch (err) {
    console.error(`[scan] syncPageScan failed for page ${pageId}:`, err);
  }

  return { ok: true, slug, contentHash };
}

export async function writePage(
  orgId: string,
  orgSlug: string,
  slug: string,
  content: string,
  createdBy: string,
  expectedHash?: string,
  sortOrder?: number | null,
  visibility?: string
): Promise<{ ok: true; slug: string; contentHash: string } | { ok: false; error: string }> {
  let jsonContent: Record<string, unknown> | undefined;
  try {
    jsonContent = yaml.load(content) as Record<string, unknown>;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `Invalid YAML: ${msg}` };
  }
  let yamlContent = content;

  if (jsonContent && Array.isArray(jsonContent.components)) {
    jsonContent = { ...jsonContent, components: ensureComponentIds(jsonContent.components as Record<string, unknown>[]) };
    yamlContent = yaml.dump(jsonContent, { lineWidth: -1, noRefs: true });
  }

  const title = (jsonContent?.title as string) || extractTitle(content, slug);
  return _writePageInternal(orgId, orgSlug, slug, yamlContent, jsonContent as Prisma.InputJsonValue | undefined, title, createdBy, expectedHash, sortOrder, visibility);
}

export async function writePageJson(
  orgId: string,
  orgSlug: string,
  slug: string,
  json: Record<string, unknown>,
  createdBy: string,
  expectedHash?: string,
  sortOrder?: number | null
): Promise<{ ok: true; slug: string; contentHash: string } | { ok: false; error: string }> {
  let stamped = json;
  if (Array.isArray(json.components)) {
    stamped = { ...json, components: ensureComponentIds(json.components as Record<string, unknown>[]) };
  }
  const yamlContent = yaml.dump(stamped, { lineWidth: -1, noRefs: true });
  const title = (stamped.title as string) || slug;
  return _writePageInternal(orgId, orgSlug, slug, yamlContent, stamped as Prisma.InputJsonValue, title, createdBy, expectedHash, sortOrder);
}

/**
 * Restore a page to the content of one of its own prior PageVersion rows.
 * Routed through the same _writePageInternal choke point as writePage/
 * writePageJson so a restore gets identical semantics to a normal write:
 * tokenCount gets restamped, the brain-cap entitlements check runs (a
 * restore that shrinks content always passes even over cap — same
 * shrinking-writes-always-pass rule as any other write — while a restore
 * that grows past the cap is rejected with the same error shape), and
 * inline version pruning runs afterward. Only restore_page_version
 * (src/app/api/mcp/stream/route.ts) calls this today.
 */
export async function restorePageVersion(
  orgId: string,
  orgSlug: string,
  slug: string,
  versionId: string,
  createdBy: string
): Promise<{ ok: true; slug: string; contentHash: string } | { ok: false; error: string }> {
  const page = await db.page.findUnique({ where: { orgId_slug: { orgId, slug } } });
  if (!page) return { ok: false, error: `page not found: ${slug}` };

  const targetVersion = await db.pageVersion.findFirst({ where: { id: versionId, pageId: page.id } });
  if (!targetVersion) return { ok: false, error: `version not found: ${versionId}` };

  const jsonContent = (targetVersion.jsonContent ?? undefined) as Prisma.InputJsonValue | undefined;
  const title = extractTitle(targetVersion.yamlContent, page.title);

  return _writePageInternal(orgId, orgSlug, slug, targetVersion.yamlContent, jsonContent, title, createdBy);
}

/// Pin a specific PageVersion as the "trusted" read for this page (npm
/// dist-tag style). Never touches the write path — trustedVersionId only
/// moves here and in clearTrusted.
export async function markTrusted(
  orgId: string,
  slug: string,
  versionId: string,
  actorId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const page = await db.page.findUnique({ where: { orgId_slug: { orgId, slug } } });
  if (!page) return { ok: false, error: `page not found: ${slug}` };

  const version = await db.pageVersion.findFirst({ where: { id: versionId, pageId: page.id } });
  if (!version) return { ok: false, error: `version not found: ${versionId}` };

  await db.page.update({ where: { id: page.id }, data: { trustedVersionId: versionId } });
  // A trust pin is also a verification, of every edge the page carries.
  // A human pinning a version is a deliberate check, not an edit.
  await verifyAllEdgesForPage(page.id, null);

  await logAudit({
    orgId,
    action: "page.trust",
    resourceType: "page",
    resourceId: slug,
    actorId,
    metadata: { versionId, contentHash: version.contentHash },
  });

  return { ok: true };
}

/// Clear a page's trust pointer — reads on the "trusted" channel fall back
/// to latest, labeled untrusted, until a human marks a version again.
export async function clearTrusted(
  orgId: string,
  slug: string,
  actorId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const page = await db.page.findUnique({ where: { orgId_slug: { orgId, slug } } });
  if (!page) return { ok: false, error: `page not found: ${slug}` };

  const previousVersionId = page.trustedVersionId;
  await db.page.update({ where: { id: page.id }, data: { trustedVersionId: null } });

  await logAudit({
    orgId,
    action: "page.untrust",
    resourceType: "page",
    resourceId: slug,
    actorId,
    metadata: { previousVersionId },
  });

  return { ok: true };
}

export interface ReviewQueueRow {
  slug: string;
  title: string;
  folderId: string | null;
  folderName: string | null;
  createdBy: string;
  latestEditedBy: string;
  latestUpdatedAt: Date;
  /** True when this page has never had a trusted version marked. */
  neverTrusted: boolean;
  /**
   * How many versions have landed since the trusted pointer (or since
   * creation, if never trusted). Counts surviving PageVersion rows only —
   * version-retention.ts prunes intermediate versions older than
   * RETENTION_DAYS (trusted and newest are always kept, so this number is
   * never wrong about *whether* a page is behind). On a stale page whose
   * unreviewed history is mostly older than the retention window, this count
   * can shrink after a sweep even though nothing was reviewed in between —
   * accepted tradeoff of the retention policy, not a bug.
   */
  versionsBehind: number;
  /** createdAt of the oldest version not yet covered by trust — drives staleness sort. */
  sinceUnapprovedAt: Date;
  concepts: string[];
  createdByMe: boolean;
  annotatedByMe: boolean;
}

interface ReviewCandidate {
  pageId: string;
  slug: string;
  title: string;
  folderId: string | null;
  createdBy: string;
  latestVersionId: string;
  trustedVersionId: string | null;
  neverTrusted: boolean;
}

/// Cheap first pass: which pages qualify for the review queue? A page whose
/// trusted pointer has fallen behind latest always qualifies — a human
/// vouched for it once and it has since drifted, always review-worthy. A
/// never-trusted page only qualifies when an approval rule governs its scope
/// (page > nearest folder ancestor > global) — no rule anywhere in the
/// cascade means the org never asked for that content to be gated, so it
/// stays out of the queue forever rather than padding it with everything
/// nobody has looked at. Locked (curata-managed) folders are excluded
/// unconditionally in both cases: seeded system content, not a knowledge
/// claim, so it never queues regardless of trust state or rules.
/// Mirrors the batching pattern in listPages — take:1 on versions avoids
/// pulling full history for pages that don't qualify. Rule resolution reuses
/// approval.ts's makeApprovalRuleResolver, loaded once for the whole org
/// (one folder query, one org query) rather than per page.
async function getReviewCandidates(
  orgId: string,
  userId?: string
): Promise<ReviewCandidate[]> {
  const where = listPagesWhere(orgId, userId ?? null);
  const [pages, folders, org] = await Promise.all([
    db.page.findMany({
      where,
      select: {
        id: true,
        slug: true,
        title: true,
        folderId: true,
        createdBy: true,
        trustedVersionId: true,
        seeded: true,
        rules: true,
        versions: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true } },
      },
    }),
    db.folder.findMany({ where: { orgId }, select: { id: true, parentId: true, name: true, rules: true } }),
    db.organization.findUnique({ where: { id: orgId }, select: { rules: true } }),
  ]);

  const resolveApprovalRule = makeApprovalRuleResolver(folders, org?.rules);
  const resolveTrust = makeTrustModeResolver(folders, org?.rules);

  const candidates: ReviewCandidate[] = [];
  for (const p of pages) {
    if (p.seeded) continue;

    if (resolveTrust(p.folderId, p.rules) === "auto") continue;

    const latest = p.versions[0];
    if (!latest) continue;
    const neverTrusted = !p.trustedVersionId;
    if (!neverTrusted && p.trustedVersionId === latest.id) continue;

    if (neverTrusted && !resolveApprovalRule(p.folderId, p.rules)) continue;

    candidates.push({
      pageId: p.id,
      slug: p.slug,
      title: p.title,
      folderId: p.folderId,
      createdBy: p.createdBy,
      latestVersionId: latest.id,
      trustedVersionId: p.trustedVersionId,
      neverTrusted,
    });
  }
  return candidates;
}

/// Count of pages awaiting review — powers the sidebar nav badge without
/// paying for the full enrichment (concepts, annotation authors) the queue
/// view needs.
export async function getReviewQueueCount(orgId: string, userId?: string): Promise<number> {
  const candidates = await getReviewCandidates(orgId, userId);
  return candidates.length;
}

/// Pages needing review: never trusted, or the trusted pointer has fallen
/// behind the latest version. Sorted oldest-unapproved-change first — the
/// page that's been waiting longest for a human look surfaces at the top.
/// Purely a read over existing data: no new state, no write-path changes.
export async function getReviewQueue(orgId: string, userId?: string): Promise<ReviewQueueRow[]> {
  const candidates = await getReviewCandidates(orgId, userId);
  if (candidates.length === 0) return [];

  const pageIds = candidates.map((c) => c.pageId);

  const [folders, versions, concepts, annotations] = await Promise.all([
    db.folder.findMany({ where: { orgId }, select: { id: true, name: true } }),
    db.pageVersion.findMany({
      where: { pageId: { in: pageIds } },
      orderBy: { createdAt: "asc" },
      select: { pageId: true, id: true, createdAt: true, createdBy: true },
    }),
    db.pageConcept.findMany({
      where: { pageId: { in: pageIds } },
      select: { pageId: true, concept: { select: { displayName: true } } },
    }),
    db.annotation.findMany({
      where: { pageId: { in: pageIds } },
      select: { pageId: true, author: true },
    }),
  ]);

  const folderNameById = new Map(folders.map((f) => [f.id, f.name]));

  const versionsByPage = new Map<string, typeof versions>();
  for (const v of versions) {
    const list = versionsByPage.get(v.pageId) ?? [];
    list.push(v);
    versionsByPage.set(v.pageId, list);
  }

  const conceptsByPage = new Map<string, string[]>();
  for (const c of concepts) {
    const list = conceptsByPage.get(c.pageId) ?? [];
    list.push(c.concept.displayName);
    conceptsByPage.set(c.pageId, list);
  }

  const annotationAuthorsByPage = new Map<string, string[]>();
  for (const a of annotations) {
    const list = annotationAuthorsByPage.get(a.pageId) ?? [];
    list.push(a.author);
    annotationAuthorsByPage.set(a.pageId, list);
  }

  const rows: ReviewQueueRow[] = [];
  for (const c of candidates) {
    const pageVersions = versionsByPage.get(c.pageId) ?? [];
    if (pageVersions.length === 0) continue;
    const latest = pageVersions[pageVersions.length - 1];

    // Never trusted: every version is unreviewed. Otherwise, only the
    // versions created after the trusted one are "behind" — anything before
    // it was already superseded by a version a human did look at.
    let unapproved = pageVersions;
    if (!c.neverTrusted) {
      const trustedIdx = pageVersions.findIndex((v) => v.id === c.trustedVersionId);
      unapproved = trustedIdx === -1 ? pageVersions : pageVersions.slice(trustedIdx + 1);
      if (unapproved.length === 0) continue; // dangling pointer already at latest — nothing to review
    }

    rows.push({
      slug: c.slug,
      title: c.title,
      folderId: c.folderId,
      folderName: c.folderId ? folderNameById.get(c.folderId) ?? null : null,
      createdBy: c.createdBy,
      latestEditedBy: latest.createdBy,
      latestUpdatedAt: latest.createdAt,
      neverTrusted: c.neverTrusted,
      versionsBehind: unapproved.length,
      sinceUnapprovedAt: unapproved[0].createdAt,
      concepts: conceptsByPage.get(c.pageId) ?? [],
      createdByMe: !!userId && c.createdBy === userId,
      annotatedByMe: !!userId && (annotationAuthorsByPage.get(c.pageId) ?? []).includes(userId),
    });
  }

  rows.sort((a, b) => a.sinceUnapprovedAt.getTime() - b.sinceUnapprovedAt.getTime());
  return rows;
}

export const ANNOTATION_VISIBILITIES = ["visible", "presenter"] as const;
export type AnnotationVisibility = (typeof ANNOTATION_VISIBILITIES)[number];

/** Runtime check for request bodies: only the two known visibility values. */
export function isAnnotationVisibility(v: unknown): v is AnnotationVisibility {
  return typeof v === "string" && (ANNOTATION_VISIBILITIES as readonly string[]).includes(v);
}

export async function saveAnnotation(
  orgId: string,
  orgSlug: string,
  slug: string,
  text: string,
  author: string,
  section?: string,
  target?: string,
  kind?: "note" | "edit" | "talking_point",
  replacement?: string,
  source: "web" | "agent" | "cli" | "prescreen" = "web",
  slide?: string,
  visibility?: AnnotationVisibility,
): Promise<AnnotationRow> {
  const page = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
  });

  if (!page) throw new Error(`page not found: ${slug}`);

  const ann = await db.annotation.create({
    data: {
      pageId: page.id,
      text,
      author,
      section: section ?? null,
      target: target ?? null,
      kind: kind ?? "note",
      replacement: replacement ?? null,
      source,
      slide: slide ?? null,
      visibility: visibility ?? null,
    },
  });

  return ann;
}

export async function updateAnnotationStatus(
  orgId: string,
  orgSlug: string,
  slug: string,
  annotationId: string,
  status: "approved" | "incorporated" | "ignored"
): Promise<boolean> {
  const page = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
  });

  if (!page) return false;

  const ann = await db.annotation.findFirst({
    where: { id: annotationId, pageId: page.id },
  });

  if (!ann) return false;

  await db.annotation.update({
    where: { id: annotationId },
    data: { status },
  });

  return true;
}

export async function getAnnotations(
  orgId: string,
  slug: string,
  opts: { includePresenter?: boolean } = {}
): Promise<AnnotationRow[]> {
  const includePresenter = opts.includePresenter ?? true;
  const page = await db.page.findUnique({
    where: { orgId_slug: { orgId, slug } },
    include: {
      annotations: {
        ...(includePresenter
          ? {}
          : { where: { OR: [{ visibility: null }, { visibility: { not: "presenter" } }] } }),
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!page) return [];
  return page.annotations;
}

/**
 * Annotations safe to send to a public or share-link viewer: everything except
 * presenter-only notes. Filtered in the query so presenter rows never reach
 * the public page's server-rendered props, not just hidden in the client.
 */
export async function getPublicAnnotations(
  orgId: string,
  slug: string
): Promise<AnnotationRow[]> {
  return getAnnotations(orgId, slug, { includePresenter: false });
}

export async function getPageSections(
  orgId: string,
  slug: string,
  channel: Channel = "latest"
): Promise<string[]> {
  const result = await readPageYaml(orgId, slug, channel);
  if (!result) return [];

  const doc = yaml.load(result.yaml) as Record<string, unknown>;
  const components = doc.components as Array<Record<string, unknown>> | undefined;
  if (!components) return [];

  return components
    .filter((c) => c.type === "section" && typeof c.heading === "string")
    .map((c) => c.heading as string);
}

export async function getSiteConfig(orgId: string): Promise<Record<string, unknown> | null> {
  const org = await db.organization.findFirst({ where: { id: orgId } });
  if (!org) return null;
  const config: Record<string, unknown> = { name: org.name };
  if (org.theme && org.theme !== "dark") config.theme = org.theme;
  if (org.mode && org.mode !== "dark") config.mode = org.mode;
  if (org.texture && org.texture !== "none") config.texture = org.texture;
  if (org.glow && org.glow !== "none") config.glow = org.glow;
  if (org.depth && org.depth !== "soft") config.depth = org.depth;
  if (org.rules) config.rules = org.rules;
  return config;
}

function extractTitle(yamlContent: string, fallback: string): string {
  try {
    const doc = yaml.load(yamlContent) as Record<string, unknown>;
    return (doc.title as string) || fallback;
  } catch {
    return fallback;
  }
}

export function daysAgo(dateStr: string): number {
  const d = new Date(dateStr);
  const now = new Date();
  return Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
}
