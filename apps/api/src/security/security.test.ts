import { afterEach, describe, expect, it } from "vitest";
import { ErrorResponse } from "@osp/contracts";
import {
  buildTestApp,
  entraTestAuth,
  fakeAuthAs,
  initVault,
  originHeader,
  testUser,
  type TestApp,
} from "../test-utils";
import { originAllowed, rateLimitScope, RATE_LIMITS } from "./index";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §2/§4/§5) — security headers,
 * Origin (CSRF) check, rate limiting and the production credential-export block.
 */

const PLANNER = testUser(["Planner"], "Pat Planner");
const SPRINT = { name: "S", start_date: "2026-06-01", end_date: "2026-06-14" };
const PROD = { production: true, trustProxy: 1, rateLimit: false } as const;

/** entra mode, every request acts as `user`, Origin check ON (the production shape). */
function entraAs(user: ReturnType<typeof testUser> | null, publicUrl = "https://opaltakt.example.com") {
  const base = fakeAuthAs(user);
  return { ...base, config: { ...base.config, publicUrl }, originCheck: true } as ReturnType<typeof entraTestAuth> &
    typeof base;
}

describe("§5 security headers", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  const expectBase = (headers: Record<string, unknown>): void => {
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  };

  it("every API response carries them, with Cache-Control: no-store — success, error, 404 and public alike", async () => {
    t = await buildTestApp();
    for (const [method, url, status] of [
      ["GET", "/api/sprints", 200],
      ["GET", "/api/version", 200],
      ["GET", "/api/sprints/999999", 404],
      ["GET", "/api/no-such-route", 404],
      ["POST", "/api/sprints", 400],
    ] as const) {
      const res = await t.app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expectBase(res.headers);
      expect(res.headers["cache-control"], `${method} ${url}`).toBe("no-store");
    }
  });

  it("/health carries the base headers but no no-store (it is not under /api)", async () => {
    t = await buildTestApp();
    const res = await t.app.inject({ method: "GET", url: "/health" });
    expectBase(res.headers);
    expect(res.headers["cache-control"]).toBeUndefined();
  });

  it("rejections by the auth gate carry them too (401 / 403)", async () => {
    t = await buildTestApp({ auth: fakeAuthAs(null) });
    const res = await t.app.inject({ method: "GET", url: "/api/sprints" });
    expect(res.statusCode).toBe(401);
    expectBase(res.headers);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("no CORS headers are ever emitted", async () => {
    t = await buildTestApp();
    const res = await t.app.inject({
      method: "GET",
      url: "/api/sprints",
      headers: { origin: "https://evil.example.test" },
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });
});

describe("§5 Origin check — pure predicate", () => {
  const ALLOWED = "https://opaltakt.example.com";
  it("Origin must equal the allowed origin exactly", () => {
    expect(originAllowed({ origin: ALLOWED }, ALLOWED)).toBe(true);
    for (const origin of [
      "https://evil.example.test",
      "http://opaltakt.example.com",
      "https://opaltakt.example.com:8443",
      "https://opaltakt.example.com.evil.test",
      "https://opaltakt.example.com/",
      "null",
    ]) {
      expect(originAllowed({ origin }, ALLOWED), origin).toBe(false);
    }
  });

  it("without Origin, Referer is compared by parsed origin (no prefix trick)", () => {
    expect(originAllowed({ referer: `${ALLOWED}/sprints/7?x=1` }, ALLOWED)).toBe(true);
    expect(originAllowed({ referer: ALLOWED }, ALLOWED)).toBe(true);
    expect(originAllowed({ referer: "https://opaltakt.example.com.evil.test/x" }, ALLOWED)).toBe(false);
    expect(originAllowed({ referer: "https://opaltakt.example.com@evil.test/x" }, ALLOWED)).toBe(false);
    expect(originAllowed({ referer: "not a url" }, ALLOWED)).toBe(false);
    expect(originAllowed({}, ALLOWED)).toBe(false);
  });

  it("a foreign Origin is never rescued by a good Referer", () => {
    expect(originAllowed({ origin: "https://evil.example.test", referer: `${ALLOWED}/` }, ALLOWED)).toBe(false);
  });
});

describe("§5 Origin check — enforced in entra mode on state-changing requests", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("allowed Origin → the request goes through", async () => {
    const auth = entraAs(PLANNER);
    t = await buildTestApp({ auth });
    const res = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT, headers: originHeader(auth.config) });
    expect(res.statusCode).toBe(201);
  });

  it("matching Referer without Origin → allowed", async () => {
    const auth = entraAs(PLANNER);
    t = await buildTestApp({ auth });
    const res = await t.app.inject({
      method: "POST",
      url: "/api/sprints",
      payload: SPRINT,
      headers: { referer: `${auth.config.publicUrl}/sprints` },
    });
    expect(res.statusCode).toBe(201);
  });

  it("missing Origin and Referer → 403 BAD_ORIGIN, nothing created", async () => {
    t = await buildTestApp({ auth: entraAs(PLANNER) });
    const res = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT });
    expect(res.statusCode).toBe(403);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("BAD_ORIGIN");
    expect(await t.repos.sprints.list()).toHaveLength(0);
  });

  it("foreign Origin → 403 BAD_ORIGIN on every state-changing method, incl. the public logout route", async () => {
    t = await buildTestApp({ auth: entraAs(PLANNER) });
    for (const [method, url] of [
      ["POST", "/api/sprints"],
      ["PUT", "/api/config"],
      ["PATCH", "/api/sprints/1"],
      ["DELETE", "/api/sprints/1"],
      ["POST", "/api/auth/logout"],
      ["POST", "/api/no-such-route"],
    ] as const) {
      const res = await t.app.inject({ method, url, headers: { origin: "https://evil.example.test" } });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(ErrorResponse.parse(res.json()).error.code, `${method} ${url}`).toBe("BAD_ORIGIN");
    }
  });

  it("is decided before the body is parsed (malformed JSON still answers BAD_ORIGIN, not 400)", async () => {
    t = await buildTestApp({ auth: entraAs(PLANNER) });
    const res = await t.app.inject({
      method: "POST",
      url: "/api/data/import",
      headers: { "content-type": "application/json", origin: "https://evil.example.test" },
      payload: "{ this is not json",
    });
    expect(res.statusCode).toBe(403);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("BAD_ORIGIN");
  });

  it("GET / HEAD / OPTIONS are never subject to it", async () => {
    t = await buildTestApp({ auth: entraAs(PLANNER) });
    expect((await t.app.inject({ method: "GET", url: "/api/sprints" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "HEAD", url: "/api/sprints" })).statusCode).toBe(200);
    const foreign = await t.app.inject({ method: "GET", url: "/api/sprints", headers: { origin: "https://evil.example.test" } });
    expect(foreign.statusCode).toBe(200);
  });

  it("the in-process internal header is exempt; a forged one is not", async () => {
    t = await buildTestApp({ auth: entraAs(null) });
    const ok = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT, headers: t.app.internalAuthHeaders() });
    expect(ok.statusCode).toBe(201);
    const forged = await t.app.inject({
      method: "POST",
      url: "/api/sprints",
      payload: SPRINT,
      headers: { "x-osp-internal-auth": "00".repeat(32) },
    });
    expect(forged.statusCode).toBe(403);
    expect(ErrorResponse.parse(forged.json()).error.code).toBe("BAD_ORIGIN");
  });

  it("the real-cookie entra path enforces it by default (no opt-in needed)", async () => {
    t = await buildTestApp({ auth: entraTestAuth() });
    const res = await t.app.inject({ method: "POST", url: "/api/auth/logout" });
    expect(res.statusCode).toBe(403);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("BAD_ORIGIN");
  });

  it("is NOT enforced in `none` mode", async () => {
    t = await buildTestApp();
    const bare = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT });
    expect(bare.statusCode).toBe(201);
    const foreign = await t.app.inject({
      method: "POST",
      url: "/api/sprints",
      payload: { ...SPRINT, name: "S2" },
      headers: { origin: "https://evil.example.test" },
    });
    expect(foreign.statusCode).toBe(201);
  });
});

describe("§4 rate limiting — scopes", () => {
  it("scope classification follows the contract table", () => {
    expect(RATE_LIMITS).toEqual({ auth: 20, vault: 10, default: 600 });
    expect(rateLimitScope("GET", "/api/auth/login")).toBe("auth");
    expect(rateLimitScope("GET", "/api/auth/callback")).toBe("auth");
    expect(rateLimitScope("GET", "/api/auth/me")).toBe("default");
    expect(rateLimitScope("POST", "/api/auth/logout")).toBe("default");
    for (const p of ["init", "unlock", "reset", "change-passphrase"]) {
      expect(rateLimitScope("POST", `/api/vault/${p}`), p).toBe("vault");
    }
    expect(rateLimitScope("POST", "/api/vault/lock")).toBe("default");
    expect(rateLimitScope("GET", "/api/vault/status")).toBe("default");
    expect(rateLimitScope("GET", "/api/sprints/:id")).toBe("default");
    expect(rateLimitScope("GET", undefined)).toBe("default");
    expect(rateLimitScope("GET", "/health")).toBeNull();
  });
});

describe("§4 rate limiting", () => {
  let t: TestApp;
  afterEach(async () => t.close());
  const ON = { production: false, trustProxy: 0, rateLimit: true } as const;

  it("is OFF by default — far more than any limit from one IP is fine", async () => {
    t = await buildTestApp();
    for (let i = 0; i < 30; i += 1) {
      expect((await t.app.inject({ method: "GET", url: "/api/auth/login" })).statusCode).toBe(302);
    }
  });

  it("sign-in endpoints: the 21st request in a minute → 429 RATE_LIMITED envelope + Retry-After", async () => {
    t = await buildTestApp({ auth: entraTestAuth(), runtime: ON });
    for (let i = 0; i < 20; i += 1) {
      expect((await t.app.inject({ method: "GET", url: "/api/auth/login" })).statusCode, `#${i + 1}`).toBe(302);
    }
    const res = await t.app.inject({ method: "GET", url: "/api/auth/login" });
    expect(res.statusCode).toBe(429);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("RATE_LIMITED");
    const retryAfter = Number(res.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    // The limited response still carries the security headers.
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    // login and callback share the sign-in budget …
    expect((await t.app.inject({ method: "GET", url: "/api/auth/callback?code=x&state=y" })).statusCode).toBe(429);
    // … but an exhausted sign-in budget does not lock out the rest of the API.
    expect((await t.app.inject({ method: "GET", url: "/api/version" })).statusCode).toBe(200);
  });

  it("runs BEFORE the auth gate: an anonymous flood gets 429, not an endless stream of 401s", async () => {
    t = await buildTestApp({ auth: fakeAuthAs(null), runtime: ON, rateLimits: { default: 3 } });
    for (let i = 0; i < 3; i += 1) {
      expect((await t.app.inject({ method: "GET", url: "/api/sprints" })).statusCode).toBe(401);
    }
    const res = await t.app.inject({ method: "GET", url: "/api/sprints" });
    expect(res.statusCode).toBe(429);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("RATE_LIMITED");
    // Unmatched URLs count against the same budget (no free 404 scanning).
    expect((await t.app.inject({ method: "GET", url: "/api/nope" })).statusCode).toBe(429);
  });

  it("vault passphrase endpoints: the 11th attempt in a minute → 429", async () => {
    t = await buildTestApp({ runtime: ON });
    await initVault(t); // 1 of 10
    t.deps.vault.lock();
    for (let i = 0; i < 9; i += 1) {
      const r = await t.app.inject({ method: "POST", url: "/api/vault/unlock", payload: { passphrase: `guess-${i}` } });
      expect(r.statusCode, `guess ${i}`).toBe(401);
    }
    const res = await t.app.inject({ method: "POST", url: "/api/vault/unlock", payload: { passphrase: "guess-final" } });
    expect(res.statusCode).toBe(429);
    expect(ErrorResponse.parse(res.json()).error.code).toBe("RATE_LIMITED");
    expect(res.headers["retry-after"]).toBeDefined();
    expect(t.deps.vault.isLocked()).toBe(true);
  });

  it("is keyed by client IP — another address has its own budget", async () => {
    t = await buildTestApp({ runtime: ON, rateLimits: { default: 2 } });
    const from = (remoteAddress: string) => t.app.inject({ method: "GET", url: "/api/version", remoteAddress });
    expect((await from("198.51.100.1")).statusCode).toBe(200);
    expect((await from("198.51.100.1")).statusCode).toBe(200);
    expect((await from("198.51.100.1")).statusCode).toBe(429);
    expect((await from("198.51.100.2")).statusCode).toBe(200);
  });

  it("with a trusted proxy hop the key is the forwarded client, not the proxy", async () => {
    t = await buildTestApp({ runtime: { production: false, trustProxy: 1, rateLimit: true }, rateLimits: { default: 1 } });
    const via = (client: string) =>
      t.app.inject({ method: "GET", url: "/api/version", remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": client } });
    expect((await via("203.0.113.10")).statusCode).toBe(200);
    expect((await via("203.0.113.10")).statusCode).toBe(429);
    expect((await via("203.0.113.11")).statusCode).toBe(200);
  });

  it("without a trusted proxy X-Forwarded-For is ignored (a client cannot mint fresh budgets)", async () => {
    t = await buildTestApp({ runtime: ON, rateLimits: { default: 1 } });
    const spoof = (client: string) =>
      t.app.inject({ method: "GET", url: "/api/version", remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": client } });
    expect((await spoof("203.0.113.10")).statusCode).toBe(200);
    expect((await spoof("203.0.113.99")).statusCode).toBe(429);
  });

  it("/health and valid internal-header requests are exempt", async () => {
    t = await buildTestApp({ runtime: ON, rateLimits: { default: 1 } });
    expect((await t.app.inject({ method: "GET", url: "/api/version" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/version" })).statusCode).toBe(429);
    for (let i = 0; i < 5; i += 1) {
      expect((await t.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
      expect(
        (await t.app.inject({ method: "GET", url: "/api/sprints", headers: t.app.internalAuthHeaders() })).statusCode,
      ).toBe(200);
    }
    // A forged internal header buys nothing.
    const forged = await t.app.inject({ method: "GET", url: "/api/version", headers: { "x-osp-internal-auth": "00".repeat(32) } });
    expect(forged.statusCode).toBe(429);
  });
});

describe("§2 production mode — credential export is disabled", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("GET /api/data/export?include_credentials=1 → 403 CREDENTIAL_EXPORT_DISABLED; plain export still works", async () => {
    t = await buildTestApp({ runtime: PROD });
    await initVault(t);
    for (const flag of ["1", "true"]) {
      const res = await t.app.inject({ method: "GET", url: `/api/data/export?include_credentials=${flag}` });
      expect(res.statusCode, flag).toBe(403);
      expect(ErrorResponse.parse(res.json()).error.code).toBe("CREDENTIAL_EXPORT_DISABLED");
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(res.payload).not.toContain("vault_meta");
    }
    for (const url of ["/api/data/export", "/api/data/export?include_credentials=0"]) {
      const ok = await t.app.inject({ method: "GET", url });
      expect(ok.statusCode, url).toBe(200);
      expect((ok.json() as { includes_credentials: boolean }).includes_credentials).toBe(false);
    }
  });

  it("outside production the credentialed export keeps working", async () => {
    t = await buildTestApp();
    await initVault(t);
    const res = await t.app.inject({ method: "GET", url: "/api/data/export?include_credentials=1" });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { includes_credentials: boolean }).includes_credentials).toBe(true);
  });
});

describe("§2 production mode — cookies", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("login + session cookies are Secure, HttpOnly, SameSite=Lax over an https public URL", async () => {
    const auth = entraTestAuth({
      config: { publicUrl: "https://opaltakt.example.com" },
      oidc: {
        authorizationUrl: ({ state }) => `https://idp.test/authorize?state=${state}`,
        exchange: async () => ({ sub: "s", oid: "o", name: "Ada Planner", roles: ["Planner"] }),
        endSessionUrl: () => "https://idp.test/logout",
      },
    });
    t = await buildTestApp({ auth, runtime: PROD });
    const login = await t.app.inject({ method: "GET", url: "/api/auth/login" });
    const loginCookie = login.cookies.find((c) => c.name === "osp_login")!;
    expect(loginCookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" });
    const state = new URL(String(login.headers.location)).searchParams.get("state");
    const cb = await t.app.inject({
      method: "GET",
      url: `/api/auth/callback?code=abc&state=${state}`,
      cookies: { osp_login: loginCookie.value },
    });
    expect(cb.statusCode).toBe(302);
    const session = cb.cookies.find((c) => c.name === "osp_session")!;
    expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
  });
});
