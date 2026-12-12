// No imports that read the environment: the entry point prints the usage before it checks
// DATABASE_URL and APP_TIME_ZONE.

/** 0: every link rebuilt. 1: some links skipped, or the database failed; run it again. 2: bad invocation. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const USAGE = [
  "Usage: pnpm --filter web analytics:rebuild",
  "  Rebuilds daily_access_counts from access_log, link by link, with days in APP_TIME_ZONE.",
  "  Run it after deploying the migration that adds the table and after changing APP_TIME_ZONE,",
  "  each time once no app instance with the old code or zone serves traffic. Running it again",
  "  only rewrites the same counts.",
  "  APP_TIME_ZONE must be set (shell or apps/web/.env) to the value the deployment uses.",
].join("\n");

export type ParsedArgs = { kind: "run" } | { kind: "help" } | { kind: "usage_error"; message: string };

/** The command takes no arguments besides `--help` / `-h`. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) return { kind: "run" };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { kind: "help" };
  return { kind: "usage_error", message: `unexpected argument: ${argv[0]}` };
}
