// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — where each external source of a plugin stands
 * (`plugin_source_state`, migration 1230; docs/plugin-external-sources.md).
 *
 * One row per plugin and declared source: the document the table equals
 * now (`applied_digest`, with the plugin version and declaration it was
 * read with), the validator the server sent with it (`etag`), a result that
 * waits for a person (`held_*`), whether the source is paused, and how the
 * last run went. The run writes it (`plugin_sources.record`); a person or
 * the AI pauses a source and decides on a held result
 * (admin-core external-sources/ops.ts). Plugin health reads it.
 *
 * Nothing is derived from the row: it is the host's bookkeeping, and the
 * table the source fills is the data.
 */

import {
  defineOperation,
  type OperationDefinition,
  type OperationRegistry,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** The operations' names, for the run and for admin-core. */
export const SOURCE_STATE_OPS = {
  states: "plugin_sources.states",
  record: "plugin_sources.record",
} as const;

const SYSTEM_ONLY = ["system"] as const;

/** A source's name as the manifest declares it. */
export const sourceName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
/** A SHA-256 digest in lowercase hex. */
export const sourceDigest = z.string().regex(/^[0-9a-f]{64}$/);

/** How a run ended. */
export const SOURCE_RUN_OUTCOMES = ["unchanged", "applied", "held", "discarded", "failed"] as const;
export type SourceRunOutcomeKind = (typeof SOURCE_RUN_OUTCOMES)[number];

/** What a person decided about a held result. */
export const SOURCE_HELD_STATES = ["pending", "confirmed", "discarded"] as const;
export type SourceHeldState = (typeof SOURCE_HELD_STATES)[number];

/** The counts of a held result, as the person who decides sees them. */
export const sourceHeldSummary = z
  .object({
    stored: z.number().int().nonnegative(),
    result: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    /** The first keys of the rows it would remove: text from the document, shown as text. */
    removedKeys: z.array(z.string().max(200)).max(10),
  })
  .strict();
export type SourceHeldSummary = z.infer<typeof sourceHeldSummary>;

/** One row of `plugin_source_state`. */
export const sourceStateRow = z.object({
  plugin_id: z.string(),
  source_name: z.string(),
  paused: z.boolean(),
  last_run_at: z.string().nullable(),
  last_outcome: z.enum(SOURCE_RUN_OUTCOMES).nullable(),
  last_success_at: z.string().nullable(),
  last_change_at: z.string().nullable(),
  applied_digest: z.string().nullable(),
  applied_by: z.string().nullable(),
  etag: z.string().nullable(),
  etag_digest: z.string().nullable(),
  row_count: z.number().nullable(),
  inserted: z.number(),
  updated: z.number(),
  removed: z.number(),
  held_digest: z.string().nullable(),
  held_at: z.string().nullable(),
  held_state: z.enum(SOURCE_HELD_STATES).nullable(),
  held_summary: sourceHeldSummary.nullable(),
  last_error: z.string().nullable(),
  last_error_at: z.string().nullable(),
  failures: z.number(),
});
export type SourceStateRow = z.infer<typeof sourceStateRow>;

const iso = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${column}`);

/** The row's columns as {@link sourceStateRow} reads them. */
export const SOURCE_STATE_COLUMNS = sql`
  plugin_id::text AS plugin_id, source_name, paused,
  ${iso("last_run_at")}, last_outcome, ${iso("last_success_at")}, ${iso("last_change_at")},
  applied_digest, applied_by, etag, etag_digest, row_count, inserted, updated, removed,
  held_digest, ${iso("held_at")}, held_state, held_summary, last_error, ${iso("last_error_at")},
  failures`;

const statesOp = defineOperation({
  name: SOURCE_STATE_OPS.states,
  readOnly: true,
  // Why system-only: the host's runs and health read it; people and the AI
  // read the sources of a plugin through plugin_sources.list (admin-core).
  actorScope: SYSTEM_ONLY,
  // Why site-wide: the rows of every plugin named; one per declared source,
  // at most four per plugin.
  readScope: "site",
  database: "cms_admin",
  input: z.object({ pluginIds: z.array(z.string().uuid()).max(200) }).strict(),
  output: z.object({ rows: z.array(sourceStateRow) }),
  handler: async (_ctx, input, tx) => {
    if (input.pluginIds.length === 0) return ok({ rows: [] });
    const rows = (await tx.execute(sql`
      SELECT ${SOURCE_STATE_COLUMNS}
        FROM plugin_source_state WHERE plugin_id = ANY(${uuidArray(input.pluginIds)})
    `)) as unknown as unknown[];
    return ok({ rows: z.array(sourceStateRow).parse(rows) });
  },
});

/** What a finished run writes down. */
const record = z.discriminatedUnion("outcome", [
  // The document is the one the table already equals. `validator`: the
  // server sent the body with a new validator, kept for the next request.
  z
    .object({
      outcome: z.literal("unchanged"),
      validator: z
        .object({ etag: z.string().max(500), digest: sourceDigest })
        .strict()
        .optional(),
    })
    .strict(),
  // The table equals this document now (`changed`: rows were written).
  z
    .object({
      outcome: z.literal("applied"),
      digest: sourceDigest,
      appliedBy: sourceDigest,
      etag: z.string().max(500).nullable(),
      rowCount: z.number().int().nonnegative(),
      inserted: z.number().int().nonnegative(),
      updated: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      changed: z.boolean(),
    })
    .strict(),
  // The result waits for a person.
  z
    .object({
      outcome: z.literal("held"),
      digest: sourceDigest,
      etag: z.string().max(500).nullable(),
      summary: sourceHeldSummary,
    })
    .strict(),
  // Still the document a person discarded.
  z.object({ outcome: z.literal("discarded") }).strict(),
  z.object({ outcome: z.literal("failed"), error: z.string().min(1).max(2000) }).strict(),
]);
export type SourceRunRecord = z.infer<typeof record>;

const recordOp = defineOperation({
  name: SOURCE_STATE_OPS.record,
  // Why system-only: the run's own bookkeeping.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z.object({ pluginId: z.string().uuid(), source: sourceName, run: record }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const r = input.run;
    // Every run: the row exists, and the attempt is noted.
    await tx.execute(sql`
      INSERT INTO plugin_source_state (plugin_id, source_name, last_run_at, last_outcome)
      VALUES (${input.pluginId}::uuid, ${input.source}, now(), ${r.outcome})
      ON CONFLICT (plugin_id, source_name) DO UPDATE SET
        last_run_at = now(), last_outcome = EXCLUDED.last_outcome, updated_at = now()
    `);
    const row = sql`plugin_id = ${input.pluginId}::uuid AND source_name = ${input.source}`;
    if (r.outcome === "failed") {
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET last_error = ${r.error}, last_error_at = now(), failures = failures + 1
         WHERE ${row}
      `);
      return ok({});
    }
    // The address answered and the run finished: an earlier error is over.
    await tx.execute(sql`
      UPDATE plugin_source_state
         SET last_success_at = now(), last_error = NULL, last_error_at = NULL, failures = 0
       WHERE ${row}
    `);
    if (r.outcome === "unchanged" && r.validator) {
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET etag = ${r.validator.etag}, etag_digest = ${r.validator.digest}
         WHERE ${row}
      `);
    } else if (r.outcome === "applied") {
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET applied_digest = ${r.digest}, applied_by = ${r.appliedBy},
               etag = ${r.etag}, etag_digest = CASE WHEN ${r.etag}::text IS NULL THEN NULL ELSE ${r.digest} END,
               row_count = ${r.rowCount},
               inserted = CASE WHEN ${r.changed} THEN ${r.inserted} ELSE inserted END,
               updated = CASE WHEN ${r.changed} THEN ${r.updated} ELSE updated END,
               removed = CASE WHEN ${r.changed} THEN ${r.removed} ELSE removed END,
               last_change_at = CASE WHEN ${r.changed} THEN now() ELSE last_change_at END,
               held_digest = NULL, held_at = NULL, held_state = NULL, held_summary = NULL
         WHERE ${row}
      `);
    } else if (r.outcome === "held") {
      // The same document held again keeps its first time; another one replaces it.
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET held_at = CASE WHEN held_digest = ${r.digest} AND held_state = 'pending'
                              THEN held_at ELSE now() END,
               held_digest = ${r.digest}, held_state = 'pending',
               held_summary = (${JSON.stringify(r.summary)}::text)::jsonb,
               etag = ${r.etag}, etag_digest = CASE WHEN ${r.etag}::text IS NULL THEN NULL ELSE ${r.digest} END
         WHERE ${row}
      `);
    }
    return ok({});
  },
});

/** Register the state operations. Idempotent, like the collect's. */
export function registerSourceStateOps(registry: OperationRegistry): void {
  for (const op of [statesOp, recordOp]) {
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}
