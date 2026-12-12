import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { assertConnectedToTestDatabase } from "../utils/reset-db";

// Every table in `public` has Row Level Security on and no policies, so a role that does not bypass
// RLS (Supabase's anon / authenticated through the Data API) sees and changes nothing. The app
// connects as the table owner, which bypasses RLS as long as it is not FORCEd.

type TableRls = { name: string; rls: boolean; forced: boolean; policies: number };

async function publicTables(): Promise<TableRls[]> {
  const { rows } = await db.execute<TableRls>(sql`
    SELECT c.relname AS name,
           c.relrowsecurity AS rls,
           c.relforcerowsecurity AS forced,
           (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `);
  return rows;
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

class Rollback extends Error {}

beforeAll(assertConnectedToTestDatabase);

describe("row level security", () => {
  it("is enabled, not forced and without policies on every table in public", async () => {
    const tables = await publicTables();
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(["access_log", "adjectives", "adverbs", "nouns", "rate_limits", "url_mappings", "verbs"]),
    );
    // A table listed here was created without .enableRLS() in lib/db/schema.ts (or by raw SQL).
    expect(tables.filter((t) => !t.rls).map((t) => t.name)).toEqual([]);
    // FORCE would apply RLS to the owner too, and with no policies the app could not read anything.
    expect(tables.filter((t) => t.forced).map((t) => t.name)).toEqual([]);
    expect(tables.filter((t) => t.policies > 0).map((t) => t.name)).toEqual([]);
  });

  it("lets the superuser/owner read and write but shows a probe role nothing", async () => {
    const tables = (await publicTables()).map((t) => t.name);
    // The tables this test inserts into, plus a word table the migrations seed. Other tables may be
    // empty (for example, future auth tables), so only these must show rows to the owner.
    const seeded = ["access_log", "rate_limits", "url_mappings", "adjectives"];
    // Locally and in CI the app connects as a superuser, which bypasses RLS whether or not it owns
    // the tables; the next test covers a plain owner. The probe is a throwaway role granted the DML
    // the Data API can issue on public tables. CREATE ROLE is transactional, so the rollback below
    // removes the role, its grants and the rows together.
    const roleName = `oddlink_rls_probe_${randomBytes(6).toString("hex")}`;
    const role = quoteIdent(roleName);
    const ownerCounts: Record<string, number> = {};
    const probeCounts: Record<string, number> = {};
    let deleted = -1;
    let insertError: unknown;

    await db
      .transaction(async (tx) => {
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
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(tables).toEqual(expect.arrayContaining(seeded));
    for (const table of seeded) expect(ownerCounts[table], table).toBeGreaterThan(0);
    expect(probeCounts).toEqual(Object.fromEntries(tables.map((t) => [t, 0])));
    expect(deleted).toBe(0);
    // 42501 is also plain "permission denied", so check that RLS is what refused the row.
    expect(insertError).toMatchObject({
      cause: { code: "42501", message: expect.stringMatching(/row-level security/) },
    });

    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ${roleName}`);
    expect(rows[0].n).toBe(0);
  });

  it("lets a non-superuser owner read its own table with RLS enabled and not forced", async () => {
    // What the app relies on in production with a dedicated role: owning a table bypasses its RLS.
    const roleName = `oddlink_rls_owner_${randomBytes(6).toString("hex")}`;
    const role = quoteIdent(roleName);
    let privileges: { rolsuper: boolean; rolbypassrls: boolean } | undefined;
    let count = -1;

    await db
      .transaction(async (tx) => {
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
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(privileges).toEqual({ rolsuper: false, rolbypassrls: false });
    expect(count).toBe(2);

    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = ${roleName}`);
    expect(rows[0].n).toBe(0);
  });
});
