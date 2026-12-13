// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — `publish now` and the check values of `both` tables
 * (docs/plugin-tables.md, contract §2.3).
 *
 * A change journal consumer per plugin (`publish-now:<plugin id>`) reads
 * the main-line changes of the plugin's now and both tables and brings
 * each row's outside twin in the row's own environment database up to
 * date: a publish-now row's published columns, a both row's check values.
 * A deleted (or soft-deleted) admin row is deleted outside, in both
 * databases. A collect's own store is skipped: the visitor wrote those
 * values outside already.
 *
 * The broker drains the consumer right after every write to such a table
 * commits, before the write returns (`drainPublishNow`); the scheduler
 * tick drains every plugin's as the backstop. A consumer that lost rows to
 * the journal's retention (or was just created) rebuilds: it upserts every
 * admin row and deletes outside rows the admin no longer holds.
 *
 * A both row that a visitor changed since it was last collected
 * (`caelo_pending`) keeps the visitor's values of the checks visitors may
 * update: the collect brings them in, and the team's next change goes out
 * after it.
 *
 * A both table whose visitors may delete rows (`visitors.delete`: a logout,
 * a password reset ending every session) is only ever updated outside,
 * never filled in: an outside row that is gone may be a visitor's
 * revocation, which no journal row reports, so neither a team change nor a
 * rebuild may bring it back (review of #1944).
 */

import {
  checkColumns,
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
} from "@caelo-cms/plugin-sdk";
import {
  beginConsumerRebuild,
  claimConsumer,
  commitChangesIfCurrent,
  consumerRebuildPending,
  type DatabaseAdapter,
  defineOperation,
  execute,
  finishConsumerRebuildIfHeld,
  type OperationDefinition,
  type OperationRegistry,
  pollChanges,
  registerConsumer,
  releaseConsumer,
  type TransactionRunner,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { PLUGIN_TABLE_ENVIRONMENTS } from "@caelo-cms/shared/plugin-tables";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  type CollectSource,
  collectSources,
  pluginTablesSchema,
  tablesContext,
} from "./collect.js";
import { COLLECT_OPS } from "./collect-ops.js";
import { storageColumnType } from "./definition.js";
import {
  col,
  columnTypes,
  fqTable,
  pluginSchemaIdent,
  recordsetColumns,
  tableIdent,
} from "./sql.js";

const SYSTEM_ONLY = ["system"] as const;
/** Rows one publish batch carries. */
const BATCH = 500;
/** How long a drain holds the consumer. */
const CLAIM_MS = 60_000;
/** How long a drain after a write waits for another instance's drain to give the consumer back. */
export const PUBLISH_NOW_CLAIM_WAIT_MS = 5_000;
const CLAIM_RETRY_MS = 100;

/** The journal consumer of a plugin's now and both tables. */
export function publishNowConsumerName(pluginId: string): string {
  return `publish-now:${pluginId.toLowerCase()}`;
}

/** One table the consumer publishes, as its operations take it. */
export interface PublishedTable {
  readonly table: string;
  readonly kind: "now" | "both";
  /** The columns written outside, with their storage types. */
  readonly columns: Readonly<Record<string, string>>;
  /** both: the checks visitors may update, kept on a pending row. */
  readonly keepPending: readonly string[];
  /**
   * Whether a row missing outside is written there. False for a both table
   * whose visitors may delete rows: a missing row may be a revocation.
   */
  readonly insertMissing: boolean;
}

/** The now and both tables of a declaration, as the consumer publishes them. */
export function publishedTablesOf(tables: PluginTables): PublishedTable[] {
  const out: PublishedTable[] = [];
  for (const [table, decl] of Object.entries(tables)) {
    const kind = tableDirectionKind(decl);
    if (kind !== "publish-now" && kind !== "both") continue;
    const names = "publish" in decl.direction ? decl.direction.publish.columns : checkColumns(decl);
    out.push({
      table,
      kind: kind === "both" ? "both" : "now",
      columns: Object.fromEntries(names.map((c) => [c, columnType(decl, c)])),
      keepPending:
        kind === "both"
          ? checkColumns(decl).filter((c) => (decl.visitors?.update ?? []).includes(c))
          : [],
      insertMissing: !(kind === "both" && decl.visitors?.delete === true),
    });
  }
  return out;
}

function columnType(decl: PluginTableDecl, column: string): string {
  const spec = decl.columns[column];
  if (spec === undefined) throw new Error(`publish now: column "${column}" is not declared`);
  return storageColumnType(spec);
}

const publishedTable = z
  .object({
    table: tableIdent,
    kind: z.enum(["now", "both"]),
    columns: columnTypes,
    keepPending: z.array(tableIdent).max(64),
    insertMissing: z.boolean(),
  })
  .strict();
const environment = z.enum(PLUGIN_TABLE_ENVIRONMENTS);
const holder = z.string().min(1).max(200);
const consumerName = z.string().regex(/^publish-now:[0-9a-f-]{36}$/);
const outRow = z.record(z.string(), z.unknown());

/** One table's part of a batch: rows to write per environment, ids to delete everywhere else. */
const tableBatch = z
  .object({
    table: tableIdent,
    rows: z.array(z.object({ environment, row: outRow }).strict()),
    ids: z.array(z.string().uuid()),
  })
  .strict();
type TableBatch = z.infer<typeof tableBatch>;

/** The admin rows of `ids` (main line), as the outside twin takes them. */
async function adminRows(
  tx: TransactionRunner,
  schema: string,
  t: z.infer<typeof publishedTable>,
  ids: readonly string[],
): Promise<TableBatch> {
  const names = Object.keys(t.columns);
  const pairs = ["created_at", ...names].map((n) => `'${n}', t.${col(n)}`);
  const chunks: string[] = [];
  for (let i = 0; i < pairs.length; i += 40)
    chunks.push(`jsonb_build_object(${pairs.slice(i, i + 40).join(", ")})`);
  const rows = (await tx.execute(sql`
    SELECT t.id::text AS id, t."environment" AS environment, ${sql.raw(chunks.join(" || "))} AS row
      FROM ${fqTable(schema, t.table)} AS t
     WHERE t.id = ANY(${uuidArray(ids)}) AND t."caelo_deleted_at" IS NULL
  `)) as unknown as { id: string; environment: "live" | "staging"; row: Record<string, unknown> }[];
  return {
    table: t.table,
    rows: rows.map((r) => ({ environment: r.environment, row: { ...r.row, id: r.id } })),
    ids: [...ids],
  };
}

const pollOp = defineOperation({
  name: "plugin_tables.publish_now_poll",
  // Why human-only: only the host's publish-now drain moves this cursor.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      holder,
      schema: pluginSchemaIdent,
      tables: z.array(publishedTable).min(1).max(200),
    })
    .strict(),
  output: z.object({
    state: z.enum(["inactive", "busy", "rebuild", "batch"]),
    token: z.string().nullable(),
    more: z.boolean(),
    batches: z.array(tableBatch),
  }),
  handler: async (ctx, input, tx) => {
    const pluginId = ctx.pluginId;
    if (!pluginId) throw new Error("plugin_tables.publish_now_poll: the context names no plugin");
    const none = { token: null, more: false, batches: [] };
    const active = (await tx.execute(sql`
      SELECT 1 AS ok FROM plugins WHERE id = ${pluginId}::uuid AND status = 'active' FOR SHARE
    `)) as unknown as unknown[];
    if (active.length === 0) return ok({ state: "inactive" as const, ...none });
    await registerConsumer(tx, input.name, pluginId);
    if (!(await claimConsumer(tx, input.name, input.holder, CLAIM_MS)))
      return ok({ state: "busy" as const, ...none });
    if (await consumerRebuildPending(tx, input.name))
      return ok({ state: "rebuild" as const, ...none });
    const batch = await pollChanges(tx, input.name, {
      filter: {
        kinds: ["plugin_storage"],
        branchId: null,
        pluginIds: [pluginId],
        pluginTables: input.tables.map((t) => t.table),
      },
      limit: BATCH,
    });
    if (batch.needsRebuild) {
      await beginConsumerRebuild(tx, input.name);
      return ok({ state: "rebuild" as const, ...none });
    }
    const idsByTable = new Map<string, Set<string>>();
    for (const c of batch.changes) {
      if (c.chatBranchId !== null || c.opName === COLLECT_OPS.store) continue;
      const table = c.table.slice(c.table.indexOf(".") + 1);
      const set = idsByTable.get(table) ?? new Set<string>();
      set.add(c.rowId);
      idsByTable.set(table, set);
    }
    const batches: TableBatch[] = [];
    for (const t of input.tables) {
      const ids = idsByTable.get(t.table);
      if (ids && ids.size > 0) batches.push(await adminRows(tx, input.schema, t, [...ids]));
    }
    return ok({ state: "batch" as const, token: batch.token, more: batch.more, batches });
  },
});

const rebuildRowsOp = defineOperation({
  name: "plugin_tables.publish_now_rows",
  // Why human-only: the publish-now rebuild's read of the admin rows.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: publishedTable,
      afterId: z.string().uuid().nullable(),
      /**
       * Ids of outside rows to check, instead of a page: answered with
       * those the admin holds.
       */
      probe: z.array(z.string().uuid()).max(BATCH),
    })
    .strict(),
  output: z.object({ batch: tableBatch, last: z.string().nullable(), known: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table.table);
    if (input.probe.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT id::text AS id FROM ${t} WHERE id = ANY(${uuidArray(input.probe)}) AND "caelo_deleted_at" IS NULL
      `)) as unknown as { id: string }[];
      return ok({
        batch: { table: input.table.table, rows: [], ids: [] },
        last: null,
        known: rows.map((r) => r.id),
      });
    }
    const after = input.afterId
      ? sql`WHERE r.id > ${input.afterId}::uuid AND r."caelo_deleted_at" IS NULL`
      : sql`WHERE r."caelo_deleted_at" IS NULL`;
    // By the column, off the primary key: ordered by the text the select
    // names `id`, each batch read and sorted every row after the cursor.
    const page = (await tx.execute(sql`
      SELECT r.id::text AS id FROM ${t} AS r ${after} ORDER BY r.id LIMIT ${BATCH}
    `)) as unknown as { id: string }[];
    const ids = page.map((r) => r.id);
    const batch =
      ids.length > 0
        ? await adminRows(tx, input.schema, input.table, ids)
        : { table: input.table.table, rows: [], ids: [] };
    return ok({ batch, last: ids.length === BATCH ? (ids.at(-1) ?? null) : null, known: [] });
  },
});

const publishOp = defineOperation({
  name: "plugin_tables.publish_rows",
  // Why human-only: only the host's publish-now drain writes outside rows the admin owns.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: publishedTable,
      /** Rows of this database's environment: written. */
      rows: z.array(outRow).max(BATCH),
      /** Ids changed in the batch that are not written here: deleted. */
      deleteIds: z.array(z.string().uuid()).max(BATCH),
    })
    .strict(),
  output: z.object({ written: z.number().int(), deleted: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table.table);
    const names = Object.keys(input.table.columns);
    let written = 0;
    let deleted = 0;
    if (input.deleteIds.length > 0) {
      const gone = (await tx.execute(sql`
        DELETE FROM ${t} WHERE id = ANY(${uuidArray(input.deleteIds)}) RETURNING id
      `)) as unknown as unknown[];
      deleted = gone.length;
    }
    if (input.rows.length > 0) {
      const both = input.table.kind === "both";
      const keep = new Set(input.table.keepPending);
      const extra: Array<readonly [string, string]> = both ? [["created_at", "timestamptz"]] : [];
      const defs = recordsetColumns(input.table.columns, extra);
      const target = ["id", ...(both ? ["created_at", "caelo_pending"] : []), ...names];
      const source = [
        "r.id",
        ...(both ? ["r.created_at", "false"] : []),
        ...names.map((n) => `r.${col(n)}`),
      ];
      const sets = names.map((n) =>
        keep.has(n)
          ? `${col(n)} = CASE WHEN t."caelo_pending" THEN t.${col(n)} ELSE EXCLUDED.${col(n)} END`
          : `${col(n)} = EXCLUDED.${col(n)}`,
      );
      const recordset = sql`jsonb_to_recordset((${JSON.stringify(input.rows)}::text)::jsonb) AS r(${defs})`;
      if (!input.table.insertMissing) {
        // Rows visitors may delete: the ones still outside take the
        // admin's values; a missing one stays missing.
        const done =
          sets.length === 0
            ? []
            : ((await tx.execute(sql`
                UPDATE ${t} AS t
                   SET ${sql.raw(sets.join(", ").replaceAll("EXCLUDED.", "r."))}
                  FROM ${recordset}
                 WHERE t.id = r.id
                RETURNING t.id
              `)) as unknown as unknown[]);
        written = done.length;
        return ok({ written, deleted });
      }
      const onConflict =
        sets.length > 0
          ? sql.raw(`ON CONFLICT (id) DO UPDATE SET ${sets.join(", ")}`)
          : sql.raw("ON CONFLICT (id) DO NOTHING");
      const done = (await tx.execute(sql`
        INSERT INTO ${t} AS t (${sql.raw(target.map(col).join(", "))})
        SELECT ${sql.raw(source.join(", "))}
          FROM ${recordset}
        ${onConflict}
        RETURNING t.id
      `)) as unknown as unknown[];
      written = done.length;
    }
    return ok({ written, deleted });
  },
});

const outsideIdsOp = defineOperation({
  name: "plugin_tables.publish_now_outside_ids",
  // Why human-only: the publish-now rebuild's read of the outside rows.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      kind: z.enum(["now", "both"]),
      afterId: z.string().uuid().nullable(),
    })
    .strict(),
  output: z.object({ ids: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    // A pending both row is a visitor's, not yet collected: not the admin's to delete.
    const waiting = input.kind === "both" ? sql`AND NOT r."caelo_pending"` : sql``;
    const after = input.afterId ? sql`AND r.id > ${input.afterId}::uuid` : sql``;
    const rows = (await tx.execute(sql`
      SELECT r.id::text AS id FROM ${t} AS r WHERE true ${waiting} ${after} ORDER BY r.id LIMIT ${BATCH}
    `)) as unknown as { id: string }[];
    return ok({ ids: rows.map((r) => r.id) });
  },
});

const commitOp = defineOperation({
  name: "plugin_tables.publish_now_commit",
  // Why human-only: only the host's publish-now drain moves this cursor.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      holder,
      /** A batch's token; null with `rebuilt`. */
      token: z.string().min(2).max(100_000).nullable(),
      /** The rebuild finished: the consumer reads the journal again. */
      rebuilt: z.boolean(),
      /** Give the claim back (the drain's last call). */
      release: z.boolean(),
    })
    .strict(),
  output: z.object({ committed: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (!(await claimConsumer(tx, input.name, input.holder, CLAIM_MS)))
      return ok({ committed: false });
    let committed = true;
    if (input.token !== null)
      committed = await commitChangesIfCurrent(tx, input.name, input.token, {
        holder: input.holder,
      });
    if (input.rebuilt) committed = await finishConsumerRebuildIfHeld(tx, input.name, input.holder);
    if (input.release) await releaseConsumer(tx, input.name, input.holder);
    return ok({ committed });
  },
});

/** The operation names, for the tests. */
export const PUBLISH_NOW_OPS = {
  poll: pollOp.name,
  rows: rebuildRowsOp.name,
  publish: publishOp.name,
  outsideIds: outsideIdsOp.name,
  commit: commitOp.name,
} as const;

/** Register the publish-now operations. Idempotent. */
export function registerPublishNowOps(registry: OperationRegistry): void {
  if (registry.has(pollOp.name)) return;
  for (const op of [pollOp, rebuildRowsOp, publishOp, outsideIdsOp, commitOp])
    registry.register(op as OperationDefinition<unknown, unknown>);
}

/** What the drain needs from the process. */
export interface PublishNowInfra {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/** What one drain did. */
export interface PublishNowReport {
  readonly written: number;
  readonly deleted: number;
  /** Another instance held the consumer the whole wait: its drain publishes. */
  readonly busy: boolean;
  /** The deadline passed with batches left: the tick publishes the rest. */
  readonly more: boolean;
}

/** This process's holder id for the publish-now consumers. */
const HOLDER = `publish-now:${process.pid}:${crypto.randomUUID()}`;

/**
 * Review of #1944 — the drain of each plugin this process runs now, so the
 * next one waits for it. Every drain of the process claims the consumer as
 * {@link HOLDER}, and a holder may claim again, so the claim keeps only
 * other instances out: two drains of one process at once could each read
 * a batch, and the one holding a row's older value could write it outside
 * after the other published the newer value and moved the cursor past it.
 */
const draining = new Map<string, Promise<void>>();

/** Run `drain` once the plugin's earlier drain in this process has ended. */
async function oneDrainAtATime<T>(pluginId: string, drain: () => Promise<T>): Promise<T> {
  const before = draining.get(pluginId) ?? Promise.resolve();
  const mine = before.then(drain);
  const ended = mine.then(
    () => undefined,
    () => undefined,
  );
  draining.set(pluginId, ended);
  try {
    return await mine;
  } finally {
    if (draining.get(pluginId) === ended) draining.delete(pluginId);
  }
}

/**
 * Publish a plugin's pending now and both changes outside: poll, write,
 * commit, until the journal has nothing more or `deadline` passes. Throws
 * when a database refuses: the cursor stays, so nothing is skipped. Drains
 * of one plugin in this process run one after the other.
 *
 * @param opts.waitForClaimMs how long to wait while another instance
 *   holds the consumer (a drain right after a write waits, so the write
 *   returns only once it is live; the tick does not)
 */
export async function drainPublishNow(
  infra: PublishNowInfra,
  plugin: { readonly pluginId: string; readonly slug: string; readonly tables: PluginTables },
  opts: { readonly deadline: number; readonly waitForClaimMs?: number },
): Promise<PublishNowReport> {
  registerPublishNowOps(infra.registry);
  const tables = publishedTablesOf(plugin.tables);
  if (tables.length === 0) return { written: 0, deleted: 0, busy: false, more: false };
  return oneDrainAtATime(plugin.pluginId, () => drainOnce(infra, plugin, tables, opts));
}

/** One drain of {@link drainPublishNow}, alone among the plugin's drains in this process. */
async function drainOnce(
  infra: PublishNowInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  tables: readonly PublishedTable[],
  opts: { readonly deadline: number; readonly waitForClaimMs?: number },
): Promise<PublishNowReport> {
  const name = publishNowConsumerName(plugin.pluginId);
  const schema = pluginTablesSchema(plugin.slug);
  const ctx = tablesContext(plugin.pluginId, "plugin-tables-publish-now");
  const sources = collectSources(infra);
  const call = async <T>(adapter: DatabaseAdapter, op: string, input: unknown): Promise<T> => {
    const r = await execute(infra.registry, adapter, ctx, op, input);
    if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
    return r.value as T;
  };
  let written = 0;
  let deleted = 0;
  const waitUntil = Date.now() + (opts.waitForClaimMs ?? 0);
  const write = async (batch: TableBatch, t: PublishedTable) => {
    for (const source of sources) {
      const rows = batch.rows.filter((r) => r.environment === source.environment).map((r) => r.row);
      const here = new Set(rows.map((r) => String(r.id)));
      const r = await call<{ written: number; deleted: number }>(source.adapter, publishOp.name, {
        schema,
        table: t,
        rows,
        deleteIds: batch.ids.filter((id) => !here.has(id)),
      });
      written += r.written;
      deleted += r.deleted;
    }
  };
  for (;;) {
    const polled = await call<z.infer<typeof pollOp.output>>(infra.adapter, pollOp.name, {
      name,
      holder: HOLDER,
      schema,
      tables,
    });
    if (polled.state === "inactive") return { written, deleted, busy: false, more: false };
    if (polled.state === "busy") {
      if (Date.now() >= waitUntil) return { written, deleted, busy: true, more: false };
      await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS));
      continue;
    }
    if (polled.state === "rebuild") {
      await rebuild(infra, { schema, tables, sources, call, write });
      await call(infra.adapter, commitOp.name, {
        name,
        holder: HOLDER,
        token: null,
        rebuilt: true,
        release: false,
      });
      continue;
    }
    for (const batch of polled.batches) {
      const t = tables.find((x) => x.table === batch.table);
      if (t) await write(batch, t);
    }
    const last = !polled.more || Date.now() >= opts.deadline;
    const { committed } = await call<{ committed: boolean }>(infra.adapter, commitOp.name, {
      name,
      holder: HOLDER,
      token: polled.token,
      rebuilt: false,
      release: last,
    });
    if (!committed) return { written, deleted, busy: true, more: false };
    if (last) return { written, deleted, busy: false, more: polled.more };
  }
}

/** Every admin row out, then every outside row the admin no longer holds deleted. */
async function rebuild(
  infra: PublishNowInfra,
  r: {
    readonly schema: string;
    readonly tables: readonly PublishedTable[];
    readonly sources: readonly CollectSource[];
    readonly call: <T>(adapter: DatabaseAdapter, op: string, input: unknown) => Promise<T>;
    readonly write: (batch: TableBatch, t: PublishedTable) => Promise<void>;
  },
): Promise<void> {
  for (const t of r.tables) {
    let after: string | null = null;
    do {
      const page: { batch: TableBatch; last: string | null } = await r.call(
        infra.adapter,
        rebuildRowsOp.name,
        { schema: r.schema, table: t, afterId: after, probe: [] },
      );
      await r.write(page.batch, t);
      after = page.last;
    } while (after !== null);
    for (const source of r.sources) {
      let outsideAfter: string | null = null;
      for (;;) {
        const { ids }: { ids: string[] } = await r.call(source.adapter, outsideIdsOp.name, {
          schema: r.schema,
          table: t.table,
          kind: t.kind,
          afterId: outsideAfter,
        });
        if (ids.length === 0) break;
        const { known }: { known: string[] } = await r.call(infra.adapter, rebuildRowsOp.name, {
          schema: r.schema,
          table: t,
          afterId: null,
          probe: ids,
        });
        const held = new Set(known);
        const gone = ids.filter((id) => !held.has(id));
        if (gone.length > 0)
          await r.call(source.adapter, publishOp.name, {
            schema: r.schema,
            table: t,
            rows: [],
            deleteIds: gone,
          });
        if (ids.length < BATCH) break;
        outsideAfter = ids.at(-1) ?? null;
      }
    }
  }
}
