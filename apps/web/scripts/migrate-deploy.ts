import { existsSync } from "node:fs";
import { main } from "./migrate-deploy/main";

// Entry point, run from apps/web (pnpm --filter web db:migrate:deploy):
//   tsx scripts/migrate-deploy.ts [--lock-timeout 3s] [--statement-timeout 15min] [--codes-only]
// Used by the deploy job in .github/workflows/ci.yml.
// Like drizzle.config.ts, values already set in the shell win over apps/web/.env.

if (existsSync(".env")) process.loadEnvFile(".env");

main(process.argv.slice(2), process.env, {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
}).then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    // Never print the error itself: it may carry connection details.
    console.error("error: unexpected failure");
    process.exitCode = 1;
  },
);
