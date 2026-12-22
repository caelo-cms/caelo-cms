// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the named operations of the collect protocol
 * (docs/plugin-tables.md, contract §2.2). `collect.ts` runs them in order;
 * each is one short transaction on one database:
 *
 * 1. `plugin_tables.claim` (public database): marks up to 1000 waiting
 *    rows with a claim id and a 10-minute lease and returns them.
 * 2. `plugin_tables.store` (cms_admin): inserts the rows that passed the
 *    caller's checks by id (`ON CONFLICT DO NOTHING`); for a both table
 *    it applies a known row's `visitors.update` columns.
 * 3. `plugin_tables.release` (public database): deletes a collect row,
 *    clears a both row's collected columns, only while the row is still
 *    claimed by this run and (both) unchanged since the claim.
 *
 * A crash between the steps leaves the claim to expire; the next run
 * claims the rows again and the store inserts nothing twice.
 *
 * Every operation is the host's (`system`) and runs with the plugin's id
 * on the context, which the tables' row security requires.
 */

import {
  defineOperation,
  type OperationDefinition,
  type OperationRegistry,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import {
  COLLECT_BATCH_ROWS,
  COLLECT_CLAIM_LEASE_MINUTES,
  PLUGIN_TABLE_ENVIRONMENTS,
  SOURCE_DELETE_GRACE_HOURS,
} from "@caelo-cms/shared/plugin-tables";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  col,
  columnTypes,
  fqTable,
  pluginSchemaIdent,
  recordsetColumns,
  tableIdent,
} from "./sql.js";

const SYSTEM_ONLY = ["system"] as const;
const environment = z.enum(PLUGIN_TABLE_ENVIRONMENTS);
const kind = z.enum(["collect", "both"]);
/** Rows one prune call deletes at most, so one call stays one short transaction. */
export const PRUNE_BATCH_ROWS = 5000;

function pluginOf(op: string, pluginId: string | undefined): string {
  if (!pluginId) throw new Error(`${op}: the context names no plugin (row security needs one)`);
  return pluginId;
}

/** Today's UTC date in SQL. */
const UTC_TODAY = sql.raw(`(now() AT TIME ZONE 'UTC')::date`);

const claimOp = defineOperation({
  name: "plugin_tables.claim",
  // Why human-only: the host's collect claims visitor rows; nobody else moves them.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      kind,
      claim: z.string().uuid(),
      limit: z.number().int().min(1).max(COLLECT_BATCH_ROWS),
    })
    .strict(),
  output: z.object({
    /** The claimed rows as the public side holds them: untrusted, parsed by the caller. */
    rows: z.array(z.record(z.string(), z.unknown())),
    /** When the gateway's door closed today, as the public side says (untrusted). */
    cappedAt: z.unknown(),
  }),
  handler: async (ctx, input, tx) => {
    const pluginId = pluginOf("plugin_tables.claim", ctx.pluginId);
    const t = fqTable(input.schema, input.table);
    const waiting = input.kind === "both" ? sql.raw(`s."caelo_pending" AND`) : sql.raw("");
    const rows = (await tx.execute(sql`
      UPDATE ${t} AS t
         SET "caelo_claim" = ${input.claim}::uuid,
             "caelo_claimed_until" = now() + make_interval(mins => ${COLLECT_CLAIM_LEASE_MINUTES})
       WHERE t.id IN (
         SELECT s.id FROM ${t} AS s
          WHERE ${waiting} (s."caelo_claimed_until" IS NULL OR s."caelo_claimed_until" < now())
          ORDER BY s."created_at"
          LIMIT ${input.limit}
          FOR UPDATE SKIP LOCKED)
      RETURNING to_jsonb(t) AS row
    `)) as unknown as { row: Record<string, unknown> }[];
    const door = (await tx.execute(sql`
      SELECT capped_at FROM plugin_table_door_counts
       WHERE plugin_id = ${pluginId}::uuid AND table_name = ${input.table} AND day = ${UTC_TODAY}
    `)) as unknown as { capped_at: unknown }[];
    return ok({ rows: rows.map((r) => r.row), cappedAt: door[0]?.capped_at ?? null });
  },
});

const storeOp = defineOperation({
  name: "plugin_tables.store",
  // Why human-only: only the collect stores visitor rows in the admin.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      kind,
      environment,
      /** The visitor columns the rows carry, with their types. */
      types: columnTypes,
      /** Rows the caller parsed against the declaration: `id`, `created_at` and `types`' columns. */
      rows: z.array(z.record(z.string(), z.unknown())).max(COLLECT_BATCH_ROWS),
      /** both: the `visitors.update` columns a known row takes. */
      update: z.array(tableIdent).max(64),
      /** both: of `update`, those an outside NULL leaves unchanged (not checks: the release cleared them). */
      keepOnNull: z.array(tableIdent).max(64),
      /** Ids of rows the caller dropped: answered with those the admin already holds. */
      probe: z.array(z.string().uuid()).max(COLLECT_BATCH_ROWS),
    })
    .strict(),
  output: z.object({
    inserted: z.array(z.string()),
    updated: z.number().int(),
    known: z.array(z.string()),
  }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    const names = Object.keys(input.types);
    let inserted: string[] = [];
    let updated = 0;
    if (input.rows.length > 0) {
      const rowsJson = JSON.stringify(input.rows);
      const defs = recordsetColumns(input.types, [["created_at", "timestamptz"]]);
      const cols = names.length > 0 ? sql.raw(`, ${names.map(col).join(", ")}`) : sql.raw("");
      const rCols =
        names.length > 0 ? sql.raw(`, ${names.map((n) => `r.${col(n)}`).join(", ")}`) : sql.raw("");
      const ins = (await tx.execute(sql`
        INSERT INTO ${t} AS t ("id", "created_at", "environment", "caelo_collected_at"${cols})
        SELECT r."id", r."created_at", ${input.environment}, now()${rCols}
          FROM jsonb_to_recordset((${rowsJson}::text)::jsonb) AS r(${defs})
        ON CONFLICT (id) DO NOTHING
        RETURNING t.id::text AS id
      `)) as unknown as { id: string }[];
      inserted = ins.map((r) => r.id);
      // Review of #1944 — a visitor update reaches only a row of the
      // environment it came from: public rows are untrusted (#635), and a
      // staging row that names a live row's id must not change that row.
      if (input.kind === "both" && input.update.length > 0) {
        const keep = new Set(input.keepOnNull);
        const sets = input.update.map((c) =>
          keep.has(c)
            ? `${col(c)} = COALESCE(r.${col(c)}, t.${col(c)})`
            : `${col(c)} = r.${col(c)}`,
        );
        const changed = input.update.map((c) =>
          keep.has(c)
            ? `(r.${col(c)} IS NOT NULL AND t.${col(c)} IS DISTINCT FROM r.${col(c)})`
            : `t.${col(c)} IS DISTINCT FROM r.${col(c)}`,
        );
        const upd = (await tx.execute(sql`
          UPDATE ${t} AS t
             SET ${sql.raw(sets.join(", "))}, "caelo_collected_at" = now(),
                 "caelo_version" = t."caelo_version" + 1, "caelo_updated_at" = now()
            FROM jsonb_to_recordset((${rowsJson}::text)::jsonb) AS r(${defs})
           WHERE t.id = r.id AND t."environment" = ${input.environment}
             AND t."caelo_deleted_at" IS NULL
             AND (${sql.raw(changed.join(" OR "))})
          RETURNING t.id
        `)) as unknown as unknown[];
        updated = upd.length;
      }
    }
    let known: string[] = [];
    if (input.probe.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT id::text AS id FROM ${t}
        WHERE id = ANY(${uuidArray(input.probe)}) AND "environment" = ${input.environment}
      `)) as unknown as { id: string }[];
      known = rows.map((r) => r.id);
    }
    return ok({ inserted, updated, known });
  },
});

const releaseOp = defineOperation({
  name: "plugin_tables.release",
  // Why human-only: only the collect releases what it claimed.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      kind,
      claim: z.string().uuid(),
      /** Rows the admin holds now: deleted (collect) or cleared (both), with the rev claimed (both). */
      done: z
        .array(z.object({ id: z.string().uuid(), rev: z.number().int().nonnegative() }).strict())
        .max(COLLECT_BATCH_ROWS),
      /** Rows dropped as malformed that the admin never held: deleted. */
      dropped: z
        .array(z.object({ id: z.string().uuid(), rev: z.number().int().nonnegative() }).strict())
        .max(COLLECT_BATCH_ROWS),
      /** both: the outside columns that are not checks (set to NULL). */
      clear: z.array(tableIdent).max(64),
      /** both: the check columns; a released row without any is deleted. */
      checks: z.array(tableIdent).max(64),
    })
    .strict(),
  output: z.object({ released: z.number().int(), deleted: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    if (input.kind === "collect") {
      const ids = [...input.done, ...input.dropped].map((r) => r.id);
      if (ids.length === 0) return ok({ released: 0, deleted: 0 });
      const gone = (await tx.execute(sql`
        DELETE FROM ${t} WHERE id = ANY(${uuidArray(ids)}) AND "caelo_claim" = ${input.claim}::uuid
        RETURNING id
      `)) as unknown as unknown[];
      return ok({ released: gone.length, deleted: gone.length });
    }
    let released = 0;
    let deleted = 0;
    if (input.done.length > 0) {
      const sets = [
        ...input.clear.map((c) => `${col(c)} = NULL`),
        `"caelo_pending" = false`,
        `"caelo_claim" = NULL`,
        `"caelo_claimed_until" = NULL`,
      ];
      const cleared = (await tx.execute(sql`
        UPDATE ${t} AS t SET ${sql.raw(sets.join(", "))}
          FROM jsonb_to_recordset((${JSON.stringify(input.done)}::text)::jsonb) AS r(id uuid, rev bigint)
         WHERE t.id = r.id AND t."caelo_rev" = r.rev AND t."caelo_claim" = ${input.claim}::uuid
        RETURNING t.id::text AS id
      `)) as unknown as { id: string }[];
      released = cleared.length;
      // A row with no check value left keeps nothing the gateway needs.
      if (cleared.length > 0) {
        const empty =
          input.checks.length > 0
            ? sql.raw(input.checks.map((c) => `${col(c)} IS NULL`).join(" AND "))
            : sql.raw("true");
        const gone = (await tx.execute(sql`
          DELETE FROM ${t} WHERE id = ANY(${uuidArray(cleared.map((r) => r.id))})
            AND NOT "caelo_pending" AND ${empty}
          RETURNING id
        `)) as unknown as unknown[];
        deleted += gone.length;
      }
    }
    if (input.dropped.length > 0) {
      const gone = (await tx.execute(sql`
        DELETE FROM ${t} AS t
         USING jsonb_to_recordset((${JSON.stringify(input.dropped)}::text)::jsonb) AS r(id uuid, rev bigint)
         WHERE t.id = r.id AND t."caelo_rev" = r.rev AND t."caelo_claim" = ${input.claim}::uuid
        RETURNING t.id
      `)) as unknown as unknown[];
      deleted += gone.length;
    }
    return ok({ released, deleted });
  },
});

const recordOp = defineOperation({
  name: "plugin_tables.record_collect",
  // Why human-only: the collect's own bookkeeping.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      table: tableIdent,
      environment,
      collected: z.number().int().nonnegative(),
      dropped: z.number().int().nonnegative(),
      backlog: z.number().int().nonnegative(),
      /** The outside table was drained to empty. */
      full: z.boolean(),
      cappedAt: z.string().datetime({ offset: true }).nullable(),
      error: z.string().max(2000).nullable(),
    })
    .strict(),
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    const pluginId = pluginOf("plugin_tables.record_collect", ctx.pluginId);
    await tx.execute(sql`
      INSERT INTO plugin_collect_state AS s
        (plugin_id, table_name, environment, last_full, last_run, backlog, day,
         collected_today, dropped_today, capped_at, last_error, last_error_at, updated_at)
      VALUES (${pluginId}::uuid, ${input.table}, ${input.environment},
              CASE WHEN ${input.full} THEN now() END, now(), ${input.backlog}, ${UTC_TODAY},
              ${input.collected}, ${input.dropped}, ${input.cappedAt}::timestamptz,
              ${input.error}, CASE WHEN ${input.error}::text IS NOT NULL THEN now() END, now())
      ON CONFLICT (plugin_id, table_name, environment) DO UPDATE SET
        last_full = COALESCE(EXCLUDED.last_full, s.last_full),
        last_run = now(),
        backlog = EXCLUDED.backlog,
        collected_today = CASE WHEN s.day = EXCLUDED.day
                               THEN s.collected_today + EXCLUDED.collected_today
                               ELSE EXCLUDED.collected_today END,
        dropped_today = CASE WHEN s.day = EXCLUDED.day
                             THEN s.dropped_today + EXCLUDED.dropped_today
                             ELSE EXCLUDED.dropped_today END,
        day = EXCLUDED.day,
        capped_at = EXCLUDED.capped_at,
        last_error = EXCLUDED.last_error,
        last_error_at = COALESCE(EXCLUDED.last_error_at, s.last_error_at),
        updated_at = now()
    `);
    return ok({});
  },
});

/** One row of `plugin_collect_state`. */
export const collectStateRow = z.object({
  plugin_id: z.string(),
  table_name: z.string(),
  environment,
  last_full: z.string().nullable(),
  last_run: z.string().nullable(),
  backlog: z.number(),
  day: z.string().nullable(),
  collected_today: z.number(),
  dropped_today: z.number(),
  capped_at: z.string().nullable(),
  last_error: z.string().nullable(),
  last_error_at: z.string().nullable(),
});
export type CollectStateRow = z.infer<typeof collectStateRow>;

const statesOp = defineOperation({
  name: "plugin_tables.collect_states",
  // Why human-only: read by the host's tick and health, never a tool of its own.
  actorScope: SYSTEM_ONLY,
  // Why site-wide: the tick decides which tables are due from every plugin's
  // rows; one row per collect/both table and environment (at most 64 per plugin).
  readScope: "site",
  database: "cms_admin",
  input: z.object({ pluginIds: z.array(z.string().uuid()).max(200) }).strict(),
  output: z.object({ rows: z.array(collectStateRow) }),
  handler: async (_ctx, input, tx) => {
    if (input.pluginIds.length === 0) return ok({ rows: [] });
    const rows = (await tx.execute(sql`
      SELECT plugin_id::text AS plugin_id, table_name, environment,
             to_char(last_full AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_full,
             to_char(last_run AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_run,
             backlog, day::text AS day, collected_today, dropped_today,
             to_char(capped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS capped_at,
             last_error,
             to_char(last_error_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_error_at
        FROM plugin_collect_state WHERE plugin_id = ANY(${uuidArray(input.pluginIds)})
    `)) as unknown as unknown[];
    return ok({ rows: z.array(collectStateRow).parse(rows) });
  },
});

/** A check value's lifetime as the expiry takes it. */
const timedCheck = z.union([
  z.object({ column: tableIdent, minutes: z.number().int().positive() }).strict(),
  z.object({ column: tableIdent, until: tableIdent }).strict(),
]);

const expireOp = defineOperation({
  name: "plugin_tables.expire_checks",
  // Why human-only: the host's tick expires check values.
  actorScope: SYSTEM_ONLY,
  // Why site-wide: one table's expired values, found by index (created_at, or
  // the `until` column) but as many as ran out since the last tick.
  readScope: "site",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      timed: z.array(timedCheck).max(64),
      /** Every check column of the table: a row whose checks are all NULL is deleted. */
      checks: z.array(tableIdent).min(1).max(64),
    })
    .strict(),
  output: z.object({ cleared: z.number().int(), deleted: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    const touched = new Set<string>();
    let cleared = 0;
    for (const check of input.timed) {
      const c = sql.raw(col(check.column));
      const due =
        "minutes" in check
          ? sql`"created_at" < now() - make_interval(mins => ${check.minutes})`
          : sql`${sql.raw(col(check.until))} < now()`;
      const rows = (await tx.execute(sql`
        UPDATE ${t} SET ${c} = NULL WHERE ${c} IS NOT NULL AND ${due} RETURNING id::text AS id
      `)) as unknown as { id: string }[];
      cleared += rows.length;
      for (const r of rows) touched.add(r.id);
    }
    let deleted = 0;
    if (touched.size > 0) {
      const empty = sql.raw(input.checks.map((c) => `${col(c)} IS NULL`).join(" AND "));
      const gone = (await tx.execute(sql`
        DELETE FROM ${t} WHERE id = ANY(${uuidArray([...touched])}) AND NOT "caelo_pending" AND ${empty}
        RETURNING id
      `)) as unknown as unknown[];
      deleted = gone.length;
    }
    return ok({ cleared, deleted });
  },
});

const pruneOp = defineOperation({
  name: "plugin_tables.prune",
  // Why human-only: the host's daily retention.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      /** Delete rows of this environment older than `olderThanMinutes`; null: keep them. */
      environment: environment.nullable(),
      olderThanMinutes: z.number().int().positive().nullable(),
      /** Hard-delete rows soft-deleted longer ago than the grace (contract §2.1). */
      softDeleted: z.boolean(),
    })
    .strict(),
  output: z.object({ deleted: z.number().int(), more: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    let deleted = 0;
    let more = false;
    if (input.environment !== null && input.olderThanMinutes !== null) {
      const rows = (await tx.execute(sql`
        DELETE FROM ${t} WHERE id IN (
          SELECT id FROM ${t}
           WHERE "environment" = ${input.environment}
             AND "created_at" < now() - make_interval(mins => ${input.olderThanMinutes})
             AND "caelo_deleted_at" IS NULL
           ORDER BY "created_at" LIMIT ${PRUNE_BATCH_ROWS})
        RETURNING id
      `)) as unknown as unknown[];
      deleted += rows.length;
      more ||= rows.length === PRUNE_BATCH_ROWS;
    }
    if (input.softDeleted) {
      const rows = (await tx.execute(sql`
        DELETE FROM ${t} WHERE id IN (
          SELECT id FROM ${t}
           WHERE "caelo_deleted_at" IS NOT NULL
             AND "caelo_deleted_at" < now() - make_interval(hours => ${SOURCE_DELETE_GRACE_HOURS})
           LIMIT ${PRUNE_BATCH_ROWS})
        RETURNING id
      `)) as unknown as unknown[];
      deleted += rows.length;
      more ||= rows.length === PRUNE_BATCH_ROWS;
    }
    return ok({ deleted, more });
  },
});

const pruneDoorOp = defineOperation({
  name: "plugin_tables.prune_door_counts",
  // Why human-only: the host's daily retention.
  actorScope: SYSTEM_ONLY,
  // Why site-wide: the door counts of every plugin older than two days, by the day index.
  readScope: "site",
  database: "cms_public",
  input: z.object({}).strict(),
  output: z.object({ deleted: z.number().int() }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      DELETE FROM plugin_table_door_counts WHERE day < ${UTC_TODAY} - 2 RETURNING day
    `)) as unknown as unknown[];
    return ok({ deleted: rows.length });
  },
});

/** The collect's operation names. */
export const COLLECT_OPS = {
  claim: claimOp.name,
  store: storeOp.name,
  release: releaseOp.name,
  record: recordOp.name,
  states: statesOp.name,
  expire: expireOp.name,
  prune: pruneOp.name,
  pruneDoor: pruneDoorOp.name,
} as const;

/** Register the collect's operations; idempotent. */
export function registerCollectOps(registry: OperationRegistry): void {
  for (const op of [
    claimOp,
    storeOp,
    releaseOp,
    recordOp,
    statesOp,
    expireOp,
    pruneOp,
    pruneDoorOp,
  ]) {
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}
