import { existsSync } from "node:fs";
import { EXIT, parseArgs, USAGE } from "./analytics-rebuild/args";

// Operator entry point: `tsx scripts/analytics-rebuild.ts`, run from apps/web
// (pnpm --filter web analytics:rebuild [--help]). Rebuilds daily_access_counts from access_log.
//
// Like link-control.ts, values already set in the shell win over apps/web/.env, and the database
// modules are imported only after the environment is loaded, because they read it on import.

async function run(): Promise<number> {
  const argv = process.argv.slice(2);
  // Usage first, so `--help` works without a database or a zone configured.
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
  // The days must be cut in the zone the deployed redirects use. The app falls back to a default
  // when APP_TIME_ZONE is unset; here that would silently rebuild in a zone nobody chose.
  if (!process.env.APP_TIME_ZONE) {
    console.error("error: APP_TIME_ZONE is not set; set it to the value the deployment uses (in the shell or apps/web/.env)");
    return EXIT.usage;
  }

  const [{ main }, { db }] = await Promise.all([import("./analytics-rebuild/main"), import("@/lib/db")]);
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
