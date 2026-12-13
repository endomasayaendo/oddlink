import { sql } from "drizzle-orm";
import { bigint, bigserial, boolean, check, date, index, integer, pgEnum, pgTable, primaryKey, text, timestamp, varchar } from "drizzle-orm/pg-core";

/** Column length of url_mappings.short_code; issuing regenerates phrases longer than this. */
export const SHORT_CODE_MAX_LENGTH = 255;

/**
 * Longest word allowed in the word tables. The longest pattern (C) is 5 words + "with" + 5 hyphens,
 * so 5w + 9 <= SHORT_CODE_MAX_LENGTH gives w <= 49 and every phrase fits in short_code.
 */
export const WORD_MAX_LENGTH = Math.floor((SHORT_CODE_MAX_LENGTH - "with".length - 5) / 5);

// Row Level Security: every table calls .enableRLS() and has no policies, so roles that do not
// bypass RLS (Supabase's anon / authenticated through the Data API) can read and write nothing.
// The app connects as the table owner, which bypasses RLS (never FORCE it). A new table must call
// .enableRLS() too; tests/db/row-level-security.test.ts fails otherwise.

/** Who disabled or deleted a link. */
export const linkActor = pgEnum("link_actor", ["owner", "operator", "automated"]);

/**
 * Short links. What the state columns mean (active / expired / disabled / deleted) is decided
 * only in lib/links/link-state.ts; readers must go through it.
 */
export const urlMappings = pgTable(
  "url_mappings",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    // UNIQUE already creates an index; no separate index on short_code.
    shortCode: varchar("short_code", { length: SHORT_CODE_MAX_LENGTH }).notNull().unique(),
    // NULL only on a deleted tombstone (see the url_unless_deleted / tombstone_is_empty checks).
    originalUrl: text("original_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    accessCount: bigint("access_count", { mode: "number" }).notNull().default(0),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledBy: linkActor("disabled_by"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: linkActor("deleted_by"),
  },
  (t) => [
    check("disabled_pair", sql`(${t.disabledAt} IS NULL) = (${t.disabledBy} IS NULL)`),
    check("deleted_pair", sql`(${t.deletedAt} IS NULL) = (${t.deletedBy} IS NULL)`),
    check("deleted_by_not_automated", sql`${t.deletedBy} <> 'automated'`),
    check("url_unless_deleted", sql`${t.deletedAt} IS NOT NULL OR ${t.originalUrl} IS NOT NULL`),
    check("tombstone_is_empty", sql`${t.deletedAt} IS NULL OR ${t.originalUrl} IS NULL`),
  ],
).enableRLS();

export const accessLog = pgTable(
  "access_log",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    urlMappingId: bigint("url_mapping_id", { mode: "number" })
      .notNull()
      // RESTRICT: link rows are never deleted (a deleted link stays as a tombstone), so a DELETE must fail.
      .references(() => urlMappings.id, { onDelete: "restrict" }),
    accessedAt: timestamp("accessed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Leading url_mapping_id serves per-link lookups (deletes, FK checks); accessed_at orders a link's rows by time.
  (t) => [index("idx_access_log_url_mapping_id_accessed_at").on(t.urlMappingId, t.accessedAt)],
).enableRLS();

/**
 * Clicks per link per day, so the analytics graph never scans access_log. `day` is the calendar day
 * of access_log.accessed_at in APP_TIME_ZONE. The redirect statement (lib/links/resolve-link.ts)
 * adds 1 in the same statement that writes the log row, and deleteLink removes a link's rows after
 * its logs, so each row of a link that is not deleted equals the count of that link's access_log
 * rows on that day. Rows written
 * under another APP_TIME_ZONE, or missing for clicks from before this table existed, are fixed by
 * the rebuild command (lib/analytics/daily-access-counts.ts).
 */
export const dailyAccessCounts = pgTable(
  "daily_access_counts",
  {
    urlMappingId: bigint("url_mapping_id", { mode: "number" })
      .notNull()
      // RESTRICT, as on access_log: link rows are never deleted, so a DELETE must fail.
      .references(() => urlMappings.id, { onDelete: "restrict" }),
    day: date({ mode: "string" }).notNull(),
    count: bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    // Leads with url_mapping_id, so it also serves per-link reads, deletes and FK checks.
    primaryKey({ columns: [t.urlMappingId, t.day] }),
    // A day without clicks has no row; nothing ever writes 0 or a negative count.
    check("daily_access_counts_count_positive", sql`${t.count} > 0`),
  ],
).enableRLS();

const wordTable = (name: string) =>
  pgTable(
    name,
    {
      id: bigserial({ mode: "number" }).primaryKey(),
      word: varchar({ length: 50 }).notNull().unique(),
      isActive: boolean("is_active").notNull().default(true),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
      updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [check(`${name}_word_length_check`, sql`char_length(${t.word}) <= ${sql.raw(String(WORD_MAX_LENGTH))}`)],
  ).enableRLS();

export const adjectives = wordTable("adjectives");
export const nouns = wordTable("nouns");
export const verbs = wordTable("verbs");
export const adverbs = wordTable("adverbs");

/**
 * Fixed-window rate-limit counters, one row per (scope, client key). `key` is an HMAC of the
 * normalized client address (64 hex characters), never the address itself. See lib/rate-limit.
 */
export const rateLimits = pgTable(
  "rate_limits",
  {
    scope: varchar({ length: 32 }).notNull(),
    key: varchar({ length: 64 }).notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer().notNull(),
  },
  // window_start is indexed so stale rows can be purged by age.
  (t) => [primaryKey({ columns: [t.scope, t.key] }), index("idx_rate_limits_window_start").on(t.windowStart)],
).enableRLS();
