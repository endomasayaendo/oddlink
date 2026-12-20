import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTestDatabaseName } from "../utils/test-database";

// Runs the app's own database code as a member of oddlink_app, as the app does in production through
// its login role (README, "Database connection"): issuing, redirects, the preview, analytics, the
// rate limit and the operator commands' link control and rebuild. A GRANT or policy that one of
// these paths needs and lacks fails here rather than as a 503 in production; code paths not run
// here are not covered. What keeps a new table's privileges and policy decided is
// tests/db/row-level-security.test.ts, which checks the exact privileges of every table.
//
// The app's pool is created from DATABASE_URL when lib/db is first imported, so this file imports
// no app module statically: it creates a throwaway member role, points DATABASE_URL at it with the
// startup option `role` (the session starts as the test superuser and switches to the member at
// once, like SET ROLE, dropping the superuser's rights), and only then imports the app code. The
// first test checks that the pool really runs as that role. Fixtures and checks use their own
// connection as the owner. The member is created together with its grants, in one transaction, and
// dropped in afterAll; members left behind by a run that was killed are dropped at the start of
// the next run once they hold nothing (their database was dropped), never oddlink_app itself.

const MEMBER_PREFIX = "oddlink_app_test_";
const memberName = `${MEMBER_PREFIX}${randomBytes(6).toString("hex")}`;
const ownerUrl = process.env.DATABASE_URL!;

function asMember(url: string): string {
  const parsed = new URL(url);
  const options = parsed.searchParams.get("options");
  parsed.searchParams.set("options", `${options ? `${options} ` : ""}-c role=${memberName}`);
  return parsed.toString();
}

const loadApp = async () => ({
  ...(await import("@/lib/db")),
  ...(await import("@/lib/db/ping")),
  ...(await import("@/lib/links/issue-link")),
  ...(await import("@/lib/links/resolve-link")),
  ...(await import("@/lib/links/get-link-preview")),
  ...(await import("@/lib/links/link-control")),
  ...(await import("@/lib/analytics/get-analytics")),
  ...(await import("@/lib/analytics/daily-access-counts")),
  ...(await import("@/lib/rate-limit")),
  ...(await import("@/lib/db/error-code")),
});

let app: Awaited<ReturnType<typeof loadApp>>;
const owner = new Client({ connectionString: ownerUrl });

async function ownerCount(query: string, params: unknown[] = []): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(`SELECT (${query})::int AS n`, params);
  return rows[0].n;
}

/**
 * Best effort: drops members of a killed run whose database is gone. A member still in use (by a run
 * against another test database of the same cluster) holds its grants there, so DROP ROLE refuses
 * it (2BP01) and it is left alone; the name pattern never matches oddlink_app.
 */
async function dropStaleMembers() {
  const { rows } = await owner.query<{ name: string }>(
    "SELECT rolname AS name FROM pg_roles WHERE rolname ~ $1 ORDER BY rolname",
    [`^${MEMBER_PREFIX}[0-9a-f]{12}$`],
  );
  for (const { name } of rows) {
    await owner.query(`DROP ROLE "${name}"`).catch((error: unknown) => {
      const code = (error as { code?: string }).code;
      if (code !== "2BP01" && code !== "42704") throw error;
    });
  }
}

beforeAll(async () => {
  await owner.connect();
  const { rows } = await owner.query<{ name: string }>("SELECT current_database() AS name");
  assertTestDatabaseName(rows[0].name);
  await dropStaleMembers();
  await owner.query("BEGIN");
  await owner.query(`CREATE ROLE "${memberName}" NOLOGIN IN ROLE oddlink_app`);
  // The test clock (tests/utils/test-clock.ts) sits first on the search path; without these the
  // member would skip it and use the real clock while the fixtures use the test one.
  await owner.query(`GRANT USAGE ON SCHEMA test_clock TO "${memberName}"`);
  await owner.query(`GRANT SELECT ON test_clock.state TO "${memberName}"`);
  await owner.query("COMMIT");
  vi.stubEnv("DATABASE_URL", asMember(ownerUrl));
  app = await loadApp();
});

afterAll(async () => {
  try {
    if (app) {
      await app.db.$client.end();
      // A later file in the same worker must not reuse this pool (lib/db keeps it on globalThis).
      delete (globalThis as { pool?: unknown }).pool;
    }
    await owner.query("TRUNCATE url_mappings, access_log, daily_access_counts, rate_limits RESTART IDENTITY CASCADE");
    await owner.query("BEGIN");
    await owner.query(`DROP OWNED BY "${memberName}"`);
    await owner.query(`DROP ROLE "${memberName}"`);
    await owner.query("COMMIT");
  } finally {
    await owner.end();
  }
});

beforeEach(async () => {
  await owner.query("TRUNCATE url_mappings, access_log, daily_access_counts, rate_limits RESTART IDENTITY CASCADE");
});

const safe = async () => "safe" as const;

async function issue(url = "https://example.com/app-role", clientIp = "203.0.113.7"): Promise<string> {
  const result = await app.issueShortUrl(url, { clientIp, checkUrl: safe });
  if (!result.ok) throw new Error(`issue failed: ${result.status} ${result.message}`);
  return result.shortCode;
}

describe("the app as a member of oddlink_app", () => {
  it("connects as that member, without superuser rights", async () => {
    const { rows } = await app.db.$client.query<{ current: string; superuser: boolean; member: boolean }>(`
      SELECT current_user AS current,
        (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS superuser,
        pg_has_role(current_user, 'oddlink_app', 'USAGE') AS member
    `);
    expect(rows).toEqual([{ current: memberName, superuser: false, member: true }]);
    await expect(app.pingDatabase()).resolves.toBeUndefined();
  });

  it("issues links, reading the word tables and counting the rate limit", async () => {
    await issue();
    await issue("https://example.com/second");
    expect(await ownerCount("SELECT count(*) FROM url_mappings")).toBe(2);
    // Two hits from the same client: an insert, then the ON CONFLICT update of the same row.
    expect(await ownerCount("SELECT sum(count) FROM rate_limits WHERE scope = 'issue'")).toBe(2);
    expect(await ownerCount("SELECT count(*) FROM rate_limits")).toBe(1);

    const limit = { max: 1, windowSeconds: 3600 };
    expect(await app.consumeRateLimit("app-role", "k", limit)).toEqual({ allowed: true });
    expect(await app.consumeRateLimit("app-role", "k", limit)).toMatchObject({ allowed: false });
  });

  it("counts redirects, and reads a link without counting it for HEAD, the preview and analytics", async () => {
    const code = await issue();
    expect(await app.resolveShortCode(code)).toMatchObject({ originalUrl: "https://example.com/app-role" });
    expect(await app.resolveShortCode(code)).not.toBeNull();
    expect(await app.findActiveLink(code)).toMatchObject({ originalUrl: "https://example.com/app-role" });
    expect(await app.getLinkPreview(code)).toMatchObject({ state: "active", accessCount: 2 });
    const analytics = await app.getAnalytics(code);
    expect(analytics).toMatchObject({ state: "active", totalAccessCount: 2 });
    expect(analytics?.state === "active" && analytics.dailyAccess.map((d) => d.count)).toEqual([2]);

    expect(await ownerCount("SELECT access_count FROM url_mappings")).toBe(2);
    expect(await ownerCount("SELECT count(*) FROM access_log")).toBe(2);
    expect(await ownerCount("SELECT sum(count) FROM daily_access_counts")).toBe(2);
  });

  it("disables, enables, rebuilds the daily counts of and deletes a link", async () => {
    const operator = { actor: "operator" } as const;
    const code = await issue();
    await app.resolveShortCode(code);

    expect(await app.disableLink(code, operator)).toEqual({ ok: true, changed: true });
    expect(await app.resolveShortCode(code)).toBeNull();
    expect(await app.enableLink(code, operator)).toEqual({ ok: true, changed: true });
    await app.resolveShortCode(code);

    // Both steps: FOR KEY SHARE, then FOR NO KEY UPDATE, each deleting and inserting daily rows.
    await owner.query("DELETE FROM daily_access_counts");
    expect(await app.rebuildDailyAccessCounts()).toEqual({ links: 1, days: 1, clicks: 2, skipped: [] });
    expect(await ownerCount("SELECT sum(count) FROM daily_access_counts")).toBe(2);

    // The tombstone (FOR UPDATE), then the logs in batches under an advisory lock, then the daily counts.
    expect(await app.deleteLink(code, operator)).toEqual({ ok: true, changed: true });
    expect(await ownerCount("SELECT count(*) FROM access_log")).toBe(0);
    expect(await ownerCount("SELECT count(*) FROM daily_access_counts")).toBe(0);
    expect(await ownerCount("SELECT count(*) FROM url_mappings WHERE deleted_at IS NOT NULL AND original_url IS NULL")).toBe(1);
    expect(await app.getAnalytics(code)).toEqual({ state: "deleted", shortCode: code });
  });

  it("is refused what the app never does: deleting links, writing words, truncating", async () => {
    await issue();
    const refused = async (statement: string) =>
      app.db.$client.query(statement).then(
        () => "allowed",
        (error: unknown) => app.errorCode(error),
      );
    expect(await refused("DELETE FROM url_mappings")).toBe("42501");
    expect(await refused("INSERT INTO adjectives (word) VALUES ('approle')")).toBe("42501");
    expect(await refused("UPDATE access_log SET accessed_at = accessed_at")).toBe("42501");
    expect(await refused("TRUNCATE rate_limits")).toBe("42501");
    expect(await ownerCount("SELECT count(*) FROM url_mappings")).toBe(1);
  });
});
