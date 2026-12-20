<div align="center">

<h1>OddLink</h1>

**Where links get odd.**

A URL shortener that generates surreal English phrases as short codes.

`https://example.com/very/long/boring/url`  →  `localhost:3000/golden-clock-whispers-to-silent-butterfly`

</div>

---

## How it works

Every URL gets a unique, poetic short code generated from a vocabulary of adjectives, nouns, verbs, and adverbs:

```
golden-clock-whispers-to-silent-butterfly
river-of-broken-mirror-melts
hollow-tree-slowly-remembers
smoke-gently-carries-blue-key
```

6 phrase patterns. 135 seed words. Endless oddness.

> This is a rewrite of the original Spring Boot + Vite version ([oddlink-spring](https://github.com/endomasayaendo/oddlink-spring)) in Next.js, organized as a monorepo modeled on [dub](https://github.com/dubinc/dub).

---

## Tech Stack

| | |
|---|---|
| **App** | Next.js 16 (App Router) · React 19 · TypeScript |
| **Data** | PostgreSQL 17 (Docker) · Drizzle ORM · drizzle-kit migrations |
| **UI** | Tailwind CSS 4 · Recharts |
| **Validation / Tests** | Zod · Vitest (against a real Postgres test database) |
| **Monorepo** | pnpm workspaces · Turborepo |

---

## Getting Started

**Prerequisites:** Node.js 22.12+ (`.nvmrc` pins 26 — run `nvm use`), pnpm 12 (`npm i -g pnpm`), and Docker **running** (Postgres runs in a container)

```bash
git clone https://github.com/endomasayaendo/oddlink.git
cd oddlink
pnpm bootstrap                           # start: install, set up .env, start Postgres, migrate, run the dev server
pnpm stop                                # stop: the dev server and Postgres (data is kept)
```

Then open http://localhost:3000. `pnpm bootstrap` is safe to run again at any time:

1. Checks that Docker is running (and stops with a clear message if not).
2. Runs `pnpm install --frozen-lockfile` (never rewrites `pnpm-lock.yaml`).
3. Creates `apps/web/.env` from `.env.example` **only if it does not exist**; an existing `.env` is never touched.
4. Starts the `oddlink-db` container and waits until it is healthy. A running container is reused, and a stopped one is started.
5. Runs `pnpm db:migrate`.
6. Starts `pnpm dev`. Pass `--no-dev` to stop after setup instead: `pnpm bootstrap --no-dev`.

To stop, press Ctrl+C in the terminal running the dev server, or run `pnpm stop` from the repository root. `pnpm stop`:

1. Stops the dev server that `pnpm bootstrap` started from this checkout, if it is still running (for example in another terminal). It only signals the process `pnpm bootstrap` recorded, never whatever happens to be on port 3000.
2. Stops the `oddlink-db` container with `docker stop`. The container and its data are kept, and the next `pnpm bootstrap` starts it again.

The `oddlink-db` container is shared by every checkout and worktree on this machine, so stopping it also takes Postgres away from them (their dev servers and tests fail until it is started again). Use `pnpm stop --keep-db` to stop only the dev server.

Before opening a pull request, run `pnpm verify`: it runs what CI runs, in the same order (`lint` → `typecheck` → `test:scripts` → migrations match `schema.ts` → `build` without `DATABASE_URL` → `test`) and stops at the first failure. CI also smoke-tests the production build, which `pnpm verify` skips; to run it locally, build first and point it at a database that does not exist yet (it is created and migrated): `SMOKE_DATABASE_URL=postgres://postgres:postgres@localhost:5432/oddlink_smoke node scripts/ci-smoke.mjs`. It needs Postgres running (`pnpm bootstrap` or `pnpm db:up`) and never starts anything itself.

### Manual setup

If you would rather run the steps yourself, this is all `pnpm bootstrap` does:

```bash
pnpm install
cp apps/web/.env.example apps/web/.env   # defaults work out of the box
pnpm db:up                               # start Postgres
pnpm db:migrate                          # create tables and seed words
pnpm dev                                 # http://localhost:3000
```

If the port is taken, or `pnpm db:up` complains that the name `oddlink-db` is in use, another checkout's database container is probably already running on `localhost:5432`; `pnpm bootstrap` simply reuses it.

Postgres is published on `127.0.0.1:5432` only, so other machines on your network cannot reach it (it runs as a superuser with the default password from `.env.example`). The default `localhost` URLs still work when `localhost` resolves to both `::1` and `127.0.0.1`: Node tries each address, so it reaches `127.0.0.1` even if `::1` comes first. A container created before this setting (when the port was published on every interface) keeps its old port binding: changing `ports` does not recreate it, and `pnpm bootstrap` reuses an existing container as it is (it warns if the old binding is still there). Run `pnpm db:down && pnpm db:up` once to recreate it (the data volume is kept; other checkouts and worktrees lose Postgres until it is back up). The container is shared by every checkout and worktree, and `pnpm db:up` from one still on an older `main` would recreate it with the old all-interfaces binding, so move every checkout to a commit that includes this change.

---

## Routes

| Route | What it does |
|---|---|
| `/` | Shorten a URL (Server Action) and see your recent links (stored in `localStorage`). Before the page hydrates (or without JavaScript) the form is a plain `POST /` and the page comes back with the result |
| `POST /api/issue` | Shorten a URL from anywhere else (see below) |
| `GET /api/health` | Health check: runs `SELECT 1` against the database (see below) |
| `GET /{shortCode}` | Handled in `proxy.ts`: counts and logs the access and adds it to the link's daily count in one SQL statement, then `302`s to the original URL (`503` if that write fails). Browser prefetches (`Sec-Purpose` or legacy `Purpose` carrying the `prefetch` token) and known bots (Next.js `userAgent().isBot`, e.g. Slackbot, Googlebot, facebookexternalhit) get the same `302` without being counted or logged, as does `HEAD`. Unknown or expired codes get a real `404`; disabled or deleted links get `410 Gone` (a static page, `no-store`, `noindex`, never the destination) |
| `GET /{shortCode}+` | Preview page (rewritten to `/preview/{shortCode}`): shows the destination host and full address, created / expires dates and total clicks, and a "Continue" button that goes through the short link itself. Viewing it never counts as a click. Unknown, unusable or malformed codes get a real `404`; disabled or deleted links get `410 Gone`; expired links get a page with an "Expired" banner and no button. `no-store`, `noindex`. A transparency feature for the person holding the link, not an abuse filter |
| `/analytics/{shortCode}` | Total clicks, created / expires dates, and daily clicks (read from per-day counts, not the access log). `proxy.ts` checks the code first so unknown codes get a real `404` and disabled or deleted ones `410 Gone` |

Short links (`/{shortCode}` and `/{shortCode}+`) answer only `GET`, `HEAD` and `OPTIONS`; any other method gets `405` with `Allow: GET, HEAD, OPTIONS`, and is never counted as a click.

### `POST /api/issue`

```bash
curl -X POST http://localhost:3000/api/issue \
  -H "Content-Type: application/json" \
  -d '{"originalUrl": "https://example.com/some/long/url"}'
```

```json
{
  "shortUrl": "http://localhost:3000/golden-clock-whispers-to-silent-butterfly",
  "originalUrl": "https://example.com/some/long/url"
}
```

The request must be sent with `Content-Type: application/json` (a `charset` parameter is fine); anything else gets `415` before the body is read or the request counts toward the rate limit. The body may be at most 16 KiB; a larger one gets `413`, checked from `Content-Length` when present and by stopping the read once the limit is passed otherwise, also before the request counts toward the rate limit.

Errors return `{"message": "..."}`: `400` for a blank or invalid URL (only `http`/`https` are accepted, and a URL that points back at this site's own short links is refused so short links cannot redirect to each other), `413` if the body is larger than 16 KiB, `415` if the `Content-Type` is not JSON, `422` if Google Safe Browsing flags the URL (the body also carries `"advisory": "Advisory provided by Google"` and `"advisoryUrl"`), `429` with a `Retry-After` header (seconds) when the client has issued too many links recently (see [Rate limiting](#rate-limiting)), `503` if no unique phrase could be generated.

### `GET /api/health`

Answers `200 {"status":"ok"}` when the database responds to `SELECT 1` within 2.5 seconds, and `503 {"status":"unavailable"}` when it fails or times out. `HEAD` gives the same status with no body. Responses are `Cache-Control: no-store` and `X-Robots-Tag: noindex`, and never include error details; the cause is logged server-side. The route runs on every request (never prerendered) and does not go through `proxy.ts`.

```bash
curl -i http://localhost:3000/api/health
```

The home page never touches the database, so a monitor pointed at `/` cannot tell when short links start failing with `503`. Point an uptime monitor (UptimeRobot or similar) at `/api/health` instead. On Supabase Free, its regular requests also keep the project from being paused for inactivity.

Methods other than `POST` and `OPTIONS` get `405` with `Allow: OPTIONS, POST`.

### Safe Browsing check

Before issuing, the destination is looked up in [Google Safe Browsing v5](https://developers.google.com/safe-browsing/reference) in [No-Storage Real-Time mode](https://developers.google.com/safe-browsing/reference/No.Storage.Real.Time.Mode): only 4-byte SHA-256 hash prefixes of the URL's host/path expressions are sent, never the URL itself (`apps/web/lib/links/safe-browsing/`). Matches for malware, social engineering, unwanted software and potentially harmful applications are refused. Answers are cached in memory per prefix (at most 30 minutes). If Google is slow (> 1 s), down, rate-limits us, or no key is set, the link is issued anyway (fail open). A rejected key or disabled API (`400`/`401`/`403`) or an exhausted quota (`429`) is logged with `console.error` as `safe_browsing outcome=config_error cause=invalid_key_or_request|access_denied|quota_exceeded`, at most once a minute per cause (repeats are warnings): alert on `outcome=config_error`, since checks stay off until the key or quota is fixed. Timeouts and `5xx` are warnings.

Setting up the key: create an API key in the Google Cloud console with the Safe Browsing API enabled, **restrict the key to the Safe Browsing API**, and set `SAFE_BROWSING_API_KEY` for every environment that runs `next start` — on Vercel that includes Preview deployments, not just Production. The Safe Browsing API is for non-commercial use; a commercial OddLink would move to Web Risk.

### Rate limiting

Issuing links is rate-limited in two layers ([ADR 0004](docs/adr/0004-rate-limiting.md)):

1. **Vercel WAF** (deploy-time, coarse): a rate-limit rule keyed by IP on `POST /api/issue` and on all `POST /` requests: Server Action calls carry a `Next-Action` header, but a form submitted before the page hydrates (or without JavaScript) is a plain multipart POST without it, so a rule that only matches the header misses those. Thresholds are set only in the Vercel dashboard. How many rules the Hobby plan allows is Unverified.
2. **App limiter** (final check, `apps/web/lib/rate-limit/`): a per-client fixed window counted in Postgres (`rate_limits`), shared by the form and the API. Invalid URLs are not counted; URLs Safe Browsing refuses are. Over the limit, the API answers `429` with `Retry-After` and the form shows a message. If the limiter's database query fails, the link is issued anyway (fail open). Thresholds come from `ISSUE_RATE_LIMIT_MAX` / `ISSUE_RATE_LIMIT_WINDOW_SECONDS`. Like `SAFE_BROWSING_API_KEY`, these and `RATE_LIMIT_SECRET` must be set for every environment that runs `next start` (on Vercel, Preview as well as Production), or the server refuses to start.

The client is identified by `x-real-ip`, else the first `x-forwarded-for` entry (IPv6 grouped by /64), stored only as an HMAC with `RATE_LIMIT_SECRET`, never as a raw address. This relies on the proxy in front overwriting those headers, as Vercel's edge does; a self-hosted deployment must put a reverse proxy in front that overwrites `X-Forwarded-For` / `X-Real-IP`.

Links expire one year after they are issued.

### Security headers

Every response (pages, the short-link `302`, the `404` pages, the API) gets a static Content-Security-Policy plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, a minimal `Permissions-Policy`, and `Strict-Transport-Security` in production (`apps/web/lib/http/security-headers.ts`, applied in `next.config.ts`). The CSP allows only this origin; scripts need `'unsafe-inline'` because a nonce-based CSP would force every page to render dynamically, giving up the prerendered shells. Anything that loads from another origin (analytics, embeds, a CDN font) must be added to the policy.

---

## Phrase Patterns

| Pattern | Example |
|---------|---------|
| `[adj]-[noun]-[verb]-to-[adj]-[noun]` | `golden-clock-whispers-to-silent-butterfly` |
| `[noun]-of-[adj]-[noun]-[verb]` | `river-of-broken-mirror-melts` |
| `[adj]-[noun]-[verb]-with-[adj]-[noun]` | `silent-cat-dances-with-lost-moon` |
| `[verb]-[adj]-[noun]-into-[noun]` | `fold-ancient-light-into-clock` |
| `[adj]-[noun]-[adv]-[verb]` | `hollow-tree-slowly-remembers` |
| `[noun]-[adv]-[verb]-[adj]-[noun]` | `smoke-gently-carries-blue-key` |

---

## Project Structure

```
oddlink/
├── scripts/                          bootstrap.mjs / stop.mjs / verify.mjs (plain Node, no dependencies), ci-smoke.mjs (production smoke test), vercel-deploy.mjs (production deploy from CI)
├── apps/
│   └── web/                          Next.js app
│       ├── proxy.ts                  short-link redirects, `+` previews and the analytics 404 check (runs before routing)
│       ├── app/                      routes only: home, analytics, preview, not-found, api/issue, api/health
│       ├── lib/
│       │   ├── middleware/           redirect / preview / analytics handling used by proxy.ts
│       │   ├── links/                issuing, resolving and counting links
│       │   ├── rate-limit/           per-client rate limit (Postgres counter, HMAC client keys)
│       │   ├── analytics/            analytics queries
│       │   ├── actions/              Server Actions
│       │   ├── zod/schemas/          request validation
│       │   └── db/                   Drizzle schema and client
│       ├── ui/                       app-specific components, by feature
│       ├── drizzle/                  SQL migrations (schema + seed words)
│       ├── scripts/                  operator CLI (link:disable / link:enable / link:delete, analytics:rebuild, db:migrate:deploy, run with tsx)
│       └── tests/                    integration tests, by feature
└── packages/
    ├── ui/                           @oddlink/ui: ErrorMessage, useCopy, charts
    ├── utils/                        @oddlink/utils: phrase generator (no framework or DB)
    ├── tailwind-config/              @oddlink/tailwind-config: shared theme.css
    └── tsconfig/                     @oddlink/tsconfig: shared TypeScript configs
```

Workspace packages are consumed as TypeScript source (`transpilePackages` in `apps/web/next.config.ts`), so they need no build step.

---

## Scripts

Run from the repository root; Turborepo runs each task in every package that defines it.

| Command | |
|---|---|
| `pnpm bootstrap` | Start: one-command local setup (see [Getting Started](#getting-started)); `--no-dev` skips starting the dev server |
| `pnpm stop` | Stop: the dev server started by `pnpm bootstrap`, then the `oddlink-db` container (data kept); `--keep-db` leaves the database running |
| `pnpm verify` | Run the CI checks locally: lint, typecheck, script tests, migrations match the schema, build (without `DATABASE_URL`), test. Needs Postgres running |
| `pnpm dev` / `build` / `start` | Next.js dev server / production build / production server |
| `pnpm lint` / `typecheck` | Lint (fails on warnings; covers every package and `scripts/`) / type check |
| `pnpm test` | Run tests (needs `db:up`; creates `oddlink_test` automatically) |
| `pnpm test:scripts` | Test `scripts/stop.mjs`, `scripts/vercel-deploy.mjs` (against a local stand-in for Vercel's API) and the pure helpers in `scripts/lib.mjs`, and check that `apps/web/docker-compose.yml` publishes Postgres on `127.0.0.1` only (also run by `pnpm verify` and CI). The Docker tests use their own throwaway container, never `oddlink-db`, and are skipped if Docker is not running |
| `pnpm db:up` / `db:down` | Create and start Postgres / remove the container (the data volume is kept) |
| `pnpm db:generate` | Generate a migration after changing `apps/web/lib/db/schema.ts` |
| `pnpm db:migrate` | Apply migrations to the local database. Never against production: use `db:migrate:deploy` (below), which takes the migration lock |
| `pnpm --filter web db:migrate:deploy` | Apply migrations to production: same migrations, with the migration lock, lock / statement / idle-in-transaction timeouts, retries and readable errors (see [Migrations on deploy](#migrations-on-deploy)). Run by CI's `deploy` job, and the only way to migrate production by hand |
| `pnpm --filter web link:disable` / `link:enable` / `link:delete` `<code>` | Operator commands (see [Operator commands](#operator-commands)) |
| `pnpm --filter web analytics:rebuild --time-zone <zone>` | Rebuild the daily click counts from the access log (see [Rebuilding daily click counts](#rebuilding-daily-click-counts)) |

CI (GitHub Actions) runs lint, typecheck, the script tests (`pnpm test:scripts`), a check that the committed migrations match `schema.ts`, build, a smoke test of the production server (`scripts/ci-smoke.mjs`) and test on every pull request and push to `main`. On a push to `main`, once those pass, its `deploy` job migrates the production database and then deploys that commit to Vercel (see [Migrations on deploy](#migrations-on-deploy)); it is skipped until the repository variable `AUTO_DEPLOY` is `true`.

### Operator commands

Take a short link out of service, put it back, or delete it, acting as the operator (the highest-ranked actor: it can clear any disable, and no one else can undo its disable). There is no admin web page; these run against the database directly.

```bash
pnpm --filter web link:disable <code>         # stop redirecting
pnpm --filter web link:enable <code>          # undo a disable (any actor's)
pnpm --filter web link:delete <code>          # irreversible: asks you to type the code to confirm
pnpm --filter web link:delete --yes <code>    # skip the prompt (required when not in a terminal)
```

`<code>` is a short code (`golden-clock-whispers`) or a pasted short link (`http://localhost:3000/golden-clock-whispers`, its `+` preview link, or its `/analytics/…` or `/preview/…` page); any other path is rejected, and the host is not checked, so a pasted production link still acts on whichever database `DATABASE_URL` points to. Delete keeps the row as a tombstone so the phrase is never issued again, clears its URL and count, and removes its access logs and daily click counts; it cannot be undone. The link stops redirecting as soon as the tombstone is written; its logs are removed afterwards, in batches, and then its daily click counts, without holding up redirects to it or to other links. If the command fails with a database error, the link may already be deleted (the error says so); run the same delete again to remove the remaining logs and daily click counts (it prints `deleted:` when it removed any, `already deleted:` when there were none left). Two deletes of the same link at the same time take turns removing its logs and daily click counts, and each finishes only once none is left; one that waits longer than a few seconds for the other fails with a database error and can be run again. Without a terminal and without `--yes`, delete refuses.

Each run prints one line (`disabled: <code>`, `already disabled: <code>`, `not found: <code>`, …) and never the destination URL or connection details. Exit codes: `0` done or already in that state, `1` not found / deleted / not allowed / confirmation mismatch / database error, `2` usage error (including a refused delete or a missing `DATABASE_URL`). `pnpm --filter` reports every failure as `1`; a script that needs the exact code can run `pnpm -C apps/web link:disable <code>` instead.

The commands read `DATABASE_URL` from `apps/web/.env`, like `pnpm db:migrate`; a value set in the shell takes precedence. To act on production, pass the URL of the role that owns the tables (the one migrations use, `postgres` on Supabase) for that one command, without writing it into your shell history. They would also work through the app's login role (`apps/web/tests/db/app-role.test.ts` runs them as a member of `oddlink_app`, because owner control in [ADR 0003](docs/adr/0003-optional-accounts.md) will run the same code from the app), but keeping to the owner leaves the app's password only in the deployment's settings.

```bash
read -rs DATABASE_URL && export DATABASE_URL   # paste the owner's URL; nothing is echoed
pnpm --filter web link:disable <code>
unset DATABASE_URL
```

These commands use the app's connection code, so for a TLS database also export `DATABASE_CA_CERT` (for example `export DATABASE_CA_CERT="$(cat ca.pem)"`); without it they refuse a database on another machine, and a URL with `sslmode` is rejected.

`DATABASE_URL=postgres://… pnpm --filter web link:disable <code>` also works, but leaves the credentials in your shell history unless your shell skips commands that start with a space (zsh `setopt HIST_IGNORE_SPACE`, bash `HISTCONTROL=ignorespace`) and you prefix one. Never put production credentials in `apps/web/.env` of a working copy.

### Rebuilding daily click counts

The analytics graph reads `daily_access_counts` (clicks per link per day), never `access_log`. Each counted redirect adds 1 to its day in the same SQL statement that writes its log row, with the day cut at midnight in `APP_TIME_ZONE`, and deleting a link removes its daily counts after its logs. A migration cannot know the deployment's `APP_TIME_ZONE`, so the one that adds the table (`0007_daily_access_counts`) leaves it empty, and the operator fills it from `access_log`:

```bash
pnpm --filter web analytics:rebuild --time-zone Asia/Tokyo    # the deployment's APP_TIME_ZONE
# stderr: rebuilding daily_access_counts with days in <zone>, then a progress line every 500 links
# stdout: rebuilt daily_access_counts in <zone>: <n> links, <n> link-days, <n> clicks in <t>s
```

**Deploying the table**, in this order:

1. **Migrate**, as the role that owns the tables, like every migration (see [Database connection](#database-connection)). In production, the `deploy` job does this and then starts the deployment of step 2 (see [Migrations on deploy](#migrations-on-deploy)); by hand, `pnpm --filter web db:migrate:deploy` (never `pnpm db:migrate` against production). `0008_app_role` gives the app's role its privileges and policy on `daily_access_counts` along with the other tables; a release that adds a table must do the same in its own migration, or every statement of the app on that table fails. The redirect code of this release writes to the new table, so if it is deployed before the migration, every counted redirect fails with `503` and the analytics page errors. The old code ignores the table, so migrating first is safe. Adding the table's foreign key takes a `SHARE ROW EXCLUSIVE` lock on `url_mappings` for a moment (the table is empty, so there is nothing to check), but it first waits for every transaction that holds that table, and counted redirects queue behind it meanwhile. The migration therefore gives up after 3 seconds of waiting (`lock_timeout`) and rolls back whole; `db:migrate:deploy` tries again, and with `pnpm db:migrate` (local databases only) run it again. With `pnpm db:migrate` that bound does not cover `0006_enable_rls` if it is still pending and applied in the same run: it runs first, takes an `ACCESS EXCLUSIVE` lock on every table without a lock timeout, and waits for any long transaction as long as it takes. `db:migrate:deploy` sets the lock timeout for its whole session, so it covers `0006` too (from `0007` on, 0007's own `SET LOCAL` 3 s applies in either case).
2. **Deploy the app, and wait until the previous deployment no longer serves traffic.** Old instances keep logging clicks without adding them to the daily counts, and a rebuild that runs while they serve misses the clicks they log after it has passed their link. On Vercel, old deployments and Preview deployments stay reachable at their own URLs after a new production deployment, and an old production deployment still uses the production database (Preview deployments must not; see [Deploying to Vercel](#deploying-to-vercel)). A click through such a URL is logged without a daily count by code older than this release (and fails with `503` on this release's code before the migration). That leaves a link's daily counts below its logs until the next rebuild, which fixes such drift whenever it runs.
3. **`pnpm --filter web analytics:rebuild --time-zone <zone>`**, with the deployment's `APP_TIME_ZONE` as `<zone>`. Until it finishes, links show daily clicks only for clicks since step 2.

After migrating, run `link:delete` only from a checkout of this release or later: older code deletes a link's logs but leaves its daily counts (running the same delete again from this release, or the next rebuild, removes them). Rolling the app back to a release without daily counts and forward again also needs another rebuild once the newer release serves all traffic, since the older code logs clicks without counting them.

**Changing `APP_TIME_ZONE`** follows the same order: change the variable, redeploy, wait until no instance with the old value serves traffic, then run the rebuild with the new value. Until then the table mixes days cut in both zones, and clicks near midnight can sit on the neighbouring day.

- **The zone is passed explicitly**, as `--time-zone <zone>`: the deployment's `APP_TIME_ZONE`, an IANA name such as `Asia/Tokyo` or `UTC`. It is required, because `apps/web/.env.example` sets `APP_TIME_ZONE` to the dev zone, so an operator who exported only the production `DATABASE_URL` would otherwise rebuild in that zone. If `APP_TIME_ZONE` is also set (in the shell or `apps/web/.env`) and differs, the command refuses (exit `2`). It prints the zone before it starts, then asks Postgres whether it knows the name, and exits `2` if not (Node accepts some names Postgres rejects, such as `US/Pacific-New`), before touching any link. Point `DATABASE_URL` at production the same way as for the commands above. `--help` works without either.
- **How it runs alongside traffic.** It takes no table lock. It goes link by link (only links that have logs or daily counts), in two short transactions per link, split at yesterday in the given zone:
  1. *Days before yesterday*: locks the link's row `FOR KEY SHARE`. Redirects, to that link and every other, go on; only `link:disable`, `link:enable` and `link:delete` of that link wait for it (they fail after their 5-second statement timeout; run them again). While one of those commands waits, a counted redirect to that link that collides with another in-flight redirect to it can wait behind the command too, up to those 5 seconds, so avoid running them on a busy link during a rebuild. For a link with a long history this is the long part: each statement may run up to 5 minutes, and if the command goes quiet for 30 seconds between two of its statements, the transaction is ended and the run stops (exit `1`).
  2. *Yesterday and later*: locks the link's row `FOR NO KEY UPDATE`, so counted redirects to that link (`GET` clicks) wait until it commits. It reads that one link's log from a few hours before yesterday began (at most about two days and a quarter). While it holds the row it runs two statements, each given up after 1.5 seconds, and makes three round trips to the command, each given up after 1 second (`idle_in_transaction_session_timeout`); a statement that runs too long skips the link, and a stalled round trip ends the transaction and stops the run (exit `1`). In the worst case a waiting redirect is held about 7 seconds (the 1-second lock wait included), past its own 5-second limit, and fails with `503`; normally the step takes milliseconds. Redirects to other links do not wait, and neither do `HEAD`, prefetches, bots, previews or the analytics page, which never lock the row.

  A redirect that commits before step 2 locks the row is in the rebuilt counts, and one after it adds its own click to them, so nothing is counted twice or lost. This relies on every redirect running meanwhile cutting days in the same zone (hence step 2 of the deploy order). The analytics page shows a link's old counts until its steps commit, and between the two may show its older days rebuilt and its recent days not yet.
- **When a link is in use.** A step that cannot lock the link's row within 1 second (during a `link:delete` of it, say), hits a deadlock, or collides with another rebuild (unique violation, `23505`) is tried 3 times. After that, or if a step exceeds its statement timeout, the link is skipped: it keeps its old counts (or has only its older days rebuilt), and the other links go on. The command names the skipped links on stderr and exits `1`; run it again. Any other database failure stops it (exit `1`; links already done keep their new counts); run it again. Running it again only rewrites the same counts, with the same short waits as above. Do not run two at once: they can collide on any link they reach at the same time (not only across midnight), which is then retried or skipped, and a rerun fixes it.
- Exit codes: `0` every link rebuilt, `1` some links skipped or a database error (run it again), `2` usage error (no or invalid `--time-zone`, a zone Postgres does not know, `APP_TIME_ZONE` set to another zone), missing `DATABASE_URL`, or an invalid environment variable (named, never its value).

---

## Deploying to Vercel

Create the Vercel project with **Root Directory** set to `apps/web`; Vercel installs and builds from there, so it reads the Node.js version from `apps/web/package.json`. Migrate the production database by hand *before* creating or importing the project (step 2 of [Setting it up](#setting-it-up)): creating it starts a production deployment that the `deploy` job never sees.

- **Node.js version:** `apps/web/package.json` pins `"engines": { "node": "26.x" }`, the same major as `.nvmrc` and CI. Vercel's `engines.node` overrides the project's **Node.js Version** setting (Settings → Build and Deployment), but set that to **26.x** too so the two never disagree. Keep a single `N.x` major: an open range such as `>=26` lets Vercel move to a newer major on its own. To change the major, update `.nvmrc`, `apps/web` `engines` and `@types/node` together, and keep the root `engines` range admitting it; `apps/web/tests/node-version.test.ts` fails if they disagree.
- **Environment variables:** see [Environment Variables](#environment-variables). Set every required one for Preview as well as Production, but give Preview its own database: Preview's `DATABASE_URL` (and `DATABASE_CA_CERT`) must point to a non-production database, never the production one. A Preview deployment runs a pull request's code, whose migrations have not been applied to production, and it would write test clicks and links into production data. Preview's database gets its own app login (see **Database role** below).
- **Production deploys and migrations:** production is deployed by the `deploy` job in `.github/workflows/ci.yml` after it has migrated the production database, not by Vercel's Git integration; see [Migrations on deploy](#migrations-on-deploy). Pull requests still get Preview deployments from Vercel as usual. Migrations and the operator commands always use the URL of the role that owns the tables (`postgres` on Supabase), never the app's login, which can create nothing and could not apply the next migration's grants and policies; that includes the deploy job's `DATABASE_URL` secret (step 4 of [Setting it up](#setting-it-up)). The release that adds daily click counts also needs a rebuild after it; see [Rebuilding daily click counts](#rebuilding-daily-click-counts) for the order.
- **Database role:** the app connects as a login role that is a member of `oddlink_app`, never as the owner. Once, after the migrations have created `oddlink_app` in the production database (in a new setup, at step 2 of [Setting it up](#setting-it-up)): create the login role there and run the checks that follow it (see [The app's role](#database-connection)), then set Production's `DATABASE_URL` to that login and redeploy (re-run the latest `CI` run on `main`, or deploy by hand as at the end of [Setting it up](#setting-it-up)). Preview deployments must never point at the production database: give Preview a separate, non-production database, migrated as its owner, with its own login created and checked the same way, and set Preview's `DATABASE_URL` to that login. Check `GET /api/health`, then issue a link and follow it (a missing privilege shows as `503` on the redirect and an error on issuing). Until `DATABASE_URL` changes, the app keeps connecting as the owner, which the migration does not affect; setting it back to the owner's URL and redeploying undoes the switch (a Vercel deployment keeps the variables it was created with).
- **Supabase Data API:** turn it off in the Supabase dashboard. The app connects to Postgres directly and never uses it; Row Level Security on every table is a second layer, not a reason to leave it on (see [Database connection](#database-connection)).

### Migrations on deploy

On a push to `main`, Vercel would deploy the new code at once, and code that reads a new column or table answers every redirect with `503` until someone migrates. So production deploys are driven by CI instead ([ADR 0005](docs/adr/0005-production-migrations-on-deploy.md)):

1. `apps/web/vercel.json` turns off Vercel's Git deployments for `main` (`"git": { "deploymentEnabled": { "main": false } }`). Other branches, and so pull requests' Preview deployments, are unaffected. (`git.deploymentEnabled` replaces `github.enabled`, which Vercel has deprecated.)
2. CI's `check` job runs on the push as on any other.
3. When it passes, the `deploy` job (same workflow) checks that the commit is still the tip of `main`, then runs `pnpm --filter web db:migrate:deploy` against the production database.
4. Only if the migration succeeded, and the commit is still the tip of `main`, it asks Vercel's REST API for a new production deployment of that exact commit (`scripts/vercel-deploy.mjs`, with `forceNew=1`) and waits until production serves it: `readyState` `READY` *and* `readySubstate` `PROMOTED`, with target `production`, no alias error, and Vercel reporting that commit (`gitSource.sha` or `meta.githubCommitSha`). `READY` alone only means the build is done. The step fails if the build ends `ERROR`, `CANCELED` or `BLOCKED`, and cancels a build that is not ready within 15 minutes, so it cannot go live later. A build that is `READY` but still `STAGED` (or `ROLLING`, or with no substate) at the 15-minute mark fails the step *without* being cancelled: the build is fine, production just does not serve it. It prints only the deployment's id, state and URL.

**A red `STAGED` result after an Instant Rollback:** a rollback on Vercel turns off auto-assignment of production domains, so every later production deployment stays `STAGED` and the job fails. Undo the rollback first (in Vercel, **Manage** on the project's production deployment tile, or promote a deployment), which turns auto-assignment back on; then promote the staged deployment or re-run the job. Remember that a rollback runs old code against the current schema, which only works because migrations are backward compatible (next paragraph).

If the migration fails, nothing is deployed and production keeps serving the previous deployment on the unchanged schema (all pending migrations are applied in one transaction, so a failure applies none of them). Fix the cause and re-run the failed job from the Actions tab, or push a fix. If the deployment fails after a successful migration, production keeps serving the previous deployment on the new schema, which is why the next rule matters.

**Every migration must work with the code that is already live.** The migration runs while the previous deployment still serves traffic, and keeps running against it if the deployment fails or is rolled back on Vercel. Make schema changes in steps, each in its own release: *expand* (add the new column or table, nullable or with a default, and code that copes with both shapes), *deploy*, then *contract* (drop what the old code used) only once no deployment that may serve traffic, rollback targets included, reads it. A rename is an add, a copy and a later drop, never `RENAME`.

What `db:migrate:deploy` does (`apps/web/scripts/migrate-deploy/`): it applies the same migrations with the same migrator and bookkeeping table as `pnpm db:migrate`, over one session, and in that session:

- **Lock timeout.** It sets `lock_timeout` (3 s in the workflow, `--lock-timeout` to change it) with `SET`, so a DDL statement that waits for a table lock (for example `0006_enable_rls`, which needs `ACCESS EXCLUSIVE` on every table) gives up instead of making redirects queue behind it indefinitely. The attempt then rolls back whole, and the command waits 15 seconds and tries again, three attempts in all. The setting is a `SET` rather than a startup parameter (`PGOPTIONS` or `options=` in the URL) because a pooler may not pass startup parameters on. `0007_daily_access_counts` sets `SET LOCAL lock_timeout = '3s'` itself, and that wins over `--lock-timeout` for the rest of the transaction, which holds every migration applied after it in the same run: a larger `--lock-timeout` only applies up to 0007.
- **Statement timeout.** It sets `statement_timeout` the same way (15 minutes in the workflow, `--statement-timeout` to change it). A session `SET` overrides a default set on the role (`ALTER ROLE … SET statement_timeout`, see [Statement timeout](#database-connection)) or the database, so no such default on the owner that migrates cuts a migration short, and a statement that hangs still ends. (The app's 5 s is set on its own login, `oddlink_app_login`, which migrations never use.) A statement timeout is not retried.
- **Idle in a transaction.** It sets `idle_in_transaction_session_timeout` to 1 minute the same way. The migrator sends its statements back to back, so a client that goes quiet inside the migration's transaction is stuck, and the server then ends the session (rolling everything back) instead of letting the locks it holds block redirects until the connection dies.
- **One run at a time.** It takes a session advisory lock before migrating, with `pg_try_advisory_lock`, asking every 2 seconds for up to a minute; if another run still holds it, it stops with "another migration run holds the migration lock" (distinct from a table lock timeout) and applies nothing. This is also what keeps a migration started by hand from running at the same time as the job's, which is why production is migrated with `db:migrate:deploy` only, never `pnpm db:migrate` (which takes no lock). In CI, the workflow's own `concurrency` group already runs the runs for pushes to `main` one at a time: a newer push's run waits for the whole older run, a running one is never cancelled, and GitHub drops an older run that is still waiting in favour of the newest, which applies every pending migration. The `deploy` job's own group keeps that true for the job should the workflow's group change.
- **Clean session.** Before disconnecting it releases its advisory locks and resets the three timeouts, so a server session that a pooler hands to the next client does not keep them.
- **Errors.** On failure it prints the Postgres error code and message (`drizzle-kit migrate` exits without printing them), and never the connection string. The workflow passes `--codes-only`, so the public Actions log shows only the SQLSTATE (for example `55P03`), not the server's message, which can quote object names or data; reproduce with the same command without `--codes-only` from a trusted machine to see the message.
- **TLS.** It connects like the app: with `DATABASE_CA_CERT`, over TLS with the certificate chain and host name verified (the equivalent of `sslmode=verify-full`); without it, only to a database on this machine.

**Order of deploys.** The deployment request names the commit (`gitSource.sha`), so Vercel builds exactly the commit that was migrated for, whatever `main` points to by then, and the step checks the commit of the deployment that ends up serving production. Runs for pushes to `main` already go one at a time (the workflow's concurrency group, above), so an older run cannot deploy after a newer one has started. The job also checks that its commit is still the tip of `main`, before migrating and again before deploying (the second check is defence in depth), and otherwise stops without deploying: the run for the newer commit, which waits behind this one, then migrates (anything newer) and deploys that commit, which contains this one.

That hand-over needs a run for the newer commit, so before skipping, the job looks for a `CI` run for it (waiting up to a minute for one to appear) and **fails** if there is none. **Never push to `main` with `[skip ci]`** (or any of GitHub's other skip markers) **and never with `GITHUB_TOKEN`** (from another workflow, say): GitHub starts no workflow run for such a push, so no run would migrate and deploy it. If it happens, push another commit to `main` normally. What remains:

- If the newer commit fails `check`, its `deploy` job never runs, and neither commit is deployed until a fix is pushed to `main` (re-running the older run does not help: it is no longer the tip).
- If `main` moves between the second check and Vercel creating the deployment, this run deploys its own commit and waits for it to finish; the newer run starts only afterwards and deploys its commit later, so production still ends on the newest commit.
- If a deploy job is cancelled by hand while its build is running, the deploy step cancels that build on Vercel before it stops (best effort, within 5 seconds; that GitHub's cancellation signal reaches the script in time is Unverified). Check in Vercel that no build of that commit is still running, and cancel it there if one is, or it can still go live, possibly after the next run's deployment.

Operator steps tied to a particular migration stay manual. After `0007_daily_access_counts` is first applied to a database that already has clicks, wait until the new deployment serves all traffic, then run `pnpm --filter web analytics:rebuild --time-zone <zone>` (see [Rebuilding daily click counts](#rebuilding-daily-click-counts)); on a database that starts empty there is nothing to rebuild.

#### Setting it up

**Once this change is merged and a Vercel project is connected to the repository, `apps/web/vercel.json` stops Vercel from deploying `main` to production: production stays on whatever it last served until `AUTO_DEPLOY` is switched on (step 6) or a deploy is made by hand (below).** Pull requests' Preview deployments carry on as before. The job is skipped until it is switched on, so pushes to `main` do not fail before the setup below is done. Do the steps in this order:

1. **Supabase:** take the **Session pooler** connection string from the project's **Connect** dialog (port `5432`, user `postgres.<project-ref>`, which is the role `postgres`). Use the session pooler or a direct connection, not the transaction pooler (port `6543`) that the app uses: the migration relies on session state (`SET lock_timeout`, the advisory lock) that transaction mode drops between transactions. The direct connection (`db.<project-ref>.supabase.co`) is IPv6-only unless the IPv4 add-on is enabled, and GitHub-hosted runners are not known to reach IPv6 (Unverified), so the session pooler is the default choice. A table is owned by the role that created it, and only its owner can alter it, so keep migrating as the same role (`postgres` unless you have set up others). The app itself connects as a separate login, never as this role; see [The app's role](#database-connection).
2. **Migrate the production database by hand, before creating or importing the Vercel project.** Creating (importing) the project starts a first production deployment of `main` straight away, which the `deploy` job never sees, so the schema it needs must already exist. From a trusted machine, in a checkout of `main`, pass the production URL (the session pooler URL from step 1) for this one command, as in [Operator commands](#operator-commands), without writing it into your shell history:

   ```bash
   read -rs DATABASE_URL && export DATABASE_URL   # paste the URL; nothing is echoed
   export DATABASE_CA_CERT="$(cat prod-ca-2021.crt)"   # the CA from Supabase (see Database connection)
   pnpm --filter web db:migrate:deploy
   unset DATABASE_URL DATABASE_CA_CERT
   ```

   It ends with `applied N migration(s)` or `no pending migrations`. A failure with a TLS code (for example `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or `ERR_TLS_CERT_ALTNAME_INVALID`) means the server's certificate did not verify against that CA for that host; see step 7. Use `db:migrate:deploy`, never `pnpm db:migrate`, against production (see [Migrations on deploy](#migrations-on-deploy)).

   Then, still as the owner, create the app's login and run its checks (see [The app's role](#database-connection)): that login, not this URL, is the `DATABASE_URL` the Vercel project gets in step 3.
3. **Vercel:**
   - Only now create (import) the project, with **Root Directory** `apps/web` (see [Deploying to Vercel](#deploying-to-vercel)).
   - Note the project's **Project ID** (Settings → General) and, if the project belongs to a team, the team's ID (team Settings → General).
   - Create an access token (Account Settings → Tokens), scoped to the team or personal account that owns the project, with an expiry date. Treat it as giving access to everything in that scope, not only this project, and renew it before it expires (an expired token makes the deploy step fail with an HTTP error from Vercel).
   - On the **Hobby** plan, Vercel deploys a commit only if its author is the Vercel account's owner, identified through the account's linked GitHub login or e-mail ([Troubleshoot project collaboration](https://vercel.com/docs/deployments/troubleshoot-project-collaboration)). Whether that check also applies to deployments created through the API is Unverified; if the deploy step reports `BLOCKED`, check the commit author first. Commits by other people, or squash merges authored by someone else, may need a Pro team.
4. **GitHub environment:** in the repository's **Settings → Environments**, create an environment named `production`:
   - **Deployment branches and tags:** *Selected branches and tags*, with only `main`. This is what keeps a workflow edited on another branch or in a pull request from reading the secrets below.
   - **Required reviewers** (recommended): each production deploy then waits for an approval. See the note on protecting `main` below.
   - **Environment secrets:** `DATABASE_URL` (the session pooler URL from step 1, with no query parameters; it must log in as the role that owns the tables, since migrations create and alter them, never as the app's login (see [The app's role](#database-connection))), `DATABASE_CA_CERT` (the Supabase CA, as PEM or base64, as for the app; see [Database connection](#database-connection)), `VERCEL_TOKEN` (from step 3) and `VERCEL_PROJECT_ID` (from step 3; it may be an environment *variable* instead, since it is not a credential).
   - **Environment variables** (optional): `VERCEL_TEAM_ID`, if the project belongs to a team (it is sent as `?teamId=`); `VERCEL_PROJECT_NAME`, if the Vercel project's name differs from the repository's (`oddlink`). The GitHub repository id is taken from the workflow context (`github.repository_id`).
5. **Protect `main`:** the environment's branch rule only checks the branch name, so it is only as strong as `main`'s own protection: anyone who can push to `main` can run any workflow there with these secrets. Add a ruleset (or branch protection) on `main` that requires a pull request and the `check` status check, and blocks force pushes and deletion; Required reviewers on the environment adds a second gate.
6. **Switch it on:** under **Settings → Secrets and variables → Actions → Variables**, add the *repository* variable `AUTO_DEPLOY` with the value `true` (an environment variable would not do: the job's condition is checked before the job enters the environment). Setting it to anything else, or deleting it, switches the job off again.
7. **Check the first deploy in the Vercel dashboard before relying on it.** This is a gate, not a formality: push to `main` (or re-run the latest `CI` run on `main`), and do not merge anything that needs a migration until all of the following hold. The `deploy` job prints the migration result, `deployment dpl_…: READY (PROMOTED)` and `… is READY and PROMOTED: production serves <commit>`. In Vercel's **Deployments** list there is exactly one new production deployment, for the pushed commit, and **no** deployment created by the Git push itself. If Vercel also deployed from the push, `git.deploymentEnabled` is not in effect (check that the project's Root Directory is `apps/web`, where `vercel.json` lives): switch `AUTO_DEPLOY` off until that is fixed, because then code goes live before its migration. If the API deployment is refused or never appears, `git.deploymentEnabled` may also apply to API deployments (Unverified, see below); the step's error says what Vercel answered. A `STAGED` failure means production builds are not promoted automatically: after an Instant Rollback, undo the rollback first (see above); otherwise promote the deployment in the dashboard and find out why the project stages them. A TLS verification failure in the migration step (only a code such as `SELF_SIGNED_CERT_IN_CHAIN` or `ERR_TLS_CERT_ALTNAME_INVALID` in the public log) means the session pooler's certificate does not chain to the CA in `DATABASE_CA_CERT`, or does not name the pooler's host: whether Supabase's session pooler presents a certificate under the CA downloadable from the dashboard is **Unverified**. It fails closed (nothing is migrated or deployed); never weaken verification to get past it, but check that `DATABASE_CA_CERT` holds the CA from the dashboard and that `DATABASE_URL` uses the pooler's own host name, and ask Supabase which CA the pooler's certificate chains to.

Why the REST API rather than a Deploy Hook: Vercel's Deploy Hooks documentation says hooks are not triggered when `github.enabled = false` is set, and `github.enabled` is deprecated in favour of `git.deploymentEnabled`; it does not say what `git.deploymentEnabled` does to hooks. A hook also deploys whatever the branch points to when Vercel reads it, not a given commit. Whether `git.deploymentEnabled.main = false` affects deployments created through the API with an explicit `gitSource` is likewise **Unverified**; the documentation describes it only as stopping deployments "upon commits". Hence the gate in step 7.

To deploy by hand (with `AUTO_DEPLOY` off, say), do the same in the same order: migrate with `DATABASE_URL` and `DATABASE_CA_CERT` exported as in step 2 (never `pnpm db:migrate`), `pnpm --filter web db:migrate:deploy`, then deploy the commit you migrated for, either with `VERCEL_TOKEN` and `VERCEL_PROJECT_ID` (and `VERCEL_TEAM_ID`) exported, `node scripts/vercel-deploy.mjs --project-name oddlink --repo-id <GitHub repository id> --sha <commit>`, or from the Vercel dashboard.

---

## Environment Variables

Set in `apps/web/.env`, or in the shell (`turbo.json` passes these through to the tasks).

To add a variable, add it to the schema in `apps/web/lib/env.ts`; `apps/web/tests/env-manifest.test.ts` then fails until this table, `apps/web/.env.example`, `turbo.json` (`build.env` and `dev.passThroughEnv`) and the `test.env` of `apps/web/vitest.config.mts` list it.

| Variable | Default | Required | Description |
|----------|---------|----------|-------------|
| `DATABASE_URL` | — | In production | Postgres connection string (`postgres://` or `postgresql://`). In production it must not point to this machine (see below), and it uses the app's login role, not the owner (see [Database connection](#database-connection)). TLS query parameters (`sslmode`, `ssl`, `sslrootcert`, …) are rejected: TLS is set by `DATABASE_CA_CERT` |
| `DATABASE_CA_CERT` | — | In production, and whenever `DATABASE_URL` is not on this machine | CA certificate the database server must chain to, as PEM text (newlines, or literal `\n` on one line) or that PEM base64-encoded. When set, the app connects over TLS and verifies the certificate and host name; when unset, it connects without TLS, which is only accepted for a database on this machine (see [Database connection](#database-connection)) |
| `ALLOW_LOCAL_PRODUCTION` | — | No | `1` lets a production process on this machine use local URLs (see below) and, with a local `DATABASE_URL`, run without `DATABASE_CA_CERT`. An error on Vercel; never set it in a deploy environment |
| `BASE_URL` | `http://localhost:3000` | In production | Absolute `http`/`https` URL used in generated short links; no credentials, query or fragment; trailing slashes are removed. In production it must be `https` and must not point to this machine (see below) |
| `SAFE_BROWSING_API_KEY` | — | In production | Google Safe Browsing API key used to refuse phishing/malware URLs when issuing. Without it (dev, tests) the check is skipped with one warning |
| `RATE_LIMIT_SECRET` | dev-only value | In production | Secret (32+ characters, e.g. `openssl rand -hex 32`) used to HMAC client addresses for rate limiting |
| `ISSUE_RATE_LIMIT_MAX` | dev-only value | In production | Links one client may issue per window (positive integer) |
| `ISSUE_RATE_LIMIT_WINDOW_SECONDS` | dev-only value | In production | Rate-limit window length in seconds (positive integer) |
| `APP_TIME_ZONE` | `Asia/Tokyo` | No | IANA time zone name (e.g. `Asia/Tokyo`, `UTC`) for daily click counts and dates; offsets like `+09:00` are rejected. To change it, redeploy, wait for the old instances to stop, then run [`analytics:rebuild --time-zone <zone>`](#rebuilding-daily-click-counts) |
| `TEST_DATABASE_URL` | — | For `pnpm test` | Database used by the tests (not read by the app). The tests truncate its tables, so they refuse to run unless the database name ends in `_test` or `_test_<suffix>` (e.g. `oddlink_test`, `oddlink_test_97`) |
| `TEST_CLOCK_START` | — | No | Tests only: an ISO 8601 instant (e.g. `2028-02-29T14:59:59.99Z`) at which every test starts, on both the JS clock and the database `now()`, to check that tests pass just before a minute, day or leap-day boundary |
| `DB_NAME` / `DB_USERNAME` / `DB_PASSWORD` | `oddlink` / `postgres` / `postgres` | No | Used by `apps/web/docker-compose.yml` |

The app validates these at startup (`apps/web/lib/env.ts`). In production (`next start`), a missing `BASE_URL`, `DATABASE_URL`, `DATABASE_CA_CERT`, `SAFE_BROWSING_API_KEY`, `RATE_LIMIT_SECRET`, `ISSUE_RATE_LIMIT_MAX` or `ISSUE_RATE_LIMIT_WINDOW_SECONDS`, or any malformed value, prints every problem and exits. In development and tests, missing values fall back to the defaults. `next build` needs none of them.

Production also refuses local URLs, so values copied from `.env.example` into a deploy environment fail at startup instead of issuing `localhost` short links: `BASE_URL` must use `https`, and neither `BASE_URL` nor `DATABASE_URL` may point to this machine (`localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, `::`, or for the database an empty host or a Unix socket). To try a production build locally, opt in explicitly:

```bash
pnpm build
ALLOW_LOCAL_PRODUCTION=1 pnpm start      # or uncomment it in apps/web/.env
```

`ALLOW_LOCAL_PRODUCTION=1` lifts only these local-URL rules, and with a local `DATABASE_URL` the `DATABASE_CA_CERT` requirement; everything else (the required variables, URL shapes) is still checked. Only the exact value `1` is accepted, and when Vercel's system variables (`VERCEL`, `VERCEL_ENV`) are present it is itself an error, at build and at startup, so it cannot switch the rules off in a Vercel deployment.

### Database connection

The pool (`apps/web/lib/db/index.ts`) is sized for serverless functions, where every instance holds its own pool: at most 5 connections, idle ones closed after 5 seconds, and `attachDatabasePool` from `@vercel/functions` keeps a Vercel function alive until released connections pass that idle timeout, so they are closed rather than left open while the instance is suspended. Off Vercel it does not wait for anything.

**TLS.** With `DATABASE_CA_CERT` set, the connection uses TLS with `rejectUnauthorized: true` and Node's host-name check, the equivalent of libpq `sslmode=verify-full`; verification is never turned off. Without it, the connection is plain TCP, which is what the local Docker Postgres expects; a `DATABASE_URL` pointing to another machine is refused in every mode (dev servers and operator commands included), so the password never crosses the network in plain text. Production refuses to start without `DATABASE_CA_CERT` unless `DATABASE_URL` points to this machine and `ALLOW_LOCAL_PRODUCTION=1` is set (an error on Vercel).

`DATABASE_URL` must not carry TLS query parameters. node-postgres parses the connection string and lets it override the `ssl` option, so `?sslmode=require` would drop the CA, `?sslmode=disable` would turn TLS off and `?sslmode=no-verify` would turn verification off; rejecting them keeps `DATABASE_CA_CERT` the only switch. `PGSSLMODE` in the environment is ignored for the same reason.

For Supabase, download the CA from the project's Database Settings (SSL Configuration) and set it on Vercel for Production and Preview. A multi-line value can be pasted as is; if a setting only takes one line, use `base64 < prod-ca-2021.crt | tr -d '\n'` (the filename is whatever the dashboard gives you). Consider turning on Supabase's SSL enforcement too, so the server refuses plaintext clients as well.

Migrations follow the same rules: `pnpm db:migrate` (drizzle-kit, through `apps/web/drizzle.config.ts`) and `pnpm --filter web db:migrate:deploy` read `DATABASE_CA_CERT` too, verify the certificate and host name when it is set, refuse a database on another machine when it is not, and refuse TLS query parameters (`apps/web/lib/db/migration-credentials.ts`). With a CA, drizzle-kit gets the URL split into host, port, user, password and database, so the URL may then carry no query parameters at all. Against production, run only `db:migrate:deploy`: `pnpm db:migrate` takes no migration lock, so it could run at the same time as the deploy job's migration, and it sets none of the timeouts (see [Migrations on deploy](#migrations-on-deploy)).

**Statement timeout.** The pool sends `statement_timeout=5000` as a startup parameter. That works on a direct connection and on Supavisor in session mode (port 5432), but Supabase documents that session-level settings cannot be used through Supavisor in transaction mode (port 6543), which is the URL to use on Vercel. Whether Supavisor applies the startup parameter there is Unverified, so set the timeout on the database role as well, once, from the SQL editor:

```sql
ALTER ROLE <app_role> SET statement_timeout = '5s';
```

`<app_role>` is the login role the app connects as (`oddlink_app_login` in [The app's role](#database-connection) below, where it is set when the role is created), not `oddlink_app`: Postgres applies the settings of the role that logs in, not those of the roles it is a member of. With the shared pooler, the user `oddlink_app_login.<project-ref>` is the role `oddlink_app_login`. Postgres applies a role setting when a server session starts, so it does not depend on the pooler; server connections the pooler already holds keep the old value until they are replaced. The setting affects every session of that role, which is why the app has its own login role instead of changing `postgres`, the role that owns the tables, which migrations and the dashboard's SQL editor use (`db:migrate:deploy`, and so the deploy job, sets its own `statement_timeout` for its session anyway; see [Migrations on deploy](#migrations-on-deploy)). Check it with `SELECT rolname, rolconfig FROM pg_roles WHERE rolname = '<app_role>';` (`SHOW statement_timeout` in an existing session does not reflect it). The timeout bounds runaway queries from the app's own mistakes; it is not a security control: any session can `SET statement_timeout` for itself, and a role can change its own settings (`ALTER ROLE … SET`) and its own password.

**The app's role.** Migration `0008_app_role` creates `oddlink_app`, a role that cannot log in, is not a superuser and does not bypass Row Level Security, and grants it only what the app's statements need: read, insert and update on `url_mappings` (link rows are never deleted, [ADR 0002](docs/adr/0002-link-lifecycle-and-control.md)), read, insert and delete on `access_log` (log rows are never changed), read and write on `daily_access_counts` and `rate_limits` (without delete on `rate_limits`, which nothing purges yet), read on the word tables, and the two id sequences. No `TRUNCATE`, no `CREATE` on the schema, no `ALTER`. It holds no password: the app logs in as a separate role that is a member of it, which you create once per database cluster, so no credential is in the repository and the login can be replaced without touching the policies. For a new password, create a second login the same way, switch `DATABASE_URL` and redeploy, and drop the first only once no deployment uses it: a Vercel deployment keeps the variables it was created with, so older production deployments that could still be rolled back to (and, for a Preview database's login, Preview deployments still serving) keep logging in as the first. Migrations and the operator commands keep using the role that owns the tables (`postgres` locally and on Supabase), and so does the deploy job's `DATABASE_URL` secret. Locally and in the tests the app still connects as the superuser `postgres`; `apps/web/tests/db/app-role.test.ts` runs its database code as a member of `oddlink_app`.

After migrating (`pnpm --filter web db:migrate:deploy` or the `deploy` job in production, `pnpm db:migrate` locally), as the owner, from `psql` (pick the name; `oddlink_app_login` here):

```sql
CREATE ROLE oddlink_app_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT IN ROLE oddlink_app;
ALTER ROLE oddlink_app_login SET statement_timeout = '5s';
\password oddlink_app_login
```

`\password` prompts for the password (for example the output of `openssl rand -hex 32`) and sends only its hash, so the password never reaches the server log or a saved query; avoid `PASSWORD '…'` in the dashboard's SQL editor, which keeps a history. `INHERIT` matters: a policy `TO oddlink_app` applies to members that inherit its privileges.

Then check, once, still as the owner, that the login can do no more than `oddlink_app` allows. Each query should return what its comment says:

```sql
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
  FROM pg_roles WHERE rolname IN ('oddlink_app', 'oddlink_app_login') ORDER BY rolname;
  -- two rows; every column false, except rolcanlogin for oddlink_app_login
SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
  WHERE m.member = 'oddlink_app_login'::regrole;
  -- one row: oddlink_app
SELECT count(*) FROM pg_auth_members WHERE member = 'oddlink_app'::regrole;
  -- 0
SELECT has_schema_privilege('oddlink_app_login', 'public', 'CREATE'),
       has_database_privilege('oddlink_app_login', current_database(), 'CREATE'),
       has_table_privilege('oddlink_app_login', 'url_mappings', 'DELETE'),
       has_table_privilege('oddlink_app_login', 'adjectives', 'INSERT'),
       has_table_privilege('oddlink_app_login', 'rate_limits', 'TRUNCATE');
  -- false in every column
```

These count every source of a privilege, grants to `PUBLIC` included, which the migration does not control. If one is true, find where it comes from (`\dp`, `\dn+`, `\l`) before going on. Then put that login in `DATABASE_URL` (see [Deploying to Vercel](#deploying-to-vercel)). Through Supabase's shared pooler (Supavisor), the user name is `oddlink_app_login.<project-ref>`, the same pattern as `postgres.<project-ref>`; that Supavisor accepts a role created this way is Unverified until tried on the project.

On Supabase, `postgres` is not a superuser but has `CREATEROLE`, which is all the migration needs to create `oddlink_app`, and on Postgres 16 and later the role that creates another gets `ADMIN OPTION` on it, which `IN ROLE oddlink_app` needs (before 16, `CREATEROLE` alone was enough). Both were checked on a local Postgres 16 with a non-superuser `CREATEROLE` owner, not on Supabase itself (Unverified there). Where `oddlink_app` already existed (it is shared by every database in a cluster), the migration leaves it as it is, but refuses one that differs from the role it would create: one with `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, `REPLICATION` or `LOGIN`, or one that is a member of any role (a member of the tables' owner could alter them and turn their RLS off). The error names what to remove (`ALTER ROLE oddlink_app NO…`, `REVOKE … FROM oddlink_app`); members of `oddlink_app`, such as the login, are fine. Adding a member then needs a role with `ADMIN OPTION` on it, or a superuser.

**Row Level Security.** Every table has Row Level Security enabled, not forced, and policies only for `oddlink_app`: `FOR ALL … USING (true) WITH CHECK (true)` on `url_mappings`, `access_log`, `daily_access_counts` and `rate_limits`, and `FOR SELECT … USING (true)` on the word tables. The policies let the app's role see every row; its privileges decide what it may do. Any other role that does not bypass RLS, such as Supabase's `anon` and `authenticated` roles behind the Data API (PostgREST), sees no rows in `SELECT`, `UPDATE` and `DELETE` and has every `INSERT` refused, whatever table privileges it has. RLS does not cover `TRUNCATE`, `REFERENCES`, `TRIGGER` or DDL, which only privileges and ownership decide. Supabase grants `anon` and `authenticated` broad privileges on tables in `public` by default (which ones, `TRUNCATE` included or not, is Unverified); PostgREST only issues `SELECT`, `INSERT`, `UPDATE` and `DELETE` and calls functions (`public` has none), so through the Data API RLS is what stops them; it would not stop a `TRUNCATE` issued some other way by a role that holds the privilege. The owner bypasses RLS because it is never `FORCE`d, so migrations and the operator commands are unaffected. On Supabase, `service_role` bypasses RLS (Unverified), which is one more reason to turn the Data API off.

A new table needs, in the same change: `.enableRLS()` and its policy (`appReadWrite()` or `appReadOnly()`) in `apps/web/lib/db/schema.ts`, which `pnpm db:generate` turns into SQL; the `GRANT`s the app needs on it (and `USAGE` on its sequence if the app inserts ids from one), added by hand to the generated migration, since drizzle-kit does not model privileges; and its entry in `APP_ROLE_TABLES` in `apps/web/tests/db/row-level-security.test.ts`. That test fails for a table in `public` that is not listed, has RLS off or forced, or whose privileges or policies differ from its entry, for a table the app inserts into whose column default draws from a sequence not listed in `APP_ROLE_SEQUENCES`, and for any other privilege `oddlink_app` has, whether granted to it or to `PUBLIC` (`CONNECT` and `TEMPORARY` on the database, and `EXECUTE` on functions, which Postgres gives `PUBLIC` by default, aside). There are deliberately no default privileges (`ALTER DEFAULT PRIVILEGES`): a table gets privileges only from its reviewed migration. A table created by hand-written SQL needs its own `ALTER TABLE … ENABLE ROW LEVEL SECURITY`, policy and grants.

Supabase's security advisor has an INFO lint, `rls_enabled_no_policy`, for tables with RLS on and no policies. Now that every table has a policy it is no longer expected; if it shows up, a table lacks its policy (Unverified until the advisor is checked on the project). RLS and the test cover tables only: a view in `public` would be exposed through the Data API, because a view runs with its owner's rights by default; create any future view `WITH (security_invoker = true)` so it applies the caller's RLS, or keep it out of `public`.

RLS is the second layer, not a substitute: the app never uses the Data API, so turn it off as well in the Supabase dashboard's Data API settings (a project setting, not something a migration can do).
