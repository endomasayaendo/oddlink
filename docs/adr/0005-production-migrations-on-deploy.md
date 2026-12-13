# 0005. Production migrations on deploy

- Status: Accepted (2026-12-13, by the owner)
- Date: 2026-12-13
- Related: #101 (who runs production migrations, and when), #60 (Vercel + Supabase deploy setup), #61 (DB connection for serverless), ADR 0001 (deploy target)

## Context

ADR 0001 left deploys to Vercel's Git integration: a push to `main` deploys to production. Nothing applied migrations to the production database: no CI step, no workflow, no written procedure. A change whose code reads a new column or table (0004's `disabled_at` / `deleted_at` in `isActiveLink`, 0007's `daily_access_counts`) therefore answers every redirect with `503` from the moment Vercel deploys it until someone runs `drizzle-kit migrate` by hand. One person runs the service, so a step that depends on remembering it will be missed.

## Requirements

**must**
- M1. New code never serves production before the schema it needs exists.
- M2. Production database credentials are readable only by the job that migrates, never by pull requests or other branches.
- M3. The migration connection verifies the server certificate (ADR 0001 M4: the equivalent of `sslmode=verify-full`).
- M4. A migration that waits for a table lock gives up quickly instead of queueing every redirect behind it (0006 takes `ACCESS EXCLUSIVE` on every table).
- M5. Two migrations never run at once, and a running one is never cancelled halfway.

**should**
- S1. No new paid service and no new npm dependency or third-party GitHub Action.
- S2. Until Vercel and Supabase are set up (#60), pushes to `main` keep passing.

## Options

### (a) Manual: migrate first, then merge

The owner runs `pnpm db:migrate` against production before merging any change that needs it, and every schema change is backward compatible (expand → deploy → contract).
- Gives: no automation to build; credentials stay on the owner's machine.
- Rules out nothing, but relies on a person remembering, in the right order, every time (fails M1 in practice). A merge by someone else, or a forgotten step, is a production outage. Production credentials end up in local shells.

### (b) Automatic: a GitHub Actions job migrates, then deploys

A job that runs on push to `main`, after CI passes, reads a direct or session-mode `DATABASE_URL` from a protected GitHub Environment, migrates, and only then deploys.
- Ordering (M1) needs production deploys to come from the job rather than from Vercel's Git integration: `git.deploymentEnabled` off for `main` in `apps/web/vercel.json`, and the job calls a Vercel Deploy Hook (a URL, no Vercel token or CLI) after a successful migration. Pull requests keep Vercel's Preview deployments.
- Deploy hooks deploy the branch's latest commit, not a given SHA, so the job checks that its commit is still the tip of `main` before migrating and before calling the hook. A push in the seconds between the second check and Vercel reading the branch remains a small race. Deploying a given SHA would need the Vercel REST API and a token instead.
- Whether a deploy hook still deploys a branch whose `git.deploymentEnabled` is `false` is **Unverified**: Vercel's documentation (Deploy Hooks, Git Configuration, both checked 2026-12-13) only says that `github.enabled = false` stops deploy hooks. To be checked on the first deploy.
- The migrator (drizzle's, as used by `drizzle-kit migrate`) applies all pending migrations in one transaction. `drizzle-kit migrate` exits 1 without printing the database error (checked locally, drizzle-kit 0.31.11), and gets its connection only from `drizzle.config.ts`, so a lock timeout passed as a startup parameter (`PGOPTIONS`, which node-postgres does send) depends on the pooler passing it on; a Supavisor issue reports `options` not applied through the pooler (**Unverified** for the current version). The job therefore runs a small command (`db:migrate:deploy`) around the same migrator, which sets `lock_timeout` with `SET` in its session, takes an advisory lock, retries lock timeouts and prints the error.
- Supabase's direct connection is IPv6-only without the IPv4 add-on, and GitHub-hosted runners are not known to reach IPv6 (**Unverified**), so the session pooler (port 5432) is the default URL. The transaction pooler (6543) is not used: the migration's `SET` and advisory lock are session state.
- Cost: none (GitHub Actions minutes for a public repository, a Vercel deploy hook). Changes: `apps/web/vercel.json`, a `deploy` job in `.github/workflows/ci.yml`, the migration command and TLS support for `drizzle.config.ts`.

## Decision

**(b)**, chosen by the owner on 2026-12-13 over (a).

- The `deploy` job is part of the `CI` workflow (`needs: check`), so it always runs for the commit that just passed CI, with no `workflow_run` plumbing to pick the right SHA. It runs only for a push to `main` and only when the repository variable `AUTO_DEPLOY` is `true` (S2).
- It uses the GitHub Environment `production`, restricted to the `main` branch, for `DATABASE_URL`, `DATABASE_CA_CERT` and `VERCEL_DEPLOY_HOOK_URL` (M2); a job-level `concurrency` group with `cancel-in-progress: false` (M5); `permissions: contents: read`; and only the actions CI already uses (S1).
- TLS for migrations follows the app's rules (`DATABASE_CA_CERT`, verified chain and host name; M3), in `drizzle.config.ts` as well as in the deploy command.
- Lock timeout 3 s (M4), the same bound 0007 sets for itself; three attempts, 15 s apart.
- Migrations still have to be backward compatible with the code already live, because they run before the new code serves: expand → deploy → contract, as option (a) required too. One-time operator steps after a particular migration (the `analytics:rebuild` after 0007) stay manual.

Switch to (a), or to deploying a fixed SHA through the Vercel API, if the deploy hook turns out not to deploy with `git.deploymentEnabled` off for `main`, or if the race between the tip check and Vercel reading `main` causes a bad deploy.

## Consequences

- ADR 0001's "Deployment is left to Vercel's Git integration" no longer holds for production (see the note there). Previews are unchanged.
- Preview deployments must use a non-production database (#60 decides which); they run pull requests' code, whose migrations production has not seen.
- `drizzle.config.ts` now refuses a remote `DATABASE_URL` without `DATABASE_CA_CERT`, and TLS query parameters, like the app; the old advice to put `sslmode=verify-full&sslrootcert=…` in the URL is gone.
- Setup steps (Supabase URL, deploy hook, GitHub Environment, `AUTO_DEPLOY`) are in the README under "Migrations on deploy".

## Open questions / risks

- Deploy hook behaviour with `git.deploymentEnabled` off for the branch (above).
- Whether GitHub-hosted runners can reach Supabase's IPv6-only direct connection; the session pooler avoids the question.
- If the migration role has a role-level `statement_timeout` (README, "Statement timeout"), long migration statements fail; migrate as a role without one.
- A failed deploy hook after a successful migration leaves the new schema with the old code, which is fine only because migrations are backward compatible.

## Sources (checked on 2026-12-13)

1. Vercel Deploy Hooks — https://vercel.com/docs/deploy-hooks
2. Vercel Git Configuration (`git.deploymentEnabled`) — https://vercel.com/docs/project-configuration/git-configuration
3. Supavisor issue on the `options` connection parameter through the pooler (seen through a third-party mirror; status there: closed, resolution not shown) — https://www.goodfirstissue.org/supabase/supavisor/issues/206
