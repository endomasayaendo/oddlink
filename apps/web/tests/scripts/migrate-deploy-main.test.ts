import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCK_TIMEOUT,
  DEFAULT_STATEMENT_TIMEOUT,
  describeFailure,
  EXIT,
  IDLE_IN_TRANSACTION_TIMEOUT,
  main,
  MIGRATION_LOCK_KEY,
  type MigrateDeps,
  parseArgs,
  resetSession,
} from "@/scripts/migrate-deploy/main";
import { assertConnectedToTestDatabase } from "../utils/reset-db";

// Runs against the test database, which global setup has already migrated: the real migrator then
// finds nothing pending. Table lock waits are produced by another session that holds a lock on
// url_mappings; tests/scripts/migrate-deploy-real-migrator.test.ts runs the real migrator against
// pending migrations in a scratch database.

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

async function connect() {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  holders.push(client);
  return client;
}

/** Another session that holds the command's advisory lock until `release` is called. */
async function holdMigrationLock() {
  const client = await connect();
  await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
  return { release: () => client.query("SELECT pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK_KEY]) };
}

/** Another session whose open transaction holds url_mappings (ACCESS SHARE) until `release`. */
async function holdTableLock() {
  const client = await connect();
  await client.query("BEGIN");
  await client.query("SELECT 1 FROM url_mappings LIMIT 1");
  return { release: () => client.query("COMMIT") };
}

/** A "migration" that needs ACCESS EXCLUSIVE on url_mappings, in a transaction, like DDL would. */
async function lockUrlMappings(client: Client) {
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE url_mappings IN ACCESS EXCLUSIVE MODE");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function timeouts(client: Client) {
  const { rows } = await client.query<{ lock: string; statement: string; idle: string }>(
    "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle",
  );
  return rows[0];
}

/** A fake clock for the advisory lock wait: sleeping advances it. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const fast: Partial<MigrateDeps> = { sleep: async () => {}, retryDelayMs: 0 };

describe("parseArgs", () => {
  it("defaults both timeouts and accepts positive durations", () => {
    expect(parseArgs([])).toEqual({
      kind: "run",
      lockTimeout: DEFAULT_LOCK_TIMEOUT,
      statementTimeout: DEFAULT_STATEMENT_TIMEOUT,
      codesOnly: false,
    });
    expect(parseArgs(["--lock-timeout", "500ms", "--statement-timeout", "2h", "--codes-only"])).toEqual({
      kind: "run",
      lockTimeout: "500ms",
      statementTimeout: "2h",
      codesOnly: true,
    });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
  });

  it("refuses a missing, zero or malformed duration and unknown arguments", () => {
    for (const argv of [
      ["--lock-timeout"],
      ["--lock-timeout", "0"],
      ["--lock-timeout", "3 s"],
      ["--lock-timeout", "-1s"],
      ["--statement-timeout"],
      ["--statement-timeout", "0"],
      ["--statement-timeout", "15 min"],
      ["x"],
    ]) {
      expect(parseArgs(argv).kind).toBe("usage_error");
    }
  });
});

describe("migrate-deploy main", () => {
  it("applies nothing when nothing is pending, under the timeouts it was given", async () => {
    const t = io();
    expect(await main(["--lock-timeout", "2500ms", "--statement-timeout", "10min"], source, t.io)).toBe(EXIT.ok);
    expect(t.out[0]).toBe(
      "session settings: lock_timeout=2500ms, statement_timeout=10min, idle_in_transaction_session_timeout=1min",
    );
    expect(t.out[1]).toMatch(/^no pending migrations \(\d+ applied in total\)$/);
    expect(t.err).toEqual([]);
  });

  it("runs the migration in a session whose own settings override defaults given at connection time", async () => {
    // A startup option stands in for a role or database default (ALTER ROLE ... SET): both are
    // session defaults, and a session-level SET overrides either.
    const url = new URL(DATABASE_URL);
    url.searchParams.set("options", "-c statement_timeout=1s -c lock_timeout=1h -c idle_in_transaction_session_timeout=0");
    const t = io();
    let seen: { lock: string; statement: string } | undefined;
    const migrate = async (client: Client) => {
      seen = await timeouts(client);
    };
    expect(await main([], { DATABASE_URL: url.toString() }, t.io, { migrate })).toBe(EXIT.ok);
    expect(seen).toEqual({ lock: "3s", statement: "15min", idle: IDLE_IN_TRANSACTION_TIMEOUT });
  });

  it("gives up waiting for a table lock after the lock timeout, and retries", async () => {
    const lock = await holdTableLock();
    const t = io();
    const sleep = vi.fn(async () => {
      if (sleep.mock.calls.length === 2) await lock.release();
    });
    const migrate = vi.fn(lockUrlMappings);
    const started = Date.now();
    expect(await main(["--lock-timeout", "200ms"], source, t.io, { ...fast, sleep, migrate, attempts: 3 })).toBe(EXIT.ok);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(migrate).toHaveBeenCalledTimes(3);
    expect(t.err).toEqual([
      expect.stringMatching(/^attempt 1 of 3 gave up, a lock was not granted within lock_timeout: 55P03 .*; nothing was applied; retrying in 0s$/),
      expect.stringMatching(/^attempt 2 of 3 gave up, /),
    ]);
  });

  it("fails after the last attempt", async () => {
    await holdTableLock();
    const t = io();
    const migrate = vi.fn(lockUrlMappings);
    expect(await main(["--lock-timeout", "100ms"], source, t.io, { ...fast, migrate, attempts: 2 })).toBe(EXIT.failed);
    expect(migrate).toHaveBeenCalledTimes(2);
    expect(t.err.at(-2)).toMatch(/^error: migration failed \(attempt 2 of 2\): 55P03 /);
    expect(t.err.at(-1)).toBe("nothing was applied (all pending migrations run in one transaction); run it again");
  });

  it("waits a bounded time for another run's migration lock, and says so distinctly", async () => {
    await holdMigrationLock();
    const t = io();
    const migrate = vi.fn(async () => {});
    const c = clock();
    const sleep = vi.fn(c.sleep);
    const deps = { migrate, ...c, sleep, migrationLockWaitMs: 3_000, migrationLockPollMs: 1_000, retryDelayMs: 0 };
    expect(await main(["--lock-timeout", "100ms"], source, t.io, deps)).toBe(EXIT.failed);
    expect(migrate).not.toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(t.err).toEqual([
      "error: another migration run holds the migration lock (waited 3s); nothing was applied. Run it again once that run has finished",
    ]);
  });

  it("goes ahead once the other run releases the migration lock", async () => {
    const lock = await holdMigrationLock();
    const t = io();
    const migrate = vi.fn(async () => {});
    let polls = 0;
    const sleep = async () => {
      if (++polls === 2) await lock.release();
    };
    expect(await main([], source, t.io, { migrate, sleep, migrationLockWaitMs: 60_000, migrationLockPollMs: 1 })).toBe(
      EXIT.ok,
    );
    expect(polls).toBe(2);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(t.err).toEqual([]);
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

  it("prints only SQLSTATEs with --codes-only, in retries and in the final error", async () => {
    let t = io();
    const missing = async (client: Client) => {
      await client.query("SELECT * FROM table_that_does_not_exist");
    };
    expect(await main(["--codes-only"], source, t.io, { ...fast, migrate: missing })).toBe(EXIT.failed);
    expect(t.err).toEqual(["error: migration failed (attempt 1 of 3): 42P01"]);

    await holdTableLock();
    t = io();
    expect(
      await main(["--codes-only", "--lock-timeout", "100ms"], source, t.io, { ...fast, migrate: lockUrlMappings, attempts: 2 }),
    ).toBe(EXIT.failed);
    expect(t.err).toEqual([
      "attempt 1 of 2 gave up, a lock was not granted within lock_timeout: 55P03; nothing was applied; retrying in 0s",
      "error: migration failed (attempt 2 of 2): 55P03",
      "nothing was applied (all pending migrations run in one transaction); run it again",
    ]);
    expect(t.err.join("\n")).not.toContain("url_mappings");
  });

  it("releases the migration lock and resets the timeouts before disconnecting, after success or failure", async () => {
    for (const fail of [false, true]) {
      const statements: string[] = [];
      const migrate = async (client: Client) => {
        const query = client.query.bind(client) as (text: string, ...rest: unknown[]) => Promise<unknown>;
        // Records what the command sends after the migration.
        (client as unknown as { query: typeof query }).query = (text: string, ...rest: unknown[]) => {
          statements.push(text);
          return query(text, ...rest);
        };
        if (fail) throw Object.assign(new Error("boom"), { code: "XX000" });
      };
      const t = io();
      expect(await main([], source, t.io, { ...fast, migrate })).toBe(fail ? EXIT.failed : EXIT.ok);
      expect(statements.slice(-4)).toEqual([
        "SELECT pg_advisory_unlock_all()",
        "RESET lock_timeout",
        "RESET statement_timeout",
        "RESET idle_in_transaction_session_timeout",
      ]);
    }
  });

  it("reports the migration's failure even when the connection is already gone for the cleanup", async () => {
    const t = io();
    const migrate = async (client: Client) => {
      await client.query("SELECT pg_terminate_backend(pg_backend_pid())");
    };
    expect(await main(["--codes-only"], source, t.io, { ...fast, migrate })).toBe(EXIT.failed);
    expect(t.err).toEqual(["error: migration failed (attempt 1 of 3): 57P01"]);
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

describe("resetSession", () => {
  it("releases every advisory lock the session holds and resets the timeouts to the session defaults", async () => {
    const client = await connect();
    const observer = await connect();
    const defaults = await timeouts(observer);
    await client.query("SET lock_timeout = '7s'");
    await client.query("SET statement_timeout = '7min'");
    await client.query("SET idle_in_transaction_session_timeout = '7h'");
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
    const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const advisoryLocks = async () =>
      (
        await observer.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = $1",
          [pid],
        )
      ).rows[0].n;
    expect(await advisoryLocks()).toBe(1);
    expect(await timeouts(client)).toEqual({ lock: "7s", statement: "7min", idle: "7h" });

    await resetSession(client);

    expect(await advisoryLocks()).toBe(0);
    expect(await timeouts(client)).toEqual(defaults);
  });
});

describe("describeFailure", () => {
  it("withholds messages of errors that are not from Postgres", () => {
    expect(describeFailure(new Error("connect to db.example.com failed"))).not.toContain("example");
    expect(describeFailure(Object.assign(new Error("x"), { code: "ENOTFOUND" }))).toBe("ENOTFOUND");
    expect(describeFailure(Object.assign(new Error("x"), { code: "ENOTFOUND" }), true)).toBe("ENOTFOUND");
  });
});
