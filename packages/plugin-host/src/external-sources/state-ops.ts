// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — where each external source of a plugin stands
 * (`plugin_source_state`, migration 1230; docs/plugin-external-sources.md).
 *
 * One row per plugin and declared source: the document the table equals
 * now (`applied_digest`, with the plugin version and declaration it was
 * read with), the validator the server sent with it (`etag`), a result that
 * waits for a person (`held_*`, with the reader that produced it), whether
 * the source is paused, and how the last run went.
 *
 * A run that reaches the sync writes the row in the SAME transaction as the
 * table's rows (`plugin_storage.sync_rows` calls {@link writeAppliedState}
 * or {@link writeHeldState} under the row's lock): the row can never name a
 * document the table does not equal, and two runs at once cannot record
 * their outcomes in another order than they wrote. A run that ends before
 * the sync (unchanged, still held, discarded, failed) notes itself through
 * `plugin_sources.record`. A person or the AI pauses a source and decides
 * on a held result (admin-core external-sources/ops.ts). Plugin health
 * reads it.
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
type SourceRunOutcomeKind = (typeof SOURCE_RUN_OUTCOMES)[number];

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
  held_by: z.string().nullable(),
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
  held_digest, held_by, ${iso("held_at")}, held_state, held_summary, last_error,
  ${iso("last_error_at")}, failures`;

const statesOp = defineOperation({
  name: SOURCE_STATE_OPS.states,
  readOnly: true,
  // Why system-only: the host's runs and health read it; people and the AI
  // read the sources of a plugin through plugin_sources.list (admin-core).
  actorScope: SYSTEM_ONLY,
  // The rows of the plugins named, by the primary key's first column: one
  // per declared source, at most four per plugin.
  readScope: "request",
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

/**
 * What a run writes down when it ends without a sync: the document was the
 * one applied, the one still held or the one discarded, or the run failed.
 * A run that reached the sync has its outcome written there, in the
 * transaction that wrote the rows ({@link writeAppliedState},
 * {@link writeHeldState}).
 */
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
  // Still the document whose result waits for a person.
  z.object({ outcome: z.literal("held") }).strict(),
  // Still the document a person discarded.
  z.object({ outcome: z.literal("discarded") }).strict(),
  z.object({ outcome: z.literal("failed"), error: z.string().min(1).max(2000) }).strict(),
]);
export type SourceRunRecord = z.infer<typeof record>;

type Tx = Parameters<typeof statesOp.handler>[2];

/** The row of one source, created when it is first needed. */
const rowOf = (pluginId: string, source: string) =>
  sql`plugin_id = ${pluginId}::uuid AND source_name = ${source}`;

/**
 * Notes a run on the source's row: when it started (the time its next run
 * is counted from, so a long fetch does not push the schedule back) and,
 * unless it failed, that the address answered.
 */
async function noteRun(
  tx: Tx,
  pluginId: string,
  source: string,
  outcome: SourceRunOutcomeKind,
  startedAt: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO plugin_source_state (plugin_id, source_name, last_run_at, last_outcome)
    VALUES (${pluginId}::uuid, ${source}, ${startedAt}::timestamptz, ${outcome})
    ON CONFLICT (plugin_id, source_name) DO UPDATE SET
      last_run_at = EXCLUDED.last_run_at, last_outcome = EXCLUDED.last_outcome,
      updated_at = now()
  `);
  if (outcome === "failed") return;
  // The address answered and the run finished: an earlier error is over.
  await tx.execute(sql`
    UPDATE plugin_source_state
       SET last_success_at = now(), last_error = NULL, last_error_at = NULL, failures = 0
     WHERE ${rowOf(pluginId, source)}
  `);
}

/** What the sync reads of a source's row before it decides. */
export interface LockedSourceState {
  readonly appliedDigest: string | null;
  readonly heldDigest: string | null;
  readonly heldBy: string | null;
  readonly heldState: SourceHeldState | null;
}

/**
 * The source's row, locked to the end of the caller's transaction (and
 * created first when the source never ran), so the sync that follows
 * decides on the state it writes back.
 */
export async function lockSourceState(
  tx: Tx,
  pluginId: string,
  source: string,
): Promise<LockedSourceState> {
  await tx.execute(sql`
    INSERT INTO plugin_source_state (plugin_id, source_name)
    VALUES (${pluginId}::uuid, ${source})
    ON CONFLICT (plugin_id, source_name) DO NOTHING
  `);
  const rows = (await tx.execute(sql`
    SELECT applied_digest, held_digest, held_by, held_state
      FROM plugin_source_state
     WHERE ${rowOf(pluginId, source)}
       FOR UPDATE
  `)) as unknown as {
    applied_digest: string | null;
    held_digest: string | null;
    held_by: string | null;
    held_state: SourceHeldState | null;
  }[];
  const row = rows[0];
  return {
    appliedDigest: row?.applied_digest ?? null,
    heldDigest: row?.held_digest ?? null,
    heldBy: row?.held_by ?? null,
    heldState: row?.held_state ?? null,
  };
}

/** The document a sync worked on, what read it, and when its run started. */
export interface SyncedDocument {
  readonly digest: string;
  /** What read the document into rows (run.ts `sourceReaderFingerprint`). */
  readonly reader: string;
  readonly etag: string | null;
  /** When the run started (ISO 8601). */
  readonly startedAt: string;
}

/**
 * The table equals `document` now: written in the transaction that wrote
 * the rows, so the row never names a document the table does not equal.
 * Any held result is over.
 */
export async function writeAppliedState(
  tx: Tx,
  pluginId: string,
  source: string,
  document: SyncedDocument,
  counts: {
    readonly rowCount: number;
    readonly inserted: number;
    readonly updated: number;
    readonly removed: number;
    readonly changed: boolean;
  },
): Promise<void> {
  await noteRun(tx, pluginId, source, "applied", document.startedAt);
  await tx.execute(sql`
    UPDATE plugin_source_state
       SET applied_digest = ${document.digest}, applied_by = ${document.reader},
           etag = ${document.etag},
           etag_digest = CASE WHEN ${document.etag}::text IS NULL THEN NULL ELSE ${document.digest} END,
           row_count = ${counts.rowCount},
           inserted = CASE WHEN ${counts.changed} THEN ${counts.inserted} ELSE inserted END,
           updated = CASE WHEN ${counts.changed} THEN ${counts.updated} ELSE updated END,
           removed = CASE WHEN ${counts.changed} THEN ${counts.removed} ELSE removed END,
           last_change_at = CASE WHEN ${counts.changed} THEN now() ELSE last_change_at END,
           held_digest = NULL, held_by = NULL, held_at = NULL, held_state = NULL,
           held_summary = NULL
     WHERE ${rowOf(pluginId, source)}
  `);
}

/**
 * The result of `document` waits for a person. The same document read by
 * the same reader and still undecided keeps the time it was first held;
 * any other replaces what was held, decision included.
 */
export async function writeHeldState(
  tx: Tx,
  pluginId: string,
  source: string,
  document: SyncedDocument,
  summary: SourceHeldSummary,
): Promise<void> {
  await noteRun(tx, pluginId, source, "held", document.startedAt);
  await tx.execute(sql`
    UPDATE plugin_source_state
       SET held_at = CASE WHEN held_digest = ${document.digest} AND held_by = ${document.reader}
                               AND held_state = 'pending'
                          THEN held_at ELSE now() END,
           held_digest = ${document.digest}, held_by = ${document.reader}, held_state = 'pending',
           held_summary = (${JSON.stringify(summary)}::text)::jsonb,
           etag = ${document.etag},
           etag_digest = CASE WHEN ${document.etag}::text IS NULL THEN NULL ELSE ${document.digest} END
     WHERE ${rowOf(pluginId, source)}
  `);
}

const recordOp = defineOperation({
  name: SOURCE_STATE_OPS.record,
  // Why system-only: the run's own bookkeeping.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      pluginId: z.string().uuid(),
      source: sourceName,
      /** When the run started. */
      startedAt: z.string().datetime({ offset: true }),
      run: record,
    })
    .strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const r = input.run;
    await noteRun(tx, input.pluginId, input.source, r.outcome, input.startedAt);
    const row = rowOf(input.pluginId, input.source);
    if (r.outcome === "failed") {
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET last_error = ${r.error}, last_error_at = now(), failures = failures + 1
         WHERE ${row}
      `);
    } else if (r.outcome === "unchanged" && r.validator) {
      await tx.execute(sql`
        UPDATE plugin_source_state
           SET etag = ${r.validator.etag}, etag_digest = ${r.validator.digest}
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
