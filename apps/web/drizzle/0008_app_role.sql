-- The app's database role and its Row Level Security policies. drizzle-kit generated only the
-- CREATE POLICY statements (from the pgPolicy entries in lib/db/schema.ts); everything else here is
-- hand-written:
--
-- * SET LOCAL lock_timeout, as in 0007_daily_access_counts. CREATE POLICY and DROP POLICY take an
--   ACCESS EXCLUSIVE lock on their table, held until the migration commits; while one waits for a
--   transaction that holds the table, requests that use it queue behind it. With the timeout the
--   migration gives up after 3 seconds of waiting for any one lock and rolls back whole; run it
--   again. The policies are ordered url_mappings, access_log, daily_access_counts (the order in
--   which a counted redirect locks them), then the rest, rather than alphabetically.
-- * The DO block creating oddlink_app. Roles belong to the whole cluster, not to one database, so
--   a second database in the same cluster (the test databases, a staging copy) finds the role
--   already there; drizzle-kit's CREATE ROLE would fail on it. The role is NOLOGIN: the app connects
--   as a separate login role that is a member of it, created by hand with its password (README,
--   "Database connection"), so no credential is in the repository and the login can be replaced
--   without touching the policies. The block checks pg_roles first, so a database migrated by a role
--   without CREATEROLE works when the role was made beforehand, and catches the error of a
--   concurrent creation in another database. An existing oddlink_app with SUPERUSER or BYPASSRLS
--   would skip RLS altogether, so the migration refuses it rather than change its attributes.
-- * The GRANTs, which drizzle-kit does not model. Only what the app's statements need: rows of
--   url_mappings are never deleted (tombstones, ADR 0002) and log rows are never updated, so those
--   privileges are not granted; the word tables are read-only; USAGE on the two sequences the app
--   inserts with (bigserial ids). No TRUNCATE, REFERENCES or TRIGGER: foreign key checks run as the
--   table owner. tests/db/row-level-security.test.ts lists the exact privileges and policies.
-- * DROP POLICY IF EXISTS before each CREATE POLICY, so the migration also applies where the same
--   policies were created by hand.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'oddlink_app') THEN
    BEGIN
      CREATE ROLE oddlink_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL;
    END;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'oddlink_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role oddlink_app has SUPERUSER or BYPASSRLS, which skips row level security; remove them or drop the role, then migrate again';
  END IF;
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO oddlink_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "url_mappings" TO oddlink_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "access_log" TO oddlink_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "daily_access_counts" TO oddlink_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "rate_limits" TO oddlink_app;--> statement-breakpoint
GRANT SELECT ON TABLE "adjectives", "nouns", "verbs", "adverbs" TO oddlink_app;--> statement-breakpoint
GRANT USAGE ON SEQUENCE "url_mappings_id_seq", "access_log_id_seq" TO oddlink_app;--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read_write" ON "url_mappings";--> statement-breakpoint
CREATE POLICY "oddlink_app_read_write" ON "url_mappings" AS PERMISSIVE FOR ALL TO "oddlink_app" USING (true) WITH CHECK (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read_write" ON "access_log";--> statement-breakpoint
CREATE POLICY "oddlink_app_read_write" ON "access_log" AS PERMISSIVE FOR ALL TO "oddlink_app" USING (true) WITH CHECK (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read_write" ON "daily_access_counts";--> statement-breakpoint
CREATE POLICY "oddlink_app_read_write" ON "daily_access_counts" AS PERMISSIVE FOR ALL TO "oddlink_app" USING (true) WITH CHECK (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read_write" ON "rate_limits";--> statement-breakpoint
CREATE POLICY "oddlink_app_read_write" ON "rate_limits" AS PERMISSIVE FOR ALL TO "oddlink_app" USING (true) WITH CHECK (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read" ON "adjectives";--> statement-breakpoint
CREATE POLICY "oddlink_app_read" ON "adjectives" AS PERMISSIVE FOR SELECT TO "oddlink_app" USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read" ON "adverbs";--> statement-breakpoint
CREATE POLICY "oddlink_app_read" ON "adverbs" AS PERMISSIVE FOR SELECT TO "oddlink_app" USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read" ON "nouns";--> statement-breakpoint
CREATE POLICY "oddlink_app_read" ON "nouns" AS PERMISSIVE FOR SELECT TO "oddlink_app" USING (true);--> statement-breakpoint
DROP POLICY IF EXISTS "oddlink_app_read" ON "verbs";--> statement-breakpoint
CREATE POLICY "oddlink_app_read" ON "verbs" AS PERMISSIVE FOR SELECT TO "oddlink_app" USING (true);
