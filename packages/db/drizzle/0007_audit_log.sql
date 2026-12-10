-- Increment 41 (docs/INCREMENT_41_CONTRACTS.md §6) — operational audit log.
--
-- One row per sign-in outcome, logout, access denial and completed
-- state-changing request. No foreign keys on purpose (the log must survive a
-- replace-import and a sprint delete), and the table is EXCLUDED from the JSON
-- export/import. It never stores request bodies, query strings, cookies,
-- tokens or passphrases — only the route pattern and its path parameters.
--
-- IDEMPOTENT (IF NOT EXISTS) per the standing convention (see 0003's header).
CREATE TABLE IF NOT EXISTS "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"event" text NOT NULL,
	"actor_oid" text,
	"actor_name" text,
	"role" text,
	"method" text,
	"route" text,
	"params" jsonb,
	"status" integer,
	"ip" text,
	"detail" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_log_at_idx" ON "audit_log" USING btree ("at");
