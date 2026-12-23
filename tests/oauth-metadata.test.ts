import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The discovery documents MCP clients (Claude.ai, ChatGPT connectors) read
// before signing in. @clerk/mcp-tools builds them and its defaults change
// between majors, so the full output is pinned here.

const FRONTEND_API = "clerk.example.com";
const PUBLISHABLE_KEY = `pk_test_${Buffer.from(`${FRONTEND_API}$`).toString("base64")}`;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
};

const importResource = () => import("@/app/api/well-known/oauth-protected-resource/route");
const importAuthServer = () => import("@/app/api/well-known/oauth-authorization-server/route");

// What the route sees behind the proxy: an internal bind address in the URL,
// the public host in the forwarded headers.
function proxied(path: string): Request {
  return new Request(`http://0.0.0.0:8080${path}`, {
    headers: { "x-forwarded-host": "curata.example.com", "x-forwarded-proto": "https" },
  });
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("AUTH_MODE", "clerk");
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", PUBLISHABLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("protected-resource metadata", () => {
  it.each([
    "/api/well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource/api/mcp/stream",
  ])("names the bare public origin as the resource for %s", async (path) => {
    const { GET } = await importResource();
    const res = await GET(proxied(path));

    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject(CORS);
    expect(await res.json()).toEqual({
      resource: "https://curata.example.com",
      authorization_servers: [`https://${FRONTEND_API}`],
      bearer_methods_supported: ["header"],
      scopes_supported: ["email", "profile", "user:org:read"],
    });
  });

  it("answers the CORS preflight", async () => {
    const { OPTIONS } = await importResource();
    const res = await OPTIONS();
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject(CORS);
  });
});

describe("authorization-server metadata", () => {
  it("proxies the document from Clerk's frontend API", async () => {
    const document = { issuer: `https://${FRONTEND_API}` };
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      requested.push(String(url));
      return Response.json(document);
    });

    const { GET } = await importAuthServer();
    const res = await GET();

    expect(requested).toEqual([`https://${FRONTEND_API}/.well-known/oauth-authorization-server`]);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject(CORS);
    expect(await res.json()).toEqual(document);
  });

  it("answers the CORS preflight", async () => {
    const { OPTIONS } = await importAuthServer();
    const res = await OPTIONS();
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject(CORS);
  });
});

it("404s both documents outside clerk mode", async () => {
  vi.stubEnv("AUTH_MODE", "none");
  const [resource, authServer] = await Promise.all([importResource(), importAuthServer()]);
  expect((await resource.GET(proxied("/.well-known/oauth-protected-resource"))).status).toBe(404);
  expect((await resource.OPTIONS()).status).toBe(404);
  expect((await authServer.GET()).status).toBe(404);
  expect((await authServer.OPTIONS()).status).toBe(404);
});
