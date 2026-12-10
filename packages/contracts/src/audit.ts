import { z } from "zod";
import { IsoDateTime } from "./common";
import { AppRole } from "./auth";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §6) — the operational audit log.
 *
 * One row per sign-in outcome, logout, access denial and completed
 * state-changing request. By construction a row NEVER carries a request body,
 * a query string, a cookie, a token or a passphrase — only the route PATTERN
 * (`/api/sprints/:id/activate`) and its path parameters.
 */
export const AuditEvent = z.enum([
  "login_success",
  "login_failed",
  "logout",
  "access_denied",
  "request",
]);
export type AuditEvent = z.infer<typeof AuditEvent>;

export const AuditEntry = z.object({
  id: z.number().int(),
  at: IsoDateTime,
  event: AuditEvent,
  /** Entra object id; null in `none` mode and for the in-process scheduler. */
  actor_oid: z.string().nullable(),
  /** Display name / UPN from the session; `"system"` for in-process calls. */
  actor_name: z.string().nullable(),
  role: AppRole.nullable(),
  method: z.string().nullable(),
  /** The route pattern, never the raw URL. */
  route: z.string().nullable(),
  /** Route (path) parameters only. */
  params: z.record(z.string()).nullable(),
  status: z.number().int().nullable(),
  ip: z.string().nullable(),
  /** Short machine reason: an error code or an IdP error code. */
  detail: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

/** GET /api/audit?limit=<1..500, default 100>&before=<id> — query. */
export const AuditListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.coerce.number().int().positive().optional(),
});
export type AuditListQuery = z.infer<typeof AuditListQuery>;

/** GET /api/audit — newest first; `next_before` is null on the last page. */
export const AuditListResponse = z.object({
  entries: z.array(AuditEntry),
  next_before: z.number().int().nullable(),
});
export type AuditListResponse = z.infer<typeof AuditListResponse>;
