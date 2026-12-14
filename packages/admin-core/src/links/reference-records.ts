// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — the reference check kept per page.
 *
 * The check before a build read every stored link of the site into one
 * model (#1882 cut it into chunks of pages; a chat branch was still read
 * whole). Now each page's part of the check is kept for the staging target
 * (`stage_reference_pages`): its issues, what its references read, as read
 * keys in the build record's vocabulary, and what a link to it reads of it
 * (its target face). A Stage checks again only the pages a changed key
 * reaches (`reference-keys.ts`), a chunk of pages at a time, so a one-page
 * Stage reads one page's content, and the findings are put together from
 * the pages that have any.
 *
 * What a page's references read is recorded by scanning it alone: the
 * scan's model is handed to it through maps that note every lookup
 * (`recordingModel`, a key per entity, the kind's catch-all for a walk of
 * every entity), the link index records the targets it resolved, and the
 * link lookup the paths and media slugs it asked. A field added to the
 * scan's model fails to compile until it is recorded here.
 *
 * Review of #1926 — the records say what wrote them (`check_fingerprint`:
 * Caelo's release, the check's code, the reference plugins it ran with):
 * another check, or one that ran without a plugin it reads, checks every
 * page again, on the main line and in a branch's read. What the reference
 * plugins hand the check (each page's language and group, their link
 * locations' values) is compared by its digest, so a plugin write that
 * moves none of it checks no page again.
 *
 * Plugin values that name no language belong to no page: they are checked
 * at every check, apart from the pages. What a finding says beyond its pages
 * (whether its content is shared, synced, nested) is read for the few
 * content places that have issues (`contentPlaceFacts`), as the chunked scan
 * adds it up (`reference-chunks.ts`).
 */

import { createHash } from "node:crypto";
import { referenceCheckPluginIds, referenceCheckPlugins } from "@caelo-cms/plugin-host";
import { executeWithCustomPlan, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { CAELO_VERSION, type LinkPageVariant } from "@caelo-cms/shared";
import {
  applyKeyRows,
  dropKeyRowsOf,
  holdsKeyRows,
  holdsKeys,
  keyStatesOf,
  prepareKeyRows,
  readerPairsOf,
  readersOf,
  rebuildKeyRows,
} from "@caelo-cms/static-generator";
import { type SQL, sql } from "drizzle-orm";
import { jsonbParam } from "../sql-helpers.js";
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
import { faceKeys, reachedKeys, referenceKeyReach } from "./reference-keys.js";
import {
  loadChunk,
  type PageRecord,
  type ReferenceScope,
  rendersPlace,
  type StoredIssues,
  scanPages,
  scanSiteWide,
  storedIssuesSchema,
  type TargetFace,
  targetFaceOf,
} from "./reference-page-scan.js";

/**
 * Bumped when what the check finds changes in a way the digest of its code
 * cannot see (a change in a package it calls whose functions are not
 * hashed below), and when a kind becomes precise (`STORED_KEY_PREFIXES`):
 * 3 — #1960, the records keep `media:` and `mediaSlug:` keys.
 */
const REFERENCE_CHECK_EPOCH = 3;

/** Canonical JSON: object keys sorted, so equal values give equal text. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

/**
 * Review of #1926 — the SHA-256 of the check's code: every source file in
 * the import closure of this file (across the workspace packages, each
 * imported name followed to its file) and the versions of the other
 * packages it imports. `reference-code.test.ts` computes it and fails until
 * this is the computed value.
 */
export const REFERENCE_CHECK_CODE =
  "e00378003271067fbb024aa395aa488c5de85291ed51da90755e33fe05673002";

/**
 * What wrote a check's records: Caelo's release, the check's code and the
 * reference plugins it ran with (a plugin that did not load here is not
 * among them).
 */
export function referenceCheckFingerprint(): string {
  return digestOf({
    release: CAELO_VERSION,
    epoch: REFERENCE_CHECK_EPOCH,
    code: REFERENCE_CHECK_CODE,
    plugins: referenceCheckPlugins(),
  });
}

/**
 * What the reference plugins' link locations hand a scope's check: their
 * values (each page's language and group is compared page by page, with the
 * faces the records keep: `reachOf`).
 */
function pluginValuesDigestOf(scope: ReferenceScope): string {
  // Review of #1926 — every part of a value: its module and fields (how its
  // value is read), its label and area (how a finding names it) as much as
  // its value.
  return digestOf(
    [...scope.site.plugins].sort((a, b) => {
      const x = `${a.pluginSlug}/${a.location}`;
      const y = `${b.pluginSlug}/${b.location}`;
      return x < y ? -1 : x > y ? 1 : 0;
    }),
  );
}

/**
 * Third review of #1926 — the languages and groups the link-resolve plugins
 * give a scope's pages (the host's merge of their answers): what a plugin's
 * data can move of a page's face. While it is the one the records were
 * written with, a plugin's write moves no face, and no page's is compared.
 */
function variantsDigestOf(variants: ReadonlyMap<string, LinkPageVariant>): string {
  return digestOf(
    [...variants]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, v]) => [id, v.variant, v.group]),
  );
}

/** The records of a stored row this release cannot read: none at all. */
class RecordsUnreadable extends Error {
  constructor(pageId: string) {
    super(`the link check's record of page ${pageId} is not one this release reads`);
    this.name = "RecordsUnreadable";
  }
}

/**
 * Write the records of `pages`: a row only where it changed (review of
 * #1926: a check of every page after a site-wide change rewrites the rows
 * it moved, not every row); a page the scope no longer has loses its row.
 * #1964, #2001 — the rows the readers come from follow the arrays: the
 * group each page names (`key_group`, written with its row) and its own
 * keys outside it, only what changed (static-generator `key-rows.ts`).
 */
async function storePages(
  tx: TransactionRunner,
  targetId: string,
  scanned: readonly PageRecord[],
  gone: readonly string[],
  /**
   * #2001 — false: the target holds no key rows (a check of every page over
   * none, or over rows nobody kept): the caller writes them in page order
   * after the records.
   */
  keyRows: boolean,
  /** #2001 — the pages the whole check writes: its slices' key groups are planned for them. */
  writePages: number,
): Promise<void> {
  for (let at = 0; at < scanned.length; at += 500) {
    const slice = scanned.slice(at, at + 500);
    const plan = keyRows
      ? await prepareKeyRows(
          tx,
          "references",
          targetId,
          new Map(slice.map((r) => [r.pageId, r.keys])),
          await keyStatesOf(
            tx,
            "references",
            targetId,
            slice.map((r) => r.pageId),
          ),
          Math.max(writePages, slice.length),
        )
      : null;
    const rows = slice.map((r) => ({
      page_id: r.pageId,
      keys: r.keys,
      issues: r.issues,
      pending_import: r.pendingImport,
      target_face: r.targetFace,
      key_group: plan?.groupOf.get(r.pageId) ?? null,
    }));
    await tx.execute(sql`
      INSERT INTO stage_reference_pages AS x
        (target_id, page_id, keys, issues, pending_import, target_face, key_group)
      SELECT ${targetId}::uuid, r.page_id, r.keys, r.issues, r.pending_import, r.target_face,
             r.key_group
      FROM jsonb_to_recordset(${jsonbParam(rows)})
        AS r(page_id uuid, keys text[], issues jsonb, pending_import boolean, target_face jsonb,
             key_group text)
      ON CONFLICT (target_id, page_id) DO UPDATE SET keys = EXCLUDED.keys,
        issues = EXCLUDED.issues, pending_import = EXCLUDED.pending_import,
        target_face = EXCLUDED.target_face, key_group = EXCLUDED.key_group
      WHERE (x.keys, x.issues, x.pending_import, x.target_face, x.key_group)
            IS DISTINCT FROM
            (EXCLUDED.keys, EXCLUDED.issues, EXCLUDED.pending_import, EXCLUDED.target_face,
             EXCLUDED.key_group)
    `);
    if (plan !== null) await applyKeyRows(tx, "references", targetId, plan);
  }
  if (gone.length > 0) await dropPages(tx, targetId, sql`page_id = ANY(${uuidArray(gone)})`);
}

/**
 * Delete the records of the target's pages that `which` names (a condition
 * on `page_id`), with their key rows (#1964, #2001).
 */
async function dropPages(tx: TransactionRunner, targetId: string, which: SQL): Promise<void> {
  // Third review of #1926 — a plan for this statement's array (a cached
  // generic one would test every row against every element).
  const gone = (await executeWithCustomPlan(
    tx,
    sql`
      DELETE FROM stage_reference_pages
      WHERE target_id = ${targetId}::uuid AND ${which}
      RETURNING page_id::text AS page_id, key_group
    `,
  )) as unknown as { page_id: string; key_group: string | null }[];
  await dropKeyRowsOf(tx, "references", targetId, gone);
}

/**
 * #1964, #2001 — write the target's reference key rows anew from the
 * arrays, a chunk of pages at a time: the rebuild-from-source. Records
 * whose writer did not keep the rows (`stage_reference_state.key_groups_at`)
 * are rebuilt before they are read or written ({@link updateReferenceRecords});
 * a branch's check does not serve from such records at all.
 */
export async function rebuildReferenceKeyRows(
  tx: TransactionRunner,
  targetId: string,
): Promise<void> {
  await rebuildKeyRows(tx, "references", targetId);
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
  const placements = rows
    .filter((r) => scope.targetById.has(r.page_id) && scope.site.modules.has(r.module_id))
    .map((r) => ({ id: r.id, pageId: r.page_id, synced: r.synced }));
  if (branch) {
    // The pending layouts of pages the branch shows, as its scan reads them.
    const wanted = new Set(instanceIds);
    const chunk = await loadChunk(
      tx,
      scope,
      pendingPages.filter((id) => scope.targetById.has(id)),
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

/** A page checked again in a scope that does not store it: its issues and the instances it reads. */
interface CheckedPage {
  readonly issues: StoredIssues | null;
}

/**
 * The pages among a scope's checked pages that read each instance of
 * `ids`: asked only for the instances whose places may be shared, so the
 * checked pages' keys are never held for all of them at once.
 */
type ReadersAmongChecked = (ids: readonly string[]) => Promise<Map<string, Set<string>>>;

/**
 * For each instance of `ids`, the pages whose references read it (one
 * statement for all of them, review of #1926), the scope's checked pages
 * in place of their stored rows.
 */
async function readersOfInstances(
  tx: TransactionRunner,
  targetId: string,
  ids: readonly string[],
  overrides: ReadonlyMap<string, CheckedPage | null>,
  amongChecked: ReadersAmongChecked,
): Promise<Map<string, Set<string>>> {
  const out = new Map(ids.map((id) => [id, new Set<string>()]));
  if (ids.length === 0) return out;
  const keys = ids.map((id) => `instance:${id}`);
  // #1964, #2001 — equalities on the key rows (own rows, groups), which
  // their indexes serve under row security (`keys && …` read every record
  // of the target).
  for (const r of await readerPairsOf(tx, "references", targetId, keys)) {
    if (overrides.has(r.pageId)) continue;
    out.get(r.key.slice("instance:".length))?.add(r.pageId);
  }
  if (overrides.size > 0)
    for (const [id, pages] of await amongChecked(ids)) for (const p of pages) out.get(id)?.add(p);
  return out;
}

/** One stored page's issues, as {@link storedIssueRows} reads them. */
interface StoredIssueRow {
  readonly page_id: string;
  readonly issues: StoredIssues;
}

/**
 * The target's stored issues, read and parsed once: by the findings of a
 * scope ({@link findingsFromRecords}) for the instances they name, then for
 * the findings themselves. Throws {@link RecordsUnreadable} on a record this
 * release cannot read.
 */
async function storedIssueRows(tx: TransactionRunner, targetId: string): Promise<StoredIssueRow[]> {
  const stored = (await tx.execute(sql`
    SELECT page_id::text AS page_id, issues FROM stage_reference_pages
    WHERE target_id = ${targetId}::uuid AND issues IS NOT NULL
  `)) as unknown as { page_id: string; issues: unknown }[];
  return stored.map((r) => {
    const parsed = storedIssuesSchema.safeParse(r.issues);
    if (!parsed.success) throw new RecordsUnreadable(r.page_id);
    return { page_id: r.page_id, issues: parsed.data };
  });
}

/**
 * Third review of #1926 — the instances the content places of the target's
 * stored issues name: the only ones whose readers a branch's findings may
 * ask for besides those a checked page's own issues name.
 */
function issueInstances(rows: readonly StoredIssueRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows)
    for (const view of Object.values(r.issues.places))
      if (view.place.kind === "content") out.add(view.place.contentInstanceId);
  return out;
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
  overrides: ReadonlyMap<string, CheckedPage | null> = new Map(),
  amongChecked: ReadersAmongChecked = async () => new Map(),
  /** The stored issues when the caller read them already ({@link storedIssueRows}). */
  stored: readonly StoredIssueRow[] | null = null,
): Promise<ReferenceFinding[]> {
  const rows: StoredIssueRow[] = (stored ?? (await storedIssueRows(tx, targetId))).filter(
    (r) => !overrides.has(r.page_id),
  );
  for (const [pageId, c] of overrides)
    if (c?.issues) rows.push({ page_id: pageId, issues: c.issues });
  const issues = new Map<string, ScannedIssue & { readonly pages: Set<string> }>();
  const views = new Map<string, { place: ReferencePlace; synced: boolean; pages: Set<string> }>();
  for (const row of rows) {
    for (const i of row.issues.issues) {
      const into = issues.get(i.key);
      if (into) into.pages.add(row.page_id);
      else issues.set(i.key, { ...i, pages: new Set([row.page_id]) });
      const view = row.issues.places[i.placeKey];
      if (!view) throw new RecordsUnreadable(row.page_id);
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
  const placedOnce = [...views].filter(
    ([, v]) =>
      v.place.kind === "content" &&
      v.pages.size < 2 &&
      facts.get(v.place.contentInstanceId)?.placed === 1 &&
      !facts.get(v.place.contentInstanceId)?.synced,
  );
  // Placed once: shared only when another page renders it nested.
  const readers = await readersOfInstances(
    tx,
    targetId,
    [
      ...new Set(
        placedOnce.flatMap(([, v]) =>
          v.place.kind === "content" ? [v.place.contentInstanceId] : [],
        ),
      ),
    ],
    overrides,
    amongChecked,
  );
  const nestedElsewhere = new Set<string>();
  const others = new Map<string, string[]>();
  for (const [key, v] of placedOnce) {
    if (v.place.kind !== "content") continue;
    const id = v.place.contentInstanceId;
    const on = facts.get(id)?.on ?? null;
    others.set(
      key,
      [...(readers.get(id) ?? [])].filter((p) => p !== on),
    );
  }
  const asked = [...new Set([...others.values()].flat())];
  for (
    let at = 0;
    at < asked.length && nestedElsewhere.size < others.size;
    at += REFERENCE_CHUNK_PAGES
  ) {
    const slice = asked.slice(at, at + REFERENCE_CHUNK_PAGES);
    const chunk = await loadChunk(tx, scope, slice);
    const inChunk = new Set(slice);
    for (const [key, pages] of others) {
      if (nestedElsewhere.has(key)) continue;
      if (pages.some((p) => inChunk.has(p) && rendersPlace(scope, chunk, p, key)))
        nestedElsewhere.add(key);
    }
  }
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
    const pageCount = nestedElsewhere.has(key) ? 2 : Math.max(v.pages.size, f.placed);
    places.set(key, {
      place: { ...v.place, nested: f.placed === 0 },
      pageCount,
      siteWide: false,
      synced: v.synced || f.synced,
    });
  }
  for (const [key, i] of siteWide.issues) {
    const into = issues.get(key);
    if (into) for (const p of i.pages) into.pages.add(p);
    else issues.set(key, { ...i, pages: new Set(i.pages) });
  }
  for (const [key, p] of siteWide.places) if (!places.has(key)) places.set(key, p);
  return finishReferenceFindings(
    { issues, places, blockOfChrome: blockOfChromeOf(scope.site) },
    referencePageInfo(scope.targets),
  );
}

/** The target's record state (null: none yet). */
interface ReferenceState {
  readonly baseRunId: string | null;
  readonly updatedByRunId: string | null;
  readonly keysThrough: string | null;
  readonly fingerprint: string;
  readonly paths: string;
  readonly hosts: string;
  readonly plugins: string;
  readonly variants: string;
  /** #2001 — the check that wrote the records kept their key rows (`key_groups_at`). */
  readonly keyGroups: boolean;
}

async function referenceState(
  tx: TransactionRunner,
  targetId: string,
): Promise<ReferenceState | null> {
  const rows = (await tx.execute(sql`
    SELECT base_run_id::text AS base, updated_by_run_id::text AS updated,
           keys_through::text AS keys_through, check_fingerprint, path_digest, host_digest,
           plugin_digest, variants_digest, key_groups_at IS NOT DISTINCT FROM updated_at AS key_groups
    FROM stage_reference_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as {
    base: string | null;
    updated: string | null;
    keys_through: string | null;
    check_fingerprint: string;
    path_digest: string;
    host_digest: string;
    plugin_digest: string;
    variants_digest: string;
    key_groups: boolean;
  }[];
  const r = rows[0];
  return r
    ? {
        baseRunId: r.base,
        updatedByRunId: r.updated,
        keysThrough: r.keys_through,
        fingerprint: r.check_fingerprint,
        paths: r.path_digest,
        hosts: r.host_digest,
        plugins: r.plugin_digest,
        variants: r.variants_digest,
        keyGroups: r.key_groups,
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

/** Why the records cannot be planned from, or null when they can. */
function unusable(
  state: ReferenceState | null,
  base: string | null,
  fingerprint: string,
): string | null {
  if (state === null) return "the link check has no record yet";
  if (base !== state.baseRunId && base !== state.updatedByRunId)
    return "a Stage ended without bringing the link check's record up to date";
  if (state.fingerprint !== fingerprint)
    return "the link check's record was written by another Caelo release, another check, or without a plugin it reads";
  return null;
}

/** The scope's images by id, with the slug each has now. */
function mediaSlugsOf(scope: ReferenceScope): Map<string, string> {
  return new Map(scope.lookup.targets.media.map((m) => [m.id, m.slug]));
}

/**
 * The pages a scope checks again for `keys` (changed keys of the main line
 * and, on a branch, its pending changes), or why every page is checked.
 */
async function reachOf(
  tx: TransactionRunner,
  targetId: string,
  scope: ReferenceScope,
  state: ReferenceState,
  keys: readonly string[],
): Promise<{ readonly everyPage: string } | { readonly pages: Set<string> }> {
  const plugins = new Set(referenceCheckPluginIds());
  const reached = new Set<string>();
  const changedPages = new Set<string>();
  let slugOfMedia: Map<string, string> | undefined;
  for (const key of keys) {
    const r = referenceKeyReach(key, plugins);
    if (r.reach === "every-page") return { everyPage: r.cause };
    // A plugin's data is compared below, whatever key it left: its link
    // locations by their digest, the languages and groups it gives pages by
    // the faces the records keep.
    if (r.reach === "none" || r.reach === "plugin") continue;
    for (const k of reachedKeys(key)) reached.add(k);
    // #1960 — an image reaches the references that named its slug while no
    // image had it (they recorded only `mediaSlug:`), by the slug it has now.
    if (key.startsWith("media:") && key !== "media:*") {
      if (slugOfMedia === undefined) slugOfMedia = mediaSlugsOf(scope);
      const slug = slugOfMedia.get(key.slice("media:".length));
      if (slug !== undefined) reached.add(`mediaSlug:${slug}`);
    }
    if (key.startsWith("page:")) changedPages.add(key.slice("page:".length));
  }
  if (state.plugins !== pluginValuesDigestOf(scope))
    return { everyPage: "a plugin the link check reads changed the links it stores" };
  // A changed page reaches the links to it only when what a link reads of
  // it moved: compared with the face its record keeps. When the languages
  // and groups the link-resolve plugins give the pages moved since the
  // records, every page's face is compared (third review of #1926: a
  // plugin's write that leaves them alone, an international site's status
  // change, compares none); otherwise the changed pages', and on a branch
  // also the pages whose paths its pending moves, renames and URL plugin
  // rows recompose (the branch's drift, not every page).
  const faceChanged = (id: string, before: TargetFace | null): void => {
    const after = targetFaceOf(scope, id);
    if (stableJson(before) === stableJson(after)) return;
    for (const k of faceKeys(id, before, after)) reached.add(k);
    changedPages.add(id);
  };
  for (const id of scope.branch?.drift ?? []) changedPages.add(id);
  // The changed pages' faces, compared with their records; their languages
  // and groups as the records saw them stand in for theirs in the digest.
  const recorded = new Map<string, LinkPageVariant | null>();
  const changed = [...changedPages];
  for (let at = 0; at < changed.length; at += 5000) {
    const slice = changed.slice(at, at + 5000);
    const stored = new Map(
      (
        (await tx.execute(sql`
          SELECT page_id::text AS page_id, target_face FROM stage_reference_pages
          WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(slice)})
        `)) as unknown as { page_id: string; target_face: TargetFace }[]
      ).map((r) => [r.page_id, r.target_face]),
    );
    for (const id of slice) {
      const face = stored.get(id) ?? null;
      recorded.set(id, face?.variant != null ? { variant: face.variant, group: face.group } : null);
      faceChanged(id, face);
    }
  }
  // On every check, not only after a plugin's write: the answers can move
  // without one (the host's merge of them, a plugin's code, an external
  // answer), and every check stores the digest it saw (final look at #1926).
  const seen = new Map(scope.variants);
  for (const [id, v] of recorded) {
    if (v === null) seen.delete(id);
    else seen.set(id, v);
  }
  if (state.variants !== variantsDigestOf(seen)) {
    let after = "00000000-0000-0000-0000-000000000000";
    for (;;) {
      const rows = (await tx.execute(sql`
        SELECT r.page_id::text AS page_id, r.target_face FROM stage_reference_pages r
        WHERE r.target_id = ${targetId}::uuid AND r.page_id > ${after}::uuid
        ORDER BY r.page_id LIMIT 5000
      `)) as unknown as { page_id: string; target_face: TargetFace }[];
      for (const r of rows) if (!recorded.has(r.page_id)) faceChanged(r.page_id, r.target_face);
      if (rows.length < 5000) break;
      after = rows[rows.length - 1]?.page_id as string;
    }
  }
  if (state.paths !== scope.lookup.digests.paths) reached.add("lookup:path");
  if (state.hosts !== scope.lookup.digests.hosts) reached.add("lookup:host");
  // #1964, #2001 — the readers of the reached keys through the key rows;
  // the pages that name a page an import still builds through their own
  // index.
  const pending = (await tx.execute(sql`
    SELECT page_id::text AS page_id FROM stage_reference_pages
    WHERE target_id = ${targetId}::uuid AND pending_import
  `)) as unknown as { page_id: string }[];
  return {
    pages: new Set([
      ...changedPages,
      ...(await readersOf(tx, "references", targetId, [...reached])),
      ...pending.map((r) => r.page_id),
    ]),
  };
}

/** The changed keys of the target up to `keysThrough`, and the mark they cover. */
async function changedKeys(
  tx: TransactionRunner,
  targetId: string,
  keysThrough: string | null,
): Promise<{ readonly keys: string[]; readonly through: string | null }> {
  const rows = (await tx.execute(sql`
    SELECT key, last_seq::text AS last FROM stage_changed_keys WHERE target_id = ${targetId}::uuid
      ${keysThrough === null ? sql`` : sql`AND first_seq <= ${keysThrough}::bigint`}
  `)) as unknown as { key: string; last: string }[];
  let through: bigint | null = keysThrough === null ? null : BigInt(keysThrough);
  if (keysThrough === null)
    for (const r of rows)
      if (through === null || BigInt(r.last) > through) through = BigInt(r.last);
  return { keys: rows.map((r) => r.key), through: through === null ? null : through.toString() };
}

/** What a check of the records did, for the Stage's timings and tests. */
export interface ReferenceUpdate {
  readonly findings: ReferenceFinding[];
  /** Why every page was checked again (null: only the pages a change reached). */
  readonly everyPage: string | null;
  /** The pages checked again. */
  readonly checked: number;
}

/** Check `ids` again a chunk of pages at a time, writing each chunk's records as it goes. */
async function checkAndStore(
  tx: TransactionRunner,
  targetId: string,
  scope: ReferenceScope,
  ids: readonly string[],
  keyRows = true,
): Promise<void> {
  for (let at = 0; at < ids.length; at += REFERENCE_CHUNK_PAGES) {
    const slice = ids.slice(at, at + REFERENCE_CHUNK_PAGES);
    await storePages(
      tx,
      targetId,
      await scanPages(tx, scope, slice),
      slice.filter((id) => !scope.targetById.has(id)),
      keyRows,
      ids.length,
    );
  }
}

/**
 * Bring the target's records up to date with the main line (after the
 * Stage's drain: `keysThrough` is its mark) and return the findings. Every
 * page is checked again, in chunks, when the records cannot be planned from
 * (none yet, a Stage of an older image ended since, another fingerprint, a
 * record this release cannot read, `force`) or a changed key asks for it;
 * otherwise the pages a changed key reaches, the pages that name a page an
 * import still builds, and those whose lookups moved, a chunk at a time.
 *
 * @param runId the Stage that brings them up to date (null: a rebuild).
 */
export async function updateReferenceRecords(
  tx: TransactionRunner,
  args: {
    readonly targetId: string;
    readonly runId: string | null;
    readonly keysThrough: string | null;
    readonly force: string | null;
    readonly scope: ReferenceScope;
  },
): Promise<ReferenceUpdate> {
  const { targetId, scope } = args;
  const state = await referenceState(tx, targetId);
  const base = await buildBase(tx, targetId);
  const fingerprint = referenceCheckFingerprint();
  // #1964, #2001 — records whose writer did not keep their key rows (a
  // check of a release before them): a check of the reached pages rebuilds
  // them from their arrays first, since it reads the readers and diffs
  // against them; a check of every page writes every page's rows anew. No
  // record at all holds nothing to vouch for.
  let keyRowsInStep =
    state === null ? !(await holdsKeys(tx, "references", targetId)) : state.keyGroups;
  let everyPage = args.force ?? unusable(state, base, fingerprint);
  const changes = await changedKeys(tx, targetId, args.keysThrough);
  let pages: Set<string> | null = null;
  if (everyPage === null && state !== null) {
    if (!keyRowsInStep) {
      await rebuildReferenceKeyRows(tx, targetId);
      keyRowsInStep = true;
    }
    const reach = await reachOf(tx, targetId, scope, state, changes.keys);
    if ("everyPage" in reach) everyPage = reach.everyPage;
    else pages = reach.pages;
  }
  // Review of #1926 — a check of every page rewrites only the rows that
  // changed (the upsert skips the others) and drops the pages the scope no
  // longer has: a release, a `full:` key or a plugin's link locations moving
  // do not pay the first Stage's write again.
  const all = async (): Promise<number> => {
    await dropPages(tx, targetId, sql`NOT (page_id = ANY(${uuidArray(scope.scanOrder)}))`);
    // #2001 — without key rows (the first check, the first after the
    // update) or with rows no writer kept, the records are written first and
    // the key rows then, from their arrays, a chunk of pages per statement
    // in page order (`rebuildKeyRows`), which fills the page-ordered rows in
    // sequence. Never one statement for the whole site.
    const later = !keyRowsInStep || !(await holdsKeyRows(tx, "references", targetId));
    await checkAndStore(tx, targetId, scope, scope.scanOrder, !later);
    if (later) {
      await rebuildKeyRows(tx, "references", targetId);
      keyRowsInStep = true;
    }
    return scope.scanOrder.length;
  };
  let checked: number;
  if (everyPage !== null || pages === null) checked = await all();
  else {
    await checkAndStore(tx, targetId, scope, [...pages]);
    checked = pages.size;
  }
  await tx.execute(sql`
    INSERT INTO stage_reference_state
      (target_id, base_run_id, updated_by_run_id, keys_through, check_fingerprint,
       path_digest, host_digest, plugin_digest, variants_digest, updated_at, key_rows_at,
       key_groups_at)
    SELECT ${targetId}::uuid, ${base}::uuid, ${args.runId}::uuid,
           ${changes.through}::bigint, ${fingerprint}, ${scope.lookup.digests.paths},
           ${scope.lookup.digests.hosts}, ${pluginValuesDigestOf(scope)},
           ${variantsDigestOf(scope.variants)}, t.at, NULL, t.at
      -- #2001 — the same instant twice: this check kept the key rows. The
      -- rows of 1192 it did not keep: no key_rows_at, so v0.12.33 rebuilds
      -- them after a rollback.
      FROM (SELECT clock_timestamp() AS at) t
    ON CONFLICT (target_id) DO UPDATE SET base_run_id = EXCLUDED.base_run_id,
      updated_by_run_id = EXCLUDED.updated_by_run_id, keys_through = EXCLUDED.keys_through,
      check_fingerprint = EXCLUDED.check_fingerprint, path_digest = EXCLUDED.path_digest,
      host_digest = EXCLUDED.host_digest, plugin_digest = EXCLUDED.plugin_digest,
      variants_digest = EXCLUDED.variants_digest, updated_at = EXCLUDED.updated_at,
      key_rows_at = EXCLUDED.key_rows_at, key_groups_at = EXCLUDED.key_groups_at
  `);
  let findings: ReferenceFinding[];
  try {
    findings = await findingsOfRecords(tx, targetId, scope, scanSiteWide(scope));
  } catch (e) {
    if (!(e instanceof RecordsUnreadable)) throw e;
    // A record of an older release: every page's anew.
    everyPage = e.message;
    checked = await all();
    findings = await findingsOfRecords(tx, targetId, scope, scanSiteWide(scope));
  }
  return { findings, everyPage, checked };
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
 * #1926 — the keys a chat branch's pending changes (its draft head) give,
 * or null when one is of a kind the check does not follow page by page.
 * Review of #1926 — read before the main line's undrained changes: a change
 * that leaves the head for the main line in between is in one of the two.
 */
export async function pendingBranchKeys(
  tx: TransactionRunner,
  branchId: string,
): Promise<string[] | null> {
  const pending = (await tx.execute(sql`
    SELECT entity_kind, entity_id::text AS entity_id, plugin_id::text AS plugin_id, table_name
    FROM draft_pending_entities WHERE chat_branch_id = ${branchId}::uuid
  `)) as unknown as PendingEntity[];
  const keys: string[] = [];
  for (const e of pending) {
    const k = PENDING_KEYS[e.entity_kind]?.(e);
    if (k === null || k === undefined) return null;
    keys.push(...k);
  }
  return keys;
}

/**
 * #1926 — the findings of `scope` from the target's records, without writing
 * them: the stored pages, but those a change reaches (a main-line change the
 * last Stage did not apply, and a branch's pending changes) are checked
 * again in the scope's view, a chunk of pages at a time, keeping only their
 * issues. Null when the records cannot serve it (none yet, a Stage of an
 * older image ended since, another fingerprint, a record this release cannot
 * read, a change of a kind the check does not follow page by page): the
 * caller checks the whole scope.
 *
 * @param keys the branch's pending keys and the main line's undrained ones
 *   (`pendingBranchKeys`, then `undrainedStageKeys`).
 */
export async function findingsFromRecords(
  tx: TransactionRunner,
  targetId: string,
  scope: ReferenceScope,
  keys: readonly string[],
): Promise<ReferenceFinding[] | null> {
  const state = await referenceState(tx, targetId);
  const base = await buildBase(tx, targetId);
  if (state === null || unusable(state, base, referenceCheckFingerprint()) !== null) return null;
  // #1964, #2001 — records whose key rows no one kept cannot name the readers.
  if (!state.keyGroups) return null;
  const stored = await changedKeys(tx, targetId, null);
  const reach = await reachOf(tx, targetId, scope, state, [...stored.keys, ...keys]);
  if ("everyPage" in reach) return null;
  const ids = [...reach.pages];
  // A chunk of pages at a time, keeping their issues and, per instance a
  // stored issue's content place names, which of them read it (third review
  // of #1926): only those instances' places may be asked for their readers,
  // so the map stays as small as the site's issues, whatever the checked
  // pages read (a pending header module reaches every page). An instance
  // only a checked page's own issue names is asked for by a second scan of
  // the checked pages, for those instances alone.
  let storedIssues: StoredIssueRow[];
  try {
    storedIssues = await storedIssueRows(tx, targetId);
  } catch (e) {
    if (e instanceof RecordsUnreadable) return null;
    throw e;
  }
  const named = issueInstances(storedIssues);
  const overrides = new Map<string, CheckedPage | null>(ids.map((id) => [id, null]));
  const instanceReaders = new Map<string, string | Set<string>>();
  const noteReaders = (
    into: Map<string, string | Set<string>>,
    wanted: ReadonlySet<string>,
    r: { readonly pageId: string; readonly keys: readonly string[] },
  ): void => {
    for (const k of r.keys) {
      if (!k.startsWith("instance:")) continue;
      const id = k.slice("instance:".length);
      if (!wanted.has(id)) continue;
      const was = into.get(id);
      if (was === undefined) into.set(id, r.pageId);
      else if (typeof was === "string") {
        if (was !== r.pageId) into.set(id, new Set([was, r.pageId]));
      } else was.add(r.pageId);
    }
  };
  for (let at = 0; at < ids.length; at += REFERENCE_CHUNK_PAGES) {
    for (const r of await scanPages(tx, scope, ids.slice(at, at + REFERENCE_CHUNK_PAGES))) {
      overrides.set(r.pageId, { issues: r.issues });
      noteReaders(instanceReaders, named, r);
    }
  }
  const amongChecked: ReadersAmongChecked = async (wanted) => {
    const late = new Set(wanted.filter((id) => !named.has(id)));
    if (late.size > 0) {
      for (let at = 0; at < ids.length; at += REFERENCE_CHUNK_PAGES) {
        for (const r of await scanPages(tx, scope, ids.slice(at, at + REFERENCE_CHUNK_PAGES)))
          noteReaders(instanceReaders, late, r);
      }
    }
    const out = new Map<string, Set<string>>();
    for (const id of wanted) {
      const readers = instanceReaders.get(id);
      if (readers !== undefined)
        out.set(id, typeof readers === "string" ? new Set([readers]) : readers);
    }
    return out;
  };
  try {
    return await findingsOfRecords(
      tx,
      targetId,
      scope,
      scanSiteWide(scope),
      overrides,
      amongChecked,
      storedIssues,
    );
  } catch (e) {
    if (e instanceof RecordsUnreadable) return null;
    throw e;
  }
}

/**
 * Review of #1926 — the mark the target's records cover (null: none, or
 * no record): the Stage that ends the build clears no changed key past it,
 * so a key the records did not see waits for the next check.
 */
export async function referenceRecordsMark(
  tx: TransactionRunner,
  targetId: string,
): Promise<{ readonly exists: boolean; readonly through: string | null }> {
  const rows = (await tx.execute(sql`
    SELECT keys_through::text AS through FROM stage_reference_state
    WHERE target_id = ${targetId}::uuid
  `)) as unknown as { through: string | null }[];
  return { exists: rows.length > 0, through: rows[0]?.through ?? null };
}
