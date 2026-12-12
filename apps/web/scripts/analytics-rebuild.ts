import { existsSync } from "node:fs";
import { parseEnv, resolveMode } from "@/lib/env";
import { EXIT, parseArgs, USAGE, ZONE_MISMATCH } from "./analytics-rebuild/args";

// Operator entry point: `tsx scripts/analytics-rebuild.ts --time-zone <zone>`, run from apps/web
// (pnpm --filter web analytics:rebuild --time-zone <zone> | --help). Rebuilds daily_access_counts
// from access_log.
//
// Like link-control.ts, values already set in the shell win over apps/web/.env, and the database
// modules are imported only after the environment is loaded, because they read it on import.

async function run(): Promise<number> {
  const argv = process.argv.slice(2);
  // Usage first, so `--help` works without a database configured.
  const args = parseArgs(argv);
  if (args.kind === "help") {
    console.log(USAGE);
    return EXIT.ok;
  }
  if (args.kind === "usage_error") {
    console.error(`error: ${args.message}`);
    console.error(USAGE);
    return EXIT.usage;
  }

  if (existsSync(".env")) process.loadEnvFile(".env");
  if (!process.env.DATABASE_URL) {
    console.error("error: DATABASE_URL is not set (in the shell or apps/web/.env)");
    return EXIT.usage;
  }
  // The days must be cut in the zone the deployed redirects use, which the operator names on the
  // command line. An APP_TIME_ZONE left in the environment (the dev zone from .env, say) must agree,
  // so that a zone nobody chose for this run never slips in. An empty value counts as unset, as in
  // lib/env.ts.
  const fromEnvironment = process.env.APP_TIME_ZONE;
  if (fromEnvironment && fromEnvironment !== args.timeZone) {
    console.error(ZONE_MISMATCH);
    return EXIT.usage;
  }
  process.env.APP_TIME_ZONE = args.timeZone;
  // Checked here so that a bad variable is a usage error naming it. The message is built from the
  // variable names and our own text only, never from the values (see parseEnv).
  try {
    parseEnv(process.env, resolveMode(process.env));
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return EXIT.usage;
  }

  const [{ main }, { db }] = await Promise.all([import("./analytics-rebuild/main"), import("@/lib/db")]);
  // A step's idle_in_transaction_session_timeout can make Postgres end a connection the rebuild has
  // checked out of the pool, between two statements. A checked-out pg client has no `error` listener
  // of the pool's, so without this one that would crash the process; with it, the step's next query
  // fails and the run stops with exit 1.
  db.$client.on("connect", (client) => client.on("error", () => {}));
  try {
    return await main(argv, {
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
    });
  } finally {
    await db.$client.end();
  }
}

run().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    // Never print the error itself: it may carry connection details.
    console.error("error: unexpected failure");
    process.exitCode = 1;
  },
);
