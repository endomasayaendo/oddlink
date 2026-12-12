import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { rebuildDailyAccessCounts } from "@/lib/analytics/daily-access-counts";
import { getAnalytics } from "@/lib/analytics/get-analytics";
import { db } from "@/lib/db";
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
    // More connections than the pool has, so many statements really contend for the same rows.
    const clients = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const client = new Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        return client;
      }),
    );
    try {
      await Promise.all(
        clients.map(async (client) => {
          const own = drizzle(client);
          for (let i = 0; i < 10; i++) await own.execute(redirectStatement("hot-code"));
        }),
      );
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }

    await expectDailyCountsMatchLogs();
    // One day, or two if the run crossed midnight in Tokyo.
    const rows = await dailyRows();
    expect(rows.every((row) => row.url_mapping_id === String(link.id))).toBe(true);
    expect(rows.reduce((sum, row) => sum + Number(row.count), 0)).toBe(80);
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

    expect(await rebuildDailyAccessCounts()).toEqual({ days: 3, clicks: 4 });
    const expected = [
      { url_mapping_id: String(a.id), day: "2026-01-01", count: "1" },
      { url_mapping_id: String(a.id), day: "2026-01-02", count: "2" },
      { url_mapping_id: String(b.id), day: "2026-01-01", count: "1" },
    ];
    expect(await dailyRows()).toEqual(expected);
    expect(await logsByDay()).toEqual(expected);

    expect(await rebuildDailyAccessCounts()).toEqual({ days: 3, clicks: 4 });
    expect(await dailyRows()).toEqual(expected);
  });

  it("empties the table when there are no logs", async () => {
    const link = await insertLink("empty-code");
    await db.insert(dailyAccessCounts).values({ urlMappingId: link.id, day: "2026-01-01", count: 1 });
    expect(await rebuildDailyAccessCounts()).toEqual({ days: 0, clicks: 0 });
    expect(await dailyRows()).toEqual([]);
  });

  it("counts a redirect that committed while the rebuild waited for its lock exactly once", async () => {
    const link = await insertLink("racing-code");
    await insertAccessLogs([{ urlMappingId: link.id, accessedAt: new Date("2026-01-01T01:00:00Z") }]);
    // The redirect below lands on another day than the existing log.
    await freezeDbClock("2026-02-01T03:00:00Z");
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const redirect = drizzle(client);
      await redirect.execute(sql`BEGIN`);
      expect((await redirect.execute(redirectStatement("racing-code"))).rows).toHaveLength(1);

      const rebuilding = rebuildDailyAccessCounts();
      await waitForLockWait(await backendPid(client));
      // The redirect's log row and its +1 commit only now, after the rebuild asked for the lock.
      await redirect.execute(sql`COMMIT`);
      expect(await rebuilding).toEqual({ days: 2, clicks: 2 });
    } finally {
      await client.end();
    }
    await expectDailyCountsMatchLogs();
  });

  describe("racing redirects and deleteLink", () => {
    afterEach(async () => {
      for (const table of ["daily_access_counts", "access_log"]) {
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS slow_delete ON ${table}`));
      }
      await db.execute(sql`DROP FUNCTION IF EXISTS slow_delete()`);
    });

    /** Makes every DELETE on `table` take half a second. */
    async function slowDeletes(table: "daily_access_counts" | "access_log") {
      await db.execute(sql`
        CREATE OR REPLACE FUNCTION slow_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.5); RETURN NULL; END $$
      `);
      await db.execute(sql.raw(`CREATE TRIGGER slow_delete BEFORE DELETE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION slow_delete()`));
    }

    it("makes redirects wait while it holds the lock, then counts each of them once", async () => {
      const link = await insertLink("waiting-code");
      await insertAccessLogs([{ urlMappingId: link.id, accessedAt: new Date("2026-01-01T01:00:00Z") }]);
      // The rebuild's DELETE runs with the table locked.
      await slowDeletes("daily_access_counts");

      const rebuilding = rebuildDailyAccessCounts();
      const rebuildPid = await pidRunning("DELETE FROM daily_access_counts");
      const redirects = Array.from({ length: 3 }, () => resolveShortCode("waiting-code"));
      await waitForLockWait(rebuildPid);

      expect(await rebuilding).toEqual({ days: 1, clicks: 1 });
      for (const result of await Promise.all(redirects)) expect(result).not.toBeNull();
      await expectDailyCountsMatchLogs();
      const [{ count }] = await db.select({ count: sql<number>`sum(${dailyAccessCounts.count})::int` }).from(dailyAccessCounts);
      expect(count).toBe(4);
    });

    it("lets a deleteLink that comes during it wait for the table", async () => {
      const gone = await insertLink("gone-code");
      const kept = await insertLink("kept-code");
      await insertAccessLogs([
        { urlMappingId: gone.id, accessedAt: new Date("2026-01-01T01:00:00Z") },
        { urlMappingId: kept.id, accessedAt: new Date("2026-01-01T01:00:00Z") },
      ]);
      await slowDeletes("daily_access_counts");

      const rebuilding = rebuildDailyAccessCounts();
      const rebuildPid = await pidRunning("DELETE FROM daily_access_counts");
      const deleting = deleteLink("gone-code", { actor: "operator" });
      await waitForLockWait(rebuildPid);
      expect(await rebuilding).toEqual({ days: 2, clicks: 2 });
      expect(await deleting).toEqual({ ok: true, changed: true });
      await expectDailyCountsMatchLogs();
      expect(await dailyRows()).toEqual([{ url_mapping_id: String(kept.id), day: "2026-01-01", count: "1" }]);
    });

    it("does not deadlock with a deleteLink that holds the link's row when it starts", async () => {
      await insertLink("gone-code");
      await resolveShortCode("gone-code");
      // deleteLink holds the link's row lock (FOR UPDATE) during its slowed log DELETE. A rebuild
      // holding the table would wait for that row in its foreign key check, while the delete would
      // wait for the table to remove the daily counts: a deadlock unless the delete took the table first.
      await slowDeletes("access_log");

      const deleting = deleteLink("gone-code", { actor: "operator" });
      const deletePid = await pidRunning("DELETE FROM access_log");
      const rebuilding = rebuildDailyAccessCounts();
      await waitForLockWait(deletePid);
      expect(await deleting).toEqual({ ok: true, changed: true });
      expect(await rebuilding).toEqual({ days: 0, clicks: 0 });
      expect(await dailyRows()).toEqual([]);
      expect(await db.$count(accessLog)).toBe(0);
    });
  });

  it("gives up after its lock timeout, so redirects queued behind it wait no longer than that", async () => {
    await insertLink("held-code");
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      // A transaction holding ROW EXCLUSIVE on the table for long, as a deleteLink with many logs does.
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE daily_access_counts IN ROW EXCLUSIVE MODE");
      const started = Date.now();
      // 55P03: lock_not_available (lock_timeout).
      const gaveUp = expect(rebuildDailyAccessCounts()).rejects.toMatchObject({ cause: { code: "55P03" } });
      await waitForLockWait(await backendPid(holder));
      // Queued behind the rebuild's waiting EXCLUSIVE request, though compatible with the holder.
      const redirect = resolveShortCode("held-code");
      await gaveUp;
      expect(Date.now() - started).toBeLessThan(4_000);
      // Completes while the holder still holds its lock: only the rebuild's request was in the way.
      expect(await redirect).not.toBeNull();
      await holder.query("ROLLBACK");
    } finally {
      await holder.end();
    }
    await expectDailyCountsMatchLogs();
  });
});

describe("daily_access_counts table", () => {
  it("has row level security on and no policies", async () => {
    const { rows } = await db.execute<{ rls: boolean; policies: number }>(sql`
      SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
      FROM pg_class c WHERE c.oid = 'public.daily_access_counts'::regclass
    `);
    expect(rows).toEqual([{ rls: true, policies: 0 }]);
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

/** Waits until some backend is blocked on a lock held by `blockerPid`. */
async function waitForLockWait(blockerPid: number) {
  for (let i = 0; i < 200; i++) {
    const { rows } = await db.execute<{ waiting: number }>(
      sql`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE ${blockerPid}::int = ANY(pg_blocking_pids(pid))`,
    );
    if (rows[0].waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("no backend started waiting for the lock");
}

/** Waits until another backend is running a statement that starts with `prefix`, and returns its pid. */
async function pidRunning(prefix: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND state = 'active' AND ltrim(query) LIKE ${`${prefix}%`}
    `);
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no backend started running ${prefix}`);
}

async function backendPid(client: Client): Promise<number> {
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return rows[0].pid;
}
