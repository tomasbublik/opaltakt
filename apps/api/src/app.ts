import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { makeError, type VersionResponse } from "@osp/contracts";
import { noteErrorForAudit, registerAudit, registerAuditRoutes } from "./audit/index";
import { redactUrlForLog, registerAuth, type AuthOptions } from "./auth/index";
import type { AppDeps } from "./deps";
import { AppError, statusForCode } from "./errors";
import { DEVELOPMENT_RUNTIME, type RuntimeConfig } from "./runtime";
import {
  createInternalAuth,
  registerRateLimit,
  registerSecurityHeaders,
  type RateLimitScope,
} from "./security/index";
import { createDataRoutes } from "./routes/data";
import { createRoutes } from "./routes/index";
import { versionInfo } from "./version";

/**
 * Build the Fastify app around injected dependencies (SPEC §7). Registers all
 * REST routes under /api and a consistent error handler that serializes
 * AppError / ZodError into the frozen ErrorResponse envelope.
 */
export interface BuildAppOptions {
  /**
   * Increment 39 — REQUIRED (no default, fail closed): which auth mode the app
   * runs in. index.ts resolves it from OSP_AUTH; the vitest harness injects it.
   */
  auth: AuthOptions;
  /**
   * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §1/§2) — deployment settings
   * (production flag, trusted proxy hops, rate limiting). index.ts resolves
   * them from the environment via `resolveRuntimeConfig`; omitted = development
   * defaults (rate limiting OFF, no proxy trusted), which is what the unit and
   * e2e suites — hundreds of requests from 127.0.0.1 — rely on.
   */
  runtime?: Pick<RuntimeConfig, "production" | "trustProxy" | "rateLimit">;
  /** TEST SEAM — override the per-minute rate-limit maxima. */
  rateLimits?: Partial<Record<RateLimitScope, number>>;
}

export async function buildApp(deps: AppDeps, options: BuildAppOptions): Promise<FastifyInstance> {
  const runtime = options.runtime ?? DEVELOPMENT_RUNTIME;
  const app = Fastify({
    // Increment 41 §1 — number of reverse-proxy hops whose X-Forwarded-For is
    // believed, so `req.ip` is the real client behind Caddy. 0 = believe none
    // (a directly-exposed dev server must not let a client spoof its IP).
    trustProxy: runtime.trustProxy > 0 ? runtime.trustProxy : false,
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      // Never log an OIDC callback's `code`/`state` (or any auth query string).
      serializers: {
        req: (req) => ({
          method: req.method,
          url: redactUrlForLog(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      noteErrorForAudit(req, err);
      return reply
        .code(statusForCode(err.code))
        .send(makeError(err.code, err.message, err.details));
    }
    if (err instanceof ZodError) {
      return reply
        .code(400)
        .send(makeError("VALIDATION_ERROR", "Request validation failed", err.flatten()));
    }
    // Fastify's own validation / not-found style errors.
    const e = err as { statusCode?: number; message?: string };
    const statusCode = e.statusCode ?? 500;
    if (statusCode === 404) {
      return reply.code(404).send(makeError("NOT_FOUND", e.message ?? "Not found"));
    }
    if (statusCode >= 400 && statusCode < 500) {
      return reply
        .code(statusCode)
        .send(makeError("BAD_REQUEST", e.message ?? "Bad request"));
    }
    app.log.error(err);
    return reply.code(500).send(makeError("INTERNAL", "Internal server error"));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .code(404)
      .send(makeError("NOT_FOUND", `Route ${req.method} ${req.url} not found`));
  });

  // Increment 39 §5 — MUST precede every route registration (the onRoute guard
  // only sees routes registered after it) and FOLLOW the error/not-found
  // handlers (encapsulated plugins capture the error handler at registration).
  //
  // Increment 41 — onRequest order is the registration order below:
  //   security headers → rate limit → (cookie parse) → origin check + auth gate.
  // Headers first so EVERY response carries them (429, 403, 404 included); the
  // rate limiter before the gate so an unauthenticated flood is limited before
  // any session work (§4). The audit hook is onResponse and is registered
  // before the auth routes so sign-in outcomes are recorded too.
  const internal = createInternalAuth();
  registerSecurityHeaders(app);
  if (runtime.rateLimit) {
    await registerRateLimit(app, { internal, limits: options.rateLimits });
  }
  await registerAudit(app, {
    repo: deps.repos.auditLog,
    internal,
    authMode: options.auth.config.mode,
    now: deps.now,
  });
  await registerAuth(app, { ...options.auth, internal });
  registerAuditRoutes(app, { repo: deps.repos.auditLog });

  app.get("/health", { config: { access: "public" } }, async () => ({ status: "ok" as const }));
  app.get(
    "/api/version",
    { config: { access: "public" } },
    async (): Promise<VersionResponse> => ({ ...versionInfo(), production: runtime.production }),
  );

  await app.register(createRoutes(deps), { prefix: "/api" });
  // Increment 27 — JSON export/import (Settings → Data). Registered separately
  // because it takes the raw Drizzle handle rather than the repositories.
  await app.register(createDataRoutes({ db: deps.db, now: deps.now, production: runtime.production }), {
    prefix: "/api",
  });

  return app;
}
