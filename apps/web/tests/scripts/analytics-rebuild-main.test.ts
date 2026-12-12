import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { accessLog, urlMappings } from "@/lib/db/schema";
import { type CliIo, EXIT, main, USAGE } from "@/scripts/analytics-rebuild/main";
import { dailyRows, expectDailyCountsMatchLogs } from "../utils/access-log";
import { resetUrlTables } from "../utils/reset-db";

resetUrlTables();

function io() {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = { stdout: (line) => out.push(line), stderr: (line) => err.push(line) };
  return { io: value, out, err };
}

describe("analytics:rebuild CLI main", () => {
  it("rebuilds the daily counts and prints the zone and totals, the same on a rerun", async () => {
    const [{ id }] = await db
      .insert(urlMappings)
      .values({ shortCode: "cli-rebuild-code", originalUrl: "https://destination.example/secret-path" })
      .returning({ id: urlMappings.id });
    await db.insert(accessLog).values([
      { urlMappingId: id, accessedAt: new Date("2026-01-01T14:59:59Z") },
      { urlMappingId: id, accessedAt: new Date("2026-01-01T15:00:00Z") },
      { urlMappingId: id, accessedAt: new Date("2026-01-01T16:00:00Z") },
    ]);

    for (let run = 0; run < 2; run++) {
      const t = io();
      expect(await main([], t.io)).toBe(EXIT.ok);
      expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 2 link-days, 3 clicks"]);
      expect(t.err).toEqual([]);
      await expectDailyCountsMatchLogs();
      expect(await dailyRows()).toEqual([
        { url_mapping_id: String(id), day: "2026-01-01", count: "1" },
        { url_mapping_id: String(id), day: "2026-01-02", count: "2" },
      ]);
    }
  });

  it.each([["--help"], ["-h"]])("prints the usage for %s without touching the database", async (arg) => {
    const transaction = vi.spyOn(db, "transaction");
    const t = io();
    expect(await main([arg], t.io)).toBe(EXIT.ok);
    expect(t.out).toEqual([USAGE]);
    expect(transaction).not.toHaveBeenCalled();
    transaction.mockRestore();
  });

  it.each([[["--force"]], [["now"]], [["--help", "x"]]])("rejects arguments %j", async (argv) => {
    const transaction = vi.spyOn(db, "transaction");
    const t = io();
    expect(await main(argv, t.io)).toBe(EXIT.usage);
    expect(t.err).toEqual([`error: unexpected argument: ${argv[0]}`, USAGE]);
    expect(transaction).not.toHaveBeenCalled();
    transaction.mockRestore();
  });

  it("says to run it again when the table was in use (lock timeout)", async () => {
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const spy = vi.spyOn(db, "transaction").mockRejectedValueOnce(new Error("Failed query: LOCK TABLE", { cause: lockTimeout }));
    const t = io();
    expect(await main([], t.io)).toBe(EXIT.failed);
    expect(t.err).toEqual(["error: daily_access_counts is in use, nothing changed; run it again (55P03)"]);
    spy.mockRestore();
  });

  it("reports any other database failure by code only", async () => {
    const spy = vi
      .spyOn(db, "transaction")
      .mockRejectedValueOnce(Object.assign(new Error("connect to db.internal:5432 as admin"), { code: "ECONNREFUSED" }));
    const t = io();
    expect(await main([], t.io)).toBe(EXIT.failed);
    expect(t.err).toEqual(["error: the database operation failed, nothing changed (ECONNREFUSED)"]);
    spy.mockRestore();
  });
});
