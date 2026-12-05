// SPDX-License-Identifier: MPL-2.0

/**
 * Branch-aware handlers for the private zone (`plugin_storage.*`,
 * docs/branch-aware-plugin-storage.md §3–4).
 *
 * - **Main line** (no `ctx.chatBranchId`: Owner panel, workers, approved
 *   actions): writes change the live row and record a main snapshot, so
 *   the change is revertable like any core write.
 * - **Chat branch**: an insert creates the live row tagged with the
 *   branch (stable id, invisible to main); an update or delete records
 *   the row's full new state as a branch snapshot and leaves the live
 *   row untouched. Every branch write takes the row's `pluginRow` lock,
 *   so two unmerged chats cannot diverge on one row.
 * - **Reads** on a branch overlay the branch's latest state per row onto
 *   the main-line rows; on main they return main-line rows only.
 *
 * Rows travel as `to_jsonb` so a read returns the same value shapes on
 * main and on a branch (the overlay comes from JSON snapshots).
 */

import { externalArtifactDigest } from "@caelo-cms/plugin-sandbox/artifact";
import { privateReadColumns } from "@caelo-cms/plugin-sandbox/schema";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { loadBranchOverlay } from "./branch-overlay.js";
import { type ImportView, importedRowShownSql } from "./import-rows.js";
import {
  emitPluginRowSnapshot,
  emitPluginRowSnapshots,
  loadBranchRowStates,
  type PluginRowOpKind,
  type PluginRowState,
  rowToState,
} from "./row-snapshots.js";

/**
 * Takes the `pluginRow` lock for a branch write. Supplied by the host
 * (admin-core owns chat locks); `null` means granted, a string is the
 * AI-facing reason the row is busy.
 */
export type PluginRowLocker = (
  tx: TransactionRunner,
  args: {
    readonly operation: string;
    readonly rowId: string;
    readonly chatBranchId: string;
    readonly chatTaskId: string | null;
  },
) => Promise<string | null>;

/** A parsed `list` filter; built once, applied as SQL and to overlay rows. */
export interface ListPlan {
  readonly limit: number;
  readonly orderBy: string | null;
  readonly orderDir: "asc" | "desc";
  readonly since: string | null;
  readonly before: string | null;
  /** #1213 — keyset cursor: rows whose id sorts after this one (ordered by id). */
  readonly afterId: string | null;
  readonly equals: ReadonlyArray<readonly [string, unknown]>;
  /** #1213 — per column, the values it may hold (an IN list). */
  readonly anyOf: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]>;
}

interface Target {
  readonly schema: string;
  readonly table: string;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

const table = (t: Target) => sql.raw(`"${t.schema}"."${t.table}"`);
const col = (name: string) => sql.raw(`"${name}"`);

function snapshotRef(ctx: ExecutionContext, t: Target, rowId: string) {
  if (!ctx.pluginId) throw new Error("plugin storage: no plugin id on the context");
  return { pluginId: ctx.pluginId, schema: t.schema, table: t.table, rowId };
}

/**
 * Epic #1893 — contexts of writes to a table without a draft (a format-2
 * `collect`, `both`, `publish now` or `adminOnly { draft: false }` table):
 * they act on main at once, also from a chat, take no row lock and record
 * no snapshot (docs/branch-aware-plugin-storage.md). The audit row of the
 * plugin operation and the change journal record them.
 */
const NO_DRAFT_CONTEXTS = new WeakSet<ExecutionContext>();

/** The context a write to a table without a draft runs with: no branch, no snapshot. */
export function noDraftContext(ctx: ExecutionContext): ExecutionContext {
  const { chatBranchId: _branch, chatTaskId: _task, ...rest } = ctx;
  const out: ExecutionContext = { ...rest };
  NO_DRAFT_CONTEXTS.add(out);
  return out;
}

/** Whether a write under `ctx` records plugin row snapshots (every write but one to a table without a draft). */
export function recordsRowSnapshots(ctx: ExecutionContext): boolean {
  return !NO_DRAFT_CONTEXTS.has(ctx);
}

/**
 * Epic #1893 — a write may skip the draft only on a table the database
 * itself keeps off every branch (`caelo_never_branched`, plugin-sandbox
 * tables-schema.ts), so a call cannot write a draft table's main line
 * from a chat by claiming it has no draft.
 *
 * @returns null when the table has no draft, else the reason
 */
export async function noDraftRefusal(
  tx: TransactionRunner,
  t: Target,
  operation: string,
): Promise<string | null> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS ok FROM pg_constraint
     WHERE conrelid = to_regclass(${`"${t.schema}"."${t.table}"`}) AND conname = 'caelo_never_branched'
  `)) as unknown as unknown[];
  return rows.length > 0
    ? null
    : `${operation}: ${t.table} has a draft — its writes from a chat land on the chat's branch`;
}

async function snapshot(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  opKind: PluginRowOpKind,
  t: Target,
  rowId: string,
  state: PluginRowState,
): Promise<void> {
  if (!recordsRowSnapshots(ctx)) return;
  await emitPluginRowSnapshot(tx, {
    ...snapshotRef(ctx, t, rowId),
    actorId: ctx.snapshotActorId ?? ctx.actorId,
    opKind,
    chatBranchId: ctx.chatBranchId ?? null,
    chatTaskId: ctx.chatTaskId ?? null,
    state,
  });
}

async function lock(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  locker: PluginRowLocker | undefined,
  operation: string,
  rowId: string,
): Promise<string | null> {
  if (!ctx.chatBranchId) return null;
  if (!locker) {
    // No fallback: an unlocked branch write could diverge from another chat.
    throw new Error(
      `${operation}: branch write without a row locker — the host must pass lockPluginRow in PluginHostInfra`,
    );
  }
  return locker(tx, {
    operation,
    rowId,
    chatBranchId: ctx.chatBranchId,
    chatTaskId: ctx.chatTaskId ?? null,
  });
}

async function liveRow(
  tx: TransactionRunner,
  t: Target,
  rowId: string,
  chatBranchId: string | undefined,
): Promise<Record<string, unknown> | null> {
  // A branch sees main rows plus the rows it created itself.
  const visible = chatBranchId
    ? sql`("caelo_chat_branch_id" IS NULL OR "caelo_chat_branch_id" = ${chatBranchId}::uuid)`
    : sql`"caelo_chat_branch_id" IS NULL`;
  const rows = (await tx.execute(sql`
    SELECT to_jsonb(t) AS row FROM ${table(t)} t WHERE t.id = ${rowId}::uuid AND ${visible}
  `)) as unknown as { row: Record<string, unknown> }[];
  return rows[0]?.row ?? null;
}

/** The row's current state as the caller sees it: branch overlay first, then live. */
async function currentState(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  rowId: string,
): Promise<PluginRowState | null> {
  if (ctx.chatBranchId && ctx.pluginId) {
    const branch = await loadBranchRowStates(tx, {
      pluginId: ctx.pluginId,
      table: t.table,
      chatBranchId: ctx.chatBranchId,
      rowIds: [rowId],
    });
    const state = branch.get(rowId);
    if (state) return state;
  }
  const row = await liveRow(tx, t, rowId, ctx.chatBranchId);
  return row ? rowToState(row) : null;
}

export async function privateInsert(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  cols: readonly string[],
  values: readonly ReturnType<typeof sql>[],
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<Outcome<{ id: string }>> {
  const allCols = [...cols.map((c) => `"${c}"`)];
  const allValues = [...values];
  if (ctx.chatBranchId) {
    allCols.push(`"caelo_chat_branch_id"`);
    allValues.push(sql`${ctx.chatBranchId}::uuid`);
  }
  const rows = (await tx.execute(sql`
    INSERT INTO ${table(t)} AS t (${sql.raw(allCols.join(", "))})
    VALUES (${sql.join(allValues, sql`, `)})
    RETURNING t.id::text AS id, to_jsonb(t) AS row
  `)) as unknown as { id: string; row: Record<string, unknown> }[];
  const inserted = rows[0];
  if (!inserted) return { ok: false, message: `${operation}: no id returned` };
  const busy = await lock(tx, ctx, locker, operation, inserted.id);
  if (busy) return { ok: false, message: busy };
  await snapshot(tx, ctx, "plugin_storage.insert", t, inserted.id, rowToState(inserted.row));
  return { ok: true, value: { id: inserted.id } };
}

export async function privateUpdate(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  rowId: string,
  patch: Readonly<Record<string, unknown>>,
  sets: readonly ReturnType<typeof sql>[],
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<Outcome<Record<string, never>>> {
  const busy = await lock(tx, ctx, locker, operation, rowId);
  if (busy) return { ok: false, message: busy };
  if (ctx.chatBranchId) {
    const current = await currentState(tx, ctx, t, rowId);
    if (!current || current.deletedAt !== null) return notFound(operation, rowId);
    const values = { ...current.values, ...patch, id: current.values.id };
    await snapshot(tx, ctx, "plugin_storage.update", t, rowId, {
      schemaVersion: 1,
      values,
      deletedAt: null,
      version: current.version + 1,
    });
    return { ok: true, value: {} };
  }
  const rows = (await tx.execute(sql`
    UPDATE ${table(t)} AS t
    SET ${sql.join([...sets, sql`"caelo_version" = t."caelo_version" + 1`, sql`"caelo_updated_at" = now()`], sql`, `)}
    WHERE t.id = ${rowId}::uuid AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
    RETURNING to_jsonb(t) AS row
  `)) as unknown as { row: Record<string, unknown> }[];
  const row = rows[0]?.row;
  if (!row) return notFound(operation, rowId);
  await snapshot(tx, ctx, "plugin_storage.update", t, rowId, rowToState(row));
  return { ok: true, value: {} };
}

/**
 * #1391 — one patch on many rows, as one change: every row or none (a row
 * missing, deleted or on another branch refuses the whole call), and one
 * snapshot header for all of them. On main it is one UPDATE and one
 * snapshot insert; on a chat branch each row takes its `pluginRow` lock
 * (as a single update does), the states come from two reads, and the new
 * states go into one snapshot insert. Callers abort the transaction on a
 * refusal, so a partial UPDATE never commits.
 */
export async function privateUpdateMany(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  rowIds: readonly string[],
  patch: Readonly<Record<string, unknown>>,
  sets: readonly ReturnType<typeof sql>[],
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<Outcome<{ updated: number }>> {
  if (!ctx.pluginId) throw new Error("plugin storage: no plugin id on the context");
  const ref = { pluginId: ctx.pluginId, schema: t.schema, table: t.table };
  const header = {
    ...ref,
    actorId: ctx.snapshotActorId ?? ctx.actorId,
    opKind: "plugin_storage.update" as const,
    chatBranchId: ctx.chatBranchId ?? null,
    chatTaskId: ctx.chatTaskId ?? null,
  };
  if (ctx.chatBranchId) {
    // In one order for every caller: each lock holds its row until commit,
    // so two bulk writes over the same rows in opposite orders would
    // otherwise deadlock instead of one of them getting the lock conflict.
    for (const rowId of [...rowIds].sort()) {
      const busy = await lock(tx, ctx, locker, operation, rowId);
      if (busy) return { ok: false, message: busy };
    }
    const branch = await loadBranchRowStates(tx, {
      pluginId: ctx.pluginId,
      table: t.table,
      chatBranchId: ctx.chatBranchId,
      rowIds,
    });
    const liveIds = rowIds.filter((id) => !branch.has(id));
    const live = new Map<string, PluginRowState>();
    if (liveIds.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT t.id::text AS id, to_jsonb(t) AS row FROM ${table(t)} t
        WHERE t.id = ANY(${uuidArray(liveIds)})
          AND (t."caelo_chat_branch_id" IS NULL OR t."caelo_chat_branch_id" = ${ctx.chatBranchId}::uuid)
      `)) as unknown as { id: string; row: Record<string, unknown> }[];
      for (const r of rows) live.set(r.id, rowToState(r.row));
    }
    const states: { rowId: string; state: PluginRowState }[] = [];
    const missing: string[] = [];
    for (const rowId of rowIds) {
      const current = branch.get(rowId) ?? live.get(rowId);
      if (!current || current.deletedAt !== null) {
        missing.push(rowId);
        continue;
      }
      states.push({
        rowId,
        state: {
          schemaVersion: 1,
          values: { ...current.values, ...patch, id: current.values.id },
          deletedAt: null,
          version: current.version + 1,
        },
      });
    }
    if (missing.length > 0) return notFoundMany(operation, missing);
    await emitPluginRowSnapshots(tx, { ...header, rows: states });
    return { ok: true, value: { updated: states.length } };
  }
  const rows = (await tx.execute(sql`
    UPDATE ${table(t)} AS t
    SET ${sql.join([...sets, sql`"caelo_version" = t."caelo_version" + 1`, sql`"caelo_updated_at" = now()`], sql`, `)}
    WHERE t.id = ANY(${uuidArray(rowIds)}) AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
    RETURNING t.id::text AS id, to_jsonb(t) AS row
  `)) as unknown as { id: string; row: Record<string, unknown> }[];
  if (rows.length !== rowIds.length) {
    const found = new Set(rows.map((r) => r.id));
    return notFoundMany(
      operation,
      rowIds.filter((id) => !found.has(id)),
    );
  }
  if (!recordsRowSnapshots(ctx)) return { ok: true, value: { updated: rows.length } };
  await emitPluginRowSnapshots(tx, {
    ...header,
    rows: rows.map((r) => ({ rowId: r.id, state: rowToState(r.row) })),
  });
  return { ok: true, value: { updated: rows.length } };
}

export async function privateDelete(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  rowId: string,
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<Outcome<Record<string, never>>> {
  const busy = await lock(tx, ctx, locker, operation, rowId);
  if (busy) return { ok: false, message: busy };
  if (ctx.chatBranchId) {
    const current = await currentState(tx, ctx, t, rowId);
    if (!current || current.deletedAt !== null) return notFound(operation, rowId);
    await snapshot(tx, ctx, "plugin_storage.delete", t, rowId, {
      ...current,
      deletedAt: new Date().toISOString(),
      version: current.version + 1,
    });
    return { ok: true, value: {} };
  }
  // Soft delete: the last state stays for history and revert.
  const rows = (await tx.execute(sql`
    UPDATE ${table(t)} AS t
    SET "caelo_deleted_at" = now(), "caelo_version" = t."caelo_version" + 1, "caelo_updated_at" = now()
    WHERE t.id = ${rowId}::uuid AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
    RETURNING to_jsonb(t) AS row
  `)) as unknown as { row: Record<string, unknown> }[];
  const row = rows[0]?.row;
  if (!row) return notFound(operation, rowId);
  await snapshot(tx, ctx, "plugin_storage.delete", t, rowId, rowToState(row));
  return { ok: true, value: {} };
}

/**
 * Compare-and-swap one row. On main a single UPDATE checks and writes
 * atomically. On a chat branch the live row is not the chat's state, so
 * the check runs against the branch view: the row's `pluginRow` lock
 * keeps other chats out, and `FOR UPDATE` on the live row serialises
 * concurrent swaps within this chat — the second one re-reads the first
 * one's committed branch state and loses.
 */
export async function privateCompareAndSwap(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  rowId: string,
  change: {
    readonly expected: Readonly<Record<string, unknown>>;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly conditions: readonly ReturnType<typeof sql>[];
    readonly sets: readonly ReturnType<typeof sql>[];
  },
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<Outcome<{ swapped: boolean }>> {
  if (ctx.chatBranchId) {
    const busy = await lock(tx, ctx, locker, operation, rowId);
    if (busy) return { ok: false, message: busy };
    await tx.execute(sql`SELECT id FROM ${table(t)} WHERE id = ${rowId}::uuid FOR UPDATE`);
    const current = await currentState(tx, ctx, t, rowId);
    if (!current || current.deletedAt !== null) return { ok: true, value: { swapped: false } };
    for (const [column, value] of Object.entries(change.expected)) {
      if (!jsonEqual(current.values[column] ?? null, value)) {
        return { ok: true, value: { swapped: false } };
      }
    }
    await snapshot(tx, ctx, "plugin_storage.update", t, rowId, {
      schemaVersion: 1,
      values: { ...current.values, ...change.patch, id: current.values.id },
      deletedAt: null,
      version: current.version + 1,
    });
    return { ok: true, value: { swapped: true } };
  }
  const rows = (await tx.execute(sql`
    UPDATE ${table(t)} AS t
    SET ${sql.join([...change.sets, sql`"caelo_version" = t."caelo_version" + 1`, sql`"caelo_updated_at" = now()`], sql`, `)}
    WHERE t.id = ${rowId}::uuid AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
      AND ${sql.join([...change.conditions], sql` AND `)}
    RETURNING to_jsonb(t) AS row
  `)) as unknown as { row: Record<string, unknown> }[];
  const row = rows[0]?.row;
  if (!row) return { ok: true, value: { swapped: false } };
  await snapshot(tx, ctx, "plugin_storage.update", t, rowId, rowToState(row));
  return { ok: true, value: { swapped: true } };
}

/** JSON equality as Postgres' jsonb compares: object key order does not matter. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return (
    ka.length === kb.length &&
    ka.every((k) => jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/**
 * May this plugin touch its own tables right now? Runs first in every
 * private storage operation, in the operation's own transaction: it holds
 * the plugin's registry row `FOR SHARE`, so disabling the plugin (which
 * locks that row) waits for an accepted write to commit, and no write
 * starts after the change committed.
 *
 * Every plugin holds its own `tables` without a grant (epic #1893); a
 * plugin installed as an external artifact may touch them only while that
 * exact artifact is the active one (CMS_REQUIREMENTS §14.5): the active
 * installation version, or — for a package that asks for no capability,
 * which the Owner activates without an installation review
 * (`plugins.activate`) — the artifact its registry row holds.
 *
 * A read (`access: "read"`) checks the same state without the lock: there
 * is no write for a change to wait for.
 *
 * @returns null when allowed, else the reason
 */
export function privateStorageRefusal(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  access: "read" | "write" = "write",
): Promise<string | null> {
  return privateGrantRefusal(tx, ctx, null, access);
}

/**
 * The same check for an author-side grant (`private_files`, …): plugin
 * active, and — for an installed artifact — that exact artifact active
 * with an unrevoked receipt for `capability`. `null`: the plugin's own
 * tables, which need no receipt.
 */
export async function privateGrantRefusal(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  capability: "private_files" | "image_generation" | "font_assets" | "site_media_read" | null,
  access: "read" | "write" = "write",
): Promise<string | null> {
  if (!ctx.pluginId) return "no plugin id on the context";
  // Statement 1 takes the lock (writes only). Statement 2 runs after it, so
  // under READ COMMITTED it sees whatever a finalize or revocation
  // committed while this one waited — a single statement would keep its
  // earlier snapshot for the joined rows.
  const lock = access === "write" ? sql.raw("FOR SHARE") : sql.raw("");
  const plugin = (await tx.execute(sql`
    SELECT status FROM plugins WHERE id = ${ctx.pluginId}::uuid ${lock}
  `)) as unknown as { status: string }[];
  if (plugin[0]?.status !== "active") return "the plugin is not active";
  const granted =
    capability === null
      ? sql`true`
      : sql`EXISTS (
             SELECT 1 FROM plugin_capability_grants g
             WHERE g.plugin_id = v.plugin_id AND g.artifact_digest = v.artifact_digest
               AND g.capability = ${capability} AND g.revoked_at IS NULL
           )`;
  const rows = (await tx.execute(sql`
    SELECT v.artifact_digest, ${granted} AS granted
    FROM plugin_installation_versions v
    WHERE v.plugin_id = ${ctx.pluginId}::uuid AND v.status = 'active'
  `)) as unknown as { artifact_digest: string; granted: boolean }[];
  const active = rows[0];
  if (ctx.pluginArtifactDigest !== undefined) {
    // An installed artifact may write only while it is the active,
    // granted one — not a successor finalised while it was running.
    const running = active
      ? active.artifact_digest
      : capability === null
        ? await registryArtifactDigest(tx, ctx.pluginId)
        : null;
    if (running !== ctx.pluginArtifactDigest) {
      return "this plugin version is no longer the active one — reload it";
    }
  }
  if (active && !active.granted && capability !== null) {
    const what = {
      private_files: "private files",
      image_generation: "image generation",
      font_assets: "the font library",
      site_media_read: "site media read access",
    }[capability];
    return `the Owner has not granted (or has revoked) ${what} for this plugin version`;
  }
  return null;
}

/**
 * The artifact a plugin's registry row holds (its manifest and source), as
 * `plugin_external.approval` digests it: the running artifact of a
 * package the Owner activated without an installation review. Read in the
 * transaction that locked the row, so it is the state the check holds.
 */
async function registryArtifactDigest(
  tx: TransactionRunner,
  pluginId: string,
): Promise<string | null> {
  const rows = (await tx.execute(sql`
    SELECT manifest_json, source_code FROM plugins WHERE id = ${pluginId}::uuid
  `)) as unknown as { manifest_json: unknown; source_code: string | null }[];
  const row = rows[0];
  return row?.source_code ? externalArtifactDigest(row.manifest_json, row.source_code) : null;
}

function notFoundMany(
  operation: string,
  rowIds: readonly string[],
): { ok: false; message: string } {
  const named = rowIds.slice(0, 5).join(", ");
  const more = rowIds.length > 5 ? ` and ${rowIds.length - 5} more` : "";
  return {
    ok: false,
    message: `${operation}: rows ${named}${more} not found (or already deleted) — nothing was updated; list the table to get current ids and send the call again without them`,
  };
}

function notFound(operation: string, rowId: string): { ok: false; message: string } {
  return {
    ok: false,
    message: `${operation}: row ${rowId} not found (or already deleted) — list the table to get current ids`,
  };
}

/**
 * A row as JSON built from named columns only — never `to_jsonb(t)`: a
 * column a plugin update dropped from its spec (plugin-sandbox
 * `privateReadColumns`) must not come back in a list. `jsonb_build_object` takes
 * at most 100 arguments, so the pairs are built in chunks and merged.
 */
function declaredRowJson(columns: Readonly<Record<string, string>>) {
  const names = privateReadColumns(columns);
  const chunks: ReturnType<typeof sql>[] = [];
  for (let i = 0; i < names.length; i += 40) {
    const pairs = names.slice(i, i + 40).map((n) => sql`${n}::text, t.${col(n)}`);
    chunks.push(sql`jsonb_build_object(${sql.join(pairs, sql`, `)})`);
  }
  return sql.join(chunks, sql` || `);
}

/**
 * The main-line statement of a private-zone `list`: live rows not on a
 * branch, minus the rows the caller's branch overlays (`excludedIds`).
 * Its first two conditions are the predicate of every declared index of
 * the zone (`PRIVATE_LIVE_ROW_PREDICATE`, plugin-sandbox), so the planner
 * can use them. Exported so the index tests EXPLAIN exactly what runs.
 */
export function privateListSql(
  t: Target & {
    readonly columns: Readonly<Record<string, string>>;
    /** Epic #1893 — a format-2 table's read: which imported rows it shows. */
    readonly importView?: ImportView | undefined;
  },
  plan: ListPlan,
  excludedIds: readonly string[],
) {
  const wheres = [sql`t."caelo_deleted_at" IS NULL`, sql`t."caelo_chat_branch_id" IS NULL`];
  // Rows the branch touched come from the overlay instead.
  if (excludedIds.length > 0) {
    wheres.push(sql`t.id <> ALL(${uuidArray([...excludedIds])})`);
  }
  if (t.importView) wheres.push(importedRowShownSql("t", t.importView));
  if (plan.since !== null) wheres.push(sql`t."created_at" > ${plan.since}`);
  if (plan.before !== null) wheres.push(sql`t."created_at" < ${plan.before}`);
  if (plan.afterId !== null) wheres.push(sql`t.id > ${plan.afterId}::uuid`);
  for (const [k, v] of plan.equals) {
    wheres.push(v === null ? sql`t.${col(k)} IS NULL` : sql`t.${col(k)} = ${v}`);
  }
  for (const [k, values] of plan.anyOf) {
    wheres.push(
      values.length === 0
        ? sql`FALSE`
        : // caelo:bounded-list parseAnyOf caps one column at ANY_OF_MAX (1000) values, and they bind typed (string | number | boolean)
          sql`t.${col(k)} IN (${sql.join(
            values.map((v) => sql`${v}`),
            sql`, `,
          )})`,
    );
  }
  const orderSql = plan.orderBy
    ? sql.raw(`ORDER BY t."${plan.orderBy}" ${plan.orderDir.toUpperCase()}`)
    : sql.raw("");
  return sql`
    SELECT ${declaredRowJson(t.columns)} AS row FROM ${table(t)} t
    WHERE ${sql.join(wheres, sql` AND `)} ${orderSql} ${sql.raw(`LIMIT ${plan.limit}`)}
  `;
}

export async function privateList(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target & {
    readonly columns: Readonly<Record<string, string>>;
    readonly importView?: ImportView | undefined;
  },
  plan: ListPlan,
): Promise<Record<string, unknown>[]> {
  // #1669 — the branch's pending rows of the table, carried by the journal
  // between reads instead of read in full on every list.
  const overlay: ReadonlyMap<string, PluginRowState> =
    ctx.chatBranchId && ctx.pluginId
      ? await loadBranchOverlay(tx, {
          pluginId: ctx.pluginId,
          table: t.table,
          chatBranchId: ctx.chatBranchId,
        })
      : new Map<string, PluginRowState>();

  const rows = (await tx.execute(privateListSql(t, plan, [...overlay.keys()]))) as unknown as {
    row: Record<string, unknown>;
  }[];
  const main = rows.map((r) => rowToState(r.row).values);
  if (overlay.size === 0) return main;

  // The overlay is remembered across reads (#1669): hand out copies, so a
  // caller that changes a returned row cannot change what later reads see.
  const branchRows = [...overlay.values()]
    .filter((s) => s.deletedAt === null && matches(s.values, plan))
    .map((s) => structuredClone(s.values) as Record<string, unknown>);
  const merged = [...main, ...branchRows];
  if (plan.orderBy) {
    const key = plan.orderBy;
    const dir = plan.orderDir === "asc" ? 1 : -1;
    merged.sort((a, b) => dir * compare(a[key], b[key]));
  }
  return merged.slice(0, plan.limit);
}

function matches(values: Readonly<Record<string, unknown>>, plan: ListPlan): boolean {
  if (plan.since !== null && !(compare(values.created_at, plan.since) > 0)) return false;
  if (plan.before !== null && !(compare(values.created_at, plan.before) < 0)) return false;
  // Lowercase hex compares like Postgres orders uuids (bytewise), so a
  // branch row merges into the same keyset page the SQL half would put it.
  if (plan.afterId !== null && !(String(values.id).toLowerCase() > plan.afterId)) return false;
  if (!plan.anyOf.every(([k, list]) => list.some((v) => sameValue(values[k], v)))) return false;
  return plan.equals.every(([k, v]) => sameValue(values[k], v));
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a === "object" || typeof b === "object") return jsonEqual(a, b);
  return String(a) === String(b);
}

/** Order like Postgres for the shapes `to_jsonb` yields: numbers, strings (incl. ISO timestamps), booleans; NULLs last. */
function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string" && isTimestamp(a) && isTimestamp(b)) {
    return Date.parse(a) - Date.parse(b);
  }
  return String(a) < String(b) ? -1 : 1;
}

function isTimestamp(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s));
}

/**
 * #1659 — the helpers `privateUpsert` (private-upsert.ts) composes the same
 * way the writes above do: the branch lock and the overlay filter.
 */
export { lock as lockPrivateRow, matches as overlayRowMatches };
