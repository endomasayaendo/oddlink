import { eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import { rebuildDailyAccessCounts } from "@/lib/analytics/daily-access-counts";
import { db } from "@/lib/db";
import { accessLog } from "@/lib/db/schema";

/**
 * Writes access_log rows directly, with chosen accessed_at values a redirect cannot produce, then
 * rebuilds daily_access_counts from access_log as the operator command does, so the analytics page
 * (which reads only the daily counts) sees them.
 */
export async function insertAccessLogs(values: (typeof accessLog.$inferInsert)[]) {
  await db.insert(accessLog).values(values);
  expect((await rebuildDailyAccessCounts()).skipped).toEqual([]);
}

type DailyRow = { url_mapping_id: string; day: string; count: string };

/** daily_access_counts, every row, in a stable order. */
export async function dailyRows(): Promise<DailyRow[]> {
  const { rows } = await db.execute<DailyRow>(sql`
    SELECT url_mapping_id::text, to_char(day, 'YYYY-MM-DD') AS day, count::text FROM daily_access_counts ORDER BY 1, 2
  `);
  return rows;
}

/**
 * access_log grouped the way daily_access_counts must hold it: per link and day in `zone`. The tests
 * run with APP_TIME_ZONE=Asia/Tokyo (vitest.config.mts); the zone is written out here on purpose, so
 * this does not share the expression under test.
 */
export async function logsByDay(zone = "Asia/Tokyo"): Promise<DailyRow[]> {
  const { rows } = await db.execute<DailyRow>(sql`
    SELECT url_mapping_id::text, to_char((accessed_at AT TIME ZONE ${zone})::date, 'YYYY-MM-DD') AS day, count(*)::text
    FROM access_log GROUP BY 1, 2 ORDER BY 1, 2
  `);
  return rows;
}

/** Asserts that daily_access_counts holds exactly access_log grouped by link and day in `zone`. */
export async function expectDailyCountsMatchLogs(zone = "Asia/Tokyo") {
  expect(await dailyRows()).toEqual(await logsByDay(zone));
}

/**
 * The number of access_log rows of a link, after checking that daily_access_counts agrees with
 * access_log (so every test that counts log rows also checks the daily counts).
 */
export async function logsOf(urlMappingId: number): Promise<number> {
  await expectDailyCountsMatchLogs();
  return db.$count(accessLog, eq(accessLog.urlMappingId, urlMappingId));
}
