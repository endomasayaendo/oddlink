import { type SQL, sql } from "drizzle-orm";
import { APP_TIME_ZONE } from "@/lib/constants";
import { db } from "@/lib/db";

/**
 * The calendar day in APP_TIME_ZONE of an access_log.accessed_at value, as a `date`. The redirect
 * (adding 1) and the rebuild (counting access_log) both use it, so they always put an access on the
 * same day. The zone is bound as a parameter.
 */
export function accessDay(accessedAt: SQL): SQL {
  return sql`(${accessedAt} AT TIME ZONE ${APP_TIME_ZONE})::date`;
}

export type RebuildResult = { days: number; clicks: number };

/**
 * Replaces every row of daily_access_counts with counts grouped from access_log, using the
 * current APP_TIME_ZONE. Idempotent. Run once after the migration that adds the table (it starts
 * empty, and a migration cannot know the deployment's zone), and again after APP_TIME_ZONE changes.
 *
 * Safe while redirects run. EXCLUSIVE mode conflicts with the ROW EXCLUSIVE lock every redirect
 * takes on the table when its statement is parsed, and still lets the analytics page read (it
 * shows the old counts until the commit):
 * - A redirect that took its lock first is still running; LOCK TABLE waits for it to commit, and
 *   the DELETE and INSERT below start later with fresh READ COMMITTED snapshots that see its log row.
 * - A redirect that comes after waits before it has written anything, then runs after the commit,
 *   so its log row is not in the counts and its own +1 adds it. Nothing is counted twice or lost.
 * - deleteLink takes ROW EXCLUSIVE on this table before it locks the link's row, so it either runs
 *   entirely before the rebuild or waits for it; it never holds the row lock the rebuild's foreign
 *   key checks need while waiting for this table, which would be a deadlock.
 *
 * While the lock is held, every redirect (counted GETs only) waits, and fails with a 503 once its
 * own 5-second statement timeout passes, so the lock is held for as short a time as the rebuild
 * allows; how long depends on the size of access_log. Disable and enable of a link with logs also
 * wait, for the key-share row locks the foreign key checks take. HEAD, prefetches, bots, previews
 * and the analytics page are not affected.
 */
export async function rebuildDailyAccessCounts(): Promise<RebuildResult> {
  return db.transaction(async (tx) => {
    await tx.execute(REBUILD_TIMEOUTS);
    await tx.execute(sql`LOCK TABLE daily_access_counts IN EXCLUSIVE MODE`);
    await tx.execute(sql`DELETE FROM daily_access_counts`);
    // GROUP BY position: the zone is a bound parameter, so a repeated expression would not match.
    const { rows } = await tx.execute<{ days: number; clicks: string }>(sql`
      WITH rebuilt AS (
        INSERT INTO daily_access_counts (url_mapping_id, day, count)
        SELECT url_mapping_id, ${accessDay(sql`accessed_at`)}, count(*) FROM access_log GROUP BY 1, 2
        RETURNING count
      )
      SELECT count(*)::int AS days, coalesce(sum(count), 0)::text AS clicks FROM rebuilt
    `);
    return { days: rows[0].days, clicks: Number(rows[0].clicks) };
  });
}

/**
 * Timeouts for the rebuild transaction, `SET LOCAL` like link-control's (they revert at the end of
 * the transaction). Grouping all of access_log can take far longer than the pool's statement
 * timeout, so the statement gets five minutes. The lock wait is short: while LOCK TABLE waits
 * (behind a running deleteLink, say), every new redirect queues behind it, so the rebuild gives up
 * after one second rather than stall redirects; run it again later.
 */
const REBUILD_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '5min', true), set_config('lock_timeout', '1s', true)
`;
