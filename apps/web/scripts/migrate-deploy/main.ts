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
// - A lock timeout and a statement timeout, set with SET in the migration's own session (so they
//   override any default for the role or database), and an idle-in-transaction timeout, so a run
//   that stalls inside its transaction (holding every lock it has taken) is ended by the server. Every pending migration is applied in one
//   transaction, and a DDL statement that waits for a lock (0006 takes ACCESS EXCLUSIVE on every
//   table) makes every redirect that touches the table queue behind it. A startup parameter
//   (PGOPTIONS) is not enough: poolers may drop it, and the session pooler is the URL to use here.
// - Retries when the lock timeout (or a deadlock) ends the attempt. The transaction rolls back whole,
//   so an attempt either applies every pending migration or none.
// - A session advisory lock, so two runs never apply the same migrations at once (drizzle reads the
//   last applied migration before its transaction starts). It is taken with pg_try_advisory_lock in
//   a bounded loop, so "another run is migrating" reads differently from a table lock timeout.
// - A clean session at the end: through a pooler the server session may outlive this connection, so
//   the advisory lock and the timeouts are released and reset before disconnecting.
// - A readable failure. drizzle-kit migrate exits 1 without printing the database error. With
//   --codes-only (used in CI, whose logs are public) only the SQLSTATE is printed, never the
//   server's message, which can quote data or object names.

export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const USAGE =
  "usage: migrate-deploy [--lock-timeout <duration, e.g. 3s>] [--statement-timeout <duration, e.g. 15min>] [--codes-only]";
export const DEFAULT_LOCK_TIMEOUT = "3s";
export const DEFAULT_STATEMENT_TIMEOUT = "15min";
/**
 * idle_in_transaction_session_timeout for the migration's session. The migrator sends its statements
 * back to back, so a minute of silence inside the transaction means the client is stuck, and the
 * locks it holds would otherwise block redirects until the connection dies. Written as Postgres
 * prints it.
 */
export const IDLE_IN_TRANSACTION_TIMEOUT = "1min";
/** Arbitrary, fixed key for the advisory lock: only runs of this command take it. */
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
  /** How long to wait for another run's advisory lock, and how often to ask for it meanwhile. */
  migrationLockWaitMs: number;
  migrationLockPollMs: number;
  /** The clock for the advisory lock wait (milliseconds). */
  now: () => number;
};

/** drizzle-orm's migrator (the one drizzle-kit migrate runs) over `folder`, on the given client. */
export function migrateFolder(folder: string): MigrateDeps["migrate"] {
  return (client) => drizzleMigrate(drizzle(client), { migrationsFolder: folder });
}

const defaultDeps: MigrateDeps = {
  migrate: migrateFolder(MIGRATIONS_FOLDER),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts: 3,
  retryDelayMs: 15_000,
  migrationLockWaitMs: 60_000,
  migrationLockPollMs: 2_000,
  now: Date.now,
};

/** Another run holds the advisory lock for longer than `migrationLockWaitMs`. */
export class MigrationLockBusyError extends Error {
  constructor(readonly waitedMs: number) {
    super("another migration run holds the migration lock");
    this.name = "MigrationLockBusyError";
  }
}

type RunArgs = { kind: "run"; lockTimeout: string; statementTimeout: string; codesOnly: boolean };
type Args = RunArgs | { kind: "help" } | { kind: "usage_error"; message: string };

// A positive duration Postgres reads the same way; 0 would turn the timeout off.
const DURATION = /^[1-9][0-9]*(ms|s|min|h)?$/;

export function parseArgs(argv: readonly string[]): Args {
  const run: RunArgs = {
    kind: "run",
    lockTimeout: DEFAULT_LOCK_TIMEOUT,
    statementTimeout: DEFAULT_STATEMENT_TIMEOUT,
    codesOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--codes-only") {
      run.codesOnly = true;
      continue;
    }
    if (arg === "--lock-timeout" || arg === "--statement-timeout") {
      const value = argv[++i];
      if (value === undefined || !DURATION.test(value)) {
        return { kind: "usage_error", message: `${arg} needs a positive duration such as 3s, 3000ms or 15min` };
      }
      if (arg === "--lock-timeout") run.lockTimeout = value;
      else run.statementTimeout = value;
      continue;
    }
    return { kind: "usage_error", message: `unknown argument: ${arg}` };
  }
  return run;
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
 * Describes a failure without connection details: for a Postgres error its SQLSTATE and, unless
 * `codesOnly`, the server's message (server text, which never contains the connection string but can
 * quote object names or data); otherwise only a code such as ECONNREFUSED. pg's client-side errors
 * can name the host, so their messages are never printed.
 */
export function describeFailure(err: unknown, codesOnly = false): string {
  const dbError = databaseError(err);
  if (dbError) return codesOnly ? (dbError.code ?? "unknown") : `${dbError.code ?? "unknown"} ${dbError.message}`;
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

/**
 * Takes the session advisory lock, asking again every `migrationLockPollMs` until
 * `migrationLockWaitMs` has passed. pg_try_advisory_lock never waits, so lock_timeout plays no part.
 */
async function takeMigrationLock(client: Client, deps: MigrateDeps) {
  const started = deps.now();
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS locked", [
      MIGRATION_LOCK_KEY,
    ]);
    if (rows[0].locked) return;
    const waited = deps.now() - started;
    if (waited >= deps.migrationLockWaitMs) throw new MigrationLockBusyError(waited);
    await deps.sleep(Math.min(deps.migrationLockPollMs, deps.migrationLockWaitMs - waited));
  }
}

/**
 * Leaves the server session as it found it. Through a pooler (Supabase's session pooler) the server
 * session can be handed to the next client after this one disconnects, so the advisory lock and the
 * timeouts must not stay behind. Each step runs on its own and may fail (the connection may already
 * be gone, and then there is nothing left to reset).
 */
export async function resetSession(client: Client) {
  for (const statement of [
    "SELECT pg_advisory_unlock_all()",
    "RESET lock_timeout",
    "RESET statement_timeout",
    "RESET idle_in_transaction_session_timeout",
  ]) {
    try {
      await client.query(statement);
    } catch {
      // Nothing to do: the session is ending either way.
    }
  }
}

async function attempt(config: ClientConfig, args: RunArgs, io: MigrateIo, deps: MigrateDeps) {
  const client = new Client(config);
  // A connection Postgres ends (idle timeout, restart) emits `error`; the next query fails anyway.
  client.on("error", () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;
    // Session-level SET: it overrides a default set on the role or database (ALTER ROLE ... SET).
    await client.query(
      "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false), set_config('idle_in_transaction_session_timeout', $3, false)",
      [args.lockTimeout, args.statementTimeout, IDLE_IN_TRANSACTION_TIMEOUT],
    );
    const { rows } = await client.query<{ lock: string; statement: string; idle: string }>(
      "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle",
    );
    io.stdout(
      `session settings: lock_timeout=${rows[0].lock}, statement_timeout=${rows[0].statement}, idle_in_transaction_session_timeout=${rows[0].idle}`,
    );
    await takeMigrationLock(client, deps);
    const before = await appliedCount(client);
    await deps.migrate(client);
    const after = await appliedCount(client);
    io.stdout(
      after === before
        ? `no pending migrations (${after} applied in total)`
        : `applied ${after - before} migration(s) (${after} applied in total)`,
    );
  } finally {
    // A client that never connected would queue these queries forever.
    if (connected) await resetSession(client);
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
      await attempt(config, args, io, deps);
      return EXIT.ok;
    } catch (err) {
      if (err instanceof MigrationLockBusyError) {
        io.stderr(
          `error: another migration run holds the migration lock (waited ${Math.round(err.waitedMs / 1000)}s); nothing was applied. Run it again once that run has finished`,
        );
        return EXIT.failed;
      }
      const reason = RETRYABLE.get(errorCode(err) ?? "");
      const failure = describeFailure(err, args.codesOnly);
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
