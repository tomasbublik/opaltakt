import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, initVault, TEST_PASSPHRASE, type TestApp } from "../test-utils";
import { autoUnlockVault } from "./autoUnlock";

/** Increment 41 (docs/INCREMENT_41_CONTRACTS.md §3) — vault auto-unlock at boot. */

function recorder() {
  const lines: Array<{ level: "info" | "error"; msg: string }> = [];
  return {
    lines,
    log: {
      info: (msg: string) => void lines.push({ level: "info", msg }),
      error: (msg: string) => void lines.push({ level: "error", msg }),
    },
  };
}

describe("autoUnlockVault", () => {
  let t: TestApp;
  afterEach(async () => t.close());

  it("correct passphrase + initialised vault → unlocked", async () => {
    t = await buildTestApp();
    await initVault(t);
    t.deps.vault.lock();
    expect(t.deps.vault.isLocked()).toBe(true);
    const r = recorder();
    expect(await autoUnlockVault(t.deps.vault, TEST_PASSPHRASE, r.log)).toBe("unlocked");
    expect(t.deps.vault.isLocked()).toBe(false);
    expect(r.lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("wrong passphrase → ONE error line (never the value), vault stays locked, no throw; /health stays ok", async () => {
    t = await buildTestApp();
    await initVault(t);
    t.deps.vault.lock();
    const r = recorder();
    const wrong = "definitely-not-the-passphrase";
    expect(await autoUnlockVault(t.deps.vault, wrong, r.log)).toBe("wrong_passphrase");
    expect(t.deps.vault.isLocked()).toBe(true);
    const errors = r.lines.filter((l) => l.level === "error");
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(r.lines)).not.toContain(wrong);
    expect((await t.app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok" });
    // Manual unlock keeps working afterwards.
    const manual = await t.app.inject({ method: "POST", url: "/api/vault/unlock", payload: { passphrase: TEST_PASSPHRASE } });
    expect(manual.statusCode).toBe(200);
    expect(t.deps.vault.isLocked()).toBe(false);
  });

  it("vault not initialised → does nothing (no init, no error)", async () => {
    t = await buildTestApp();
    const r = recorder();
    expect(await autoUnlockVault(t.deps.vault, TEST_PASSPHRASE, r.log)).toBe("not_initialized");
    expect(await t.deps.vault.status()).toEqual({ initialized: false, locked: true });
    expect(r.lines.filter((l) => l.level === "error")).toEqual([]);
    expect(JSON.stringify(r.lines)).not.toContain(TEST_PASSPHRASE);
  });

  it("no passphrase → skipped without touching the vault", async () => {
    t = await buildTestApp();
    await initVault(t);
    t.deps.vault.lock();
    const r = recorder();
    expect(await autoUnlockVault(t.deps.vault, undefined, r.log)).toBe("skipped");
    expect(t.deps.vault.isLocked()).toBe(true);
    expect(r.lines).toEqual([]);
  });

  it("an unexpected failure is contained: one error line, no throw, no secret", async () => {
    t = await buildTestApp();
    const r = recorder();
    const broken = {
      status: async () => {
        throw new Error("db down — passphrase was hunter2-hunter2");
      },
      unlock: async () => undefined,
    };
    expect(await autoUnlockVault(broken, "hunter2-hunter2", r.log)).toBe("failed");
    expect(r.lines).toHaveLength(1);
    expect(JSON.stringify(r.lines)).not.toContain("hunter2");
  });
});
