// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #724 (rollout F) — everything the reference-integrity check reads:
 * every place a stored link can live, as one scope sees it.
 *
 * Places (CLAUDE.md §1A — the check names them in the operator's terms):
 *   - page placements: the module, its content instance's values, and the
 *     field defaults a value-less field renders;
 *   - nested modules (`module` / `module-list` values) below them;
 *   - layouts: their HTML and their chrome modules (whose content lives in
 *     the field defaults — layout placements have no content instance);
 *   - templates: their HTML;
 *   - lists (epic #1107): shared lists' entries, list types' source
 *     defaults, and pages' terms and properties — what `list` fields,
 *     queries and `{{page.*}}` render;
 *   - plugin storage, through the plugins' `linkLocationsOperation` hook
 *     (the same hook the link migration, rollout E, uses).
 *
 * Scope: `null` is the main line — what Stage merges onto and Publish live
 * ships. A chat branch is the draft as that chat's preview shows it: the
 * branch's created rows plus the latest pending snapshot of every entity
 * it edited (the same selection the Stage merge replays), so the AI can
 * verify a fix before it stages.
 *
 * Bounded: one query per entity kind (plus one overlay query per kind on a
 * branch), independent of the number of pages — the same shape as the
 * static build's loaders. The pages are read once (`loadPageRows`), and the
 * reference check hands the same rows to its link targets (#1594).
 */

import { collectPluginLinkLocations, MAIN_RENDER, withPluginScope } from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  type ListItem,
  type ListTypeDef,
  MODULE_FIELD_KINDS,
  type ModuleFieldKind,
} from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { headOverlaySql } from "../draft.js";
import { loadPageRows, type PageRows, pagesInViewOf } from "../lists/pages-view.js";
import { loadListEntities } from "../lists/store.js";
import { effectiveLayoutModulesSql } from "../ops/content/layout-overlay.js";
import {
  parseAndUpgradeModuleState,
  parseAndUpgradePageLayoutState,
  parseAndUpgradeTemplateState,
} from "../snapshots/state-schemas.js";

/** A declared module field, as far as link scanning needs it. */
export interface SourceField {
  readonly name: string;
  readonly kind: ModuleFieldKind;
  readonly default?: unknown;
}

const FIELD_KINDS: ReadonlySet<string> = new Set(MODULE_FIELD_KINDS);

export interface SourceModule {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly html: string;
  readonly fields: readonly SourceField[];
}

export interface SourceInstance {
  readonly id: string;
  readonly moduleId: string;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface SourcePlacement {
  readonly pageId: string;
  readonly blockName: string;
  readonly moduleId: string;
  /** Null for a pre-v0.12 placement that renders its module's defaults. */
  readonly contentInstanceId: string | null;
  /**
   * `synced`: the placement shows the shared instance row, so a fix goes
   * to the instance (set_page_module_content_many refuses a synced placement).
   * Null when there is no instance.
   */
  readonly syncMode: "synced" | "unsynced" | null;
}

export interface SourceTemplate {
  readonly id: string;
  readonly name: string;
  readonly html: string;
  readonly layoutId: string | null;
}

export interface SourceLayout {
  readonly id: string;
  readonly name: string;
  readonly html: string;
  /** Chrome modules per block, in render order. */
  readonly blocks: readonly { readonly blockName: string; readonly moduleIds: readonly string[] }[];
}

/** One plugin-stored value that may carry links. */
export interface SourcePluginValue {
  readonly pluginSlug: string;
  /**
   * Review of #1926 — where the value is stored (`<table>/<row id>/<column>`
   * of the plugin's schema): its place's identity in the check, the same
   * whatever else the plugin names.
   */
  readonly location: string;
  /** Operator-facing ("German footer — layout main"), from the plugin. */
  readonly label: string;
  readonly value: unknown;
  /** Present when the value is a module content-values object. */
  readonly fields: readonly SourceField[] | null;
  /** #1240 — the place in an operator's words, when the plugin names one. */
  readonly area: string | null;
  /** #1240 — the page variant the value renders in (a language's own chrome). */
  readonly variant: string | null;
  /** #1240 — the placement it takes the place of on that variant's pages. */
  readonly replaces:
    | { readonly layoutId: string; readonly blockName: string; readonly position: number }
    | { readonly contentInstanceId: string }
    | null;
  /** The module the location names; with a layout `replaces`, it replaces the source's. */
  readonly moduleId?: string;
}

/** A shared list (epic #1107) as the scope sees it. */
export interface SourceList {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly listTypeId: string;
  readonly items: readonly ListItem[];
}

/** A list type as the scope sees it. */
export interface SourceListType {
  readonly id: string;
  readonly slug: string;
  readonly def: ListTypeDef;
}

/** A page's list data: what `{{page.props.*}}` and page queries read. */
export interface SourcePageData {
  readonly properties: Readonly<Record<string, unknown>>;
  /** `caelo:term/<listId>/<itemId>` */
  readonly terms: readonly string[];
}

/** Every link-carrying surface of one scope. */
export interface ReferenceSourceModel {
  /** Page id → its template (live pages of the scope only). */
  readonly pageTemplates: ReadonlyMap<string, string>;
  readonly placements: readonly SourcePlacement[];
  readonly modules: ReadonlyMap<string, SourceModule>;
  readonly instances: ReadonlyMap<string, SourceInstance>;
  readonly templates: ReadonlyMap<string, SourceTemplate>;
  readonly layouts: ReadonlyMap<string, SourceLayout>;
  readonly plugins: readonly SourcePluginValue[];
  /** Shared lists by id (deleted ones absent). */
  readonly lists: ReadonlyMap<string, SourceList>;
  /** List types by id (deleted ones absent). */
  readonly listTypes: ReadonlyMap<string, SourceListType>;
  /** Page id → its properties and terms (pages of the scope). */
  readonly pageData: ReadonlyMap<string, SourcePageData>;
}

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Narrow a stored `fields` array to the declared fields it holds. */
export function parseSourceFields(raw: unknown): SourceField[] {
  if (!Array.isArray(raw)) return [];
  const out: SourceField[] = [];
  for (const f of raw) {
    if (f === null || typeof f !== "object") continue;
    const { name, kind } = f as { name?: unknown; kind?: unknown };
    if (typeof name !== "string" || typeof kind !== "string" || !FIELD_KINDS.has(kind)) continue;
    out.push(f as SourceField);
  }
  return out;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/**
 * The shortest top-level text value {@link linkBearingValuesSql} replaces.
 * Shorter values (ids, flags, labels, refs) stay as stored.
 */
const LINK_FREE_TEXT_MIN_LENGTH = 64;
/** What a long text value without a link becomes in the check's model. */
const LINK_FREE_TEXT = "text";

/**
 * #1240 — a content instance's values as the check needs them. Every link
 * form the check finds contains a `/`: a `caelo:page|media|list|term/…`
 * reference (well-formed or not), a `/path`, an `http(s)://` URL, an HTML
 * attribute holding one of those. A long text value without one (a body
 * of copy, most richtext) can carry no finding, so it is replaced by a
 * short non-empty text in the query: the value stays truthy for the
 * sections and dispatched partials the scan renders, and the site's copy
 * never enters the admin's memory. Text with a `{{` stays, for safety.
 * Without this, the check held every page's copy at once (#1271's bar:
 * ~5 KB per page of the build-memory fixture).
 */
function linkBearingValuesSql(values: SQL): SQL {
  return sql`CASE WHEN jsonb_typeof(${values}) = 'object' THEN COALESCE((
      SELECT jsonb_object_agg(e.key, CASE
        WHEN jsonb_typeof(e.value) = 'string'
         AND length(e.value #>> '{}') >= ${LINK_FREE_TEXT_MIN_LENGTH}
         AND strpos(e.value #>> '{}', '/') = 0
         AND strpos(e.value #>> '{}', '{{') = 0
        THEN to_jsonb(${LINK_FREE_TEXT}::text)
        ELSE e.value END)
      FROM jsonb_each(${values}) e), '{}'::jsonb)
    ELSE ${values} END`;
}

/** Live rows visible to the scope (`chat_branch_id` tagged tables). */
function visible(alias: "p" | "m" | "ci" | "t" | "l", branchId: string | null) {
  const a = sql.raw(alias);
  return branchId
    ? sql`(${a}.chat_branch_id IS NULL OR ${a}.chat_branch_id = ${branchId}::uuid)`
    : sql`${a}.chat_branch_id IS NULL`;
}

type OverlayTable =
  | "module_snapshots"
  | "template_snapshots"
  | "content_instance_snapshots"
  | "page_snapshots"
  | "page_layout_snapshots";

/** The draft-head kind of each overlaid snapshot table. */
const OVERLAY_KIND = {
  module_snapshots: "module",
  template_snapshots: "template",
  content_instance_snapshots: "contentInstance",
  page_snapshots: "page",
  page_layout_snapshots: "pageLayout",
} as const satisfies Record<OverlayTable, string>;

/**
 * Latest pending snapshot state per entity of one snapshot table, through
 * the draft head (one row per pending entity, not the branch's history).
 */
async function overlay(
  tx: TransactionRunner,
  branchId: string,
  table: OverlayTable,
): Promise<Map<string, unknown>> {
  const rows = (await tx.execute(
    headOverlaySql({ kind: OVERLAY_KIND[table], table, branchId }),
  )) as unknown as { entity_id: string; state: unknown }[];
  return new Map(rows.map((r) => [r.entity_id, r.state]));
}

/**
 * The design-scale part of a scope: what renders on many pages and whose
 * size follows the site's design, not its pages (#1882). A check of some
 * pages reads it once and every page chunk shares it.
 */
export interface SiteReferenceSources {
  readonly modules: Map<string, SourceModule>;
  readonly templates: Map<string, SourceTemplate>;
  readonly layouts: ReadonlyMap<string, SourceLayout>;
  readonly lists: ReadonlyMap<string, SourceList>;
  readonly listTypes: ReadonlyMap<string, SourceListType>;
  readonly plugins: readonly SourcePluginValue[];
}

/**
 * Load the link-carrying surfaces `branchId` sees (null = main line).
 * Plugin values come from every active plugin's `linkLocationsOperation`.
 */
export async function loadReferenceSources(
  tx: TransactionRunner,
  branchId: string | null,
  opts: {
    /**
     * The scope plugins are asked for their link locations in, when it
     * differs from `branchId`. The Stage merge reads main inside its own
     * transaction right after replaying a branch: plugins answer from a
     * separate connection, so they are asked as the branch (whose rows
     * the merge just made main) and core reads the values in-transaction.
     */
    readonly pluginScopeBranchId?: string | null;
    /** The scope's page rows, when the caller read them already (`loadPageRows`). */
    readonly pageRows?: PageRows;
  } = {},
): Promise<ReferenceSourceModel> {
  const pageRows = opts.pageRows ?? (await loadPageRows(tx, branchId));
  const pageTemplates = pageTemplatesOf(pageRows);
  let placements = await loadSourcePlacements(tx, branchId, null);
  const instances = await loadSourceInstances(tx, branchId, null);
  const site = await loadSiteDesign(tx, branchId);
  if (branchId) {
    placements = await overlayBranch(tx, branchId, {
      pageTemplates,
      placements,
      modules: site.modules,
      instances,
      templates: site.templates,
    });
  }
  // Lists and list types after the overlay above, as before: the overlay
  // changes modules and templates, never them.
  const lists = await loadSourceLists(tx, branchId);
  return {
    pageTemplates,
    placements,
    instances,
    pageData: pageDataOf(pageRows),
    ...site,
    ...lists,
    plugins: await loadPluginValues(
      tx,
      branchId,
      opts.pluginScopeBranchId === undefined ? branchId : opts.pluginScopeBranchId,
      site.modules,
    ),
  };
}

/**
 * The design-scale sources of the main line ({@link SiteReferenceSources}),
 * read once for a check that scans the pages in chunks.
 *
 * @param opts.pluginScopeBranchId the scope plugins name their link
 *   locations in (see {@link loadReferenceSources}); main when absent.
 */
export async function loadMainSiteReferenceSources(
  tx: TransactionRunner,
  opts: { readonly pluginScopeBranchId?: string | null } = {},
): Promise<SiteReferenceSources> {
  const site = await loadSiteDesign(tx, null);
  const lists = await loadSourceLists(tx, null);
  return {
    ...site,
    ...lists,
    plugins: await loadPluginValues(tx, null, opts.pluginScopeBranchId ?? null, site.modules),
  };
}

/**
 * #1926 — the design-scale sources of a chat branch, read once for a check
 * that scans its pages in chunks: the main line's with the branch's pending
 * modules and templates over them.
 */
export async function loadBranchSiteReferenceSources(
  tx: TransactionRunner,
  branchId: string,
  overlays: BranchOverlays,
): Promise<SiteReferenceSources> {
  const site = await loadSiteDesign(tx, branchId);
  applyDesignOverlay(overlays, site);
  const lists = await loadSourceLists(tx, branchId);
  return {
    ...site,
    ...lists,
    plugins: await loadPluginValues(tx, branchId, branchId, site.modules),
  };
}

/** Page id → template of the scope's live pages. */
export function pageTemplatesOf(pageRows: PageRows): Map<string, string> {
  return new Map(
    pageRows.rows.filter((r) => r.deleted_at === null).map((r) => [r.id, r.template_id]),
  );
}

/** Page id → properties and terms of the scope's pages. */
export function pageDataOf(pageRows: PageRows): Map<string, SourcePageData> {
  return new Map(
    pagesInViewOf(pageRows).map((p) => [p.id, { properties: p.properties, terms: p.terms }]),
  );
}

/**
 * The placements of the scope's live pages, in render order; only those of
 * `pageIds` when given (a chunk of the main line, #1882).
 */
export async function loadSourcePlacements(
  tx: TransactionRunner,
  branchId: string | null,
  pageIds: readonly string[] | null,
): Promise<SourcePlacement[]> {
  if (pageIds !== null && pageIds.length === 0) return [];
  const only = pageIds === null ? sql`` : sql`WHERE pm.page_id = ANY(${uuidArray(pageIds)})`;
  const placementRows = (await tx.execute(sql`
    SELECT pm.page_id::text AS page_id, pm.block_name, pm.module_id::text AS module_id,
           pm.content_instance_id::text AS content_instance_id, pm.sync_mode
    FROM page_modules pm
    JOIN pages p ON p.id = pm.page_id AND p.deleted_at IS NULL AND ${visible("p", branchId)}
    ${only}
    ORDER BY pm.page_id, pm.block_name, pm.position
  `)) as unknown as {
    page_id: string;
    block_name: string;
    module_id: string;
    content_instance_id: string | null;
    sync_mode: "synced" | "unsynced" | null;
  }[];
  return placementRows.map((r) => ({
    pageId: r.page_id,
    blockName: r.block_name,
    moduleId: r.module_id,
    contentInstanceId: r.content_instance_id,
    syncMode: r.content_instance_id === null ? null : r.sync_mode,
  }));
}

/**
 * The scope's live content instances with their link-bearing values; only
 * those of `ids` when given (the instances a chunk of pages renders, #1882).
 */
export async function loadSourceInstances(
  tx: TransactionRunner,
  branchId: string | null,
  ids: readonly string[] | null,
): Promise<Map<string, SourceInstance>> {
  if (ids !== null && ids.length === 0) return new Map();
  const only = ids === null ? sql`` : sql`AND ci.id = ANY(${uuidArray(ids)})`;
  const instanceRows = (await tx.execute(sql`
    SELECT ci.id::text AS id, ci.module_id::text AS module_id,
           ${linkBearingValuesSql(sql`ci."values"`)} AS values
    FROM content_instances ci WHERE ci.deleted_at IS NULL AND ${visible("ci", branchId)} ${only}
  `)) as unknown as { id: string; module_id: string; values: unknown }[];
  return new Map(
    instanceRows.map((r) => [
      r.id,
      { id: r.id, moduleId: r.module_id, values: asRecord(r.values) },
    ]),
  );
}

/** Modules, templates and layouts (with their chrome) of the scope's live rows. */
async function loadSiteDesign(
  tx: TransactionRunner,
  branchId: string | null,
): Promise<Pick<SiteReferenceSources, "modules" | "templates" | "layouts">> {
  const moduleRows = (await tx.execute(sql`
    SELECT m.id::text AS id, m.slug, m.display_name, m.html, m.fields
    FROM modules m WHERE m.deleted_at IS NULL AND ${visible("m", branchId)}
  `)) as unknown as {
    id: string;
    slug: string;
    display_name: string;
    html: string;
    fields: unknown;
  }[];
  const modules = new Map<string, SourceModule>(
    moduleRows.map((r) => [
      r.id,
      {
        id: r.id,
        slug: r.slug,
        name: r.display_name,
        html: r.html,
        fields: parseSourceFields(r.fields),
      },
    ]),
  );

  const templateRows = (await tx.execute(sql`
    SELECT t.id::text AS id, t.display_name, t.html, t.layout_id::text AS layout_id
    FROM templates t WHERE t.deleted_at IS NULL AND ${visible("t", branchId)}
  `)) as unknown as { id: string; display_name: string; html: string; layout_id: string | null }[];
  const templates = new Map<string, SourceTemplate>(
    templateRows.map((r) => [
      r.id,
      { id: r.id, name: r.display_name, html: r.html, layoutId: r.layout_id },
    ]),
  );

  const layoutRows = (await tx.execute(sql`
    SELECT l.id::text AS id, l.display_name, l.html
    FROM layouts l WHERE l.deleted_at IS NULL AND ${visible("l", branchId)}
  `)) as unknown as { id: string; display_name: string; html: string }[];
  const layoutBlockRows = (await tx.execute(sql`
    SELECT lm.layout_id::text AS layout_id, lm.block_name, lm.module_id::text AS module_id
    FROM (${effectiveLayoutModulesSql(branchId)}) lm
    ORDER BY lm.layout_id, lm.block_name, lm.position
  `)) as unknown as { layout_id: string; block_name: string; module_id: string }[];
  const blocksByLayout = new Map<string, Map<string, string[]>>();
  for (const r of layoutBlockRows) {
    const perLayout = blocksByLayout.get(r.layout_id) ?? new Map<string, string[]>();
    perLayout.set(r.block_name, [...(perLayout.get(r.block_name) ?? []), r.module_id]);
    blocksByLayout.set(r.layout_id, perLayout);
  }
  const layouts = new Map<string, SourceLayout>(
    layoutRows.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.display_name,
        html: r.html,
        blocks: [...(blocksByLayout.get(r.id) ?? new Map<string, string[]>())].map(
          ([blockName, moduleIds]) => ({ blockName, moduleIds }),
        ),
      },
    ]),
  );
  return { modules, templates, layouts };
}

/**
 * Lists and list types through the same overlay readers the preview uses
 * (lists/store.ts).
 */
async function loadSourceLists(
  tx: TransactionRunner,
  branchId: string | null,
): Promise<Pick<SiteReferenceSources, "lists" | "listTypes">> {
  const lists = new Map<string, SourceList>(
    (await loadListEntities(tx, "list", branchId)).map((l) => [
      l.id,
      {
        id: l.id,
        slug: l.state.slug,
        name: l.state.name,
        listTypeId: l.state.listTypeId,
        items: l.state.items,
      },
    ]),
  );
  const listTypes = new Map<string, SourceListType>(
    (await loadListEntities(tx, "listType", branchId)).map((t) => [
      t.id,
      { id: t.id, slug: t.state.slug, def: t.state.definition },
    ]),
  );
  return { lists, listTypes };
}

/**
 * #1926 — a branch's pending states of what the reference scan reads, read
 * once (the draft head: one row per pending entity, so O(pending), not
 * O(site)) and applied to the main line's rows by {@link applyDesignOverlay}
 * and {@link applyPageOverlay}.
 */
export interface BranchOverlays {
  readonly modules: ReadonlyMap<string, unknown>;
  readonly templates: ReadonlyMap<string, unknown>;
  readonly instances: ReadonlyMap<string, unknown>;
  readonly pages: ReadonlyMap<string, unknown>;
  readonly layouts: ReadonlyMap<string, unknown>;
}

/** Read the branch's pending states the reference scan applies. */
export async function loadBranchOverlays(
  tx: TransactionRunner,
  branchId: string,
): Promise<BranchOverlays> {
  return {
    modules: await overlay(tx, branchId, "module_snapshots"),
    templates: await overlay(tx, branchId, "template_snapshots"),
    instances: await overlay(tx, branchId, "content_instance_snapshots"),
    pages: await overlay(tx, branchId, "page_snapshots"),
    layouts: await overlay(tx, branchId, "page_layout_snapshots"),
  };
}

/** The branch's pending modules and templates over the main line's. */
export function applyDesignOverlay(
  o: BranchOverlays,
  m: { modules: Map<string, SourceModule>; templates: Map<string, SourceTemplate> },
): void {
  for (const [id, raw] of o.modules) {
    const s = parseAndUpgradeModuleState(raw);
    if (s.deletedAt) m.modules.delete(id);
    else {
      m.modules.set(id, {
        id,
        slug: s.slug,
        name: s.displayName,
        html: s.html,
        fields: parseSourceFields(s.fields),
      });
    }
  }
  for (const [id, raw] of o.templates) {
    const s = parseAndUpgradeTemplateState(raw);
    const live = m.templates.get(id);
    if (s.deletedAt) m.templates.delete(id);
    else
      m.templates.set(id, {
        id,
        name: s.displayName,
        html: s.html,
        layoutId: live?.layoutId ?? null,
      });
  }
}

/** The branch's pending instances over the main line's. */
export function applyInstanceOverlay(
  o: BranchOverlays,
  instances: Map<string, SourceInstance>,
  only?: ReadonlySet<string>,
): void {
  for (const [id, raw] of o.instances) {
    if (only && !only.has(id.toLowerCase())) continue;
    const s = raw as { moduleId: string; values: unknown; deletedAt: string | null };
    if (s.deletedAt) instances.delete(id);
    else instances.set(id, { id, moduleId: s.moduleId, values: asRecord(s.values) });
  }
}

/**
 * The branch's pending pages and page layouts over the main line's
 * templates and placements (of the pages `pageTemplates` holds).
 */
export function applyPageOverlay(
  o: BranchOverlays,
  m: { pageTemplates: Map<string, string>; placements: readonly SourcePlacement[] },
): SourcePlacement[] {
  for (const [id, raw] of o.pages) {
    const s = raw as { templateId?: string; deletedAt?: string | null };
    if (s.deletedAt) m.pageTemplates.delete(id);
    else if (s.templateId && m.pageTemplates.has(id)) m.pageTemplates.set(id, s.templateId);
  }
  const kept = m.placements.filter(
    (p) => m.pageTemplates.has(p.pageId) && !o.layouts.has(p.pageId),
  );
  for (const [pageId, raw] of o.layouts) {
    if (!m.pageTemplates.has(pageId)) continue;
    const s = parseAndUpgradePageLayoutState(raw);
    for (const b of s.blocks) {
      if (b.placements) {
        for (const p of b.placements) {
          kept.push({
            pageId,
            blockName: b.blockName,
            moduleId: p.moduleId,
            contentInstanceId: p.contentInstanceId,
            syncMode: p.syncMode,
          });
        }
      } else {
        for (const moduleId of b.moduleIds) {
          kept.push({
            pageId,
            blockName: b.blockName,
            moduleId,
            contentInstanceId: null,
            syncMode: null,
          });
        }
      }
    }
  }
  return kept;
}

/** Apply a branch's pending states to a whole model of the scope. */
async function overlayBranch(
  tx: TransactionRunner,
  branchId: string,
  m: {
    pageTemplates: Map<string, string>;
    placements: SourcePlacement[];
    modules: Map<string, SourceModule>;
    instances: Map<string, SourceInstance>;
    templates: Map<string, SourceTemplate>;
  },
): Promise<SourcePlacement[]> {
  const o = await loadBranchOverlays(tx, branchId);
  applyDesignOverlay(o, m);
  applyInstanceOverlay(o, m.instances);
  return applyPageOverlay(o, m);
}

/**
 * Plugin-stored link values via the plugins' `linkLocationsOperation`
 * (rollout E's hook): the plugin names the places, core reads them — in
 * the plugin's RLS scope, the branch's pending row state winning on a
 * branch. A failing hook throws (CLAUDE.md §2): the check must not read
 * as clean while a plugin's links went unchecked.
 */
async function loadPluginValues(
  tx: TransactionRunner,
  branchId: string | null,
  locationScope: string | null,
  modules: ReadonlyMap<string, SourceModule>,
): Promise<SourcePluginValue[]> {
  const sets = await collectPluginLinkLocations(
    locationScope ? { chatBranchId: locationScope } : MAIN_RENDER,
  );
  const out: SourcePluginValue[] = [];
  for (const set of sets) {
    if (!IDENT_RE.test(set.schema)) {
      throw new Error(`reference integrity: refusing plugin schema identifier "${set.schema}"`);
    }
    for (const loc of set.locations) {
      const value = await withPluginScope(tx, set.pluginId, async () => {
        if (branchId) {
          const pending = (await tx.execute(
            headOverlaySql({
              kind: "pluginRow",
              table: "plugin_row_snapshots",
              branchId,
              ids: [loc.rowId],
              where: sql`d.plugin_id = ${set.pluginId}::uuid AND d.table_name = ${loc.table}`,
            }),
          )) as unknown as { state: unknown }[];
          const state = pending[0]
            ? (pending[0].state as {
                values: Record<string, unknown>;
                deletedAt: string | null;
              })
            : null;
          if (state) return state.deletedAt ? undefined : state.values[loc.column];
        }
        // Identifiers: the schema is checked above, the table against the
        // plugin's declared adminSchema and the identifier pattern
        // (collectPluginLinkLocations); the column is a bound parameter.
        const rowScope = branchId
          ? sql`(t."caelo_chat_branch_id" IS NULL OR t."caelo_chat_branch_id" = ${branchId}::uuid)`
          : sql`t."caelo_chat_branch_id" IS NULL`;
        const rows = (await tx.execute(sql`
          SELECT to_jsonb(t.*) -> ${loc.column} AS v
          FROM ${sql.raw(`"${set.schema}"."${loc.table}"`)} AS t
          WHERE t.id = ${loc.rowId}::uuid AND t."caelo_deleted_at" IS NULL AND ${rowScope}
        `)) as unknown as { v: unknown }[];
        return rows[0] === undefined ? undefined : rows[0].v;
      });
      if (value === undefined || value === null) continue;
      const fields = loc.fields
        ? parseSourceFields(loc.fields)
        : loc.moduleId
          ? (modules.get(loc.moduleId)?.fields ?? null)
          : null;
      out.push({
        pluginSlug: set.pluginSlug,
        location: `${loc.table}/${loc.rowId}/${loc.column}`,
        label: loc.label,
        value,
        fields,
        area: loc.area ?? null,
        variant: loc.variant ?? null,
        replaces: loc.replaces ?? null,
        ...(loc.moduleId ? { moduleId: loc.moduleId } : {}),
      });
    }
  }
  return out;
}
