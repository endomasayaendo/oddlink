import { RebuildAbortedError, type RebuildResult, rebuildDailyAccessCounts } from "@/lib/analytics/daily-access-counts";
import { APP_TIME_ZONE } from "@/lib/constants";
import { errorCode } from "@/lib/db/error-code";
import { EXIT, type ExitCode, parseArgs, USAGE } from "./args";

export type CliIo = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

/** How many skipped links are named before the rest are only counted. */
const NAMED_SKIPS = 20;

/**
 * Runs the rebuild and returns the exit code. Prints the zone, the totals and the elapsed time on
 * stdout, then on stderr the links it skipped or the error code of a failure (never connection
 * details). Does not close the database pool; the caller does.
 */
export async function main(argv: readonly string[], io: CliIo, now: () => number = () => performance.now()): Promise<ExitCode> {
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

  const startedAt = now();
  let result: RebuildResult;
  try {
    result = await rebuildDailyAccessCounts();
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
    `error: skipped ${skipped.length} ${skipped.length === 1 ? "link" : "links"} that stayed locked or took too long: ${named.join(", ")}${more}; run it again`,
  );
  return EXIT.failed;
}

function summary(result: RebuildResult, elapsedMs: number): string {
  const totals = `${result.links} links, ${result.days} link-days, ${result.clicks} clicks`;
  return `rebuilt daily_access_counts in ${APP_TIME_ZONE}: ${totals} in ${(elapsedMs / 1000).toFixed(1)}s`;
}
