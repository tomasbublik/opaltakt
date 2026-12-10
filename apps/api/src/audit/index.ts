import type { FastifyInstance, FastifyRequest } from "fastify";
import { AuditListQuery, type AppRole, type AuditEvent, type AuditListResponse, type AuthMode } from "@osp/contracts";
import type { AuditLogRepository, NewAuditEntry } from "@osp/db";
import { AppError, statusForCode } from "../errors";
import { SESSION_COOKIE } from "../auth/session";
import { isStateChanging, type InternalAuth } from "../security/index";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §6) — the audit log.
 *
 * ONE `onResponse` hook writes at most one row per request:
 *   - `login_success` / `login_failed` / `logout` — marked by the auth routes;
 *   - `access_denied` — every 403, and a 401 on a request that PRESENTED a
 *     session cookie (expired / tampered session). Plain anonymous 401s are
 *     not recorded: the SPA produces one on every signed-out page load;
 *   - `request` — every other completed request whose method is not
 *     GET/HEAD/OPTIONS and that matched a route.
 *
 * What a row can contain is fixed HERE and nowhere else: the route PATTERN,
 * the path parameters, the status, the client IP and the actor. The hook never
 * reads `req.body`, `req.query`, `req.url`, cookies' values or headers other
 * than the internal-auth one — so a body, query string, cookie, token or
 * passphrase cannot reach the table or the log line by construction.
 *
 * Two deliberate omissions, both to keep the log from becoming a
 * denial-of-service amplifier: 429 responses and unmatched (404) URLs are not
 * written as `request` rows.
 *
 * A failed write never fails the request: it happens after the response is
 * sent, and every error is logged and swallowed.
 */

export interface AuditActor {
  oid: string | null;
  name: string | null;
  role: AppRole | null;
}

export interface AuditMark {
  /** Explicit event (sign-in outcome / logout); wins over the derived one. */
  event?: AuditEvent;
  /** Set by the error handler for a 403 / post-session 401 → `access_denied`. */
  denied?: boolean;
  /** Short machine reason — an ErrorCode or an IdP error code. NEVER a message. */
  detail?: string;
  /** Actor override (sign-in: the session did not exist when the request began). */
  actor?: AuditActor;
}

declare module "fastify" {
  interface FastifyRequest {
    auditMark: AuditMark | null;
  }
  interface FastifyInstance {
    /** Resolves once every audit write started so far has settled (tests, shutdown). */
    auditFlush(): Promise<void>;
  }
}

export function markAudit(req: FastifyRequest, patch: AuditMark): void {
  req.auditMark = { ...(req.auditMark ?? {}), ...patch };
}

/**
 * Called by the app error handler for every AppError: remembers the machine
 * code as the row's `detail` and flags 403s (and 401s that carried a session
 * cookie) as denials. Reads only the error CODE, never its message.
 */
export function noteErrorForAudit(req: FastifyRequest, err: AppError): void {
  const status = statusForCode(err.code);
  const hadSession = typeof req.cookies?.[SESSION_COOKIE] === "string";
  const denied = status === 403 || (err.code === "UNAUTHENTICATED" && hadSession);
  markAudit(req, { detail: err.code, ...(denied ? { denied: true } : {}) });
}

/** Path params as a flat string map, or null. Bounded so a crafted path cannot bloat a row. */
function routeParams(req: FastifyRequest): Record<string, string> | null {
  const p = req.params;
  if (!p || typeof p !== "object") return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (k === "*") continue; // wildcard = raw URL tail, never recorded
    out[k] = String(v).slice(0, 128);
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface AuditOptions {
  repo: AuditLogRepository;
  internal: InternalAuth;
  authMode: AuthMode;
  now?: () => Date;
}

export async function registerAudit(app: FastifyInstance, opts: AuditOptions): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const pending = new Set<Promise<void>>();

  app.decorateRequest("auditMark", null);
  app.decorate("auditFlush", async () => {
    while (pending.size > 0) await Promise.allSettled([...pending]);
  });
  // Let in-flight writes land before the database handle is closed.
  app.addHook("onClose", async () => {
    await app.auditFlush();
  });

  function actorOf(req: FastifyRequest, mark: AuditMark | null): AuditActor {
    if (opts.internal.isInternal(req)) return { oid: null, name: "system", role: "Planner" };
    if (mark?.actor) return mark.actor;
    // `none` mode has no identities: the actor is null (§6).
    if (opts.authMode === "none" || !req.auth) return { oid: null, name: null, role: null };
    return { oid: req.auth.user.oid, name: req.auth.user.name, role: req.auth.role };
  }

  app.addHook("onResponse", async (req, reply) => {
    try {
      const mark = req.auditMark;
      const status = reply.statusCode;
      const route = req.routeOptions.url ?? null;
      let event: AuditEvent | undefined = mark?.event;
      if (!event) {
        if (mark?.denied) event = "access_denied";
        else if (isStateChanging(req.method) && route !== null && status !== 429) event = "request";
        else return;
      }
      const actor = actorOf(req, mark);
      const entry: NewAuditEntry = {
        at: now().toISOString(),
        event,
        actor_oid: actor.oid,
        actor_name: actor.name,
        role: actor.role,
        method: req.method,
        route,
        params: routeParams(req),
        status,
        ip: req.ip ?? null,
        detail: mark?.detail ?? null,
      };
      // §6: each row is also one structured log line.
      req.log.info({ audit: true, ...entry }, "audit");
      const write: Promise<void> = opts.repo
        .add(entry)
        .then(() => undefined)
        .catch((err: unknown) => {
          const e = err as { name?: string; code?: string };
          req.log.error({ err_name: e?.name, err_code: e?.code }, "audit: failed to persist an audit row");
        })
        .finally(() => {
          pending.delete(write);
        });
      pending.add(write);
    } catch (err) {
      const e = err as { name?: string };
      req.log.error({ err_name: e?.name }, "audit: hook failed");
    }
  });

}

/**
 * GET /api/audit — Planner only, newest first. Registered separately from the
 * hook (which must precede the auth routes) because the route itself must be
 * declared AFTER the auth plugin's fail-closed `config.access` guard exists.
 */
export function registerAuditRoutes(app: FastifyInstance, opts: Pick<AuditOptions, "repo">): void {
  app.get("/api/audit", { config: { access: "planner" } }, async (req): Promise<AuditListResponse> => {
    const q = AuditListQuery.parse(req.query ?? {});
    return opts.repo.list({ limit: q.limit, before: q.before ?? null });
  });
}

/** Retention (§1 `OSP_AUDIT_RETENTION_DAYS`): delete rows older than N days. */
export async function pruneAuditLog(
  repo: AuditLogRepository,
  retentionDays: number,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  return repo.pruneOlderThan(cutoff.toISOString());
}
