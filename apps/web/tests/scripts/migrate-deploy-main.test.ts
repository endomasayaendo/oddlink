import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCK_TIMEOUT,
  describeFailure,
  EXIT,
  main,
  MIGRATION_LOCK_KEY,
  type MigrateDeps,
  parseArgs,
} from "@/scripts/migrate-deploy/main";
import { assertConnectedToTestDatabase } from "../utils/reset-db";

// Runs against the test database, which global setup has already migrated: the real migrator then
// finds nothing pending. Lock waits are produced with the advisory lock the command takes.

const DATABASE_URL = process.env.DATABASE_URL!;
const source = { DATABASE_URL };

const holders: Client[] = [];

beforeAll(assertConnectedToTestDatabase);

afterEach(async () => {
  await Promise.all(holders.splice(0).map((client) => client.end()));
});

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) }, out, err };
}

/** Another session that holds the command's advisory lock until `release` is called. */
async function holdMigrationLock() {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  holders.push(client);
  await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
  return { release: () => client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK_KEY]) };
}

const fast: Partial<MigrateDeps> = { sleep: async () => {}, retryDelayMs: 0 };

describe("parseArgs", () => {
  it("defaults the lock timeout and accepts a positive duration", () => {
    expect(parseArgs([])).toEqual({ kind: "run", lockTimeout: DEFAULT_LOCK_TIMEOUT });
    expect(parseArgs(["--lock-timeout", "500ms"])).toEqual({ kind: "run", lockTimeout: "500ms" });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
  });

  it("refuses a missing, zero or malformed duration and unknown arguments", () => {
    for (const argv of [["--lock-timeout"], ["--lock-timeout", "0"], ["--lock-timeout", "3 s"], ["--lock-timeout", "-1s"], ["x"]]) {
      expect(parseArgs(argv).kind).toBe("usage_error");
    }
  });
});

describe("migrate-deploy main", () => {
  it("applies nothing when nothing is pending, under the lock timeout it was given", async () => {
    const t = io();
    expect(await main(["--lock-timeout", "2500ms"], source, t.io)).toBe(EXIT.ok);
    expect(t.out[0]).toBe("lock_timeout for this session: 2500ms");
    expect(t.out[1]).toMatch(/^no pending migrations \(\d+ applied in total\)$/);
    expect(t.err).toEqual([]);
  });

  it("runs the migration in the session that has the lock timeout", async () => {
    const t = io();
    let seen: string | undefined;
    const migrate = async (client: Client) => {
      seen = (await client.query<{ v: string }>("SELECT current_setting('lock_timeout') AS v")).rows[0].v;
    };
    expect(await main([], source, t.io, { migrate })).toBe(EXIT.ok);
    expect(seen).toBe("3s");
  });

  it("gives up waiting for a lock after the lock timeout, and retries", async () => {
    const lock = await holdMigrationLock();
    const t = io();
    const sleep = vi.fn(async () => {
      if (sleep.mock.calls.length === 2) await lock.release();
    });
    const migrate = vi.fn(async () => {});
    const started = Date.now();
    expect(await main(["--lock-timeout", "200ms"], source, t.io, { ...fast, sleep, migrate, attempts: 3 })).toBe(EXIT.ok);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(t.err).toEqual([
      expect.stringMatching(/^attempt 1 of 3 gave up, a lock was not granted within lock_timeout: 55P03 .*; nothing was applied; retrying in 0s$/),
      expect.stringMatching(/^attempt 2 of 3 gave up, /),
    ]);
  });

  it("fails after the last attempt", async () => {
    await holdMigrationLock();
    const t = io();
    const migrate = vi.fn(async () => {});
    expect(await main(["--lock-timeout", "100ms"], source, t.io, { ...fast, migrate, attempts: 2 })).toBe(EXIT.failed);
    expect(migrate).not.toHaveBeenCalled();
    expect(t.err.at(-2)).toMatch(/^error: migration failed \(attempt 2 of 2\): 55P03 /);
    expect(t.err.at(-1)).toBe("nothing was applied (all pending migrations run in one transaction); run it again");
  });

  it("does not retry other database errors, and prints the server's message", async () => {
    const t = io();
    const migrate = vi.fn(async (client: Client) => {
      await client.query("SELECT * FROM table_that_does_not_exist");
    });
    expect(await main([], source, t.io, { ...fast, migrate })).toBe(EXIT.failed);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(t.err).toEqual([
      'error: migration failed (attempt 1 of 3): 42P01 relation "table_that_does_not_exist" does not exist',
    ]);
  });

  it("is a usage error without DATABASE_URL or with a remote one and no CA, never echoing the URL", async () => {
    let t = io();
    expect(await main([], {}, t.io)).toBe(EXIT.usage);
    expect(t.err).toEqual(["error: DATABASE_URL is not set"]);

    t = io();
    expect(await main([], { DATABASE_URL: "postgres://u:hunter2@db.example.com/x" }, t.io)).toBe(EXIT.usage);
    expect(t.err.join("\n")).toContain("DATABASE_CA_CERT: is required");
    expect(t.err.join("\n")).not.toMatch(/hunter2|example/);
  });

  it("prints only the code of a client-side failure", async () => {
    const t = io();
    expect(await main([], { DATABASE_URL: "postgres://u:hunter2@127.0.0.1:1/x" }, t.io)).toBe(EXIT.failed);
    expect(t.err).toEqual(["error: migration failed (attempt 1 of 3): ECONNREFUSED"]);
  });
});

describe("describeFailure", () => {
  it("withholds messages of errors that are not from Postgres", () => {
    expect(describeFailure(new Error("connect to db.example.com failed"))).not.toContain("example");
    expect(describeFailure(Object.assign(new Error("x"), { code: "ENOTFOUND" }))).toBe("ENOTFOUND");
  });
});
