import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EXIT, main, migrateFolder, type MigrateDeps } from "@/scripts/migrate-deploy/main";

// The real migrator (drizzle-orm's, which `pnpm db:migrate` also runs) against migrations that are
// actually pending, in a scratch database created and dropped by this file. A second session holds a
// lock on a table the second migration alters: the first attempt must time out, apply nothing (not
// even the first migration, which needs no lock), and the retry must apply both once the lock is
// released. The lock is held until the test releases it, so the outcome does not depend on timing.

const testUrl = new URL(process.env.DATABASE_URL!);
testUrl.searchParams.delete("options");
const scratchName = `oddlink_scratch_migrate_${process.pid}`;
const scratchUrl = new URL(testUrl);
scratchUrl.pathname = `/${scratchName}`;
const adminUrl = new URL(testUrl);
adminUrl.pathname = "/postgres";

let folder: string;
const clients: Client[] = [];

async function admin<T>(fn: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function scratch() {
  const client = new Client({ connectionString: scratchUrl.toString() });
  await client.connect();
  clients.push(client);
  return client;
}

/** A migrations folder in drizzle-kit's layout: meta/_journal.json and one .sql file per entry. */
function writeMigrations(dir: string, migrations: { tag: string; sql: string }[]) {
  mkdirSync(join(dir, "meta"), { recursive: true });
  const entries = migrations.map(({ tag }, idx) => ({ idx, version: "7", when: 1_700_000_000_000 + idx, tag, breakpoints: true }));
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ version: "7", dialect: "postgresql", entries }));
  for (const { tag, sql } of migrations) writeFileSync(join(dir, `${tag}.sql`), sql);
}

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "oddlink-migrations-"));
  writeMigrations(folder, [
    { tag: "0000_first", sql: "CREATE TABLE first_table (id int);" },
    { tag: "0001_second", sql: "ALTER TABLE held ADD COLUMN note text;" },
  ]);
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

beforeEach(async () => {
  await admin(async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${scratchName}"`);
  });
  const setup = await scratch();
  await setup.query("CREATE TABLE held (id int)");
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.end().catch(() => {})));
  await admin((client) => client.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`));
});

async function state(client: Client) {
  const { rows } = await client.query<{ first: boolean; note: boolean; journal: boolean }>(
    `SELECT to_regclass('public.first_table') IS NOT NULL AS first,
            EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'held' AND column_name = 'note') AS note,
            to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS journal`,
  );
  const applied = rows[0].journal
    ? (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n
    : 0;
  return { firstTable: rows[0].first, noteColumn: rows[0].note, applied };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) }, out, err };
}

describe("migrate-deploy with the real migrator", () => {
  it("rolls a lock-timed-out attempt back whole, then applies every pending migration on the retry", async () => {
    const holder = await scratch();
    const observer = await scratch();
    await holder.query("BEGIN");
    await holder.query("SELECT * FROM held");

    const seenBetweenAttempts: Awaited<ReturnType<typeof state>>[] = [];
    const deps: Partial<MigrateDeps> = {
      migrate: migrateFolder(folder),
      attempts: 3,
      retryDelayMs: 0,
      sleep: async () => {
        seenBetweenAttempts.push(await state(observer));
        await holder.query("COMMIT");
      },
    };
    const t = io();
    expect(await main(["--lock-timeout", "200ms", "--codes-only"], { DATABASE_URL: scratchUrl.toString() }, t.io, deps)).toBe(
      EXIT.ok,
    );

    expect(t.err).toEqual([
      "attempt 1 of 3 gave up, a lock was not granted within lock_timeout: 55P03; nothing was applied; retrying in 0s",
    ]);
    expect(seenBetweenAttempts).toEqual([{ firstTable: false, noteColumn: false, applied: 0 }]);
    expect(t.out.at(-1)).toBe("applied 2 migration(s) (2 applied in total)");
    expect(await state(observer)).toEqual({ firstTable: true, noteColumn: true, applied: 2 });
  });

  it("leaves nothing applied when every attempt times out", async () => {
    const holder = await scratch();
    await holder.query("BEGIN");
    await holder.query("SELECT * FROM held");

    const t = io();
    const deps: Partial<MigrateDeps> = { migrate: migrateFolder(folder), attempts: 2, retryDelayMs: 0, sleep: async () => {} };
    expect(await main(["--lock-timeout", "100ms", "--codes-only"], { DATABASE_URL: scratchUrl.toString() }, t.io, deps)).toBe(
      EXIT.failed,
    );
    expect(t.err.at(-2)).toBe("error: migration failed (attempt 2 of 2): 55P03");
    await holder.query("ROLLBACK");
    expect(await state(await scratch())).toEqual({ firstTable: false, noteColumn: false, applied: 0 });
  });
});

