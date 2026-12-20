# 0005. Production migrations on deploy

- Status: Accepted (2026-12-13, by the owner). Revised the same day after an independent review, to be confirmed by the owner: the job deploys through the Vercel REST API instead of a Deploy Hook (see Decision).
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
- S3. Production ends on the newest commit that passed CI, and the commit Vercel builds is the one that was migrated for.

## Options

### (a) Manual: migrate first, then merge

The owner runs `pnpm db:migrate` against production before merging any change that needs it, and every schema change is backward compatible (expand → deploy → contract).
- Gives: no automation to build; credentials stay on the owner's machine.
- Rules out nothing, but relies on a person remembering, in the right order, every time (fails M1 in practice). A merge by someone else, or a forgotten step, is a production outage. Production credentials end up in local shells.

### (b) Automatic: a GitHub Actions job migrates, then deploys

A job that runs on push to `main`, after CI passes, reads a direct or session-mode `DATABASE_URL` from a protected GitHub Environment, migrates, and only then deploys.
- Ordering (M1) needs production deploys to come from the job rather than from Vercel's Git integration: `git.deploymentEnabled` off for `main` in `apps/web/vercel.json` (Vercel has deprecated `github.enabled` in favour of `git.deploymentEnabled` [2]), and the job starts the production deployment itself after a successful migration. Pull requests keep Vercel's Preview deployments.
- Two ways to start it:
  - *Deploy Hook* (a secret URL, no token). It deploys whatever the branch points to when Vercel reads it, not a given commit, so a push during the job could go live before its own migration. Vercel's Deploy Hooks page says hooks are not triggered when `github.enabled = false` is set [1], and says nothing about `git.deploymentEnabled`.
  - *REST API* (`POST /v13/deployments` with a token [3]). The body names the project, `target: "production"` and a `gitSource` of `type: "github"` with `repoId`, `ref` and `sha` [3], so Vercel builds that commit; the job can then read the deployment (`GET /v13/deployments/{idOrUrl}`, `readyState` / `readySubstate` [4]) and cancel it (`PATCH /v12/deployments/{id}/cancel` [5]). Costs a Vercel access token in the environment, which reaches more than this project.
- Whether `git.deploymentEnabled.main = false` also stops deployments created through the API with an explicit `gitSource` is **Unverified**: the Git Configuration page describes it only as stopping deployments "upon commits" [2]. To be checked on the first deploy (README, setup step 7, a hard gate).
- The migrator (drizzle's, as used by `drizzle-kit migrate`) applies all pending migrations in one transaction. `drizzle-kit migrate` exits 1 without printing the database error (checked locally, drizzle-kit 0.31.11), and gets its connection only from `drizzle.config.ts`, so a lock timeout passed as a startup parameter (`PGOPTIONS`, which node-postgres does send) depends on the pooler passing it on; a Supavisor issue reports `options` not applied through the pooler (**Unverified** for the current version). The job therefore runs a small command (`db:migrate:deploy`) around the same migrator, which sets `lock_timeout` with `SET` in its session, takes an advisory lock, retries lock timeouts and prints the error.
- Supabase's direct connection is IPv6-only without the IPv4 add-on, and GitHub-hosted runners are not known to reach IPv6 (**Unverified**), so the session pooler (port 5432) is the default URL. The transaction pooler (6543) is not used: the migration's `SET` and advisory lock are session state.
- Cost: none (GitHub Actions minutes for a public repository, Vercel's API). Changes: `apps/web/vercel.json`, a `deploy` job in `.github/workflows/ci.yml`, `scripts/vercel-deploy.mjs`, the migration command and TLS support for `drizzle.config.ts`.

## Decision

**(b)**, chosen by the owner on 2026-12-13 over (a); deploying through the REST API rather than a Deploy Hook was proposed in review the same day (to be confirmed by the owner) (S3, and the hook's unclear interaction with `git.deploymentEnabled`).

- The `deploy` job is part of the `CI` workflow (`needs: check`), so it always runs for the commit that just passed CI, with no `workflow_run` plumbing to pick the right SHA. It runs only for a push to `main` and only when the repository variable `AUTO_DEPLOY` is `true` (S2).
- It uses the GitHub Environment `production`, restricted to the `main` branch, for `DATABASE_URL`, `DATABASE_CA_CERT`, `VERCEL_TOKEN` and `VERCEL_PROJECT_ID` (optional variables `VERCEL_TEAM_ID`, `VERCEL_PROJECT_NAME`) (M2); the workflow-level `concurrency` group, which already runs pushes to `main` one at a time and never cancels a running one, plus a job-level group with `cancel-in-progress: false` that keeps this true for the job if the workflow's group changes (M5); `permissions: contents: read, actions: read` (the latter to list workflow runs); `shell: bash` (`-eo pipefail`) for every step; and only the actions CI already uses (S1). M2 holds only as long as `main` itself is protected (a ruleset requiring pull requests and the `check` status), since the environment's branch rule checks nothing but the branch name; Required reviewers on the environment are recommended as a second gate.
- TLS for migrations follows the app's rules (`DATABASE_CA_CERT`, verified chain and host name; M3), in `drizzle.config.ts` (for the commands that connect) as well as in the deploy command.
- `db:migrate:deploy`: lock timeout 3 s (M4), the same bound 0007 sets for itself (0007's `SET LOCAL lock_timeout = '3s'` overrides a larger `--lock-timeout` for the rest of the transaction, i.e. for every migration applied after it in the same run); three attempts, 15 s apart; `statement_timeout` 15 min and `idle_in_transaction_session_timeout` 1 min set in the session, overriding role defaults; the advisory lock taken with `pg_try_advisory_lock` for up to a minute and reported separately from lock timeouts; the session's advisory locks and timeouts released/reset before disconnecting (a pooler may reuse the server session); `--codes-only` in CI, so the public log carries SQLSTATEs and not server messages. Production is migrated only with this command, by the job or by hand (the first time, before the Vercel project is created, since creating it deploys production outside the job); `pnpm db:migrate` takes no advisory lock.
- Deploy: `scripts/vercel-deploy.mjs` sends `POST https://api.vercel.com/v13/deployments?forceNew=1` (`forceNew=1` bypasses Vercel's deduplication, so the answer is a new deployment [3]; `&teamId=` only when `VERCEL_TEAM_ID` is set; `Authorization: Bearer $VERCEL_TOKEN`) with `{ name, project, target: "production", gitSource: { type: "github", repoId: github.repository_id, ref: "main", sha: GITHUB_SHA } }` [3]. `project` is the project id; `name` is required by the schema but overridden by `project` [3]. A deployment whose `createdAt` is more than a minute older than the script's start is refused (not cancelled: it is not this run's). It then polls `GET /v13/deployments/{id}?withGitRepoInfo=true` every 10 s [4]. Success is `readyState` `READY` with `readySubstate` `PROMOTED` ("`READY` does not show that production serves the deployment" [4]), target `production`, no `aliasError`, and the commit confirmed from `gitSource.sha` or `meta.githubCommitSha` (neither reported fails the step). It fails on `ERROR`, `CANCELED` or `BLOCKED`; cancels [5] a build that is not ready after 15 minutes, that Vercel reports for another commit when created, or that cannot be read five times in a row; and fails without cancelling a `READY` deployment that is still `STAGED` or `ROLLING` (or has no substate) at the 15-minute mark, or has the wrong target or an alias error. After an Instant Rollback Vercel turns off auto-assignment of production domains, so later deployments stay `STAGED` until the rollback is undone [9]; the README says what to do. On SIGINT/SIGTERM (a cancelled run; the step `exec`s node) it cancels a build that is not `READY` yet, within 5 s, and exits non-zero. It prints only id, state and URL.
- Push order: runs for pushes to `main` already go one at a time (workflow-level concurrency), so an older run cannot deploy after a newer one has started. The job also checks that its commit is still the tip of `main` before migrating and again before deploying (the second check is defence in depth), and otherwise stops; the newer run, queued behind it, migrates and deploys the newer commit. Skipping relies on that run existing, so the job first looks for a run of this workflow for the new tip (`GET /repos/{repo}/actions/runs?head_sha=…&event=push`, up to a minute) and fails if there is none: a push with `[skip ci]` or by `GITHUB_TOKEN` starts no run, and neither may be used on `main`. With exact-SHA deploys there is no window in which a commit goes live before its migration. Remaining cases are listed in the README ("Order of deploys").
- Migrations still have to be backward compatible with the code already live, because they run before the new code serves: expand → deploy → contract, as option (a) required too. One-time operator steps after a particular migration (the `analytics:rebuild` after 0007) stay manual.

Switch to (a) if API deployments turn out to be blocked by `git.deploymentEnabled` off for `main`, or if the token's reach is not acceptable.

## Consequences

- ADR 0001's "Deployment is left to Vercel's Git integration" no longer holds for production (see the note there). Previews are unchanged.
- Preview deployments must use a non-production database (#60 decides which); they run pull requests' code, whose migrations production has not seen.
- `drizzle.config.ts` now refuses a remote `DATABASE_URL` without `DATABASE_CA_CERT`, and TLS query parameters, like the app, for the drizzle-kit commands that connect; the old advice to put `sslmode=verify-full&sslrootcert=…` in the URL is gone.
- Once merged and connected to Vercel, `vercel.json` stops production deploys from `main` until `AUTO_DEPLOY` is on (or a deploy is made by hand).
- Pushes to `main` must never skip CI (`[skip ci]`) or come from `GITHUB_TOKEN`; the job fails rather than leave such a commit undeployed silently.
- An Instant Rollback on Vercel makes every later deploy job fail (`STAGED`) until the rollback is undone.
- Setup steps (Supabase URL, migrating by hand before creating the Vercel project, Vercel token and ids, GitHub Environment, protecting `main`, `AUTO_DEPLOY`, checking the first deploy) are in the README under "Migrations on deploy".
- `drizzle.config.ts` skips its credential checks for drizzle-kit commands that never connect (`generate`, `check`, `up`, `drop`, `export`), so `pnpm db:generate` works whatever `DATABASE_URL` a `.env` holds.

Note (2026-12-20, [ADR 0006](0006-app-database-role.md)): the app no longer connects as the owner of the tables but as a login that is a member of `oddlink_app` (migration `0008_app_role`), created by the operator. Migrations, by the job or by hand, and so the job's `DATABASE_URL` secret, keep using the owner (`postgres` on Supabase), since they create and alter tables and grant `oddlink_app` its privileges and policies. The app's role-level 5-second `statement_timeout` is set on its login, which migrations never use; the job's session `SET`s still override any default on the owner.

## Open questions / risks

- Whether `git.deploymentEnabled.main = false` affects deployments created through the API (above); the first deploy is checked by hand before anything relies on it.
- Hobby plan: Vercel deploys a commit under a Hobby team only if its author is the team's owner [6]. Whether that check applies to API deployments as it does to Git deployments is **Unverified**; a `BLOCKED` deployment fails the step with a hint to check the commit author.
- `repoId` is sent as the numeric GitHub repository id; the schema leaves its type open for `type: "github"` [3] (string vs number: **Unverified** in practice).
- Whether GitHub-hosted runners can reach Supabase's IPv6-only direct connection; the session pooler avoids the question.
- Whether Supabase's session pooler resets a server session when a client disconnects is **Unverified**; the deploy command resets what it changed itself.
- A failed deployment after a successful migration leaves the new schema with the old code, which is fine only because migrations are backward compatible.
- The Vercel token reaches every project in its scope; it is held only in the `production` environment and should have an expiry.
- Whether Supabase's session pooler presents a certificate that chains to the CA downloadable from the dashboard, for the pooler's host name, is **Unverified**. If not, the migration fails closed with a TLS error (README, setup step 7).
- Whether a GET with `withGitRepoInfo=true` returns `gitSource.sha` for a deployment created from `gitSource` through the API, and whether `meta.githubCommitSha` is set for it, is **Unverified**; if neither is, the step fails after the deployment is live, and the check must be revisited.
- Whether GitHub's cancellation signal reaches the deploy script (through `exec`) with enough time to send the cancel is **Unverified**.

## Sources (checked on 2026-12-13)

1. Vercel Deploy Hooks ("Deploy Hooks will not be triggered if you have the `github.enabled = false` configuration") — https://vercel.com/docs/deploy-hooks
2. Vercel Git Configuration (`git.deploymentEnabled`; "`github.enabled` … has been deprecated in favor of git.deploymentEnabled") — https://vercel.com/docs/project-configuration/git-configuration
3. Vercel REST API, Create a new deployment (`POST /v13/deployments`; query `teamId`, `slug`, `forceNew` ("Set to `1` to bypass deployment deduplication and always trigger a fresh build"), `skipAutoDetectionConfirmation`; body `name` (required), `project` ("overrides name"), `target` ("`production`"), `gitSource` variant `{ type: "github", ref, repoId, sha? }`; bearer token) — https://vercel.com/docs/rest-api/deployments/create-a-new-deployment
4. Vercel REST API, Get a deployment by ID or URL (`GET /v13/deployments/{idOrUrl}`; query `withGitRepoInfo` ("the response includes the `gitSource` object with the commit SHA"); `target` (`production`, `staging` or null for preview), `aliasError` (null unless aliasing failed), `createdAt`; `readyState` `QUEUED`/`INITIALIZING`/`BUILDING`/`READY`/`ERROR`/`CANCELED`/`BLOCKED`; `readySubstate` `STAGED`/`ROLLING`/`PROMOTED`, "`READY` does not show that production serves the deployment") — https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url
5. Vercel REST API, Cancel a deployment (`PATCH /v12/deployments/{id}/cancel`; 400 once `READY`, `ERROR` or `CANCELED`) — https://vercel.com/docs/rest-api/deployments/cancel-a-deployment
6. Vercel, Troubleshoot project collaboration (Hobby: "the commit author must be the owner of the Hobby team") — https://vercel.com/docs/deployments/troubleshoot-project-collaboration
7. Vercel REST API reference (endpoint index) — https://vercel.com/docs/rest-api
8. Supavisor issue on the `options` connection parameter through the pooler (seen through a third-party mirror; status there: closed, resolution not shown) — https://www.goodfirstissue.org/supabase/supavisor/issues/206
9. Vercel, Performing an Instant Rollback ("After a rollback, Vercel turns off auto-assignment of production domains"; undo by promoting a deployment) — https://vercel.com/docs/instant-rollback
