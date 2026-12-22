// SPDX-License-Identifier: MPL-2.0

/**
 * Helpers that load the *current* state of a content entity for snapshot
 * emission. Called from inside a mutation op handler after the write so the
 * captured state matches what just landed on disk.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { ModuleKind } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { headOverlaySql } from "../draft.js";
import { type ModuleOriginColumns, moduleOriginOf } from "./module-origin.js";
import type {
  ContentInstanceState,
  ModuleState,
  PageLayoutState,
  PageState,
  TemplateState,
} from "./state.js";

function iso(v: string | Date | null): string | null {
  if (v === null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

export async function loadModuleState(
  tx: TransactionRunner,
  moduleId: string,
): Promise<ModuleState | null> {
  const rows = (await tx.execute(sql`
    SELECT slug, display_name, description, kind, type, html, css, js, fields, deleted_at,
           source_plugin_id::text AS source_plugin_id, source_template, source_version, source_digest
    FROM modules WHERE id = ${moduleId}::uuid LIMIT 1
  `)) as unknown as (ModuleOriginColumns & {
    slug: string;
    display_name: string;
    description: string;
    kind: ModuleKind;
    type: string | null;
    html: string;
    css: string;
    js: string;
    fields: unknown;
    deleted_at: string | Date | null;
  })[];
  const r = rows[0];
  if (!r) return null;
  const rawFields = r.fields;
  return {
    schemaVersion: 1,
    slug: r.slug,
    displayName: r.display_name,
    description: r.description,
    kind: r.kind,
    // v0.12.3 — `type` is NOT NULL post-0103; tolerate a null only for
    // an in-flight pre-migration row by falling back to slug.
    type: r.type ?? r.slug,
    html: r.html,
    css: r.css,
    js: r.js,
    fields: Array.isArray(rawFields) ? (rawFields as unknown[]) : [],
    deletedAt: iso(r.deleted_at),
    origin: moduleOriginOf(r),
  };
}

/**
 * v0.4.0 — Load page_module_content current state for snapshot emission.
 */
export async function loadPageModuleContentState(
  tx: TransactionRunner,
  pageModuleContentId: string,
): Promise<{
  schemaVersion: 1;
  pageId: string;
  blockName: string;
  position: number;
  contentValues: Record<string, unknown>;
  version: number;
} | null> {
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, block_name, position, content_values, version
    FROM page_module_content
    WHERE id = ${pageModuleContentId}::uuid
    LIMIT 1
  `)) as unknown as {
    page_id: string;
    block_name: string;
    position: number;
    content_values: unknown;
    version: number | string;
  }[];
  const r = rows[0];
  if (!r) return null;
  const raw = r.content_values;
  return {
    schemaVersion: 1,
    pageId: r.page_id,
    blockName: r.block_name,
    position: r.position,
    contentValues: (raw ?? {}) as Record<string, unknown>,
    version: typeof r.version === "string" ? Number.parseInt(r.version, 10) : r.version,
  };
}

export async function loadTemplateState(
  tx: TransactionRunner,
  templateId: string,
): Promise<TemplateState | null> {
  const rows = (await tx.execute(sql`
    SELECT slug, display_name, html, css, deleted_at
    FROM templates WHERE id = ${templateId}::uuid LIMIT 1
  `)) as unknown as {
    slug: string;
    display_name: string;
    html: string;
    css: string;
    deleted_at: string | Date | null;
  }[];
  const r = rows[0];
  if (!r) return null;
  const blocks = (await tx.execute(sql`
    SELECT name, display_name, position FROM template_blocks
    WHERE template_id = ${templateId}::uuid
    ORDER BY position ASC
  `)) as unknown as { name: string; display_name: string; position: number }[];
  return {
    schemaVersion: 1,
    slug: r.slug,
    displayName: r.display_name,
    html: r.html,
    css: r.css,
    deletedAt: iso(r.deleted_at),
    blocks: blocks.map((b) => ({
      name: b.name,
      displayName: b.display_name,
      position: b.position,
    })),
  };
}

export async function loadPageState(
  tx: TransactionRunner,
  pageId: string,
): Promise<PageState | null> {
  const rows = (await tx.execute(sql`
    SELECT slug, title, short_title, template_id, status, version, deleted_at,
           parent_page_id::text AS parent_page_id, page_type_id::text AS page_type_id,
           page_type_confirmed, properties
    FROM pages WHERE id = ${pageId}::uuid LIMIT 1
  `)) as unknown as {
    parent_page_id: string | null;
    slug: string;
    title: string;
    short_title: string;
    template_id: string;
    status: "draft" | "published";
    version: number | string;
    deleted_at: string | Date | null;
    page_type_id: string;
    page_type_confirmed: boolean;
    properties: unknown;
  }[];
  const r = rows[0];
  if (!r) return null;
  const terms = (await tx.execute(sql`
    SELECT 'caelo:term/' || list_id::text || '/' || item_id::text AS ref
    FROM page_terms WHERE page_id = ${pageId}::uuid
    ORDER BY created_at, list_id, item_id
  `)) as unknown as { ref: string }[];
  const properties = r.properties;
  return {
    schemaVersion: 1,
    slug: r.slug,
    title: r.title,
    shortTitle: r.short_title,
    templateId: r.template_id,
    status: r.status,
    version: typeof r.version === "string" ? Number.parseInt(r.version, 10) : r.version,
    deletedAt: iso(r.deleted_at),
    parentPageId: r.parent_page_id,
    pageTypeId: r.page_type_id,
    pageTypeConfirmed: r.page_type_confirmed,
    properties: (properties ?? {}) as Record<string, unknown>,
    terms: terms.map((t) => t.ref),
  };
}

/**
 * v0.10.0 — Branch-overlay variants of the live-state loaders.
 *
 * Branched-write op handlers (modules.update, pages.update, etc.) build
 * a new snapshot's `state` by combining "current entity state" with
 * "input patch". The pre-v0.10.0 implementation read "current state"
 * from the LIVE row — which works for the FIRST branched edit but
 * silently loses fields on chained ones:
 *
 *   1. Edit 1 (title='B'): live row has title='A'; snapshot 1 has
 *      state.title='B'. Live stays at 'A'.
 *   2. Edit 2 (slug='y'): live row still has title='A'; handler reads
 *      `existing.title='A'`; snapshot 2 has state.title='A',
 *      state.slug='y'. **Edit 1's 'B' is lost in snapshot 2.**
 *   3. Stage runs merge_to_main → applies the LATEST snapshot →
 *      live row.title='A'. The user's branched 'B' is gone.
 *
 * The overlay loaders fix this by preferring the LATEST branched
 * snapshot's `state` (when `chatBranchId` is set and at least one
 * branched snapshot for this entity+chat exists) over the live row.
 * Chained edits compose correctly: each new snapshot is built on top
 * of the previous branched snapshot, not the stale live row.
 *
 * When no branched snapshot exists for this entity in this chat (the
 * common N=1 case), fall through to the live-row loader — same
 * behavior as before v0.10.0.
 */
export async function loadModuleStateWithBranchOverlay(
  tx: TransactionRunner,
  moduleId: string,
  chatBranchId: string | null | undefined,
): Promise<ModuleState | null> {
  if (chatBranchId) {
    const branched = await loadBranchedModuleStates(tx, chatBranchId, [moduleId]);
    const state = branched.get(moduleId);
    if (state !== undefined) return state;
  }
  return loadModuleState(tx, moduleId);
}

/**
 * The module states a chat branch has written: the LATEST branched
 * `module_snapshots.state` per module, keyed by module id. Modules the
 * branch never edited are absent — the caller keeps the live row for
 * those.
 *
 * Branched `modules.update` never touches the live `modules` row, so this
 * is the only place a chat's own module edits are visible before publish.
 * Every branch-aware module READ (modules.get / modules.list, hence
 * read_content / edit_content / grep_content) overlays it with the same
 * "latest branched snapshot wins" rule as the write path above and the
 * preview renderer. A reader that skipped it would hand the AI main's
 * body, and the next write built on that body would clobber the branch's
 * earlier edit.
 *
 * Only PENDING snapshots count (`staged_at` / `undone_at` unset — the
 * same boundary `chat.merge_to_main` and `chat.list_pending_changes`
 * use; issue #620 made it per snapshot so a Stage of selected draft chats
 * consumes exactly what it merged). A staged snapshot is in main already
 * and another chat may since have changed the module there; overlaying it
 * would hand this chat the pre-change body and let its next write revert
 * main at the following Stage. An undone snapshot was dropped on purpose.
 *
 * @param moduleIds restrict to these ids; omit to load every module the
 *   branch touched (bounded by the branch's own edit count).
 */
export async function loadBranchedModuleStates(
  tx: TransactionRunner,
  chatBranchId: string,
  moduleIds?: readonly string[],
): Promise<Map<string, ModuleState>> {
  const out = new Map<string, ModuleState>();
  if (moduleIds !== undefined && moduleIds.length === 0) return out;
  const rows = (await tx.execute(
    headOverlaySql({
      kind: "module",
      table: "module_snapshots",
      branchId: chatBranchId,
      ...(moduleIds ? { ids: moduleIds } : {}),
    }),
  )) as unknown as { entity_id: string; state: unknown }[];
  for (const row of rows) {
    const raw = row.state as ModuleState;
    // v0.12.3 — a branched snapshot written before 0103 lacks `type`;
    // fall back to slug so downstream consumers always see a value.
    out.set(row.entity_id, raw.type ? raw : { ...raw, type: raw.slug });
  }
  return out;
}

export async function loadPageStateWithBranchOverlay(
  tx: TransactionRunner,
  pageId: string,
  chatBranchId: string | null | undefined,
): Promise<PageState | null> {
  if (chatBranchId) {
    const rows = (await tx.execute(
      headOverlaySql({
        kind: "page",
        table: "page_snapshots",
        branchId: chatBranchId,
        ids: [pageId],
      }),
    )) as unknown as { state: unknown }[];
    const row = rows[0];
    if (row !== undefined) {
      const raw = row.state;
      return raw as PageState;
    }
  }
  return loadPageState(tx, pageId);
}

/**
 * v0.10.13 — Branch-overlay variant of `loadPageLayoutState`. Returns
 * the LATEST `page_layout_snapshot` for this page on the caller's
 * chat branch if one exists, else falls through to the live
 * `page_modules` reader. Same shape as `loadPageLayoutState`.
 *
 * Why this exists: `pages.set_modules` in branched mode emits a
 * `page_layout_snapshot` and skips the live `page_modules` write. Any
 * subsequent read that doesn't union the snapshot sees STALE layout
 * — manifesting as "module X is not on page Y" when the AI chains
 * add_module_to_page → reorder_module on the same branched page.
 */
export async function loadPageLayoutStateWithBranchOverlay(
  tx: TransactionRunner,
  pageId: string,
  chatBranchId: string | null | undefined,
): Promise<PageLayoutState> {
  if (chatBranchId) {
    const rows = (await tx.execute(
      headOverlaySql({
        kind: "pageLayout",
        table: "page_layout_snapshots",
        branchId: chatBranchId,
        ids: [pageId],
      }),
    )) as unknown as { state: unknown }[];
    const row = rows[0];
    if (row !== undefined) {
      const raw = row.state;
      return raw as PageLayoutState;
    }
  }
  return loadPageLayoutState(tx, pageId);
}

/**
 * v0.12.0 — Load content_instance current state for snapshot emission.
 * Mirrors `loadModuleState`'s shape; the branch-overlay variant below
 * fixes the chained-edit regression class for the new entity kind.
 */
export async function loadContentInstanceState(
  tx: TransactionRunner,
  contentInstanceId: string,
): Promise<ContentInstanceState | null> {
  const rows = (await tx.execute(sql`
    SELECT module_id::text AS module_id, slug, display_name, "values", version, deleted_at
    FROM content_instances
    WHERE id = ${contentInstanceId}::uuid
    LIMIT 1
  `)) as unknown as {
    module_id: string;
    slug: string | null;
    display_name: string | null;
    values: unknown;
    version: number | string;
    deleted_at: string | Date | null;
  }[];
  const r = rows[0];
  if (!r) return null;
  const rawValues = r.values;
  return {
    schemaVersion: 1,
    moduleId: r.module_id,
    slug: r.slug,
    displayName: r.display_name,
    values: (rawValues ?? {}) as Record<string, unknown>,
    version: typeof r.version === "string" ? Number.parseInt(r.version, 10) : r.version,
    deletedAt: iso(r.deleted_at),
  };
}

/**
 * v0.12.0 — Branch-overlay variant. Mirrors `loadModuleStateWithBranchOverlay`
 * so chained branched edits to the same content_instance don't silently drop
 * each other's values (the v0.10.0 regression class for `modules`, applied
 * here pre-emptively).
 */
export async function loadContentInstanceStateWithBranchOverlay(
  tx: TransactionRunner,
  contentInstanceId: string,
  chatBranchId: string | null | undefined,
): Promise<ContentInstanceState | null> {
  if (chatBranchId) {
    const rows = (await tx.execute(
      headOverlaySql({
        kind: "contentInstance",
        table: "content_instance_snapshots",
        branchId: chatBranchId,
        ids: [contentInstanceId],
      }),
    )) as unknown as { state: unknown }[];
    const row = rows[0];
    if (row !== undefined) {
      const raw = row.state;
      return raw as ContentInstanceState;
    }
  }
  return loadContentInstanceState(tx, contentInstanceId);
}

/**
 * Batch form of {@link loadContentInstanceStateWithBranchOverlay} for list
 * reads: the newest pending branch snapshot state of each instance that
 * has one. Instances without a branch edit are absent from the map — the
 * caller keeps their live row.
 */
export async function loadContentInstanceBranchStates(
  tx: TransactionRunner,
  contentInstanceIds: readonly string[],
  chatBranchId: string,
): Promise<Map<string, ContentInstanceState>> {
  const out = new Map<string, ContentInstanceState>();
  if (contentInstanceIds.length === 0) return out;
  const rows = (await tx.execute(
    headOverlaySql({
      kind: "contentInstance",
      table: "content_instance_snapshots",
      branchId: chatBranchId,
      ids: contentInstanceIds,
    }),
  )) as unknown as { entity_id: string; state: unknown }[];
  for (const r of rows) {
    const raw = r.state;
    out.set(r.entity_id, raw as ContentInstanceState);
  }
  return out;
}

/**
 * #1843 — the layout state of many pages as `chatBranchId` shows them: one
 * read of the branch's pending layouts and one of the live placements of
 * the rest, where {@link loadPageLayoutStateWithBranchOverlay} reads one
 * page. A page with no placements has no blocks.
 *
 * @param pageIds lower-case page ids.
 */
export async function loadPageLayoutStatesWithBranchOverlay(
  tx: TransactionRunner,
  pageIds: readonly string[],
  chatBranchId: string | null | undefined,
): Promise<Map<string, PageLayoutState>> {
  const out = new Map<string, PageLayoutState>();
  if (pageIds.length === 0) return out;
  if (chatBranchId) {
    const rows = (await tx.execute(
      headOverlaySql({
        kind: "pageLayout",
        table: "page_layout_snapshots",
        branchId: chatBranchId,
        ids: pageIds,
      }),
    )) as unknown as { entity_id: string; state: unknown }[];
    for (const r of rows) out.set(r.entity_id, r.state as PageLayoutState);
  }
  const live = pageIds.filter((id) => !out.has(id));
  if (live.length === 0) return out;
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id,
           block_name,
           position,
           module_id::text AS module_id,
           content_instance_id::text AS content_instance_id,
           sync_mode
    FROM page_modules WHERE page_id = ANY(${uuidArray(live)})
    ORDER BY page_id ASC, block_name ASC, position ASC
  `)) as unknown as (LayoutRow & { page_id: string })[];
  const byPage = new Map<string, LayoutRow[]>();
  for (const r of rows) {
    const list = byPage.get(r.page_id);
    if (list) list.push(r);
    else byPage.set(r.page_id, [r]);
  }
  for (const id of live) out.set(id, layoutStateOf(byPage.get(id) ?? []));
  return out;
}

/** A `page_modules` row as the layout loaders read it. */
interface LayoutRow {
  block_name: string;
  position: number;
  module_id: string;
  content_instance_id: string;
  sync_mode: "synced" | "unsynced";
}

/** The layout state of one page's placements, given in (block, position) order. */
function layoutStateOf(rows: readonly LayoutRow[]): PageLayoutState {
  const grouped = new Map<
    string,
    {
      moduleIds: string[];
      placements: {
        moduleId: string;
        contentInstanceId: string;
        syncMode: "synced" | "unsynced";
      }[];
    }
  >();
  for (const r of rows) {
    const bucket = grouped.get(r.block_name) ?? { moduleIds: [], placements: [] };
    bucket.moduleIds.push(r.module_id);
    bucket.placements.push({
      moduleId: r.module_id,
      contentInstanceId: r.content_instance_id,
      syncMode: r.sync_mode,
    });
    grouped.set(r.block_name, bucket);
  }
  return {
    schemaVersion: 1,
    blocks: [...grouped.entries()].map(([blockName, b]) => ({
      blockName,
      moduleIds: b.moduleIds,
      placements: b.placements,
    })),
  };
}

export async function loadPageLayoutState(
  tx: TransactionRunner,
  pageId: string,
): Promise<PageLayoutState> {
  const rows = (await tx.execute(sql`
    SELECT block_name,
           position,
           module_id::text AS module_id,
           content_instance_id::text AS content_instance_id,
           sync_mode
    FROM page_modules WHERE page_id = ${pageId}::uuid
    ORDER BY block_name ASC, position ASC
  `)) as unknown as LayoutRow[];
  return layoutStateOf(rows);
}
