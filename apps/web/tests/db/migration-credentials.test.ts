import type { Server } from "node:net";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCaCert } from "@/lib/db/ca-cert";
import { drizzleKitCredentials, MigrationCredentialsError, migrationCredentials } from "@/lib/db/migration-credentials";
import { clientConfig } from "@/scripts/migrate-deploy/main";
import { startFakePostgres } from "./fake-postgres";
import { createTlsFixtures, type TlsFixtures } from "./tls-fixtures";

const PASSWORD = "s3cr3t/pa55%word";
const ENCODED_PASSWORD = encodeURIComponent(PASSWORD);
const REMOTE = `postgres://postgres.ref:${ENCODED_PASSWORD}@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`;

let fixtures: TlsFixtures;
const servers: Server[] = [];

beforeAll(() => {
  fixtures = createTlsFixtures();
});

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MigrationCredentialsError);
    return (error as Error).message;
  }
  throw new Error("expected an error");
}

describe("migrationCredentials", () => {
  it("leaves an unset DATABASE_URL to drizzle-kit (generate needs no database)", () => {
    expect(migrationCredentials({})).toEqual({ url: undefined });
    expect(migrationCredentials({ DATABASE_URL: "" })).toEqual({ url: undefined });
  });

  it("passes a local URL through unchanged when no CA is set", () => {
    const local = "postgres://postgres:postgres@localhost:5432/oddlink?options=-c%20search_path%3Dx";
    expect(migrationCredentials({ DATABASE_URL: local })).toEqual({ url: local });
    expect(migrationCredentials({ DATABASE_URL: local, DATABASE_CA_CERT: "" })).toEqual({ url: local });
    expect(migrationCredentials({ DATABASE_URL: "postgres://u@127.0.0.1/x" })).toEqual({
      url: "postgres://u@127.0.0.1/x",
    });
  });

  it("refuses a database on another machine without a CA, without echoing the URL", () => {
    const message = messageOf(() => migrationCredentials({ DATABASE_URL: REMOTE }));
    expect(message).toContain("DATABASE_CA_CERT: is required when DATABASE_URL points to a database on another machine");
    expect(message).not.toContain(ENCODED_PASSWORD);
    expect(message).not.toContain("supabase");
  });

  it("refuses TLS query parameters, with or without a CA", () => {
    for (const query of ["sslmode=verify-full&sslrootcert=/ca.pem", "sslmode=disable", "ssl=true"]) {
      for (const ca of [undefined, fixtures.caPem]) {
        const message = messageOf(() =>
          migrationCredentials({ DATABASE_URL: `${REMOTE}?${query}`, DATABASE_CA_CERT: ca }),
        );
        expect(message).toContain("must not set TLS options in the query string");
        expect(message).not.toContain(ENCODED_PASSWORD);
      }
    }
  });

  it("refuses a URL that is not a postgres URL", () => {
    expect(messageOf(() => migrationCredentials({ DATABASE_URL: `mysql://u:${PASSWORD}@h/db` }))).toBe(
      "Invalid environment variables for database migrations:\n- DATABASE_URL: must start with postgres:// or postgresql://",
    );
  });

  it("splits the URL and requires verified TLS when a CA is set", () => {
    expect(migrationCredentials({ DATABASE_URL: REMOTE, DATABASE_CA_CERT: fixtures.caPem })).toEqual({
      host: "aws-0-ap-northeast-1.pooler.supabase.com",
      port: 5432,
      user: "postgres.ref",
      password: PASSWORD,
      database: "postgres",
      ssl: { ca: fixtures.caPem, rejectUnauthorized: true },
    });
  });

  it("reads the CA the way the app does (base64 or one-line PEM)", () => {
    const expected = (parseCaCert(fixtures.caPem) as { pem: string }).pem;
    for (const ca of [Buffer.from(fixtures.caPem).toString("base64"), fixtures.caPem.replace(/\n/g, "\\n")]) {
      const credentials = migrationCredentials({ DATABASE_URL: REMOTE, DATABASE_CA_CERT: ca });
      expect("ssl" in credentials && credentials.ssl).toEqual({ ca: expected, rejectUnauthorized: true });
    }
  });

  it("defaults the port, keeps IPv6 hosts and leaves out a missing user or password", () => {
    expect(
      migrationCredentials({ DATABASE_URL: "postgresql://[2001:db8::1]/oddlink", DATABASE_CA_CERT: fixtures.caPem }),
    ).toEqual({
      host: "2001:db8::1",
      port: 5432,
      database: "oddlink",
      ssl: { ca: fixtures.caPem, rejectUnauthorized: true },
    });
  });

  it("reads an unencoded @ in the password the way node-postgres does (the last @ ends the user info)", () => {
    expect(
      migrationCredentials({ DATABASE_URL: "postgres://app:p@ss@db.example.com/oddlink", DATABASE_CA_CERT: fixtures.caPem }),
    ).toEqual({
      host: "db.example.com",
      port: 5432,
      user: "app",
      password: "p@ss",
      database: "oddlink",
      ssl: { ca: fixtures.caPem, rejectUnauthorized: true },
    });
    // Without a CA the host check sees the same host, and refuses it as remote.
    expect(messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://app:p@ss@db.example.com/oddlink" }))).toContain(
      "DATABASE_CA_CERT: is required",
    );
    expect(migrationCredentials({ DATABASE_URL: "postgres://app:p@ss@localhost/oddlink" })).toEqual({
      url: "postgres://app:p@ss@localhost/oddlink",
    });
  });

  it("percent-decodes the host, as the local-host check and node-postgres do", () => {
    const credentials = migrationCredentials({
      DATABASE_URL: "postgres://app:pw@db%2Eexample%2Ecom:6543/oddlink",
      DATABASE_CA_CERT: fixtures.caPem,
    });
    expect(credentials).toMatchObject({ host: "db.example.com", port: 6543 });
    // An encoded local name is local to every reader, so it passes without a CA ...
    const local = "postgres://app:pw@local%68ost/oddlink";
    expect(migrationCredentials({ DATABASE_URL: local })).toEqual({ url: local });
    // ... and an encoded remote name is remote to every reader.
    expect(messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://app:pw@db%2Eexample%2Ecom/oddlink" }))).toContain(
      "DATABASE_CA_CERT: is required",
    );
  });

  it("refuses a host that is bad percent-encoding or a Unix socket when a CA is set", () => {
    expect(
      messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://u:p@db%E0%A4%A/x", DATABASE_CA_CERT: fixtures.caPem })),
    ).toContain("DATABASE_URL: the host is not valid percent-encoding");
    expect(
      messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://u:p@%2Ftmp/x", DATABASE_CA_CERT: fixtures.caPem })),
    ).toContain("DATABASE_URL: must name a TCP host, not a Unix socket");
  });

  it("refuses a bad CA, naming the problem only", () => {
    expect(messageOf(() => migrationCredentials({ DATABASE_URL: REMOTE, DATABASE_CA_CERT: "not a cert" }))).toContain(
      "- DATABASE_CA_CERT: must be a PEM certificate",
    );
  });

  it("refuses query parameters with a CA, since drizzle-kit would drop them", () => {
    const message = messageOf(() =>
      migrationCredentials({ DATABASE_URL: `${REMOTE}?options=-c%20lock_timeout%3D3s`, DATABASE_CA_CERT: fixtures.caPem }),
    );
    expect(message).toContain("must not have query parameters when DATABASE_CA_CERT is set (found: options)");
    expect(message).not.toContain("lock_timeout");
  });

  it("requires a host and a database name with a CA", () => {
    expect(
      messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://u:p@db.example.com", DATABASE_CA_CERT: fixtures.caPem })),
    ).toContain("DATABASE_URL: must name a database");
    expect(
      messageOf(() => migrationCredentials({ DATABASE_URL: "postgres://u:p@db.example.com/%E0%A4%A", DATABASE_CA_CERT: fixtures.caPem })),
    ).toContain("DATABASE_URL: the database name is not valid percent-encoding");
  });
});

describe("drizzleKitCredentials", () => {
  const remoteWithoutCa = { DATABASE_URL: REMOTE };

  it("skips the checks for commands that never connect", () => {
    for (const command of ["generate", "check", "up", "drop", "export"]) {
      expect(drizzleKitCredentials(["node", "drizzle-kit", command], remoteWithoutCa)).toEqual({ url: "" });
    }
  });

  it("checks every other command, including an unknown one or none", () => {
    for (const argv of [
      ["node", "drizzle-kit", "migrate"],
      ["node", "drizzle-kit", "push"],
      ["node", "drizzle-kit", "pull"],
      ["node", "drizzle-kit", "introspect"],
      ["node", "drizzle-kit", "studio"],
      ["node", "drizzle-kit", "--config", "drizzle.config.ts", "generate"],
      ["node", "drizzle-kit"],
      [],
    ]) {
      expect(messageOf(() => drizzleKitCredentials(argv, remoteWithoutCa))).toContain("DATABASE_CA_CERT: is required");
    }
    expect(drizzleKitCredentials(["node", "drizzle-kit", "migrate"], { DATABASE_URL: "postgres://u@localhost/x" })).toEqual({
      url: "postgres://u@localhost/x",
    });
  });
});

// The same settings drizzle-kit gets, given to node-postgres the way drizzle-kit and
// scripts/migrate-deploy do: the handshake must verify the certificate chain and the host name.
describe("migration connection TLS", () => {
  async function connectWith(cert: { cert: string; key: string }, ca: string) {
    const fake = await startFakePostgres(cert);
    servers.push(fake.server);
    const credentials = migrationCredentials({
      DATABASE_URL: `postgres://app:pw@localhost:${fake.port}/oddlink`,
      DATABASE_CA_CERT: ca,
    });
    const client = new Client(clientConfig(credentials));
    const error = await client.connect().then(
      () => undefined,
      (err: Error & { code?: string }) => err,
    );
    await client.end().catch(() => {});
    return { error, seen: fake.seen };
  }

  it("completes the handshake when the server chains to the CA and matches the host", async () => {
    const { error, seen } = await connectWith(fixtures.localhost, fixtures.caPem);
    expect(error?.message).toContain("startup received over TLS");
    expect(seen).toEqual([{ sslRequested: true, startupOverTls: true }]);
  });

  it("refuses a server certificate from another CA", async () => {
    const { error, seen } = await connectWith(fixtures.localhost, fixtures.otherCaPem);
    expect(error?.code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/);
    expect(seen[0]?.startupOverTls).toBeUndefined();
  });

  it("refuses a certificate whose name does not match the host", async () => {
    const { error, seen } = await connectWith(fixtures.wrongName, fixtures.caPem);
    expect(error?.code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
    expect(seen[0]?.startupOverTls).toBeUndefined();
  });

  it("connects a local URL without TLS, even if PGSSLMODE asks for it", async () => {
    const fake = await startFakePostgres(fixtures.localhost);
    servers.push(fake.server);
    const previous = process.env.PGSSLMODE;
    process.env.PGSSLMODE = "require";
    try {
      const client = new Client(clientConfig(migrationCredentials({ DATABASE_URL: `postgres://app:pw@127.0.0.1:${fake.port}/oddlink` })));
      await expect(client.connect()).rejects.toThrow("startup received in plaintext");
      await client.end().catch(() => {});
    } finally {
      if (previous === undefined) delete process.env.PGSSLMODE;
      else process.env.PGSSLMODE = previous;
    }
    expect(fake.seen).toEqual([{ sslRequested: false, startupOverTls: false }]);
  });
});
