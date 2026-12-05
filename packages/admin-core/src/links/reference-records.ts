// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — the reference check kept per page.
 *
 * The check before a build read every stored link of the site into one
 * model (#1882 cut it into chunks of pages; a chat branch was still read
 * whole). Now each page's part of the check is kept for the staging target
 * (`stage_reference_pages`): its issues, and what its references read, as
 * read keys in the build record's vocabulary. A Stage checks again only the
 * pages a changed key reaches (`reference-keys.ts`), so a one-page Stage
 * reads one page's content, and the findings are put together from the pages
 * that have any.
 *
 * What a page's references read is recorded by scanning it alone: the
 * scan's model is handed to it through maps that note every lookup
 * (`recordingModel`, a key per entity, the kind's catch-all for a walk of
 * every entity), the link index records the targets it resolved, and the
 * link lookup the paths and media slugs it asked. A field added to the
 * scan's model fails to compile until it is recorded here.
 *
 * Plugin values that name no language belong to no page: they are checked
 * at every check, apart from the pages. What a finding says beyond its pages
 * (whether its content is shared, synced, nested) is read for the few
 * content places that have issues (`contentPlaceFacts`), as the chunked scan
 * adds it up (`reference-chunks.ts`).
 */

import { referenceCheckPluginIds } from "@caelo-cms/plugin-host";
import { type TransactionRunner, textArray, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { jsonbParam } from "../sql-helpers.js";
import type { LookupDigests } from "./canonicalise.js";
import { REFERENCE_CHUNK_PAGES } from "./reference-chunks.js";
import type { ReferencePlace } from "./reference-fix.js";
import {
  blockOfChromeOf,
  finishReferenceFindings,
  type ReferenceFinding,
  type ReferenceScanRecords,
  referencePageInfo,
  type ScannedIssue,
  type ScannedPlace,
} from "./reference-integrity.js";
import { reachedKeys, referenceKeyReach } from "./reference-keys.js";
import {
  loadChunk,
  type PageRecord,
  type ReferenceScope,
  rendersPlace,
  type StoredIssues,
  scanPages,
  scanSiteWide,
} from "./reference-page-scan.js";

/** Write the records of `pages`; a page the scope no longer has loses its record. */
async function storePages(
  tx: TransactionRunner,
  targetId: string,
  scanned: readonly PageRecord[],
  gone: readonly string[],
): Promise<void> {
  for (let at = 0; at < scanned.length; at += 500) {
    const rows = scanned.slice(at, at + 500).map((r) => ({
      page_id: r.pageId,
      keys: r.keys,
      issues: r.issues,
      pending_import: r.pendingImport,
    }));
    await tx.execute(sql`
      INSERT INTO stage_reference_pages (target_id, page_id, keys, issues, pending_import)
      SELECT ${targetId}::uuid, x.page_id, x.keys, x.issues, x.pending_import
      FROM jsonb_to_recordset(${jsonbParam(rows)})
        AS x(page_id uuid, keys text[], issues jsonb, pending_import boolean)
      ON CONFLICT (target_id, page_id) DO UPDATE SET keys = EXCLUDED.keys,
        issues = EXCLUDED.issues, pending_import = EXCLUDED.pending_import
    `);
  }
  if (gone.length > 0)
    await tx.execute(sql`
      DELETE FROM stage_reference_pages
      WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(gone)})
    `);
}

/**
 * Whether a content place's instance is shared: placed on more than one
 * live page, placed on one and synced, or nested. The scan of a single page
 * cannot tell; `reference-chunks.ts` adds the same up across chunks. On a
 * branch, its pending page layouts replace the placements of their pages.
 */
async function contentPlaceFacts(
  tx: TransactionRunner,
  scope: ReferenceScope,
  instanceIds: readonly string[],
): Promise<
  Map<string, { readonly placed: number; readonly synced: boolean; readonly on: string | null }>
> {
  if (instanceIds.length === 0) return new Map();
  const branch = scope.branch;
  const pendingPages = branch ? [...branch.overlays.layouts.keys()] : [];
  const visibleRow = (alias: "p" | "m") =>
    branch
      ? sql`(${sql.raw(alias)}.chat_branch_id IS NULL OR ${sql.raw(alias)}.chat_branch_id = ${branch.id}::uuid)`
      : sql`${sql.raw(alias)}.chat_branch_id IS NULL`;
  const rows = (await tx.execute(sql`
    SELECT pm.content_instance_id::text AS id, pm.page_id::text AS page_id,
           pm.module_id::text AS module_id, pm.sync_mode = 'synced' AS synced
    FROM page_modules pm
    JOIN pages p ON p.id = pm.page_id AND p.deleted_at IS NULL AND ${visibleRow("p")}
    JOIN modules m ON m.id = pm.module_id AND m.deleted_at IS NULL AND ${visibleRow("m")}
    WHERE pm.content_instance_id = ANY(${uuidArray(instanceIds)})
      AND NOT (pm.page_id = ANY(${uuidArray(pendingPages)}))
  `)) as unknown as { id: string; page_id: string; module_id: string; synced: boolean }[];
  // As the scan renders them: on a page of the scope, of a module it has.
  const live = new Set(scope.targets.pages.map((p) => p.id));
  const placements = rows
    .filter((r) => live.has(r.page_id) && scope.site.modules.has(r.module_id))
    .map((r) => ({ id: r.id, pageId: r.page_id, synced: r.synced }));
  if (branch) {
    // The pending layouts of pages the branch shows, as its scan reads them.
    const wanted = new Set(instanceIds);
    const chunk = await loadChunk(
      tx,
      scope,
      pendingPages.filter((id) => live.has(id)),
    );
    for (const list of chunk.placements.values()) {
      for (const pl of list) {
        if (pl.contentInstanceId === null || !wanted.has(pl.contentInstanceId)) continue;
        if (!scope.site.modules.has(pl.moduleId)) continue;
        placements.push({
          id: pl.contentInstanceId,
          pageId: pl.pageId,
          synced: pl.syncMode === "synced",
        });
      }
    }
  }
  const out = new Map<string, { pages: Set<string>; synced: boolean }>();
  for (const pl of placements) {
    const f = out.get(pl.id) ?? { pages: new Set<string>(), synced: false };
    f.pages.add(pl.pageId);
    f.synced ||= pl.synced;
    out.set(pl.id, f);
  }
  return new Map(
    [...out].map(([id, f]) => [
      id,
      { placed: f.pages.size, synced: f.synced, on: [...f.pages].sort()[0] ?? null },
    ]),
  );
}

/** The pages other than `except` whose references read instance `id`. */
async function readersOfInstance(
  tx: TransactionRunner,
  targetId: string,
  id: string,
  except: string | null,
  overrides: ReadonlyMap<string, PageRecord | null>,
): Promise<string[]> {
  const key = `instance:${id}`;
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id FROM stage_reference_pages
    WHERE target_id = ${targetId}::uuid AND keys @> ${textArray([key])}
  `)) as unknown as { page_id: string }[];
  const readers = new Set(rows.map((r) => r.page_id).filter((p) => !overrides.has(p)));
  for (const [pageId, r] of overrides) if (r?.keys.includes(key)) readers.add(pageId);
  readers.delete(except ?? "");
  return [...readers];
}

/**
 * The findings of the target's records: the issues of every page that has
 * any, with their places as the whole site shows them, and the plugin
 * values of no language.
 */
async function findingsOfRecords(
  tx: TransactionRunner,
  targetId: string,
  scope: ReferenceScope,
  siteWide: ReferenceScanRecords,
  /** Pages checked again in this scope that are not stored (null: the page is not in it). */
  overrides: ReadonlyMap<string, PageRecord | null> = new Map(),
): Promise<ReferenceFinding[]> {
  const stored = (await tx.execute(sql`
    SELECT page_id::text AS page_id, issues FROM stage_reference_pages
    WHERE target_id = ${targetId}::uuid AND issues IS NOT NULL
  `)) as unknown as { page_id: string; issues: StoredIssues }[];
  const rows = [
    ...stored.filter((r) => !overrides.has(r.page_id)),
    ...[...overrides].flatMap(([pageId, r]) =>
      r?.issues ? [{ page_id: pageId, issues: r.issues }] : [],
    ),
  ];
  const issues = new Map<string, ScannedIssue & { readonly pages: Set<string> }>();
  const views = new Map<string, { place: ReferencePlace; synced: boolean; pages: Set<string> }>();
  for (const row of rows) {
    for (const i of row.issues.issues) {
      const into = issues.get(i.key);
      if (into) into.pages.add(row.page_id);
      else issues.set(i.key, { ...i, pages: new Set([row.page_id]) });
      const view = row.issues.places[i.placeKey];
      if (!view) throw new Error(`reference records: issue at "${i.placeKey}" has no place`);
      const known = views.get(i.placeKey);
      if (known) {
        known.pages.add(row.page_id);
        known.synced ||= view.synced;
      } else views.set(i.placeKey, { ...view, pages: new Set([row.page_id]) });
    }
  }
  // What a content place is beyond the pages with issues (see the chunked
  // scan's MergedRecords): nested only where its instance has no placement,
  // shared when placed on more than one page, synced, or nested elsewhere.
  const instances = [...views.values()].flatMap((v) =>
    v.place.kind === "content" ? [v.place.contentInstanceId] : [],
  );
  const facts = await contentPlaceFacts(tx, scope, [...new Set(instances)]);
  const places = new Map<string, ScannedPlace>();
  for (const [key, v] of views) {
    if (v.place.kind !== "content") {
      places.set(key, {
        place: v.place,
        pageCount: v.pages.size,
        siteWide: false,
        synced: v.synced,
      });
      continue;
    }
    const f = facts.get(v.place.contentInstanceId) ?? { placed: 0, synced: false, on: null };
    let pageCount = Math.max(v.pages.size, f.placed);
    if (f.placed === 1 && !f.synced && pageCount < 2) {
      // Placed once: shared only when another page renders it nested.
      const others = await readersOfInstance(
        tx,
        targetId,
        v.place.contentInstanceId,
        f.on,
        overrides,
      );
      if (others.length > 0) {
        const chunk = await loadChunk(tx, scope, others);
        if (others.some((p) => rendersPlace(scope, chunk, p, key))) pageCount = 2;
      }
    }
    places.set(key, {
      place: { ...v.place, nested: f.placed === 0 },
      pageCount,
      siteWide: false,
      synced: v.synced || f.synced,
    });
  }
  for (const [key, i] of siteWide.issues) issues.set(key, { ...i, pages: new Set(i.pages) });
  for (const [key, p] of siteWide.places) if (!places.has(key)) places.set(key, p);
  return finishReferenceFindings(
    { issues, places, blockOfChrome: blockOfChromeOf(scope.site) },
    referencePageInfo(scope.targets),
  );
}

/** The target's record state (null: none yet). */
async function referenceState(
  tx: TransactionRunner,
  targetId: string,
): Promise<{
  readonly baseRunId: string | null;
  readonly updatedByRunId: string | null;
  readonly digests: LookupDigests;
} | null> {
  const rows = (await tx.execute(sql`
    SELECT base_run_id::text AS base, updated_by_run_id::text AS updated, path_digest, host_digest
    FROM stage_reference_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as {
    base: string | null;
    updated: string | null;
    path_digest: string;
    host_digest: string;
  }[];
  const r = rows[0];
  return r
    ? {
        baseRunId: r.base,
        updatedByRunId: r.updated,
        digests: { paths: r.path_digest, hosts: r.host_digest },
      }
    : null;
}

/** The build record's base of the target now (the last Stage that ended). */
async function buildBase(tx: TransactionRunner, targetId: string): Promise<string | null> {
  const rows = (await tx.execute(sql`
    SELECT base_run_id::text AS base FROM stage_build_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as { base: string }[];
  return rows[0]?.base ?? null;
}

/** What a check of the records did, for the Stage's timings and tests. */
export interface ReferenceUpdate {
  readonly findings: ReferenceFinding[];
  /** Why every page was checked again (null: only the pages a change reached). */
  readonly everyPage: string | null;
  /** The pages checked again. */
  readonly checked: number;
}

/**
 * Bring the target's records up to date with the main line (after the
 * Stage's drain: `keysThrough` is its mark) and return the findings. Every
 * page is checked again, in chunks, when the records cannot be planned from
 * (none yet, a Stage of an older image ended since, `force`) or a changed key
 * asks for it; otherwise the pages a changed key reaches, the pages that
 * name a page an import still builds, and those whose lookups moved.
 *
 * @param runId the Stage that brings them up to date.
 */
export async function updateReferenceRecords(
  tx: TransactionRunner,
  args: {
    readonly targetId: string;
    readonly runId: string;
    readonly keysThrough: string | null;
    readonly force: string | null;
    readonly scope: ReferenceScope;
  },
): Promise<ReferenceUpdate> {
  const { targetId, scope } = args;
  const state = await referenceState(tx, targetId);
  const base = await buildBase(tx, targetId);
  let everyPage: string | null = args.force;
  if (everyPage === null && state === null) everyPage = "the link check has no record yet";
  if (
    everyPage === null &&
    state !== null &&
    base !== state.baseRunId &&
    base !== state.updatedByRunId
  ) {
    everyPage = "a Stage ended without bringing the link check's record up to date";
  }
  const reached = new Set<string>();
  const pages = new Set<string>();
  if (everyPage === null) {
    const keys = (
      (await tx.execute(sql`
        SELECT key FROM stage_changed_keys WHERE target_id = ${targetId}::uuid
          ${args.keysThrough === null ? sql`` : sql`AND first_seq <= ${args.keysThrough}::bigint`}
      `)) as unknown as { key: string }[]
    ).map((r) => r.key);
    const plugins = new Set(referenceCheckPluginIds());
    for (const key of keys) {
      const r = referenceKeyReach(key, plugins);
      if (r.reach === "every-page") {
        everyPage = r.cause;
        break;
      }
      if (r.reach === "none") continue;
      for (const k of reachedKeys(key, scope.pathOf)) reached.add(k);
      if (key.startsWith("page:")) pages.add(key.slice("page:".length));
    }
  }
  if (everyPage === null && state !== null) {
    if (state.digests.paths !== scope.lookup.digests.paths) reached.add("lookup:path");
    if (state.digests.hosts !== scope.lookup.digests.hosts) reached.add("lookup:host");
  }
  let checked: number;
  if (everyPage !== null) {
    await tx.execute(sql`DELETE FROM stage_reference_pages WHERE target_id = ${targetId}::uuid`);
    for (let at = 0; at < scope.scanOrder.length; at += REFERENCE_CHUNK_PAGES) {
      const slice = scope.scanOrder.slice(at, at + REFERENCE_CHUNK_PAGES);
      await storePages(tx, targetId, await scanPages(tx, scope, slice), []);
    }
    checked = scope.scanOrder.length;
  } else {
    const readers = (await tx.execute(sql`
      SELECT page_id::text AS page_id FROM stage_reference_pages
      WHERE target_id = ${targetId}::uuid
        AND (keys && ${textArray([...reached])} OR pending_import)
    `)) as unknown as { page_id: string }[];
    for (const r of readers) pages.add(r.page_id);
    const live = new Set(scope.targets.pages.map((p) => p.id));
    const ids = [...pages];
    await storePages(
      tx,
      targetId,
      await scanPages(tx, scope, ids),
      ids.filter((id) => !live.has(id)),
    );
    checked = ids.length;
  }
  await tx.execute(sql`
    INSERT INTO stage_reference_state
      (target_id, base_run_id, updated_by_run_id, path_digest, host_digest, updated_at)
    VALUES (${targetId}::uuid, ${base}::uuid, ${args.runId}::uuid,
            ${scope.lookup.digests.paths}, ${scope.lookup.digests.hosts}, clock_timestamp())
    ON CONFLICT (target_id) DO UPDATE SET base_run_id = EXCLUDED.base_run_id,
      updated_by_run_id = EXCLUDED.updated_by_run_id, path_digest = EXCLUDED.path_digest,
      host_digest = EXCLUDED.host_digest, updated_at = EXCLUDED.updated_at
  `);
  return {
    findings: await findingsOfRecords(tx, targetId, scope, scanSiteWide(scope)),
    everyPage,
    checked,
  };
}

/**
 * The journal kind each kind of the draft head stands for, as a branch's
 * pending change reaches the reference check. `theme` renders no link.
 */
const PENDING_KEYS: Readonly<Record<string, (e: PendingEntity) => readonly string[] | null>> = {
  page: (e) => [`page:${e.entity_id}`],
  pageLayout: (e) => [`page:${e.entity_id}`],
  contentInstance: (e) => [`instance:${e.entity_id}`],
  module: (e) => [`module:${e.entity_id}`],
  list: (e) => [`list:${e.entity_id}`, "lists:*"],
  pluginRow: (e) =>
    e.plugin_id === null ? null : [`pluginTable:${e.plugin_id}/${e.table_name ?? "*"}`],
  theme: () => [],
};

interface PendingEntity {
  readonly entity_kind: string;
  readonly entity_id: string;
  readonly plugin_id: string | null;
  readonly table_name: string | null;
}

/**
 * #1926 — the findings of `scope` from the target's records, without writing
 * them: the stored pages, but those a change reaches (a main-line change the
 * last Stage did not apply, and a branch's pending changes) are checked
 * again in the scope's view. Null when the records cannot serve it (none
 * yet, a Stage of an older image ended since, a change of a kind the check
 * does not follow page by page): the caller checks the whole scope.
 */
export async function findingsFromRecords(
  tx: TransactionRunner,
  targetId: string,
  scope: ReferenceScope,
  /** The main-line changes still in the journal (`undrainedStageKeys`). */
  undrained: readonly string[],
): Promise<ReferenceFinding[] | null> {
  const state = await referenceState(tx, targetId);
  if (state === null) return null;
  const base = await buildBase(tx, targetId);
  if (base !== state.baseRunId && base !== state.updatedByRunId) return null;
  const keys = (
    (await tx.execute(sql`
      SELECT key FROM stage_changed_keys WHERE target_id = ${targetId}::uuid
    `)) as unknown as { key: string }[]
  ).map((r) => r.key);
  keys.push(...undrained);
  if (scope.branch) {
    const pending = (await tx.execute(sql`
      SELECT entity_kind, entity_id::text AS entity_id, plugin_id::text AS plugin_id, table_name
      FROM draft_pending_entities WHERE chat_branch_id = ${scope.branch.id}::uuid
    `)) as unknown as PendingEntity[];
    for (const e of pending) {
      const k = PENDING_KEYS[e.entity_kind]?.(e);
      if (k === null || k === undefined) return null;
      keys.push(...k);
    }
  }
  const plugins = new Set(referenceCheckPluginIds());
  const reached = new Set<string>();
  const pages = new Set<string>();
  for (const key of keys) {
    const r = referenceKeyReach(key, plugins);
    if (r.reach === "every-page") return null;
    if (r.reach === "none") continue;
    for (const k of reachedKeys(key, scope.pathOf)) reached.add(k);
    if (key.startsWith("page:")) pages.add(key.slice("page:".length));
  }
  if (state.digests.paths !== scope.lookup.digests.paths) reached.add("lookup:path");
  if (state.digests.hosts !== scope.lookup.digests.hosts) reached.add("lookup:host");
  const readers = (await tx.execute(sql`
    SELECT page_id::text AS page_id FROM stage_reference_pages
    WHERE target_id = ${targetId}::uuid AND (keys && ${textArray([...reached])} OR pending_import)
  `)) as unknown as { page_id: string }[];
  for (const r of readers) pages.add(r.page_id);
  const scanned = await scanPages(tx, scope, [...pages]);
  const overrides = new Map<string, PageRecord | null>([...pages].map((id) => [id, null]));
  for (const r of scanned) overrides.set(r.pageId, r);
  return findingsOfRecords(tx, targetId, scope, scanSiteWide(scope), overrides);
}
