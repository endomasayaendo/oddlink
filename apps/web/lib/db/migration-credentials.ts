import type { ConnectionOptions } from "node:tls";
import { parseCaCert } from "./ca-cert";
import { databaseHost, isLocalDatabaseHost, tlsQueryParams } from "./connection-url";

// Connection settings for drizzle-kit (`pnpm db:migrate`, via drizzle.config.ts). Relative imports
// only: drizzle-kit loads this module through the config file.
//
// It follows the app's TLS rules (lib/db/index.ts, lib/env.ts): DATABASE_CA_CERT is the only TLS
// switch, a database on another machine is only reached over verified TLS, and TLS parameters in
// DATABASE_URL are refused. drizzle-kit hands `{ url }` to node-postgres as a bare connection string,
// with no way to add a CA, so with a CA the URL is split into the separate fields drizzle-kit also
// accepts, next to an `ssl` object.

type EnvSource = Record<string, string | undefined>;

export type MigrationCredentials =
  | { url: string }
  | {
      host: string;
      port: number;
      user?: string;
      password?: string;
      database: string;
      ssl: ConnectionOptions;
    };

const DEFAULT_PORT = 5432;

/** Thrown for unusable settings. The message names variables and parameters, never their values. */
export class MigrationCredentialsError extends Error {
  constructor(problem: string) {
    super(`Invalid environment variables for database migrations:\n- ${problem}`);
    this.name = "MigrationCredentialsError";
  }
}

// `decodeURIComponent` throws on a stray "%"; its error would not echo the value, but stay uniform.
function decoded(value: string, what: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new MigrationCredentialsError(`DATABASE_URL: ${what} is not valid percent-encoding`);
  }
}

/**
 * The `dbCredentials` for drizzle.config.ts.
 *
 * - DATABASE_URL unset: returned as is; `drizzle-kit migrate` then reports the missing URL itself.
 *   (Commands that need no database never get here: see `drizzleKitCredentials`.)
 * - DATABASE_CA_CERT unset: the URL as is, which must point to this machine (the local Docker
 *   Postgres takes plain TCP). node-postgres then reads PGSSLMODE as before.
 * - DATABASE_CA_CERT set: host, port, user, password and database from the URL, and
 *   `ssl: { ca, rejectUnauthorized: true }`: TLS is required, and the server certificate must chain
 *   to that CA and match the host name, like libpq `sslmode=verify-full`. The URL may then carry no
 *   query parameters, because drizzle-kit would drop them; session settings go in PGOPTIONS.
 */
export function migrationCredentials(source: EnvSource): MigrationCredentials {
  const raw = source.DATABASE_URL || undefined;
  if (raw === undefined) return { url: raw! };

  if (!/^postgres(ql)?:\/\//.test(raw)) {
    throw new MigrationCredentialsError("DATABASE_URL: must start with postgres:// or postgresql://");
  }
  const tlsParams = tlsQueryParams(raw);
  if (tlsParams.length > 0) {
    throw new MigrationCredentialsError(
      `DATABASE_URL: must not set TLS options in the query string (found: ${[...new Set(tlsParams)].join(", ")}); TLS is configured by DATABASE_CA_CERT`,
    );
  }

  const caRaw = source.DATABASE_CA_CERT || undefined;
  if (caRaw === undefined) {
    const host = databaseHost(raw);
    if (host === undefined || !isLocalDatabaseHost(host)) {
      throw new MigrationCredentialsError(
        "DATABASE_CA_CERT: is required when DATABASE_URL points to a database on another machine (DATABASE_CA_CERT is not set)",
      );
    }
    return { url: raw };
  }

  const ca = parseCaCert(caRaw);
  if (!ca.ok) throw new MigrationCredentialsError(`DATABASE_CA_CERT: ${ca.message}`);

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MigrationCredentialsError("DATABASE_URL: must be a valid connection URL");
  }
  const params = [...new Set(url.searchParams.keys())];
  if (params.length > 0) {
    throw new MigrationCredentialsError(
      `DATABASE_URL: must not have query parameters when DATABASE_CA_CERT is set (found: ${params.join(", ")}); drizzle-kit cannot pass them on. Put session settings in PGOPTIONS instead`,
    );
  }
  // Decoded like databaseHost() and node-postgres (pg-connection-string) do, so `db%2Eexample.com`
  // is the same host to all three.
  const host = decoded(url.hostname.replace(/^\[(.+)\]$/, "$1"), "the host");
  if (!host) throw new MigrationCredentialsError("DATABASE_URL: must name a host");
  // An encoded "/" would make node-postgres use a Unix socket, which takes no TLS.
  if (host.startsWith("/")) {
    throw new MigrationCredentialsError("DATABASE_URL: must name a TCP host, not a Unix socket, when DATABASE_CA_CERT is set");
  }
  const database = decoded(url.pathname.replace(/^\//, ""), "the database name");
  if (!database) throw new MigrationCredentialsError("DATABASE_URL: must name a database");
  const user = url.username ? decoded(url.username, "the user name") : undefined;
  const password = url.password ? decoded(url.password, "the password") : undefined;

  return {
    host,
    port: url.port ? Number(url.port) : DEFAULT_PORT,
    ...(user !== undefined && { user }),
    ...(password !== undefined && { password }),
    database,
    ssl: { ca: ca.pem, rejectUnauthorized: true },
  };
}

/**
 * drizzle-kit commands that never connect to a database: they only read `schema.ts` and the
 * migrations folder. For these, drizzle.config.ts skips the checks above, so that `drizzle-kit
 * generate` works whatever DATABASE_URL a developer's .env holds (a remote URL without its CA, say).
 */
const COMMANDS_WITHOUT_DATABASE = new Set(["generate", "check", "up", "drop", "export"]);

/**
 * The `dbCredentials` for drizzle.config.ts, given drizzle-kit's `process.argv` (node, the drizzle-kit
 * binary, then the command). Any other command, or a command not in the first position, gets
 * `migrationCredentials`, so an unknown case is still checked.
 *
 * Only argv[2] is looked at, on purpose: anything else (options before the command, a launcher that
 * adds its own arguments, a future drizzle-kit that parses differently) fails safe, because the
 * credentials are then checked as for `migrate`. The cost of a miss is a refused remote URL without a
 * CA, never an unchecked connection.
 */
export function drizzleKitCredentials(argv: readonly string[], source: EnvSource): MigrationCredentials {
  const command = argv[2];
  if (command !== undefined && COMMANDS_WITHOUT_DATABASE.has(command)) return { url: "" };
  return migrationCredentials(source);
}
