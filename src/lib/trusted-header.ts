/**
 * Identity from headers set by a trusted reverse proxy.
 *
 * Two AUTH_MODEs read identity this way:
 *
 * - `tailscale`: fixed header names (`Tailscale-User-Login`,
 *   `Tailscale-User-Name`), set by `tailscale serve`.
 * - `header`: header names come from env, so any auth proxy can sit in front
 *   (oauth2-proxy, an identity-aware load balancer, a custom gate):
 *     CURATA_TRUSTED_EMAIL_HEADER    required, the signed-in email
 *     CURATA_TRUSTED_NAME_HEADER     optional, a display name
 *     CURATA_TRUSTED_KIND_HEADER     optional, how the caller signed in
 *     CURATA_TRUSTED_SERVICE_KIND    value of the kind header that marks a
 *                                    service (default "service")
 *     CURATA_TRUSTED_SERVICES        optional comma list: the only service ids
 *                                    accepted (default: any)
 *
 * Only safe behind a proxy that strips these headers from every client
 * request and sets them itself, on a curata that the proxy is the only way to
 * reach. Anyone who can send a request straight to curata can claim to be
 * anyone.
 *
 * This module is pure (no Node or Next imports) so the edge middleware, the
 * server components and the MCP routes all read identity the same way.
 */

export type TrustedHeaderMode = "tailscale" | "header";

export interface TrustedHeaderConfig {
  emailHeader: string;
  nameHeader: string | null;
  kindHeader: string | null;
  serviceKind: string;
  /** null = any service id is accepted. */
  allowedServices: Set<string> | null;
  /**
   * Lowercase the email. Always on in `header` mode; off in `tailscale` mode,
   * whose existing members are keyed by the login exactly as Tailscale sent it.
   */
  lowercase: boolean;
}

export interface TrustedPerson {
  kind: "person";
  /** The curata userId: the lowercased email. */
  userId: string;
  email: string;
  name: string;
}

export interface TrustedService {
  kind: "service";
  /** The curata userId: `service:<id>`, never a person's id. */
  userId: string;
  /** The service's own id, as the proxy sent it (lowercased). */
  serviceId: string;
  name: string;
}

export type TrustedIdentity = TrustedPerson | TrustedService;

type Env = Record<string, string | undefined>;

/** Header-like: a Fetch `Headers`, Next's `ReadonlyHeaders`, or a test stub. */
export interface HeaderSource {
  get(name: string): string | null;
}

export const SERVICE_USER_PREFIX = "service:";

const MAX_EMAIL_CHARS = 320;
const MAX_NAME_CHARS = 200;

function envValue(env: Env, key: string): string | null {
  const v = env[key]?.trim();
  return v ? v : null;
}

/** The trusted-header mode for this AUTH_MODE, or null for any other mode. */
export function trustedHeaderMode(authMode: string | undefined): TrustedHeaderMode | null {
  if (authMode === "tailscale" || authMode === "header") return authMode;
  return null;
}

/**
 * Header names for a trusted-header mode. Returns null in `header` mode when
 * CURATA_TRUSTED_EMAIL_HEADER is unset: callers then treat every request as
 * signed out (fail closed) rather than guess a header name.
 */
export function trustedHeaderConfig(mode: TrustedHeaderMode, env: Env = process.env): TrustedHeaderConfig | null {
  if (mode === "tailscale") {
    return {
      emailHeader: "tailscale-user-login",
      nameHeader: "tailscale-user-name",
      kindHeader: null,
      serviceKind: "service",
      allowedServices: null,
      lowercase: false,
    };
  }
  const emailHeader = envValue(env, "CURATA_TRUSTED_EMAIL_HEADER");
  if (!emailHeader) return null;
  const services = envValue(env, "CURATA_TRUSTED_SERVICES");
  return {
    emailHeader: emailHeader.toLowerCase(),
    nameHeader: envValue(env, "CURATA_TRUSTED_NAME_HEADER")?.toLowerCase() ?? null,
    kindHeader: envValue(env, "CURATA_TRUSTED_KIND_HEADER")?.toLowerCase() ?? null,
    serviceKind: (envValue(env, "CURATA_TRUSTED_SERVICE_KIND") ?? "service").toLowerCase(),
    allowedServices: services
      ? new Set(services.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
      : null,
    lowercase: true,
  };
}

/**
 * Normalizes an identity header value: trimmed, lowercased, and rejected if
 * it holds whitespace, control characters or a colon (so a person can never
 * produce a `service:` userId), or is implausibly long.
 */
export function normalizeIdentityValue(raw: string | null | undefined, lowercase = true): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const value = lowercase ? trimmed.toLowerCase() : trimmed;
  if (!value || value.length > MAX_EMAIL_CHARS) return null;
  if (/[\s:\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function decodeQ(text: string): string | null {
  try {
    const withSpaces = text.replace(/_/g, " ");
    const bytes: number[] = [];
    for (let i = 0; i < withSpaces.length; i++) {
      const c = withSpaces[i];
      if (c === "=" && /^[0-9a-fA-F]{2}$/.test(withSpaces.slice(i + 1, i + 3))) {
        bytes.push(parseInt(withSpaces.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(c.charCodeAt(0));
      }
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/**
 * Display names arrive as plain ASCII or, for anything else, as RFC 2047
 * encoded-words (`=?utf-8?b?...?=`), the way tailscaled and many proxies
 * send them, since HTTP header values are effectively ASCII. Decodes UTF-8
 * B and Q encoded-words; anything else passes through unchanged.
 */
export function decodeHeaderName(raw: string | null | undefined): string {
  if (!raw) return "";
  const decoded = raw.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (whole, enc: string, text: string) => {
    const out = enc.toLowerCase() === "b" ? decodeBase64Utf8(text) : decodeQ(text);
    return out ?? whole;
  });
  return decoded.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_CHARS);
}

function localPart(id: string): string {
  const at = id.indexOf("@");
  return at > 0 ? id.slice(0, at) : id;
}

/**
 * Reads the identity a trusted proxy put on this request, or null when there
 * is none (or it is malformed, or names a service not on the allowlist).
 */
export function readTrustedIdentity(headers: HeaderSource, config: TrustedHeaderConfig): TrustedIdentity | null {
  const id = normalizeIdentityValue(headers.get(config.emailHeader), config.lowercase);
  if (!id) return null;
  const rawName = config.nameHeader ? decodeHeaderName(headers.get(config.nameHeader)) : "";

  const kind = config.kindHeader ? headers.get(config.kindHeader)?.trim().toLowerCase() : null;
  if (kind && kind === config.serviceKind) {
    if (config.allowedServices && !config.allowedServices.has(id)) return null;
    return {
      kind: "service",
      userId: `${SERVICE_USER_PREFIX}${id}`,
      serviceId: id,
      name: rawName && rawName.toLowerCase() !== id ? rawName : localPart(id),
    };
  }

  return { kind: "person", userId: id, email: id, name: rawName || id };
}

/**
 * Local-dev stand-in identity when no proxy is in front: only when
 * NODE_ENV=development, from CURATA_DEV_USER (or TAILSCALE_DEV_USER, which
 * the tailscale mode has always honored).
 */
export function devFallbackIdentity(env: Env = process.env, lowercase = true): TrustedPerson | null {
  if (env.NODE_ENV !== "development") return null;
  const email = normalizeIdentityValue(env.CURATA_DEV_USER ?? env.TAILSCALE_DEV_USER, lowercase);
  if (!email) return null;
  const name = env.CURATA_DEV_NAME ?? env.TAILSCALE_DEV_NAME ?? localPart(email);
  return { kind: "person", userId: email, email, name };
}

/** Identity for this request in a trusted-header mode, dev fallback included. */
export function resolveTrustedIdentity(
  headers: HeaderSource,
  mode: TrustedHeaderMode,
  env: Env = process.env,
): TrustedIdentity | null {
  const config = trustedHeaderConfig(mode, env);
  const fromHeaders = config ? readTrustedIdentity(headers, config) : null;
  return fromHeaders ?? devFallbackIdentity(env, mode === "header");
}

/** True for the userId of a service identity. */
export function isServiceUserId(userId: string | null | undefined): boolean {
  return !!userId && userId.startsWith(SERVICE_USER_PREFIX);
}

/**
 * Display label for an actor or author id as stored on pages, versions and
 * the audit log: `service:health-sync@example` reads "health-sync (service)",
 * tailscale's `ts:` MCP prefix is dropped, everything else is unchanged.
 */
export function actorDisplayName(id: string): string {
  if (id.startsWith(SERVICE_USER_PREFIX)) return `${localPart(id.slice(SERVICE_USER_PREFIX.length))} (service)`;
  if (id.startsWith("ts:")) return id.slice(3);
  return id;
}

/** Role a service identity gets when it first appears (CURATA_SERVICE_ROLE). Never owner. */
export function serviceRole(env: Env = process.env): "admin" | "member" | "viewer" {
  const r = env.CURATA_SERVICE_ROLE?.trim().toLowerCase();
  return r === "admin" || r === "viewer" ? r : "member";
}

/** CURATA_DISABLE_API_KEYS: turns off curata's own `ck_` API keys. */
export function apiKeysDisabled(env: Env = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.CURATA_DISABLE_API_KEYS?.trim() ?? "");
}

/** CURATA_PROTECT_PUBLIC_PAGES: in `header` mode, put `/p/` and the other public surfaces behind sign-in too. */
export function protectPublicPages(env: Env = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.CURATA_PROTECT_PUBLIC_PAGES?.trim() ?? "");
}

/**
 * CURATA_SIGN_OUT_URL: where the Sign out link goes in the trusted-header
 * modes (the proxy owns the session, so only it can end it). Only a
 * root-relative path or an http(s) URL is accepted.
 */
export function signOutUrl(env: Env = process.env): string | null {
  const url = env.CURATA_SIGN_OUT_URL?.trim();
  if (!url) return null;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (/^https?:\/\/[^\s]+$/i.test(url)) return url;
  return null;
}

/**
 * actorId an MCP call is recorded under. Tailscale keeps its historic `ts:`
 * prefix so existing audit rows and labels line up; `header` mode records
 * the userId itself, so a service shows as `service:<id>`.
 */
export function trustedActorId(mode: TrustedHeaderMode, identity: TrustedIdentity): string {
  if (mode === "tailscale") return `ts:${identity.kind === "person" ? identity.email : identity.serviceId}`;
  return identity.userId;
}

/** 401 hint for the MCP routes, naming what this AUTH_MODE expects. */
export function mcpUnauthorizedHint(authMode: string | undefined, env: Env = process.env): string {
  if (authMode === "tailscale") {
    return "In tailscale auth mode, identity headers only exist on the https:// Tailscale-served URL — plain http:// will always 401. Otherwise pass Authorization: Bearer <api key>.";
  }
  if (authMode === "header") {
    return apiKeysDisabled(env)
      ? "This instance trusts identity set by its auth proxy. Reach it through the proxy, with whatever credential the proxy accepts."
      : "This instance trusts identity set by its auth proxy. Reach it through the proxy, or pass Authorization: Bearer <api key>.";
  }
  return "Pass Authorization: Bearer <api key>.";
}
