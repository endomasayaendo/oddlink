import { afterEach, describe, expect, it, vi } from "vitest";
import { rebuildDailyAccessCounts } from "@/lib/analytics/daily-access-counts";
import { db } from "@/lib/db";
import { accessLog, urlMappings } from "@/lib/db/schema";
import { dailyRows, expectDailyCountsMatchLogs, logsByDay } from "../utils/access-log";
import { freezeDbClock } from "../utils/db-clock";
import { resetUrlTables } from "../utils/reset-db";

resetUrlTables();

/**
 * The redirect and the rebuild as a deployment with APP_TIME_ZONE=`zone` runs them. The modules
 * imported at the top of this file keep the tests' Asia/Tokyo (vitest.config.mts).
 */
async function inZone(zone: string) {
  vi.resetModules();
  vi.doMock("@/lib/constants", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/constants")>()),
    APP_TIME_ZONE: zone,
  }));
  const [{ resolveShortCode }, rebuild] = await Promise.all([
    import("@/lib/links/resolve-link"),
    import("@/lib/analytics/daily-access-counts"),
  ]);
  return { resolveShortCode, rebuildDailyAccessCounts: rebuild.rebuildDailyAccessCounts };
}

afterEach(() => {
  vi.doUnmock("@/lib/constants");
  vi.resetModules();
});

// UTC instants around midnight in Los Angeles and its two DST changes in 2026: clocks go from 02:00
// PST (-08:00) to 03:00 PDT (-07:00) on Mar 8, a 23-hour day, and from 02:00 PDT back to 01:00 PST
// on Nov 1, a 25-hour day.
const CLICKS: [string, string][] = [
  ["2026-03-08T07:59:59Z", "2026-03-07"], // Mar 7, 23:59:59 PST
  ["2026-03-08T08:00:00Z", "2026-03-08"], // Mar 8, 00:00 PST
  ["2026-03-08T09:59:59Z", "2026-03-08"], // 01:59:59 PST, just before the change
  ["2026-03-08T10:00:00Z", "2026-03-08"], // 03:00 PDT, just after
  ["2026-03-09T06:59:59Z", "2026-03-08"], // 23:59:59 PDT: still Mar 8, 23 hours after its midnight
  ["2026-03-09T07:00:00Z", "2026-03-09"], // Mar 9, 00:00 PDT
  ["2026-11-01T06:59:59Z", "2026-10-31"], // Oct 31, 23:59:59 PDT
  ["2026-11-01T07:00:00Z", "2026-11-01"], // Nov 1, 00:00 PDT
  ["2026-11-01T08:30:00Z", "2026-11-01"], // 01:30 PDT
  ["2026-11-01T09:30:00Z", "2026-11-01"], // 01:30 PST, the same wall-clock time an hour later
  ["2026-11-02T07:59:59Z", "2026-11-01"], // 23:59:59 PST: still Nov 1, 25 hours after its midnight
  ["2026-11-02T08:00:00Z", "2026-11-02"], // Nov 2, 00:00 PST
];

const LOS_ANGELES_DAYS = ["2026-03-07:1", "2026-03-08:4", "2026-03-09:1", "2026-10-31:1", "2026-11-01:4", "2026-11-02:1"];

const days = async () => (await dailyRows()).map((row) => `${row.day}:${row.count}`);

describe("daily counts under another APP_TIME_ZONE", () => {
  it("cuts the redirect's days at midnight in that zone, across both DST changes", async () => {
    await db.insert(urlMappings).values({ shortCode: "zone-code", originalUrl: "https://example.com/", expiresAt: null });
    const losAngeles = await inZone("America/Los_Angeles");
    for (const [at, day] of CLICKS) {
      await freezeDbClock(at);
      expect(await losAngeles.resolveShortCode("zone-code"), `${at} on ${day}`).not.toBeNull();
    }

    expect(await days()).toEqual(LOS_ANGELES_DAYS);
    await expectDailyCountsMatchLogs("America/Los_Angeles");
    // And a rebuild in the same zone leaves them as they are.
    expect((await losAngeles.rebuildDailyAccessCounts()).skipped).toEqual([]);
    expect(await days()).toEqual(LOS_ANGELES_DAYS);
  });

  it("re-buckets every row when rebuilt under another zone, and back", async () => {
    await db.insert(urlMappings).values({ shortCode: "zone-code", originalUrl: "https://example.com/", expiresAt: null });
    const losAngeles = await inZone("America/Los_Angeles");
    for (const [at] of CLICKS) {
      await freezeDbClock(at);
      await losAngeles.resolveShortCode("zone-code");
    }
    // Rebuilt with the clock still at the last click, so the recent step covers the newest days.
    const tokyoDays = await logsByDay("Asia/Tokyo");
    expect(tokyoDays).not.toEqual(await logsByDay("America/Los_Angeles"));

    // The modules imported at the top run in the tests' Asia/Tokyo.
    expect(await rebuildDailyAccessCounts()).toMatchObject({ links: 1, clicks: CLICKS.length, skipped: [] });
    expect(await dailyRows()).toEqual(tokyoDays);

    const utc = await inZone("UTC");
    expect(await utc.rebuildDailyAccessCounts()).toMatchObject({ links: 1, clicks: CLICKS.length, skipped: [] });
    await expectDailyCountsMatchLogs("UTC");

    expect(await (await inZone("America/Los_Angeles")).rebuildDailyAccessCounts()).toMatchObject({ skipped: [] });
    expect(await days()).toEqual(LOS_ANGELES_DAYS);
  });
  /*
   * Yesterday (the recent step's first day) starting at a transition that turns the clocks back
   * through midnight. Postgres converts that midnight with the offset after the change, later than
   * the day's real first instant, so the recent step must start reading earlier than that.
   */
  it.each([
    {
      // +11 until 03:00 local on Mar 9, then back to 00:00 at +08: Postgres puts midnight at 16:00
      // UTC, three hours after the day began.
      zone: "Antarctica/Casey",
      now: "2023-03-10T03:00:00Z",
      clicks: [
        "2023-03-08T12:59:59Z", // Mar 8, 23:59:59 (+11), in the history step
        "2023-03-08T13:00:00Z", // Mar 9, 00:00 (+11): the first instant of yesterday
        "2023-03-08T15:59:59Z", // Mar 9, 02:59:59 (+11)
        "2023-03-08T16:00:00Z", // Mar 9, 00:00 (+08), the midnight Postgres computes
        "2023-03-10T02:00:00Z", // Mar 10, today
      ],
      expected: ["2023-03-08:1", "2023-03-09:3", "2023-03-10:1"],
    },
    {
      // 01:00 CDT back to 00:00 CST on Nov 1: midnight is at 05:00 UTC for Postgres, 04:00 in fact.
      zone: "America/Havana",
      now: "2037-11-02T12:00:00Z",
      clicks: ["2037-11-01T03:59:59Z", "2037-11-01T04:00:00Z", "2037-11-01T04:59:59Z", "2037-11-01T05:00:00Z"],
      expected: ["2037-10-31:1", "2037-11-01:3"],
    },
  ])("counts the first hours of yesterday when it starts at a clock change ($zone)", async ({ zone, now, clicks, expected }) => {
    const [{ id }] = await db
      .insert(urlMappings)
      .values({ shortCode: "transition-code", originalUrl: "https://example.com/", expiresAt: null })
      .returning({ id: urlMappings.id });
    await db.insert(accessLog).values(clicks.map((at) => ({ urlMappingId: id, accessedAt: new Date(at) })));
    await freezeDbClock(now);

    expect(await (await inZone(zone)).rebuildDailyAccessCounts()).toMatchObject({ links: 1, clicks: clicks.length, skipped: [] });
    expect(await days()).toEqual(expected);
    await expectDailyCountsMatchLogs(zone);
  });
});
