import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";
import { migrationCredentials } from "./lib/db/migration-credentials";

if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  // DATABASE_URL, plus DATABASE_CA_CERT for a database on another machine (verified TLS), as for the
  // app. See lib/db/migration-credentials.ts.
  dbCredentials: migrationCredentials(process.env),
});
