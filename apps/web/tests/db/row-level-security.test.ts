import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql, type SQL } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { errorCode } from "@/lib/db/error-code";
import { assertConnectedToTestDatabase } from "../utils/reset-db";

// Every table in `public` has Row Level Security on, not forced, and policies only for oddlink_app,
// the role the app connects through (as a login role that is a member of it). Migration
// 0008_app_role creates the role and its GRANTs; the policies are declared in lib/db/schema.ts.
// A role that is neither oddlink_app (nor a member of it) nor the owner, such as Supabase's anon /
// authenticated through the Data API, sees and changes nothing. Migrations and operator commands
// run as the table owner, which bypasses RLS as long as it is not FORCEd.
// The privileges checked are the effective ones, PUBLIC's included. The last describe block runs
// the migration's check of an existing oddlink_app against throwaway roles.
// tests/db/app-role.test.ts runs the app's own code as a member of oddlink_app.

const APP_ROLE = "oddlink_app";

type AppPolicy = "read_write" | "read";

/**
 * What oddlink_app may do on each table in `public`. A new table must be added here, with the
 * privileges its migration GRANTs and the policy its pgTable declares (appReadWrite() or
 * appReadOnly() in lib/db/schema.ts); until then the first test fails and names it. Only what the
 * app's statements need: rows of url_mappings are never deleted (tombstones), log rows are never
 * updated, and the word tables are read-only.
 */
const APP_ROLE_TABLES: Record<string, { privileges: string[]; policy: AppPolicy }> = {
  url_mappings: { privileges: ["INSERT", "SELECT", "UPDATE"], policy: "read_write" },
  access_log: { privileges: ["DELETE", "INSERT", "SELECT"], policy: "read_write" },
  daily_access_counts: { privileges: ["DELETE", "INSERT", "SELECT", "UPDATE"], policy: "read_write" },
  rate_limits: { privileges: ["INSERT", "SELECT", "UPDATE"], policy: "read_write" },
  adjectives: { privileges: ["SELECT"], policy: "read" },
  nouns: { privileges: ["SELECT"], policy: "read" },
  verbs: { privileges: ["SELECT"], policy: "read" },
  adverbs: { privileges: ["SELECT"], policy: "read" },
};

/**
 * Sequences oddlink_app draws ids from when it inserts (bigserial). Every other one gets nothing. A
 * table above with INSERT whose column default draws from a sequence not listed here fails the
 * first test, since without USAGE every insert of the app would fail.
 */
const APP_ROLE_SEQUENCES: Record<string, string[]> = {
  url_mappings_id_seq: ["USAGE"],
  access_log_id_seq: ["USAGE"],
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = { execute: typeof db.execute };
type TableRls = { name: string; rls: boolean; forced: boolean };
type PolicyRow = {
  table: string;
  name: string;
  permissive: string;
  roles: string[];
  cmd: string;
  qual: string | null;
  withCheck: string | null;
};

const EXPECTED_POLICIES: Record<AppPolicy, Omit<PolicyRow, "table">> = {
  read_write: { name: "oddlink_app_read_write", permissive: "PERMISSIVE", roles: [APP_ROLE], cmd: "ALL", qual: "true", withCheck: "true" },
  read: { name: "oddlink_app_read", permissive: "PERMISSIVE", roles: [APP_ROLE], cmd: "SELECT", qual: "true", withCheck: null },
};

async function publicTables(exec: Executor = db): Promise<TableRls[]> {
  const { rows } = await exec.execute<TableRls>(sql`
    SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `);
  return rows;
}

const sorted = (values: string[]) => [...values].sort();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Privileges a relation can have. MAINTAIN exists from Postgres 17 (CI), not on 16. */
const RELATION_PRIVILEGES = ["DELETE", "INSERT", "REFERENCES", "SELECT", "TRIGGER", "TRUNCATE", "UPDATE"];
const SEQUENCE_PRIVILEGES = ["SELECT", "UPDATE", "USAGE"];

/**
 * Everything wrong with RLS and oddlink_app's privileges and policies in this database, one line
 * each; empty when every table in `public` matches APP_ROLE_TABLES and nothing else grants the
 * role anything.
 *
 * Privileges are the effective ones (has_table_privilege and friends), so a GRANT to PUBLIC, or one
 * on a single column, counts as much as a GRANT to oddlink_app. oddlink_app is a member of no role
 * (the migration refuses one that is), so nothing else can reach it. Not checked: CONNECT and
 * TEMPORARY on the database, which Postgres grants to PUBLIC by default (the login needs CONNECT;
 * temporary tables belong to the session that creates them), and EXECUTE on functions, which
 * PUBLIC also has by default and which runs with the caller's rights unless SECURITY DEFINER.
 */
async function appRoleProblems(exec: Executor = db): Promise<string[]> {
  const problems: string[] = [];
  const tables = await publicTables(exec);

  const { rows: version } = await exec.execute<{ num: number }>(sql`SELECT current_setting('server_version_num')::int AS num`);
  const relationPrivileges = [...RELATION_PRIVILEGES, ...(version[0].num >= 170000 ? ["MAINTAIN"] : [])];

  // SELECT, INSERT, UPDATE and REFERENCES can also be granted on single columns, which
  // has_any_column_privilege counts (it is true for a table-level grant too).
  const { rows: relationGrants } = await exec.execute<{ name: string; kind: string; privileges: string[] }>(sql`
    SELECT c.relname AS name, c.relkind::text AS kind,
      ARRAY(
        SELECT p FROM unnest(string_to_array(CASE WHEN c.relkind = 'S' THEN ${SEQUENCE_PRIVILEGES.join(",")} ELSE ${relationPrivileges.join(",")} END, ',')) p
        WHERE CASE
          WHEN c.relkind = 'S' THEN has_sequence_privilege(${APP_ROLE}::name, c.oid, p)
          WHEN p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') THEN has_any_column_privilege(${APP_ROLE}::name, c.oid, p)
          ELSE has_table_privilege(${APP_ROLE}::name, c.oid, p)
        END
        ORDER BY p
      ) AS privileges
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
    ORDER BY c.relname
  `);
  const grantsOf = new Map(relationGrants.map((r) => [r.name, r.privileges]));

  const { rows: policies } = await exec.execute<PolicyRow>(sql`
    SELECT tablename AS "table", policyname AS name, permissive, roles::text[] AS roles, cmd, qual, with_check AS "withCheck"
    FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname
  `);

  // Sequences that a column default of a table in public draws from (serial and bigserial columns,
  // or an explicit nextval default). Inserting through such a default needs USAGE on the sequence;
  // an identity column does not (Postgres skips the check for it).
  const { rows: defaultSequences } = await exec.execute<{ table: string; sequence: string }>(sql`
    SELECT DISTINCT t.relname AS "table", s.relname AS sequence
    FROM pg_attrdef ad
    JOIN pg_depend d ON d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid AND d.refclassid = 'pg_class'::regclass
    JOIN pg_class s ON s.oid = d.refobjid AND s.relkind = 'S'
    JOIN pg_class t ON t.oid = ad.adrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
    ORDER BY 1, 2
  `);

  for (const table of tables) {
    // RLS off: the table was created without .enableRLS() in lib/db/schema.ts (or by raw SQL).
    if (!table.rls) problems.push(`${table.name}: row level security is off`);
    // FORCE would apply RLS to the owner too, so migrations and operator commands would see only
    // what the policies allow the owner, which is nothing.
    if (table.forced) problems.push(`${table.name}: row level security is forced`);

    const expected = APP_ROLE_TABLES[table.name];
    const actualPolicies = policies
      .filter((p) => p.table === table.name)
      .map(({ name, permissive, roles, cmd, qual, withCheck }) => ({ name, permissive, roles, cmd, qual, withCheck }));
    const actualPrivileges = grantsOf.get(table.name) ?? [];
    if (!expected) {
      problems.push(
        `${table.name}: not in APP_ROLE_TABLES; GRANT oddlink_app what the app needs in its migration, declare its policy in lib/db/schema.ts and list it there (oddlink_app has [${actualPrivileges}], ${actualPolicies.length} policies)`,
      );
      continue;
    }
    if (!same(actualPrivileges, sorted(expected.privileges))) {
      problems.push(`${table.name}: oddlink_app has [${actualPrivileges}], expected [${sorted(expected.privileges)}]`);
    }
    const expectedPolicy = EXPECTED_POLICIES[expected.policy];
    if (!same(actualPolicies, [expectedPolicy])) {
      problems.push(`${table.name}: policies ${JSON.stringify(actualPolicies)}, expected only ${JSON.stringify(expectedPolicy)}`);
    }
    // Without USAGE on such a sequence every insert of the app fails, so a table the app inserts
    // into must have its sequences listed (and so granted, by the check of sequences below).
    if (expected.privileges.includes("INSERT")) {
      for (const { sequence } of defaultSequences.filter((d) => d.table === table.name)) {
        if (!APP_ROLE_SEQUENCES[sequence]?.includes("USAGE")) {
          problems.push(
            `${table.name}: a column default draws from ${sequence}; GRANT oddlink_app USAGE on it in the migration and list it in APP_ROLE_SEQUENCES`,
          );
        }
      }
    }
  }
  for (const name of Object.keys(APP_ROLE_TABLES)) {
    if (!tables.some((t) => t.name === name)) problems.push(`${name}: listed in APP_ROLE_TABLES but not a table in public`);
  }
  for (const name of Object.keys(APP_ROLE_SEQUENCES)) {
    if (!relationGrants.some((r) => r.name === name && r.kind === "S")) {
      problems.push(`${name}: listed in APP_ROLE_SEQUENCES but not a sequence in public`);
    }
  }

  // Sequences, views and the like: only the listed sequences get anything.
  for (const relation of relationGrants) {
    if (relation.kind === "r" || relation.kind === "p") continue;
    const expected = sorted(relation.kind === "S" ? (APP_ROLE_SEQUENCES[relation.name] ?? []) : []);
    if (!same(relation.privileges, expected)) {
      problems.push(`${relation.name} (relkind ${relation.kind}): oddlink_app has [${relation.privileges}], expected [${expected}]`);
    }
  }

  // USAGE on public and CREATE nowhere: with CREATE on a schema the role could add objects, such as
  // a function that shadows one an operator command calls.
  const { rows: schemas } = await exec.execute<{ name: string; usage: boolean; create: boolean }>(sql`
    SELECT nspname AS name, has_schema_privilege(${APP_ROLE}::name, oid, 'USAGE') AS usage,
      has_schema_privilege(${APP_ROLE}::name, oid, 'CREATE') AS create
    FROM pg_namespace ORDER BY nspname
  `);
  if (!schemas.find((s) => s.name === "public")?.usage) problems.push("schema public: oddlink_app lacks USAGE");
  for (const schema of schemas) {
    if (schema.create) problems.push(`schema ${schema.name}: oddlink_app has CREATE`);
  }

  const { rows: database } = await exec.execute<{ name: string; create: boolean }>(sql`
    SELECT current_database() AS name, has_database_privilege(${APP_ROLE}::name, current_database(), 'CREATE') AS create
  `);
  if (database[0].create) problems.push(`database ${database[0].name}: oddlink_app has CREATE`);

  // Every object that names the role, through a GRANT (on a column, function, type, other schema,
  // default privileges, ...) or a policy, in this database or among the shared objects (dbid 0:
  // databases, tablespaces). Anything beyond the tables, sequences and policies above and the
  // schema is unexpected.
  const expectedObjects = new Set([
    "schema public",
    ...Object.keys(APP_ROLE_TABLES).map((t) => `table ${t}`),
    ...Object.keys(APP_ROLE_SEQUENCES).map((s) => `sequence ${s}`),
    ...Object.entries(APP_ROLE_TABLES).map(([t, { policy }]) => `policy ${EXPECTED_POLICIES[policy].name} on table ${t}`),
  ]);
  const { rows: dependents } = await exec.execute<{ object: string }>(sql`
    SELECT pg_describe_object(d.classid, d.objid, d.objsubid) AS object
    FROM pg_shdepend d
    WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = ${APP_ROLE}::regrole
      AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
    ORDER BY 1
  `);
  for (const { object } of dependents) {
    if (!expectedObjects.has(object)) problems.push(`oddlink_app is granted or named by ${object}`);
  }
  return problems;
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

class Rollback extends Error {}

/** Runs `body` in a transaction that is always rolled back. */
async function inRolledBackTransaction(body: (tx: Tx) => Promise<void>) {
  await db
    .transaction(async (tx) => {
      await body(tx);
      throw new Rollback();
    })
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

async function roleCount(roleName: string): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ${roleName}`);
  return rows[0].n;
}

beforeAll(assertConnectedToTestDatabase);

describe("row level security", () => {
  it("is enabled and not forced on every table in public, with exactly the expected privileges and policies for oddlink_app", async () => {
    const tables = await publicTables();
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(Object.keys(APP_ROLE_TABLES)));
    expect(await appRoleProblems()).toEqual([]);
  });

  it("flags a table without grants or policy, a lost or extra policy, extra grants (PUBLIC's included) and an ungranted sequence", async () => {
    let problems: string[] = [];
    await inRolledBackTransaction(async (tx) => {
      const { rows } = await tx.execute<{ name: string }>(sql`SELECT current_database() AS name`);
      await tx.execute(sql`CREATE TABLE public.rls_new_feature (id bigserial PRIMARY KEY)`);
      await tx.execute(sql`ALTER TABLE public.rls_new_feature ENABLE ROW LEVEL SECURITY`);
      await tx.execute(sql`DROP POLICY oddlink_app_read ON nouns`);
      await tx.execute(sql`GRANT INSERT ON adverbs TO oddlink_app`);
      await tx.execute(sql`CREATE POLICY rls_extra ON verbs FOR SELECT TO PUBLIC USING (true)`);
      await tx.execute(sql`GRANT UPDATE (word) ON adjectives TO oddlink_app`);
      // Grants to PUBLIC reach oddlink_app without naming it.
      await tx.execute(sql`GRANT DELETE ON verbs TO PUBLIC`);
      await tx.execute(sql`GRANT SELECT ON SEQUENCE url_mappings_id_seq TO PUBLIC`);
      await tx.execute(sql`GRANT CREATE ON SCHEMA public TO PUBLIC`);
      // A shared object (dbid 0 in pg_shdepend).
      await tx.execute(sql.raw(`GRANT CREATE ON DATABASE ${quoteIdent(rows[0].name)} TO oddlink_app`));
      // A table the app inserts into, drawing its ids from a sequence nobody granted.
      await tx.execute(sql`CREATE SEQUENCE public.rls_unlisted_seq`);
      await tx.execute(sql`ALTER TABLE access_log ALTER COLUMN id SET DEFAULT nextval('public.rls_unlisted_seq')`);
      problems = await appRoleProblems(tx);
    });
    expect(problems).toEqual([
      "access_log: a column default draws from rls_unlisted_seq; GRANT oddlink_app USAGE on it in the migration and list it in APP_ROLE_SEQUENCES",
      "adjectives: oddlink_app has [SELECT,UPDATE], expected [SELECT]",
      "adverbs: oddlink_app has [INSERT,SELECT], expected [SELECT]",
      expect.stringMatching(/^nouns: policies \[\], expected only /),
      expect.stringMatching(/^rls_new_feature: not in APP_ROLE_TABLES; .* \(oddlink_app has \[\], 0 policies\)$/),
      "verbs: oddlink_app has [DELETE,SELECT], expected [SELECT]",
      expect.stringMatching(/^verbs: policies .*rls_extra.*, expected only /),
      "url_mappings_id_seq (relkind S): oddlink_app has [SELECT,USAGE], expected [USAGE]",
      "schema public: oddlink_app has CREATE",
      expect.stringMatching(/^database \S+: oddlink_app has CREATE$/),
      "oddlink_app is granted or named by column word of table adjectives",
      expect.stringMatching(/^oddlink_app is granted or named by database \S+$/),
    ]);
    // All of it went with the rollback.
    expect(await appRoleProblems()).toEqual([]);
  });

  it("makes oddlink_app a role that cannot log in, bypass RLS or use other roles' privileges", async () => {
    const { rows } = await db.execute(sql`
      SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
        (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
      FROM pg_roles r WHERE rolname = ${APP_ROLE}
    `);
    expect(rows).toEqual([
      {
        rolcanlogin: false,
        rolsuper: false,
        rolinherit: true,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
        member_of: 0,
      },
    ]);
  });

  it("lets a member of oddlink_app read and write the app's rows but not write the word tables, delete links or change the schema", async () => {
    // The login role the app uses in production is such a member (README, "Database connection").
    const roleName = `oddlink_rls_member_${randomBytes(6).toString("hex")}`;
    const role = quoteIdent(roleName);
    const counts: Record<string, number> = {};
    const refusals: Record<string, { code: string | undefined; message: string }> = {};
    let inserted = 0;

    // Each attempt in a savepoint, so a refusal does not abort the transaction.
    const attempt = async (tx: Tx, label: string, statement: SQL) => {
      await tx
        .transaction(async (sp) => {
          await sp.execute(statement);
        })
        .catch((error: unknown) => {
          const cause = (error as { cause?: { message?: string } }).cause;
          refusals[label] = { code: errorCode(error), message: cause?.message ?? String(error) };
        });
    };

    await inRolledBackTransaction(async (tx) => {
      await tx.execute(sql`INSERT INTO url_mappings (short_code, original_url) VALUES ('rls-member-link', 'https://example.com/')`);
      await tx.execute(sql.raw(`CREATE ROLE ${role} NOLOGIN IN ROLE ${APP_ROLE}`));
      await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));

      for (const table of ["url_mappings", "adjectives"]) {
        const { rows } = await tx.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`));
        counts[table] = rows[0].n;
      }
      const insert = await tx.execute(
        sql`INSERT INTO rate_limits (scope, key, window_start, count) VALUES ('rls', 'member', pg_catalog.now(), 1)`,
      );
      inserted = insert.rowCount ?? 0;

      await attempt(tx, "insert word", sql`INSERT INTO adjectives (word) VALUES ('rlsprobe')`);
      await attempt(tx, "update word", sql`UPDATE nouns SET is_active = false`);
      await attempt(tx, "delete word", sql`DELETE FROM verbs`);
      await attempt(tx, "delete link", sql`DELETE FROM url_mappings`);
      await attempt(tx, "update log", sql`UPDATE access_log SET accessed_at = accessed_at`);
      await attempt(tx, "truncate", sql`TRUNCATE rate_limits`);
      await attempt(tx, "disable rls", sql`ALTER TABLE url_mappings DISABLE ROW LEVEL SECURITY`);
      await attempt(tx, "create table", sql`CREATE TABLE public.rls_member_table (id int)`);
    });

    expect(counts.url_mappings).toBeGreaterThan(0);
    expect(counts.adjectives).toBeGreaterThan(0);
    expect(inserted).toBe(1);
    // Refused by privileges (42501 without a row-level security message), not merely filtered by RLS.
    expect(Object.keys(refusals)).toEqual([
      "insert word",
      "update word",
      "delete word",
      "delete link",
      "update log",
      "truncate",
      "disable rls",
      "create table",
    ]);
    for (const [label, refusal] of Object.entries(refusals)) {
      expect(refusal, label).toEqual({ code: "42501", message: expect.not.stringMatching(/row-level security/) });
    }
    expect(await roleCount(roleName)).toBe(0);
  });

  it("lets the superuser/owner read and write but shows a probe role nothing", async () => {
    const tables = (await publicTables()).map((t) => t.name);
    // The tables this test inserts into, plus a word table the migrations seed. Other tables may be
    // empty (for example, future auth tables), so only these must show rows to the owner.
    const seeded = ["access_log", "rate_limits", "url_mappings", "adjectives"];
    // Locally and in CI the tests connect as a superuser, which bypasses RLS whether or not it owns
    // the tables; the last test covers a plain owner. The probe is a throwaway role granted the DML
    // the Data API can issue on public tables, and not a member of oddlink_app, so no policy
    // applies to it. CREATE ROLE is transactional, so the rollback removes the role, its grants and
    // the rows together.
    const roleName = `oddlink_rls_probe_${randomBytes(6).toString("hex")}`;
    const role = quoteIdent(roleName);
    const ownerCounts: Record<string, number> = {};
    const probeCounts: Record<string, number> = {};
    let deleted = -1;
    let insertError: unknown;

    await inRolledBackTransaction(async (tx) => {
      await tx.execute(sql`
        WITH link AS (
          INSERT INTO url_mappings (short_code, original_url) VALUES ('rls-probe-link', 'https://example.com/') RETURNING id
        )
        INSERT INTO access_log (url_mapping_id) SELECT id FROM link
      `);
      await tx.execute(sql`INSERT INTO rate_limits (scope, key, window_start, count) VALUES ('rls', 'probe', now(), 1)`);
      await tx.execute(sql.raw(`CREATE ROLE ${role} NOLOGIN`));
      await tx.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO ${role}`));
      await tx.execute(sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`));

      for (const table of seeded) {
        const { rows } = await tx.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`));
        ownerCounts[table] = rows[0].n;
      }

      await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
      for (const table of tables) {
        const { rows } = await tx.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM ${quoteIdent(table)}`));
        probeCounts[table] = rows[0].n;
      }
      deleted = (await tx.execute(sql`DELETE FROM adjectives`)).rowCount ?? -1;
      // Last, because a failed statement aborts the transaction.
      await tx
        .execute(sql`INSERT INTO rate_limits (scope, key, window_start, count) VALUES ('rls', 'probe-2', pg_catalog.now(), 1)`)
        .catch((error: unknown) => {
          insertError = error;
        });
    });

    expect(tables).toEqual(expect.arrayContaining(seeded));
    for (const table of seeded) expect(ownerCounts[table], table).toBeGreaterThan(0);
    expect(probeCounts).toEqual(Object.fromEntries(tables.map((t) => [t, 0])));
    expect(deleted).toBe(0);
    // 42501 is also plain "permission denied", so check that RLS is what refused the row.
    expect(insertError).toMatchObject({
      cause: { code: "42501", message: expect.stringMatching(/row-level security/) },
    });
    expect(await roleCount(roleName)).toBe(0);
  });

  it("lets a non-superuser owner read its own table with RLS enabled and not forced", async () => {
    // What migrations and operator commands rely on with a non-superuser owner (Supabase's
    // `postgres`): owning a table bypasses its RLS.
    const roleName = `oddlink_rls_owner_${randomBytes(6).toString("hex")}`;
    const role = quoteIdent(roleName);
    let privileges: { rolsuper: boolean; rolbypassrls: boolean } | undefined;
    let count = -1;

    await inRolledBackTransaction(async (tx) => {
      await tx.execute(sql.raw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`));
      await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
      privileges = (
        await tx.execute<{ rolsuper: boolean; rolbypassrls: boolean }>(
          sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
        )
      ).rows[0];
      await tx.execute(sql`CREATE TEMP TABLE rls_owner_probe (id int) ON COMMIT DROP`);
      await tx.execute(sql`ALTER TABLE rls_owner_probe ENABLE ROW LEVEL SECURITY`);
      await tx.execute(sql`INSERT INTO rls_owner_probe VALUES (1), (2)`);
      count = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM rls_owner_probe`)).rows[0].n;
    });

    expect(privileges).toEqual({ rolsuper: false, rolbypassrls: false });
    expect(count).toBe(2);
    expect(await roleCount(roleName)).toBe(0);
  });
});

/**
 * The DO block of migration 0008_app_role that creates oddlink_app or checks the existing one, with
 * the role's name replaced, so it can run against throwaway roles instead of the real, cluster-wide
 * oddlink_app.
 */
function roleCheckFor(roleName: string): string {
  const migration = readFileSync(new URL("../../drizzle/0008_app_role.sql", import.meta.url), "utf8");
  const blocks = migration
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.startsWith("DO $$"));
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toContain("'oddlink_app'");
  return blocks[0].replaceAll("oddlink_app", roleName);
}

describe("the migration's check of an existing oddlink_app", () => {
  type Outcome = { error?: string; role?: Record<string, unknown> };

  /** Runs `setup`, then the role block for `roleName`, in a transaction that is rolled back. */
  async function runRoleCheck(roleName: string, setup: string[] = []): Promise<Outcome> {
    const outcome: Outcome = {};
    await inRolledBackTransaction(async (tx) => {
      for (const statement of setup) await tx.execute(sql.raw(statement));
      try {
        await tx.execute(sql.raw(roleCheckFor(roleName)));
      } catch (error) {
        const cause = (error as { cause?: { message?: string } }).cause;
        outcome.error = cause?.message ?? String(error);
        return;
      }
      const { rows } = await tx.execute(sql`
        SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
        FROM pg_roles WHERE rolname = ${roleName}
      `);
      outcome.role = rows[0];
    });
    expect(await roleCount(roleName)).toBe(0);
    return outcome;
  }

  const newName = () => `oddlink_rls_guard_${randomBytes(6).toString("hex")}`;

  it("creates the role when it is missing, and accepts it as created, with a login member", async () => {
    const created = await runRoleCheck(newName());
    expect(created).toEqual({
      role: {
        rolcanlogin: false,
        rolsuper: false,
        rolinherit: true,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    });

    const name = newName();
    const existing = await runRoleCheck(name, [
      `CREATE ROLE ${name} NOLOGIN`,
      `CREATE ROLE ${name}_login LOGIN IN ROLE ${name}`,
    ]);
    expect(existing.error).toBeUndefined();
    expect(existing.role).toMatchObject({ rolcanlogin: false, rolsuper: false });
  });

  it.each(["SUPERUSER", "BYPASSRLS", "CREATEROLE", "CREATEDB", "REPLICATION", "LOGIN"])(
    "refuses an existing role with %s",
    async (attribute) => {
      const name = newName();
      const { error } = await runRoleCheck(name, [`CREATE ROLE ${name} ${attribute}`]);
      expect(error).toBe(
        `role ${name} already exists with ${attribute}; it must be NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS (the app logs in as a separate member role). Remove those attributes with ALTER ROLE, or drop the role, then migrate again`,
      );
    },
  );

  it("names every forbidden attribute at once", async () => {
    const name = newName();
    const { error } = await runRoleCheck(name, [`CREATE ROLE ${name} LOGIN CREATEDB CREATEROLE`]);
    expect(error).toMatch(new RegExp(`^role ${name} already exists with CREATEDB, CREATEROLE, LOGIN; `));
  });

  it("refuses an existing role that is a member of another role, such as the tables' owner", async () => {
    const name = newName();
    const { rows } = await db.execute<{ owner: string }>(sql`SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'url_mappings'`);
    const { error } = await runRoleCheck(name, [
      `CREATE ROLE ${name}_other NOLOGIN`,
      `CREATE ROLE ${name} NOLOGIN IN ROLE ${quoteIdent(rows[0].owner)}, ${name}_other`,
    ]);
    expect(error).toBe(
      `role ${name} already exists and is a member of ${[rows[0].owner, `${name}_other`].sort().join(", ")}; it must be a member of no role, or it would use their privileges (a member of a table's owner can alter the table and turn its row level security off). REVOKE those memberships, or drop the role, then migrate again`,
    );
  });
});
