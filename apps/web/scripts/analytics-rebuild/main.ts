import { rebuildDailyAccessCounts } from "@/lib/analytics/daily-access-counts";
import { APP_TIME_ZONE } from "@/lib/constants";
import { errorCode } from "../error-code";

export type CliIo = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

/** 0: rebuilt. 1: the database operation failed; nothing changed. 2: bad invocation. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const USAGE = [
  "Usage: pnpm --filter web analytics:rebuild",
  "  Rebuilds daily_access_counts from access_log, with days in APP_TIME_ZONE. Run it once after",
  "  deploying the migration that adds the table and again after changing APP_TIME_ZONE.",
  "  APP_TIME_ZONE must be set (shell or apps/web/.env) to the value the deployment uses.",
].join("\n");

/**
 * Runs the rebuild and returns the exit code. Prints one line: the zone used and the totals, or the
 * error code only (never connection details). Does not close the database pool; the caller does.
 */
export async function main(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  if (argv.length > 0) {
    io.stderr(`error: unexpected argument: ${argv[0]}`);
    io.stderr(USAGE);
    return EXIT.usage;
  }

  let result: { days: number; clicks: number };
  try {
    result = await rebuildDailyAccessCounts();
  } catch (err) {
    const code = errorCode(err);
    // 55P03: lock_not_available. Something (usually a running link:delete) held the table.
    if (code === "55P03") io.stderr("error: daily_access_counts is in use, nothing changed; run it again (55P03)");
    else io.stderr(`error: the database operation failed, nothing changed${code ? ` (${code})` : ""}`);
    return EXIT.failed;
  }

  io.stdout(`rebuilt daily_access_counts in ${APP_TIME_ZONE}: ${result.days} link-days, ${result.clicks} clicks`);
  return EXIT.ok;
}
