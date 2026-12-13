import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

// Runs the real drizzle-kit binary against drizzle.config.ts (from apps/web, like `pnpm db:generate`
// and CI's schema check), with a DATABASE_URL for a database on another machine and no CA: what a
// developer's .env may hold. Commands that need no database must not care; the others must refuse
// before connecting, without echoing the URL.

const run = promisify(execFile);
const REMOTE = "postgres://app:hunter2@db.example.com:5432/oddlink";

async function drizzleKit(command: string) {
  const env = { ...process.env, DATABASE_URL: REMOTE, DATABASE_CA_CERT: "" };
  return run("node_modules/.bin/drizzle-kit", [command], { env, timeout: 60_000 }).then(
    ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
    (err: { code?: number; stdout?: string; stderr?: string }) => ({
      code: err.code ?? 1,
      output: `${err.stdout ?? ""}${err.stderr ?? ""}`,
    }),
  );
}

describe("drizzle.config.ts", () => {
  it("lets `drizzle-kit generate` run with a remote DATABASE_URL and no CA (it needs no database)", async () => {
    const { code, output } = await drizzleKit("generate");
    expect(output).toContain("No schema changes, nothing to migrate");
    expect(code).toBe(0);
  }, 60_000);

  it("refuses `drizzle-kit migrate` with the same settings, before connecting and without the URL", async () => {
    const { code, output } = await drizzleKit("migrate");
    expect(code).not.toBe(0);
    expect(output).toContain("DATABASE_CA_CERT: is required when DATABASE_URL points to a database on another machine");
    expect(output).not.toMatch(/hunter2|example\.com/);
  }, 60_000);
});
