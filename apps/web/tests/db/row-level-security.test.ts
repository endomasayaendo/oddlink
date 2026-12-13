import { randomBytes } from "node:crypto";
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

/** Sequences oddlink_app draws ids from when it inserts (bigserial). Every other one gets nothing. */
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

/**
 * Everything wrong with RLS and oddlink_app's privileges and policies in this database, one line
 * each; empty when every table in `public` matches APP_ROLE_TABLES and nothing else grants the
 * role anything.
 */
async function appRoleProblems(exec: Executor = db): Promise<string[]> {
  const problems: string[] = [];
  const tables = await publicTables(exec);

  const { rows: relationGrants } = await exec.execute<{ name: string; kind: string; privileges: string[] }>(sql`
    SELECT c.relname AS name, c.relkind::text AS kind,
      coalesce(
        (SELECT array_agg(a.privilege_type::text ORDER BY a.privilege_type) FROM aclexplode(c.relacl) a
         WHERE a.grantee = ${APP_ROLE}::regrole),
        '{}'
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
  }
  for (const name of Object.keys(APP_ROLE_TABLES)) {
    if (!tables.some((t) => t.name === name)) problems.push(`${name}: listed in APP_ROLE_TABLES but not a table in public`);
  }

  // Sequences, views and the like: only the listed sequences get anything.
  for (const relation of relationGrants) {
    if (relation.kind === "r" || relation.kind === "p") continue;
    const expected = sorted(relation.kind === "S" ? (APP_ROLE_SEQUENCES[relation.name] ?? []) : []);
    if (!same(relation.privileges, expected)) {
      problems.push(`${relation.name} (relkind ${relation.kind}): oddlink_app has [${relation.privileges}], expected [${expected}]`);
    }
  }

  const { rows: schemaGrants } = await exec.execute<{ privilege: string }>(sql`
    SELECT a.privilege_type AS privilege FROM pg_namespace n, aclexplode(n.nspacl) a
    WHERE n.nspname = 'public' AND a.grantee = ${APP_ROLE}::regrole
  `);
  if (!same(schemaGrants.map((g) => g.privilege), ["USAGE"])) {
    problems.push(`schema public: oddlink_app has [${schemaGrants.map((g) => g.privilege)}], expected [USAGE]`);
  }

  // Every object in this database that names the role, through a GRANT (on a column, function,
  // type, other schema, default privileges, ...) or a policy. Anything beyond the tables,
  // sequences and policies above and the schema is unexpected.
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
      AND d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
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

  it("flags a table without grants or policy, a lost or extra policy and an extra grant", async () => {
    let problems: string[] = [];
    await inRolledBackTransaction(async (tx) => {
      await tx.execute(sql`CREATE TABLE public.rls_new_feature (id bigserial PRIMARY KEY)`);
      await tx.execute(sql`ALTER TABLE public.rls_new_feature ENABLE ROW LEVEL SECURITY`);
      await tx.execute(sql`DROP POLICY oddlink_app_read ON nouns`);
      await tx.execute(sql`GRANT INSERT ON adverbs TO oddlink_app`);
      await tx.execute(sql`CREATE POLICY rls_extra ON verbs FOR SELECT TO PUBLIC USING (true)`);
      await tx.execute(sql`GRANT UPDATE (word) ON adjectives TO oddlink_app`);
      problems = await appRoleProblems(tx);
    });
    expect(problems).toEqual([
      "adverbs: oddlink_app has [INSERT,SELECT], expected [SELECT]",
      expect.stringMatching(/^nouns: policies \[\], expected only /),
      expect.stringMatching(/^rls_new_feature: not in APP_ROLE_TABLES; .* \(oddlink_app has \[\], 0 policies\)$/),
      expect.stringMatching(/^verbs: policies .*rls_extra.*, expected only /),
      "oddlink_app is granted or named by column word of table adjectives",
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
