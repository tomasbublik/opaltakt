import type { AppVault } from "./index";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §3) — unlock the vault at boot
 * from `OSP_VAULT_PASSPHRASE`, so an unattended server (reboot, redeploy) can
 * keep syncing without a Planner typing the passphrase.
 *
 * Never throws and never logs the passphrase or the underlying error object:
 *   - no passphrase supplied            → "skipped"
 *   - vault not initialised             → "not_initialized" (first setup stays
 *                                          an explicit Planner action in the UI)
 *   - wrong passphrase / any failure    → ONE error line, vault stays LOCKED,
 *                                          boot continues (no crash loop — the
 *                                          app is still usable read-only and a
 *                                          Planner can unlock manually)
 */
export type AutoUnlockOutcome = "skipped" | "not_initialized" | "unlocked" | "wrong_passphrase" | "failed";

export interface AutoUnlockLogger {
  info(msg: string): void;
  error(msg: string): void;
}

export async function autoUnlockVault(
  vault: Pick<AppVault, "status" | "unlock">,
  passphrase: string | undefined,
  log: AutoUnlockLogger,
): Promise<AutoUnlockOutcome> {
  if (!passphrase) return "skipped";
  try {
    const status = await vault.status();
    if (!status.initialized) {
      log.info(
        "vault auto-unlock: OSP_VAULT_PASSPHRASE is set but the vault is not initialised — " +
          "nothing to unlock (create the vault in the UI first)",
      );
      return "not_initialized";
    }
    await vault.unlock(passphrase);
    log.info("vault auto-unlock: vault unlocked at boot");
    return "unlocked";
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "VAULT_INVALID_PASSPHRASE") {
      log.error(
        "vault auto-unlock: OSP_VAULT_PASSPHRASE does not open the vault — continuing LOCKED " +
          "(fix the variable and restart, or unlock in the UI)",
      );
      return "wrong_passphrase";
    }
    log.error(
      `vault auto-unlock: failed (${typeof code === "string" ? code : "unexpected error"}) — continuing LOCKED`,
    );
    return "failed";
  }
}
