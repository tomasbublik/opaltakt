import { randomBytes, timingSafeEqual } from "node:crypto";
import fastifyRateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §4/§5) — hardening for an
 * internet-facing deployment: security response headers, per-IP rate limiting
 * and the Origin (CSRF) check's pure predicate. Wired by `buildApp` BEFORE the
 * auth gate, so an unauthenticated flood is limited before any session work.
 */

// ── in-process "system" identity ────────────────────────────────────────────

export const INTERNAL_HEADER = "x-osp-internal-auth";

/**
 * The header that lets an IN-PROCESS `app.inject()` (the periodic full-refresh
 * scheduler) act as a system Planner. The token is random per process and
 * never leaves memory. Created once per app and shared by the auth gate, the
 * rate limiter and the audit log, so all three agree on what "internal" means.
 */
export interface InternalAuth {
  headers(): Record<string, string>;
  isInternal(req: FastifyRequest): boolean;
}

export function createInternalAuth(): InternalAuth {
  const token = randomBytes(32);
  const tokenHex = token.toString("hex");
  return {
    headers: () => ({ [INTERNAL_HEADER]: tokenHex }),
    isInternal(req) {
      const h = req.headers[INTERNAL_HEADER];
      if (typeof h !== "string" || h.length !== tokenHex.length) return false;
      const given = Buffer.from(h, "hex");
      return given.length === token.length && timingSafeEqual(given, token);
    },
  };
}

// ── §5 security headers ─────────────────────────────────────────────────────

/**
 * Set on EVERY response (matched route, 404, error, 429). Done in `onRequest`
 * so the headers are already on the reply when a later hook rejects the
 * request, and so a route that sets its own `Cache-Control` (file downloads,
 * the SSE stream) simply overrides the default. HSTS and the SPA's CSP are the
 * reverse proxy's job (§8). No CORS headers are ever emitted: same-origin only.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
});

/** `/api` or `/api/...` — not `/apix`. Query string ignored. */
function isApiPath(url: string): boolean {
  const p = url.split("?")[0]!;
  return p === "/api" || p.startsWith("/api/");
}

/** The headers a response to `url` must carry (also used by the hijacked SSE route). */
export function securityHeadersFor(url: string): Record<string, string> {
  return isApiPath(url) ? { ...SECURITY_HEADERS, "cache-control": "no-store" } : { ...SECURITY_HEADERS };
}

export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onRequest", async (req, reply) => {
    reply.headers(securityHeadersFor(req.url));
  });
}

// ── §4 rate limiting ────────────────────────────────────────────────────────

export type RateLimitScope = "auth" | "vault" | "default";

/** Requests per minute per IP (§4). */
export const RATE_LIMITS: Readonly<Record<RateLimitScope, number>> = Object.freeze({
  auth: 20,
  vault: 10,
  default: 600,
});

const AUTH_ROUTES = new Set(["/api/auth/login", "/api/auth/callback"]);
/**
 * Every endpoint that accepts a vault passphrase or destroys the vault.
 * `change-passphrase` is included on purpose: it verifies the OLD passphrase,
 * so it is exactly as brute-forceable as `unlock`.
 */
const VAULT_ROUTES = new Set([
  "/api/vault/init",
  "/api/vault/unlock",
  "/api/vault/reset",
  "/api/vault/change-passphrase",
]);

/** Which bucket a request counts against; null = exempt. Keyed on the route PATTERN. */
export function rateLimitScope(method: string, routeUrl: string | undefined): RateLimitScope | null {
  if (routeUrl === "/health") return null;
  if (routeUrl && method === "GET" && AUTH_ROUTES.has(routeUrl)) return "auth";
  if (routeUrl && VAULT_ROUTES.has(routeUrl)) return "vault";
  return "default";
}

export interface RateLimitOptions {
  internal: InternalAuth;
  /** TEST SEAM — override the per-minute maxima. */
  limits?: Partial<Record<RateLimitScope, number>>;
}

/**
 * `@fastify/rate-limit` with its in-memory store, keyed by `req.ip` (the real
 * client once `trustProxy` is set). The plugin's own per-route hook would run
 * AFTER instance-level hooks — i.e. after the auth gate — so it is registered
 * with `global: false` and its limiters are driven from ONE instance-level
 * `onRequest` hook that `buildApp` adds before the gate. Each scope has its
 * own counter store, so exhausting the sign-in budget never locks a signed-in
 * user out of the app and vice versa.
 */
export async function registerRateLimit(app: FastifyInstance, opts: RateLimitOptions): Promise<void> {
  await app.register(fastifyRateLimit, { global: false });
  const limits = { ...RATE_LIMITS, ...opts.limits };
  const limiter = (scope: RateLimitScope) =>
    app.rateLimit({
      max: limits[scope],
      timeWindow: 60_000,
      keyGenerator: (req: FastifyRequest) => req.ip,
      // Thrown by the plugin → serialized by the app error handler into the
      // standard envelope (429 RATE_LIMITED). The plugin has already set
      // `Retry-After` (seconds) on the reply.
      errorResponseBuilder: (_req: FastifyRequest, ctx: { after: string }) =>
        new AppError("RATE_LIMITED", `Too many requests — retry in ${ctx.after}`) as never,
    }) as unknown as (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  const limiters: Record<RateLimitScope, (req: FastifyRequest, reply: FastifyReply) => Promise<void>> = {
    auth: limiter("auth"),
    vault: limiter("vault"),
    default: limiter("default"),
  };

  app.addHook("onRequest", async (req, reply) => {
    const scope = rateLimitScope(req.method, req.routeOptions.url);
    if (scope === null) return;
    if (opts.internal.isInternal(req)) return;
    await limiters[scope](req, reply);
  });
}

// ── §5 Origin check (CSRF) ──────────────────────────────────────────────────

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isStateChanging(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

/**
 * Does this state-changing request come from our own origin? `Origin` must
 * EQUAL the allowed origin; only when `Origin` is absent is `Referer`
 * consulted, and it is compared by PARSED origin — a prefix test would accept
 * `https://app.example.com.evil.test/`. Anything unparsable is a "no".
 */
export function originAllowed(
  headers: { origin?: string | string[]; referer?: string | string[] },
  allowedOrigin: string,
): boolean {
  const one = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? (v.length === 1 ? v[0] : "\0invalid") : v;
  const origin = one(headers.origin);
  if (origin !== undefined && origin !== "") return origin === allowedOrigin;
  const referer = one(headers.referer);
  if (!referer) return false;
  try {
    return new URL(referer).origin === allowedOrigin;
  } catch {
    return false;
  }
}
