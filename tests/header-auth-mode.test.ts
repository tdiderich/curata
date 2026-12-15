import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { createHash } from "crypto";
import { testDb } from "./setup";
import { createTestOrg, createTestApiKey } from "./helpers";

// AUTH_MODE is read when @/lib/auth loads, so header mode has to be in the
// environment before any import below. Restored in afterAll.
const saved = vi.hoisted(() => {
  const keys = ["AUTH_MODE", "CURATA_TRUSTED_EMAIL_HEADER", "CURATA_TRUSTED_NAME_HEADER", "CURATA_TRUSTED_KIND_HEADER"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.AUTH_MODE = "header";
  process.env.CURATA_TRUSTED_EMAIL_HEADER = "x-auth-email";
  process.env.CURATA_TRUSTED_NAME_HEADER = "x-auth-name";
  process.env.CURATA_TRUSTED_KIND_HEADER = "x-auth-kind";
  return prev;
});

// next/headers has no request outside Next; tests set the incoming headers.
const req = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => req.headers }));

vi.mock("@/lib/db", async () => {
  const { testDb } = await import("./setup");
  return { db: testDb };
});

vi.mock("@/lib/kazam", async (importOriginal) => {
  const os = await import("os");
  const path = await import("path");
  const tmpDir = path.join(os.tmpdir(), `curata-test-header-auth-${process.pid}`);
  return {
    ...(await importOriginal<typeof import("@/lib/kazam")>()),
    sitePath: () => tmpDir,
    buildSite: vi.fn().mockResolvedValue(""),
    validateContent: vi.fn().mockResolvedValue([]),
    validateContentSplit: vi.fn().mockResolvedValue({ errors: [], warnings: [] }),
    checkUnsupportedComponents: vi.fn().mockReturnValue([]),
  };
});

import { resolveOrg, resolveCurrentUser, resolveOrgFromApiKey, TRUSTED_HEADER_MODE } from "@/lib/auth";
import { GET as plainGET, POST as plainPOST } from "@/app/api/mcp/route";
import { POST as keysPOST } from "@/app/api/keys/route";
import { trustActorLabel } from "@/lib/pages";

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const PERSON_A = "person.a@example.com";
const PERSON_B = "person.b@example.com";
const SERVICE = "sync-job@example.test";

function asPerson(email: string, name?: string) {
  req.headers = new Headers({ "x-auth-email": email, "x-auth-kind": "session", ...(name ? { "x-auth-name": name } : {}) });
}
function asService(id: string, name?: string) {
  req.headers = new Headers({ "x-auth-email": id, "x-auth-kind": "service", ...(name ? { "x-auth-name": name } : {}) });
}
function signedOut() {
  req.headers = new Headers();
}

/** A request to the MCP route carrying whatever identity headers are set. */
function mcpRequest(method: "GET" | "POST", body?: unknown, extra: Record<string, string> = {}): NextRequest {
  const headers = new Headers(req.headers);
  headers.set("Content-Type", "application/json");
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new NextRequest("http://localhost/api/mcp", {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe("AUTH_MODE=header", () => {
  let orgId: string;

  beforeEach(async () => {
    orgId = (await createTestOrg({ name: "Header Org", slug: "header-org" })).id;
    signedOut();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is a trusted-header mode", () => {
    expect(TRUSTED_HEADER_MODE).toBe("header");
  });

  describe("people", () => {
    it("signs nobody in without the header", async () => {
      expect(await resolveOrg()).toBeNull();
      expect(await resolveCurrentUser()).toBeNull();
    });

    it("makes the first person owner and later people members, by lowercased email", async () => {
      asPerson("Person.A@Example.com");
      expect(await resolveOrg()).toMatchObject({ orgId, userId: PERSON_A, role: "owner" });

      asPerson(PERSON_B);
      expect(await resolveOrg()).toMatchObject({ userId: PERSON_B, role: "member" });

      // Same person, different capitals: same member, not a stranger.
      asPerson("PERSON.A@EXAMPLE.COM");
      expect(await resolveOrg()).toMatchObject({ userId: PERSON_A, role: "owner" });
      expect(await testDb.orgMember.count({ where: { orgId } })).toBe(2);
    });

    it("reports the name header as the current user's name", async () => {
      asPerson(PERSON_A, "Person A");
      expect(await resolveCurrentUser()).toEqual({ id: PERSON_A, email: PERSON_A, name: "Person A" });
    });
  });

  describe("services", () => {
    it("act as themselves under a service: id, as a member, never the first owner", async () => {
      asService(SERVICE);
      const ctx = await resolveOrg();
      expect(ctx).toMatchObject({ orgId, userId: `service:${SERVICE}`, role: "member" });

      // The service arriving first must not stop the first person becoming owner.
      asPerson(PERSON_A);
      expect((await resolveOrg())!.role).toBe("owner");
    });

    it("take CURATA_SERVICE_ROLE on first sight", async () => {
      vi.stubEnv("CURATA_SERVICE_ROLE", "viewer");
      asService(SERVICE);
      expect((await resolveOrg())!.role).toBe("viewer");
    });

    it("are refused when CURATA_TRUSTED_SERVICES does not list them", async () => {
      vi.stubEnv("CURATA_TRUSTED_SERVICES", "someone-else@example.test");
      asService(SERVICE);
      expect(await resolveOrg()).toBeNull();
    });

    it("never pick up a person's membership with the same address", async () => {
      asPerson(SERVICE);
      await resolveOrg();
      await testDb.orgMember.update({ where: { orgId_userId: { orgId, userId: SERVICE } }, data: { role: "admin" } });
      asService(SERVICE);
      expect(await resolveOrg()).toMatchObject({ userId: `service:${SERVICE}`, role: "member" });
    });

    it("show up as the service on what they write", async () => {
      asService(SERVICE, "Nightly sync");
      expect(await resolveCurrentUser()).toEqual({ id: `service:${SERVICE}`, email: SERVICE, name: "Nightly sync" });

      const res = await plainPOST(mcpRequest("POST", {
        tool: "write_page",
        args: { slug: "synced-page", yaml: "title: Synced\nshell: document\ncomponents: []\n" },
      }));
      expect(res.status).toBe(200);
      const page = await testDb.page.findFirst({ where: { orgId, slug: "synced-page" } });
      expect(page!.createdBy).toBe(`service:${SERVICE}`);
      expect(trustActorLabel(page!.createdBy)).toBe("sync-job (service)");
    });
  });

  describe("services by shared key", () => {
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    beforeEach(() => {
      vi.stubEnv("CURATA_SERVICE_NAME_HEADER", "x-job-name");
      vi.stubEnv("CURATA_SERVICE_KEY_HEADER", "x-job-key");
      vi.stubEnv("CURATA_SERVICE_KEYS", `keyed-job=${sha("job-secret")}`);
    });

    it("write as the service, without the proxy's headers", async () => {
      req.headers = new Headers({ "x-job-name": "keyed-job", "x-job-key": "job-secret" });
      expect(await resolveOrg()).toMatchObject({ userId: "service:keyed-job", role: "member" });
      const res = await plainPOST(mcpRequest("POST", {
        tool: "write_page",
        args: { slug: "keyed-page", yaml: "title: Keyed\nshell: document\ncomponents: []\n" },
      }));
      expect(res.status).toBe(200);
      const page = await testDb.page.findFirst({ where: { orgId, slug: "keyed-page" } });
      expect(page!.createdBy).toBe("service:keyed-job");
    });

    it("get nothing with a bad key, even alongside a person's headers", async () => {
      req.headers = new Headers({ "x-auth-email": PERSON_A, "x-job-name": "keyed-job", "x-job-key": "wrong" });
      expect(await resolveOrg()).toBeNull();
      expect((await plainGET(mcpRequest("GET"))).status).toBe(401);
      expect(await testDb.orgMember.count({ where: { orgId } })).toBe(0);
    });
  });

  describe("MCP", () => {
    it("401s without identity and says what to do", async () => {
      const res = await plainGET(mcpRequest("GET"));
      expect(res.status).toBe(401);
      expect((await res.json()).hint).toContain("auth proxy");
    });

    it("accepts proxy identity", async () => {
      asPerson(PERSON_A);
      const res = await plainGET(mcpRequest("GET"));
      expect(res.status).toBe(200);
    });

    it("clamps a viewer to read-only", async () => {
      asPerson(PERSON_A);
      await resolveOrg();
      asPerson(PERSON_B);
      await resolveOrg();
      await testDb.orgMember.update({ where: { orgId_userId: { orgId, userId: PERSON_B } }, data: { role: "viewer" } });
      const res = await plainPOST(mcpRequest("POST", {
        tool: "write_page",
        args: { slug: "viewer-page", yaml: "title: No\nshell: document\ncomponents: []\n" },
      }));
      expect(res.status).toBe(403);
    });
  });

  describe("CURATA_DISABLE_API_KEYS", () => {
    it("leaves API keys working while off", async () => {
      const { key } = await createTestApiKey(orgId);
      expect(await resolveOrgFromApiKey(key)).not.toBeNull();
      const res = await plainGET(mcpRequest("GET", undefined, { Authorization: `Bearer ${key}` }));
      expect(res.status).toBe(200);
    });

    it("stops every existing key and refuses new ones when on", async () => {
      const { key } = await createTestApiKey(orgId);
      vi.stubEnv("CURATA_DISABLE_API_KEYS", "true");

      expect(await resolveOrgFromApiKey(key)).toBeNull();
      const mcp = await plainGET(mcpRequest("GET", undefined, { Authorization: `Bearer ${key}` }));
      expect(mcp.status).toBe(401);

      asPerson(PERSON_A);
      const create = await keysPOST(new NextRequest("http://localhost/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "nope" }),
      }));
      expect(create.status).toBe(403);
      expect(await testDb.apiKey.count({ where: { orgId, name: "nope" } })).toBe(0);
    });
  });
});
