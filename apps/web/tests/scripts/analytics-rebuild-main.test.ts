import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { accessLog, dailyAccessCounts, urlMappings } from "@/lib/db/schema";
import { EXIT, parseArgs, USAGE, ZONE_MISMATCH } from "@/scripts/analytics-rebuild/args";
import { type CliIo, main } from "@/scripts/analytics-rebuild/main";
import { dailyRows, expectDailyCountsMatchLogs } from "../utils/access-log";
import { resetUrlTables } from "../utils/reset-db";

resetUrlTables();

// The zone the tests run with (vitest.config.mts), as the operator passes it.
const ZONE = ["--time-zone", "Asia/Tokyo"];
const STARTED = "rebuilding daily_access_counts with days in Asia/Tokyo";
const PG_UNKNOWN_ZONE = "error: Postgres does not recognize the time zone given by --time-zone; use a name from pg_timezone_names";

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
      expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.ok);
      expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 2 link-days, 3 clicks in 1.2s"]);
      expect(t.err).toEqual([STARTED]);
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

  it.each([
    [["--force"], "unexpected argument: --force"],
    [["--help", "x"], "unexpected argument: --help"],
    [[], "--time-zone is required: pass the APP_TIME_ZONE the deployment uses"],
    [["--time-zone", "Mars/Olympus"], "--time-zone must be an IANA time zone name such as Asia/Tokyo or UTC"],
  ])("rejects arguments %j without touching the database", async (argv, message) => {
    const execute = vi.spyOn(db, "execute");
    const t = io();
    expect(await main(argv, t.io)).toBe(EXIT.usage);
    expect(t.err).toEqual([`error: ${message}`, USAGE]);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it("refuses a --time-zone other than the APP_TIME_ZONE it runs with, without touching the database", async () => {
    const execute = vi.spyOn(db, "execute");
    const t = io();
    expect(await main(["--time-zone", "UTC"], t.io)).toBe(EXIT.usage);
    expect(t.err).toEqual([ZONE_MISMATCH]);
    expect(t.out).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });

  it("prints a progress line on stderr every so many links", async () => {
    for (let i = 0; i < 3; i++) await insertLinkWithLogs(`progress-code-${i}`, ["2026-01-01T03:00:00Z"]);
    const t = io();
    expect(await main(ZONE, t.io, fakeClock(), { progressEvery: 2 })).toBe(EXIT.ok);
    expect(t.err).toEqual([STARTED, "progress: 2 links visited (2 rebuilt, 0 skipped)"]);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 3 links, 3 link-days, 3 clicks in 1.2s"]);
  });

  it("names the links it skipped, rebuilds the rest, and exits 1 so the operator reruns it", async () => {
    await insertLinkWithLogs("aaa-busy-code", ["2026-01-01T03:00:00Z"]);
    await insertLinkWithLogs("bbb-free-code", ["2026-01-01T03:00:00Z"]);
    const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    // The first link's history step times out on every try (3), the second link goes through.
    const spy = vi.spyOn(db, "transaction");
    for (let i = 0; i < 3; i++) spy.mockRejectedValueOnce(new Error("Failed query: SELECT ... FOR KEY SHARE", { cause: lockTimeout }));
    const t = io();
    expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.failed);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 1 link-days, 1 clicks in 1.2s"]);
    expect(t.err).toEqual([STARTED, "error: skipped 1 link that stayed locked, collided or took too long: aaa-busy-code (55P03); run it again"]);
    spy.mockRestore();

    const rerun = io();
    expect(await main(ZONE, rerun.io, fakeClock())).toBe(EXIT.ok);
    expect(rerun.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 2 links, 2 link-days, 2 clicks in 1.2s"]);
    await expectDailyCountsMatchLogs();
  });

  it("names at most 20 skipped links", async () => {
    for (let i = 0; i < 22; i++) await insertLinkWithLogs(`skipped-code-${String(i).padStart(2, "0")}`, ["2026-01-01T03:00:00Z"]);
    // 57014: query_canceled (statement_timeout); skipped at once, not retried.
    const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    const spy = vi.spyOn(db, "transaction").mockRejectedValue(new Error("Failed query", { cause: timeout }));
    const t = io();
    expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.failed);
    expect(spy).toHaveBeenCalledTimes(22);
    const named = Array.from({ length: 20 }, (_, i) => `skipped-code-${String(i).padStart(2, "0")} (57014)`).join(", ");
    expect(t.err).toEqual([STARTED, `error: skipped 22 links that stayed locked, collided or took too long: ${named}, and 2 more; run it again`]);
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
    expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.failed);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 1 links, 1 link-days, 1 clicks in 1.2s"]);
    expect(t.err).toEqual([STARTED, "error: the database operation failed (ECONNREFUSED) before every link was rebuilt; run it again"]);
    spy.mockRestore();
  });

  it("reports a failure reading the links by code only", async () => {
    const execute = db.execute.bind(db);
    const spy = vi
      .spyOn(db, "execute")
      // The zone check goes through; reading the first page of links fails.
      .mockImplementationOnce(execute)
      .mockRejectedValueOnce(Object.assign(new Error("password for admin"), { code: "28P01" }));
    const t = io();
    expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.failed);
    expect(t.out).toEqual(["rebuilt daily_access_counts in Asia/Tokyo: 0 links, 0 link-days, 0 clicks in 1.2s"]);
    expect(t.err).toEqual([STARTED, "error: the database operation failed (28P01) before every link was rebuilt; run it again"]);
    spy.mockRestore();
  });

  it("reports a failure of the zone check by code only, before touching any link", async () => {
    const execute = vi.spyOn(db, "execute").mockRejectedValueOnce(Object.assign(new Error("password for admin"), { code: "28P01" }));
    const transaction = vi.spyOn(db, "transaction");
    const t = io();
    expect(await main(ZONE, t.io, fakeClock())).toBe(EXIT.failed);
    expect(t.out).toEqual([]);
    expect(t.err).toEqual([STARTED, "error: the database operation failed (28P01) before any link was rebuilt; run it again"]);
    expect(transaction).not.toHaveBeenCalled();
    execute.mockRestore();
    transaction.mockRestore();
  });

  describe("with a zone Node accepts and Postgres does not", () => {
    afterEach(() => {
      vi.doUnmock("@/lib/constants");
      vi.resetModules();
    });

    it("exits 2 before touching any link", async () => {
      const zone = "US/Pacific-New";
      // The premise: Node's time zone data still knows the name.
      expect(parseArgs(["--time-zone", zone])).toEqual({ kind: "run", timeZone: zone });
      const id = await insertLinkWithLogs("pg-zone-code", ["2026-01-01T03:00:00Z"]);
      await db.insert(dailyAccessCounts).values({ urlMappingId: id, day: "2025-01-01", count: 9 });

      // main as it runs when the entry point has set APP_TIME_ZONE from --time-zone.
      vi.resetModules();
      vi.doMock("@/lib/constants", async (importOriginal) => ({
        ...(await importOriginal<typeof import("@/lib/constants")>()),
        APP_TIME_ZONE: zone,
      }));
      const { main: mainInZone } = await import("@/scripts/analytics-rebuild/main");
      const t = io();
      expect(await mainInZone(["--time-zone", zone], t.io, fakeClock())).toBe(EXIT.usage);
      expect(t.err).toEqual([`rebuilding daily_access_counts with days in ${zone}`, PG_UNKNOWN_ZONE]);
      expect(t.out).toEqual([]);
      expect(await dailyRows()).toEqual([{ url_mapping_id: String(id), day: "2025-01-01", count: "9" }]);
    });
  });
});

describe("analytics:rebuild arguments", () => {
  const usageError = (message: string) => ({ kind: "usage_error", message });

  it("takes --time-zone <zone> or --time-zone=<zone>, or --help / -h alone", () => {
    expect(parseArgs(["--time-zone", "UTC"])).toEqual({ kind: "run", timeZone: "UTC" });
    expect(parseArgs(["--time-zone=America/Los_Angeles"])).toEqual({ kind: "run", timeZone: "America/Los_Angeles" });
    expect(parseArgs(["-h"])).toEqual({ kind: "help" });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
  });

  it("requires exactly one valid --time-zone and nothing else", () => {
    expect(parseArgs([])).toEqual(usageError("--time-zone is required: pass the APP_TIME_ZONE the deployment uses"));
    expect(parseArgs(["--time-zone"])).toEqual(usageError("--time-zone needs a value"));
    expect(parseArgs(["--time-zone", "UTC", "--time-zone=UTC"])).toEqual(usageError("--time-zone given more than once"));
    expect(parseArgs(["--yes"])).toEqual(usageError("unexpected argument: --yes"));
    expect(parseArgs(["--time-zone", "UTC", "--help"])).toEqual(usageError("unexpected argument: --help"));
    for (const zone of ["", "+09:00", "-05:00", "Mars/Olympus"]) {
      expect(parseArgs([`--time-zone=${zone}`])).toEqual(usageError("--time-zone must be an IANA time zone name such as Asia/Tokyo or UTC"));
    }
  });
});

describe("analytics:rebuild entry point", () => {
  const appDir = fileURLToPath(new URL("../..", import.meta.url));
  type Run = { code: number; stdout: string; stderr: string };
  // Only the variables given, as on a machine where nothing else is configured. Values given here
  // win over an apps/web/.env a developer may have.
  const run = (args: string[], env: Record<string, string> = {}): Promise<Run> =>
    promisify(execFile)(`${appDir}node_modules/.bin/tsx`, ["scripts/analytics-rebuild.ts", ...args], {
      cwd: appDir,
      env: { PATH: process.env.PATH, NODE_ENV: "test", ...env },
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err: Run) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
    );
  // Never connected to: these cases stop before the database.
  const UNREACHED = "postgres://postgres:postgres@127.0.0.1:1/never";

  // Starting tsx takes a moment.
  it.each(["--help", "-h"])("prints the usage for %s before checking the environment", { timeout: 20_000 }, async (arg) => {
    expect(await run([arg])).toEqual({ code: 0, stdout: `${USAGE}\n`, stderr: "" });
  });

  it("requires --time-zone even when APP_TIME_ZONE is set", { timeout: 20_000 }, async () => {
    expect(await run([], { DATABASE_URL: UNREACHED, APP_TIME_ZONE: "Asia/Tokyo" })).toEqual({
      code: 2,
      stdout: "",
      stderr: `error: --time-zone is required: pass the APP_TIME_ZONE the deployment uses\n${USAGE}\n`,
    });
  });

  it("refuses a --time-zone that differs from APP_TIME_ZONE, naming both", { timeout: 20_000 }, async () => {
    expect(await run(["--time-zone", "UTC"], { DATABASE_URL: UNREACHED, APP_TIME_ZONE: "Asia/Tokyo" })).toEqual({
      code: 2,
      stdout: "",
      stderr: `${ZONE_MISMATCH}\n`,
    });
  });

  it("names an invalid variable without its value, and exits 2", { timeout: 20_000 }, async () => {
    const result = await run(["--time-zone", "UTC"], { DATABASE_URL: "mysql://admin:hunter2-secret@db.internal/oddlink", APP_TIME_ZONE: "UTC" });
    expect(result).toMatchObject({ code: 2, stdout: "" });
    expect(result.stderr).toContain("- DATABASE_URL: must start with postgres:// or postgresql://");
    expect(result.stderr).not.toContain("hunter2");
    expect(result.stderr).not.toContain("db.internal");
  });

  it("exits 2 when Postgres does not know the zone", { timeout: 20_000 }, async () => {
    const zone = "US/Pacific-New";
    expect(await run(["--time-zone", zone], { DATABASE_URL: process.env.DATABASE_URL!, APP_TIME_ZONE: zone })).toEqual({
      code: 2,
      stdout: "",
      stderr: `rebuilding daily_access_counts with days in ${zone}\n${PG_UNKNOWN_ZONE}\n`,
    });
  });

  it("rebuilds in the zone given, printing it first", { timeout: 20_000 }, async () => {
    const id = await insertLinkWithLogs("entry-code", ["2026-01-01T14:59:59Z", "2026-01-01T15:00:00Z"]);
    const result = await run(["--time-zone=UTC"], { DATABASE_URL: process.env.DATABASE_URL!, APP_TIME_ZONE: "UTC" });
    expect(result).toMatchObject({ code: 0, stderr: "rebuilding daily_access_counts with days in UTC\n" });
    expect(result.stdout).toMatch(/^rebuilt daily_access_counts in UTC: 1 links, 1 link-days, 2 clicks in [0-9.]+s\n$/);
    expect(await dailyRows()).toEqual([{ url_mapping_id: String(id), day: "2026-01-01", count: "2" }]);
  });
});
