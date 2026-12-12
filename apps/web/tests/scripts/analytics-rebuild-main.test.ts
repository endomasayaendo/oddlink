import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { accessLog, urlMappings } from "@/lib/db/schema";
import { EXIT, parseArgs, USAGE } from "@/scripts/analytics-rebuild/args";
import { type CliIo, main } from "@/scripts/analytics-rebuild/main";
import { dailyRows, expectDailyCountsMatchLogs } from "../utils/access-log";
import { resetUrlTables } from "../utils/reset-db";

resetUrlTables();

function io() {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = { stdout: (line) => out.push(line), stderr: (line) => err.push(line) };
  return { io: value, out, err };
}

/** A clock for main that reads 0 ms first and 1234 ms after, so the elapsed time is fixed. */
function fakeClock() {
  const readings = [0, 1234];
  return () => readings.shift() ?? 1234;
}

async function insertLinkWithLogs(shortCode: string, times: string[]) {
  const [{ id }] = await db
    .insert(urlMappings)
    .values({ shortCode, originalUrl: "https://destination.example/secret-path" })
    .returning({ id: urlMappings.id });
  if (times.length) await db.insert(accessLog).values(times.map((at) => ({ urlMappingId: id, accessedAt: new Date(at) })));
  return id;
}

describe("analytics:rebuild CLI main", () => {
  it("rebuilds the daily counts and prints the zone, totals and elapsed time, the same on a rerun", async () => {
    const id = await insertLinkWithLogs("cli-rebuild-code", ["2026-01-01T14:59:59Z", "2026-01-01T15:00:00Z", "2026-01-01T16:00:00Z"]);

    for (let run = 0; run < 2; run++) {
      const t = io();
      expect(await main([], t.io, fakeClock())).toBe(EXIT.ok);
      expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 2 link-days, 3 clicks in 1.2s"]);
      expect(t.err).toEqual([]);
      await expectDailyCountsMatchLogs();
      expect(await dailyRows()).toEqual([
        { url_mapping_id: String(id), day: "2026-01-01", count: "1" },
        { url_mapping_id: String(id), day: "2026-01-02", count: "2" },
      ]);
    }
  });

  it.each([["--help"], ["-h"]])("prints the usage for %s without touching the database", async (arg) => {
    const execute = vi.spyOn(db, "execute");
    const t = io();
    expect(await main([arg], t.io)).toBe(EXIT.ok);
    expect(t.out).toEqual([USAGE]);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it.each([[["--force"]], [["now"]], [["--help", "x"]]])("rejects arguments %j", async (argv) => {
    const execute = vi.spyOn(db, "execute");
    const t = io();
    expect(await main(argv, t.io)).toBe(EXIT.usage);
    expect(t.err).toEqual([`error: unexpected argument: ${argv[0]}`, USAGE]);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it("names the links it skipped, rebuilds the rest, and exits 1 so the operator reruns it", async () => {
    await insertLinkWithLogs("aaa-busy-code", ["2026-01-01T03:00:00Z"]);
    await insertLinkWithLogs("bbb-free-code", ["2026-01-01T03:00:00Z"]);
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    // The first link's history step times out on every try (3), the second link goes through.
    const spy = vi.spyOn(db, "transaction");
    for (let i = 0; i < 3; i++) spy.mockRejectedValueOnce(new Error("Failed query: SELECT ... FOR KEY SHARE", { cause: lockTimeout }));
    const t = io();
    expect(await main([], t.io, fakeClock())).toBe(EXIT.failed);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 1 link-days, 1 clicks in 1.2s"]);
    expect(t.err).toEqual(["error: skipped 1 link that stayed locked or took too long: aaa-busy-code (55P03); run it again"]);
    spy.mockRestore();

    const rerun = io();
    expect(await main([], rerun.io, fakeClock())).toBe(EXIT.ok);
    expect(rerun.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 2 links, 2 link-days, 2 clicks in 1.2s"]);
    await expectDailyCountsMatchLogs();
  });

  it("names at most 20 skipped links", async () => {
    for (let i = 0; i < 22; i++) await insertLinkWithLogs(`skipped-code-${String(i).padStart(2, "0")}`, ["2026-01-01T03:00:00Z"]);
    // 57014: query_canceled (statement_timeout); skipped at once, not retried.
    const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(new Error("Failed query", { cause: timeout }));
    const t = io();
    expect(await main([], t.io, fakeClock())).toBe(EXIT.failed);
    expect(spy).toHaveBeenCalledTimes(22);
    const named = Array.from({ length: 20 }, (_, i) => `skipped-code-${String(i).padStart(2, "0")} (57014)`).join(", ");
    expect(t.err).toEqual([`error: skipped 22 links that stayed locked or took too long: ${named}, and 2 more; run it again`]);
    spy.mockRestore();
  });

  it("stops at any other database failure, printing the totals so far and the code only", async () => {
    await insertLinkWithLogs("aaa-done-code", ["2026-01-01T03:00:00Z"]);
    await insertLinkWithLogs("bbb-failing-code", ["2026-01-01T03:00:00Z"]);
    await insertLinkWithLogs("ccc-unreached-code", ["2026-01-01T03:00:00Z"]);
    const transaction = db.transaction.bind(db);
    const spy = vi
      .spyOn(db, "transaction")
      // Both steps of the first link run; the second link's first step loses the connection.
      .mockImplementationOnce(transaction)
      .mockImplementationOnce(transaction)
      .mockRejectedValueOnce(Object.assign(new Error("connect to db.internal:5432 as admin"), { code: "ECONNREFUSED" }));
    const t = io();
    expect(await main([], t.io, fakeClock())).toBe(EXIT.failed);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 1 link-days, 1 clicks in 1.2s"]);
    expect(t.err).toEqual(["error: the database operation failed (ECONNREFUSED) before every link was rebuilt; run it again"]);
    spy.mockRestore();
  });

  it("reports a failure reading the links by code only", async () => {
    const spy = vi.spyOn(db, "execute").mockRejectedValueOnce(Object.assign(new Error("password for admin"), { code: "28P01" }));
    const t = io();
    expect(await main([], t.io, fakeClock())).toBe(EXIT.failed);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 0 links, 0 link-days, 0 clicks in 1.2s"]);
    expect(t.err).toEqual(["error: the database operation failed (28P01) before every link was rebuilt; run it again"]);
    spy.mockRestore();
  });
});

describe("analytics:rebuild arguments", () => {
  it("takes nothing but --help or -h", () => {
    expect(parseArgs([])).toEqual({ kind: "run" });
    expect(parseArgs(["-h"])).toEqual({ kind: "help" });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["--yes"])).toEqual({ kind: "usage_error", message: "unexpected argument: --yes" });
  });
});

describe("analytics:rebuild entry point", () => {
  const appDir = fileURLToPath(new URL("../..", import.meta.url));
  // No DATABASE_URL or APP_TIME_ZONE, as on a machine where nothing is configured yet.
  const run = (args: string[]) =>
    promisify(execFile)(`${appDir}node_modules/.bin/tsx`, ["scripts/analytics-rebuild.ts", ...args], {
      cwd: appDir,
      env: { PATH: process.env.PATH, NODE_ENV: "test" },
    });

  // Starting tsx takes a moment.
  it.each(["--help", "-h"])("prints the usage for %s before checking the environment", { timeout: 20_000 }, async (arg) => {
    const { stdout, stderr } = await run([arg]);
    expect(stdout).toBe(`${USAGE}\n`);
    expect(stderr).toBe("");
  });
});
