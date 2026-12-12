import { sql } from "drizzle-orm";
import {
  RebuildAbortedError,
  type RebuildOptions,
  type RebuildResult,
  rebuildDailyAccessCounts,
} from "@/lib/analytics/daily-access-counts";
import { APP_TIME_ZONE } from "@/lib/constants";
import { db } from "@/lib/db";
import { errorCode } from "@/lib/db/error-code";
import { EXIT, type ExitCode, parseArgs, USAGE, ZONE_MISMATCH } from "./args";

export type CliIo = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

/** How many skipped links are named before the rest are only counted. */
const NAMED_SKIPS = 20;

/** Links visited between two progress lines. */
const PROGRESS_EVERY = 500;

// 22023 invalid_parameter_value: what Postgres raises for a time zone name it does not know.
const UNKNOWN_ZONE = "22023";

/**
 * Runs the rebuild and returns the exit code. On stderr, first the zone, then a progress line every
 * PROGRESS_EVERY links; on stdout, the totals and the elapsed time; then on stderr the links it
 * skipped or the error code of a failure (never connection details). The zone must be the one the
 * process runs with (the entry point sets APP_TIME_ZONE from --time-zone), and Postgres must know
 * it, before anything is written. Does not close the database pool; the caller does.
 */
export async function main(
  argv: readonly string[],
  io: CliIo,
  now: () => number = () => performance.now(),
  options: RebuildOptions = {},
): Promise<ExitCode> {
  const args = parseArgs(argv);
  if (args.kind === "help") {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  if (args.kind === "usage_error") {
    io.stderr(`error: ${args.message}`);
    io.stderr(USAGE);
    return EXIT.usage;
  }
  if (args.timeZone !== APP_TIME_ZONE) {
    io.stderr(ZONE_MISMATCH);
    return EXIT.usage;
  }

  io.stderr(`rebuilding daily_access_counts with days in ${APP_TIME_ZONE}`);
  const startedAt = now();
  // Node accepts some names Postgres does not (US/Pacific-New, say), and the redirects cut days in
  // Postgres, so it has the last word, before any link is touched.
  try {
    await db.execute(sql`SELECT now() AT TIME ZONE ${APP_TIME_ZONE}`);
  } catch (err) {
    const code = errorCode(err);
    if (code === UNKNOWN_ZONE) {
      io.stderr("error: Postgres does not recognize the time zone given by --time-zone; use a name from pg_timezone_names");
      return EXIT.usage;
    }
    io.stderr(`error: the database operation failed${code ? ` (${code})` : ""} before any link was rebuilt; run it again`);
    return EXIT.failed;
  }

  let result: RebuildResult;
  try {
    result = await rebuildDailyAccessCounts({
      progressEvery: PROGRESS_EVERY,
      onProgress: (visited, sofar) =>
        io.stderr(`progress: ${visited} links visited (${sofar.links} rebuilt, ${sofar.skipped.length} skipped)`),
      ...options,
    });
  } catch (err) {
    if (err instanceof RebuildAbortedError) io.stdout(summary(err.partial, now() - startedAt));
    const code = errorCode(err);
    io.stderr(`error: the database operation failed${code ? ` (${code})` : ""} before every link was rebuilt; run it again`);
    return EXIT.failed;
  }

  io.stdout(summary(result, now() - startedAt));
  const { skipped } = result;
  if (skipped.length === 0) return EXIT.ok;
  const named = skipped.slice(0, NAMED_SKIPS).map((link) => `${link.shortCode} (${link.code})`);
  const more = skipped.length > NAMED_SKIPS ? `, and ${skipped.length - NAMED_SKIPS} more` : "";
  io.stderr(
    `error: skipped ${skipped.length} ${skipped.length === 1 ? "link" : "links"} that stayed locked, collided or took too long: ${named.join(", ")}${more}; run it again`,
  );
  return EXIT.failed;
}

function summary(result: RebuildResult, elapsedMs: number): string {
  const totals = `${result.links} links, ${result.days} link-days, ${result.clicks} clicks`;
  return `rebuilt daily_access_counts in ${APP_TIME_ZONE}: ${totals} in ${(elapsedMs / 1000).toFixed(1)}s`;
}
