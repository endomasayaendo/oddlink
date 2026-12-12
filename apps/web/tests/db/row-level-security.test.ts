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

  it("lets the owner read and write but shows a non-owner role nothing", async () => {
    const tables = (await publicTables()).map((t) => t.name);
    // A throwaway role, granted what Supabase grants anon on public tables. CREATE ROLE is
    // transactional, so the rollback below removes the role, its grants and the rows together.
    const role = quoteIdent(`oddlink_rls_probe_${randomBytes(6).toString("hex")}`);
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

        for (const table of tables) {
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

    for (const table of tables) expect(ownerCounts[table], table).toBeGreaterThan(0);
    expect(probeCounts).toEqual(Object.fromEntries(tables.map((t) => [t, 0])));
    expect(deleted).toBe(0);
    // 42501: new row violates row-level security policy.
    expect(insertError).toMatchObject({ cause: { code: "42501" } });

    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'oddlink_rls_probe_%'`);
    expect(rows[0].n).toBe(0);
  });
});
