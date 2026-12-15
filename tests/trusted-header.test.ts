import { describe, it, expect } from "vitest";
import { createHash } from "crypto";
import {
  actorDisplayName,
  digestsEqual,
  readServiceKeyIdentity,
  serviceKeyConfig,
  apiKeysDisabled,
  decodeHeaderName,
  devFallbackIdentity,
  mcpUnauthorizedHint,
  protectPublicPages,
  readTrustedIdentity,
  resolveTrustedIdentity,
  serviceRole,
  signOutUrl,
  trustedActorId,
  trustedHeaderConfig,
  trustedHeaderMode,
} from "@/lib/trusted-header";
import { authModeStartupWarning } from "@/lib/auth-mode-check";
import { headerModeAllows } from "@/middleware";
import { createExportNonce } from "@/lib/export-nonce";

// Generic header names: nothing deployment-specific belongs in these tests.
const ENV = {
  AUTH_MODE: "header",
  CURATA_TRUSTED_EMAIL_HEADER: "X-Auth-Email",
  CURATA_TRUSTED_NAME_HEADER: "X-Auth-Name",
  CURATA_TRUSTED_KIND_HEADER: "X-Auth-Kind",
};

function hdrs(init: Record<string, string> = {}): Headers {
  return new Headers(init);
}

describe("trustedHeaderMode / trustedHeaderConfig", () => {
  it("is on only for tailscale and header", () => {
    expect(trustedHeaderMode("tailscale")).toBe("tailscale");
    expect(trustedHeaderMode("header")).toBe("header");
    for (const m of ["none", "oauth", "clerk", undefined, ""]) expect(trustedHeaderMode(m)).toBeNull();
  });

  it("fails closed in header mode when no email header is configured", async () => {
    expect(trustedHeaderConfig("header", { AUTH_MODE: "header" })).toBeNull();
    expect(await resolveTrustedIdentity(hdrs({ "x-auth-email": "a@example.com" }), "header", { AUTH_MODE: "header" })).toBeNull();
  });

  it("reads header names from env, case-insensitively", () => {
    const c = trustedHeaderConfig("header", ENV)!;
    expect(c.emailHeader).toBe("x-auth-email");
    expect(c.nameHeader).toBe("x-auth-name");
    expect(c.kindHeader).toBe("x-auth-kind");
    expect(c.serviceKind).toBe("service");
    expect(c.allowedServices).toBeNull();
  });

  it("keeps tailscale on its fixed headers, without lowercasing", () => {
    const c = trustedHeaderConfig("tailscale", {})!;
    expect(c.emailHeader).toBe("tailscale-user-login");
    const id = readTrustedIdentity(hdrs({ "tailscale-user-login": "Mixed@Example.com" }), c);
    expect(id).toMatchObject({ kind: "person", userId: "Mixed@Example.com" });
  });
});

describe("readTrustedIdentity: people", () => {
  const config = trustedHeaderConfig("header", ENV)!;

  it("lowercases and trims the email", () => {
    const id = readTrustedIdentity(hdrs({ "X-Auth-Email": "  Person.A@Example.COM " }), config);
    expect(id).toEqual({ kind: "person", userId: "person.a@example.com", email: "person.a@example.com", name: "person.a@example.com" });
  });

  it("returns null with no header, an empty one, or a malformed one", () => {
    expect(readTrustedIdentity(hdrs(), config)).toBeNull();
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "   " }), config)).toBeNull();
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "two words@example.com" }), config)).toBeNull();
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "a".repeat(321) }), config)).toBeNull();
  });

  it("never lets a person's header produce a service id", () => {
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "service:bot@example.com" }), config)).toBeNull();
  });

  it("uses the name header, decoding RFC 2047 encoded-words", () => {
    const plain = readTrustedIdentity(hdrs({ "x-auth-email": "a@example.com", "x-auth-name": "Person A" }), config);
    expect(plain!.name).toBe("Person A");
    const b64 = Buffer.from("Zoë Ñ", "utf8").toString("base64");
    const encoded = readTrustedIdentity(hdrs({ "x-auth-email": "a@example.com", "x-auth-name": `=?utf-8?b?${b64}?=` }), config);
    expect(encoded!.name).toBe("Zoë Ñ");
  });

  it("decodes Q encoded-words and leaves malformed ones alone", () => {
    expect(decodeHeaderName("=?UTF-8?Q?Ren=C3=A9_A?=")).toBe("René A");
    expect(decodeHeaderName("=?utf-8?b?not base64!?=")).toBe("=?utf-8?b?not base64!?=");
    expect(decodeHeaderName("Plain\u0007Name")).toBe("PlainName");
    expect(decodeHeaderName(null)).toBe("");
  });

  it("treats non-service kinds as a person", () => {
    for (const kind of ["session", "token", ""]) {
      const id = readTrustedIdentity(hdrs({ "x-auth-email": "a@example.com", "x-auth-kind": kind }), config);
      expect(id!.kind).toBe("person");
    }
  });
});

describe("readTrustedIdentity: services", () => {
  it("marks the configured kind as a service with a service: userId", () => {
    const config = trustedHeaderConfig("header", ENV)!;
    const id = readTrustedIdentity(hdrs({ "x-auth-email": "Sync-Job@Example.Test", "x-auth-kind": "Service" }), config);
    expect(id).toEqual({ kind: "service", userId: "service:sync-job@example.test", serviceId: "sync-job@example.test", name: "sync-job" });
  });

  it("uses the name header for the display name when it says more than the id", () => {
    const config = trustedHeaderConfig("header", ENV)!;
    const id = readTrustedIdentity(hdrs({ "x-auth-email": "sync-job@example.test", "x-auth-kind": "service", "x-auth-name": "Nightly sync" }), config);
    expect(id!.name).toBe("Nightly sync");
  });

  it("honors a custom service kind value", () => {
    const config = trustedHeaderConfig("header", { ...ENV, CURATA_TRUSTED_SERVICE_KIND: "machine" })!;
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "j@example.test", "x-auth-kind": "service" }), config)!.kind).toBe("person");
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "j@example.test", "x-auth-kind": "machine" }), config)!.kind).toBe("service");
  });

  it("refuses a service missing from CURATA_TRUSTED_SERVICES", () => {
    const config = trustedHeaderConfig("header", { ...ENV, CURATA_TRUSTED_SERVICES: "sync-job@example.test, other@example.test" })!;
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "sync-job@example.test", "x-auth-kind": "service" }), config)!.kind).toBe("service");
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "rogue@example.test", "x-auth-kind": "service" }), config)).toBeNull();
  });

  it("is never a service without a kind header configured", () => {
    const { CURATA_TRUSTED_KIND_HEADER: _unused, ...noKind } = ENV;
    void _unused;
    const config = trustedHeaderConfig("header", noKind)!;
    expect(readTrustedIdentity(hdrs({ "x-auth-email": "j@example.test", "x-auth-kind": "service" }), config)!.kind).toBe("person");
  });

  it("gets CURATA_SERVICE_ROLE on first sight, never owner", () => {
    expect(serviceRole({})).toBe("member");
    expect(serviceRole({ CURATA_SERVICE_ROLE: "admin" })).toBe("admin");
    expect(serviceRole({ CURATA_SERVICE_ROLE: "viewer" })).toBe("viewer");
    expect(serviceRole({ CURATA_SERVICE_ROLE: "owner" })).toBe("member");
  });
});

describe("dev fallback", () => {
  it("only applies in development", () => {
    expect(devFallbackIdentity({ NODE_ENV: "production", CURATA_DEV_USER: "dev@example.com" })).toBeNull();
    expect(devFallbackIdentity({ NODE_ENV: "development", CURATA_DEV_USER: "Dev@Example.com" })!.userId).toBe("dev@example.com");
    expect(devFallbackIdentity({ NODE_ENV: "development", TAILSCALE_DEV_USER: "ts@example.com" })!.userId).toBe("ts@example.com");
  });

  it("loses to a real header", async () => {
    const id = await resolveTrustedIdentity(hdrs({ "x-auth-email": "real@example.com" }), "header", { ...ENV, NODE_ENV: "development", CURATA_DEV_USER: "dev@example.com" });
    expect(id!.userId).toBe("real@example.com");
  });
});

describe("labels and hints", () => {
  it("labels service actors, strips the tailscale prefix, leaves the rest", () => {
    expect(actorDisplayName("service:sync-job@example.test")).toBe("sync-job (service)");
    expect(actorDisplayName("ts:a@example.com")).toBe("a@example.com");
    expect(actorDisplayName("a@example.com")).toBe("a@example.com");
  });

  it("records MCP actors as ts:<login> in tailscale mode and the userId in header mode", () => {
    const person = { kind: "person" as const, userId: "a@example.com", email: "a@example.com", name: "A" };
    const service = { kind: "service" as const, userId: "service:j@example.test", serviceId: "j@example.test", name: "j" };
    expect(trustedActorId("tailscale", person)).toBe("ts:a@example.com");
    expect(trustedActorId("header", person)).toBe("a@example.com");
    expect(trustedActorId("header", service)).toBe("service:j@example.test");
  });

  it("only mentions API keys while they are on", () => {
    expect(mcpUnauthorizedHint("header", {})).toContain("api key");
    expect(mcpUnauthorizedHint("header", { CURATA_DISABLE_API_KEYS: "true" })).not.toContain("api key");
  });
});

describe("switches", () => {
  it("parses CURATA_DISABLE_API_KEYS and CURATA_PROTECT_PUBLIC_PAGES as booleans, off by default", () => {
    expect(apiKeysDisabled({})).toBe(false);
    expect(apiKeysDisabled({ CURATA_DISABLE_API_KEYS: "false" })).toBe(false);
    for (const v of ["1", "true", "TRUE", "yes", "on"]) expect(apiKeysDisabled({ CURATA_DISABLE_API_KEYS: v })).toBe(true);
    expect(protectPublicPages({})).toBe(false);
    expect(protectPublicPages({ CURATA_PROTECT_PUBLIC_PAGES: "1" })).toBe(true);
  });

  it("accepts only a root-relative path or an http(s) URL for CURATA_SIGN_OUT_URL", () => {
    expect(signOutUrl({})).toBeNull();
    expect(signOutUrl({ CURATA_SIGN_OUT_URL: "/auth/logout" })).toBe("/auth/logout");
    expect(signOutUrl({ CURATA_SIGN_OUT_URL: "https://sso.example.com/logout?x=1" })).toBe("https://sso.example.com/logout?x=1");
    expect(signOutUrl({ CURATA_SIGN_OUT_URL: "javascript:alert(1)" })).toBeNull();
    expect(signOutUrl({ CURATA_SIGN_OUT_URL: "//evil.example.com" })).toBeNull();
  });
});

describe("authModeStartupWarning: header mode", () => {
  it("warns when header mode has no email header, in any environment", () => {
    expect(authModeStartupWarning({ AUTH_MODE: "header" })).toContain("CURATA_TRUSTED_EMAIL_HEADER");
    expect(authModeStartupWarning({ AUTH_MODE: "header", NODE_ENV: "development" })).toContain("CURATA_TRUSTED_EMAIL_HEADER");
    expect(authModeStartupWarning({ AUTH_MODE: "header", CURATA_TRUSTED_EMAIL_HEADER: "x-auth-email", NODE_ENV: "production" })).toBeNull();
  });
});

describe("headerModeAllows: every route protected by default", () => {
  const signedIn = () => hdrs({ "x-auth-email": "a@example.com" });

  it("refuses any app route without identity, including ones no list names", async () => {
    for (const path of ["/dashboard", "/settings", "/pages/x", "/review", "/api/pages", "/api/keys", "/some-future-route", "/sign-in", "/"]) {
      expect(await headerModeAllows(path, hdrs(), undefined, ENV)).toBe(false);
    }
  });

  it("lets a signed-in request through anywhere", async () => {
    for (const path of ["/dashboard", "/api/pages", "/some-future-route", "/p/org/page"]) {
      expect(await headerModeAllows(path, signedIn(), undefined, ENV)).toBe(true);
    }
  });

  it("refuses everything when the email header is not configured", async () => {
    expect(await headerModeAllows("/dashboard", signedIn(), undefined, { AUTH_MODE: "header" })).toBe(false);
  });

  it("always lets the health check through", async () => {
    expect(await headerModeAllows("/api/health", hdrs(), undefined, ENV)).toBe(true);
  });

  it("leaves /p/ and its discovery surfaces open unless CURATA_PROTECT_PUBLIC_PAGES is on", async () => {
    const surfaces = ["/p/org/page", "/p/org/page.md", "/api/og/x", "/llms.txt", "/robots.txt", "/.well-known/api-catalog"];
    for (const path of surfaces) expect(await headerModeAllows(path, hdrs(), undefined, ENV)).toBe(true);
    const locked = { ...ENV, CURATA_PROTECT_PUBLIC_PAGES: "true" };
    for (const path of surfaces) expect(await headerModeAllows(path, hdrs(), undefined, locked)).toBe(false);
    expect(await headerModeAllows("/p/org/page", signedIn(), undefined, locked)).toBe(true);
  });

  it("passes a bearer token on to the MCP routes only while API keys are on", async () => {
    const bearer = hdrs({ authorization: "Bearer ck_something" });
    for (const path of ["/api/mcp", "/api/mcp/stream", "/mcp"]) {
      expect(await headerModeAllows(path, bearer, undefined, ENV)).toBe(true);
      expect(await headerModeAllows(path, bearer, undefined, { ...ENV, CURATA_DISABLE_API_KEYS: "true" })).toBe(false);
    }
    // A bearer token is not a pass for the rest of the app.
    expect(await headerModeAllows("/api/pages", bearer, undefined, ENV)).toBe(false);
  });

  it("lets the PDF exporter in with a valid signed nonce, not without", async () => {
    const nonce = await createExportNonce("org-1", "some-page");
    expect(await headerModeAllows("/export-preview/some-page", hdrs(), new URLSearchParams({ nonce }), ENV)).toBe(true);
    expect(await headerModeAllows("/export-preview/some-page", hdrs(), new URLSearchParams({ nonce: "forged" }), ENV)).toBe(false);
    expect(await headerModeAllows("/export-preview/some-page", hdrs(), undefined, ENV)).toBe(false);
  });
});

describe("service identity by shared key", () => {
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const KEY_ENV = {
    ...ENV,
    CURATA_SERVICE_NAME_HEADER: "X-Job-Name",
    CURATA_SERVICE_KEY_HEADER: "X-Job-Key",
    CURATA_SERVICE_KEYS: `sync-job=${sha("right-key")}, other-job=${sha("other-key")}`,
  };

  it("is off unless all three settings are present, and skips malformed entries", () => {
    expect(serviceKeyConfig(ENV)).toBeNull();
    expect(serviceKeyConfig({ ...KEY_ENV, CURATA_SERVICE_KEY_HEADER: "" })).toBeNull();
    expect(serviceKeyConfig({ ...KEY_ENV, CURATA_SERVICE_KEYS: "sync-job=not-a-hash,=abc,junk" })).toBeNull();
    const c = serviceKeyConfig({ ...KEY_ENV, CURATA_SERVICE_KEYS: `Sync-Job=${sha("k").toUpperCase()},bad=xyz` })!;
    expect([...c.keys.keys()]).toEqual(["sync-job"]);
    expect(c.nameHeader).toBe("x-job-name");
  });

  it("gives the right key its service identity", async () => {
    const id = await resolveTrustedIdentity(hdrs({ "x-job-name": "Sync-Job", "x-job-key": "right-key" }), "header", KEY_ENV);
    expect(id).toEqual({ kind: "service", userId: "service:sync-job", serviceId: "sync-job", name: "sync-job" });
  });

  it("fails closed on a wrong, missing or unknown key, never falling back to a person or the dev user", async () => {
    const env = { ...KEY_ENV, NODE_ENV: "development", CURATA_DEV_USER: "dev@example.com" };
    const person = { "x-auth-email": "a@example.com" };
    for (const h of [
      { ...person, "x-job-name": "sync-job", "x-job-key": "wrong-key" },
      { ...person, "x-job-name": "sync-job", "x-job-key": "other-key" },
      { ...person, "x-job-name": "sync-job" },
      { ...person, "x-job-key": "right-key" },
      { ...person, "x-job-name": "nobody", "x-job-key": "right-key" },
    ]) {
      expect(await resolveTrustedIdentity(hdrs(h), "header", env)).toBeNull();
    }
  });

  it("leaves requests without either header to the proxy's person headers", async () => {
    const id = await resolveTrustedIdentity(hdrs({ "x-auth-email": "a@example.com" }), "header", KEY_ENV);
    expect(id!.kind).toBe("person");
  });

  it("is ignored in tailscale mode and while switched off", async () => {
    const h = hdrs({ "x-job-name": "sync-job", "x-job-key": "right-key", "tailscale-user-login": "t@example.com" });
    expect((await resolveTrustedIdentity(h, "tailscale", KEY_ENV))!.userId).toBe("t@example.com");
    expect(await resolveTrustedIdentity(hdrs({ "x-job-name": "sync-job", "x-job-key": "right-key" }), "header", ENV)).toBeNull();
  });

  it("returns invalid, not null, for an attempted but bad key", async () => {
    const c = serviceKeyConfig(KEY_ENV)!;
    expect(await readServiceKeyIdentity(hdrs(), c)).toBeNull();
    expect(await readServiceKeyIdentity(hdrs({ "x-job-name": "sync-job", "x-job-key": "nope" }), c)).toBe("invalid");
  });

  it("compares digests exactly", () => {
    expect(digestsEqual(sha("a"), sha("a"))).toBe(true);
    expect(digestsEqual(sha("a"), sha("b"))).toBe(false);
    expect(digestsEqual("ab", "abc")).toBe(false);
  });

  it("lets a keyed job past the protect-all gate, and stops a bad key", async () => {
    expect(await headerModeAllows("/api/pages", hdrs({ "x-job-name": "sync-job", "x-job-key": "right-key" }), undefined, KEY_ENV)).toBe(true);
    expect(await headerModeAllows("/api/pages", hdrs({ "x-auth-email": "a@example.com", "x-job-name": "sync-job", "x-job-key": "bad" }), undefined, KEY_ENV)).toBe(false);
  });
});
