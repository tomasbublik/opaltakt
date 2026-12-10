import { describe, expect, it } from "vitest";
import type { AuthConfig } from "./auth/config";
import {
  DEFAULT_AUDIT_RETENTION_DAYS,
  RuntimeConfigError,
  resolveRuntimeConfig,
  takeVaultPassphrase,
} from "./runtime";

/** Increment 41 (docs/INCREMENT_41_CONTRACTS.md §1/§2) — deployment settings + production guard. */

const NONE: AuthConfig = { mode: "none" };
const entra = (publicUrl: string): AuthConfig => ({
  mode: "entra",
  tenantId: "00000000-0000-0000-0000-000000000000",
  clientId: "11111111-1111-1111-1111-111111111111",
  clientSecret: "super-secret-client-secret",
  publicUrl,
  sessionSecret: Buffer.alloc(32, 7),
});
const HTTPS = entra("https://opaltakt.example.com");

describe("resolveRuntimeConfig — development defaults", () => {
  it("unset env → development, no trusted proxy, rate limiting OFF, default retention", () => {
    expect(resolveRuntimeConfig({}, NONE)).toEqual({
      production: false,
      trustProxy: 0,
      rateLimit: false,
      exportsDir: undefined,
      auditRetentionDays: DEFAULT_AUDIT_RETENTION_DAYS,
    });
  });

  it("anything other than exactly `production` is development", () => {
    for (const v of ["prod", "Production", "development", "staging", ""]) {
      expect(resolveRuntimeConfig({ OSP_ENV: v }, NONE).production, v).toBe(false);
    }
  });

  it("reads OSP_TRUST_PROXY / OSP_RATE_LIMIT / OSP_EXPORTS_DIR / OSP_AUDIT_RETENTION_DAYS", () => {
    const cfg = resolveRuntimeConfig(
      { OSP_TRUST_PROXY: "2", OSP_RATE_LIMIT: "on", OSP_EXPORTS_DIR: "/data/exports", OSP_AUDIT_RETENTION_DAYS: "30" },
      NONE,
    );
    expect(cfg).toMatchObject({ trustProxy: 2, rateLimit: true, exportsDir: "/data/exports", auditRetentionDays: 30 });
  });

  it("rejects malformed values, listing every problem at once", () => {
    let message = "";
    try {
      resolveRuntimeConfig({ OSP_TRUST_PROXY: "-1", OSP_RATE_LIMIT: "yes", OSP_AUDIT_RETENTION_DAYS: "0" }, NONE);
    } catch (err) {
      expect(err).toBeInstanceOf(RuntimeConfigError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/OSP_TRUST_PROXY/);
    expect(message).toMatch(/OSP_RATE_LIMIT/);
    expect(message).toMatch(/OSP_AUDIT_RETENTION_DAYS/);
    for (const bad of ["1.5", "one", "true"]) {
      expect(() => resolveRuntimeConfig({ OSP_TRUST_PROXY: bad }, NONE), bad).toThrow(/OSP_TRUST_PROXY/);
    }
  });
});

describe("resolveRuntimeConfig — production mode fails closed", () => {
  const PROD = { OSP_ENV: "production", OSP_TRUST_PROXY: "1" };

  it("a fully valid production configuration boots; rate limiting defaults ON", () => {
    expect(resolveRuntimeConfig(PROD, HTTPS)).toMatchObject({ production: true, trustProxy: 1, rateLimit: true });
  });

  it("OSP_RATE_LIMIT=off is honoured even in production", () => {
    expect(resolveRuntimeConfig({ ...PROD, OSP_RATE_LIMIT: "off" }, HTTPS).rateLimit).toBe(false);
  });

  it("refuses OSP_AUTH=none", () => {
    expect(() => resolveRuntimeConfig(PROD, NONE)).toThrow(/OSP_AUTH must be "entra"/);
  });

  it("refuses a non-https OSP_PUBLIC_URL", () => {
    expect(() => resolveRuntimeConfig(PROD, entra("http://opaltakt.example.com"))).toThrow(
      /OSP_PUBLIC_URL must be an https:\/\/ origin/,
    );
  });

  it("refuses OSP_TRUST_PROXY unset or 0", () => {
    expect(() => resolveRuntimeConfig({ OSP_ENV: "production" }, HTTPS)).toThrow(/OSP_TRUST_PROXY must be ≥ 1/);
    expect(() => resolveRuntimeConfig({ OSP_ENV: "production", OSP_TRUST_PROXY: "0" }, HTTPS)).toThrow(
      /OSP_TRUST_PROXY must be ≥ 1/,
    );
  });

  it("reports ALL violations together and never echoes a secret", () => {
    let message = "";
    try {
      resolveRuntimeConfig({ OSP_ENV: "production" }, entra("http://opaltakt.example.com"));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/OSP_ENV=production — refusing to start/);
    expect(message).toMatch(/OSP_PUBLIC_URL/);
    expect(message).toMatch(/OSP_TRUST_PROXY/);
    expect(message).not.toContain("super-secret-client-secret");
    expect(message).not.toContain(Buffer.alloc(32, 7).toString("base64"));
  });

  it("the same settings are accepted outside production (dev over http, no proxy)", () => {
    expect(resolveRuntimeConfig({}, entra("http://localhost:5173")).production).toBe(false);
  });
});

describe("takeVaultPassphrase", () => {
  it("returns the value and deletes the variable from the env object", () => {
    const env: Record<string, string | undefined> = { OSP_VAULT_PASSPHRASE: "correct horse battery", OTHER: "x" };
    expect(takeVaultPassphrase(env)).toBe("correct horse battery");
    expect("OSP_VAULT_PASSPHRASE" in env).toBe(false);
    expect(env.OTHER).toBe("x");
  });

  it("unset / empty / whitespace-only → undefined (and still removed)", () => {
    expect(takeVaultPassphrase({})).toBeUndefined();
    for (const v of ["", "   "]) {
      const env: Record<string, string | undefined> = { OSP_VAULT_PASSPHRASE: v };
      expect(takeVaultPassphrase(env)).toBeUndefined();
      expect("OSP_VAULT_PASSPHRASE" in env).toBe(false);
    }
  });
});
