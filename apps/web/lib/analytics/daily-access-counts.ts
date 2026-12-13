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
  /**
   * Tries per step of one link when that step fails on a lock (timeout or deadlock) or collides
   * with another rebuild (unique violation).
   */
  attempts?: number;
  /** The wait before retry n is n times this. */
  retryDelayMs?: number;
  /** Called after every `progressEvery` links visited, with how many so far and the totals so far. */
  onProgress?: (visited: number, sofar: RebuildResult) => void;
  /** Links visited between two `onProgress` calls. */
  progressEvery?: number;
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

// 55P03 lock_not_available (lock_timeout), 40P01 deadlock_detected, 23505 unique_violation (another
// rebuild inserted the same day of the same link first; see below): worth another try.
const RETRIED = new Set(["55P03", "40P01", "23505"]);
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
 *    `FOR NO KEY UPDATE` and keep running. (While this lock is held, each redirect to the link
 *    creates a MultiXact for the row's two lockers; harmless at this scale.) Deletes the link's
 *    rows before C and inserts its access_log grouped by day before C (through the
 *    (url_mapping_id, accessed_at) index).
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
 * reads that one link's log from a few hours before day C began (see RECENT_MARGIN) to now: at most
 * about two days and a quarter. Redirects to other links never wait. Between the two commits the
 * analytics page may show the link's older days rebuilt and its recent days not yet.
 *
 * A tombstone (deleted link) found by either step gets all its daily rows deleted and is not
 * rebuilt, even if some of its logs are still there; deleteLink removes them itself too, after the
 * tombstone has committed (and again when it is rerun on the tombstone), so tombstones keep none.
 *
 * No deadlock with the other writers of daily rows (redirects, deleteLink): each of them, and each
 * step here, locks the link's url_mappings row before it touches that link's daily rows, and the
 * only of these row locks that do not conflict (step 1 alongside a redirect or a step 2) write
 * disjoint days. Two rebuilds running at once can collide on a link at any time, not only across
 * midnight: both may be in step 1 of the same link (two KEY SHARE locks do not conflict), and the
 * second to insert a day then waits for the first and fails with a unique violation (23505), or on
 * its lock timeout. Across midnight their cutoffs differ, so a step 1 can also meet the other's
 * step 2. Such a step is retried like a lock timeout, and a rerun fixes a link that stays skipped.
 * No session advisory lock keeps two runs apart: it is not reliable behind a pooler in transaction
 * mode.
 *
 * A step that cannot get its lock within LOCK_TIMEOUT, hits a deadlock or collides with another
 * rebuild is retried up to `attempts` times. After that, or when a step exceeds its statement
 * timeout, the link is listed in `skipped` (keeping its old counts, or with only its older days
 * rebuilt if step 1 committed) and the others go on; a rerun fixes it. Any other failure stops the run with RebuildAbortedError, and
 * links already rebuilt keep their new counts. A link whose row is gone by the time a step reads it
 * (link rows are never deleted, so only by hand) is left alone and not counted.
 */
export async function rebuildDailyAccessCounts(options: RebuildOptions = {}): Promise<RebuildResult> {
  const { batchSize = 1000, attempts = 3, retryDelayMs = 100, onProgress, progressEvery = 500 } = options;
  const result: RebuildResult = { links: 0, days: 0, clicks: 0, skipped: [] };
  let after = 0;
  let visited = 0;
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
        if (++visited % progressEvery === 0) onProgress?.(visited, { ...result, skipped: [...result.skipped] });
      }
      if (rows.length < batchSize) return result;
      after = Number(rows[rows.length - 1].id);
    }
  } catch (err) {
    throw new RebuildAbortedError(result, err);
  }
}

type Totals = { days: number; clicks: number };
// "missing": the link's url_mappings row is gone (only possible by hand); nothing to do.
type LinkOutcome = ({ kind: "rebuilt" } & Totals) | { kind: "tombstone" } | { kind: "missing" } | { kind: "skipped"; code: string };
type StepResult = { kind: "tombstone" } | { kind: "missing" } | ({ kind: "rebuilt" } & Totals);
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
        const link = rows[0];
        if (!link) return { kind: "missing" };
        if (link.deleted) return removeAll(tx, id);
        cutoff = link.cutoff;
        await tx.execute(sql`DELETE FROM daily_access_counts WHERE url_mapping_id = ${id} AND day < ${cutoff}::date`);
        return insertCounts(tx, id, sql`${accessDay(sql`accessed_at`)} < ${cutoff}::date`);
      }),
    );
    if (history.kind !== "rebuilt") return history;

    const recent = await withRetries(attempts, retryDelayMs, () =>
      db.transaction(async (tx): Promise<StepResult> => {
        await tx.execute(RECENT_TIMEOUTS);
        const { rows } = await tx.execute<{ deleted: boolean }>(sql`
          SELECT ${linkState} = 'deleted' AS deleted FROM url_mappings WHERE id = ${id} FOR NO KEY UPDATE
        `);
        const link = rows[0];
        if (!link) return { kind: "missing" };
        if (link.deleted) return removeAll(tx, id);
        await tx.execute(sql`DELETE FROM daily_access_counts WHERE url_mapping_id = ${id} AND day >= ${cutoff}::date`);
        return insertCounts(tx, id, sql`${recentAccesses(cutoff)} AND ${accessDay(sql`accessed_at`)} >= ${cutoff}::date`);
      }),
    );
    if (recent.kind !== "rebuilt") return recent;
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
  // An aggregate always returns one row; the guard only keeps a surprise from becoming a TypeError.
  const totals = rows[0];
  return { kind: "rebuilt", days: totals?.days ?? 0, clicks: Number(totals?.clicks ?? 0) };
}

/**
 * How much earlier than local midnight, as Postgres converts it, step 2 starts reading. Postgres
 * turns a local time into an instant with one of the two UTC offsets in force on either side of a
 * transition near it, so when a transition falls at local midnight it can land up to that
 * transition's shift after the day's real first instant (when the day began under the other one).
 * Since 1970 no transition at a local midnight has shifted any zone by more than 3 hours
 * (Antarctica/Casey, 2010 to 2023; checked for every zone in pg_timezone_names and every day
 * 1970-2037, where most such cases are a 1-hour DST change, as in America/Havana and
 * Atlantic/Azores). Six hours leaves room for a larger change and only adds a quarter of a day to
 * what step 2 reads.
 */
const RECENT_MARGIN = "6 hours";

/**
 * A lower bound on accessed_at for the accesses on local day `cutoff` or later, so the index skips
 * the link's older rows. Only a bound: the day itself is still filtered with accessDay. Were the
 * offset at the start of day C ever to change by more than RECENT_MARGIN, step 2 would miss that
 * day's first accesses; the rebuild a day later counts them in step 1, which has no time bound.
 */
function recentAccesses(cutoff: string): SQL {
  return sql`accessed_at >= ((${cutoff}::date::timestamp AT TIME ZONE ${APP_TIME_ZONE}) - ${RECENT_MARGIN}::interval)`;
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
 * Each step holds the link's row lock across several round trips to the client (the locking
 * SELECT, the DELETE, the INSERT, then COMMIT), and statement_timeout does not count the time
 * between them. idle_in_transaction_session_timeout does: if the client stalls between two
 * statements for longer, Postgres ends the session, which rolls the step back and frees the row.
 * The step's next query then fails and the run stops with RebuildAbortedError; links already
 * rebuilt keep their new counts.
 *
 * Step 1 holds up no redirects, so it may run long on a link with a big history; five minutes still
 * ends a runaway statement, and 30 seconds of client silence ends a stalled one. `set_config(...,
 * true)` is `SET LOCAL`, as in link-control: all three revert when the transaction ends, so the
 * connection returns to the pool with its usual timeouts.
 */
const HISTORY_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '5min', true), set_config('lock_timeout', ${LOCK_TIMEOUT}, true),
    set_config('idle_in_transaction_session_timeout', '30s', true)
`;

/**
 * Step 2 holds the link's redirects back, and each of them fails at its own 5-second statement
 * timeout. While it holds the row it makes two statements (its DELETE touches a few rows and its
 * INSERT reads at most about two days and a quarter of the link's log) and three round trips
 * (after the lock, after the DELETE, after the INSERT before COMMIT). A redirect that queued behind
 * the step's own lock wait therefore waits at most LOCK_TIMEOUT, plus two of these statement
 * timeouts, plus three of these idle timeouts: about 7 seconds in the worst case, past which such
 * redirects fail on their own timeout (503) rather than wait longer. In practice each round trip
 * takes milliseconds and the statements far less than their limit.
 */
const RECENT_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '1500ms', true), set_config('lock_timeout', ${LOCK_TIMEOUT}, true),
    set_config('idle_in_transaction_session_timeout', '1s', true)
`;
