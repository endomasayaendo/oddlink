import { type SQL, sql } from "drizzle-orm";
import { APP_TIME_ZONE } from "@/lib/constants";
import { db } from "@/lib/db";
import { errorCode } from "@/lib/db/error-code";
import { linkState } from "@/lib/links/link-state";

/**
 * The calendar day in APP_TIME_ZONE of an access_log.accessed_at value, as a `date`. The redirect
 * (adding 1) and the rebuild (counting access_log) both use it, so they always put an access on the
 * same day. The zone is bound as a parameter.
 */
export function accessDay(accessedAt: SQL): SQL {
  return sql`(${accessedAt} AT TIME ZONE ${APP_TIME_ZONE})::date`;
}

/** A link the rebuild gave up on, by short code, with the SQLSTATE of its last failure. */
export type SkippedLink = { shortCode: string; code: string };

/**
 * `links`: links whose counts were rebuilt. `days` / `clicks`: the rows written for them and the
 * clicks those rows hold. `skipped`: links left as they were (see `rebuildDailyAccessCounts`).
 */
export type RebuildResult = { links: number; days: number; clicks: number; skipped: SkippedLink[] };

export type RebuildOptions = {
  /** Links read per keyset page of url_mappings. */
  batchSize?: number;
  /** Tries per step of one link when that step fails on a lock (timeout or deadlock). */
  attempts?: number;
  /** The wait before retry n is n times this. */
  retryDelayMs?: number;
};

/** Thrown when a failure that is not about one link (a lost connection, say) stops the rebuild. */
export class RebuildAbortedError extends Error {
  constructor(
    readonly partial: RebuildResult,
    cause: unknown,
  ) {
    super("rebuilding daily_access_counts stopped", { cause });
    this.name = "RebuildAbortedError";
  }
}

// 55P03 lock_not_available (lock_timeout), 40P01 deadlock_detected: worth another try.
const RETRIED = new Set(["55P03", "40P01"]);
// 57014 query_canceled (statement_timeout) is about that one link's size: skipped, not retried.
const SKIPPED = new Set([...RETRIED, "57014"]);

/**
 * Rebuilds daily_access_counts from access_log with the current APP_TIME_ZONE, one link at a time,
 * while redirects keep running, without a table lock. Idempotent. Run it after the migration that
 * adds the table (it starts empty, and a migration cannot know the deployment's zone) and after
 * APP_TIME_ZONE changes, in both cases only once no app instance with the old code or the old zone
 * serves traffic any more (see the README): the counts it writes are only right if every redirect
 * running at the same time cuts days in the same zone.
 *
 * Links are read in pages of url_mappings (keyset on id), and only links that have access_log or
 * daily rows are visited. Each link is rebuilt in two short transactions, split at a cutoff day C,
 * yesterday in APP_TIME_ZONE (read by step 1, reused by step 2):
 *
 * 1. History, days before C. `FOR KEY SHARE` on the link's url_mappings row, which conflicts only
 *    with `FOR UPDATE` (deleteLink, disableLink and enableLink of this link); redirects lock the row
 *    `FOR NO KEY UPDATE` and keep running. Deletes the link's rows before C and inserts its
 *    access_log grouped by day before C (through the (url_mapping_id, accessed_at) index).
 *    Meanwhile redirects write only days >= C: a redirect's day is that of its own `now()`, each
 *    redirect is one statement under the pool's 5-second statement timeout, and the app cuts days in
 *    the same zone, so none still in flight began before yesterday. Every log row before C is
 *    therefore committed and in this step's snapshot, and nothing else writes those daily rows.
 * 2. Recent days, C and later. `FOR NO KEY UPDATE` on the same row, which conflicts with a
 *    redirect's UPDATE of it and with deleteLink, so it waits for the redirects to this link in
 *    progress and holds back new ones until it commits. The DELETE and INSERT that follow start with
 *    fresh READ COMMITTED snapshots that see every redirect committed before the lock was ours, and
 *    redirects after it add their own +1 to the rebuilt rows: nothing is counted twice or lost.
 *
 * So the long part (a busy link's whole history) never holds up its redirects. The part that does
 * reads about two days of that one link's log; redirects to other links never wait. Between the two
 * commits the analytics page may show the link's older days rebuilt and its recent days not yet.
 *
 * A tombstone (deleted link) found by either step gets all its daily rows deleted and is not
 * rebuilt; deleteLink removes them itself too, so tombstones keep none.
 *
 * No deadlock with the other writers of daily rows (redirects, deleteLink): each of them, and each
 * step here, locks the link's url_mappings row before it touches that link's daily rows, and the
 * only of these row locks that do not conflict (step 1 alongside a redirect or a step 2) write
 * disjoint days. Two rebuilds running at once may collide on a link across midnight; that link then
 * fails or is retried, and a rerun fixes it.
 *
 * A step that cannot get its lock within LOCK_TIMEOUT, or hits a deadlock, is retried up to
 * `attempts` times. After that, or when a step exceeds its statement timeout, the link is listed in
 * `skipped` (keeping its old counts, or with only its older days rebuilt if step 1 committed) and
 * the others go on; a rerun fixes it. Any other failure stops the run with RebuildAbortedError, and
 * links already rebuilt keep their new counts.
 */
export async function rebuildDailyAccessCounts(options: RebuildOptions = {}): Promise<RebuildResult> {
  const { batchSize = 1000, attempts = 3, retryDelayMs = 100 } = options;
  const result: RebuildResult = { links: 0, days: 0, clicks: 0, skipped: [] };
  let after = 0;
  try {
    for (;;) {
      const { rows } = await db.execute<{ id: string; short_code: string; has_rows: boolean }>(sql`
        SELECT u.id::text, u.short_code,
          EXISTS (SELECT 1 FROM access_log a WHERE a.url_mapping_id = u.id)
            OR EXISTS (SELECT 1 FROM daily_access_counts d WHERE d.url_mapping_id = u.id) AS has_rows
        FROM url_mappings u WHERE u.id > ${after} ORDER BY u.id LIMIT ${batchSize}
      `);
      for (const row of rows) {
        if (!row.has_rows) continue;
        const outcome = await rebuildLink(Number(row.id), attempts, retryDelayMs);
        if (outcome.kind === "rebuilt") {
          result.links++;
          result.days += outcome.days;
          result.clicks += outcome.clicks;
        } else if (outcome.kind === "skipped") {
          result.skipped.push({ shortCode: row.short_code, code: outcome.code });
        }
      }
      if (rows.length < batchSize) return result;
      after = Number(rows[rows.length - 1].id);
    }
  } catch (err) {
    throw new RebuildAbortedError(result, err);
  }
}

type Totals = { days: number; clicks: number };
type LinkOutcome = ({ kind: "rebuilt" } & Totals) | { kind: "tombstone" } | { kind: "skipped"; code: string };
type StepResult = { kind: "tombstone" } | ({ kind: "rebuilt" } & Totals);
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function rebuildLink(id: number, attempts: number, retryDelayMs: number): Promise<LinkOutcome> {
  try {
    let cutoff = "";
    const history = await withRetries(attempts, retryDelayMs, () =>
      db.transaction(async (tx): Promise<StepResult> => {
        await tx.execute(HISTORY_TIMEOUTS);
        const { rows } = await tx.execute<{ deleted: boolean; cutoff: string }>(sql`
          SELECT ${linkState} = 'deleted' AS deleted, to_char(${accessDay(sql`now()`)} - 1, 'YYYY-MM-DD') AS cutoff
          FROM url_mappings WHERE id = ${id} FOR KEY SHARE
        `);
        if (rows[0].deleted) return removeAll(tx, id);
        cutoff = rows[0].cutoff;
        await tx.execute(sql`DELETE FROM daily_access_counts WHERE url_mapping_id = ${id} AND day < ${cutoff}::date`);
        return insertCounts(tx, id, sql`${accessDay(sql`accessed_at`)} < ${cutoff}::date`);
      }),
    );
    if (history.kind === "tombstone") return history;

    const recent = await withRetries(attempts, retryDelayMs, () =>
      db.transaction(async (tx): Promise<StepResult> => {
        await tx.execute(RECENT_TIMEOUTS);
        const { rows } = await tx.execute<{ deleted: boolean }>(sql`
          SELECT ${linkState} = 'deleted' AS deleted FROM url_mappings WHERE id = ${id} FOR NO KEY UPDATE
        `);
        if (rows[0].deleted) return removeAll(tx, id);
        await tx.execute(sql`DELETE FROM daily_access_counts WHERE url_mapping_id = ${id} AND day >= ${cutoff}::date`);
        // The accessed_at bound only lets the index skip the link's older rows. No zone is a day or
        // more off UTC, so an access on local day C or later is after (C - 1) 00:00 UTC.
        const recentDays = sql`accessed_at > ((${cutoff}::date - 1)::timestamp AT TIME ZONE 'UTC')`;
        return insertCounts(tx, id, sql`${recentDays} AND ${accessDay(sql`accessed_at`)} >= ${cutoff}::date`);
      }),
    );
    if (recent.kind === "tombstone") return recent;
    return { kind: "rebuilt", days: history.days + recent.days, clicks: history.clicks + recent.clicks };
  } catch (err) {
    const code = errorCode(err);
    if (code && SKIPPED.has(code)) return { kind: "skipped", code };
    throw err;
  }
}

async function removeAll(tx: Tx, id: number): Promise<StepResult> {
  await tx.execute(sql`DELETE FROM daily_access_counts WHERE url_mapping_id = ${id}`);
  return { kind: "tombstone" };
}

/** Inserts the link's access_log rows matching `filter`, grouped by day, and returns what it wrote. */
async function insertCounts(tx: Tx, id: number, filter: SQL): Promise<StepResult> {
  // GROUP BY position: the zone is a bound parameter, so a repeated expression would not match.
  const { rows } = await tx.execute<{ days: number; clicks: string }>(sql`
    WITH rebuilt AS (
      INSERT INTO daily_access_counts (url_mapping_id, day, count)
      SELECT url_mapping_id, ${accessDay(sql`accessed_at`)}, count(*) FROM access_log
      WHERE url_mapping_id = ${id} AND ${filter}
      GROUP BY 1, 2
      RETURNING count
    )
    SELECT count(*)::int AS days, coalesce(sum(count), 0)::text AS clicks FROM rebuilt
  `);
  return { kind: "rebuilt", days: rows[0].days, clicks: Number(rows[0].clicks) };
}

async function withRetries<T>(attempts: number, retryDelayMs: number, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const code = errorCode(err);
      if (attempt >= attempts || !code || !RETRIED.has(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}

/**
 * How long a step waits for the link's row lock. While step 2 waits, new redirects to that link
 * queue behind it, so this is short; a busy row is retried rather than waited for.
 */
const LOCK_TIMEOUT = "1s";

/**
 * Step 1 holds up no redirects, so it may run long on a link with a big history; five minutes still
 * ends a runaway statement. `set_config(..., true)` is `SET LOCAL`, as in link-control: both revert
 * when the transaction ends, so the connection returns to the pool with its usual timeouts.
 */
const HISTORY_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '5min', true), set_config('lock_timeout', ${LOCK_TIMEOUT}, true)
`;

/**
 * Step 2 holds the link's redirects back, and each of them fails at its own 5-second statement
 * timeout. Its DELETE touches a few rows and its INSERT reads about two days of the link's log, so
 * a redirect waits at most about LOCK_TIMEOUT plus two of these statement timeouts.
 */
const RECENT_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '1500ms', true), set_config('lock_timeout', ${LOCK_TIMEOUT}, true)
`;
