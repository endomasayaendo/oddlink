import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rebuildDailyAccessCounts, type RebuildResult } from "@/lib/analytics/daily-access-counts";
import { getAnalytics } from "@/lib/analytics/get-analytics";
import { db } from "@/lib/db";
import { errorCode } from "@/lib/db/error-code";
import { accessLog, dailyAccessCounts, urlMappings } from "@/lib/db/schema";
import { deleteLink } from "@/lib/links/link-control";
import { redirectStatement, resolveShortCode } from "@/lib/links/resolve-link";
import { dailyRows, expectDailyCountsMatchLogs, insertAccessLogs, logsByDay } from "../utils/access-log";
import { freezeDbClock } from "../utils/db-clock";
import { resetUrlTables } from "../utils/reset-db";

resetUrlTables();

// Never expiring, so a redirect counts whatever instant the database clock is frozen at.
const insertLink = (shortCode: string) =>
  db
    .insert(urlMappings)
    .values({ shortCode, originalUrl: "https://example.com/", expiresAt: null })
    .returning()
    .then((rows) => rows[0]);

const dailyOf = async (shortCode: string) => {
  const analytics = await getAnalytics(shortCode);
  if (analytics?.state !== "active") throw new Error(`unexpected ${analytics?.state}`);
  return analytics.dailyAccess;
};

const rebuilt = (links: number, days: number, clicks: number): RebuildResult => ({ links, days, clicks, skipped: [] });

const totalClicks = async () => {
  const [{ count }] = await db.select({ count: sql<number>`coalesce(sum(${dailyAccessCounts.count}), 0)::int` }).from(dailyAccessCounts);
  return count;
};

// Long before any clock a test may start at (TEST_CLOCK_START), so always in the history step.
const OLD_ACCESS = new Date("2020-01-01T03:00:00Z");

describe("redirect daily counts", () => {
  it("adds each click to its day in APP_TIME_ZONE, splitting at midnight there", async () => {
    await insertLink("midnight-code");
    // 15:00 UTC is midnight in Tokyo.
    for (const at of ["2026-01-01T14:59:59.999Z", "2026-01-01T15:00:00Z", "2026-01-01T15:00:01Z"]) {
      await freezeDbClock(at);
      expect(await resolveShortCode("midnight-code")).not.toBeNull();
    }

    expect(await dailyOf("midnight-code")).toEqual([
      { date: "2026-01-01", count: 1 },
      { date: "2026-01-02", count: 2 },
    ]);
    // The day comes from the logged accessed_at, so the counts are exactly the grouped log.
    await expectDailyCountsMatchLogs();
    const logged = await db.select({ at: accessLog.accessedAt }).from(accessLog).orderBy(accessLog.id);
    expect(logged.map((r) => r.at.toISOString())).toEqual([
      "2026-01-01T14:59:59.999Z",
      "2026-01-01T15:00:00.000Z",
      "2026-01-01T15:00:01.000Z",
    ]);
  });

  it("keeps each link's counts apart", async () => {
    await insertLink("first-code");
    await insertLink("second-code");
    await freezeDbClock("2026-03-01T03:00:00Z");
    await resolveShortCode("first-code");
    await resolveShortCode("first-code");
    await resolveShortCode("second-code");

    expect(await dailyOf("first-code")).toEqual([{ date: "2026-03-01", count: 2 }]);
    expect(await dailyOf("second-code")).toEqual([{ date: "2026-03-01", count: 1 }]);
  });

  it("loses no click when many redirects to one link run at once", async () => {
    const link = await insertLink("hot-code");
    // Own connections, more than the pool has, so many statements really contend for the same rows.
    const clients = await Promise.all(Array.from({ length: 8 }, () => connect()));
    await Promise.all(
      clients.map(async (client) => {
        const own = drizzle(client);
        for (let i = 0; i < 10; i++) await own.execute(redirectStatement("hot-code"));
      }),
    );

    await expectDailyCountsMatchLogs();
    // One day, or two if the run crossed midnight in Tokyo.
    const rows = await dailyRows();
    expect(rows.every((row) => row.url_mapping_id === String(link.id))).toBe(true);
    expect(await totalClicks()).toBe(80);
    const [{ accessCount }] = await db.select({ accessCount: urlMappings.accessCount }).from(urlMappings);
    expect(accessCount).toBe(80);
  });
});

describe("getAnalytics reads only the daily counts", () => {
  it("is unchanged when access_log rows disappear and shows the table's rows as they are", async () => {
    const link = await insertLink("table-code");
    await insertAccessLogs([
      { urlMappingId: link.id, accessedAt: new Date("2026-01-01T01:00:00Z") },
      { urlMappingId: link.id, accessedAt: new Date("2026-01-02T01:00:00Z") },
    ]);
    const before = await dailyOf("table-code");
    expect(before).toEqual([
      { date: "2026-01-01", count: 1 },
      { date: "2026-01-02", count: 1 },
    ]);

    await db.delete(accessLog);
    expect(await dailyOf("table-code")).toEqual(before);

    await db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2025-12-31", count: 7 });
    expect(await dailyOf("table-code")).toEqual([{ date: "2025-12-31", count: 7 }, ...before]);
  });
});

describe("rebuildDailyAccessCounts", () => {
  it("rebuilds the counts from access_log, replacing whatever the table held, and is idempotent", async () => {
    const a = await insertLink("rebuild-a");
    const b = await insertLink("rebuild-b");
    await db.insert(accessLog).values([
      // Either side of midnight in Tokyo (15:00 UTC).
      { urlMappingId: a.id, accessedAt: new Date("2026-01-01T14:59:59.999Z") },
      { urlMappingId: a.id, accessedAt: new Date("2026-01-01T15:00:00Z") },
      { urlMappingId: a.id, accessedAt: new Date("2026-01-02T03:00:00Z") },
      { urlMappingId: b.id, accessedAt: new Date("2026-01-01T03:00:00Z") },
    ]);
    // Stale rows: a wrong count, a day with no logs, and a link with no logs.
    const c = await insertLink("rebuild-c");
    await db.insert(dailyAccessCounts).values([
      { urlMappingId: a.id, day: "2026-01-01", count: 99 },
      { urlMappingId: a.id, day: "2025-06-01", count: 3 },
      { urlMappingId: c.id, day: "2026-01-01", count: 5 },
    ]);
    // A link with no rows at all is not visited.
    await insertLink("rebuild-d");

    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(3, 3, 4));
    const expected = [
      { url_mapping_id: String(a.id), day: "2026-01-01", count: "1" },
      { url_mapping_id: String(a.id), day: "2026-01-02", count: "2" },
      { url_mapping_id: String(b.id), day: "2026-01-01", count: "1" },
    ];
    expect(await dailyRows()).toEqual(expected);
    expect(await logsByDay()).toEqual(expected);

    // rebuild-c has no rows left, so it is no longer visited.
    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(2, 3, 4));
    expect(await dailyRows()).toEqual(expected);
  });

  it("empties a link's counts when it has no logs", async () => {
    const link = await insertLink("empty-code");
    await db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2026-01-01", count: 1 });
    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(1, 0, 0));
    expect(await dailyRows()).toEqual([]);
  });

  it("removes every daily row of a tombstone and rebuilds none", async () => {
    const link = await insertLink("tombstone-code");
    await insertLink("live-code");
    await resolveShortCode("live-code");
    // As a deleteLink interrupted after its tombstone leaves them, until it is run again.
    await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: OLD_ACCESS });
    await db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2026-01-01", count: 2 });
    await db.execute(sql`
      UPDATE url_mappings SET original_url = NULL, access_count = 0, deleted_at = now(), deleted_by = 'operator'
      WHERE id = ${link.id}
    `);

    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(1, 1, 1));
    expect((await dailyRows()).map((row) => row.url_mapping_id)).not.toContain(String(link.id));
    // The tombstone's leftover log is not counted; deleteLink run again removes it.
    expect(await db.$count(accessLog)).toBe(2);
    expect(await deleteLink("tombstone-code", { actor: "operator" })).toEqual({ ok: true, changed: true });
    await expectDailyCountsMatchLogs();
  });

  it("pages through every link, skipping the ones without rows", async () => {
    const links = [];
    for (let i = 0; i < 7; i++) links.push(await insertLink(`paged-code-${i}`));
    await insertAccessLogs(
      links
        .filter((_, i) => i % 3 !== 1)
        .map((link, i) => ({ urlMappingId: link.id, accessedAt: new Date(Date.UTC(2026, 0, 1 + i, 3)) })),
    );
    await db.delete(dailyAccessCounts);

    // Pages of 2 and 3 end inside and exactly at the last link.
    for (const batchSize of [2, 3, 7, 100]) {
      expect(await rebuildDailyAccessCounts({ batchSize })).toEqual(rebuilt(5, 5, 5));
      await expectDailyCountsMatchLogs();
    }
  });

  it("splits a link at yesterday in APP_TIME_ZONE without losing or doubling a day", async () => {
    const link = await insertLink("split-code");
    // Today is Feb 10 in Tokyo, so the history step takes the days up to Feb 8 and the recent step
    // Feb 9 on.
    await freezeDbClock("2026-02-10T03:00:00Z");
    await db.insert(accessLog).values(
      [
        "2026-01-01T03:00:00Z",
        "2026-02-08T14:59:59.999Z", // Feb 8, 23:59:59.999 in Tokyo: the last instant of the history step
        "2026-02-08T15:00:00Z", // Feb 9, 00:00 in Tokyo: the first of the recent step
        "2026-02-09T10:00:00Z",
        "2026-02-10T01:00:00Z",
        "2026-02-12T01:00:00Z", // ahead of the clock, still counted
      ].map((at) => ({ urlMappingId: link.id, accessedAt: new Date(at) })),
    );
    // Stale rows on both sides of the cutoff, including days with no logs.
    await db.insert(dailyAccessCounts).values([
      { urlMappingId: link.id, day: "2026-01-01", count: 9 },
      { urlMappingId: link.id, day: "2026-02-07", count: 9 },
      { urlMappingId: link.id, day: "2026-02-09", count: 9 },
      { urlMappingId: link.id, day: "2026-02-11", count: 9 },
    ]);

    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(1, 5, 6));
    await expectDailyCountsMatchLogs();
    expect((await dailyRows()).map((row) => `${row.day}:${row.count}`)).toEqual([
      "2026-01-01:1",
      "2026-02-08:1",
      "2026-02-09:2",
      "2026-02-10:1",
      "2026-02-12:1",
    ]);
  });

  it("skips a link whose row stays locked, rebuilds the others, and a rerun fixes it", async () => {
    const held = await insertLink("held-code");
    const free = await insertLink("free-code");
    await db.insert(accessLog).values([
      { urlMappingId: held.id, accessedAt: new Date("2026-01-01T03:00:00Z") },
      { urlMappingId: free.id, accessedAt: new Date("2026-01-01T03:00:00Z") },
    ]);
    // A transaction holding the row FOR UPDATE for long, as a deleteLink with many logs does.
    const holder = await connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM url_mappings WHERE id = $1 FOR UPDATE", [held.id]);

    const started = Date.now();
    expect(await rebuildDailyAccessCounts({ attempts: 2, retryDelayMs: 10 })).toEqual({
      links: 1,
      days: 1,
      clicks: 1,
      // 55P03: lock_not_available (the 1-second lock timeout, on both attempts).
      skipped: [{ shortCode: "held-code", code: "55P03" }],
    });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await dailyRows()).toEqual([{ url_mapping_id: String(free.id), day: "2026-01-01", count: "1" }]);

    await holder.query("ROLLBACK");
    expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(2, 2, 2));
    await expectDailyCountsMatchLogs();
  });

  it("skips a link that collides with another rebuild on every try", async () => {
    await insertLink("collide-code");
    await resolveShortCode("collide-code");
    // 23505: unique_violation, as when another rebuild inserted the same day first.
    const collision = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(new Error("Failed query: INSERT ...", { cause: collision }));
    try {
      expect(await rebuildDailyAccessCounts({ retryDelayMs: 1 })).toEqual({
        links: 0,
        days: 0,
        clicks: 0,
        skipped: [{ shortCode: "collide-code", code: "23505" }],
      });
      // Retried like a lock timeout: three tries of the history step.
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves alone a link whose row is gone by the time it is visited", async () => {
    const live = await insertLink("live-code");
    await resolveShortCode("live-code");
    const page = db.execute.bind(db);
    // The first page lists a link that no longer exists (link rows are only ever removed by hand)
    // before the real one.
    const spy = vi.spyOn(db, "execute").mockImplementationOnce((async (query: Parameters<typeof db.execute>[0]) => {
      const { rows } = await page<{ id: string; short_code: string; has_rows: boolean }>(query);
      return { rows: [{ id: "999999999", short_code: "ghost-code", has_rows: true }, ...rows] };
    }) as typeof db.execute);
    try {
      expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(1, 1, 1));
    } finally {
      spy.mockRestore();
    }
    expect((await dailyRows()).map((row) => row.url_mapping_id)).toEqual([String(live.id)]);
  });

  it("reports progress every progressEvery links visited, with the totals so far", async () => {
    // One day for every click, whenever the test runs.
    await freezeDbClock("2026-03-01T03:00:00Z");
    for (let i = 0; i < 5; i++) {
      await insertLink(`progress-code-${i}`);
      await resolveShortCode(`progress-code-${i}`);
    }
    await insertLink("progress-code-unvisited");
    const calls: [number, RebuildResult][] = [];
    expect(await rebuildDailyAccessCounts({ batchSize: 2, progressEvery: 2, onProgress: (n, sofar) => calls.push([n, sofar]) })).toEqual(
      rebuilt(5, 5, 5),
    );
    expect(calls).toEqual([
      [2, rebuilt(2, 2, 2)],
      [4, rebuilt(4, 4, 4)],
    ]);
  });

  describe("step timeouts", () => {
    type Settings = { statement_timeout: string; lock_timeout: string; idle_in_transaction_session_timeout: string };
    const SETTINGS =
      "SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout," +
      " current_setting('idle_in_transaction_session_timeout') AS idle_in_transaction_session_timeout";

    it("sets statement, lock and idle-in-transaction timeouts in each step, and returns connections without them", async () => {
      await insertLink("timeouts-code");
      await resolveShortCode("timeouts-code");
      const seen: Settings[] = [];
      const transaction = db.transaction.bind(db);
      // Records the timeouts in effect at the end of each step, just before it commits.
      const spy = vi.spyOn(db, "transaction").mockImplementation(((fn: Parameters<typeof db.transaction>[0]) =>
        transaction(async (tx) => {
          const result = await fn(tx);
          seen.push((await tx.execute<Settings>(sql.raw(SETTINGS))).rows[0]);
          return result;
        })) as typeof db.transaction);
      try {
        expect(await rebuildDailyAccessCounts()).toEqual(rebuilt(1, 1, 1));
      } finally {
        spy.mockRestore();
      }

      expect(seen).toEqual([
        // History: may run long, holds up no redirect.
        { statement_timeout: "5min", lock_timeout: "1s", idle_in_transaction_session_timeout: "30s" },
        // Recent days: holds the link's redirects back.
        { statement_timeout: "1500ms", lock_timeout: "1s", idle_in_transaction_session_timeout: "1s" },
      ]);

      const pool = db.$client;
      // Holding as many clients as the pool has checks every connection, including the ones used above.
      const clients = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
      try {
        for (const client of clients) {
          const { rows } = await client.query<Settings>(SETTINGS);
          expect(rows[0]).toEqual({ statement_timeout: "5s", lock_timeout: "0", idle_in_transaction_session_timeout: "0" });
        }
      } finally {
        for (const client of clients) client.release();
      }
    });
  });

  /*
   * Concurrency. These tests rely on: a trigger that sleeps in one kind of DELETE making a step of
   * the rebuild (or deleteLink) slow, while its transaction holds its locks; pg_stat_activity
   * showing the backend running that statement (found by the statement's text) and who is blocked
   * by whom; and the sleeps being shorter than the lock and statement timeouts involved (1 s lock
   * timeout and 1.5 s statement timeout in the rebuild's recent step, 5 s in deleteLink). Redirects
   * run on connections of their own, and the rebuild, deleteLink and the polling helpers use at most
   * three pool connections at a time, so nothing depends on the pool's size. Every promise a test
   * starts goes through `started`, so a test that fails part way (a helper giving up, say) still
   * waits for it before the triggers are dropped, and its rejection is never unhandled.
   */
  describe("racing redirects and deleteLink", () => {
    const pending: Promise<unknown>[] = [];
    const started = <T>(promise: Promise<T>): Promise<T> => {
      pending.push(promise.catch(() => {}));
      return promise;
    };

    afterEach(async () => {
      await Promise.allSettled(pending.splice(0));
      for (const table of ["daily_access_counts", "access_log"]) {
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS slow_delete ON ${table}`));
      }
      await db.execute(sql`DROP FUNCTION IF EXISTS slow_delete()`);
    });

    // Pieces of the statements as pg_stat_activity shows them (drizzle sends $n placeholders), each
    // found in one statement only: the rebuild's two steps, and deleteLink's log batch and daily-count
    // removal.
    const HISTORY_DELETE = "DELETE FROM daily_access_counts WHERE url_mapping_id = $1 AND day < ";
    const RECENT_DELETE = "DELETE FROM daily_access_counts WHERE url_mapping_id = $1 AND day >= ";
    const LOG_DELETE = "SELECT id FROM access_log WHERE url_mapping_id = $1 LIMIT ";
    const DAILY_DELETE = "DELETE FROM daily_access_counts WHERE url_mapping_id = $1 RETURNING 1";

    /** Makes each DELETE on `table` whose statement contains `fragment` sleep for `seconds`. */
    async function slowDeletes(table: "daily_access_counts" | "access_log", fragment: string, seconds: number) {
      const literal = `'${fragment.replaceAll("'", "''")}'`;
      await db.execute(
        sql.raw(`
          CREATE OR REPLACE FUNCTION slow_delete() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF strpos(current_query(), ${literal}) > 0 THEN PERFORM pg_sleep(${Number(seconds)}); END IF;
            RETURN NULL;
          END $$
        `),
      );
      await db.execute(sql.raw(`CREATE TRIGGER slow_delete BEFORE DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION slow_delete()`));
    }

    /** One redirect on a connection of its own; 1 when it counted. */
    async function redirectOwn(shortCode: string): Promise<number> {
      const { rows } = await drizzle(await connect()).execute(redirectStatement(shortCode));
      return rows.length;
    }

    it("counts a redirect that committed while the recent step waited for the row exactly once", async () => {
      const link = await insertLink("racing-code");
      await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: new Date("2026-01-01T01:00:00Z") });
      // The redirect below lands on today, in the recent step; the older log is in the history step.
      await freezeDbClock("2026-02-01T03:00:00Z");
      const client = await connect();
      const redirect = drizzle(client);
      await redirect.execute(sql`BEGIN`);
      expect((await redirect.execute(redirectStatement("racing-code"))).rows).toHaveLength(1);

      const rebuilding = started(rebuildDailyAccessCounts());
      await waitForLockWait(await backendPid(client));
      // The redirect's log row and its +1 commit only now, after the recent step asked for the row.
      await redirect.execute(sql`COMMIT`);
      expect(await rebuilding).toEqual(rebuilt(1, 2, 2));
      await expectDailyCountsMatchLogs();
    });

    it("lets redirects to the link run while its history step runs, and counts each once", async () => {
      const link = await insertLink("history-code");
      await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: OLD_ACCESS });
      await slowDeletes("daily_access_counts", HISTORY_DELETE, 1);

      const rebuilding = started(rebuildDailyAccessCounts());
      const rebuildPid = await pidRunning(HISTORY_DELETE);
      // Not blocked by the history step's FOR KEY SHARE: both finish while it still sleeps.
      expect(await redirectOwn("history-code")).toBe(1);
      expect(await redirectOwn("history-code")).toBe(1);
      expect(await isRunning(rebuildPid, HISTORY_DELETE)).toBe(true);

      expect(await rebuilding).toEqual(rebuilt(1, 2, 3));
      await expectDailyCountsMatchLogs();
      expect(await totalClicks()).toBe(3);
    });

    it("holds back only the link in its recent step: another link's redirect runs, the link's own wait and count once", async () => {
      const busy = await insertLink("busy-code");
      await insertLink("other-code");
      await db.insert(accessLog).values({ urlMappingId: busy.id, accessedAt: OLD_ACCESS });
      await resolveShortCode("busy-code");
      // Within the recent step's 1.5-second statement timeout.
      await slowDeletes("daily_access_counts", RECENT_DELETE, 0.8);

      const rebuilding = started(rebuildDailyAccessCounts());
      const rebuildPid = await pidRunning(RECENT_DELETE);
      expect(await redirectOwn("other-code")).toBe(1);
      expect(await isRunning(rebuildPid, RECENT_DELETE)).toBe(true);
      const waiting = Array.from({ length: 3 }, () => started(redirectOwn("busy-code")));
      await waitForLockWait(rebuildPid);

      expect(await rebuilding).toEqual(rebuilt(1, 2, 2));
      expect(await Promise.all(waiting)).toEqual([1, 1, 1]);
      await expectDailyCountsMatchLogs();
      expect(await totalClicks()).toBe(6);
    });

    it("skips a link whose recent step exceeds its statement timeout, keeping its rebuilt history; its redirect still goes through", async () => {
      const link = await insertLink("slow-recent-code");
      // Today is Feb 10 in Tokyo: OLD_ACCESS is in the history step, the redirect below in the recent one.
      await freezeDbClock("2026-02-10T03:00:00Z");
      await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: OLD_ACCESS });
      // Stale rows on both sides of the cutoff.
      await db.insert(dailyAccessCounts).values([
        { urlMappingId: link.id, day: "2020-01-01", count: 9 },
        { urlMappingId: link.id, day: "2026-02-10", count: 7 },
      ]);
      // Longer than the recent step's 1.5-second statement timeout.
      await slowDeletes("daily_access_counts", RECENT_DELETE, 2);

      const rebuilding = started(rebuildDailyAccessCounts());
      const rebuildPid = await pidRunning(RECENT_DELETE);
      const redirect = started(redirectOwn("slow-recent-code"));
      await waitForLockWait(rebuildPid);

      // 57014: query_canceled (statement timeout); skipped at once, not retried.
      expect(await rebuilding).toEqual({ links: 0, days: 0, clicks: 0, skipped: [{ shortCode: "slow-recent-code", code: "57014" }] });
      // The redirect waited for the row, then counted once the step rolled back.
      expect(await redirect).toBe(1);
      expect((await dailyRows()).map((row) => `${row.day}:${row.count}`)).toEqual([
        "2020-01-01:1", // rebuilt by the history step, which committed
        "2026-02-10:8", // left as it was, plus the redirect's own click
      ]);
    });

    it("retries a link whose history step collides with another rebuild's (unique violation)", async () => {
      const link = await insertLink("collide-code");
      await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: OLD_ACCESS });
      // Another rebuild in its history step of the same link: KEY SHARE, as ours takes, and the day
      // inserted but not yet committed.
      const other = await connect();
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM url_mappings WHERE id = $1 FOR KEY SHARE", [link.id]);
      await other.query("INSERT INTO daily_access_counts (url_mapping_id, day, count) VALUES ($1, '2020-01-01', 1)", [link.id]);

      const failures: (string | undefined)[] = [];
      const transaction = db.transaction.bind(db);
      const spy = vi.spyOn(db, "transaction").mockImplementation(((fn: Parameters<typeof db.transaction>[0]) =>
        transaction(fn).catch((err: unknown) => {
          failures.push(errorCode(err));
          throw err;
        })) as typeof db.transaction);
      try {
        const rebuilding = started(rebuildDailyAccessCounts({ retryDelayMs: 10 }));
        // Our INSERT waits on the other's uncommitted row (well within its 1-second lock timeout).
        await waitForLockWait(await backendPid(other));
        await other.query("COMMIT");

        // The first try fails with 23505 once the other commits; the second deletes its row and inserts.
        expect(await rebuilding).toEqual(rebuilt(1, 1, 1));
        expect(failures).toEqual(["23505"]);
      } finally {
        spy.mockRestore();
      }
      await expectDailyCountsMatchLogs();
    });

    it("loses or doubles no click while redirects to one link race repeated rebuilds", async () => {
      const link = await insertLink("stress-code");
      await db.insert(accessLog).values({ urlMappingId: link.id, accessedAt: OLD_ACCESS });
      let done = false;
      const redirecting = started(
        Promise.all(
          Array.from({ length: 4 }, async () => {
            const own = drizzle(await connect());
            for (let i = 0; i < 25; i++) await own.execute(redirectStatement("stress-code"));
          }),
        ).finally(() => {
          done = true;
        }),
      );
      let runs = 0;
      while (!done || runs === 0) {
        expect((await rebuildDailyAccessCounts()).skipped).toEqual([]);
        runs++;
      }
      await redirecting;

      await expectDailyCountsMatchLogs();
      expect(await totalClicks()).toBe(101);
    });

    // Each case finishes (no deadlock, 40P01, and nothing skipped) and leaves the deleted link no
    // daily rows and no logs.
    it.each([
      {
        // No row lock is held while the logs are removed: the rebuild finds the tombstone at once and
        // removes its daily rows itself, while the log removal still runs.
        name: "the rebuild reaches the link while deleteLink removes its logs",
        slow: ["access_log", LOG_DELETE, 1],
        first: "delete",
        waits: "nobody",
      },
      {
        // deleteLink holds the row FOR UPDATE while it removes the daily counts; the rebuild waits
        // (within its 1-second lock timeout), then finds the tombstone.
        name: "the rebuild reaches the link while deleteLink removes its daily counts",
        slow: ["daily_access_counts", DAILY_DELETE, 0.5],
        first: "delete",
        waits: "rebuild",
      },
      {
        // The tombstone waits for the history step's FOR KEY SHARE; the rows that step commits are
        // removed by deleteLink's later daily-count removal, or by the recent step finding the
        // tombstone.
        name: "deleteLink comes during the history step",
        slow: ["daily_access_counts", HISTORY_DELETE, 0.8],
        first: "rebuild",
        waits: "delete",
      },
      {
        name: "deleteLink comes during the recent step",
        slow: ["daily_access_counts", RECENT_DELETE, 0.8],
        first: "rebuild",
        waits: "delete",
      },
    ] as const)("$name", async ({ slow, first, waits }) => {
      const gone = await insertLink("gone-code");
      const kept = await insertLink("kept-code");
      await db.insert(accessLog).values({ urlMappingId: gone.id, accessedAt: OLD_ACCESS });
      await resolveShortCode("gone-code");
      await resolveShortCode("kept-code");
      await slowDeletes(slow[0], slow[1], slow[2]);

      const deleting = () => deleteLink("gone-code", { actor: "operator" });
      let deleted: Promise<unknown>;
      let rebuild: Promise<RebuildResult>;
      if (first === "delete") {
        deleted = started(deleting());
        const deletePid = await pidRunning(slow[1]);
        rebuild = started(rebuildDailyAccessCounts());
        if (waits === "rebuild") {
          await waitForLockWait(deletePid);
        } else {
          // The rebuild is done while the delete is still in its slowed log removal.
          expect((await rebuild).skipped).toEqual([]);
          expect(await isRunning(deletePid, slow[1])).toBe(true);
        }
      } else {
        rebuild = started(rebuildDailyAccessCounts());
        const rebuildPid = await pidRunning(slow[1]);
        deleted = started(deleting());
        await waitForLockWait(rebuildPid);
      }

      expect(await deleted).toEqual({ ok: true, changed: true });
      expect((await rebuild).skipped).toEqual([]);
      await expectDailyCountsMatchLogs();
      expect((await dailyRows()).map((row) => row.url_mapping_id)).toEqual([String(kept.id)]);
      expect(await db.$count(accessLog)).toBe(1);
    });
  });
});

describe("daily_access_counts table", () => {
  it("has row level security on and only the app role's policy", async () => {
    const { rows } = await db.execute<{ rls: boolean; policies: string[] }>(sql`
      SELECT c.relrowsecurity AS rls,
        ARRAY(SELECT p.policyname || ' ' || p.cmd || ' ' || array_to_string(p.roles, ',') FROM pg_policies p
              WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
      FROM pg_class c WHERE c.oid = 'public.daily_access_counts'::regclass
    `);
    expect(rows).toEqual([{ rls: true, policies: ["oddlink_app_read_write ALL oddlink_app"] }]);
  });

  it("refuses to DELETE a link that still has daily counts", async () => {
    const link = await insertLink("restricted-code");
    await db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2026-01-01", count: 1 });
    // 23503: foreign_key_violation (ON DELETE RESTRICT).
    await expect(db.execute(sql`DELETE FROM url_mappings WHERE id = ${link.id}`)).rejects.toMatchObject({ cause: { code: "23503" } });
  });

  it.each([0, -1])("refuses a count of %i", async (count) => {
    const link = await insertLink("zero-code");
    // 23514: check_violation.
    await expect(db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2026-01-01", count })).rejects.toMatchObject({
      cause: { code: "23514", constraint: "daily_access_counts_count_positive" },
    });
  });
});

const clients: Client[] = [];
/** A connection of its own, outside the app's pool, closed after the test. */
async function connect(): Promise<Client> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  clients.push(client);
  await client.connect();
  return client;
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.end()));
});

// The polling helpers give up after about 5 seconds, far longer than any wait they look for.
const POLLS = 500;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until some backend is blocked on a lock held by `blockerPid`. */
async function waitForLockWait(blockerPid: number) {
  for (let i = 0; i < POLLS; i++) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${blockerPid}::int = ANY(pg_blocking_pids(pid))`,
    );
    if (rows[0].waiting > 0) return;
    await sleep(10);
  }
  throw new Error("no backend started waiting for the lock");
}

/** Waits until another backend is running a statement that contains `fragment`, and returns its pid. */
async function pidRunning(fragment: string): Promise<number> {
  for (let i = 0; i < POLLS; i++) {
    const { rows } = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND state = 'active' AND strpos(query, ${fragment}) > 0
    `);
    if (rows[0]) return rows[0].pid;
    await sleep(10);
  }
  throw new Error(`no backend started running ${fragment}`);
}

/** Whether backend `pid` is still running a statement that contains `fragment`. */
async function isRunning(pid: number, fragment: string): Promise<boolean> {
  const { rows } = await db.execute<{ running: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}::int AND state = 'active' AND strpos(query, ${fragment}) > 0
    ) AS running
  `);
  return rows[0].running;
}

async function backendPid(client: Client): Promise<number> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return rows[0].pid;
}
