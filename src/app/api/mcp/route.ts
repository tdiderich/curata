import { NextRequest, NextResponse } from "next/server";
import { resolveOrgFromApiKey } from "@/lib/auth";
import { mcpUnauthorizedHint, resolveTrustedIdentity, trustedActorId, trustedHeaderMode } from "@/lib/trusted-header";
import { requestOrigin } from "@/lib/request-origin";
import { db } from "@/lib/db";
import { mcpPageDenial } from "@/lib/mcp-page-access";
import { dispatch, toolAllowedForScopes, ALL_TOOLS, TOOL_ALIASES, resolveToolName, describeToolParams } from "@/lib/mcp-dispatch";

async function resolveAuth(request: NextRequest) {
  if (process.env.CURATA_DEV === "1" && process.env.NODE_ENV === "development") {
    return { orgId: "dev", orgSlug: "dev", scopes: ["read", "write"], userId: "dev" };
  }

  if ((process.env.AUTH_MODE ?? "none") === "none") {
    const org = await db.organization.findFirst({ orderBy: { createdAt: "asc" } });
    if (!org) return null;
    return { orgId: org.id, orgSlug: org.slug, scopes: ["read", "write"], keyPrefix: "noauth", userId: "default" };
  }

  // tailscale and header modes: identity comes from headers a trusted proxy
  // set (src/lib/trusted-header.ts). resolveOrg() reads the same headers.
  const thMode = trustedHeaderMode(process.env.AUTH_MODE);
  if (thMode) {
    const identity = await resolveTrustedIdentity(request.headers, thMode);
    if (identity) {
      const { resolveOrg } = await import("@/lib/auth");
      const orgCtx = await resolveOrg();
      if (orgCtx) {
        return { orgId: orgCtx.orgId, orgSlug: orgCtx.orgSlug, scopes: thMode === "header" && orgCtx.role === "viewer" ? ["read"] : ["read", "write"], keyPrefix: trustedActorId(thMode, identity), userId: orgCtx.userId };
      }
    }
  }

  const authHeader = request.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;

  const token = authHeader.slice(7).trim();
  if (!token) return null;

  // Curata API keys are always `ck_`-prefixed; anything else in clerk mode is
  // treated as a Clerk OAuth access token (MCP connector flow).
  if (process.env.AUTH_MODE === "clerk" && !token.startsWith("ck_")) {
    const { resolveOrgFromClerkOAuth } = await import("@/lib/auth");
    return resolveOrgFromClerkOAuth(token);
  }

  return resolveOrgFromApiKey(token);
}

/** RFC 9728 challenge so OAuth-capable MCP clients can discover the auth server. */
function unauthorizedHeaders(request: NextRequest): Record<string, string> {
  if (process.env.AUTH_MODE !== "clerk") return {};
  const origin = requestOrigin(request);
  return { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` };
}

export async function POST(request: NextRequest) {
  const ctx = await resolveAuth(request);
  if (!ctx) {
    return NextResponse.json({
      error: "unauthorized",
      hint: mcpUnauthorizedHint(process.env.AUTH_MODE),
    }, { status: 401, headers: unauthorizedHeaders(request) });
  }

  let body: { tool?: string; args?: Record<string, string> };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const { args } = body;
  const tool = typeof body.tool === "string" ? resolveToolName(body.tool) : body.tool;

  if (!tool || typeof tool !== "string") {
    return NextResponse.json({ error: "missing tool" }, { status: 400 });
  }

  if (!ALL_TOOLS.includes(tool)) {
    return NextResponse.json(
      { error: `unknown tool: ${tool}`, available: ALL_TOOLS },
      { status: 400 }
    );
  }

  if (!toolAllowedForScopes(tool, ctx.scopes)) {
    return NextResponse.json({ error: "insufficient scope" }, { status: 403 });
  }

  try {
    const denial = await mcpPageDenial(tool, args, ctx.orgId, ctx.userId);
    if (denial) throw new Error(denial);
    const actorId = ("keyPrefix" in ctx && ctx.keyPrefix) ? ctx.keyPrefix : "dev";
    const result = await dispatch(tool, args || {}, ctx.orgId, ctx.orgSlug ?? "", actorId, ctx.userId);
    // A write that succeeded but tripped shape rules is not plain success:
    // 202 tells a client to look at result.shapeWarnings before moving on.
    const hasWarnings = result && typeof result === "object" && Array.isArray((result as { shapeWarnings?: unknown }).shapeWarnings)
      && (result as { shapeWarnings: unknown[] }).shapeWarnings.length > 0;
    return NextResponse.json({ result, ...(hasWarnings ? { status: "written_with_warnings" } : {}) }, { status: hasWarnings ? 202 : 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("POST /api/mcp failed:", message);
    // The YAML guide only helps when the failure was about page content.
    // Param and lookup errors already say what is valid; pointing them at
    // the component reference sends the caller to the wrong document.
    const aboutPatch = /patch_page operations|Unknown op|requires an "id"|requires components|set_field/i.test(message);
    const aboutContent = /yaml|component|shell|content must/i.test(message);
    const hint = aboutPatch
      ? "patch_page takes expected_hash (contentHash from read_page) and operations, a JSON array of {op, id?, components?, field?, value?}. The ops and an example are in the error above."
      : aboutContent
        ? "Call get_component_reference (no args) for the full YAML authoring guide with component syntax and examples."
        : `GET /api/mcp lists every tool with its accepted params; the error above names what this call accepted.`;
    return NextResponse.json({ error: message, hint }, { status: 400 });
  }
}

export async function GET(request: NextRequest) {
  const ctx = await resolveAuth(request);
  if (!ctx) {
    return NextResponse.json({
      error: "unauthorized",
      hint: mcpUnauthorizedHint(process.env.AUTH_MODE),
    }, { status: 401, headers: unauthorizedHeaders(request) });
  }

  // Build preflight context
  let orgName = ctx.orgSlug;
  let workflowCount = 0;
  let templateCount = 0;
  try {
    const [org, folders] = await Promise.all([
      ctx.orgId !== "dev"
        ? db.organization.findUnique({ where: { id: ctx.orgId }, select: { name: true } })
        : null,
      db.folder.findMany({ where: { orgId: ctx.orgId }, select: { id: true, name: true } }),
    ]);
    if (org) orgName = org.name;
    const workflowFolder = folders.find((f) => f.name.toLowerCase() === "workflows");
    const templateFolder = folders.find((f) => f.name.toLowerCase() === "templates");
    if (workflowFolder) {
      workflowCount = await db.page.count({ where: { orgId: ctx.orgId, folderId: workflowFolder.id } });
    }
    if (templateFolder) {
      templateCount = await db.page.count({ where: { orgId: ctx.orgId, folderId: templateFolder.id } });
    }
  } catch {
    // preflight is best-effort
  }

  return NextResponse.json({
    tools: ALL_TOOLS.map((t) => ({
      name: t,
      type: toolAllowedForScopes(t, ["read"]) ? "read" : "write",
      params: describeToolParams(t) ?? [],
      ...(Object.entries(TOOL_ALIASES).some(([, v]) => v === t)
        ? { aliases: Object.entries(TOOL_ALIASES).filter(([, v]) => v === t).map(([k]) => k) }
        : {}),
    })),
    preflight: {
      org: { name: orgName, slug: ctx.orgSlug },
      workflows: workflowCount,
      templates: templateCount,
      instructions:
        "Read a workflow page before executing a multi-step task. Use list_workflows to discover available workflows and match user intent to trigger patterns. Use templates when creating new pages — call list_templates to see what's available, then create_from_template to instantiate. Use list_open_annotations to fetch the org-wide queue of human feedback awaiting processing.",
    },
    usage: "POST { tool, args } to invoke a tool. All arg values are strings; arrays and objects go in JSON-encoded. Array-shaped params: concepts, links, asserts, depends, references, external, operations, rules.",
  });
}
