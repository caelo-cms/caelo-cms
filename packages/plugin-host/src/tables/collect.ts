// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the collect: rows visitors wrote into a collect or both
 * table's outside twin move into its admin twin (docs/plugin-tables.md,
 * contract §2.2). One batch is claim → store → release
 * (`collect-ops.ts`); a drain repeats batches until the outside table is
 * empty or the caller's deadline passes.
 *
 * Every row the public side hands over is untrusted
 * (docs/dev/public-admin-boundary.md): each declared column is parsed
 * against its declaration, a row that does not fit is dropped and
 * counted, `created_at` is clamped to the window the table's `within`
 * allows, and `environment` is the database the row came from, never a
 * value of the row.
 *
 * When it runs: the tick drains every table that is due
 * (`runPluginCollect`), an admin read of a collect or both table from an
 * owner panel, a chat or an approved call first collects one batch per
 * environment (`collectOnRead`), and `ctx.adminQuery.collectNow(table)`
 * drains a table fully.
 */

import {
  checkColumns,
  durationMinutes,
  outsideTableColumns,
  type PluginTableDecl,
  tableDirectionKind,
} from "@caelo-cms/plugin-sdk";
import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import {
  COLLECT_BATCH_ROWS,
  COLLECT_DUE_MARGIN_MINUTES,
  type PluginTableEnvironment,
} from "@caelo-cms/shared/plugin-tables";
import { z } from "zod";
import { COLLECT_OPS, registerCollectOps } from "./collect-ops.js";
import { storageColumnType, tableValueProblem } from "./definition.js";

/** The system actor the host's table work runs as. */
export const TABLES_SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

/** The plugin a collect works for. */
export interface CollectPlugin {
  readonly pluginId: string;
  readonly slug: string;
}

/** One public database to collect from. */
export interface CollectSource {
  readonly environment: PluginTableEnvironment;
  readonly adapter: DatabaseAdapter;
}

/** What one drain of one table and environment did. */
export interface CollectReport {
  readonly collected: number;
  readonly updated: number;
  readonly dropped: number;
  /** The outside table was empty when the drain stopped. */
  readonly full: boolean;
  /** Rows claimed by the last batch when the drain stopped before empty; 0 when full. */
  readonly backlog: number;
  /** When the gateway's door closed today (validated), or null. */
  readonly cappedAt: string | null;
}

export function tablesContext(pluginId: string, requestId: string): ExecutionContext {
  return { actorId: TABLES_SYSTEM_ACTOR_ID, actorKind: "system", pluginId, requestId };
}

async function run<T>(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  op: string,
  input: unknown,
): Promise<T> {
  registerCollectOps(registry);
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

/** The schema name of a plugin's tables. */
export function pluginTablesSchema(slug: string): string {
  return `plugin_${slug.replace(/-/g, "_")}`;
}

const UUID = z.string().uuid();
const REV = z.number().int().nonnegative();
const untrustedTime = z
  .string()
  .max(64)
  .refine((s) => !Number.isNaN(Date.parse(s)));

/** One claimed row, parsed: what the store gets, or why it was dropped. */
type ParsedRow =
  | {
      readonly ok: true;
      readonly id: string;
      readonly rev: number;
      readonly row: Record<string, unknown>;
    }
  | { readonly ok: false; readonly id: string; readonly rev: number };

/**
 * Parse one claimed row against the table's declaration. Only `id`,
 * `created_at`, `caelo_rev` (both) and the declared outside columns are
 * read; everything else the public side put in the row is ignored.
 *
 * @param now the collect's clock, for the `created_at` window
 */
export function parseClaimedRow(
  table: string,
  decl: PluginTableDecl,
  raw: Readonly<Record<string, unknown>>,
  now: Date,
): ParsedRow | null {
  const id = UUID.safeParse(raw.id);
  if (!id.success) return null; // Not even an id to release by: the claim expires, the row stays.
  const kind = tableDirectionKind(decl);
  const rev = kind === "both" ? REV.safeParse(raw.caelo_rev) : { success: true as const, data: 0 };
  if (!rev.success) return { ok: false, id: id.data, rev: 0 };
  const created = untrustedTime.safeParse(raw.created_at);
  if (!created.success) return { ok: false, id: id.data, rev: rev.data };
  const within = durationMinutes(
    "collect" in decl.direction
      ? decl.direction.collect.within
      : "both" in decl.direction
        ? decl.direction.both.within
        : "24h",
  );
  // A visitor row is at most `within` old when collected; one day more
  // allows for a collect that could not run. Older or future times are
  // the public side's claim, clamped into the window.
  const earliest = now.getTime() - (within + 24 * 60) * 60_000;
  const at = Math.min(Math.max(Date.parse(created.data), earliest), now.getTime());
  const row: Record<string, unknown> = { id: id.data, created_at: new Date(at).toISOString() };
  for (const column of outsideTableColumns(decl)) row[column] = raw[column] ?? null;
  const { id: _id, created_at: _created, ...values } = row;
  if (tableValueProblem(table, decl, values) !== null)
    return { ok: false, id: id.data, rev: rev.data };
  return { ok: true, id: id.data, rev: rev.data, row };
}

/**
 * Collect one batch (at most {@link COLLECT_BATCH_ROWS} rows) of one table
 * from one public database. Idempotent: a crash anywhere leaves the claim
 * to expire and the next batch stores nothing twice.
 *
 * @returns what the batch did; `claimed < limit` means the table was empty
 */
export async function collectBatch(opts: {
  readonly registry: OperationRegistry;
  /** The admin's adapter (cms_admin). */
  readonly adapter: DatabaseAdapter;
  readonly source: CollectSource;
  readonly plugin: CollectPlugin;
  readonly table: string;
  readonly decl: PluginTableDecl;
  readonly limit?: number;
  readonly now?: () => Date;
}): Promise<{
  claimed: number;
  collected: number;
  updated: number;
  dropped: number;
  cappedAt: string | null;
}> {
  const { registry, decl, table } = opts;
  const kind = tableDirectionKind(decl);
  if (kind !== "collect" && kind !== "both")
    throw new Error(`collect: ${opts.plugin.slug}.${table} is a ${kind} table, nothing to collect`);
  const schema = pluginTablesSchema(opts.plugin.slug);
  const ctx = tablesContext(opts.plugin.pluginId, `plugin-collect-${opts.plugin.slug}`);
  const limit = opts.limit ?? COLLECT_BATCH_ROWS;
  const claim = crypto.randomUUID();
  const claimed = await run<{ rows: Record<string, unknown>[]; cappedAt: unknown }>(
    registry,
    opts.source.adapter,
    ctx,
    COLLECT_OPS.claim,
    { schema, table, kind, claim, limit },
  );
  const capped = untrustedTime.safeParse(
    claimed.cappedAt instanceof Date ? claimed.cappedAt.toISOString() : claimed.cappedAt,
  );
  const cappedAt = capped.success ? new Date(capped.data).toISOString() : null;
  if (claimed.rows.length === 0)
    return { claimed: 0, collected: 0, updated: 0, dropped: 0, cappedAt };
  const now = (opts.now ?? (() => new Date()))();
  const good: { id: string; rev: number; row: Record<string, unknown> }[] = [];
  const bad: { id: string; rev: number }[] = [];
  for (const raw of claimed.rows) {
    const parsed = parseClaimedRow(table, decl, raw, now);
    if (parsed === null) continue;
    if (parsed.ok) good.push(parsed);
    else bad.push({ id: parsed.id, rev: parsed.rev });
  }
  const columns = outsideTableColumns(decl);
  const checks = new Set(checkColumns(decl));
  const types = Object.fromEntries(
    columns.map((c) => [
      c,
      storageColumnType(decl.columns[c] as PluginTableDecl["columns"][string]),
    ]),
  );
  const update = kind === "both" ? [...(decl.visitors?.update ?? [])] : [];
  const stored = await run<{ inserted: string[]; updated: number; known: string[] }>(
    registry,
    opts.adapter,
    ctx,
    COLLECT_OPS.store,
    {
      schema,
      table,
      kind,
      environment: opts.source.environment,
      types,
      rows: good.map((g) => g.row),
      update,
      keepOnNull: update.filter((c) => !checks.has(c)),
      probe: kind === "both" ? bad.map((b) => b.id) : [],
    },
  );
  // A malformed change to a row the admin holds is not applied, but the
  // row keeps its check values outside: it is released, not deleted.
  const known = new Set(stored.known);
  await run(registry, opts.source.adapter, ctx, COLLECT_OPS.release, {
    schema,
    table,
    kind,
    claim,
    done: [...good.map((g) => ({ id: g.id, rev: g.rev })), ...bad.filter((b) => known.has(b.id))],
    dropped: bad.filter((b) => !known.has(b.id)),
    clear: kind === "both" ? columns.filter((c) => !checks.has(c)) : [],
    checks: [...checks],
  });
  return {
    claimed: claimed.rows.length,
    collected: stored.inserted.length,
    updated: stored.updated,
    dropped: bad.length,
    cappedAt,
  };
}

/**
 * Drain one table of one environment: batches until a batch comes back
 * short (the table is empty) or `deadline` passes or `maxBatches` ran.
 * Records the outcome in `plugin_collect_state`, also a failure, which it
 * then rethrows.
 */
export async function drainTable(opts: {
  readonly registry: OperationRegistry;
  readonly adapter: DatabaseAdapter;
  readonly source: CollectSource;
  readonly plugin: CollectPlugin;
  readonly table: string;
  readonly decl: PluginTableDecl;
  /** Epoch ms after which no new batch starts. */
  readonly deadline?: number;
  readonly maxBatches?: number;
  readonly now?: () => Date;
}): Promise<CollectReport> {
  const limit = COLLECT_BATCH_ROWS;
  let collected = 0;
  let updated = 0;
  let dropped = 0;
  let cappedAt: string | null = null;
  let full = false;
  let lastClaimed = 0;
  let batches = 0;
  const record = (error: string | null) =>
    run(
      opts.registry,
      opts.adapter,
      tablesContext(opts.plugin.pluginId, "plugin-collect"),
      COLLECT_OPS.record,
      {
        table: opts.table,
        environment: opts.source.environment,
        collected,
        dropped,
        backlog: full ? 0 : lastClaimed,
        full,
        cappedAt,
        error,
      },
    );
  try {
    for (;;) {
      const batch = await collectBatch({ ...opts, limit });
      batches++;
      collected += batch.collected;
      updated += batch.updated;
      dropped += batch.dropped;
      cappedAt = batch.cappedAt;
      lastClaimed = batch.claimed;
      if (batch.claimed < limit) {
        full = true;
        break;
      }
      if (opts.maxBatches !== undefined && batches >= opts.maxBatches) break;
      if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
    }
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    await record(message.slice(0, 2000)).catch(() => undefined);
    throw thrown;
  }
  await record(null);
  return { collected, updated, dropped, full, backlog: full ? 0 : lastClaimed, cappedAt };
}

/** The public databases a process collects from: live, and staging where it has one. */
export function collectSources(infra: {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
}): CollectSource[] {
  return [
    { environment: "live", adapter: infra.adapter },
    ...(infra.stagingAdapter
      ? [{ environment: "staging" as const, adapter: infra.stagingAdapter }]
      : []),
  ];
}

/**
 * The minutes after a full drain at which a table is due again: its
 * `within` less the margin, so no row waits outside longer than `within`.
 */
export function collectDueAfterMinutes(decl: PluginTableDecl): number {
  const d = decl.direction;
  const within = "collect" in d ? d.collect.within : "both" in d ? d.both.within : null;
  if (within === null) throw new Error("collectDueAfterMinutes: not a collect or both table");
  return Math.max(0, durationMinutes(within) - COLLECT_DUE_MARGIN_MINUTES);
}
