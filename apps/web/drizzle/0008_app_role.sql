-- The app's database role and its Row Level Security policies. drizzle-kit generated only the
-- CREATE POLICY statements (from the pgPolicy entries in lib/db/schema.ts); everything else here is
-- hand-written:
--
-- * The DO block creating oddlink_app. Roles belong to the whole cluster, not to one database, so
--   a second database in the same cluster (the test databases, a staging copy) finds the role
--   already there; drizzle-kit's CREATE ROLE would fail on it. The role is NOLOGIN: the app connects
--   as a separate login role that is a member of it, created by hand with its password (README,
--   "Database connection"), so no credential is in the repository and the login can be replaced
--   without touching the policies. The block checks pg_roles first, so a database migrated by a role
--   without CREATEROLE works when the role was made beforehand, and catches the error of a
--   concurrent creation in another database. An existing oddlink_app must look like one this block
--   creates: the migration refuses it, rather than change it, if it has SUPERUSER or BYPASSRLS
--   (which skip RLS), CREATEROLE, CREATEDB, REPLICATION or LOGIN, or is a member of any role (a
--   member of a table's owner can alter the table and turn its RLS off; any membership would add
--   privileges the grants below do not show). Members of oddlink_app (the login) are expected.
-- * SET LOCAL lock_timeout and one LOCK TABLE, after the role check. CREATE POLICY and DROP POLICY
--   need an ACCESS EXCLUSIVE lock on their table, held until the migration commits; while the
--   migration waits for a transaction that holds a table, requests that use the table queue behind
--   it. LOCK TABLE takes all eight tables up front in one fixed order (url_mappings, access_log,
--   daily_access_counts: the order in which a counted redirect locks them; then the rest), so no
--   later statement waits for a lock or upgrades a weaker one. lock_timeout, as in
--   0007_daily_access_counts, limits each table's wait, not the statement's: in the worst case the
--   waits add up (3 seconds for each of the eight tables) while the tables already locked stay
--   locked. When one wait runs out, the migration rolls back whole; run it again. A
--   statement_timeout around the LOCK would bound the total, but it fails with 57014 (statement
--   timeout) instead of 55P03 (lock timeout), which a runner that retries lock timeouts would not
--   retry. A statement that locks these tables in another order (the analytics page's join reads
--   daily_access_counts before url_mappings) can deadlock with the LOCK; Postgres then cancels one
--   of the two after deadlock_timeout (1 second by default): the migration, which is run again, or
--   that request.
-- * The GRANTs, which drizzle-kit does not model. Only what the app's statements need: rows of
--   url_mappings are never deleted (tombstones, ADR 0002) and log rows are never updated, so those
--   privileges are not granted; the word tables are read-only; USAGE on the two sequences the app
--   inserts with (bigserial ids). No TRUNCATE, REFERENCES or TRIGGER: foreign key checks run as the
--   table owner. tests/db/row-level-security.test.ts lists the exact privileges and policies, and
--   checks the effective ones (PUBLIC's included). There is no REVOKE CREATE ON SCHEMA public FROM
--   PUBLIC: Postgres 15 and later no longer grant it (CI and docker-compose run 17, and Supabase
--   creates new projects on 15 or later), and on an older cluster revoking it is a decision for the
--   whole database, not for one app's migration; the README's check after creating the login
--   shows whether the app's role can create anything.
-- * DROP POLICY IF EXISTS before each CREATE POLICY, so the migration also applies where the same
--   policies were created by hand.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DO $$
DECLARE
  problems text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'oddlink_app') THEN
    BEGIN
      CREATE ROLE oddlink_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL;
    END;
  END IF;
  SELECT pg_catalog.string_agg(a.name, ', ' ORDER BY a.name) INTO problems
  FROM pg_catalog.pg_roles r,
    LATERAL (VALUES ('SUPERUSER', r.rolsuper), ('BYPASSRLS', r.rolbypassrls), ('CREATEROLE', r.rolcreaterole),
      ('CREATEDB', r.rolcreatedb), ('REPLICATION', r.rolreplication), ('LOGIN', r.rolcanlogin)) AS a(name, held)
  WHERE r.rolname = 'oddlink_app' AND a.held;
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'role oddlink_app already exists with %; it must be NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS (the app logs in as a separate member role). Remove those attributes with ALTER ROLE, or drop the role, then migrate again', problems;
  END IF;
  SELECT pg_catalog.string_agg(pg_catalog.quote_ident(g.rolname), ', ' ORDER BY g.rolname) INTO problems
  FROM pg_catalog.pg_auth_members m
  JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
  WHERE m.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'oddlink_app');
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'role oddlink_app already exists and is a member of %; it must be a member of no role, or it would use their privileges (a member of a table''s owner can alter the table and turn its row level security off). REVOKE those memberships, or drop the role, then migrate again', problems;
  END IF;
END
$$;--> statement-breakpoint
LOCK TABLE "url_mappings", "access_log", "daily_access_counts", "rate_limits", "adjectives", "nouns", "verbs", "adverbs" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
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
