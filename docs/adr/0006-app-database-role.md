# 0006. A dedicated database role for the app, with its grants and RLS policies in migrations

- Status: Accepted (2026-12-13). Asked whether the app's database role should be narrowed, the owner chose this option and asked for the role and its RLS policies to be implemented in the repository.
- Date: 2026-12-13
- Related: ADR 0001 (Vercel + Supabase Tokyo), ADR 0002 (link rows are never deleted), ADR 0003 (optional accounts; its tables need the same treatment), #105 (RLS on every table), #28 (statement timeout), [ADR 0005](0005-production-migrations-on-deploy.md) (production migrations on deploy; the `deploy` job migrates as the owner).

## Context

Every table has Row Level Security enabled and no policies (#105), so Supabase's `anon` and `authenticated` roles behind the Data API see nothing. The app itself connects as the role that owns the tables (`postgres` locally and on Supabase), which bypasses RLS. That makes RLS meaningless for the app's own connection: a bug or an injected statement in the app runs with the owner's rights, which include dropping tables, turning RLS off and rewriting the word lists. It also means a role-level `statement_timeout` for the app (#28) lands on `postgres`, which migrations and the dashboard's SQL editor share.

The README already recommended a dedicated role for the app, but left creating it, its privileges and how it gets past RLS to the operator, by hand, unreviewed and untested. A new table would silently not work for such a role until someone remembered to grant it.

The owner decided that the app's role and its RLS policies belong in the repository, so that every new table gets its rules in review, and that nothing is created by hand except the login and its password.

## Requirements

**must**
- M1. The app's connection cannot bypass RLS, alter the schema or do what the app never does (delete link rows, change log rows, write the word lists, truncate).
- M2. No credential in the repository.
- M3. A new table cannot ship without a decision on what the app may do with it; CI fails otherwise.
- M4. The migration applies on a fresh database, on a second database in the same cluster (roles are cluster-wide; the test databases share one), and when run by a non-superuser owner with `CREATEROLE`, as Supabase's `postgres` is.
- M5. Migrations and operator commands keep working; the Data API roles still see nothing.

**should**
- S1. The password can be rotated without a migration or downtime.
- S2. The policies are visible in `lib/db/schema.ts` next to the tables, and `drizzle-kit generate` keeps reporting no changes.

## Options

### A. Keep connecting as the owner (status quo)

Nothing to do. Fails M1: the app keeps the owner's rights.

### B. A dedicated role with `BYPASSRLS` (or owning the tables), no policies

What the README suggested. RLS would still mean nothing for the app, and owning the tables gives back the DDL rights. Granting `BYPASSRLS` needs a superuser (or, on Postgres 16 and later, a role that has it itself); whether Supabase's `postgres` can is Unverified. Fails M1.

### C. A NOLOGIN role created by a migration, with grants and policies; a login role that is a member of it, created by hand

The migration creates `oddlink_app` (NOLOGIN, NOBYPASSRLS) if the cluster does not have it, grants it the minimum the app's statements need, and adds one policy per table for it. The policies are declared with drizzle's `pgRole(...).existing()` and `pgPolicy` in `schema.ts`, so drizzle-kit generates and tracks them; the role and the `GRANT`s, which drizzle-kit cannot express idempotently or at all, are hand-written in the migration. The operator creates a login role `IN ROLE oddlink_app` with its password and `statement_timeout`.

### D. Everything by hand (role, grants, policies in README SQL)

No migration, but nothing is reviewed with the table that needs it or checked by CI. Fails M3.

### Login role: separate member (C1) or `ALTER ROLE oddlink_app LOGIN PASSWORD` (C2)

C2 is one role fewer, but the role that the migrations manage and the policies name would carry a credential set by hand, and a password change is an `ALTER ROLE` that every running connection depends on. C1 keeps the migration's role free of credentials; a new password is a second login, a switch of `DATABASE_URL`, then dropping the first (S1). Role settings such as `statement_timeout` apply to the role that logs in, so they go on the login either way.

### New tables: default privileges or explicit grants

`ALTER DEFAULT PRIVILEGES` would grant future tables automatically, but only for tables created by the role that set them, and it would hand the app privileges on tables nobody has thought about. Explicit grants in each table's migration, with a test that lists every table's expected privileges and policies, meet M3.

## Decision

**C with C1 and explicit grants**, in migration `0008_app_role`:

- `oddlink_app`: NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, and a member of no role. Created in a `DO` block only if missing. An existing one makes the migration fail, rather than be changed by it, if it has `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, `REPLICATION` or `LOGIN`, or is a member of any role: a member of the tables' owner, for example, can alter them and turn their RLS off, whatever the grants say.
- Grants: `USAGE` on schema `public`; `url_mappings` SELECT, INSERT, UPDATE (no DELETE: link rows are never deleted, ADR 0002); `access_log` SELECT, INSERT, DELETE (no UPDATE: logs are never changed); `daily_access_counts` SELECT, INSERT, UPDATE, DELETE; `rate_limits` SELECT, INSERT, UPDATE; the word tables SELECT; `USAGE` on `url_mappings_id_seq` and `access_log_id_seq`. Row locks (`FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR KEY SHARE`) need UPDATE, which the tables locked that way have; foreign key checks run as the owner.
- Policies: `FOR ALL TO oddlink_app USING (true) WITH CHECK (true)` on the four data tables, `FOR SELECT TO oddlink_app USING (true)` on the word tables. RLS stays enabled and not forced. The migration first locks all eight tables in one statement and a fixed order, under a 3-second `lock_timeout` for each.
- Migrations and operator commands keep using the owner, including the migrations CI's `deploy` job runs ([ADR 0005](0005-production-migrations-on-deploy.md)): its `DATABASE_URL` secret must be the owner's URL, not the app's login. The operator commands also work as the app's role, because owner control (ADR 0003) will run the same code from the app.
- Preview deployments never use the production database: they get a separate, non-production database with its own login, created the same way.

`tests/db/row-level-security.test.ts` lists every table's expected privileges and policy and fails for an unlisted table, a difference, a sequence a table's inserts need and lack, or any other privilege `oddlink_app` has (effective privileges, so grants to `PUBLIC` count), and runs the migration's check of an existing role against throwaway roles; `tests/db/app-role.test.ts` runs issuing (with the rate limit), counted and uncounted redirects, the preview, analytics, disable, enable, delete and the daily-count rebuild as a member of `oddlink_app`.

Runner-up: C2, if one role turns out simpler to run on Supabase (for example if Supavisor does not accept the member login).

## Consequences

- Before the first production deployment: migrate as the owner (by hand with `db:migrate:deploy`, before the Vercel project is created, as ADR 0005 requires), create the login role and its `statement_timeout`, run the README's check of what the login can do, set Production's `DATABASE_URL` to the login (README, "Database connection" and "Deploying to Vercel"). The role-level `statement_timeout` limits runaway queries only: a session can change it, so it is not a security control.
- Every new table needs `.enableRLS()` and its policy in `schema.ts`, its `GRANT`s added by hand to the generated migration, and its entry in the RLS test. This includes Better Auth's tables (ADR 0003) and any retention job's needs (#35): a purge of `rate_limits` or `access_log` by the app needs its privilege granted in a migration.
- Supabase's advisor lint `rls_enabled_no_policy` is no longer expected.
- Local development and the tests still connect as the superuser `postgres`; only `app-role.test.ts` runs as the app's role.

## Open questions / risks

- Unverified on Supabase: that `postgres` can run the migration (`CREATEROLE`, and `ADMIN OPTION` on the role it creates, on Postgres 16 and later), that Supavisor accepts the login as `oddlink_app_login.<project-ref>`, and that the advisor stops reporting `rls_enabled_no_policy`. Checked only on a local Postgres 16 with a non-superuser `CREATEROLE` owner.
- `CREATE POLICY` takes an `ACCESS EXCLUSIVE` lock on each table. The migration takes all eight up front with one `LOCK TABLE`; `lock_timeout = '3s'` limits each table's wait, so in the worst case the waits add up to 24 seconds while the tables already locked stay locked. It rolls back whole when one wait runs out and can be rerun. A statement-level timeout would bound the total but fails with a statement-timeout code that a runner retrying lock timeouts would not retry.
- Unverified on Supabase: what `PUBLIC` is granted there (Postgres 15 and later no longer give it `CREATE` on `public`, and the migration does not revoke anything from `PUBLIC`). The README's check after creating the login shows what the login can do.
- A cluster where `oddlink_app` was created by another role: only a role with `ADMIN OPTION` on it (or a superuser) can add the login as a member.
