import { type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LinkActor } from "@/lib/links/link-state";

/**
 * The only module that changes a link's state: disable, enable and delete (tombstone).
 * Every rule (who may override or clear whose disable, tombstoning) is enforced in the WHERE clause
 * of the writing statement, and the failure reason is derived from the row that same statement
 * locked. Nothing is checked first and written afterwards. A delete clears logs only after its
 * tombstone statement has found the row deleted, and only that row's (see deleteLink).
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
 * its access_log rows are removed. `changed: true` when this call made the tombstone or removed logs
 * that an earlier, interrupted delete left behind; deleting a clean tombstone again is
 * `changed: false`.
 *
 * (1) The tombstone is one statement committed on its own, so the row lock that redirects to this
 * link wait for is held only as long as that statement, never while the logs are removed. A
 * heavily clicked link may have far more logs than fit in a short statement, and redirects waiting
 * on its row hold their pool connections until their own statement timeout; enough of them would
 * starve redirects of every other link too (#176). With every url_mappings row lock held by one
 * short statement, the redirect statement needs no lock_timeout of its own (setting one per
 * statement would cost the hot path a transaction and extra round trips).
 *
 * (2) The logs are removed afterwards, in later statements. None is left behind: once (1) has
 * committed, isActiveLink excludes the row, so a redirect that waited for the lock re-checks the
 * new row version and neither counts nor logs; a redirect that held the lock first has committed
 * its log row before (1) gets the lock. Each statement of (2) starts after (1) committed, under READ
 * COMMITTED with a fresh snapshot, and sees every such row. (A single CTE doing both would not: its
 * DELETE would use the snapshot taken before the tombstone UPDATE waited for the lock.)
 *
 * If (2) fails part-way, the link is already deleted and stays so; running deleteLink again on the
 * tombstone removes the remaining logs, without re-stamping who deleted it or when.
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
  const removed = await deleteAccessLogs(id!);
  return toResult(outcome === "changed" || removed > 0 ? "changed" : "unchanged");
}

/** Rows removed per log DELETE. Exported so tests can make a link need more than one batch. */
export const LOG_DELETE_BATCH = 10_000;

/**
 * Removes every access_log row of a tombstoned link, one batch per transaction, and returns how many
 * it removed. No batch holds a url_mappings row lock, so redirects never wait for them, and the total
 * is not bounded by one statement's timeout: a batch that fails keeps the batches committed before
 * it, and a retry continues from there. A batch smaller than LOG_DELETE_BATCH was the last one,
 * because a tombstone never gains log rows.
 */
async function deleteAccessLogs(urlMappingId: string): Promise<number> {
  let total = 0;
  for (;;) {
    const removed = await db.transaction(async (tx) => {
      await tx.execute(DELETE_TIMEOUTS);
      const { rows } = await tx.execute<{ removed: number }>(sql`
        WITH gone AS (
          DELETE FROM access_log
          WHERE id IN (SELECT id FROM access_log WHERE url_mapping_id = ${urlMappingId} LIMIT ${LOG_DELETE_BATCH})
          RETURNING 1
        )
        SELECT count(*)::int AS removed FROM gone
      `);
      return rows[0].removed;
    });
    total += removed;
    if (removed < LOG_DELETE_BATCH) return total;
  }
}

/**
 * Timeouts for each log DELETE batch. A batch is usually far quicker than the pool's statement
 * timeout, but on a slow or busy database a timeout there would fail the delete again on every retry;
 * five minutes still ends a runaway statement. Waiting for a lock keeps a five-second bound, so a
 * batch gives up rather than queue behind whatever holds those log rows. `set_config(..., true)` is
 * `SET LOCAL`: both revert when the transaction ends, so the connection returns to the pool with its
 * usual timeouts, also behind a transaction-mode pooler.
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
