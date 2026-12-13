import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as drizzleMigrate } from "drizzle-orm/node-postgres/migrator";
import { Client, type ClientConfig, DatabaseError } from "pg";
import { errorCode } from "@/lib/db/error-code";
import {
  type MigrationCredentials,
  MigrationCredentialsError,
  migrationCredentials,
} from "@/lib/db/migration-credentials";

// Applies pending migrations for a deployment (the GitHub Actions `deploy` job; see the README's
// "Migrations on deploy"). It runs the same migrator as `pnpm db:migrate` (drizzle-kit migrate uses
// drizzle-orm's, with the same folder and bookkeeping table) and the same connection rules
// (lib/db/migration-credentials.ts), and adds what an unattended run needs:
//
// - A lock timeout, set with SET in the migration's own session. Every pending migration is applied
//   in one transaction, and a DDL statement that waits for a lock (0006 takes ACCESS EXCLUSIVE on
//   every table) makes every redirect that touches the table queue behind it. A startup parameter
//   (PGOPTIONS) is not enough: poolers may drop it, and the session pooler is the URL to use here.
// - Retries when that timeout (or a deadlock) ends the attempt. The transaction rolls back whole, so
//   an attempt either applies every pending migration or none.
// - A session advisory lock, so two runs never apply the same migrations at once (drizzle reads the
//   last applied migration before its transaction starts).
// - A readable failure. drizzle-kit migrate exits 1 without printing the database error.

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const USAGE = "usage: migrate-deploy [--lock-timeout <duration, e.g. 3s>]";
export const DEFAULT_LOCK_TIMEOUT = "3s";
/** Arbitrary, fixed key for pg_advisory_lock: only runs of this command take it. */
export const MIGRATION_LOCK_KEY = "4807101101";
const MIGRATIONS_FOLDER = "./drizzle";

/** SQLSTATEs that end an attempt without applying anything and are worth another try. */
const RETRYABLE = new Map([
  ["55P03", "a lock was not granted within lock_timeout"],
  ["40P01", "deadlock detected"],
]);

export type MigrateIo = { stdout: (line: string) => void; stderr: (line: string) => void };

export type MigrateDeps = {
  /** Applies the pending migrations on `client`. */
  migrate: (client: Client) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  attempts: number;
  retryDelayMs: number;
};

const defaultDeps: MigrateDeps = {
  migrate: (client) => drizzleMigrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts: 3,
  retryDelayMs: 15_000,
};

type Args = { kind: "run"; lockTimeout: string } | { kind: "help" } | { kind: "usage_error"; message: string };

export function parseArgs(argv: readonly string[]): Args {
  let lockTimeout = DEFAULT_LOCK_TIMEOUT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--lock-timeout") {
      const value = argv[++i];
      // A positive duration Postgres reads the same way; 0 would turn the timeout off.
      if (value === undefined || !/^[1-9][0-9]*(ms|s|min)?$/.test(value)) {
        return { kind: "usage_error", message: "--lock-timeout needs a positive duration such as 3s or 3000ms" };
      }
      lockTimeout = value;
      continue;
    }
    return { kind: "usage_error", message: `unknown argument: ${arg}` };
  }
  return { kind: "run", lockTimeout };
}

/** node-postgres settings for the credentials drizzle.config.ts would use. */
export function clientConfig(credentials: MigrationCredentials): ClientConfig {
  const base = { connectionTimeoutMillis: 10_000, application_name: "oddlink-migrate" };
  // The URL form is only returned for a database on this machine, which takes plain TCP. `false`
  // keeps PGSSLMODE from changing that, as in lib/db/index.ts.
  if ("url" in credentials) return { ...base, connectionString: credentials.url, ssl: false };
  return { ...base, ...credentials };
}

/** The Postgres error behind `err`, if any: its code and the server's own message are safe to print. */
function databaseError(err: unknown): DatabaseError | undefined {
  let current = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    if (current instanceof DatabaseError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Describes a failure without connection details: for a Postgres error its SQLSTATE and message
 * (server text, which never contains the connection string), otherwise only a code such as
 * ECONNREFUSED. pg's client-side errors can name the host, so their messages are not printed.
 */
export function describeFailure(err: unknown): string {
  const dbError = databaseError(err);
  if (dbError) return `${dbError.code ?? "unknown"} ${dbError.message}`;
  return errorCode(err) ?? "unknown error (details withheld: they may contain connection details)";
}

async function appliedCount(client: Client): Promise<number> {
  const { rows } = await client.query<{ exists: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
  );
  if (!rows[0].exists) return 0;
  const result = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
  return result.rows[0].n;
}

async function attempt(config: ClientConfig, lockTimeout: string, io: MigrateIo, deps: MigrateDeps) {
  const client = new Client(config);
  // A connection Postgres ends (idle timeout, restart) emits `error`; the next query fails anyway.
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT set_config('lock_timeout', $1, false)", [lockTimeout]);
    const { rows } = await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value");
    io.stdout(`lock_timeout for this session: ${rows[0].value}`);
    // Waits for another run under the lock timeout above, like any other lock.
    await client.query("SELECT pg_advisory_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
    const before = await appliedCount(client);
    await deps.migrate(client);
    const after = await appliedCount(client);
    io.stdout(
      after === before
        ? `no pending migrations (${after} applied in total)`
        : `applied ${after - before} migration(s) (${after} applied in total)`,
    );
  } finally {
    // Ending the session also releases the advisory lock.
    await client.end().catch(() => {});
  }
}

export async function main(
  argv: readonly string[],
  source: Record<string, string | undefined>,
  io: MigrateIo,
  overrides: Partial<MigrateDeps> = {},
): Promise<ExitCode> {
  const deps = { ...defaultDeps, ...overrides };
  const args = parseArgs(argv);
  if (args.kind === "help") {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  if (args.kind === "usage_error") {
    io.stderr(`error: ${args.message}`);
    io.stderr(USAGE);
    return EXIT.usage;
  }
  if (!source.DATABASE_URL) {
    io.stderr("error: DATABASE_URL is not set");
    return EXIT.usage;
  }
  let config: ClientConfig;
  try {
    config = clientConfig(migrationCredentials(source));
  } catch (err) {
    if (!(err instanceof MigrationCredentialsError)) throw err;
    io.stderr(`error: ${err.message}`);
    return EXIT.usage;
  }

  for (let n = 1; ; n++) {
    try {
      await attempt(config, args.lockTimeout, io, deps);
      return EXIT.ok;
    } catch (err) {
      const reason = RETRYABLE.get(errorCode(err) ?? "");
      const failure = describeFailure(err);
      if (reason === undefined || n >= deps.attempts) {
        io.stderr(`error: migration failed (attempt ${n} of ${deps.attempts}): ${failure}`);
        if (reason !== undefined) {
          io.stderr("nothing was applied (all pending migrations run in one transaction); run it again");
        }
        return EXIT.failed;
      }
      io.stderr(
        `attempt ${n} of ${deps.attempts} gave up, ${reason}: ${failure}; nothing was applied; retrying in ${Math.round(deps.retryDelayMs / 1000)}s`,
      );
      await deps.sleep(deps.retryDelayMs);
    }
  }
}
