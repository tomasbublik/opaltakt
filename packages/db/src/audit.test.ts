import { describe, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { AuditEntry } from "@osp/contracts";
import { openDb } from "./factory";
import { schema } from "./schema";
import {
  CACHE_TABLES_CLEARED_ON_IMPORT,
  EXCLUDED_TABLES,
  EXPORT_TABLES,
  assertJsonSuffixRuleHolds,
} from "./export/tables";
import { exportAll } from "./export/exportAll";
import { importAll } from "./export/importAll";

/**
 * Increment 41 (docs/INCREMENT_41_CONTRACTS.md §6) — audit_log table,
 * repository, and its deliberate EXCLUSION from the JSON export/import.
 */
describe("audit_log repository", () => {
  it("add() persists every field and reads back a contract-valid AuditEntry", async () => {
    const h = await openDb({ ephemeral: true });
    try {
      const row = await h.repositories.auditLog.add({
        event: "request",
        actor_oid: "oid-1",
        actor_name: "Ada Planner",
        role: "Planner",
        method: "POST",
        route: "/api/sprints/:id/activate",
        params: { id: "7" },
        status: 200,
        ip: "203.0.113.9",
        detail: null,
      });
      expect(AuditEntry.parse(row)).toMatchObject({
        event: "request",
        actor_oid: "oid-1",
        actor_name: "Ada Planner",
        role: "Planner",
        method: "POST",
        route: "/api/sprints/:id/activate",
        params: { id: "7" },
        status: 200,
        ip: "203.0.113.9",
        detail: null,
      });
      expect(typeof row.id).toBe("number");

      const minimal = await h.repositories.auditLog.add({ event: "login_failed", detail: "login_expired" });
      expect(AuditEntry.parse(minimal)).toMatchObject({
        event: "login_failed",
        actor_oid: null,
        actor_name: null,
        role: null,
        method: null,
        route: null,
        params: null,
        status: null,
        ip: null,
        detail: "login_expired",
      });
    } finally {
      await h.close();
    }
  });

  it("list() pages newest-first with an exclusive `before` cursor", async () => {
    const h = await openDb({ ephemeral: true });
    try {
      const ids: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        ids.push((await h.repositories.auditLog.add({ event: "request", detail: `n${i}` })).id);
      }
      const p1 = await h.repositories.auditLog.list({ limit: 2 });
      expect(p1.entries.map((e) => e.id)).toEqual([ids[4], ids[3]]);
      expect(p1.next_before).toBe(ids[3]);
      const p2 = await h.repositories.auditLog.list({ limit: 2, before: p1.next_before });
      expect(p2.entries.map((e) => e.id)).toEqual([ids[2], ids[1]]);
      const p3 = await h.repositories.auditLog.list({ limit: 2, before: p2.next_before });
      expect(p3.entries.map((e) => e.id)).toEqual([ids[0]]);
      expect(p3.next_before).toBeNull();
      // An exactly-full last page still reports no further page.
      const exact = await h.repositories.auditLog.list({ limit: 5 });
      expect(exact.entries).toHaveLength(5);
      expect(exact.next_before).toBeNull();
    } finally {
      await h.close();
    }
  });

  it("pruneOlderThan() deletes only rows strictly older than the cutoff", async () => {
    const h = await openDb({ ephemeral: true });
    try {
      await h.repositories.auditLog.add({ event: "request", at: "2025-01-01T00:00:00.000Z", detail: "old" });
      await h.repositories.auditLog.add({ event: "request", at: "2026-06-01T00:00:00.000Z", detail: "new" });
      expect(await h.repositories.auditLog.pruneOlderThan("2026-01-01T00:00:00.000Z")).toBe(1);
      const left = await h.repositories.auditLog.list({ limit: 10 });
      expect(left.entries.map((e) => e.detail)).toEqual(["new"]);
    } finally {
      await h.close();
    }
  });
});

describe("audit_log is excluded from JSON export / import", () => {
  it("every schema table is either exported or knowingly excluded — audit_log is excluded", () => {
    const exported = new Set(EXPORT_TABLES.map((t) => t.name));
    const excluded = new Set<string>(EXCLUDED_TABLES);
    expect(excluded.has("audit_log")).toBe(true);
    expect(exported.has("audit_log")).toBe(false);
    expect(CACHE_TABLES_CLEARED_ON_IMPORT.map((t) => t.name)).not.toContain("audit_log");
    // PRE-EXISTING gap, deliberately pinned rather than silently tolerated:
    // sync_watermark (Increment 29) is in neither list. Anything ELSE that is
    // unclassified means a new table landed without an export decision.
    const knownUnclassified = new Set(["sync_watermark"]);
    for (const table of Object.values(schema)) {
      const name = getTableName(table);
      if (knownUnclassified.has(name)) continue;
      expect(
        exported.has(name) !== excluded.has(name),
        `table ${name} must be in exactly one of EXPORT_TABLES / EXCLUDED_TABLES`,
      ).toBe(true);
    }
    // audit_log.params is jsonb without the `_json` suffix; the suffix rule
    // only governs exported tables and must keep holding for those.
    expect(() => assertJsonSuffixRuleHolds()).not.toThrow();
  });

  it("an export carries no audit rows and a replace-import leaves the log untouched", async () => {
    const h = await openDb({ ephemeral: true });
    try {
      await h.repositories.auditLog.add({ event: "login_success", actor_name: "Ada Planner" });
      const envelope = await exportAll(h.db, { includeCredentials: false });
      expect(Object.keys(envelope.tables)).not.toContain("audit_log");
      expect(JSON.stringify(envelope)).not.toContain("Ada Planner");

      await importAll(h.db, envelope);
      const after = await h.repositories.auditLog.list({ limit: 10 });
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0]!.actor_name).toBe("Ada Planner");
    } finally {
      await h.close();
    }
  });
});
