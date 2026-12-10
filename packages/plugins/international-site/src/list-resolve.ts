// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1107 part G — the `list-resolve` answer: one overlay per asked
 * non-default language (translations by address, hidden entries).
 *
 * Two shapes of the same answer (#1223):
 *   - without a scope: the whole site's list translation state
 *     (`loadListTranslationState`), read once for every language (a
 *     list's source preview asks so);
 *   - with core's `scope` (the shared lists, the content instances whose
 *     local lists render; its pages are only read for their variants: a
 *     page's own properties are no overlay since #1819): the editor
 *     preview asks for the one page it renders, a build for each page
 *     batch (#1307). Only those sources and their stored translations are
 *     read, so the answer costs what the page or the batch costs, not
 *     what the site costs. For every address in the scope it is the
 *     whole-site answer, value for value (the overlay of a list, an
 *     instance or a page depends only on that source, its stored rows and
 *     the variants of the pages its links point at). A scope may also
 *     carry plugin list source entries (#1323): core hands them over,
 *     because this plugin cannot read another plugin's data, and answers
 *     them by `source/<name>/item/<entryId>/<field>`.
 *
 * The page variants come through the render pass's shared reads
 * (`VariantReads`, index.ts): a preview's `link_resolve` already read the
 * rows of every page it renders, so the scoped answer re-reads none of
 * them. The reads that do not depend on the scope — every list, every
 * module, the page types — are read once per pass too (`RenderMemo`): a
 * build asks once per batch in one pass, and must not re-read them per
 * batch.
 */

import { type ListItem, type ListResolveScope, listResolveArgs } from "@caelo-cms/plugin-sdk";
import type { ChromeDeps } from "./chrome-ops.js";
import type { PageVariantRow } from "./index.js";
import {
  appliesTo,
  collectSources,
  type ListSourceSnapshot,
  type LocaleOverlay,
  overlayFor,
  type SourceList,
  type TranslationIndex,
} from "./list-translation.js";
import {
  groupLocalesOf,
  type InstanceInfo,
  linkVersionCheck,
  loadListTranslationState,
  localListSources,
  type ModuleInfo,
  normalisePath,
  PAGE_REF_RE,
  type PageInfo,
  type TermTranslationRow,
  translationIndexOf,
  type ValueTranslationRow,
  type VisibilityRow,
} from "./list-translation-ops.js";
import { onceIn, type RenderMemo } from "./render-memo.js";
import { chunked, listWhereAnyOf } from "./store-reads.js";

/** Page variant reads shared with the render pass (index.ts). */
export interface VariantReads {
  /** The variant row of each page that has one. */
  byPage(pageIds: readonly string[]): Promise<ReadonlyMap<string, PageVariantRow>>;
  /** Every variant row of each group. */
  groupMembers(groupIds: readonly string[]): Promise<ReadonlyMap<string, PageVariantRow[]>>;
}

const EMPTY = new Set<string>();

/**
 * The `list-resolve` answer: one overlay per requested non-default language.
 *
 * @param memo the render pass's memo (`renderMemoOf`): the scoped path
 *   reads the scope-independent rows once per pass.
 */
export async function resolveListOverlays(
  deps: ChromeDeps,
  rawArgs: unknown,
  reads: VariantReads,
  memo: RenderMemo,
): Promise<{ overlays: Record<string, LocaleOverlay> }> {
  const { variants, scope } = listResolveArgs.parse(rawArgs);
  const overlays: Record<string, LocaleOverlay> = {};
  const wanted = variants.filter((v) => deps.locales.get(v)?.is_default === false);
  if (wanted.length === 0) return { overlays };
  if (scope) {
    for (const code of wanted) {
      const state = await loadScopedListState(deps, scope, code, reads, memo);
      overlays[code] = overlayFor(
        state.snapshot,
        code,
        state.index,
        state.linkHasVersion,
        state.hiddenByOperator.get(code) ?? EMPTY,
      );
    }
    return { overlays };
  }
  const state = await loadListTranslationState(deps);
  for (const code of wanted) {
    overlays[code] = overlayFor(
      state.snapshot,
      code,
      state.index,
      (h) => state.linkHasVersion(h, code),
      state.hiddenByOperator.get(code) ?? EMPTY,
    );
  }
  return { overlays };
}

/** What one language's overlay of a scoped render is made from. */
interface ScopedListState {
  readonly snapshot: ListSourceSnapshot;
  readonly index: TranslationIndex;
  readonly hiddenByOperator: ReadonlyMap<string, ReadonlySet<string>>;
  readonly linkHasVersion: (href: string) => boolean;
}

/** `rows` of `call` for each slice of `ids` (none for an empty list). */
async function perChunk<T>(
  ids: readonly string[],
  call: (slice: string[]) => Promise<readonly T[]>,
): Promise<T[]> {
  const out: T[] = [];
  for (const slice of chunked([...new Set(ids)])) out.push(...(await call(slice)));
  return out;
}

/**
 * The scoped half of {@link resolveListOverlays}: the sources `scope`
 * names, as the whole-site state would see them, and their stored rows
 * in `locale`.
 */
async function loadScopedListState(
  deps: ChromeDeps,
  scope: ListResolveScope,
  locale: string,
  reads: VariantReads,
  memo: RenderMemo,
): Promise<ScopedListState> {
  const { cms, q } = deps;
  const listIds = new Set(scope.listIds);
  // The scope's lists only (#1880: a declared call reads what its scope
  // names), once per pass and scope however many batches ask for them.
  const scopeLists = () =>
    onceIn(memo, `listResolve.lists:${[...listIds].sort().join(",")}`, async () => ({
      lists: await perChunk([...listIds], async (slice) => {
        const r = await cms.call<{
          lists: { id: string; slug: string; name: string; type: string; items?: ListItem[] }[];
        }>("lists.list", { ids: slice, includeItems: true });
        return r.lists;
      }),
    }));
  const defaultCode = [...deps.locales.values()].find((l) => l.is_default)?.code ?? null;
  const nonDefault = [...deps.locales.values()].filter((l) => !l.is_default).map((l) => l.code);
  // A variant row of a language the registry no longer has is no variant.
  const known = (v: PageVariantRow | undefined): PageVariantRow | undefined =>
    v && deps.locales.has(v.locale_code) ? v : undefined;

  // 1. The shared lists, and which of the instances hold local lists on
  //    which pages.
  const [lists, placed] = await Promise.all([
    listIds.size > 0 ? scopeLists() : { lists: [] },
    perChunk(scope.contentInstanceIds, async (slice) => {
      const r = await cms.call<{
        listInstances: { contentInstanceId: string; pageIds: string[] }[];
      }>("pages.list_shared_content", { listInstanceIds: slice });
      return r.listInstances;
    }),
  ]);
  const pagesOfInstance = new Map(placed.map((r) => [r.contentInstanceId, r.pageIds]));
  const instances =
    pagesOfInstance.size > 0
      ? await perChunk([...pagesOfInstance.keys()], async (slice) => {
          const r = await cms.call<{ instances: InstanceInfo[] }>("content_instances.list", {
            ids: slice,
          });
          return r.instances;
        })
      : [];
  // The modules of those contents only (#1880: what shapes a content's local
  // list is its own module, which every page showing the content renders).
  const moduleIds = [...new Set(instances.map((i) => i.moduleId))].sort();
  const modules = await onceIn(memo, `listResolve.modules:${moduleIds.join(",")}`, async () => ({
    modules: await perChunk(
      moduleIds,
      async (slice) =>
        (await cms.call<{ modules: ModuleInfo[] }>("modules.list", { moduleIds: slice })).modules,
    ),
  }));

  // 2. The variants of the pages those instances sit on (shared with the
  //    render pass's link_resolve).
  const variantByPage = new Map<string, PageVariantRow>();
  const learnVariants = async (pageIds: readonly string[]): Promise<void> => {
    const missing = pageIds.filter((id) => !variantByPage.has(id));
    if (missing.length === 0) return;
    for (const [id, v] of await reads.byPage(missing)) {
      const k = known(v);
      if (k) variantByPage.set(id, k);
    }
  };
  await learnVariants([...new Set([...pagesOfInstance.values()].flat())]);
  const localeOfPage = (pageId: string): string | null =>
    variantByPage.get(pageId)?.locale_code ?? defaultCode;

  const sourceInstances = localListSources({
    instances,
    modules: modules.modules,
    pagesOfInstance,
    localeOfPage,
    defaultCode,
    nonDefault,
  });
  const sourceLists: SourceList[] = lists.lists
    .filter((l) => listIds.has(l.id) && deps.listTypes.has(l.type))
    .map((l) => ({ id: l.id, slug: l.slug, name: l.name, type: l.type, items: l.items ?? [] }));
  // The entries' links decide what is hidden for want of a version.
  const linked = collectSources({
    listTypes: deps.listTypes,
    lists: sourceLists,
    instances: sourceInstances,
  });
  const hrefs = linked.entries.filter((e) => appliesTo(e, locale)).flatMap((e) => e.links);
  const refIds = hrefs.flatMap((h) => {
    const id = PAGE_REF_RE.exec(h)?.[1];
    return id ? [id] : [];
  });
  const paths = [
    ...new Set(hrefs.filter((h) => !PAGE_REF_RE.test(h) && h.startsWith("/")).map(normalisePath)),
  ];

  // 3. The pages the links' paths name. (A page's own properties are no
  //    overlay since #1819: a language version holds them itself.)
  const pages = await readPages(cms, [], paths);
  const pageIdByPath = new Map<string, string>();
  for (const p of pages) {
    const path = normalisePath(p.currentPath);
    if (paths.includes(path)) pageIdByPath.set(path, p.id);
  }

  // 4. The link targets' variants and their groups' languages.
  const targetIds = [...new Set([...refIds, ...pageIdByPath.values()])];
  await learnVariants(targetIds);
  const targetGroups = [
    ...new Set(
      targetIds.flatMap((id) => {
        const g = variantByPage.get(id)?.group_id;
        return g ? [g] : [];
      }),
    ),
  ];
  const groupLocales = groupLocalesOf(
    [...(await reads.groupMembers(targetGroups)).values()]
      .flat()
      .filter((v) => known(v) !== undefined),
  );

  // 5. The sources and their stored rows in `locale`.
  const snapshot = collectSources({
    listTypes: deps.listTypes,
    lists: sourceLists,
    instances: sourceInstances,
    pluginSources: scope.sources ?? [],
  });
  const inLocale = { locale_code: locale };
  // Every unit's address, as the whole-site index would hold a value row
  // for it (a term row still wins, as there).
  const valueAddresses = snapshot.units.map((u) => u.address);
  const termLists = snapshot.units.flatMap((u) => (u.term ? [u.term.listId] : []));
  const [values, terms, visibility] = await Promise.all([
    listWhereAnyOf(q, "list_value_translations", "address", valueAddresses, inLocale),
    listWhereAnyOf(q, "term_translations", "list_id", termLists, inLocale),
    listWhereAnyOf(
      q,
      "list_item_visibility",
      "address",
      snapshot.entries.map((e) => e.address),
      inLocale,
    ),
  ]);
  const { index, hiddenByOperator } = translationIndexOf({
    values: values as ValueTranslationRow[],
    terms: terms as TermTranslationRow[],
    visibility: visibility as VisibilityRow[],
  });
  const check = linkVersionCheck({ pageIdByPath, variantByPage, groupLocales, defaultCode });
  return { snapshot, index, hiddenByOperator, linkHasVersion: (h) => check(h, locale) };
}

/** The pages with these ids or at these paths (`pages.list`, ≤ 1000 of each per call). */
async function readPages(
  cms: ChromeDeps["cms"],
  pageIds: readonly string[],
  paths: readonly string[],
): Promise<PageInfo[]> {
  const idSlices = chunked([...pageIds]);
  const pathSlices = chunked([...paths]);
  const out: PageInfo[] = [];
  for (let i = 0; i < Math.max(idSlices.length, pathSlices.length); i += 1) {
    const ids = idSlices[i];
    const at = pathSlices[i];
    const r = await cms.call<{ pages: PageInfo[] }>("pages.list", {
      ...(ids ? { pageIds: ids } : {}),
      ...(at ? { paths: at } : {}),
    });
    out.push(...r.pages);
  }
  return out;
}
