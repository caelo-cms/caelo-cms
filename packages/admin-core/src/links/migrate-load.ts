// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 (rollout E) — the reads and writes the link migration needs
 * per entity kind, on main and on chat branches. Kept apart from the
 * engine (`migrate.ts`) so each half stays readable.
 *
 * Branch model (see `draft.ts`): a chat's edits live in PENDING snapshot
 * rows tagged with its branch (`site_snapshots.chat_branch_id`, not
 * staged, not undone); reads overlay the latest one per entity, and a
 * Stage / publish applies that latest state to main. Rows a chat CREATED
 * also exist live, tagged with the branch, but reads and the merge take
 * the snapshot state — so converting a branch means appending one more
 * pending snapshot per entity with the converted state, owned by the
 * same chat task as the state it replaces (undo and selective Stage keep
 * working per chat).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";
import { pendingSnapshotSql } from "../draft.js";
import type { ContentInstanceState, ModuleState } from "../snapshots/state.js";

/**
 * Row locking for an applying run. The migration reads, converts in
 * memory and writes back; it runs at boot and from "Convert now" while
 * editors work, so an edit committed between the read and the write
 * would be overwritten with the converted OLD state. An applying run
 * therefore reads the rows it is about to write a second time, locked
 * (`ids` + `lock`), and converts what it read then: a concurrent writer
 * waits for the migration and applies on top of the converted row; one
 * already in flight commits first and the locked read sees its result.
 *
 * Only those rows, and `FOR NO KEY UPDATE` (#1996): the run changes no
 * key, so a row that only references one (a page placing a module, a
 * plugin row keyed to an instance, whose foreign-key checks take `FOR KEY
 * SHARE`) never waits for it, and the rows without a literal link, almost
 * every row of a site, are not locked at all. Locking every main-line row
 * `FOR UPDATE` in one statement made the boot run of a 50,000-page site
 * read 1.85 million instances, outlast the statement timeout and hold the
 * plugins' draft feeds until it did, at every start until it succeeded.
 * The one thing that changes: an edit in flight that adds a literal link
 * to a row without one is no longer waited for, so that link stays
 * literal. Not a practical loss: the write operations store links as
 * references since #724, so only a raw write could add one.
 * A dry run writes nothing and takes no locks, so it never blocks editors.
 */
interface LoadOptions {
  /** These rows only (the ones an applying run writes). */
  readonly ids?: readonly string[];
  /** Lock them for this transaction's write. */
  readonly lock?: boolean;
}

function lockFor(opts: LoadOptions): SQL {
  return opts.lock ? sql`FOR NO KEY UPDATE` : sql``;
}

/** Main-line content instances one read of the migration takes, in id order. */
export const INSTANCE_CHUNK = 500;

/** A main-line module as the migration reads it. */
export interface MainModuleRow {
  readonly id: string;
  readonly displayName: string;
  readonly html: string;
  readonly fields: unknown[];
}

/** Live main-line modules (not deleted, not branch-created); see {@link LoadOptions}. */
export async function loadMainModules(
  tx: TransactionRunner,
  opts: LoadOptions = {},
): Promise<MainModuleRow[]> {
  const only = opts.ids ? sql`AND m.id = ANY(${uuidArray(opts.ids)})` : sql``;
  const rows = (await tx.execute(sql`
    SELECT m.id::text AS id, m.display_name, m.html, m.fields
      FROM modules m
     WHERE m.deleted_at IS NULL AND m.chat_branch_id IS NULL ${only}
     ORDER BY m.id
     ${lockFor(opts)}
  `)) as unknown as { id: string; display_name: string; html: string; fields: unknown }[];
  return rows.map((r) => {
    const f = r.fields;
    return {
      id: r.id,
      displayName: r.display_name,
      html: r.html,
      fields: Array.isArray(f) ? f : [],
    };
  });
}

/**
 * A module's name, stored field list and HTML: the HTML decides which
 * values render as a whole link (`href="{{name}}"`, #852).
 */
export interface ModuleSchemaRow {
  readonly name: string;
  readonly fields: unknown[];
  readonly html: string;
}

/** Every module's stored field list (deleted ones too: an instance may outlive its module's deletion). */
export async function loadAllModuleFields(
  tx: TransactionRunner,
): Promise<Map<string, ModuleSchemaRow>> {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, display_name, fields, html FROM modules
  `)) as unknown as { id: string; display_name: string; fields: unknown; html: string }[];
  const out = new Map<string, ModuleSchemaRow>();
  for (const r of rows) {
    const f = r.fields;
    out.set(r.id, { name: r.display_name, fields: Array.isArray(f) ? f : [], html: r.html });
  }
  return out;
}

/** A main-line content instance as the migration reads it. */
export interface MainInstanceRow {
  readonly id: string;
  readonly moduleId: string;
  readonly label: string | null;
  readonly values: Record<string, unknown>;
}

/**
 * Live main-line content instances in id order: the next
 * {@link INSTANCE_CHUNK} after `after` (null: from the first), or exactly
 * `opts.ids`. A chunk at a time, off the primary key, so a site of any
 * size is read in statements of the same size; see {@link LoadOptions}.
 */
export async function loadMainInstances(
  tx: TransactionRunner,
  after: string | null,
  opts: LoadOptions = {},
): Promise<MainInstanceRow[]> {
  const where = opts.ids
    ? sql`AND ci.id = ANY(${uuidArray(opts.ids)})`
    : after
      ? sql`AND ci.id > ${after}::uuid`
      : sql``;
  const limit = opts.ids ? sql`` : sql`LIMIT ${INSTANCE_CHUNK}`;
  const rows = (await tx.execute(sql`
    SELECT ci.id::text AS id, ci.module_id::text AS module_id,
           COALESCE(ci.display_name, ci.slug) AS label, ci."values"
      FROM content_instances ci
     WHERE ci.deleted_at IS NULL AND ci.chat_branch_id IS NULL ${where}
     ORDER BY ci.id ${limit}
     ${lockFor(opts)}
  `)) as unknown as { id: string; module_id: string; label: string | null; values: unknown }[];
  return rows.map((r) => ({
    id: r.id,
    moduleId: r.module_id,
    label: r.label,
    values: (r.values as Record<string, unknown> | null) ?? {},
  }));
}

/** A layout as the migration reads it (main-only: layouts are not branched). */
export interface MainLayoutRow {
  readonly id: string;
  readonly displayName: string;
  readonly html: string;
}

/** Every live layout's own HTML (the page frame around the blocks); see {@link LoadOptions}. */
export async function loadMainLayouts(
  tx: TransactionRunner,
  opts: LoadOptions = {},
): Promise<MainLayoutRow[]> {
  const only = opts.ids ? sql`AND l.id = ANY(${uuidArray(opts.ids)})` : sql``;
  const rows = (await tx.execute(sql`
    SELECT l.id::text AS id, l.display_name, l.html FROM layouts l
     WHERE l.deleted_at IS NULL ${only} ORDER BY l.id
     ${lockFor(opts)}
  `)) as unknown as { id: string; display_name: string; html: string }[];
  return rows.map((r) => ({ id: r.id, displayName: r.display_name, html: r.html }));
}

/**
 * Branches with pending work that still belongs to a live chat. A
 * discarded chat's leftovers are never merged, so they are not migrated.
 */
export async function loadPendingBranches(tx: TransactionRunner): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT ss.chat_branch_id::text AS branch_id
      FROM site_snapshots ss
     WHERE ss.chat_branch_id IS NOT NULL AND ${pendingSnapshotSql()}
       AND EXISTS (
         SELECT 1 FROM chat_sessions cs
          WHERE cs.chat_branch_id = ss.chat_branch_id AND cs.discarded_at IS NULL
       )
     ORDER BY 1
  `)) as unknown as { branch_id: string }[];
  return rows.map((r) => r.branch_id);
}

/**
 * Serialize an applying run against the chats writing on `branchId`.
 * A chat's write takes its entity's `chat_entity_locks` row `FOR UPDATE`
 * before it appends a pending state (`locks.ts`), and the row stays
 * while the state is pending. Locking every lock row the branch holds
 * BEFORE reading its states means a chat write in flight commits first
 * (and is read), and one that starts later waits for the migration and
 * appends on top of the converted state — never under it.
 */
export async function lockBranchEntities(tx: TransactionRunner, branchId: string): Promise<void> {
  await tx.execute(sql`
    SELECT 1 FROM chat_entity_locks
     WHERE chat_branch_id = ${branchId}::uuid
       AND entity_kind IN ('module', 'contentInstance', 'pluginRow')
     ORDER BY entity_kind, entity_id
     FOR UPDATE
  `);
}

/** The latest pending state of one entity on a branch, with its owning chat task. */
export interface BranchState<S> {
  readonly entityId: string;
  readonly state: S;
  readonly chatTaskId: string | null;
}

const SNAPSHOT_TABLES = {
  module: { table: "module_snapshots", id: "module_id" },
  contentInstance: { table: "content_instance_snapshots", id: "content_instance_id" },
} as const;

type SnapshotKind = keyof typeof SNAPSHOT_TABLES;
type StateOf<K extends SnapshotKind> = K extends "module" ? ModuleState : ContentInstanceState;

/**
 * The latest pending state per entity of `kind` on `branchId`.
 *
 * @param ids restrict to these entities; omit for every one the branch touched.
 */
export async function loadBranchStates<K extends SnapshotKind>(
  tx: TransactionRunner,
  kind: K,
  branchId: string,
  ids?: readonly string[],
): Promise<BranchState<StateOf<K>>[]> {
  const t = SNAPSHOT_TABLES[kind];
  if (ids !== undefined && ids.length === 0) return [];
  const table = sql.raw(t.table);
  const col = sql.raw(`x.${t.id}`);
  const idFilter: SQL = ids === undefined ? sql`` : sql`AND ${col} = ANY(${uuidArray(ids)})`;
  const rows = (await tx.execute(sql`
    SELECT DISTINCT ON (${col}) ${col}::text AS id, x.state, ss.chat_task_id::text AS task
      FROM ${table} x
      JOIN site_snapshots ss ON ss.id = x.site_snapshot_id
     WHERE ss.chat_branch_id = ${branchId}::uuid AND ${pendingSnapshotSql()} ${idFilter}
     ORDER BY ${col}, ss.created_at DESC
  `)) as unknown as { id: string; state: unknown; task: string | null }[];
  return rows.map((r) => ({
    entityId: r.id,
    state: r.state as StateOf<K>,
    chatTaskId: r.task,
  }));
}

/** The chat task owning the latest pending state of each plugin row on a branch. */
export async function loadPluginRowTasks(
  tx: TransactionRunner,
  branchId: string,
  pluginId: string,
  table: string,
): Promise<Map<string, string | null>> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT ON (prs.row_id) prs.row_id::text AS row_id, ss.chat_task_id::text AS task
      FROM plugin_row_snapshots prs
      JOIN site_snapshots ss ON ss.id = prs.site_snapshot_id
     WHERE prs.plugin_id = ${pluginId}::uuid AND prs.table_name = ${table}
       AND ss.chat_branch_id = ${branchId}::uuid AND ${pendingSnapshotSql()}
     ORDER BY prs.row_id, ss.created_at DESC, prs.created_at DESC
  `)) as unknown as { row_id: string; task: string | null }[];
  return new Map(rows.map((r) => [r.row_id, r.task]));
}
