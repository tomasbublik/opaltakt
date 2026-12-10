import { afterEach, describe, expect, it } from "vitest";
import { AuditEntry, AuditListResponse, ErrorResponse } from "@osp/contracts";
import type { IdTokenClaims } from "../auth/oidc";
import { LOGIN_COOKIE, SESSION_COOKIE } from "../auth/session";
import {
  buildTestApp,
  entraTestAuth,
  fakeAuthAs,
  fakeOidc,
  initVault,
  originHeader,
  TEST_PASSPHRASE,
  testUser,
  type TestApp,
} from "../test-utils";
import { pruneAuditLog } from "./index";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §6) — the audit log: which
 * requests produce a row, what the row contains, and — just as important —
 * what it can never contain (bodies, query strings, cookies, passphrases).
 */

const SPRINT = { name: "Secret Sprint Name 4711", start_date: "2026-06-01", end_date: "2026-06-14" };

/**
 * The audit row is written in `onResponse`, i.e. AFTER inject() resolves, so
 * tests poll until the expected number of rows has landed.
 */
async function auditRows(t: TestApp, atLeast: number): Promise<AuditEntry[]> {
  const deadline = Date.now() + 3000;
  for (;;) {
    await t.app.auditFlush();
    const { entries } = await t.repos.auditLog.list({ limit: 500 });
    if (entries.length >= atLeast || Date.now() > deadline) {
      return entries.map((e) => AuditEntry.parse(e)).reverse(); // oldest first
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("audit — completed state-changing requests (`none` mode)", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("POST / PATCH / DELETE are recorded with route PATTERN + path params; GETs are not", async () => {
    t = await buildTestApp();
    const created = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT, remoteAddress: "198.51.100.7" });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: number }).id;
    await t.app.inject({ method: "GET", url: "/api/sprints" });
    await t.app.inject({ method: "GET", url: `/api/sprints/${id}` });
    await t.app.inject({ method: "PATCH", url: `/api/sprints/${id}?trace=query-secret-9911`, payload: { name: "Renamed 4712" } });
    await t.app.inject({ method: "DELETE", url: `/api/sprints/${id}/items/424242` });

    const rows = await auditRows(t, 3);
    expect(rows.map((r) => [r.event, r.method, r.route, r.status])).toEqual([
      ["request", "POST", "/api/sprints", 201],
      ["request", "PATCH", "/api/sprints/:id", 200],
      ["request", "DELETE", "/api/sprints/:id/items/:wpId", 404],
    ]);
    expect(rows[0]).toMatchObject({ params: null, ip: "198.51.100.7", detail: null });
    expect(rows[1]!.params).toEqual({ id: String(id) });
    expect(rows[2]!.params).toEqual({ id: String(id), wpId: "424242" });
    // `none` mode: the actor is null.
    for (const r of rows) expect(r).toMatchObject({ actor_oid: null, actor_name: null, role: null });
  });

  it("NEVER records a request body, a query string or a passphrase", async () => {
    t = await buildTestApp();
    await t.app.inject({ method: "POST", url: "/api/sprints?note=query-secret-9911", payload: SPRINT });
    await initVault(t);
    await t.app.inject({ method: "POST", url: "/api/vault/lock" });
    await t.app.inject({ method: "POST", url: "/api/vault/unlock", payload: { passphrase: "wrong-guess-passphrase" } });
    await t.app.inject({ method: "POST", url: "/api/vault/unlock", payload: { passphrase: TEST_PASSPHRASE } });

    const rows = await auditRows(t, 5);
    expect(rows.map((r) => [r.route, r.status, r.detail])).toEqual([
      ["/api/sprints", 201, null],
      ["/api/vault/init", 201, null],
      ["/api/vault/lock", 200, null],
      ["/api/vault/unlock", 401, "VAULT_INVALID_PASSPHRASE"],
      ["/api/vault/unlock", 200, null],
    ]);
    const dump = JSON.stringify(rows);
    for (const secret of [SPRINT.name, "query-secret-9911", "note=", TEST_PASSPHRASE, "wrong-guess-passphrase", "passphrase"]) {
      expect(dump, secret).not.toContain(secret);
    }
    // … and neither does the raw table, whatever the mapper might hide.
    const raw = await t.repos.auditLog.list({ limit: 500 });
    expect(JSON.stringify(raw)).not.toContain(TEST_PASSPHRASE);
  });

  it("a failed request is recorded with its status and machine code — never the message", async () => {
    t = await buildTestApp();
    const res = await t.app.inject({ method: "POST", url: "/api/sprints/999999/activate" });
    expect(res.statusCode).toBe(404);
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({
      event: "request",
      route: "/api/sprints/:id/activate",
      params: { id: "999999" },
      status: 404,
      detail: "SPRINT_NOT_FOUND",
    });
  });

  it("unmatched URLs and plain GET errors leave no row", async () => {
    t = await buildTestApp();
    await t.app.inject({ method: "POST", url: "/api/no-such-route/secret-in-path" });
    await t.app.inject({ method: "GET", url: "/api/sprints/999999" });
    await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT }); // sentinel
    const rows = await auditRows(t, 1);
    expect(rows.map((r) => r.route)).toEqual(["/api/sprints"]);
  });

  it("writing the audit row never fails the request", async () => {
    t = await buildTestApp();
    const original = t.repos.auditLog.add;
    t.repos.auditLog.add = async () => {
      throw new Error("audit store unavailable");
    };
    try {
      const res = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT });
      expect(res.statusCode).toBe(201);
      await t.app.auditFlush();
      expect(await t.repos.sprints.list()).toHaveLength(1);
    } finally {
      t.repos.auditLog.add = original;
    }
  });
});

describe("audit — actors and denials (`entra` mode)", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("a Planner's mutation carries oid / name / role", async () => {
    t = await buildTestApp({ auth: fakeAuthAs({ ...testUser(["Planner"], "Pat Planner"), oid: "oid-pat" }) });
    await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT });
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "request", actor_oid: "oid-pat", actor_name: "Pat Planner", role: "Planner", status: 201 });
  });

  it("403 FORBIDDEN_ROLE (Viewer on a Planner route) → access_denied, for mutations AND reads", async () => {
    t = await buildTestApp({ auth: fakeAuthAs({ ...testUser(["Viewer"], "Vera Viewer"), oid: "oid-vera" }) });
    expect((await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/data/export" })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/audit" })).statusCode).toBe(403);
    const rows = await auditRows(t, 3);
    expect(rows.map((r) => [r.event, r.method, r.route, r.status, r.detail])).toEqual([
      ["access_denied", "POST", "/api/sprints", 403, "FORBIDDEN_ROLE"],
      ["access_denied", "GET", "/api/data/export", 403, "FORBIDDEN_ROLE"],
      ["access_denied", "GET", "/api/audit", 403, "FORBIDDEN_ROLE"],
    ]);
    for (const r of rows) expect(r).toMatchObject({ actor_oid: "oid-vera", actor_name: "Vera Viewer", role: "Viewer" });
    expect(await t.repos.sprints.list()).toHaveLength(0);
  });

  it("403 NO_ROLE → access_denied with a null role", async () => {
    t = await buildTestApp({ auth: fakeAuthAs(testUser([], "Nora Norole")) });
    await t.app.inject({ method: "GET", url: "/api/sprints" });
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "access_denied", status: 403, detail: "NO_ROLE", actor_name: "Nora Norole", role: null });
  });

  it("403 BAD_ORIGIN → access_denied", async () => {
    const auth = { ...fakeAuthAs(testUser(["Planner"], "Pat Planner")), originCheck: true };
    t = await buildTestApp({ auth });
    const res = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT, headers: { origin: "https://evil.example.test" } });
    expect(res.statusCode).toBe(403);
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "access_denied", method: "POST", route: "/api/sprints", status: 403, detail: "BAD_ORIGIN", actor_name: "Pat Planner" });
    expect(JSON.stringify(row)).not.toContain(SPRINT.name);
  });

  it("401: anonymous requests are NOT recorded, an invalid/expired session cookie IS (401-after-session)", async () => {
    const auth = entraTestAuth();
    t = await buildTestApp({ auth });
    expect((await t.app.inject({ method: "GET", url: "/api/sprints" })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/auth/me" })).statusCode).toBe(401);
    const stale = await t.app.inject({ method: "GET", url: "/api/sprints", cookies: { [SESSION_COOKIE]: "tampered-cookie-value" } });
    expect(stale.statusCode).toBe(401);
    const rows = await auditRows(t, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "access_denied", method: "GET", route: "/api/sprints", status: 401, detail: "UNAUTHENTICATED", actor_name: null });
    expect(JSON.stringify(rows)).not.toContain("tampered-cookie-value");
  });

  it("production credential-export refusal → access_denied CREDENTIAL_EXPORT_DISABLED", async () => {
    t = await buildTestApp({
      auth: fakeAuthAs(testUser(["Planner"], "Pat Planner")),
      runtime: { production: true, trustProxy: 1, rateLimit: false },
    });
    expect((await t.app.inject({ method: "GET", url: "/api/data/export?include_credentials=1" })).statusCode).toBe(403);
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "access_denied", route: "/api/data/export", detail: "CREDENTIAL_EXPORT_DISABLED" });
    expect(JSON.stringify(row)).not.toContain("include_credentials");
  });

  it("in-process internal-header requests are recorded as actor `system`", async () => {
    t = await buildTestApp({ auth: fakeAuthAs(null) });
    const res = await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT, headers: t.app.internalAuthHeaders() });
    expect(res.statusCode).toBe(201);
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "request", actor_name: "system", actor_oid: null, status: 201 });
    expect(JSON.stringify(row)).not.toContain(Object.values(t.app.internalAuthHeaders())[0]);
  });

  it("a rate-limited request is not written to the log (no amplification)", async () => {
    t = await buildTestApp({ runtime: { production: false, trustProxy: 0, rateLimit: true }, rateLimits: { default: 1 } });
    expect((await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT })).statusCode).toBe(201);
    for (let i = 0; i < 5; i += 1) {
      expect((await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT })).statusCode).toBe(429);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(await auditRows(t, 1)).toHaveLength(1);
  });
});

describe("audit — sign-in outcomes and logout", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  const claims: IdTokenClaims = {
    sub: "sub-1",
    oid: "oid-ada",
    name: "Ada Planner",
    preferred_username: "ada@example.test",
    roles: ["Planner"],
  };

  async function startLogin(app: TestApp["app"]) {
    const login = await app.inject({ method: "GET", url: "/api/auth/login?returnTo=/sprints/7" });
    const state = new URL(String(login.headers.location)).searchParams.get("state")!;
    const cookie = login.cookies.find((c) => c.name === LOGIN_COOKIE)!.value;
    return { state, cookie };
  }

  it("login_success carries the NEW session's actor; the code/state never reach the log", async () => {
    const auth = entraTestAuth({ oidc: fakeOidc(async () => claims) });
    t = await buildTestApp({ auth });
    const { state, cookie } = await startLogin(t.app);
    const cb = await t.app.inject({
      method: "GET",
      url: `/api/auth/callback?code=auth-code-secret-123&state=${state}`,
      cookies: { [LOGIN_COOKIE]: cookie },
      remoteAddress: "198.51.100.9",
    });
    expect(cb.statusCode).toBe(302);
    const rows = await auditRows(t, 1);
    expect(rows).toHaveLength(1); // GET /login itself is not an auditable event
    expect(rows[0]).toMatchObject({
      event: "login_success",
      actor_oid: "oid-ada",
      actor_name: "Ada Planner",
      role: "Planner",
      method: "GET",
      route: "/api/auth/callback",
      status: 302,
      ip: "198.51.100.9",
      detail: null,
    });
    const dump = JSON.stringify(rows);
    for (const secret of ["auth-code-secret-123", state, cookie]) expect(dump).not.toContain(secret);
  });

  it("a sign-in without an app role is still login_success, flagged NO_ROLE", async () => {
    t = await buildTestApp({ auth: entraTestAuth({ oidc: fakeOidc(async () => ({ ...claims, roles: [] })) }) });
    const { state, cookie } = await startLogin(t.app);
    await t.app.inject({ method: "GET", url: `/api/auth/callback?code=x&state=${state}`, cookies: { [LOGIN_COOKIE]: cookie } });
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "login_success", actor_name: "Ada Planner", role: null, detail: "NO_ROLE" });
  });

  it("login_failed: expired login, IdP error (tamed), and a failed code exchange", async () => {
    t = await buildTestApp({
      auth: entraTestAuth({
        oidc: fakeOidc(async () => {
          throw Object.assign(new Error("token endpoint said: secret-response-body"), { code: "OAUTH_RESPONSE_BODY_ERROR" });
        }),
      }),
    });
    // 1. no pending-login cookie
    await t.app.inject({ method: "GET", url: "/api/auth/callback?code=x&state=y" });
    // 2. the IdP reports a well-formed error
    await t.app.inject({ method: "GET", url: "/api/auth/callback?error=access_denied&error_description=nope" });
    await t.app.inject({ method: "GET", url: "/api/auth/callback?error=interaction_required" });
    // 3. an attacker-shaped error value is not copied into the log
    await t.app.inject({ method: "GET", url: "/api/auth/callback?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E" });
    // 4. the code exchange / token validation fails
    const { state, cookie } = await startLogin(t.app);
    await t.app.inject({ method: "GET", url: `/api/auth/callback?code=x&state=${state}`, cookies: { [LOGIN_COOKIE]: cookie } });

    const rows = await auditRows(t, 5);
    expect(rows.map((r) => [r.event, r.status, r.detail])).toEqual([
      ["login_failed", 302, "login_expired"],
      ["login_failed", 302, "access_denied"],
      ["login_failed", 302, "interaction_required"],
      ["login_failed", 302, "idp_error"],
      ["login_failed", 302, "callback_failed"],
    ]);
    for (const r of rows) expect(r).toMatchObject({ actor_oid: null, actor_name: null, role: null, route: "/api/auth/callback" });
    const dump = JSON.stringify(rows);
    for (const leak of ["script", "nope", "secret-response-body", "error_description"]) expect(dump).not.toContain(leak);
  });

  it("logout → exactly one `logout` row (not an extra `request` row), with the signed-in actor", async () => {
    const auth = entraTestAuth({ oidc: fakeOidc(async () => claims) });
    t = await buildTestApp({ auth });
    const { state, cookie } = await startLogin(t.app);
    const cb = await t.app.inject({ method: "GET", url: `/api/auth/callback?code=x&state=${state}`, cookies: { [LOGIN_COOKIE]: cookie } });
    const session = cb.cookies.find((c) => c.name === SESSION_COOKIE)!.value;
    const out = await t.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [SESSION_COOKIE]: session },
      headers: originHeader(auth.config),
    });
    expect(out.statusCode).toBe(200);
    const rows = await auditRows(t, 2);
    expect(rows.map((r) => r.event)).toEqual(["login_success", "logout"]);
    expect(rows[1]).toMatchObject({ actor_oid: "oid-ada", actor_name: "Ada Planner", role: "Planner", method: "POST", route: "/api/auth/logout", status: 200 });
    expect(JSON.stringify(rows)).not.toContain(session);
  });

  it("`none` mode logout is recorded too, with a null actor", async () => {
    t = await buildTestApp();
    await t.app.inject({ method: "POST", url: "/api/auth/logout" });
    const [row] = await auditRows(t, 1);
    expect(row).toMatchObject({ event: "logout", actor_name: null, status: 200 });
  });
});

describe("GET /api/audit", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("pages newest-first with limit / before / next_before", async () => {
    t = await buildTestApp();
    for (let i = 0; i < 5; i += 1) {
      await t.repos.auditLog.add({ event: "request", method: "POST", route: "/api/sprints", status: 201, detail: `n${i}` });
    }
    const p1 = AuditListResponse.parse((await t.app.inject({ method: "GET", url: "/api/audit?limit=2" })).json());
    expect(p1.entries.map((e) => e.detail)).toEqual(["n4", "n3"]);
    expect(p1.next_before).toBe(p1.entries[1]!.id);
    const p2 = AuditListResponse.parse(
      (await t.app.inject({ method: "GET", url: `/api/audit?limit=2&before=${p1.next_before}` })).json(),
    );
    expect(p2.entries.map((e) => e.detail)).toEqual(["n2", "n1"]);
    const p3 = AuditListResponse.parse(
      (await t.app.inject({ method: "GET", url: `/api/audit?limit=2&before=${p2.next_before}` })).json(),
    );
    expect(p3.entries.map((e) => e.detail)).toEqual(["n0"]);
    expect(p3.next_before).toBeNull();
  });

  it("defaults to 100 entries; accepts 1..500 and rejects anything else with 400", async () => {
    t = await buildTestApp();
    for (let i = 0; i < 103; i += 1) await t.repos.auditLog.add({ event: "request", detail: `n${i}` });
    const def = AuditListResponse.parse((await t.app.inject({ method: "GET", url: "/api/audit" })).json());
    expect(def.entries).toHaveLength(100);
    expect(def.next_before).not.toBeNull();
    expect((await t.app.inject({ method: "GET", url: "/api/audit?limit=500" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/audit?limit=1" })).statusCode).toBe(200);
    for (const bad of ["limit=0", "limit=501", "limit=abc", "limit=1.5", "before=0", "before=-3", "before=x"]) {
      const res = await t.app.inject({ method: "GET", url: `/api/audit?${bad}` });
      expect(res.statusCode, bad).toBe(400);
      expect(ErrorResponse.parse(res.json()).error.code, bad).toBe("VALIDATION_ERROR");
    }
  });

  it("is Planner-only: Viewer 403 FORBIDDEN_ROLE, no role 403 NO_ROLE, anonymous 401, Planner 200", async () => {
    for (const [user, status, code] of [
      [testUser(["Viewer"]), 403, "FORBIDDEN_ROLE"],
      [testUser([]), 403, "NO_ROLE"],
      [null, 401, "UNAUTHENTICATED"],
    ] as const) {
      const app = await buildTestApp({ auth: fakeAuthAs(user) });
      try {
        const res = await app.app.inject({ method: "GET", url: "/api/audit" });
        expect(res.statusCode).toBe(status);
        expect(ErrorResponse.parse(res.json()).error.code).toBe(code);
      } finally {
        await app.close();
      }
    }
    t = await buildTestApp({ auth: fakeAuthAs(testUser(["Planner"])) });
    const ok = await t.app.inject({ method: "GET", url: "/api/audit" });
    expect(ok.statusCode).toBe(200);
    expect(AuditListResponse.parse(ok.json())).toEqual({ entries: [], next_before: null });
  });

  it("reading the log is not itself a logged event", async () => {
    t = await buildTestApp();
    await t.app.inject({ method: "GET", url: "/api/audit" });
    await t.app.inject({ method: "POST", url: "/api/sprints", payload: SPRINT }); // sentinel
    expect((await auditRows(t, 1)).map((r) => r.route)).toEqual(["/api/sprints"]);
  });
});

describe("audit retention", () => {
  it("pruneAuditLog deletes rows older than N days and keeps the rest", async () => {
    const t = await buildTestApp();
    try {
      const now = new Date("2026-12-10T12:00:00.000Z");
      await t.repos.auditLog.add({ event: "request", at: "2025-12-09T12:00:00.000Z", detail: "366 days" });
      await t.repos.auditLog.add({ event: "request", at: "2025-12-11T12:00:00.000Z", detail: "364 days" });
      await t.repos.auditLog.add({ event: "request", at: "2026-12-10T11:00:00.000Z", detail: "fresh" });
      expect(await pruneAuditLog(t.repos.auditLog, 365, now)).toBe(1);
      expect((await t.repos.auditLog.list({ limit: 10 })).entries.map((e) => e.detail)).toEqual(["fresh", "364 days"]);
      expect(await pruneAuditLog(t.repos.auditLog, 1, now)).toBe(1);
    } finally {
      await t.close();
    }
  });
});
