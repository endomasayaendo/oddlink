import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";
import { drizzleKitCredentials } from "./lib/db/migration-credentials";

if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  // DATABASE_URL, plus DATABASE_CA_CERT for a database on another machine (verified TLS), as for the
  // app. Commands that never connect (generate, check, up, drop, export) get no credentials and so
  // no checks. See lib/db/migration-credentials.ts.
  dbCredentials: drizzleKitCredentials(process.argv, process.env),
});
