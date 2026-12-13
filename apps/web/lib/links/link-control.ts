import { type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LinkActor } from "@/lib/links/link-state";

/**
 * The only module that changes a link's state: disable, enable and delete (tombstone).
 * Every rule (who may override or clear whose disable, tombstoning) is enforced in the WHERE clause
 * of the writing statement, and the failure reason is derived from the row that same statement
 * locked. Nothing is checked first and written afterwards. A delete clears logs and daily counts
 * only after its tombstone statement has found the row deleted, and only that row's (see deleteLink).
 */

/** Who is acting. `owner` is not supported yet and is rejected. */
export type Principal = { actor: "operator" } | { actor: "automated" } | { actor: "owner"; userId: string };

/** Automation never deletes (the CHECK deleted_by_not_automated forbids it too). */
export type DeletePrincipal = Exclude<Principal, { actor: "automated" }>;

export type ControlResult = { ok: true; changed: boolean } | { ok: false; reason: "not_found" | "deleted" | "not_allowed" };

/**
 * Higher ranks may override lower-ranked disables (operator > automated > owner), so an owner can
 * never undo an operator or automated disable and automation cannot undo the operator's.
 */
const OVERRIDABLE_DISABLES: Record<LinkActor, LinkActor[]> = {
  operator: ["automated", "owner"],
  automated: ["owner"],
  owner: [],
};

/**
 * Whose disables each actor may clear. Automation only takes links out of service; a human undoes
 * its false positives. The owner may clear only their own disables.
 */
const CLEARABLE_DISABLES: Record<LinkActor, LinkActor[]> = {
  operator: ["operator", "automated", "owner"],
  automated: [],
  owner: ["owner"],
};

type Outcome = "changed" | "unchanged" | "not_found" | "deleted" | "not_allowed";

/**
 * Takes a link out of service. Disabling a link that a lower-ranked actor already disabled
 * re-stamps it with this actor and time; one already disabled by the same or a higher rank is
 * left as is (`changed: false`).
 */
export async function disableLink(shortCode: string, principal: Principal): Promise<ControlResult> {
  const actor = supportedActor(principal);
  const outcome = await mutate(
    shortCode,
    sql`disabled_at = now(), disabled_by = ${actor}`,
    sql`(b.disabled_at IS NULL OR b.disabled_by = ANY(${actorArray(OVERRIDABLE_DISABLES[actor])}))`,
    // The only way the rule fails on a live row is an existing disable of the same or a higher rank.
    sql`'unchanged'`,
  );
  return toResult(outcome);
}

/**
 * Puts a disabled link back in service. A link that is not disabled is `changed: false`; a disable
 * this actor may not clear is `not_allowed`.
 */
export async function enableLink(shortCode: string, principal: Principal): Promise<ControlResult> {
  const actor = supportedActor(principal);
  const outcome = await mutate(
    shortCode,
    sql`disabled_at = NULL, disabled_by = NULL`,
    sql`b.disabled_at IS NOT NULL AND b.disabled_by = ANY(${actorArray(CLEARABLE_DISABLES[actor])})`,
    sql`CASE WHEN (SELECT disabled_at FROM before) IS NULL THEN 'unchanged' ELSE 'not_allowed' END`,
  );
  return toResult(outcome);
}

/**
 * Deletes a link irreversibly: the row stays as a tombstone that keeps its short_code forever (so
 * the phrase is never issued again), its URL and count are cleared, any disable is dropped, and
 * its access_log and daily_access_counts rows are removed. `changed: true` when this call made the
 * tombstone or removed logs or daily counts that an earlier, interrupted delete left behind;
 * deleting a clean tombstone again is `changed: false`.
 *
 * (1) The tombstone is one statement committed on its own, so the row lock that redirects to this
 * link wait for is held only as long as that statement, never while the logs are removed. A
 * heavily clicked link may have far more logs than fit in a short statement, and redirects waiting
 * on its row hold their pool connections until their own statement timeout; enough of them would
 * starve redirects of every other link too (#176). The delete itself holds a live link's row lock
 * for one short statement only, so the redirect statement needs no lock_timeout of its own
 * (setting one per statement would cost the hot path a transaction and extra round trips). One
 * exception: while the daily-counts rebuild's history step holds the row FOR KEY SHARE (see
 * lib/analytics/daily-access-counts.ts), this statement queues behind it, and a redirect to this
 * link that collides with another in-flight redirect queues behind this statement until it gets the
 * lock or hits the pool's statement timeout. disableLink and enableLink behave the same way.
 *
 * (2) The logs are removed afterwards, in later statements. None is left behind: once (1) has
 * committed, isActiveLink excludes the row, so a redirect that waited for the lock re-checks the
 * new row version and neither counts nor logs; a redirect that held the lock first has committed
 * its log row before (1) gets the lock. Each statement of (2) starts after (1) committed, under READ
 * COMMITTED with a fresh snapshot, and sees every such row. (A single CTE doing both would not: its
 * DELETE would use the snapshot taken before the tombstone UPDATE waited for the lock.)
 *
 * (3) The daily counts are removed last, in a transaction of their own (see deleteDailyCounts). As
 * with the logs, a fresh snapshot taken after (1) committed sees every daily row a redirect or a
 * daily-counts rebuild step wrote before (1) got the row lock (both hold that lock while they write,
 * so (1) waits for them), and nothing adds one afterwards: redirects skip the tombstone, and a
 * rebuild step that locks it removes the link's daily rows instead of writing any.
 *
 * If (2) or (3) fails part-way, the link is already deleted and stays so; running deleteLink again
 * on the tombstone removes the remaining logs and daily counts, without re-stamping who deleted it
 * or when. Two deletes of the same link running at once take turns on each batch of (2) (see
 * deleteAccessLogs) and on (3); each either returns once no log or daily count of the link is left
 * or fails (e.g. on lock_timeout) and can be run again.
 *
 * deleteLink commits in pieces, each on a pooled connection of its own: (1), every batch of (2) and
 * (3) are separate transactions. It cannot be composed into an outer transaction (such as the
 * account deletion in ADR 0003): a caller that needs one must tombstone inside it and remove the
 * logs and daily counts after it commits, the way this function does.
 */
export async function deleteLink(shortCode: string, principal: DeletePrincipal): Promise<ControlResult> {
  const actor = supportedActor(principal);
  // (1) Tombstone, under the pool's statement timeout like disable and enable.
  const { rows } = await db.execute<{ outcome: Outcome; id: string | null }>(
    controlStatement(
      shortCode,
      sql`original_url = NULL, access_count = 0, deleted_at = now(), deleted_by = ${actor}, disabled_at = NULL, disabled_by = NULL`,
      sql`TRUE`,
      sql`'unchanged'`,
    ),
  );
  const { outcome, id } = rows[0];
  if (outcome !== "changed" && outcome !== "deleted") return toResult(outcome);
  // (2) Remove this link's logs: those of the tombstone just made, or any an earlier delete left.
  const logs = await deleteAccessLogs(id!);
  // (3) Then its daily counts, likewise.
  const days = await deleteDailyCounts(id!);
  return toResult(outcome === "changed" || logs > 0 || days > 0 ? "changed" : "unchanged");
}

/** Rows removed per log DELETE. Exported so tests can make a link need more than one batch. */
export const LOG_DELETE_BATCH = 10_000;

/**
 * First key of the advisory lock that serialises log removal for one link; the second key is the
 * link's id. The two-int form of pg_advisory_xact_lock has its own key space, apart from the
 * single-bigint form, so it cannot collide with a pg_advisory_lock(bigint) taken elsewhere (the
 * tests use one to hold up the log DELETE). The value is "odlk" in ASCII; ids that differ by a
 * multiple of 2^31 share a lock, which only makes their removals take turns. Exported for tests.
 */
export const LOG_DELETE_LOCK_SPACE = 0x6f646c6b;

/**
 * Removes every access_log row of a tombstoned link, one batch per transaction, and returns how many
 * it removed. No batch holds a url_mappings row lock, so redirects never wait for them, and the total
 * is not bounded by one statement's timeout: a batch that fails keeps the batches committed before
 * it, and a retry continues from there.
 *
 * Each batch first takes a transaction-scoped advisory lock on the link, so two deletes of the same
 * link (two operators, or a retry while the first run is still going) take turns batch by batch
 * instead of locking the same log rows in different orders, which could deadlock. The lock is taken
 * in its own statement, so the DELETE after it starts with a fresh snapshot (READ COMMITTED) that
 * sees every batch the other delete committed while this one waited. Waiting for it is bounded by
 * DELETE_TIMEOUTS' lock_timeout, like the DELETE itself. The batch is picked without ORDER BY: with
 * the lock, no other delete of this link competes for its rows, and the index on
 * (url_mapping_id, accessed_at) would make `ORDER BY id` sort all of the link's remaining logs for
 * every batch.
 *
 * A batch smaller than LOG_DELETE_BATCH is normally the last one, because a tombstone never gains
 * log rows and the lock keeps other deletes of this link out. It can also come up short because
 * something outside this function (a retention job, a manual DELETE) removed some of the rows it had
 * picked; so before reporting done, a fresh-snapshot EXISTS check in the same transaction confirms
 * that none is left, and the loop continues otherwise.
 */
async function deleteAccessLogs(urlMappingId: string): Promise<number> {
  let total = 0;
  for (;;) {
    const { removed, more } = await db.transaction(async (tx) => {
      await tx.execute(DELETE_TIMEOUTS);
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${LOG_DELETE_LOCK_SPACE}::int, (${urlMappingId}::bigint % 2147483648)::int)`,
      );
      const { rows } = await tx.execute<{ removed: number }>(sql`
        WITH gone AS (
          DELETE FROM access_log
          WHERE id IN (SELECT id FROM access_log WHERE url_mapping_id = ${urlMappingId} LIMIT ${LOG_DELETE_BATCH})
          RETURNING 1
        )
        SELECT count(*)::int AS removed FROM gone
      `);
      const batch = rows[0].removed;
      if (batch === LOG_DELETE_BATCH) return { removed: batch, more: true };
      const rest = await tx.execute<{ remaining: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM access_log WHERE url_mapping_id = ${urlMappingId}) AS remaining`,
      );
      return { removed: batch, more: rest.rows[0].remaining };
    });
    total += removed;
    if (!more) return total;
  }
}

/**
 * Removes every daily_access_counts row of a tombstoned link in one transaction and returns how many
 * it removed. A link has at most one row per day it was clicked, so one statement suffices.
 *
 * It first locks the link's url_mappings row `FOR UPDATE`, the same strength as the tombstone
 * statement, so its locks come in the order every writer of daily rows uses (the link's row, then
 * its daily rows: redirects, both steps of the daily-counts rebuild in
 * lib/analytics/daily-access-counts.ts, and this). The lock conflicts with both rebuild steps, so
 * a rebuild step that found the tombstone and removes its daily rows, or a concurrent delete of the
 * same link, takes turns with this one instead of deleting the same rows at the same time. No
 * redirect that starts after the tombstone committed waits for it: such a redirect never locks a
 * row that is already a tombstone in its snapshot.
 * The DELETE runs after the lock, with a fresh snapshot. Waiting is bounded by DELETE_TIMEOUTS'
 * lock_timeout.
 */
async function deleteDailyCounts(urlMappingId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(DELETE_TIMEOUTS);
    await tx.execute(sql`SELECT 1 FROM url_mappings WHERE id = ${urlMappingId} FOR UPDATE`);
    const { rows } = await tx.execute<{ removed: number }>(sql`
      WITH gone AS (DELETE FROM daily_access_counts WHERE url_mapping_id = ${urlMappingId} RETURNING 1)
      SELECT count(*)::int AS removed FROM gone
    `);
    return rows[0].removed;
  });
}

/**
 * Timeouts for each log DELETE batch and the daily-count DELETE. A batch is usually far quicker than
 * the pool's statement timeout, but on a slow or busy database a timeout there would fail the delete
 * again on every retry; five minutes still ends a runaway statement. Waiting for a lock (the advisory
 * lock of a concurrent delete of the same link, log rows something else holds, or the link's row
 * while a daily-counts rebuild step or another delete holds it) keeps a five-second bound, so a
 * batch gives up rather than queue. `set_config(..., true)` is `SET LOCAL`: both revert when the
 * transaction ends, so the connection returns to the pool with its usual timeouts, also behind a
 * transaction-mode pooler.
 */
const DELETE_TIMEOUTS = sql`
  SELECT set_config('statement_timeout', '5min', true), set_config('lock_timeout', '5s', true)
`;

async function mutate(shortCode: string, set: SQL, rule: SQL, ruleFailed: SQL): Promise<Outcome> {
  const { rows } = await db.execute<{ outcome: Outcome }>(controlStatement(shortCode, set, rule, ruleFailed));
  return rows[0].outcome;
}

/**
 * One statement that locks the row, applies `set` when it is live and `rule` holds, and reports why
 * not otherwise. `before` locks the latest committed version (READ COMMITTED re-reads it after
 * waiting), so the liveness check and `rule` must read `b`, never `u`: `u` is scanned with the
 * statement's start snapshot, and a stale `u` that fails the WHERE is skipped without EvalPlanQual
 * ever re-checking the newer row (e.g. an operator disable racing an enable would report
 * "already disabled" and leave the link active). With every condition on the locked `b`, the write
 * and the reason come from the same row version. `ruleFailed` is evaluated against `before` and only
 * for a live row on which `rule` did not hold. `id` is the locked row's, NULL only for `not_found`.
 */
function controlStatement(shortCode: string, set: SQL, rule: SQL, ruleFailed: SQL): SQL {
  return sql`
    WITH before AS (
      SELECT id, deleted_at, disabled_at, disabled_by FROM url_mappings WHERE short_code = ${shortCode} FOR UPDATE
    ),
    changed AS (
      UPDATE url_mappings u
      SET ${set}
      FROM before b
      WHERE u.id = b.id AND b.deleted_at IS NULL AND ${rule}
      RETURNING u.id
    )
    SELECT
      CASE
        WHEN EXISTS (SELECT 1 FROM changed) THEN 'changed'
        WHEN NOT EXISTS (SELECT 1 FROM before) THEN 'not_found'
        WHEN (SELECT deleted_at FROM before) IS NOT NULL THEN 'deleted'
        ELSE ${ruleFailed}
      END AS outcome,
      (SELECT id FROM before) AS id
  `;
}

function toResult(outcome: Outcome): ControlResult {
  switch (outcome) {
    case "changed":
      return { ok: true, changed: true };
    case "unchanged":
      return { ok: true, changed: false };
    case "not_found":
    case "deleted":
    case "not_allowed":
      return { ok: false, reason: outcome };
    default:
      throw new Error(`Unknown control outcome: ${String(outcome satisfies never)}`);
  }
}

/** Rejects `owner` before any DB access: links have no owner yet. */
function supportedActor(principal: Principal): Exclude<LinkActor, "owner"> {
  if (principal.actor === "owner") throw new Error("owner control is not supported");
  return principal.actor;
}

// A Postgres array literal; drizzle would expand a JS array into a parameter list instead.
// The values come from the fixed LinkActor enum, never from input.
function actorArray(actors: LinkActor[]): SQL {
  return sql`${`{${actors.join(",")}}`}::link_actor[]`;
}
