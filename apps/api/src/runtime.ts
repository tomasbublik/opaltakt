import path from "node:path";
import type { AuthConfig } from "./auth/config";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §1/§2) — deployment settings.
 *
 * `resolveRuntimeConfig` is a PURE function over an env object (same shape as
 * `resolveAuthConfig`), so the production guard is unit-testable without
 * spawning a process. It never echoes a secret value in an error — every
 * message names the VARIABLE and the rule, never what it contained, except
 * for the three non-secret settings (`OSP_TRUST_PROXY`, `OSP_RATE_LIMIT`,
 * `OSP_AUDIT_RETENTION_DAYS`).
 *
 * Production mode (`OSP_ENV=production`) FAILS CLOSED: the API refuses to
 * start unless sign-in is `entra`, the public URL is https and at least one
 * reverse-proxy hop is trusted. All violations are reported at once.
 */
export interface RuntimeConfig {
  /** `OSP_ENV=production`. Anything else / unset = development. */
  production: boolean;
  /** Trusted reverse-proxy hops (Fastify `trustProxy`); 0 = trust none. */
  trustProxy: number;
  /** Rate limiting on/off. Default: on in production, off otherwise. */
  rateLimit: boolean;
  /** Absolute directory for generated PDFs / JSON snapshots; undefined = `<repo>/exports`. */
  exportsDir: string | undefined;
  /** Audit rows older than this many days are pruned at boot and daily. */
  auditRetentionDays: number;
}

export const DEFAULT_AUDIT_RETENTION_DAYS = 365;

/** Development defaults — what tests and `OSP_ENV`-less boots run with. */
export const DEVELOPMENT_RUNTIME: RuntimeConfig = Object.freeze({
  production: false,
  trustProxy: 0,
  rateLimit: false,
  exportsDir: undefined,
  auditRetentionDays: DEFAULT_AUDIT_RETENTION_DAYS,
});

export class RuntimeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeConfigError";
  }
}

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

const set = (v: string | undefined): v is string => typeof v === "string" && v.trim().length > 0;

export function resolveRuntimeConfig(env: Env, auth: AuthConfig): RuntimeConfig {
  const problems: string[] = [];
  const production = env.OSP_ENV?.trim() === "production";

  let trustProxy = 0;
  if (set(env.OSP_TRUST_PROXY)) {
    const raw = env.OSP_TRUST_PROXY.trim();
    if (/^\d+$/.test(raw)) trustProxy = Number(raw);
    else problems.push(`OSP_TRUST_PROXY="${raw}" must be an integer ≥ 0 (number of trusted reverse-proxy hops)`);
  }

  let rateLimit = production;
  if (set(env.OSP_RATE_LIMIT)) {
    const raw = env.OSP_RATE_LIMIT.trim();
    if (raw === "on") rateLimit = true;
    else if (raw === "off") rateLimit = false;
    else problems.push(`OSP_RATE_LIMIT="${raw}" must be "on" or "off"`);
  }

  let auditRetentionDays = DEFAULT_AUDIT_RETENTION_DAYS;
  if (set(env.OSP_AUDIT_RETENTION_DAYS)) {
    const raw = env.OSP_AUDIT_RETENTION_DAYS.trim();
    if (/^\d+$/.test(raw) && Number(raw) >= 1) auditRetentionDays = Number(raw);
    else problems.push(`OSP_AUDIT_RETENTION_DAYS="${raw}" must be an integer ≥ 1`);
  }

  const exportsDir = set(env.OSP_EXPORTS_DIR) ? path.resolve(env.OSP_EXPORTS_DIR.trim()) : undefined;

  if (production) {
    if (auth.mode !== "entra") {
      problems.push("OSP_AUTH must be \"entra\" (OSP_AUTH=none is refused in production — it would deploy an open app)");
    } else if (!auth.publicUrl.startsWith("https://")) {
      // The value is a public origin, but stay consistent: never echo config.
      problems.push("OSP_PUBLIC_URL must be an https:// origin");
    }
    if (trustProxy < 1) {
      problems.push(
        "OSP_TRUST_PROXY must be ≥ 1 (the API sits behind the TLS-terminating reverse proxy; " +
          "without it every request appears to come from the proxy and rate limiting / audit IPs are wrong)",
      );
    }
  }

  if (problems.length > 0) {
    throw new RuntimeConfigError(
      `${production ? "OSP_ENV=production — " : ""}refusing to start: ${problems.join("; ")}.`,
    );
  }

  return { production, trustProxy, rateLimit, exportsDir, auditRetentionDays };
}

/**
 * Increment 41 §3 — read `OSP_VAULT_PASSPHRASE` and DELETE it from the given
 * env object (index.ts passes `process.env`), so the value does not linger in
 * the process environment for the lifetime of the server (child processes,
 * diagnostics dumps). Empty / whitespace-only counts as unset. The return
 * value must never be logged.
 */
export function takeVaultPassphrase(env: Env): string | undefined {
  const raw = env.OSP_VAULT_PASSPHRASE;
  delete env.OSP_VAULT_PASSPHRASE;
  return typeof raw === "string" && raw.length > 0 && raw.trim().length > 0 ? raw : undefined;
}
