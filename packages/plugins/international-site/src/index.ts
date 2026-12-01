// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-international-site — i18n for Caelo, entirely as a
 * plugin (epic #380 Phase C; spec: CMS_REQUIREMENTS §7).
 *
 * The first real inhabitant of the composition-point foundation: all
 * logic lives HERE (no admin-core proxying — the deleted `translation`
 * facade proved that anti-pattern out), all data lives in the plugin's
 * own `plugin_international_site` schema in cms_admin (#389):
 *
 *   locales        — the registry: BCP-47 code, display name, URL
 *                    strategy (none | subdirectory | subdomain |
 *                    domain), optional host, default flag.
 *   page_variants  — EXPLICIT variant linkage: pages join a group_id;
 *                    localized slugs (`/de/preise`) are first-class
 *                    because linkage is never slug-derived.
 *   glossary/style — context for translation calls (#397).
 *
 * URL shape rides the #390 composition point: this plugin claims the
 * `path-prefix` and `host` slots. Non-default locales get `/<code>/`;
 * the default locale serves BARE (the "one variant without prefix"
 * requirement) unless the site-wide `prefixDefaultLocale` setting is
 * on — then it is prefixed too and only its home stays at `/` (rules
 * in ./url.ts). Activating on an existing single-language site is a
 * ZERO-DIFF retrofit: every page starts without a variant row, the
 * annotation op reports the default locale, the prefix encodes to []
 * — no URL moves, no Owner click (#395).
 *
 * Purity note (decode): the #390 contract requires pure decode. The
 * registered locale codes live in this plugin's tables, so the module
 * keeps an in-memory code cache that every DB-touching operation
 * refreshes (url_annotations runs before ANY composition, so encodes
 * always see fresh data; a background worker keeps the cache warm for
 * standalone decode consumers).
 */

import { escapeHtml } from "@caelo-cms/plugin-component-kit";
import {
  type AiWorkItem,
  BULK_KEYS_MAX,
  type ContentFeedArgs,
  definePlugin,
  type HeadEntry,
  isAiDelegated,
  type ListTypeDef,
  type PageUrlStyle,
  type PluginAdminQuery,
  type PluginAi,
  type PluginChanges,
  type PluginContextTier1,
  type PluginWrite,
  type SitemapContribution,
  z,
} from "@caelo-cms/plugin-sdk";
import {
  APPLY_TRANSLATIONS_TOOL,
  applyTranslations,
  applyTranslationsInputJsonSchema,
  chromeWorkItem,
  pageWorkItem,
  WORK_ITEM_NEXT_STEP,
} from "./apply-translations.js";
import {
  type ChromeDeps,
  chromeStatus,
  chromeTranslationBasis,
  prepareChromeTranslation,
  reattachChromeVariant,
  reattachChromeVariantDelegated,
  refreshChromeStaleness,
  resolveChromeVariants,
  setChromeVariants,
  translateChrome,
} from "./chrome-ops.js";
import { languageToolbarState } from "./editor-toolbar.js";
import { GLOSSARY_RUN_BYTES, judgeStagedPages, PAGE_AUDIT_TABLE } from "./feed.js";
import { hreflangSet } from "./hreflang.js";
import { chromeLinkLocations } from "./link-locations.js";
import { reconcileListTranslations, reconcileScopeOf } from "./list-reconcile.js";
import { resolveListOverlays } from "./list-resolve.js";
import { entryStates, LIST_EXT_FIELD_SCHEMA } from "./list-translation.js";
import {
  lastLiveBuildAt,
  listFindings,
  listStatus,
  loadListTranslationState,
  setListItemVisibility,
} from "./list-translation-ops.js";
import { EVERY_LANGUAGE, setNeutralTerms } from "./neutral-terms.js";
import {
  movedAnything,
  movePagePropertyTranslations,
  pendingPropertyMoves,
} from "./page-prop-move.js";
import {
  adoptedAfterSourceMetaFill,
  currentSourceFingerprint,
  loadPageSources,
  loadPageTypes,
  outcomeNextStep,
  type PageSource,
  pageFieldStates,
  pageSourceFingerprint,
  pageTranslationBasis,
  preparePageTranslation,
  propertiesStillCopies,
  recordCopiedFields,
  SEO_STALE_NEXT_STEP,
  translateVariantPage,
} from "./page-translation.js";
import { batchIn, onceIn, renderMemoOf } from "./render-memo.js";
import { siteAudit } from "./site-audit.js";
import { chunked, listAll, listWhereAnyOf, STORE_READ_MAX } from "./store-reads.js";
import { writeHints } from "./write-hints.js";

/**
 * The serving target's page URL style core hands every render-time
 * operation (#590). Parsed, not cast: a core that stopped passing it
 * must fail here, not build URLs in a guessed style.
 */
const renderUrlArgs = z.object({ pageUrlStyle: z.enum(["directory", "no-extension"]) });

/** What core's write-hints hook passes (plugin-sdk `PluginWriteHintsArgs`). */
const writeHintsArgs = z
  .object({
    writes: z.array(
      z.union([
        z
          .object({
            kind: z.literal("module"),
            moduleId: z.string().nullable(),
            html: z.string(),
            fields: z.array(z.record(z.string(), z.unknown())),
          })
          .strict(),
        z
          .object({
            kind: z.literal("values"),
            moduleId: z.string().nullable(),
            values: z.record(z.string(), z.unknown()),
          })
          .strict(),
      ]),
    ),
  })
  .strict();

function pageUrlStyleOf(args: unknown): PageUrlStyle {
  return renderUrlArgs.parse(args).pageUrlStyle;
}

import {
  decodeLocalePrefix,
  defaultLocaleRootRedirect,
  encodeLocalePrefix,
  PREFIX_DEFAULT_LOCALE_ANNOTATION,
  prefixDefaultLocaleError,
} from "./url.js";

export interface LocaleRow {
  id: string;
  code: string;
  display_name: string;
  url_strategy: "none" | "subdirectory" | "subdomain" | "domain";
  url_host: string | null;
  is_default: boolean;
}

export interface PageVariantRow {
  id: string;
  group_id: string;
  page_id: string;
  locale_code: string;
  translation_status: "source" | "up_to_date" | "needs_update";
  source_event_cursor: number | null;
  /**
   * #1267 — fingerprint of the source page's translatable content when
   * this variant became up to date (`pageSourceFingerprint`); null for a
   * source row and for a variant made before #1267.
   */
  source_hash: string | null;
  created_at: string;
}

/**
 * In-memory mirror of the locales table for the PURE decode half of the
 * URL contributions. Refreshed by every operation that reads locales
 * (and by the staleness worker, #397) — never consulted for encoding,
 * which always receives fresh per-page annotations.
 */
const localeCache = new Map<string, LocaleRow>();

/**
 * Mirror of the `prefix_default_locale` setting, refreshed together with
 * {@link localeCache} — the pure decode half needs it, encode receives
 * it per page as an annotation.
 */
let prefixDefaultLocaleCache = false;

/** `settings` row key of the site-wide "prefix the default locale too"
 *  switch. Absent row = off (the original bare-default behaviour). */
const PREFIX_DEFAULT_LOCALE_KEY = "prefix_default_locale";

/**
 * `settings` row key prefix of the per-language default share images (#1452):
 * one row per language, so setting two at once cannot lose either.
 */
const LOCALE_SHARE_IMAGE_KEY_PREFIX = "locale_share_image:";

interface SettingRow {
  id: string;
  key: string;
  value: unknown;
}

interface CmsHandle {
  call: <O>(opName: string, input: unknown) => Promise<O>;
}

function cmsOf(ctx: unknown): CmsHandle {
  const cms = (ctx as { cms?: CmsHandle }).cms;
  if (!cms) {
    throw new Error(
      "international-site: ctx.cms missing — the cms_admin capability was not granted",
    );
  }
  return cms;
}

function aiOf(ctx: unknown): PluginAi {
  const ai = (ctx as { ai?: PluginAi }).ai;
  if (!ai) {
    throw new Error(
      "international-site: ctx.ai missing — the ai_provider capability was not granted (Owner must configure an AI provider)",
    );
  }
  return ai;
}

/** What the host hands the change consumer (`PluginChangesArgs`, #1267). */
const stalenessChangesArgs = z.object({
  chatBranchId: z.string().uuid().nullable(),
  changes: z
    .array(
      z.object({
        kind: z.string(),
        op: z.enum(["insert", "update", "delete", "truncate"]),
        rowId: z.string(),
        parentId: z.string().nullable(),
        table: z.string().nullable().optional(),
        changedColumns: z.array(z.string()).nullable().optional(),
      }),
    )
    .max(500),
});

/**
 * #1267 — prefix of a `source_hash` the backfill adopted (the source's
 * content when the backfill ran) rather than one a translation recorded.
 * The backfill cannot know whether a change committed just before it read
 * the source was already delivered, so a variant carrying one is flagged by
 * any change to its source, as before #1267; a rebuild compares the
 * fingerprint, so an unchanged source stays up to date.
 */
const BACKFILLED_HASH = "backfill:";

/** `settings` key recording that the source-hash backfill ran. */
const SOURCE_HASH_BACKFILL_KEY = "source_hash_backfill";

/** `settings` key holding where an unfinished backfill stopped (keyset over variant ids). */
const SOURCE_HASH_BACKFILL_PROGRESS_KEY = "source_hash_backfill_progress";

/**
 * Variants one backfill step checks at most. Each needs its source page's
 * content; a step is one worker tick, so a large site is filled over a few
 * ticks instead of in one long call (#1287).
 */
const SOURCE_HASH_BACKFILL_BATCH = 100;

/** Variants one rebuild write flags at most (the storage's `updateMany` ceiling). */
const REBUILD_WRITE_BATCH = 1000;

/** The fingerprint a stored `source_hash` holds, without the backfill prefix. */
function storedFingerprint(hash: string | null): string | null {
  if (hash === null) return null;
  return hash.startsWith(BACKFILLED_HASH) ? hash.slice(BACKFILLED_HASH.length) : hash;
}

/**
 * Per group, its source page's content and fingerprint now; null when the
 * group has no source, or its source page is deleted. Either way there is
 * nothing to compare a translation with, so callers leave the group's
 * variants as they are: a deleted source's translations are not "out of
 * date", and an undo of the delete makes them comparable again.
 *
 * #1843 — read for all the groups at once: the groups' source rows in one
 * read per 10,000 groups and their pages in one per 1000, where each group
 * took a read of its own (plus one of its page). A page's SEO texts and
 * placements are still core reads of one page each.
 */
async function sourcesOfGroups(
  deps: Pick<ChromeDeps, "q" | "cms" | "listTypes">,
  groupIds: readonly string[],
): Promise<Map<string, SourceNow | null>> {
  const out = new Map<string, SourceNow | null>();
  const groups = [...new Set(groupIds)];
  for (const g of groups) out.set(g, null);
  if (groups.length === 0) return out;
  const sourcePage = new Map<string, string>();
  for (let i = 0; i < groups.length; i += BULK_KEYS_MAX) {
    const rows = (await deps.q.readByKeys(
      "page_variants",
      "group_id",
      groups.slice(i, i + BULK_KEYS_MAX),
    )) as unknown as PageVariantRow[];
    for (const r of rows)
      if (r.translation_status === "source") sourcePage.set(r.group_id, r.page_id);
  }
  if (sourcePage.size === 0) return out;
  // #1819 — the page types decide which properties are translated.
  const contents = await loadPageSources(
    deps,
    [...sourcePage.values()],
    deps.listTypes,
    await loadPageTypes(deps),
  );
  for (const [groupId, pageId] of sourcePage) {
    const content = contents.get(pageId);
    if (content) out.set(groupId, { hash: await pageSourceFingerprint(content), content });
  }
  return out;
}

/** A group source's content now and its fingerprint. */
interface SourceNow {
  readonly hash: string;
  readonly content: PageSource;
}

/**
 * Whether the up-to-date variant `sib` stays up to date against its source
 * now: an unchanged source, or one that only gained a meta description the
 * variant already has its own of ({@link adoptedAfterSourceMetaFill}, the
 * new fingerprint is stored).
 */
async function staysUpToDate(
  deps: Pick<ChromeDeps, "q" | "cms">,
  sib: PageVariantRow,
  now: SourceNow,
  matches: (stored: string | null, hash: string) => boolean,
): Promise<boolean> {
  if (matches(sib.source_hash, now.hash)) return true;
  const adopted = await adoptedAfterSourceMetaFill(deps, {
    storedHash: sib.source_hash,
    source: now.content,
    variantPageId: sib.page_id,
  });
  if (adopted !== null) {
    await deps.q.update("page_variants", sib.id, { source_hash: adopted });
    return true;
  }
  // #1819 — page properties joined the page's fingerprint. A variant
  // translated before carries a fingerprint without them; it stays up to
  // date unless a property still shows the source's copy.
  if (Object.keys(now.content.properties ?? {}).length === 0) return false;
  const withoutProperties = await pageSourceFingerprint({ ...now.content, properties: {} });
  if (!matches(sib.source_hash, withoutProperties)) return false;
  if (await propertiesStillCopies(deps, sib.page_id, now.content)) return false;
  await deps.q.update("page_variants", sib.id, { source_hash: now.hash });
  return true;
}

/**
 * #1267 — the backfill of `page_variants.source_hash` (rule 3: every
 * derived structure has one). Every variant that is up to date and has no
 * hash (translated before #1267) adopts its source's current fingerprint,
 * so neither the first rebuild nor the first source change after the
 * upgrade flags a translation nobody touched. Variants already
 * `needs_update` stay as they are.
 *
 * Runs as the `source-hash-backfill` worker, one bounded step per tick, and
 * only while the plugin's change cursor is continuous: then every change
 * since the variants were last checked is delivered after this, and flags
 * them (see {@link BACKFILLED_HASH}). With the cursor gone (a fresh or
 * repeated activation) the rebuild decides first; the next tick after it
 * finds the cursor continuous and goes on. Between steps the variants not
 * reached yet carry no hash, which any change to their source flags — the
 * same outcome a change delivered before the backfill had.
 *
 * #1287 — it used to run whole from `onActivate`. Reading every source
 * page's content in that one call passed the database's statement timeout
 * on a large site, which failed the activation, so the plugin did not run
 * at all and every Stage failed on its missing language links. A one-time
 * repair of the plugin's own rows is no precondition for running: here a
 * failing step is recorded under the plugin (#1008) and retried on the
 * next tick, with the plugin loaded.
 *
 * @returns what the step did and how many variants it gave a hash.
 */
async function backfillSourceHashesStep(
  ctx: unknown,
): Promise<{ status: "done" | "waiting" | "progress" | "finished"; filled: number }> {
  const q = adminQueryOf(ctx);
  const done = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  if (done[0]) return { status: "done", filled: 0 };
  const state = await changesOf(ctx).cursorState();
  if (!state.continuous) return { status: "waiting", filled: 0 };
  const progressRows = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_PROGRESS_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  const progressRow = progressRows[0];
  const progress = (progressRow?.value ?? {}) as { afterId?: string; filled?: number };
  const rows = (await q.list("page_variants", {
    translation_status: "up_to_date",
    source_hash: null,
    // The store pages `afterId` by ascending id only.
    orderBy: "id",
    orderDir: "asc",
    limit: SOURCE_HASH_BACKFILL_BATCH,
    ...(progress.afterId ? { afterId: progress.afterId } : {}),
  })) as unknown as PageVariantRow[];
  const deps = await chromeDepsOf(ctx);
  const sources = await sourcesOfGroups(
    deps,
    rows.map((r) => r.group_id),
  );
  let filled = 0;
  for (const row of rows) {
    const current = sources.get(row.group_id) ?? null;
    // No source to compare with (none, or deleted): left as it is.
    if (current === null) continue;
    // A change-consumer tick or a rebuild runs beside this worker and may
    // flag the variant between the read above and this write; only a
    // variant still up to date and without a hash adopts the baseline.
    // (A variant translated again carries a hash, so the swap cannot
    // match a row that went stale and came back.)
    const adopted = await q.compareAndSwap(
      "page_variants",
      row.id,
      { translation_status: "up_to_date", source_hash: null },
      { source_hash: `${BACKFILLED_HASH}${current.hash}` },
    );
    if (adopted) filled += 1;
  }
  const total = (progress.filled ?? 0) + filled;
  const last = rows.at(-1)?.id;
  if (rows.length === SOURCE_HASH_BACKFILL_BATCH && last) {
    const value = { afterId: last, filled: total };
    if (progressRow) await q.update("settings", progressRow.id, { value });
    else await q.insert("settings", { key: SOURCE_HASH_BACKFILL_PROGRESS_KEY, value });
    return { status: "progress", filled };
  }
  // Retired-outbox work outstanding at the upgrade (0430 marks its page
  // part): chrome and list statuses are re-derived from their stored
  // hashes, which covers module and list events the outbox still held.
  await refreshChromeStaleness(deps);
  await reconcileListTranslations(deps, await lastLiveBuildAt(deps));
  if (progressRow) await q.delete("settings", progressRow.id);
  await q.insert("settings", { key: SOURCE_HASH_BACKFILL_KEY, value: { filled: total } });
  return { status: "finished", filled };
}

/**
 * A finished rebuild leaves the backfill nothing to do: it compared every
 * up-to-date variant with its source (one without a hash is flagged) and
 * re-derived the chrome and list statuses. Record the backfill as done, so
 * the worker does not repeat that work after it.
 */
async function supersedeSourceHashBackfill(q: PluginAdminQuery): Promise<void> {
  const progress = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_PROGRESS_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  if (progress[0]) await q.delete("settings", progress[0].id);
  const done = (await q.list("settings", {
    key: SOURCE_HASH_BACKFILL_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  if (!done[0]) {
    await q.insert("settings", {
      key: SOURCE_HASH_BACKFILL_KEY,
      value: { supersededBy: "rebuild" },
    });
  }
}

/**
 * Of these possibly changed pages, the SOURCE pages: mark each up-to-date
 * sibling variant `needs_update` whose `source_hash` no longer matches the
 * source's content (#1267). The comparison is with the content, not with
 * the delivery, so a change delivered after the translation it preceded
 * flags nothing, and the rebuild decides exactly the same way. A sibling
 * without a hash, or with a backfilled one, is flagged by any change.
 *
 * #1843 — the variant rows of every changed page and of their groups are
 * two reads for the whole batch, and the flags one write per 1000
 * variants: a change of content that every page shows (a shared block)
 * names every page of the site, and took two reads and a write per page.
 * Only a source page with an up-to-date version has its content read.
 */
async function markSiblingsStale(
  deps: Pick<ChromeDeps, "q" | "cms" | "listTypes">,
  sourcePageIds: Iterable<string>,
): Promise<number> {
  const { q } = deps;
  const pageIds = [...new Set(sourcePageIds)];
  const sources: PageVariantRow[] = [];
  for (let i = 0; i < pageIds.length; i += BULK_KEYS_MAX) {
    const rows = (await q.readByKeys(
      "page_variants",
      "page_id",
      pageIds.slice(i, i + BULK_KEYS_MAX),
    )) as unknown as PageVariantRow[];
    sources.push(...rows.filter((r) => r.translation_status === "source"));
  }
  if (sources.length === 0) return 0;
  const siblingsOf = new Map<string, PageVariantRow[]>();
  const groupIds = sources.map((r) => r.group_id);
  for (let i = 0; i < groupIds.length; i += BULK_KEYS_MAX) {
    const rows = (await q.readByKeys(
      "page_variants",
      "group_id",
      groupIds.slice(i, i + BULK_KEYS_MAX),
    )) as unknown as PageVariantRow[];
    for (const r of rows) {
      if (r.translation_status !== "up_to_date") continue;
      siblingsOf.set(r.group_id, [...(siblingsOf.get(r.group_id) ?? []), r]);
    }
  }
  const translated = sources.filter((r) => (siblingsOf.get(r.group_id) ?? []).length > 0);
  if (translated.length === 0) return 0;
  // A deleted source (a soft delete keeps the linkage) is no basis: its
  // variants stay as they are, and the rest of the batch goes on.
  const contents = await loadPageSources(
    deps,
    translated.map((r) => r.page_id),
    deps.listTypes,
    await loadPageTypes(deps),
  );
  const stale: string[] = [];
  for (const source of translated) {
    const content = contents.get(source.page_id);
    if (!content) continue;
    const now = { hash: await pageSourceFingerprint(content), content };
    for (const sib of siblingsOf.get(source.group_id) ?? []) {
      // A backfilled hash (BACKFILLED_HASH) is no basis for a delivered
      // change: the change may predate the backfill's read.
      if (await staysUpToDate(deps, sib, now, (stored, hash) => stored === hash)) continue;
      stale.push(sib.id);
    }
  }
  for (let i = 0; i < stale.length; i += REBUILD_WRITE_BATCH) {
    await q.updateMany("page_variants", stale.slice(i, i + REBUILD_WRITE_BATCH), {
      translation_status: "needs_update",
    });
  }
  return stale.length;
}

/** #1729 — the plugin's own change consumer (`change_journal` grant). */
function changesOf(ctx: unknown): PluginChanges {
  const changes = (ctx as { changes?: PluginChanges }).changes;
  if (!changes) {
    throw new Error(
      "international-site: ctx.changes missing — the change_journal capability was not granted",
    );
  }
  return changes;
}

function adminQueryOf(ctx: unknown): PluginAdminQuery {
  const q = (ctx as { adminQuery?: PluginAdminQuery }).adminQuery;
  if (!q) {
    throw new Error(
      "international-site: ctx.adminQuery missing — the cms_admin_schema capability was not granted",
    );
  }
  return q;
}

interface LocaleRegistry {
  rows: LocaleRow[];
  byCode: Map<string, LocaleRow>;
  prefixDefaultLocale: boolean;
}

/**
 * The locale registry, fresh — or, inside one render pass, the one this
 * pass already read (#1213): a preview asks five composition points for
 * the same page and every one of them needs the registry.
 */
function refreshLocaleCache(q: PluginAdminQuery, ctx?: unknown): Promise<LocaleRegistry> {
  return onceIn(renderMemoOf(ctx), "locales", () => readLocaleRegistry(q, ctx));
}

async function readLocaleRegistry(q: PluginAdminQuery, ctx?: unknown): Promise<LocaleRegistry> {
  const rows = (await q.list("locales", { limit: 500 })) as unknown as LocaleRow[];
  const byCode = new Map<string, LocaleRow>();
  for (const row of rows) byCode.set(row.code, row);
  const prefixDefaultLocale = (await loadPrefixDefaultLocaleSetting(q)).enabled;
  const isBranch = Boolean(
    (ctx as { invocation?: { chatBranchId?: string } } | undefined)?.invocation?.chatBranchId,
  );
  if (!isBranch) {
    localeCache.clear();
    for (const [k, v] of byCode) localeCache.set(k, v);
    prefixDefaultLocaleCache = prefixDefaultLocale;
  }
  return { rows, byCode, prefixDefaultLocale };
}

/**
 * Read the `prefix_default_locale` setting. A row whose value is not the
 * shape this plugin writes is schema drift — fail loudly instead of
 * guessing a URL shape (CLAUDE.md §2).
 */
async function loadPrefixDefaultLocaleSetting(
  q: PluginAdminQuery,
): Promise<{ enabled: boolean; rowId: string | null }> {
  const rows = (await q.list("settings", {
    key: PREFIX_DEFAULT_LOCALE_KEY,
    limit: 1,
  })) as unknown as SettingRow[];
  const row = rows[0];
  if (!row) return { enabled: false, rowId: null };
  const value = row.value as { enabled?: unknown } | null;
  if (typeof value?.enabled !== "boolean") {
    throw new Error(
      `international-site: setting "${PREFIX_DEFAULT_LOCALE_KEY}" holds ${JSON.stringify(row.value)}, expected {"enabled": boolean}. Re-run set_locales with prefixDefaultLocale to rewrite it.`,
    );
  }
  return { enabled: value.enabled, rowId: row.id };
}

/**
 * Read the per-language default share images (#1452): locale code → media
 * asset id. A row whose value is not the shape this plugin writes is schema
 * drift, and fails loudly (CLAUDE.md §2).
 */
async function loadLocaleShareImages(q: PluginAdminQuery): Promise<Record<string, string>> {
  const rows = (await listAll(q, "settings")) as unknown as (SettingRow & { key: string })[];
  const images: Record<string, string> = {};
  for (const row of rows) {
    if (!row.key.startsWith(LOCALE_SHARE_IMAGE_KEY_PREFIX)) continue;
    const parsed = localeShareImageValue.safeParse(row.value);
    if (!parsed.success) {
      throw new Error(
        `international-site: setting "${row.key}" holds ${JSON.stringify(row.value)}, expected {"assetId": <uuid>}. Re-run set_locale_share_image to rewrite it.`,
      );
    }
    images[row.key.slice(LOCALE_SHARE_IMAGE_KEY_PREFIX.length)] = parsed.data.assetId;
  }
  return images;
}

/**
 * The variant row of each page that has one. One `anyOf` read per 1000
 * pages (#1213 — it used to be one read per page, which a build of the
 * whole site paid for every page); within a render pass, a page read once
 * is not read again.
 */
async function loadVariantsByPage(
  q: PluginAdminQuery,
  pageIds: ReadonlyArray<string>,
  ctx?: unknown,
): Promise<Map<string, PageVariantRow>> {
  const byPage = await batchIn<PageVariantRow | null>(renderMemoOf(ctx), "variantByPage").getMany(
    pageIds,
    async (missing) => {
      // A page is at most one variant, so the table holds no more rows
      // than the site has translated pages. Past one batch of ids (a
      // preview asks for every page of the site), paging the table is at
      // most as many reads as the batches and does not grow with the
      // untranslated pages (#1212 cost test).
      const rows = (
        missing.length > STORE_READ_MAX
          ? await listAll(q, "page_variants")
          : await listWhereAnyOf(q, "page_variants", "page_id", missing)
      ) as PageVariantRow[];
      const asked = new Set(missing);
      return new Map(rows.filter((r) => asked.has(r.page_id)).map((r) => [r.page_id, r]));
    },
    null,
  );
  const out = new Map<string, PageVariantRow>();
  for (const [pageId, row] of byPage) if (row) out.set(pageId, row);
  return out;
}

/** Every variant row of each group, batched and per-pass memoised like
 *  {@link loadVariantsByPage}. */
async function loadGroupMembers(
  q: PluginAdminQuery,
  groupIds: ReadonlyArray<string>,
  ctx?: unknown,
): Promise<Map<string, PageVariantRow[]>> {
  return batchIn<PageVariantRow[]>(renderMemoOf(ctx), "groupMembers").getMany(
    groupIds,
    async (missing) => {
      const rows = (await listWhereAnyOf(
        q,
        "page_variants",
        "group_id",
        missing,
      )) as PageVariantRow[];
      // In the order the variants joined the group (the source first): the
      // order hreflang, sitemap alternates and the switcher list them in.
      rows.sort(
        (a, b) =>
          Date.parse(String(a.created_at)) - Date.parse(String(b.created_at)) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
      const byGroup = new Map<string, PageVariantRow[]>();
      for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) ?? []), r]);
      return byGroup;
    },
    [],
  );
}

function defaultLocale(locales: ReadonlyMap<string, LocaleRow> = localeCache): LocaleRow | null {
  for (const row of locales.values()) {
    if (row.is_default) return row;
  }
  return null;
}

/**
 * The locale each page belongs to: its variant row's locale, or the
 * default locale for pages outside any variant group (the zero-diff
 * retrofit invariant). Empty when no locales are registered — then the
 * plugin has no opinion about any page. Expects a fresh locale cache.
 */
async function localesByPage(
  q: PluginAdminQuery,
  pageIds: readonly string[],
  locales: ReadonlyMap<string, LocaleRow> = localeCache,
  ctx?: unknown,
): Promise<Map<string, LocaleRow>> {
  const out = new Map<string, LocaleRow>();
  if (locales.size === 0) return out;
  const def = defaultLocale(locales);
  const variants = await loadVariantsByPage(q, pageIds, ctx);
  for (const id of pageIds) {
    const variant = variants.get(id);
    const locale = variant ? locales.get(variant.locale_code) : def;
    if (!locale) {
      throw new Error(
        `international-site: page ${id} references locale "${variant?.locale_code}" which is not registered`,
      );
    }
    out.set(id, locale);
  }
  return out;
}

/**
 * Epic #724 (rollout D) — this plugin's answer at core's link-resolve
 * composition point: every page's language (its variant row's locale, or
 * the default locale for pages outside any group — the zero-diff
 * retrofit invariant) and its variant group. Core then sends every
 * internal link on a page to the linked page's version in that page's
 * language, in module HTML, rich text, link fields, menus and chrome
 * alike. Empty when no locales are registered: one language, nothing
 * to map. #1213 — reads the variant rows of exactly the asked pages (one
 * read per 1000), so a caller that asks only for the pages a render
 * references pays for those, and a build asking for the whole site pays
 * one read per 1000 pages.
 */
async function pageVariantPartition(
  q: PluginAdminQuery,
  pageIds: readonly string[],
  locales: ReadonlyMap<string, LocaleRow>,
  ctx?: unknown,
): Promise<Record<string, { variant: string; group: string | null }>> {
  const out: Record<string, { variant: string; group: string | null }> = {};
  if (locales.size === 0) return out;
  const def = defaultLocale(locales);
  if (!def) {
    throw new Error(
      "international-site: locales are registered but none is the default — set_locales with exactly one isDefault",
    );
  }
  const rowByPage = await loadVariantsByPage(q, pageIds, ctx);
  for (const id of pageIds) {
    const row = rowByPage.get(id);
    if (!row) {
      out[id] = { variant: def.code, group: null };
      continue;
    }
    if (!locales.has(row.locale_code)) {
      throw new Error(
        `international-site: page ${id} references locale "${row.locale_code}" which is not registered`,
      );
    }
    out[id] = { variant: row.locale_code, group: row.group_id };
  }
  return out;
}

const linkResolveArgs = z.object({ pageIds: z.array(z.string().uuid()) }).strict();

const shareImagesArgs = z.object({ pageIds: z.array(z.string().uuid()) }).strict();

const localeShareImageValue = z.object({ assetId: z.string().uuid() }).strict();

const setLocaleShareImageArgs = z
  .object({ localeCode: z.string().min(2).max(35), mediaId: z.string().uuid().nullable() })
  .strict();

/** What the chrome and page translation operations need, with a fresh
 *  locale registry (#592, #741). */
async function chromeDepsOf(ctx: unknown): Promise<ChromeDeps> {
  const q = adminQueryOf(ctx);
  const reg = await refreshLocaleCache(q, ctx);
  const cms = cmsOf(ctx);
  // Epic #1107 — local lists in chrome are read with their list types
  // (which entry fields are text is the type's to say). Once per render
  // pass (#1213): content_variants and list_resolve both need them.
  const types = await onceIn(renderMemoOf(ctx), "listTypes", () =>
    cms.call<{ listTypes: { slug: string; definition: ListTypeDef }[] }>("list_types.list", {}),
  );
  return {
    q,
    cms,
    locales: reg.byCode,
    listTypes: new Map(types.listTypes.map((t) => [t.slug, t.definition])),
  };
}

/**
 * #690 — the page in `localeCode` that is `pageId`'s language
 * counterpart: a member of its variant group, or the page itself when it
 * is in no group and `localeCode` is the default locale (ungrouped pages
 * belong to the default locale). Null when no such page exists yet.
 */
async function counterpartInLocale(
  q: PluginAdminQuery,
  pageId: string,
  localeCode: string,
  ctx?: unknown,
): Promise<string | null> {
  const reg = await refreshLocaleCache(q, ctx);
  const variant = (await loadVariantsByPage(q, [pageId], ctx)).get(pageId);
  if (!variant) return defaultLocale(reg.byCode)?.code === localeCode ? pageId : null;
  if (variant.locale_code === localeCode) return pageId;
  const rows = (await q.list("page_variants", {
    group_id: variant.group_id,
    locale_code: localeCode,
    limit: 1,
  })) as unknown as PageVariantRow[];
  return rows[0]?.page_id ?? null;
}

/**
 * Refuse to drop a locale that live pages still carry. Every URL and
 * render path resolves a variant's locale through the registry and fails
 * loudly on an unknown code, so dropping one strands its pages: their
 * paths can no longer be composed (merges, URL migrations, refreshes and
 * builds all stop on them).
 */
async function assertRemovedLocalesUnused(
  q: PluginAdminQuery,
  cms: CmsHandle,
  removedCodes: readonly string[],
): Promise<void> {
  if (removedCodes.length === 0) return;
  const livePageIds = new Set(
    (await cms.call<{ pages: { id: string }[] }>("pages.list", {})).pages.map((p) => p.id),
  );
  for (const code of removedCodes) {
    const rows = (await listAll(q, "page_variants", {
      locale_code: code,
    })) as unknown as PageVariantRow[];
    const used = rows.filter((r) => livePageIds.has(r.page_id)).map((r) => r.page_id);
    if (used.length > 0) {
      throw new Error(
        `set_locales: locale "${code}" is still used by ${used.length} page(s) (${used.slice(0, 5).join(", ")}${used.length > 5 ? ", …" : ""}). Delete those pages (delete_pages_many) or unlink them (unlink_page_variants) first, then call set_locales again — or keep "${code}" in the list.`,
      );
    }
  }
}

/** A throwaway slug for the copy while it has no locale prefix yet (see
 *  create_variant): random, so it never collides with a real page. */
function provisionalSlug(slug: string, localeCode: string): string {
  const nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  // Core slugs are at most 64 chars: slug ≤ 40 + "-" + locale ≤ 12 +
  // "-" + 10-char nonce = 64. A trailing hyphen never results (the
  // nonce ends it).
  const locale = localeCode
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 12);
  const base = slug.slice(0, 40).replace(/-+$/, "");
  return `${base}-${locale}-${nonce}`;
}

/**
 * The page core serves at the site root — core's own verdict
 * (`site_defaults.get` → `rootPageId`): the designated home, or, with
 * no designation, the top-level magic-slug page (`home`). Asking the
 * designation alone disagreed with core on every site whose home is the
 * magic-slug page: core served it at "/", the operator and the AI
 * called it the home, and create_variant refused the slug-less call its
 * own tool description prescribes for the home.
 */
async function siteHomePageId(cms: CmsHandle): Promise<string | null> {
  return (await siteRootPages(cms)).rootPageId;
}

/** The root and 404 pages core names in `site_defaults.get`. */
async function siteRootPages(
  cms: CmsHandle,
): Promise<{ rootPageId: string | null; notFoundPageId: string | null }> {
  const defaults = await cms.call<{
    defaults: { rootPageId: string | null; notFoundPageId: string | null } | null;
  }>("site_defaults.get", {});
  return {
    rootPageId: defaults.defaults?.rootPageId ?? null,
    notFoundPageId: defaults.defaults?.notFoundPageId ?? null,
  };
}

/** {@link siteRootPages}, read once per render pass. */
function siteRootPagesIn(ctx: unknown) {
  return onceIn(renderMemoOf(ctx), "siteRootPages", () => siteRootPages(cmsOf(ctx)));
}

/**
 * #1305 — the page core ships as `/404.html` (`set_not_found_page`), or
 * null. It answers every unknown URL and never its own path, so it is
 * no language version a visitor or a search engine can be sent to: it
 * gets no hreflang, sitemap alternates or switcher entries, and the
 * other pages of its group do not name it.
 */
async function notFoundPageId(ctx: unknown): Promise<string | null> {
  return (await siteRootPagesIn(ctx)).notFoundPageId;
}

/** Shared by link_page_variants and create_variant: join `pageId` into
 *  `groupPageId`'s variant group (minting the group with the anchor as
 *  source when none exists), then refresh the composed path. */
async function linkPageIntoGroup(
  ctx: unknown,
  args: {
    groupPageId: string;
    pageId: string;
    localeCode: string;
    /** "skip" for a page whose pre-link URL was never public (a
     *  provisional copy) — its old URL must not get a redirect. */
    redirectFromOld?: "auto" | "skip";
  },
): Promise<{ groupId: string; path: string; pathMoved: boolean }> {
  const { groupPageId, pageId, localeCode } = args;
  const q = adminQueryOf(ctx);
  const cms = cmsOf(ctx);
  const reg = await refreshLocaleCache(q, ctx);
  if (!reg.byCode.has(localeCode)) {
    throw new Error(
      `locale "${localeCode}" is not registered — call set_locales first (list current codes via intl_status)`,
    );
  }
  // #690 — joining the HOME page's group makes the page its locale's
  // root ("/de"). A root has no parent and no child pages: a nested page
  // would keep its parent chain, and children under a root would stop
  // extending their parent's URL. Refuse before writing anything.
  if ((await siteHomePageId(cms)) === groupPageId) {
    // #1269 — the page and the pages below it, not the site.
    type Listed = { pages: { id: string; currentPath: string; parentPageId: string | null }[] };
    const [own, below] = await Promise.all([
      cms.call<Listed>("pages.list", { pageIds: [pageId] }),
      cms.call<Listed>("pages.list", { underPageId: pageId }),
    ]);
    const target = own.pages[0];
    const children = below.pages.filter((p) => p.parentPageId === pageId);
    if (target?.parentPageId) {
      throw new Error(
        `page ${target.currentPath} sits under another page, but the home page's ${localeCode} counterpart is that locale's root — move it to the top level first (move_pages with parent null), then link it`,
      );
    }
    if (children.length > 0) {
      throw new Error(
        `page ${target?.currentPath ?? pageId} has ${children.length} child page(s), but the home page's ${localeCode} counterpart is that locale's root and cannot have child pages — move them first (move_pages), then link it`,
      );
    }
  }
  const anchor = (await q.list("page_variants", {
    page_id: groupPageId,
    limit: 1,
  })) as unknown as PageVariantRow[];
  let groupId = anchor[0]?.group_id;
  if (!groupId) {
    // The anchor page starts its own group as the source variant.
    groupId = crypto.randomUUID();
    const def = defaultLocale(reg.byCode);
    await q.insert("page_variants", {
      group_id: groupId,
      page_id: groupPageId,
      locale_code: def?.code ?? localeCode,
      translation_status: "source",
    });
  }
  const dupe = (await q.list("page_variants", {
    page_id: pageId,
    limit: 1,
  })) as unknown as PageVariantRow[];
  if (dupe[0]) {
    throw new Error(
      `page ${pageId} is already in variant group ${dupe[0].group_id} — unlink_page_variants first`,
    );
  }
  // A linked page is taken as translated as it stands: its basis is the
  // group source's content now (#1267).
  const sourceRows = (await q.list("page_variants", {
    group_id: groupId,
    translation_status: "source",
    limit: 1,
  })) as unknown as PageVariantRow[];
  const sourcePageId = sourceRows[0]?.page_id;
  if (!sourcePageId) {
    throw new Error(
      `variant group ${groupId} has no source variant — link the original page first`,
    );
  }
  await q.insert("page_variants", {
    group_id: groupId,
    page_id: pageId,
    locale_code: localeCode,
    translation_status: "up_to_date",
    source_hash: await currentSourceFingerprint({ cms }, sourcePageId),
  });
  // The locale annotation changed → the composed path may move.
  const refreshed = await cms.call<{ path: string; moved: boolean }>("pages.refresh_current_path", {
    pageId,
    redirectFromOld: args.redirectFromOld ?? "auto",
  });
  return { groupId, path: refreshed.path, pathMoved: refreshed.moved };
}

/** One published version of a page's group, without its URL. */
interface PublishedVersion {
  pageId: string;
  localeCode: string;
  isDefault: boolean;
  /** The locale's operator-facing name ("Deutsch"), for switcher labels. */
  displayName: string;
}

interface PublishedVariant extends PublishedVersion {
  href: string;
}

/**
 * #398 — per requested page: every PUBLISHED version of its group. Pages
 * outside any group, groups with fewer than two published versions, and
 * unpublished sole survivors have none — hreflang only makes sense between
 * real alternates. The site's 404 page is no version (#1305,
 * {@link notFoundPageId}).
 *
 * #1729 — hreflang names these by page id and core builds their URLs, so
 * this set needs none; the switcher's links take them from
 * {@link publishedVariantMatrix}.
 */
async function publishedVersions(
  ctx: unknown,
  pageIds: readonly string[],
): Promise<Map<string, PublishedVersion[]>> {
  const q = adminQueryOf(ctx);
  const cms = cmsOf(ctx);
  const reg = await refreshLocaleCache(q, ctx);
  const out = new Map<string, PublishedVersion[]>();
  if (reg.byCode.size === 0) return out;
  // #1213 — one render pass asks for the same page's versions from
  // language_links, head_contributions and the static selector: compute
  // them once per pass, so the switcher and hreflang also read the same rows.
  const byPage = await batchIn<PublishedVersion[] | null>(renderMemoOf(ctx), "versions").getMany(
    pageIds,
    (missing) => computeVersions(ctx, q, cms, reg, missing),
    null,
  );
  for (const [pageId, versions] of byPage) if (versions) out.set(pageId, versions);
  return out;
}

/**
 * #398 — {@link publishedVersions} with each version's absolute URL, for
 * the language switcher (`language_links`, `staticRender`).
 *
 * #590 — the URLs come from core (`pages.resolve_public_urls`), never
 * from this plugin: core's builder is the one that produces each page's
 * canonical, so every switcher link is byte-identical to the canonical of
 * the page it points at — trailing slash per the serving target's
 * `pageUrlStyle`, host per the locale's host strategy, canonical override
 * honoured. (It also fails loudly when the site base URL is unset, #551.)
 */
async function publishedVariantMatrix(
  ctx: unknown,
  pageIds: readonly string[],
  pageUrlStyle: PageUrlStyle,
): Promise<Map<string, PublishedVariant[]>> {
  const versions = await publishedVersions(ctx, pageIds);
  const out = new Map<string, PublishedVariant[]>();
  const linked = [...new Set([...versions.values()].flatMap((g) => g.map((v) => v.pageId)))];
  if (linked.length === 0) return out;
  const cms = cmsOf(ctx);
  const urls = await batchIn<string | null>(renderMemoOf(ctx), `urls:${pageUrlStyle}`).getMany(
    linked,
    async (missing) => {
      const resolved = new Map<string, string>();
      for (const slice of chunked(missing)) {
        const r = await cms.call<{ urls: Record<string, string> }>("pages.resolve_public_urls", {
          pageIds: slice,
          pageUrlStyle,
        });
        for (const [id, url] of Object.entries(r.urls)) resolved.set(id, url);
      }
      return resolved;
    },
    null,
  );
  for (const [pageId, group] of versions) {
    out.set(
      pageId,
      group.map((v) => {
        const href = urls.get(v.pageId);
        if (href === undefined || href === null) {
          throw new Error(`international-site: core resolved no public URL for page ${v.pageId}`);
        }
        return { ...v, href };
      }),
    );
  }
  return out;
}

/**
 * The versions of `pageIds`, from the variant rows of those pages and of
 * their groups only (#1213): its cost follows the pages asked about, not
 * the site. It used to read every variant row (silently only the first
 * 1000) and every page of the site, on every call.
 */
async function computeVersions(
  ctx: unknown,
  q: PluginAdminQuery,
  cms: CmsHandle,
  reg: LocaleRegistry,
  pageIds: readonly string[],
): Promise<Map<string, PublishedVersion[]>> {
  const out = new Map<string, PublishedVersion[]>();
  const variants = await loadVariantsByPage(q, pageIds, ctx);
  const groupIds = [...new Set([...variants.values()].map((v) => v.group_id))];
  if (groupIds.length === 0) return out;
  const members = await loadGroupMembers(q, groupIds, ctx);
  const [statuses, notFound] = await Promise.all([
    loadPageStatuses(
      cms,
      [...members.values()].flatMap((group) => group.map((v) => v.page_id)),
      ctx,
    ),
    notFoundPageId(ctx),
  ]);

  const byGroup = new Map<string, PublishedVersion[]>();
  for (const groupId of groupIds) {
    const published: PublishedVersion[] = [];
    for (const v of members.get(groupId) ?? []) {
      if (statuses.get(v.page_id) !== "published") continue;
      // #1305 — served as /404.html, never at its own URL: not a version.
      if (v.page_id === notFound) continue;
      const locale = reg.byCode.get(v.locale_code);
      if (!locale) {
        throw new Error(
          `international-site: variant group ${v.group_id} references unregistered locale "${v.locale_code}"`,
        );
      }
      published.push({
        pageId: v.page_id,
        localeCode: locale.code,
        isDefault: locale.is_default,
        displayName: locale.display_name,
      });
    }
    if (published.length >= 2) byGroup.set(groupId, published);
  }
  for (const [pageId, v] of variants) {
    const published = byGroup.get(v.group_id);
    if (published && pageId !== notFound) out.set(pageId, published);
  }
  return out;
}

/** A page's publication status, and whether its SEO says noindex. */
interface PageState {
  readonly status: "draft" | "published";
  readonly noindex: boolean;
}

/**
 * {@link PageState} of each page (null = deleted or not visible in this
 * scope), from core's `pages.list_statuses`: the named pages only, one
 * call per 1000, memoised per render pass (#1213). Both answers come from
 * one read, so hreflang asks nothing more than the switcher already did.
 */
async function loadPageStates(
  cms: CmsHandle,
  pageIds: readonly string[],
  ctx: unknown,
): Promise<Map<string, PageState | null>> {
  return batchIn<PageState | null>(renderMemoOf(ctx), "pageState").getMany(
    pageIds,
    async (missing) => {
      const out = new Map<string, PageState>();
      for (const slice of chunked(missing)) {
        const answer = await cms.call<{
          statuses: Record<string, "draft" | "published">;
          noindex: string[];
        }>("pages.list_statuses", { pageIds: slice });
        const noindex = new Set(answer.noindex);
        for (const [id, status] of Object.entries(answer.statuses)) {
          out.set(id, { status, noindex: noindex.has(id) });
        }
      }
      return out;
    },
    null,
  );
}

/** Publication status of each page (null = deleted or not visible in this scope). */
async function loadPageStatuses(
  cms: CmsHandle,
  pageIds: readonly string[],
  ctx: unknown,
): Promise<Map<string, "draft" | "published" | null>> {
  const states = await loadPageStates(cms, pageIds, ctx);
  return new Map([...states].map(([id, state]) => [id, state === null ? null : state.status]));
}

/** The pages among `pageIds` whose SEO says noindex in this scope ({@link hreflangSet}). */
async function loadNoindexPages(
  cms: CmsHandle,
  pageIds: readonly string[],
  ctx: unknown,
): Promise<Set<string>> {
  const states = await loadPageStates(cms, pageIds, ctx);
  return new Set([...states].flatMap(([id, state]) => (state?.noindex ? [id] : [])));
}

/**
 * The pages among `pageIds` that are the root of their own locale —
 * i.e. non-default-locale variants grouped with the site's designated
 * home page.
 *
 * Core knows one home; a multilingual site has one per locale. Core
 * cannot derive the rest (it has no locale concept since epic #380),
 * and the variant group is exactly the missing link, so the plugin
 * supplies it as a URL annotation and the composer honours it.
 */
async function localeRootPageIds(
  ctx: unknown,
  q: PluginAdminQuery,
  pageIds: readonly string[],
): Promise<Set<string>> {
  // The home's counterparts are the same for every page of a pass.
  const roots = await onceIn(renderMemoOf(ctx), "localeRoots", async () => {
    const homePageId = (await siteRootPagesIn(ctx)).rootPageId;
    if (!homePageId) return new Set<string>(); // the site has no home page at all
    const homeVariant = (await loadVariantsByPage(q, [homePageId], ctx)).get(homePageId);
    if (!homeVariant) return new Set<string>(); // home is not in any variant group
    const group = (await loadGroupMembers(q, [homeVariant.group_id], ctx)).get(
      homeVariant.group_id,
    );
    // The designated home keeps core's own root handling; only its
    // counterparts need the annotation.
    return new Set((group ?? []).map((v) => v.page_id).filter((id) => id !== homePageId));
  });
  return new Set(pageIds.filter((id) => roots.has(id)));
}

/** #741 — the Power-MCP half of the translation tools' descriptions. */
const MCP_TRANSLATE_PAGE =
  " Over the Power-MCP, when the install's AI is not available to you, it translates nothing itself: it returns a workItem with the exact prompt — translate it with your own model and send the answer back via apply_translations.";
const MCP_TRANSLATE_ALL =
  " Over the Power-MCP, when the install's AI is not available to you, it returns workItems (every stale page plus every language's pending chrome) — translate them yourself and send all answers back in one apply_translations call.";
const MCP_TRANSLATE_CHROME =
  " Over the Power-MCP, when the install's AI is not available to you, it returns a workItem for the language (or says there is nothing to do) — translate it yourself and send the answer back via apply_translations.";
const MCP_REATTACH =
  " Over the Power-MCP, when the install's AI is not available to you, the approved run switches the entry back but does not translate it: then call translate_chrome for that language, translate its workItem yourself and send it back via apply_translations.";

const setNeutralTermsArgs = z
  .object({
    add: z.array(z.string().min(1).max(200)).max(200).optional(),
    remove: z.array(z.string().min(1).max(200)).max(200).optional(),
    localeCode: z.string().min(2).max(35).optional(),
  })
  .strict();

const translateVariantArgs = z
  .object({
    variantPageId: z.string().min(1),
    mode: z.enum(["auto", "full", "update"]).optional(),
    // #1819 — own versions handed back to the translator (intl_status refs).
    resumeAutomatic: z.array(z.string().min(1).max(500)).max(200).optional(),
  })
  .strict();

/**
 * #741 — translate_all_stale for a delegated call: every needs_update
 * variant and every non-default locale's pending chrome as work items in
 * ONE response, each independently appliable, so the agent can translate
 * them all and answer with a single apply_translations call. No AI call,
 * no write (beyond chrome staleness markers).
 */
async function allStaleWorkItems(
  deps: ChromeDeps,
  stale: readonly PageVariantRow[],
): Promise<{
  workItems: AiWorkItem[];
  pages: number;
  chromeLocales: number;
  failed: Array<{ pageId: string; error: string }>;
  chromeFailed: Array<{ localeCode: string; error: string }>;
  nextStep: string;
}> {
  const workItems: AiWorkItem[] = [];
  const failed: Array<{ pageId: string; error: string }> = [];
  for (const row of stale) {
    try {
      const prepared = await preparePageTranslation(deps, { variantPageId: row.page_id });
      workItems.push(pageWorkItem(prepared, await pageTranslationBasis(prepared)));
    } catch (e) {
      failed.push({ pageId: row.page_id, error: (e as Error).message });
    }
  }
  const pages = workItems.length;
  const chromeFailed: Array<{ localeCode: string; error: string }> = [];
  for (const locale of [...deps.locales.values()].filter((l) => !l.is_default)) {
    try {
      const prepared = await prepareChromeTranslation(deps, { localeCode: locale.code });
      if (prepared.prompt === null) continue;
      workItems.push(chromeWorkItem(prepared, await chromeTranslationBasis(prepared)));
    } catch (e) {
      chromeFailed.push({ localeCode: locale.code, error: (e as Error).message });
    }
  }
  return {
    workItems,
    pages,
    chromeLocales: workItems.length - pages,
    failed,
    chromeFailed,
    nextStep:
      workItems.length === 0
        ? "Nothing to translate: no page variant is stale and every language's chrome is up to date."
        : `Answer every work item's instructions with your own model, then send ALL answers back in ONE ${APPLY_TRANSLATIONS_TOOL} call: one items[] entry per work item (its apply.args.items[0] plus your answer as result).`,
  };
}

export default definePlugin<PluginContextTier1>({
  slug: "international-site",
  version: "0.2.0",
  tier: 1,
  // No cms_public tables — visitor-facing data (the language selector)
  // renders from published variant groups at build time (#398).
  schema: {},
  /** #1387 — translation settings and copy; no column here is personal or secret. */
  aiReadableTables: [
    "locales",
    "page_variants",
    "glossary",
    "style_guides",
    "settings",
    "chrome_variants",
    "list_value_translations",
    "list_item_visibility",
    "term_translations",
    "page_prop_translations",
    "translated_fields",
    "page_audit",
  ],
  adminSchema: {
    locales: {
      code: "string",
      display_name: "string",
      url_strategy: "enum:none,subdirectory,subdomain,domain",
      url_host: "text",
      is_default: "bool",
      created_at: "timestamp",
    },
    page_variants: {
      group_id: "uuid",
      page_id: "ref:pages:cascade",
      locale_code: "string",
      translation_status: "enum:source,up_to_date,needs_update",
      // #1267 — the source content's fingerprint when the variant became
      // up to date, so a rebuild flags exactly the changed sources.
      source_hash: "text",
      // Retired by #1267 (it held a domain-event id): no longer written.
      // Still declared so the previous release's writes succeed during the
      // roll; removed with the domain-event tables (0442's release).
      source_event_cursor: "int",
      created_at: "timestamp",
    },
    glossary: {
      term: "string",
      locale_code: "string",
      translation: "string",
      context: "text",
      created_at: "timestamp",
    },
    // #1449 — terms that stay as they are: in one language, or in every
    // language (`locale_code` "*"). Read by the language checks and by
    // every translation.
    neutral_terms: {
      term: "string",
      locale_code: "string",
      created_at: "timestamp",
    },
    style_guides: {
      locale_code: "string",
      body: "text",
      created_at: "timestamp",
    },
    settings: {
      key: "string",
      value: "jsonb",
      created_at: "timestamp",
    },
    // #592 — a language's version of one piece of shared chrome
    // (`layout:<layoutId>:<block>:<index>` or `instance:<id>`).
    chrome_variants: {
      target_key: "string",
      locale_code: "string",
      mode: "enum:translated,independent",
      module_id: "uuid",
      values: "jsonb",
      translation_status: "enum:up_to_date,needs_update",
      source_hash: "text",
      created_at: "timestamp",
    },
    // Epic #1107 — list translations by value address
    // (`list/<listId>/item/<itemId>/<field>`,
    // `instance/<ciId>/<field>/item/<itemId>/<itemField>`); `value` null =
    // missing. Orphaned rows (address gone) are kept until the removal is
    // live, so an undo restores them.
    list_value_translations: {
      locale_code: "string",
      address: "text",
      // #1269 — the list, instance or plugin source the address belongs to
      // (`list:<id>`, `instance:<id>`, `source:<name>`; list-reconcile.ts),
      // so a reconcile reads one target's rows, a removed entry's included.
      target: "text",
      value: "text",
      source_hash: "text",
      status: "enum:translated,needs_update,missing,orphaned",
      orphaned_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    // Entries hidden in one language by the operator (address of the entry).
    list_item_visibility: {
      locale_code: "string",
      address: "text",
      hidden: "bool",
      created_at: "timestamp",
    },
    // Vocabulary entries (categories, tags) per language; the slug is
    // unique per list and language (checked on write).
    term_translations: {
      locale_code: "string",
      list_id: "uuid",
      item_id: "uuid",
      name: "text",
      slug: "text",
      source_hash: "text",
      status: "enum:translated,needs_update,missing,orphaned",
      orphaned_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    // #1819 — what the plugin last wrote into a language page's own fields
    // (module content, page properties): an own version is a value that
    // differs from it, and is never overwritten (./field-writes.ts).
    translated_fields: {
      page_id: "uuid",
      field: "text",
      source_hash: "text",
      written_hash: "text",
      written_by: "enum:copy,translation,move",
      // #1821 review — the page's value before a write under way.
      prior_hash: "text",
      created_at: "timestamp",
    },
    // Page properties of a language version, as stored before #1819 (they
    // are the page's own fields since): read only by the one-time move
    // into the pages (./page-prop-move.ts) and the checks that name it.
    page_prop_translations: {
      locale_code: "string",
      page_id: "uuid",
      field: "string",
      value: "text",
      source_hash: "text",
      status: "enum:translated,needs_update,missing,orphaned",
      orphaned_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    // #1843 — one row per staged page: the language it was judged in, and
    // what the Stage audit's whole-site check needs of it (its links into
    // another language, hreflang alternates outside its group, findings
    // about shared markup; `noted` marks the rows that carry any).
    // ./feed.ts writes it from the content feed, ./site-audit.ts reads the
    // noted rows once per audit.
    page_audit: {
      page_id: "ref:pages:cascade",
      locale: "string",
      noted: "bool",
      links: "jsonb",
      alternates: "jsonb",
      shared: "jsonb",
      created_at: "timestamp",
    },
  },
  /**
   * #1292 — every table grows with pages × languages (#1003). `page_id`
   * of page_variants is a `ref:` column, which the host indexes itself;
   * the staleness passes page `translation_status` / `locale_code` rows
   * by id; translations are read per language by address, page or term.
   */
  indexes: {
    adminSchema: {
      page_variants: [
        ["group_id", "translation_status"],
        ["translation_status", "id"],
        ["locale_code", "id"],
      ],
      glossary: [["locale_code", "term"]],
      neutral_terms: [["locale_code", "term"]],
      style_guides: [["locale_code"]],
      settings: [["key"]],
      // #1269 — the change consumer reads one target's rows (by target,
      // list or page, every language) and the orphaned rows by status.
      list_value_translations: [["locale_code", "address"], ["target"], ["status"]],
      list_item_visibility: [["locale_code", "address"]],
      term_translations: [["locale_code", "list_id", "item_id"], ["list_id"], ["status"]],
      page_prop_translations: [["locale_code", "page_id", "field"], ["page_id"], ["status"]],
      translated_fields: [["page_id", "field"]],
      // The whole-site check reads the rows that carry notes.
      page_audit: [["noted"]],
    },
  },
  requestedCapabilities: [
    "cms_admin",
    "cms_admin_schema",
    "ai_provider",
    "chat_runner_tools",
    "background_workers",
    "change_journal",
    "head_contributions",
    "content_variants",
    "link_resolve",
    "list_sources",
    "list_resolve",
    // #1843 — the staged pages with their facts, through the content feed.
    "page_output",
    // #1729 — its locale prefixes and hosts shape page addresses: the
    // url_slots grant, as for a runtime-installed plugin (one plugin model).
    "url_slots",
  ],
  /** Visitor-facing surface (default deny — everything else is
   *  refused a visitor-context dispatch). */
  publicOperations: [],
  /**
   * The language of the page the live editor shows, next to its address:
   * the code as the label, the other versions in the popover (each opens
   * in the editor), the out-of-date ones counted.
   */
  editorToolbar: [
    {
      id: "languages",
      title: "Languages",
      icon: "globe",
      operation: "editor_languages",
      permission: "content.read",
      prompts: [
        {
          label: "Translate this page",
          text: "Translate {page} into every language it is missing or out of date in.",
        },
        { label: "Add a language", text: "Add a new language to the site." },
      ],
    },
  ],
  operations: {
    /**
     * #390 I/O phase — per-page URL annotations from the variant table:
     * `{ locale, isDefaultLocale, urlStrategy }`. Pages without a
     * variant row belong to the default locale (the zero-diff retrofit
     * invariant); with NO locales registered at all, every page is
     * annotation-free and composes to its bare shape.
     */
    url_annotations: async (ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      const annotations: Record<string, Record<string, unknown>> = {};
      if (reg.byCode.size === 0) {
        for (const id of pageIds) annotations[id] = {};
        return { annotations };
      }
      const locales = await localesByPage(q, pageIds, reg.byCode, ctx);
      // Which of these pages is the home page IN ITS OWN LOCALE. The
      // site has exactly one designated home (site_defaults), so core
      // composes every other page as `<prefix>/<slug>` — which put the
      // German home at `/de/startseite` instead of `/de/`. A live run
      // hit this and did the only thing available to it: tried to give
      // the variant the sentinel slug `home`, which is unique
      // site-wide, and collided with the English home. The locale root
      // is variant-group knowledge, so it is answered here rather than
      // worked around by duplicating a slug.
      const homeVariantIds = await localeRootPageIds(ctx, q, pageIds);
      for (const [id, locale] of locales) {
        annotations[id] = {
          locale: locale.code,
          isDefaultLocale: locale.is_default,
          urlStrategy: locale.url_strategy,
          ...(locale.url_host ? { urlHost: locale.url_host } : {}),
          ...(homeVariantIds.has(id) ? { isLocaleRoot: true } : {}),
          // Encode is pure, so the site-wide switch rides per page.
          ...(locale.is_default && reg.prefixDefaultLocale
            ? { [PREFIX_DEFAULT_LOCALE_ANNOTATION]: true }
            : {}),
        };
      }
      return { annotations };
    },

    /**
     * Resolver for the `language_links` list source. Batched over the
     * pages of one render pass, mirroring `head_contributions` — the
     * same published-variant matrix feeds both, so the visible switcher
     * and the hreflang tags can never disagree about what is published.
     * The locale code is the entry id: stable across renders.
     */
    language_links: async (ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      const matrix = await publishedVariantMatrix(ctx, pageIds, pageUrlStyleOf(args));
      const sources: Record<
        string,
        Record<string, Array<{ id: string; values: Record<string, unknown> }>>
      > = {};
      for (const pageId of pageIds) {
        const variants = matrix.get(pageId);
        sources[pageId] = {
          // An absent group yields an empty list, not a missing one:
          // "this page has no alternates" is data the module should be
          // allowed to render nothing for.
          language_links: (variants ?? []).map((v) => ({
            id: v.localeCode,
            values: {
              href: { href: v.href },
              label: v.displayName,
              locale: v.localeCode,
              is_current: v.pageId === pageId,
            },
          })),
        };
      }
      return { sources };
    },

    /**
     * Epic #1107 — the list-resolve composition point: per requested
     * language, the translated list values (by address) and the entries
     * hidden there. Read-only; a chat's preview sees the chat's rows.
     */
    list_resolve: async (ctx, args) => {
      const deps = await chromeDepsOf(ctx);
      return resolveListOverlays(
        deps,
        args,
        {
          byPage: (pageIds) => loadVariantsByPage(deps.q, pageIds, ctx),
          groupMembers: (groupIds) => loadGroupMembers(deps.q, groupIds, ctx),
        },
        renderMemoOf(ctx),
      );
    },

    /** Epic #1107 — hide or show list entries in one language. */
    set_list_item_visibility: async (ctx, args) =>
      setListItemVisibility(await chromeDepsOf(ctx), args),

    /**
     * The content-feed handler (#1843): the staged pages, whole language
     * groups per call, answered with each page's Stage-audit findings and
     * its notes for the whole-site check (./feed.ts). Pure: it reads
     * nothing.
     */
    content_feed: async (_ctx, args) => judgeStagedPages(args as ContentFeedArgs),

    /**
     * The one whole-site call of a Stage audit (`siteAuditOperation`): the
     * site rules, the list-translation findings, and the rules that need
     * every page's notes at once — language links, alternates outside a
     * page's group, shared markup (./site-audit.ts). Main line; its one
     * write is the plugin's own derived setting of texts kept as they are.
     */
    site_audit: async (ctx, args) => siteAudit(await chromeDepsOf(ctx), args),

    /**
     * Core's `writeHintsOperation` hook: a module or content write by the
     * AI that hardcodes a link into another language gets a hint in the
     * same tool result (./write-hints.ts). Read-only, the writing chat's
     * scope.
     */
    write_hints: async (ctx, args) => {
      const { writes } = writeHintsArgs.parse(args);
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      if (reg.rows.length < 2) return { hints: [] };
      // #1269 — the hints need the home page's language versions only: read
      // its variant group, not the variant table (a read per 1000 rows on
      // every AI write, the scale gate's heaviest load).
      const homePageId = await siteHomePageId(cmsOf(ctx));
      const home = homePageId
        ? (await loadVariantsByPage(q, [homePageId], ctx)).get(homePageId)
        : undefined;
      const homeGroup = home
        ? ((await loadGroupMembers(q, [home.group_id], ctx)).get(home.group_id) ?? [home])
        : [];
      return {
        hints: writeHints(
          {
            locales: reg.byCode,
            prefixDefaultLocale: reg.prefixDefaultLocale,
            homeGroup,
            siteHomePageId: homePageId,
          },
          writes as PluginWrite[],
        ),
      };
    },

    /**
     * Epic #1107 — the "Languages" view of one list (or every list): per
     * entry and language, what is translated, stale, missing or hidden.
     * Read-only; the list editor's Languages tab renders it.
     */
    list_translation_status: async (ctx, args) => {
      const { listId } = z
        .object({ listId: z.string().uuid().optional() })
        .strict()
        .parse(args ?? {});
      const deps = await chromeDepsOf(ctx);
      const state = await loadListTranslationState(deps);
      const target = listId ? `list:${listId}` : null;
      return {
        locales: [...deps.locales.values()]
          .filter((l) => !l.is_default)
          .map((l) => ({ code: l.code, displayName: l.display_name })),
        lists: listStatus(deps, state).filter((t) => target === null || t.target === target),
        findings: listFindings(deps, state).filter((f) => target === null || f.target === target),
        hidden: state.visibility
          .filter(
            (r) => r.hidden && (listId === undefined || r.address.startsWith(`list/${listId}/`)),
          )
          .map((r) => ({ localeCode: r.locale_code, address: r.address })),
        // One list: every entry and what it shows in each language.
        ...(target
          ? {
              entries: entryStates(
                state.snapshot,
                target,
                [...deps.locales.values()].filter((l) => !l.is_default).map((l) => l.code),
                state.index,
                state.linkHasVersion,
                state.hiddenByOperator,
              ),
            }
          : {}),
      };
    },

    /**
     * #592 — the content-variants composition point: core asks, while
     * rendering, which chrome each page shows. Read-only.
     */
    content_variants: async (ctx, args) => {
      const deps = await chromeDepsOf(ctx);
      return resolveChromeVariants(deps, args, (pageIds) =>
        localesByPage(deps.q, pageIds, deps.locales, ctx),
      );
    },

    /**
     * #724 rollout D — the link-resolve composition point: every page's
     * language and variant group, so core resolves internal links to the
     * same-language version of their target. Read-only.
     */
    link_resolve: async (ctx, args) => {
      const { pageIds } = linkResolveArgs.parse(args);
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      return { pages: await pageVariantPartition(q, pageIds, reg.byCode, ctx) };
    },

    /**
     * #724 rollout E — where this plugin stores internal links (the
     * chrome variants' own values), for core's link migration. Read-only.
     */
    link_locations: async (ctx) => chromeLinkLocations(adminQueryOf(ctx), cmsOf(ctx)),

    /**
     * #592 — translate a language's shared chrome in one AI call. #741 —
     * on a delegated call: the same prompt as a work item for the agent.
     */
    translate_chrome: async (ctx, args) => {
      const { localeCode } = z
        .object({ localeCode: z.string().min(2).max(35) })
        .strict()
        .parse(args);
      if (!isAiDelegated(ctx)) {
        return translateChrome(await chromeDepsOf(ctx), aiOf(ctx), { localeCode });
      }
      const prepared = await prepareChromeTranslation(await chromeDepsOf(ctx), { localeCode });
      const counts = {
        upToDate: prepared.upToDate,
        skippedIndependent: prepared.skippedIndependent,
        nothingToTranslate: prepared.nothingToTranslate,
      };
      if (prepared.prompt === null) {
        return {
          translated: 0,
          ...counts,
          nextStep: `Nothing to translate: the ${prepared.locale.display_name} chrome is up to date (independent entries are left alone).`,
        };
      }
      return {
        workItem: chromeWorkItem(prepared, await chromeTranslationBasis(prepared)),
        offered: prepared.offered.length,
        ...counts,
        nextStep: WORK_ITEM_NEXT_STEP,
      };
    },

    /** #592 — give languages their own chrome content (independent mode). */
    set_chrome_variants: async (ctx, args) => setChromeVariants(await chromeDepsOf(ctx), args),

    /**
     * #592 — back to translated mode; runs only after the Owner approved.
     * #741 — delegated: flips the entry, the agent translates it via
     * translate_chrome's work item.
     */
    reattach_chrome_variant: async (ctx, args) =>
      isAiDelegated(ctx)
        ? reattachChromeVariantDelegated(await chromeDepsOf(ctx), args)
        : reattachChromeVariant(await chromeDepsOf(ctx), aiOf(ctx), args),

    /** Worker tick — keeps the decode-side locale cache warm. */
    refresh_locales: async (ctx) => {
      const reg = await refreshLocaleCache(adminQueryOf(ctx), ctx);
      return { locales: reg.rows.length };
    },

    /**
     * #396 — the AI's decision surface (CLAUDE.md §1A): the full
     * translation-state matrix in ONE call, so "is this page
     * translated?" never round-trips to the operator.
     */
    intl_status: async (ctx, args) => {
      const { pageId: fieldsOf } = z
        .object({ pageId: z.string().uuid().optional() })
        .strict()
        .parse(args ?? {});
      const q = adminQueryOf(ctx);
      const cms = cmsOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      const locales = reg.rows;
      const variants = (await listAll(q, "page_variants")) as unknown as PageVariantRow[];
      const pagesResult = await cms.call<{
        pages: { id: string; slug: string; title: string; status: string; currentPath: string }[];
      }>("pages.list", {});
      const pageById = new Map(pagesResult.pages.map((p) => [p.id, p]));
      // Marks the site home, so the AI knows up front that its
      // create_variant takes no slug (every other page needs one).
      const homePageId = await siteHomePageId(cms);
      const homeFlag = (pageId: string) => (pageId === homePageId ? { isSiteHome: true } : {});

      const groups = new Map<string, Array<Record<string, unknown>>>();
      const linkedPageIds = new Set<string>();
      for (const v of variants) {
        const page = pageById.get(v.page_id);
        if (!page) continue; // deleted page — cascade lag
        linkedPageIds.add(v.page_id);
        const list = groups.get(v.group_id) ?? [];
        list.push({
          pageId: v.page_id,
          slug: page.slug,
          title: page.title,
          path: page.currentPath,
          pageStatus: page.status,
          locale: v.locale_code,
          translationStatus: v.translation_status,
          ...homeFlag(v.page_id),
        });
        groups.set(v.group_id, list);
      }

      const staleCounts: Record<string, number> = {};
      for (const v of variants) {
        if (v.translation_status === "needs_update") {
          staleCounts[v.locale_code] = (staleCounts[v.locale_code] ?? 0) + 1;
        }
      }

      return {
        locales: locales.map((l) => ({
          code: l.code,
          displayName: l.display_name,
          urlStrategy: l.url_strategy,
          urlHost: l.url_host,
          isDefault: l.is_default,
        })),
        // Site-wide: the default locale is prefixed too (home stays at "/").
        prefixDefaultLocale: reg.prefixDefaultLocale,
        // #1452 — locale code → the language's default share image.
        shareImages: await loadLocaleShareImages(q),
        groups: [...groups.entries()].map(([groupId, vs]) => ({ groupId, variants: vs })),
        // Pages without a variant row belong to the default locale and
        // have NO translations yet — the AI's to-do surface.
        unassignedPages: pagesResult.pages
          .filter((p) => !linkedPageIds.has(p.id))
          .map((p) => ({
            pageId: p.id,
            slug: p.slug,
            title: p.title,
            path: p.currentPath,
            ...homeFlag(p.id),
          })),
        staleCounts,
        // #592 — the shared chrome (layout header/footer/menus, content
        // synced across pages) and what each language has for it.
        chrome: await chromeStatus(await chromeDepsOf(ctx)),
        // Epic #1107 — lists (menus, footer links, categories, local lists
        // in shared content, page properties of language versions): per
        // list and language how many texts are translated / stale /
        // missing, and what keeps a language from showing them.
        ...(await (async () => {
          const deps = await chromeDepsOf(ctx);
          const state = await loadListTranslationState(deps);
          return { lists: listStatus(deps, state), listFindings: listFindings(deps, state) };
        })()),
        // #1819 — page property translations from before they became the
        // pages' own fields: shown nowhere until moved.
        ...(await (async () => {
          const pending = await pendingPropertyMoves({ q, cms });
          return pending === 0
            ? {}
            : {
                pagePropertyMoves: {
                  pending,
                  nextStep:
                    "translate_all_stale writes them into their language pages first (a value set there on purpose is kept), then translates what is out of date; then Stage.",
                },
              };
        })()),
        // #1819 — per field of the page's language versions: automatic or own.
        ...(fieldsOf === undefined
          ? {}
          : await (async () => {
              const deps = await chromeDepsOf(ctx);
              const own = variants.find((v) => v.page_id === fieldsOf);
              const pageIds =
                own?.translation_status === "source"
                  ? variants
                      .filter(
                        (v) => v.group_id === own.group_id && v.translation_status !== "source",
                      )
                      .map((v) => v.page_id)
                  : [fieldsOf];
              const pageFields = [];
              for (const id of pageIds) {
                const states = await pageFieldStates(deps, id);
                if (states) pageFields.push(states);
              }
              return { pageFields };
            })()),
      };
    },

    /**
     * The `languages` editor toolbar item: the shown page's language and
     * how its other versions stand (./editor-toolbar.ts). Read-only; it
     * runs on the editor's chat branch, so a version the chat just made
     * shows up at once.
     */
    editor_languages: async (ctx, args) => {
      const { pageId } = z.object({ pageId: z.string().uuid() }).strict().parse(args);
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      // #1255 — the shown page's variant group and its pages only: every
      // editor load read every variant row and every page of the site.
      const own = (await loadVariantsByPage(q, [pageId], ctx)).get(pageId);
      const variants = own
        ? ((await loadGroupMembers(q, [own.group_id], ctx)).get(own.group_id) ?? [own])
        : [];
      const statuses = await loadPageStatuses(
        cmsOf(ctx),
        [...new Set([pageId, ...variants.map((v) => v.page_id)])],
        ctx,
      );
      const pages = new Map<string, { id: string; status: string }>();
      for (const [id, status] of statuses) if (status !== null) pages.set(id, { id, status });
      return languageToolbarState({ pageId, locales: reg.rows, variants, pages });
    },

    /** Link an existing page into a variant group. */
    link_page_variants: async (ctx, args) =>
      linkPageIntoGroup(ctx, args as { groupPageId: string; pageId: string; localeCode: string }),

    /** Remove a page from its variant group (back to the default locale). */
    unlink_page_variants: async (ctx, args) => {
      const { pageId } = args as { pageId: string };
      const q = adminQueryOf(ctx);
      const cms = cmsOf(ctx);
      const rows = (await q.list("page_variants", {
        page_id: pageId,
        limit: 1,
      })) as unknown as PageVariantRow[];
      const row = rows[0];
      if (!row) {
        throw new Error(`page ${pageId} is not in any variant group — nothing to unlink`);
      }
      await q.delete("page_variants", row.id);
      const refreshed = await cms.call<{ path: string; moved: boolean }>(
        "pages.refresh_current_path",
        { pageId },
      );
      return { removedFromGroup: row.group_id, path: refreshed.path, pathMoved: refreshed.moved };
    },

    /**
     * Mint the counterpart page for a locale inside the source's group.
     * The slug is freely localizable (linkage is group_id, never
     * slug-derived); the new page lands as a DRAFT copy for #397's
     * translation pass (or manual editing).
     */
    create_variant: async (ctx, args) => {
      const { sourcePageId, localeCode, slug, title } = args as {
        sourcePageId: string;
        localeCode: string;
        slug?: string;
        title?: string;
      };
      const q = adminQueryOf(ctx);
      const cms = cmsOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      if (!reg.byCode.has(localeCode)) {
        throw new Error(`locale "${localeCode}" is not registered — call set_locales first`);
      }

      // Is the source the site's home? Then its counterpart is the ROOT
      // of its locale (`/de`), and the slug never reaches the URL —
      // which is precisely why the slug must not be the AI's problem
      // here. Slugs went globally unique with #384, so the obvious
      // expression of "this is the German homepage" — reusing the
      // source's own `home` — collides with the English page and leaves
      // the AI improvising renames that cannot succeed either.
      //
      // "Home" is core's verdict, not just the designation: a site whose
      // home is the magic-slug page (`home`, no site_defaults row) serves
      // it at "/" too, and the AI rightly omits the slug for it.
      const homePageId = await siteHomePageId(cms);
      const isLocaleRoot = homePageId === sourcePageId;

      // #1269 — the source page (its parent only for the error), never the whole site:
      // the gate's agents call this per page, and each whole read cost the
      // 50k-page site plus the branch overlay of every pending page.
      type Listed = {
        pages: { id: string; slug: string; currentPath: string; parentPageId: string | null }[];
      };
      const pageOf = async (id: string) =>
        (await cms.call<Listed>("pages.list", { pageIds: [id] })).pages[0];
      const source = await pageOf(sourcePageId);
      const sourceSlug = source?.slug;
      if (!source || !sourceSlug) {
        throw new Error(`source page ${sourcePageId} not found — check intl_status for page ids`);
      }
      // Nested pages (#690): the counterpart sits under the parent's
      // counterpart in the same locale, so /pricing/teams becomes
      // /de/preise/teams — never under the source-language parent.
      let variantParentId: string | null = null;
      if (source.parentPageId !== null) {
        variantParentId = await counterpartInLocale(
          adminQueryOf(ctx),
          source.parentPageId,
          localeCode,
          ctx,
        );
        if (variantParentId === null) {
          const parent = await pageOf(source.parentPageId);
          const parentPath = parent?.currentPath ?? source.parentPageId;
          // The suggested call must itself succeed: it carries a slug
          // unless the parent is the home (whose counterpart takes none).
          const slugArg =
            source.parentPageId === homePageId
              ? ""
              : `, slug: "<${localeCode} slug for '${parent?.slug ?? "the parent"}'>"`;
          throw new Error(
            `create_variant: "${source.currentPath}" sits under ${parentPath}, which has no ${localeCode} counterpart yet. Create that first — create_variant({ sourcePageId: "${source.parentPageId}", localeCode: "${localeCode}"${slugArg} }) — then retry this page; its ${localeCode} version is placed under it.`,
          );
        }
      }

      // A locale root gets a derived, guaranteed-unique slug; anything
      // the caller passed would be ignored, so refuse it rather than
      // silently drop it (CLAUDE.md §2).
      if (isLocaleRoot && slug !== undefined) {
        throw new Error(
          `create_variant: "${sourceSlug}" is the site's home page, so its ${localeCode} counterpart is the root of that locale and resolves at "/${localeCode}" — its slug never appears in a URL. Omit \`slug\` and it is derived automatically.`,
        );
      }
      if (!isLocaleRoot && slug === undefined) {
        throw new Error(
          `create_variant: this page is not the site home, so the slug IS its URL segment under /${localeCode}/. Pass a slug — localized ("ueber-uns" for "about") or the same as the source's: URLs only need to differ, and the "/${localeCode}/" prefix already makes them differ.`,
        );
      }
      const newSlug = slug ?? `${sourceSlug}-${localeCode}`;
      const placement = { newParentPageId: variantParentId };

      // The copy exists BEFORE it joins the locale (no prefix yet), so a
      // slug equal to the source's can collide with the source itself.
      // Then the copy is made under a provisional slug and renamed once
      // the locale prefix applies; the draft was never live, so the
      // provisional URL gets no redirect.
      let duplicated: { pageId: string };
      let provisional = false;
      let provisionalSlugUsed = "";
      try {
        duplicated = await cms.call<{ pageId: string }>("pages.duplicate", {
          sourcePageId,
          newSlug,
          ...placement,
          ...(title ? { newTitle: title } : {}),
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("page already exists at")) throw e;
        provisionalSlugUsed = provisionalSlug(newSlug, localeCode);
        duplicated = await cms.call<{ pageId: string }>("pages.duplicate", {
          sourcePageId,
          newSlug: provisionalSlugUsed,
          ...placement,
          ...(title ? { newTitle: title } : {}),
        });
        provisional = true;
      }

      let linked = await linkPageIntoGroup(ctx, {
        groupPageId: sourcePageId,
        pageId: duplicated.pageId,
        localeCode,
        ...(provisional ? { redirectFromOld: "skip" as const } : {}),
      });
      if (provisional) {
        try {
          await cms.call("pages.update", {
            pageId: duplicated.pageId,
            slug: newSlug,
            redirectFromOld: "skip",
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new Error(
            `create_variant: the ${localeCode} variant was created (page ${duplicated.pageId}) under the provisional slug "${provisionalSlugUsed}", but slug "${newSlug}" is taken in that locale: ${msg}. Rename it with update_pages_many to a free slug.`,
          );
        }
        const path = await cms.call<{ path: string }>("pages.refresh_current_path", {
          pageId: duplicated.pageId,
          redirectFromOld: "skip",
        });
        linked = { ...linked, path: path.path };
      }
      // #1819 — the copy is what the plugin wrote: a value someone sets on
      // the draft before it is translated reads as an own version, and the
      // translation keeps it.
      await recordCopiedFields({ q: adminQueryOf(ctx), cms }, duplicated.pageId);
      // #1447 / #1517 — a rule on the new page's URL keeps answering on the
      // live site until Publish live first ships the page and takes the URL
      // over; the variant is a draft, so name the rule instead.
      const { conflicts } = await cms.call<{
        conflicts: { fromPath: string; toPath: string; pageLive: boolean }[];
      }>("redirects.page_conflicts", { pageIds: [duplicated.pageId] });
      return {
        pageId: duplicated.pageId,
        slug: newSlug,
        isLocaleRoot,
        ...linked,
        ...(conflicts.length > 0
          ? {
              redirectOnThisUrl: `The redirect ${conflicts.map((c) => `${c.fromPath} -> ${c.toPath}`).join(", ")} sits on this URL. It keeps answering on the live site until the variant is published and Publish live ships it; that Publish live deletes the rule, so the page takes its URL over with nothing to do. Do not delete the rule before then (the live URL would answer 404 until Publish live). If the rule should keep the URL, give the variant another slug (update_pages_many).`,
            }
          : {}),
        // #644 — the clone still carries the source language; name the
        // follow-up call with its exact argument so the id is not passed
        // under this result's `pageId` key.
        nextStep: `The variant is a draft still in the source language. Translate it next: translate_variant({ variantPageId: "${duplicated.pageId}" }).`,
      };
    },

    /**
     * Replace the locale registry. APPROVAL-GATED at the tool layer
     * (#388): the SDK pauses for the Owner's in-chat click before this
     * runs. URL moves do NOT happen here — the tool description steers
     * the AI to propose_url_migration afterwards, keeping the two
     * blast radii separately approved.
     */
    set_locales: async (ctx, args) => {
      const { locales, prefixDefaultLocale } = args as {
        locales: Array<{
          code: string;
          displayName: string;
          urlStrategy: "none" | "subdirectory" | "subdomain" | "domain";
          urlHost?: string;
          isDefault: boolean;
        }>;
        prefixDefaultLocale?: boolean;
      };
      if (!Array.isArray(locales) || locales.length === 0) {
        throw new Error("set_locales: pass the FULL desired locale list (min 1)");
      }
      const defaults = locales.filter((l) => l.isDefault);
      if (defaults.length !== 1) {
        throw new Error("set_locales: exactly one locale must be isDefault");
      }
      for (const l of locales) {
        if ((l.urlStrategy === "subdomain" || l.urlStrategy === "domain") && !l.urlHost) {
          throw new Error(
            `set_locales: locale "${l.code}" uses ${l.urlStrategy} and requires urlHost`,
          );
        }
      }
      if (prefixDefaultLocale !== undefined && typeof prefixDefaultLocale !== "boolean") {
        throw new Error(
          `set_locales: prefixDefaultLocale must be true or false (got ${JSON.stringify(prefixDefaultLocale)}); omit it to keep the stored value`,
        );
      }
      const q = adminQueryOf(ctx);
      // Omitted = keep the stored value, so a routine registry edit can
      // never move every default-locale URL by accident.
      const storedSetting = await loadPrefixDefaultLocaleSetting(q);
      const prefixDefault = prefixDefaultLocale ?? storedSetting.enabled;
      const prefixError = prefixDefaultLocaleError(prefixDefault, locales);
      if (prefixError) throw new Error(prefixError);
      const existing = (await q.list("locales", { limit: 500 })) as unknown as LocaleRow[];
      const keep = new Set(locales.map((l) => l.code));
      await assertRemovedLocalesUnused(
        q,
        cmsOf(ctx),
        existing.map((r) => r.code).filter((code) => !keep.has(code)),
      );
      for (const row of existing) {
        if (!keep.has(row.code)) await q.delete("locales", row.id);
      }
      const byCode = new Map(existing.map((r) => [r.code, r]));
      for (const l of locales) {
        const prev = byCode.get(l.code);
        if (prev) {
          await q.update("locales", prev.id, {
            display_name: l.displayName,
            url_strategy: l.urlStrategy,
            url_host: l.urlHost ?? null,
            is_default: l.isDefault,
          });
        } else {
          await q.insert("locales", {
            code: l.code,
            display_name: l.displayName,
            url_strategy: l.urlStrategy,
            url_host: l.urlHost ?? null,
            is_default: l.isDefault,
          });
        }
      }
      if (storedSetting.rowId) {
        await q.update("settings", storedSetting.rowId, { value: { enabled: prefixDefault } });
      } else if (prefixDefault) {
        await q.insert("settings", {
          key: PREFIX_DEFAULT_LOCALE_KEY,
          value: { enabled: prefixDefault },
        });
      }
      let rootRedirect: { fromPath: string; toPath: string } | null = null;
      if (prefixDefault) {
        // The default home serves at "/"; its prefixed address must not
        // be a second, empty root. Upsert, so re-running is idempotent.
        const def = locales.find((l) => l.isDefault);
        if (!def) throw new Error("set_locales: exactly one locale must be isDefault");
        const redirect = defaultLocaleRootRedirect(def.code);
        await cmsOf(ctx).call("redirects.create", redirect);
        rootRedirect = { fromPath: redirect.fromPath, toPath: redirect.toPath };
      }
      await refreshLocaleCache(q, ctx);
      const prefixChanged = prefixDefault !== storedSetting.enabled;
      return {
        locales: locales.length,
        prefixDefaultLocale: prefixDefault,
        ...(rootRedirect ? { rootRedirect } : {}),
        nextStep: prefixChanged
          ? "Locale registry updated and the default-locale prefix setting changed — every default-locale page except the home moves. Call propose_url_migration next; the Owner approves the move (with its 301s) separately."
          : "Locale registry updated. If existing pages' URLs are affected, call propose_url_migration next — the Owner approves the move separately.",
      };
    },

    /**
     * #397 — translate one variant page. ONE context-aware AI call for
     * the whole page (glossary + style guide included); NEVER
     * sentence-by-sentence. Modes: full (fresh clone) / update
     * (source changed after a translation existed) — auto-detected.
     */
    translate_variant: async (ctx, args) => {
      const parsed = translateVariantArgs.parse(args);
      if (isAiDelegated(ctx)) {
        // #741 — the agent translates; nothing is written until it
        // answers through apply_translations.
        const prepared = await preparePageTranslation(await chromeDepsOf(ctx), parsed);
        return {
          workItem: pageWorkItem(prepared, await pageTranslationBasis(prepared)),
          nextStep: WORK_ITEM_NEXT_STEP,
        };
      }
      const ai = aiOf(ctx);
      const deps = await chromeDepsOf(ctx);
      // #1819 — the page's stored property translations go into it first.
      const moves = await movePagePropertyTranslations(deps, { pageIds: [parsed.variantPageId] });
      const result = await translateVariantPage(deps, ai, parsed);
      const nextStep = outcomeNextStep(result);
      return {
        ...result,
        ...(movedAnything(moves) ? { propertyMoves: moves } : {}),
        ...(nextStep ? { nextStep } : {}),
      };
    },

    /**
     * #397 — bulk pass over every needs_update variant. Pauses (not
     * fails) when the plugin's 24h AI cost cap is hit, reporting what
     * remains so the AI can tell the operator instead of silently
     * half-finishing.
     */
    translate_all_stale: async (ctx) => {
      const q = adminQueryOf(ctx);
      // #1819 — page property translations stored before they became the
      // pages' own fields go into their pages first (no AI): a page they
      // leave out of date is then among the stale ones.
      const moves = await movePagePropertyTranslations(await chromeDepsOf(ctx));
      const withMoves = <T extends object>(r: T): T =>
        movedAnything(moves) ? { ...r, propertyMoves: moves } : r;
      const stale = (await q.list("page_variants", {
        translation_status: "needs_update",
        limit: 500,
      })) as unknown as PageVariantRow[];
      if (isAiDelegated(ctx))
        return withMoves(await allStaleWorkItems(await chromeDepsOf(ctx), stale));
      const deps = await chromeDepsOf(ctx);
      const translated: string[] = [];
      const seoStale: string[] = [];
      const failed: Array<{ pageId: string; error: string }> = [];
      let paused = false;
      for (const row of stale) {
        try {
          const r = await translateVariantPage(deps, aiOf(ctx), { variantPageId: row.page_id });
          translated.push(row.page_id);
          if (r.seo === "marked_stale") seoStale.push(row.page_id);
        } catch (e) {
          const msg = (e as Error).message;
          if (msg.startsWith("PluginAiCapExceeded:")) {
            // Pause-on-overage: the cap is the Owner's budget decision,
            // not an error in the work — stop cleanly, report the rest.
            paused = true;
            break;
          }
          failed.push({ pageId: row.page_id, error: msg });
        }
      }
      // #592 — translating the site includes its shared chrome (menus,
      // footer, header): every language's missing or stale chrome, one AI
      // call per language. Independent chrome is left alone.
      let chromeTranslated = 0;
      const chromeFailed: Array<{ localeCode: string; error: string }> = [];
      if (!paused) {
        for (const locale of [...deps.locales.values()].filter((l) => !l.is_default)) {
          try {
            const r = await translateChrome(deps, aiOf(ctx), { localeCode: locale.code });
            chromeTranslated += r.translated;
          } catch (e) {
            const msg = (e as Error).message;
            if (msg.startsWith("PluginAiCapExceeded:")) {
              paused = true;
              break;
            }
            chromeFailed.push({ localeCode: locale.code, error: msg });
          }
        }
      }
      return withMoves({
        translated: translated.length,
        failed,
        chromeTranslated,
        chromeFailed,
        paused,
        remaining: stale.length - translated.length - failed.length,
        /** Live variants whose SEO was kept and flagged stale (#591). */
        seoStale,
        ...(paused
          ? {
              nextStep:
                "The plugin's 24h AI budget is exhausted. Tell the operator; if they want the cap raised, propose_set_plugin_ai_cost_cap with the amount they name (the Owner approves), then re-run translate_all_stale.",
            }
          : seoStale.length > 0
            ? { nextStep: SEO_STALE_NEXT_STEP }
            : {}),
      });
    },

    /**
     * #741 — write an agent's answers to translation work items. Never
     * calls ctx.ai, so it serves delegated and install-side callers alike.
     */
    apply_translations: async (ctx, args) => applyTranslations(await chromeDepsOf(ctx), args),

    /** #397 — upsert a glossary term for a target locale. */
    set_glossary_term: async (ctx, args) => {
      const { term, localeCode, translation, context } = args as {
        term: string;
        localeCode: string;
        translation: string;
        context?: string;
      };
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      if (!reg.byCode.has(localeCode)) {
        throw new Error(`locale "${localeCode}" is not registered — call set_locales first`);
      }
      // #1659 — one row per term and language, also for two chats at once.
      const row = await q.upsert(
        "glossary",
        { term, locale_code: localeCode },
        { translation, context: context ?? null },
      );
      return { glossaryId: row.id, updated: !row.created };
    },

    /** #1449 — add to and remove from the language-neutral terms. */
    set_neutral_terms: async (ctx, args) => {
      const input = setNeutralTermsArgs.parse(args);
      const q = adminQueryOf(ctx);
      if (input.localeCode !== undefined) {
        const reg = await refreshLocaleCache(q, ctx);
        if (!reg.byCode.has(input.localeCode)) {
          throw new Error(
            `locale "${input.localeCode}" is not registered — omit localeCode for every language, or call set_locales first`,
          );
        }
      }
      return setNeutralTerms(
        q,
        input.localeCode ?? EVERY_LANGUAGE,
        input.add ?? [],
        input.remove ?? [],
      );
    },

    /** #397 — set (replace) the style guide for a target locale. */
    set_style_guide: async (ctx, args) => {
      const { localeCode, body } = args as { localeCode: string; body: string };
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      if (!reg.byCode.has(localeCode)) {
        throw new Error(`locale "${localeCode}" is not registered — call set_locales first`);
      }
      // #1659 — one style guide per language, also for two chats at once.
      const row = await q.upsert("style_guides", { locale_code: localeCode }, { body });
      return { styleGuideId: row.id, updated: !row.created };
    },

    /**
     * #398 — head + sitemap contributions (#391 points). Per published
     * page in a multi-version group: `<link rel="alternate" hreflang>`
     * for EVERY published version including itself, plus x-default on
     * the default locale's version; sitemap alternates mirror the same
     * set (byte-parity between generator and preview comes free — both
     * consume collectContributions). #1729 — each names its page by id
     * and core builds the URL, with the builder that makes that page's
     * canonical. A noindex page takes no part: it gets no alternates and
     * no other page names it, while it stays in the switcher
     * (`hreflangSet`, ./hreflang.ts). Every requested page — grouped or
     * not — also gets its locale as the document language (`<html lang>`),
     * so a German version is announced as German even though the site's
     * stored language is the default locale's.
     */
    head_contributions: async (ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      const groups = await publishedVersions(ctx, pageIds);
      // The pages asked about and every version they would name.
      const named = [...groups].flatMap(([id, versions]) => [id, ...versions.map((v) => v.pageId)]);
      const noindex = await loadNoindexPages(cmsOf(ctx), [...new Set(named)], ctx);
      const lang: Record<string, string> = {};
      for (const [pageId, locale] of await localesByPage(q, pageIds, reg.byCode, ctx)) {
        lang[pageId] = locale.code;
      }
      const head: Record<string, HeadEntry[]> = {};
      const sitemap: Record<string, SitemapContribution> = {};
      for (const [pageId, published] of groups) {
        const versions = hreflangSet(pageId, published, (id) => noindex.has(id));
        if (versions.length === 0) continue;
        const alternates = versions.map((v) => ({ hreflang: v.localeCode, pageId: v.pageId }));
        const def = versions.find((v) => v.isDefault);
        if (def) alternates.push({ hreflang: "x-default", pageId: def.pageId });
        head[pageId] = alternates.map((a) => ({ kind: "link", rel: "alternate", ...a }));
        sitemap[pageId] = { alternates };
      }
      return { head, sitemap, lang };
    },

    /**
     * #1452 — set or clear a language's default share image. Routine: one
     * call undoes it, and it lands on the chat's branch like every write of
     * this plugin, so it reaches visitors with Stage + Publish live.
     */
    set_locale_share_image: async (ctx, args) => {
      const { localeCode, mediaId } = setLocaleShareImageArgs.parse(args);
      const q = adminQueryOf(ctx);
      const reg = await refreshLocaleCache(q, ctx);
      if (!reg.byCode.has(localeCode)) {
        throw new Error(
          `locale "${localeCode}" is not registered — list the codes with intl_status`,
        );
      }
      if (mediaId !== null) {
        const { issue } = await cmsOf(ctx).call<{ issue: string | null }>(
          "pages_seo.check_share_image",
          { assetId: mediaId },
        );
        if (issue !== null) throw new Error(issue);
      }
      const key = `${LOCALE_SHARE_IMAGE_KEY_PREFIX}${localeCode}`;
      if (mediaId === null) {
        // Every row of the key (#1659: two could have been written at once).
        const rows = (await q.list("settings", { key, limit: 100 })) as unknown as SettingRow[];
        for (const row of rows) await q.delete("settings", row.id);
      } else {
        await q.upsert("settings", { key }, { value: { assetId: mediaId } });
      }
      return {
        localeCode,
        mediaId,
        nextStep:
          "Saved in the draft: pages of this language without an own image show it after the next Stage and Publish live.",
      };
    },

    /**
     * #1452 — the share-images composition point: each page's language
     * default. Pages of a language without one are absent from the answer
     * and take the site default.
     */
    share_images: async (ctx, args) => {
      const { pageIds } = shareImagesArgs.parse(args);
      const q = adminQueryOf(ctx);
      const byLocale = await loadLocaleShareImages(q);
      const images: Record<string, string> = {};
      if (Object.keys(byLocale).length === 0) return { images };
      const reg = await refreshLocaleCache(q, ctx);
      for (const [pageId, locale] of await localesByPage(q, pageIds, reg.byCode, ctx)) {
        const assetId = byLocale[locale.code];
        if (assetId !== undefined) images[pageId] = assetId;
      }
      return { images };
    },

    /**
     * The change consumer (#397, on the change journal since #1267): the
     * host hands it committed changes of the MAIN line — a chat's change
     * arrives when its Stage lands it there, which is when staleness
     * starts. Marks the sibling variants of changed SOURCE pages
     * needs_update, re-derives chrome staleness when a module or a shared
     * content instance changed, and the list translations' statuses from
     * the main line on any change. At-least-once delivery is safe: every
     * mark is idempotent.
     */
    translation_staleness_tick: async (ctx, args) => {
      const { changes } = stalenessChangesArgs.parse(args);
      if (changes.length === 0) return { marked: 0, scanned: 0 };
      const cms = cmsOf(ctx);
      const sourcePageIds = new Set<string>();
      const instanceIds = new Set<string>();
      // #592 — a live edit of a module (layout chrome renders its field
      // defaults) or of a shared content instance may change chrome a
      // translated locale variant was derived from.
      let chromeTouched = false;
      for (const c of changes) {
        if (c.op === "truncate") continue;
        switch (c.kind) {
          case "module":
            chromeTouched = true;
            break;
          case "content_instance":
            chromeTouched = true;
            instanceIds.add(c.rowId);
            break;
          case "page":
          case "page_layout":
          case "page_seo":
            if (c.op !== "delete") sourcePageIds.add(c.rowId);
            break;
          case "page_module_content":
            if (c.parentId) sourcePageIds.add(c.parentId);
            break;
          // Lists, list types, page types and terms are the list
          // reconciliation's (below); a page's own staleness is its content.
          default:
            break;
        }
      }
      // A value edit on a (possibly shared) instance is a content change on
      // EVERY page it renders on (#627: its parents' pages included).
      for (const id of instanceIds) {
        const got = await cms
          .call<{ renderedOn: { pageId: string }[] }>("content_instances.get", { id })
          .catch((e: unknown) => {
            // A deleted instance has no pages left to render on; its
            // placements changed with it and arrive as page changes.
            if (e instanceof Error && /not found|NotFound/i.test(e.message)) return null;
            throw e;
          });
        for (const p of got?.renderedOn ?? []) sourcePageIds.add(p.pageId);
      }
      const deps = await chromeDepsOf(ctx);
      let marked = await markSiblingsStale(deps, sourcePageIds);
      if (chromeTouched) marked += await refreshChromeStaleness(deps);
      // #1269 — the list translations of what the batch names, not the site.
      // A structural change takes the whole reconcile; the result says why.
      const scoped = await reconcileScopeOf(deps, changes);
      const lists = await reconcileListTranslations(
        deps,
        await lastLiveBuildAt(deps),
        "whole" in scoped ? "all" : scoped.scope,
      );
      return {
        marked,
        scanned: changes.length,
        lists: { ...lists, whole: "whole" in scoped ? scoped.whole : null },
      };
    },

    /**
     * The change consumer's rebuild (#1267): runs on first activation and
     * when the plugin's journal cursor fell behind the journal's horizon
     * (its consumer stalled for a week, or the plugin was deactivated in
     * between). Every status is recomputed from stored source
     * fingerprints, exactly: an up-to-date page variant is flagged
     * needs_update only when its group source's content differs from the
     * `source_hash` it was translated from (or that the backfill adopted).
     * A variant with no hash has no basis to compare and is flagged; one
     * whose source is gone (none, or deleted) is left as it is.
     */
    rebuild_translation_staleness: async (ctx) => {
      const deps = await chromeDepsOf(ctx);
      const { q } = deps;
      let marked = 0;
      // listAll pages by ascending id; the hand-rolled loop here asked for
      // its second page in the store's default (descending) order, which
      // the store refuses, so a site past 1000 variants failed its rebuild.
      const rows = (await listAll(q, "page_variants", {
        translation_status: "up_to_date",
      })) as unknown as PageVariantRow[];
      const sources = await sourcesOfGroups(
        deps,
        rows.map((r) => r.group_id),
      );
      const stale: string[] = [];
      for (const row of rows) {
        const current = sources.get(row.group_id) ?? null;
        // No source to compare with (none, or deleted): left as it is.
        if (current === null) continue;
        const same = (stored: string | null, hash: string) => storedFingerprint(stored) === hash;
        if (await staysUpToDate(deps, row, current, same)) continue;
        stale.push(row.id);
      }
      // #1391 — one write per thousand variants, not one per variant: on a
      // large site every variant can be stale (translations from before
      // their fingerprints), and a write each took minutes of database time.
      for (let i = 0; i < stale.length; i += REBUILD_WRITE_BATCH) {
        await q.updateMany("page_variants", stale.slice(i, i + REBUILD_WRITE_BATCH), {
          translation_status: "needs_update",
        });
      }
      marked += stale.length;
      marked += await refreshChromeStaleness(deps);
      const lists = await reconcileListTranslations(deps, await lastLiveBuildAt(deps));
      await supersedeSourceHashBackfill(q);
      return { marked, lists };
    },

    /**
     * Worker tick — one step of the source-fingerprint backfill
     * ({@link backfillSourceHashesStep}); a settings read once it is done.
     */
    backfill_source_hashes: async (ctx) => backfillSourceHashesStep(ctx),
  },
  /**
   * Translation staleness from the change journal (#397, #1267): live
   * changes only — a chat's change counts once its Stage lands it.
   */
  changeConsumer: {
    operationName: "translation_staleness_tick",
    rebuildOperationName: "rebuild_translation_staleness",
    kinds: [
      "page",
      "page_layout",
      "page_seo",
      "page_module_content",
      "page_terms",
      "page_type",
      "module",
      "content_instance",
      "list",
      "list_type",
    ],
    // #1269 — a variant written names the pages whose list translations
    // to re-check; a language added or removed re-checks all of them
    // (list-reconcile.ts).
    ownTables: ["page_variants", "locales"],
    lines: "main",
  },
  workers: [
    {
      name: "locale-cache-refresh",
      cron: "0 * * * * *",
      operationName: "refresh_locales",
    },
    {
      // #1267 / #1287 — fills translations from before the change journal
      // with their source's fingerprint, a bounded batch per tick.
      name: "source-hash-backfill",
      cron: "30 * * * * *",
      operationName: "backfill_source_hashes",
    },
  ],
  tools: [
    {
      name: "intl_status",
      description:
        "Fetch the FULL translation state in one call: registered locales (code, strategy, default flag), every variant group (which pages are language-counterparts of each other, with per-variant translation status and current path), pages not yet in any group (they belong to the default locale and have no translations), per-locale stale counts, the shared chrome, and the lists (`lists`: per list and language translated / needs_update / missing counts; `listFindings`: texts missing and entries hidden because their link has no version in a language, each with its next step). The site home carries `isSiteHome: true` (its create_variant takes no slug). " +
        "With `pageId` (a language version, or a source page for all its versions) it adds `pageFields`: per module content field and page property of the language page, `automatic` (the translation's), `own` (a value set on purpose there — kept, never overwritten) or `untranslated`, `sourceChanged` when its source text changed since, and `ref` (what translate_variant's resumeAutomatic takes). The values themselves come from the page reads, markup included. " +
        "Call this FIRST for any i18n question ('is X translated?', 'what is missing in German?') — never ask the operator. " +
        "NOT for changing anything: use create_variant / link_page_variants / set_locales to act.",
      operationName: "intl_status",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: { pageId: { type: "string", format: "uuid" } },
      },
    },

    {
      name: "create_variant",
      description:
        "Create the language counterpart of a page: duplicates the source page as a DRAFT, joins it into the source's variant group, and composes its URL (e.g. /de/<slug>). " +
        "The slug is freely localizable ('preise' for 'pricing') or may equal the source's ('about' → /de/about) — URLs must differ, slugs need not; linkage is by group, never by slug. " +
        "Nested pages: the variant is placed under the SAME-LOCALE counterpart of the source's parent (/pricing/teams → /de/preise/teams). If that parent has no counterpart yet, the call fails naming it — create_variant the parent first. " +
        "`slug` is REQUIRED for every page except the site's HOME page (the one intl_status marks `isSiteHome: true`, served at '/'): OMIT it there — the home's counterpart is the root of its locale ('/de'), carries no URL segment, and gets a derived slug automatically. Passing one for the home, or omitting it for any other page, is an error. " +
        "Use when a page has no variant in the target locale yet (check intl_status). The draft still carries the SOURCE language — run the translation flow next, then publish. " +
        "NOT for linking two ALREADY-EXISTING pages — that is link_page_variants.",
      operationName: "create_variant",
      // Writes content on the chat's branch: the operator needs content.write,
      // as for editing the page in the editor.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["sourcePageId", "localeCode"],
        properties: {
          sourcePageId: { type: "string", format: "uuid" },
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
          slug: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "Localized URL segment under /<locale>/ ('preise' for 'pricing'). REQUIRED for every page except the site home (intl_status `isSiteHome: true`); MUST be omitted for the home.",
          },
          title: { type: "string", minLength: 1, maxLength: 256 },
        },
      },
    },
    {
      name: "link_page_variants",
      description:
        "Declare an EXISTING page to be the language counterpart of another existing page (joins it into the anchor's variant group and recomposes its URL, with a 301 from the old path when it moves). " +
        "Use when both pages already exist (e.g. after a site import). For a page that does not exist yet, use create_variant instead.",
      operationName: "link_page_variants",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["groupPageId", "pageId", "localeCode"],
        properties: {
          groupPageId: { type: "string", format: "uuid" },
          pageId: { type: "string", format: "uuid" },
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
        },
      },
    },
    {
      name: "unlink_page_variants",
      description:
        "Remove a page from its variant group — it returns to the default locale (URL recomposed, 301 from the old path when it moves). The page itself is NOT deleted. " +
        "Undoes link_page_variants / the linkage half of create_variant.",
      operationName: "unlink_page_variants",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["pageId"],
        properties: { pageId: { type: "string", format: "uuid" } },
      },
    },
    {
      name: "set_locales",
      description:
        "Replace the site's locale registry (pass the FULL desired list; exactly one isDefault; subdomain/domain strategies require urlHost). " +
        "APPROVAL-GATED: the turn pauses on an in-chat card and the operator clicks Approve before anything is written — say 'I prepared the locale change — please approve' and do NOT claim it is applied. " +
        "Changing locales does NOT move existing pages by itself: when URLs are affected, call propose_url_migration afterwards (a separately approved step with its own blast-radius preview). " +
        "prefixDefaultLocale (optional, site-wide): true prefixes the DEFAULT locale too (/de/preise next to /en/pricing) while the default home stays at '/' with no redirect, and '/<default code>' 301s to '/'. Needs the default locale on the subdirectory strategy. Omit it to keep the current value; set it only when the operator asks for every language to carry its prefix.",
      operationName: "set_locales",
      approvalMode: "user-approval",
      // #589 — the approver changes site-wide language and URL settings.
      requiredPermission: "settings.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["locales"],
        properties: {
          locales: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["code", "displayName", "urlStrategy", "isDefault"],
              properties: {
                code: { type: "string", minLength: 2, maxLength: 35 },
                displayName: { type: "string", minLength: 1, maxLength: 120 },
                urlStrategy: {
                  type: "string",
                  enum: ["none", "subdirectory", "subdomain", "domain"],
                },
                urlHost: { type: "string", minLength: 1, maxLength: 253 },
                isDefault: { type: "boolean" },
              },
            },
          },
          prefixDefaultLocale: {
            type: "boolean",
            description:
              "Prefix the default locale too (home stays at '/'). Omit to keep the current setting.",
          },
        },
      },
    },
    {
      name: "translate_variant",
      description:
        "Translate ONE variant page from its group's source language — the whole page in a single context-aware pass (module layout locked; glossary + style guide applied; existing human-polished translations preserved where the source did not change). " +
        "Use after create_variant (the draft still carries the source language) and for any variant intl_status marks needs_update. The result stays a DRAFT — review, then publish. " +
        "It covers the page's content, title, SEO texts and page properties. Rich text (an inline SVG too) keeps its markup: only its readable texts are translated. A field the language page holds its own version of (set on purpose with update_pages_many / set_page_module_content_many) is never overwritten; resumeAutomatic hands such fields back (refs from intl_status({ pageId }).pageFields). " +
        'The meta description is translated in the same pass: a draft or a variant without one gets it filled; a LIVE variant that already has one keeps it (SEO fill-once) and comes back seo: "marked_stale" with a nextStep — then re-optimize with bulk_optimize_seo only if the operator wants it. ' +
        "NOT for many pages at once — prefer translate_all_stale. NOT for the group's source page itself." +
        MCP_TRANSLATE_PAGE,
      operationName: "translate_variant",
      usesInstallAi: true,
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["variantPageId"],
        properties: {
          variantPageId: { type: "string", format: "uuid" },
          mode: {
            type: "string",
            enum: ["auto", "full", "update"],
            description:
              "auto (default) picks full for untranslated clones, update to refresh an existing translation after source edits.",
          },
          resumeAutomatic: {
            type: "array",
            items: { type: "string" },
            description:
              "Own versions to translate automatically again (intl_status pageFields refs, e.g. props.grafik_svg).",
          },
        },
      },
    },
    {
      name: "translate_all_stale",
      description:
        "Re-translate EVERY variant marked needs_update (source pages changed after translation) in one call, after moving page property translations still stored from an earlier release into their pages. Prefer this over repeated translate_variant calls when intl_status shows stale counts > 1. " +
        "If the plugin's 24h AI budget runs out mid-pass, the result carries paused=true + remaining — tell the operator instead of retrying; if they want the cap raised, propose_set_plugin_ai_cost_cap with the amount they name." +
        MCP_TRANSLATE_ALL,
      operationName: "translate_all_stale",
      usesInstallAi: true,
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "translate_chrome",
      description:
        "Translate the site's shared CHROME and LISTS into one language — navigation menus, header, footer, content shared across pages and every list (menus, footer links, categories, tags, local lists in shared content) — in ONE context-aware pass, so every page in that language shows its own menus and labels. Page properties are translated with their page (translate_variant). " +
        "List texts are offered by value address (list/<listId>/item/<itemId>/<field>, instance/…) and stored by it; only texts that are missing or whose source changed are offered, a rich text as its readable texts (its markup stays the source's). Until a list entry's required text is translated, that entry is HIDDEN on the language's pages (never shown in the source language). " +
        "Use when a language is added, when intl_status lists chrome entries as 'missing'/'translated/needs_update' or lists with missing/needs_update counts, or when the preview flags 'there is no <language> version of …'. Links inside menus need no work: they point at each page's same-language version automatically (an entry whose link has no version in the language is hidden and listed in intl_status.listFindings). " +
        'Chrome a language runs independently (its own items) is never overwritten. translate_all_stale already includes this for every language — prefer it when pages are stale too. For one wording the operator dictates, use apply_translations with kind "addresses" instead.' +
        MCP_TRANSLATE_CHROME,
      operationName: "translate_chrome",
      usesInstallAi: true,
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["localeCode"],
        properties: { localeCode: { type: "string", minLength: 2, maxLength: 35 } },
      },
    },
    {
      name: "set_chrome_variants",
      description:
        "Give a language its OWN chrome instead of a translation of the default language's: different menu items, links or number of entries (values), or — for a layout area like the header or footer — a different module (moduleId). The entry becomes independent: later edits to the default language never touch or flag it. " +
        "Use when the operator wants e.g. the English menu to differ ('the US site has no Careers link', 'use the other footer on the German site'). Omit values to just detach the current translation. targetKey comes from intl_status.chrome. Prefer one call with several entries over repeated calls. " +
        "NOT for plain translation (translate_chrome) and NOT for the default language (edit the layout/content directly).",
      operationName: "set_chrome_variants",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["variants"],
        properties: {
          variants: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["targetKey", "localeCode"],
              properties: {
                targetKey: { type: "string" },
                localeCode: { type: "string", minLength: 2, maxLength: 35 },
                values: { type: "object" },
                moduleId: { type: "string", format: "uuid" },
              },
            },
          },
        },
      },
    },
    {
      name: "reattach_chrome_variant",
      description:
        "Switch a language's independent chrome entry back to 'translated': its own content (and own module) is REPLACED by a fresh translation of the default language's, and from then on edits to the source mark it stale again. " +
        "APPROVAL-GATED because it overwrites the language's own content: the turn pauses on an in-chat card and the operator clicks Approve — say 'I prepared switching the <language> menu back to the translated version — please approve' and do NOT claim it is done." +
        MCP_REATTACH,
      operationName: "reattach_chrome_variant",
      usesInstallAi: true,
      approvalMode: "user-approval",
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["targetKey", "localeCode"],
        properties: {
          targetKey: { type: "string" },
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
        },
      },
    },
    {
      name: APPLY_TRANSLATIONS_TOOL,
      description:
        "Write translations back. (1) The answers to work items that translate_variant, translate_all_stale and translate_chrome return over the Power-MCP when the install's AI is not available to you: each items[] entry is a work item's apply.args.items[0] copied unchanged (kind, variantPageId + mode or localeCode, basis) plus `result`: your answer to that item's instructions — the JSON object they ask for (or its text). " +
        "(2) List texts by ADDRESS, no work item needed: { kind: \"addresses\", localeCode, translations: [{ address, value }] } — use it when the operator dictates a wording ('in German the menu says Preise') or to fix one translated list text; addresses come from intl_status.lists / list_translation_status / translate_chrome (list/<listId>/item/<itemId>/<field>, instance/<ciId>/<field>/item/<itemId>/<itemField>). A rich text keeps the source's markup with other words; markup of its own per language is refused (use a media library image, or keep the value on the page). A category/tag slug must be unique per list and language. " +
        "Send every answer you have in ONE call (up to 100 items). All items are checked first — JSON contract, structural lock, and that the page/chrome did not change since the work item was issued (basis); if any item fails, NOTHING is written and the error lists every failing item with what to do (fix the answer, or fetch a fresh work item). " +
        'Applied pages stay DRAFTS; a result with seo "marked_stale" carries a nextStep. ' +
        "NOT for translating yourself without a work item — call translate_variant / translate_chrome first; the basis must come from them.",
      operationName: APPLY_TRANSLATIONS_TOOL,
      // Content write on the chat's branch, like translate_variant.
      requiredPermission: "content.write",
      inputJsonSchema: applyTranslationsInputJsonSchema,
    },
    {
      name: "set_list_item_visibility",
      description:
        "Hide list entries in ONE language (or show them again): 'the German menu has no Careers link', 'drop the US-only tag on the French site'. The entry stays in the list and in every other language; nothing is deleted. " +
        "address is the ENTRY address — list/<listId>/item/<itemId> for a shared list, instance/<ciId>/<field>/item/<itemId> for a local list (intl_status.lists, list_translation_status and intl_status.listFindings name them). hidden: false removes your decision again (the entry then follows the normal rules: hidden only while its required text is untranslated or its link has no version in the language). " +
        'Prefer one call with every entry over repeated calls. NOT for the default language — remove the entry from the list itself (patch_list_items_many) — and NOT for changing a wording (apply_translations with kind "addresses").',
      operationName: "set_list_item_visibility",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: {
            type: "array",
            minItems: 1,
            maxItems: 200,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["localeCode", "address", "hidden"],
              properties: {
                localeCode: { type: "string", minLength: 2, maxLength: 35 },
                address: { type: "string", minLength: 1, maxLength: 400 },
                hidden: { type: "boolean" },
              },
            },
          },
        },
      },
    },
    {
      name: "list_translation_status",
      description:
        "The Languages view of the site's lists in one call: per list (or local list / page) and language how many texts are translated, need an update (source changed) or are missing, which entries the operator hid per language, and the findings (texts missing, entries hidden because their link target has no version in that language). Pass listId for one list. " +
        "Use for 'is the German menu translated?', 'why does the French footer miss an entry?'. NOT for translating (translate_chrome) or hiding (set_list_item_visibility); intl_status carries the same summary next to pages and chrome.",
      operationName: "list_translation_status",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: { listId: { type: "string", format: "uuid" } },
      },
    },
    {
      name: "set_glossary_term",
      description:
        "Pin the exact translation of a term for a target locale (e.g. 'checkout' → 'Kasse' for de). Every future translation into that locale uses it verbatim. " +
        "Use when the operator corrects a translated word or names brand/product terminology ('never translate our product name'). One call per term+locale; re-calling updates the entry.",
      operationName: "set_glossary_term",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["term", "localeCode", "translation"],
        properties: {
          term: { type: "string", minLength: 1, maxLength: 200 },
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
          translation: { type: "string", minLength: 1, maxLength: 500 },
          context: {
            type: "string",
            maxLength: 500,
            description:
              "Optional disambiguation shown to the translator (e.g. 'the e-commerce checkout, not a cash register').",
          },
        },
      },
    },
    {
      name: "set_locale_share_image",
      description:
        "Set a language's default link-preview image (og:image) for its pages without an own image; `mediaId: null` clears it. It wins over the site default (`set_theme_asset` slot socialShare), loses to a page's own (`set_page_seo_many`). Only when languages need different images; never copy an image onto pages instead. Goes live with Stage + Publish live. `get_page_seo` shows what each page gets.",
      operationName: "set_locale_share_image",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["localeCode", "mediaId"],
        properties: {
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
          mediaId: {
            type: ["string", "null"],
            format: "uuid",
            description: "From `find_media`; null clears the language's image.",
          },
        },
      },
    },
    {
      name: "set_neutral_terms",
      description:
        "Keep terms as they are, unmeasured and untranslated: technical terms, brand and product names that are correct unchanged ('Webhook', 'Crawl'). The language checks stop reporting text made of them, and every translation keeps them verbatim. Omit localeCode for every language. " +
        "Prefer this over set_glossary_term with a word as its own translation. NOT for a word that needs translating elsewhere ('Start' -> 'Home'): translate that one, or pin it with set_glossary_term. Code and addresses need no entry: <code>, <pre>, <kbd> and URL-shaped text are never measured. " +
        "Pass several terms in one call. With neither add nor remove it lists the terms.",
      operationName: "set_neutral_terms",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          add: {
            type: "array",
            maxItems: 200,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          remove: {
            type: "array",
            maxItems: 200,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          localeCode: {
            type: "string",
            minLength: 2,
            maxLength: 35,
            description: "Only this language. Omit = every language.",
          },
        },
      },
    },
    {
      name: "set_style_guide",
      description:
        "Set the tone/style instructions applied to every translation into a locale (formality like du/Sie, register, phrasing conventions). Replaces the previous guide for that locale. " +
        "Use when the operator states a preference ('use informal du on the German site'). For single-word fixes use set_glossary_term instead.",
      operationName: "set_style_guide",
      // Content write on the chat's branch.
      requiredPermission: "content.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["localeCode", "body"],
        properties: {
          localeCode: { type: "string", minLength: 2, maxLength: 35 },
          body: { type: "string", minLength: 1, maxLength: 10000 },
        },
      },
    },
  ],
  /**
   * #398 — the language selector. Pure build-time HTML (no client JS):
   * a nav of links to every published variant of the page's group.
   * Placed by dropping the plugin placeholder into a module; pages
   * with fewer than two published variants render nothing.
   */
  staticRender: async (ctx, { pageId, pageUrlStyle }) => {
    const matrix = await publishedVariantMatrix(ctx, [pageId], pageUrlStyle);
    const variants = matrix.get(pageId);
    if (!variants) return "";
    const items = variants
      .map((v) => {
        const label = escapeHtml(v.displayName || v.localeCode);
        const current = v.pageId === pageId ? ' aria-current="page"' : "";
        return `<li><a href="${escapeHtml(v.href)}" hreflang="${escapeHtml(v.localeCode)}"${current}>${label}</a></li>`;
      })
      .join("");
    return `<nav class="caelo-language-selector" aria-label="Language"><ul>${items}</ul></nav>`;
  },
  contributes: ["head", "sitemap"],
  /**
   * The visible counterpart to the hreflang links: the same published
   * variants, as DATA for a module to iterate. `staticRender` above
   * still ships a ready-made switcher for operators who want one
   * without authoring markup, but a module using this source carries the
   * site's own design and — because it resolves per page — can live in
   * the LAYOUT and cover every page from one placement.
   */
  listSources: [
    {
      name: "language_links",
      label: "Language versions of this page",
      description:
        "Every PUBLISHED language version of the current page, including the current one. Empty when the page has fewer than two published variants — a lone language needs no switcher.",
      node: {
        label: "Language version",
        fields: [
          { name: "href", label: "Address", type: "link", required: true },
          { name: "label", label: "Language name", type: "text", required: true },
          { name: "locale", label: "Language code", type: "text", required: true, maxLength: 35 },
          { name: "is_current", label: "Is this page", type: "boolean" },
        ],
      },
    },
  ],
  listSourcesOperation: "language_links",
  /**
   * Epic #1107 — the `translate` attribute on list-type fields and page
   * properties (`ext["international-site"].translate`). Core validates
   * it against this schema and never reads it.
   */
  listExt: { field: LIST_EXT_FIELD_SCHEMA },
  listResolveOperation: "list_resolve",
  /**
   * #1843 — the staged pages on the content feed. A page comes with its
   * audit facts (head signals, alternates, links, texts) and its output
   * facts (the zone of each module, the page each link leads to), its
   * variant row and its group's (`group`: the pages of one language group
   * come together), the variant rows of the pages it links to (`linked`)
   * and its `page_audit` row. The languages, the glossary, the neutral
   * terms and the settings are read once per run.
   */
  contentFeed: {
    operation: "content_feed",
    subscriptions: [
      {
        name: "pages",
        feed: "stage",
        items: "pages",
        details: ["audit", "output"],
        ownRows: [
          { table: "page_variants", key: "page_id", group: "group_id", linked: true },
          { table: PAGE_AUDIT_TABLE, key: "page_id" },
        ],
      },
    ],
    // The glossary grows with what editors enter (a large site keeps tens
    // of thousands of terms): it has its own allowance, outside the limit
    // the small tables share.
    runInputs: {
      ownTables: [
        "locales",
        "neutral_terms",
        "settings",
        { table: "glossary", maxBytes: GLOSSARY_RUN_BYTES },
      ],
    },
  },
  siteAuditOperation: "site_audit",
  writeHintsOperation: "write_hints",
  contributionsOperation: "head_contributions",
  shareImagesOperation: "share_images",
  contentVariantsOperation: "content_variants",
  linkResolveOperation: "link_resolve",
  // #1269 — the partition is computed from these columns only (variant
  // rows and the locale registry): core keeps it until one of them changes,
  // so a translation's status update re-asks nothing. A variant row
  // decides only its own page's answer (pageVariantPartition): writing one
  // re-asks that page, not the site.
  linkResolveReads: {
    tables: ["page_variants", "locales"],
    columns: ["page_id", "group_id", "locale_code", "code", "is_default"],
    pageColumns: { page_variants: "page_id" },
  },
  linkLocationsOperation: "link_locations",
  /**
   * #399 — companion skills (CLAUDE.md §2: skills are the official way
   * to teach AI behaviour; no prompt scaffolding in tool handlers).
   * Registered at awaiting_activation; the Owner's site-wide click and
   * per-chat engagement follow the standard two-level model.
   */
  skills: [
    {
      slug: "translate-page",
      displayName: "Translate a page",
      description:
        "How to translate pages between the site's languages: variant groups, the one-call context-aware translation flow, and capturing the operator's terminology corrections.",
      body: [
        "You are translating pages on a multilingual Caelo site. The operator speaks in outcomes ('translate the pricing page into German') — never ask them about modules, variants, or groups.",
        "",
        "Flow:",
        "1. Call intl_status FIRST. It answers every 'is X translated / what is missing' question.",
        "2. If the target-language counterpart does not exist yet: create_variant with a LOCALIZED slug ('preise' for 'pricing', not 'pricing-de'). For the site's HOME page (intl_status marks it `isSiteHome: true`) omit the slug entirely — its counterpart is the locale root ('/de') and has no URL segment; every other page needs a slug. The draft still carries the source language.",
        "3. Call translate_variant on the counterpart. It translates the WHOLE page in one context-aware pass — title, every content field, the texts modules show from their field defaults (buttons, form labels, menu entries), the page's own lists and nested content — honouring the site glossary and style guide. Never translate field-by-field yourself, and never edit shared module HTML to translate it: module code is shared across pages, content lives in per-page values. If the result names nested content another page still renders, follow its next step.",
        "4. The result stays a DRAFT. Summarise what was translated and let the operator review before publishing.",
        "5. When intl_status shows stale variants (source pages changed after translation), prefer ONE translate_all_stale call over repeated translate_variant calls.",
        "",
        "A language page's content and page properties are its own fields. To give it its OWN version on purpose (an SVG with other text or another graphic, a wording of its own), read the field (the page reads return it whole, markup included) and write the new value with update_pages_many (properties) or set_page_module_content_many (module content). The translation then keeps it; intl_status({ pageId }) shows it as own, with sourceChanged once the source changes. To translate it automatically again: translate_variant({ variantPageId, resumeAutomatic: [the field's ref from intl_status] }). A list entry's text (menus, shared lists) has no own markup per language: another graphic there goes into a media library image, or onto the page.",
        "",
        "When the operator corrects a translated word ('we say Kasse, not Checkout') persist it with set_glossary_term so every future translation uses it. A brand or technical term that stays as it is goes on set_neutral_terms. Tone preferences ('use informal du') go to set_style_guide. Apply the correction to already-translated pages by re-running translate_variant afterwards.",
      ].join("\n"),
      autoEngagementHints: {
        keywords: ["translate", "translation", "übersetze", "übersetzen", "language", "sprache"],
      },
    },
    {
      slug: "add-language",
      displayName: "Add a language to the site",
      description:
        "How to introduce a new locale end-to-end: the approval-gated locale registry, the separately approved URL migration, and seeding translated variants.",
      body: [
        "You are adding a language to a Caelo site. This is a TWO-APPROVAL flow — never claim a step is applied before the operator clicked.",
        "",
        "1. Call intl_status to see the current registry.",
        "2. Call set_locales with the FULL desired list (existing locales + the new one; exactly one isDefault). The turn pauses for the Owner's in-chat Approve. Pick the URL strategy from what the operator wants: subdirectory (/de/...) is the safe default; subdomain/domain need urlHost. The default locale serves bare (/preise) unless the operator wants EVERY language prefixed (/de/preise + /en/pricing): then pass prefixDefaultLocale: true — the default home stays at '/' (no redirect) and '/<default code>' 301s to it.",
        "3. If existing pages' URLs are affected by the change, call propose_url_migration next — it previews the URL fan-out and the 301 redirects, and the Owner approves it SEPARATELY.",
        "4. Seed the language: for each core page the operator cares about, create_variant with a localized slug (omit the slug for the home page — its counterpart is the locale root), then translate_variant. Do not mass-create variants for every page unprompted — ask which pages matter, or start with the pages the operator named.",
        "5. hreflang links and sitemap alternates appear automatically once variants are PUBLISHED (drafts are invisible to search engines by design — a missing translation is a clean 404, never a fallback). A noindex version (a search results page) takes no part in hreflang but stays in its group and the language switch: leave it noindex.",
        "5b. Translate the shared chrome too — menus, header, footer and content shared across pages: call translate_chrome({localeCode}) once per new language (translate_all_stale also covers it). Until then the preview flags 'there is no <language> version of …' and publishing refuses: pages never fall back to another language. Menu links need no work — they point at each page's same-language version, and a link whose target has no version in that language is flagged. If the operator wants a language's menu or footer to DIFFER (other items, another footer module), use set_chrome_variants; switching it back to the translated version is reattach_chrome_variant (approval-gated, it overwrites).",
        "5c. Lists follow the language automatically by address: translate_chrome also translates every list (menus, footer links, categories and tags with their slugs, local lists in shared content) and the page properties of the language's pages. A list entry whose required text is not translated yet is HIDDEN on that language's pages — never shown in the source language — and so is an entry whose link points at a page without a version in that language (intl_status.listFindings names them: create the page's variant, or hide the entry on purpose with set_list_item_visibility). For a wording the operator dictates, apply_translations with kind \"addresses\".",
        '5d. Which list fields are translated: text and rich text, unless the list type marks the field `ext: { "international-site": { translate: false } }` (SKUs, codes, brand names). When you create or change a list type with upsert_list_types_many, set that attribute in the same call for every text field whose value is the same in every language; leave it out (= translated) otherwise. Turning it off keeps existing translations but stops applying them; turning it on makes the texts "missing" until translated.',
        '6. To offer visitors a language switcher, add a module whose HTML iterates the plugin\'s list source: `<nav>{{#language_links}}<a href="{{href}}" hreflang="{{locale}}"{{#is_current}} aria-current="page"{{/is_current}}>{{label}}</a>{{/language_links}}</nav>`. Each entry carries href (a link), label, locale and is_current (a boolean). Write the markup to match the site\'s design — you own it, the plugin only supplies the data. Because it resolves per page, placing that module in the LAYOUT gives every page a switcher from one placement. The list is empty until a page has at least two PUBLISHED variants.',
      ].join("\n"),
      autoEngagementHints: {
        keywords: [
          "add language",
          "new language",
          "neue sprache",
          "locale",
          "multilingual",
          "mehrsprachig",
          "international",
        ],
      },
    },
    {
      slug: "international-qa",
      displayName: "Fix language findings",
      description:
        "How to fix the international-site findings of a Stage audit (plugin.international-site/…): language links, hreflang, page language and untranslated text.",
      body: [
        "You are fixing the language findings of a Stage audit on a multilingual Caelo site (rules plugin.international-site/<rule>). Every error blocks Publish live; warnings are fixed too — the target is a report without findings, never 'good enough'. Fix, Stage again, and repeat until nothing is left. What you cannot fix goes to the operator as one decision (they can accept a finding per rule in the audit).",
        "",
        "Language links:",
        '- hardcoded-language-link / switcher-to-home: a language switch built from fixed links. Replace it in the named module (update_modules_many) with the language_links list source: `<nav>{{#language_links}}<a href="{{href}}" hreflang="{{locale}}"{{#is_current}} aria-current="page"{{/is_current}}>{{label}}</a>{{/language_links}}</nav>`. It lists exactly the published versions of the current page, so it never leads to a 404. Never link another language\'s page by a page link either: page links follow the language of the page they are on.',
        "- switcher-missing: place such a module in the layout (add_module, target layout) — one placement covers every page.",
        "- cross-locale-content-link: link the page itself, not the literal path of another language's page.",
        "",
        "hreflang, canonical, sitemap (the plugin writes them from the language groups):",
        "- hreflang-self-missing / hreflang-missing-version / hreflang-not-reciprocal / hreflang-target-broken: the language group is wrong or a version is not published. Check intl_status; relink with link_page_variants, unlink a wrong page with unlink_page_variants, or publish the missing version.",
        "- hreflang-target-not-indexable: an alternate names a version whose canonical override points elsewhere; remove the override (set_page_seo_many, every language version is canonical to itself) or unlink the page. An alternate naming a noindex page is a Caelo bug (bug_report): the plugin leaves noindex pages out of hreflang. Never make a page indexable that is noindex on purpose (a search results page) to clear a finding.",
        "- canonical-cross-locale: a version's canonical names another language's version; remove the override (set_page_seo_many).",
        "- hreflang-invalid-code: fix the language codes with set_locales (approval-gated; en-GB, not en-UK).",
        "- sitemap-alternates-mismatch: a Caelo bug — report it with bug_report.",
        "",
        "Page language and text:",
        "- html-lang-mismatch: the page is in the wrong language group, or not in one; fix the group (link_page_variants).",
        "- content-wrong-language / content-mixed-language / alt-untranslated / seo-untranslated: run translate_variant on the version. It translates every placement, the texts modules show from their field defaults (buttons, form labels, menu entries) and nested content. If its result names nested content another page still renders, follow its next step. A technical term, brand or product name that is correct unchanged goes on the language-neutral list (set_neutral_terms) — then it is no finding. Code and addresses need no entry: <code>, <pre>, <kbd> and URL-shaped text are never measured.",
        "- chrome-untranslated / chrome-translation-stale: translate_chrome for that language.",
        "- translation-stale: one translate_all_stale call.",
        "- glossary-violation: translate_variant again (the glossary is part of every call).",
        "- locale-empty / locale-home-missing: create and translate the language's pages, home page first (create_variant without slug for the home), or remove the language with set_locales.",
        "- variant-group-broken: intl_status shows the group; unlink the page that does not belong.",
        "- locale-format, slug-untranslated, og-locale-mismatch, coverage: hints. Fix them when the operator wants the page fully localized (skill localize-slugs for slugs).",
      ].join("\n"),
      autoEngagementHints: {
        keywords: [
          "international-site",
          "hreflang",
          "language switch",
          "sprachwechsel",
          "language link",
          "untranslated",
          "nicht übersetzt",
        ],
      },
    },
    {
      slug: "localize-slugs",
      displayName: "Localize page URLs",
      description:
        "How to give translated pages native-language URLs: slugs are freely localizable because variant linkage is by group, never derived from the slug.",
      body: [
        "You are localizing page URLs on a multilingual Caelo site. Linkage between language counterparts is an explicit group — NEVER derived from matching slugs — so every variant's slug can (and should) be in its own language.",
        "",
        "1. Call intl_status. Variants whose slug still matches the source language ('/de/pricing' instead of '/de/preise') are the work list.",
        "2. For each, change the slug with the standard page-slug tool. The 301 redirect from the old path is created automatically, and the variant group linkage is untouched by slug changes.",
        "3. Translate the slug meaningfully — a native speaker's word, lowercase, dash-separated. Reuse the glossary's terminology where it applies.",
        "4. Do NOT rename the source page's slug as part of this task, and do not unlink/relink variants to 'fix' URLs — the group is already correct.",
      ].join("\n"),
      autoEngagementHints: {
        keywords: ["slug", "localize url", "url übersetzen", "localized urls", "pretty urls"],
      },
    },
  ],
  urlAnnotationsOperation: "url_annotations",
  urlContributions: [
    {
      slot: "path-prefix",
      encode: (page) => encodeLocalePrefix(page),
      decode: (segments) => decodeLocalePrefix(segments, localeCache, prefixDefaultLocaleCache),
    },
    {
      slot: "host",
      encode: (page) => {
        const strategy = page.annotations.urlStrategy;
        if (strategy !== "subdomain" && strategy !== "domain") return null;
        const host = page.annotations.urlHost;
        if (typeof host !== "string" || host.length === 0) {
          // No-fallbacks: a host-strategy locale without a configured
          // host is a configuration error, not a silent bare URL.
          throw new Error(
            `international-site: locale "${String(page.annotations.locale)}" uses the ${String(strategy)} strategy but has no url_host configured`,
          );
        }
        return host;
      },
      decode: (host) => {
        for (const locale of localeCache.values()) {
          if (locale.url_host === host) {
            return { annotations: { locale: locale.code } };
          }
        }
        return null;
      },
    },
  ],
});
