import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { createTestOrg } from "./helpers";

// tailscale mode now runs on the shared trusted-header code; these pin the
// behavior existing tailscale deployments rely on. AUTH_MODE must be set
// before @/lib/auth loads; restored in afterAll.
const saved = vi.hoisted(() => {
  const prev = process.env.AUTH_MODE;
  process.env.AUTH_MODE = "tailscale";
  return prev;
});

const req = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => req.headers }));

vi.mock("@/lib/db", async () => {
  const { testDb } = await import("./setup");
  return { db: testDb };
});

import { resolveOrg, resolveCurrentUser, getTailscaleIdentity } from "@/lib/auth";

afterAll(() => {
  if (saved === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = saved;
});

describe("AUTH_MODE=tailscale (unchanged)", () => {
  let orgId: string;
  beforeEach(async () => {
    orgId = (await createTestOrg({ slug: "ts-org" })).id;
    req.headers = new Headers();
  });

  it("reads Tailscale-User-Login, keeps its casing, first user owner", async () => {
    req.headers = new Headers({ "Tailscale-User-Login": "First@Example.com", "Tailscale-User-Name": "First User" });
    expect(await resolveOrg()).toMatchObject({ orgId, userId: "First@Example.com", role: "owner" });
    expect(await resolveCurrentUser()).toEqual({ id: "First@Example.com", email: "First@Example.com", name: "First User" });

    req.headers = new Headers({ "Tailscale-User-Login": "second@example.com" });
    expect(await resolveOrg()).toMatchObject({ userId: "second@example.com", role: "member" });
  });

  it("ignores the header-mode settings and never makes a service", async () => {
    vi.stubEnv("CURATA_TRUSTED_EMAIL_HEADER", "x-auth-email");
    vi.stubEnv("CURATA_TRUSTED_KIND_HEADER", "x-auth-kind");
    req.headers = new Headers({ "x-auth-email": "someone@example.com", "x-auth-kind": "service" });
    expect(await resolveOrg()).toBeNull();
    req.headers = new Headers({ "Tailscale-User-Login": "job@example.com", "x-auth-kind": "service" });
    expect((await resolveOrg())!.userId).toBe("job@example.com");
    vi.unstubAllEnvs();
  });

  it("still serves the profile picture through the old helper", async () => {
    req.headers = new Headers({ "Tailscale-User-Login": "a@example.com", "Tailscale-User-Profile-Pic": "https://example.com/a.png" });
    expect(await getTailscaleIdentity()).toEqual({ login: "a@example.com", name: "a@example.com", profilePic: "https://example.com/a.png" });
  });
});
