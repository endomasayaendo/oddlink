import { isIanaTimeZone } from "@/lib/env";

// No imports that read the environment (lib/env.ts reads it only when getEnv() is called): the entry
// point prints the usage before it checks DATABASE_URL and APP_TIME_ZONE.

/** 0: every link rebuilt. 1: some links skipped, or the database failed; run it again. 2: bad invocation. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const USAGE = [
  "Usage: pnpm --filter web analytics:rebuild --time-zone <zone>",
  "  Rebuilds daily_access_counts from access_log, link by link, with days cut at midnight in <zone>.",
  "  Run it after deploying the migration that adds the table and after changing APP_TIME_ZONE,",
  "  each time once no app instance with the old code or zone serves traffic. Running it again",
  "  only rewrites the same counts.",
  "  --time-zone <zone>  required: the APP_TIME_ZONE the deployment uses (an IANA name such as",
  "                      Asia/Tokyo or UTC). If APP_TIME_ZONE is also set (shell or apps/web/.env),",
  "                      it must be the same.",
].join("\n");

/** Printed when --time-zone and APP_TIME_ZONE disagree. Names only, as for every variable. */
export const ZONE_MISMATCH =
  "error: --time-zone and APP_TIME_ZONE (in the shell or apps/web/.env) differ; pass the zone the deployment uses, and unset APP_TIME_ZONE or set it to the same";

export type ParsedArgs = { kind: "run"; timeZone: string } | { kind: "help" } | { kind: "usage_error"; message: string };

/**
 * Takes `--time-zone <zone>` (or `--time-zone=<zone>`), or `--help` / `-h` alone. The zone is
 * required rather than read from APP_TIME_ZONE: apps/web/.env.example sets that to the dev zone, so
 * an operator who exported only the production DATABASE_URL would otherwise rebuild in it.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { kind: "help" };

  let timeZone: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let value: string | undefined;
    if (arg === "--time-zone") {
      value = argv[++i];
      if (value === undefined) return usageError("--time-zone needs a value");
    } else if (arg.startsWith("--time-zone=")) {
      value = arg.slice("--time-zone=".length);
    } else {
      return usageError(`unexpected argument: ${arg}`);
    }
    if (timeZone !== undefined) return usageError("--time-zone given more than once");
    timeZone = value;
  }

  if (timeZone === undefined) return usageError("--time-zone is required: pass the APP_TIME_ZONE the deployment uses");
  if (!isIanaTimeZone(timeZone)) return usageError("--time-zone must be an IANA time zone name such as Asia/Tokyo or UTC");
  return { kind: "run", timeZone };
}

function usageError(message: string): ParsedArgs {
  return { kind: "usage_error", message };
}
