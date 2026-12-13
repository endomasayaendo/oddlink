import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the real drizzle-kit binary against the real drizzle.config.ts, with a DATABASE_URL for a
// database on another machine and no CA: what a developer's .env may hold. Commands that need no
// database must not care; the others must refuse before connecting, without echoing the URL.
//
// drizzle-kit resolves the config's `schema` and `out` against its working directory, so it runs in
// a scratch directory holding a copy of the migrations folder (and a link to lib/, for the schema):
// whatever `generate` writes lands there, never in the working tree. The scratch directory has no
// .env either, so a developer's own settings play no part.

const run = promisify(execFile);
const REMOTE = "postgres://app:hunter2@db.example.com:5432/oddlink";
const WEB = resolve(__dirname, "../..");

let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "oddlink-drizzle-config-"));
  cpSync(join(WEB, "drizzle"), join(scratch, "drizzle"), { recursive: true });
  symlinkSync(join(WEB, "lib"), join(scratch, "lib"), "dir");
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function drizzleKit(command: string) {
  const env = { ...process.env, DATABASE_URL: REMOTE, DATABASE_CA_CERT: "" };
  const args = [command, "--config", join(WEB, "drizzle.config.ts")];
  return run(join(WEB, "node_modules/.bin/drizzle-kit"), args, { cwd: scratch, env, timeout: 60_000 }).then(
    ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
    (err: { code?: number; stdout?: string; stderr?: string }) => ({
      code: err.code ?? 1,
      output: `${err.stdout ?? ""}${err.stderr ?? ""}`,
    }),
  );
}

describe("drizzle.config.ts", () => {
  it("lets `drizzle-kit generate` run with a remote DATABASE_URL and no CA (it needs no database)", async () => {
    const before = readdirSync(join(WEB, "drizzle"), { recursive: true });
    const { code, output } = await drizzleKit("generate");
    expect(output).not.toContain("DATABASE_CA_CERT");
    expect(code).toBe(0);
    // It read the copied migrations (with schema.ts unchanged, nothing to add) and wrote nothing here.
    expect(output).toMatch(/No schema changes, nothing to migrate|Your SQL migration file/);
    expect(readdirSync(join(WEB, "drizzle"), { recursive: true })).toEqual(before);
  }, 60_000);

  it("refuses `drizzle-kit migrate` with the same settings, before connecting and without the URL", async () => {
    const { code, output } = await drizzleKit("migrate");
    expect(code).not.toBe(0);
    expect(output).toContain("DATABASE_CA_CERT: is required when DATABASE_URL points to a database on another machine");
    expect(output).not.toMatch(/hunter2|example\.com/);
  }, 60_000);
});
