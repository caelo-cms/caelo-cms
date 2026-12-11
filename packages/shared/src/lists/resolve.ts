// SPDX-License-Identifier: MPL-2.0

/**
 * The list resolver (epic #1107, `docs/lists.md` §6, §7, §10). Turns a
 * module's `list` field — local entries, a shared list, a page query, a
 * system source or a plugin source — into the entry scopes the template
 * engine iterates, for ONE rendering page.
 *
 * Built once per preview / per build from batch-loaded
 * {@link ListRenderData} and cut per page with `forPage`, the same split
 * as `SiteLinkIndex`: everything after loading is pure and synchronous,
 * and the editor preview and the static generator get byte-identical
 * output from the same input.
 *
 * Loud, never silently empty (CLAUDE.md §2): an unbound shared field, a
 * deleted list, an unknown type, a plugin source whose plugin is off and
 * a malformed entry all resolve to a failure marker the engine renders
 * raw.
 */

import {
  type PageSetPredicate,
  type PageSetWindow,
  type PageSortKey,
  pageSetMatches,
} from "../build-record/page-set.js";
import { NO_READS, type RenderReadSink, readKey } from "../build-record/reads.js";
import { recordingListData } from "../build-record/recording-data.js";
import type { LinkResolver } from "../link-refs.js";
import { parseLinkRef } from "../link-refs.js";
import { onSourceMarkup } from "../markup-segments.js";
import type { PageUrlStyle } from "../seo.js";
import { SITE_TEXTS_LIST_TYPE } from "./default-types.js";
import { type FieldDef, TERM_REF_RE, validateFieldValue } from "./fields.js";
import type { ListItem } from "./items.js";
import {
  effectiveMaxDepth,
  LIST_QUERY_MAX_LIMIT,
  type ListTypeDef,
  type NodeDef,
  type PageQuery,
  type SourceDef,
  type SystemSourceName,
  TERM_OVERVIEW_FIELD,
} from "./list-type.js";
import { type PagePropertyIndex, pagePropertyIndex, pagePropUnknownMarker } from "./page-props.js";
import { pageRefsOfProperties, parsePageRef } from "./page-refs.js";
import { makeDateFormatter, pageUpdatedToken } from "./page-updated.js";
import {
  type EffectivePagination,
  effectivePagination,
  type ListPaginationSettings,
  listPaginationSchema,
  type PaginationFollowUps,
  pageCountOf,
  pagedUrl,
  splitPaginationValue,
} from "./pagination.js";
import {
  checkPluginListEntries,
  checkPluginMedia,
  checkPluginValue,
  PLUGIN_VALUE_REFUSED,
  type PluginMediaFacts,
  type PluginValueOrigin,
  pluginLocalListOf,
  pluginMediaId,
  pluginValue,
  pluginValueOf,
  pluginValueRefusedMarker,
  refusedPluginValue,
  refusedPluginValueMarker,
} from "./plugin-values.js";
import { mergeQuerySource } from "./query-merge.js";
import { parseListRef } from "./refs.js";
import type {
  ListPageRecord,
  ListRenderData,
  ListVariantOverlay,
  LoadedList,
  PluginSourceEntry,
} from "./render-data.js";
import {
  bool,
  dateValue,
  EMPTY_LIST,
  EMPTY_TEXT,
  fieldValue,
  linkValue,
  listValue,
  mediaValue,
  plainValue,
  positionValue,
  record,
  selectFlag,
  text,
  untypedValue,
  type ValueEnv,
} from "./resolve-values.js";
import type { ScopeEntry, ScopeValue } from "./scope.js";

/** Prefixes of the list failure markers (`docs/lists.md` §8). */
const LIST_MARKER_PREFIXES = [
  "list-unbound:",
  "list-missing:",
  "list-type-missing:",
  "list-source-unavailable:",
  "list-malformed:",
  "list-context-unavailable:",
  // #1257 — a second paginated list on one page; a paginated page without a pager.
  "list-pagination-conflict:",
  "list-pager-missing:",
  // #1729 — a plugin value the host refused (`lists/plugin-values.ts`).
  `${PLUGIN_VALUE_REFUSED}:`,
] as const;

/** True for a list failure marker — the editor's missing-content surface shows these. */
export function isListFailureMarker(marker: string): boolean {
  return LIST_MARKER_PREFIXES.some((p) => marker.startsWith(p));
}

/** What the resolver needs from a module `list` field (`docs/lists.md` §7). */
export interface ListFieldSpec {
  readonly name: string;
  readonly listType: string;
  readonly bind?: "local" | "shared" | "source";
  readonly list?: string;
  readonly source?: SourceDef;
  readonly default?: unknown;
  /** #1257 — the field lists every match across follow-up pages. */
  readonly paginate?: ListPaginationSettings;
}

/** Result of resolving one list field for one page. */
export type ListFieldResolution =
  | { readonly ok: true; readonly entries: readonly ScopeEntry[] }
  | { readonly ok: false; readonly marker: string; readonly detail?: string };

/**
 * Where a local list is stored: the content instance holding the module
 * field's value. Null for module field defaults (site chrome renders
 * from defaults) — then entries cannot be addressed by a plugin overlay
 * and carry `local/<field>/<itemId>` as their item attribute.
 */
export interface ListHolder {
  readonly contentInstanceId: string | null;
}

/** An overlay entry the resolver refused (unknown address, structural or invalid value). */
export interface ListOverlayIssue {
  readonly variant: string;
  readonly address: string;
  readonly reason: string;
}

/** Per-page options of {@link ListRenderContext.forPage}. */
export interface ListPageOptions {
  /** The page's link resolver; drives `is_current` URL comparison. */
  readonly linkResolver?: LinkResolver;
  /** Entries of every ACTIVE plugin list source for this page, keyed by source name. */
  readonly pluginSources?: Readonly<Record<string, readonly PluginSourceEntry[]>>;
  /**
   * #1257 — the target's URL style, for the pager's links to follow-up
   * pages. Without it a rendered `pagination` source is
   * `list-context-unavailable:pagination`.
   */
  readonly pageUrlStyle?: PageUrlStyle;
  /**
   * #1257 — which page of the paginated list this render is (1 = the
   * page's own URL; default 1), and — once a first render found it —
   * how many pages there are, so a pager rendered BEFORE the list knows.
   */
  readonly pagination?: { readonly page: number; readonly pageCount?: number };
  /**
   * Epic #1893 — a build's page-data regions: for a declared source whose
   * rows change between releases, the recorder the section pass renders
   * the source's section through (`template-sections.ts`). Null or absent
   * for every other name, and in the editor preview.
   */
  readonly sourceRegions?: (name: string) => SourceRegionRecorder | null;
  /**
   * Epic #1872 (#1878) — where a build's render reports what it read: every
   * list, type, page and media lookup, and the filter of every scan over the
   * pages (`build-record/reads.ts`). The editor preview passes none.
   */
  readonly reads?: RenderReadSink;
}

/**
 * Epic #1893 — renders one page-data region of a build
 * (docs/plugin-page-data.md "Regions"). The section pass hands it the
 * section's template with everything that is not the source's own data
 * frozen to its value (`{{#name}}…{{/name}}`); the recorder renders it on
 * its own, exactly as a plugin-data build renders it again from stored
 * data, and gives back the text the page holds in its place.
 */
export interface SourceRegionRecorder {
  /** The names an entry of the source answers (its fields, `id`, positions): kept in the template. */
  readonly entryKeys: ReadonlySet<string>;
  /**
   * Render `template` as a region. Null when it cannot be one (the
   * section then renders in place, as without regions).
   */
  render(template: string): { readonly key: string; readonly missing: readonly string[] } | null;
}

/**
 * #1257 — the page's paginated list as one render saw it
 * ({@link ListPageContext.pagination}).
 */
export interface ListPaginationState {
  /** The paginated module field. */
  readonly field: string;
  readonly perPage: number;
  /** Every match of the query. */
  readonly total: number;
  readonly pageCount: number;
  /** The page this render showed. */
  readonly page: number;
  readonly followUps: PaginationFollowUps;
  /** A `pagination` source rendered on this page. */
  readonly pagerShown: boolean;
  /**
   * The pager rendered before the list was resolved, so it did not know
   * the page count yet: render the page again with
   * `pagination: { page, pageCount }`.
   */
  readonly pagerEarly: boolean;
}

/**
 * #1257 — a list cut at its limit: more pages match than it shows. Never
 * silent: the Stage result and `preview_list_source` report it.
 */
export interface TruncatedList {
  /** The module field (or source node's field) that rendered the list. */
  readonly field: string;
  readonly shown: number;
  readonly total: number;
  /** The limit that cut it (the query's `limit`; 50 for term_pages). */
  readonly limit: number;
}

/**
 * The markers a finished render's pagination asks for: a paginated page
 * that shows no pager strands every entry after the first page
 * (`list-pager-missing:<field>`). Exported so the preview and the
 * generator apply one rule.
 */
export function paginationMarkers(state: ListPaginationState | null): string[] {
  if (state === null || state.pageCount <= 1 || state.pagerShown) return [];
  return [`list-pager-missing:${state.field}`];
}

/** The list view of ONE rendering page, handed to the template engine. */
export interface ListPageContext {
  /** The rendering page, or null for a render outside any page. */
  readonly pageId: string | null;
  /** Resolve a module list field with its placement value. */
  resolveField(field: ListFieldSpec, value: unknown, holder: ListHolder): ListFieldResolution;
  /** `{{page.*}}`: the rendering page as a record scope; null outside a page. */
  pageScope(): ScopeValue | null;
  /**
   * #1717 — the type of the rendering page's `{{page.props.<name>}}`: its
   * own page type's declaration, else the types other page types declare
   * it with (`link|text` when they disagree). Null outside a page or when
   * no page type declares `name` (a select option flag is no declaration).
   */
  pagePropertyType(name: string): string | null;
  /** A module `link` field's value as a scope (`{{f.href}}`, `{{f.title}}`, #1433). */
  linkScope(
    link: { readonly href: string; readonly target?: string },
    plugin?: PluginValueOrigin,
  ): ScopeValue;
  /**
   * `{{site_text.<key>}}`: the site texts (entries of every list of type
   * {@link SITE_TEXTS_LIST_TYPE}) in the rendering page's variant. An
   * unknown or duplicate key resolves to a failure marker (#1142).
   */
  siteTextScope(): ScopeValue;
  /**
   * The page ids of the breadcrumb trail this render showed (home →
   * current), or null when no `breadcrumbs` source rendered. Drives the
   * `BreadcrumbList` JSON-LD, so structured data always matches the
   * visible trail (#1142).
   */
  breadcrumbTrail(): readonly string[] | null;
  /**
   * #1759 — the pages this render's page queries showed, in the order
   * shown: the paginated list's current slice when the page has one, else
   * every query list's entries (each page once). What an overview's
   * `ItemList` may name, so structured data matches the visible list.
   */
  listedPages(): readonly string[];
  /**
   * A section name no module field declares, read as a plugin list
   * source (`{{#language_links}}` written before the field kind existed).
   * Null when no installed plugin declares the name.
   */
  pluginSource(name: string): ListFieldResolution | null;
  /** Epic #1893 — the build's region recorder for declared source `name`, if it has regions. */
  sourceRegion(name: string): SourceRegionRecorder | null;
  /** Overlay values this page's render refused (also the render-wide ones). */
  overlayIssues(): readonly ListOverlayIssue[];
  /** #1257 — the paginated list this render resolved, or null. */
  pagination(): ListPaginationState | null;
  /** #1257 — lists this render cut at their limit (not paginated). */
  truncatedLists(): readonly TruncatedList[];
}

/** Render-wide options of {@link createListRenderContext}. */
export interface ListRenderContextOptions {
  /** Source names declared by installed-but-inactive plugins → plugin slug. */
  readonly dormantPluginSources?: Readonly<Record<string, string>>;
}

/** The render-wide list context; cut per page with {@link ListRenderContext.forPage}. */
export interface ListRenderContext {
  forPage(pageId: string | null, opts?: ListPageOptions): ListPageContext;
  /** Overlay entries refused while preparing the render (shared lists, page props). */
  readonly overlayIssues: readonly ListOverlayIssue[];
}

/** Resolve one list field for a page (thin wrapper, `docs/lists.md` §10). */
export function resolveListField(
  field: ListFieldSpec,
  value: unknown,
  page: ListPageContext,
  holder: ListHolder = { contentInstanceId: null },
): ListFieldResolution {
  return page.resolveField(field, value, holder);
}

// ─── Overlays ────────────────────────────────────────────────────────

const SEG = "[a-z0-9_-]+";
const LIST_VALUE_RE = new RegExp(`^list/(${SEG})/item/(${SEG})/(${SEG})$`);
const INSTANCE_VALUE_RE = new RegExp(`^instance/(${SEG})/(${SEG})/item/(${SEG})/(${SEG})$`);
const PAGE_PROP_RE = new RegExp(`^page/(${SEG})/props/(${SEG})$`);
const LIST_HIDDEN_RE = new RegExp(`^list/(${SEG})/item/(${SEG})$`);
const INSTANCE_HIDDEN_RE = new RegExp(`^instance/(${SEG})/(${SEG})/item/(${SEG})$`);

/** One variant's overlay, validated where the render data allows it up front. */
interface PreparedOverlay {
  /** `<listId>/<itemId>` → field → value. */
  readonly listValues: Map<string, Map<string, unknown>>;
  readonly listHidden: Set<string>;
  /** `<ciId>/<field>/<itemId>` → item field → value (validated when the field renders). */
  readonly instanceValues: Map<string, Map<string, unknown>>;
  readonly instanceHidden: Set<string>;
  /** pageId → property → value. */
  readonly pageProps: Map<string, Map<string, unknown>>;
  /** #1729 — who set each value, and the media facts, for the lazy checks. */
  readonly owners?: ReadonlyMap<string, string>;
  readonly media?: ReadonlyMap<string, PluginMediaFacts>;
}

/** Field types an overlay may not replace: they change structure, not text. */
const STRUCTURAL_TYPES = new Set(["module", "term", "page"]);

function setIn(m: Map<string, Map<string, unknown>>, k: string, f: string, v: unknown): void {
  const inner = m.get(k) ?? new Map<string, unknown>();
  inner.set(f, v);
  m.set(k, inner);
}

function prepareOverlays(
  data: ListRenderData,
  issues: ListOverlayIssue[],
): Map<string, PreparedOverlay> {
  const out = new Map<string, PreparedOverlay>();
  if (!data.overlays) return out;
  const itemIndex = new Map<string, { list: LoadedList; item: ListItem }>();
  for (const list of data.lists.values()) {
    const go = (items: readonly ListItem[]): void => {
      for (const it of items) {
        itemIndex.set(`${list.id}/${it.id}`, { list, item: it });
        if (it.children) go(it.children);
      }
    };
    go(list.items);
  }
  for (const [variant, overlay] of data.overlays) {
    const prepared: PreparedOverlay = {
      listValues: new Map(),
      listHidden: new Set(),
      instanceValues: new Map(),
      instanceHidden: new Set(),
      pageProps: new Map(),
      ...(overlay.owners ? { owners: overlay.owners } : {}),
      ...(overlay.media ? { media: overlay.media } : {}),
    };
    const refuse = (address: string, reason: string): void => {
      issues.push({ variant, address, reason });
    };
    for (const [address, value] of overlay.values) {
      const lm = LIST_VALUE_RE.exec(address);
      if (lm) {
        const [, listId, itemId, fieldName] = lm as unknown as [string, string, string, string];
        const hit = itemIndex.get(`${listId}/${itemId}`);
        if (!hit) {
          refuse(address, "no such list entry");
          continue;
        }
        const field = fieldOf(data, hit.list.typeSlug, hit.item.node, fieldName);
        const problem = overlayValueProblem(field, value, address);
        if (problem) refuse(address, problem);
        else
          setIn(
            prepared.listValues,
            `${listId}/${itemId}`,
            fieldName,
            pluginOverlayValue(
              overlay,
              field as FieldDef,
              value,
              address,
              hit.item.values[fieldName],
            ),
          );
        continue;
      }
      const im = INSTANCE_VALUE_RE.exec(address);
      if (im) {
        const [, ci, f, itemId, itemField] = im as unknown as [
          string,
          string,
          string,
          string,
          string,
        ];
        setIn(prepared.instanceValues, `${ci}/${f}/${itemId}`, itemField, value);
        continue;
      }
      const pm = PAGE_PROP_RE.exec(address);
      if (pm) {
        const [, pageId, prop] = pm as unknown as [string, string, string];
        const page = data.pages.get(pageId);
        const def = page
          ? data.pageTypes.get(page.pageTypeSlug)?.def.properties.find((p) => p.name === prop)
          : undefined;
        if (!page) refuse(address, "no such page");
        else {
          const problem = overlayValueProblem(def, value, address);
          if (problem) refuse(address, problem);
          else
            setIn(
              prepared.pageProps,
              pageId,
              prop,
              pluginOverlayValue(overlay, def as FieldDef, value, address, page.properties[prop]),
            );
        }
        continue;
      }
      refuse(address, "not a rendered value address");
    }
    for (const address of overlay.hidden) {
      const lh = LIST_HIDDEN_RE.exec(address);
      if (lh) {
        const key = `${lh[1]}/${lh[2]}`;
        if (itemIndex.has(key)) prepared.listHidden.add(key);
        else refuse(address, "no such list entry");
        continue;
      }
      const ih = INSTANCE_HIDDEN_RE.exec(address);
      if (ih) {
        prepared.instanceHidden.add(`${ih[1]}/${ih[2]}/${ih[3]}`);
        continue;
      }
      refuse(address, "not an entry address");
    }
    out.set(variant, prepared);
  }
  return out;
}

function fieldOf(
  data: ListRenderData,
  typeSlug: string,
  node: string,
  fieldName: string,
): FieldDef | undefined {
  return data.listTypes.get(typeSlug)?.def.nodes[node]?.fields.find((f) => f.name === fieldName);
}

/**
 * #1729 — an overlay value a plugin set, held to the rule for its field
 * (§4.5, `plugin-values.ts`): text escaped, richtext prose, links to the
 * allowed schemes, media to library images. A refused value becomes its
 * stand-in, which renders raw and records `plugin-value-refused` (a render
 * failure that blocks Publish live), never a cleaned or source-language
 * value. An overlay without owners carries core's own values: unchanged.
 *
 * #1819 — a richtext that is no prose still stands when it is the core
 * value stored at the same address (`source`) with other text: a
 * translation changes words, never markup, and an inline graphic's
 * translation keeps the graphic. The host rebuilds it on the core value's
 * markup (`onSourceMarkup`: same skeleton byte for byte, the plugin's text
 * escaped for its place), so no byte of markup is the plugin's. Any other
 * difference keeps the refusal. Plugin list sources have no core value at
 * their address and never get here.
 *
 * @param source the core value stored at `address` (the entry's, the
 *   instance entry's or the page's own value).
 */
function pluginOverlayValue(
  overlay: Pick<ListVariantOverlay, "owners" | "media">,
  field: FieldDef,
  value: unknown,
  address: string,
  source: unknown,
): unknown {
  const owner = overlay.owners?.get(address);
  if (owner === undefined) return value;
  const mediaRule =
    field.type === "media" ? checkPluginMedia(value, overlay.media ?? NO_MEDIA) : null;
  const checked = mediaRule
    ? ({ ok: false, rule: mediaRule } as const)
    : checkPluginValue(field, value);
  const origin = { plugin: owner, point: "list-resolve", address, type: field.type };
  if (checked.ok) return pluginValue(origin, checked.value);
  // A value holding U+0000 is refused whole (review of #1952): no rebuild
  // on the source's markup carries it into the page.
  const onSource =
    checked.rule === "nul-character" ? null : translationOnSource(field, source, value);
  return onSource !== null
    ? pluginValue({ ...origin, markup: "source" }, onSource)
    : refusedPluginValue(
        pluginValueRefusedMarker(
          owner,
          "list-resolve",
          address,
          checked.rule,
          pluginMediaId(value),
        ),
      );
}

/**
 * #1819 — a plugin's richtext rebuilt on the markup of the core value at
 * its address, or null when it is none, has other markup or cannot be
 * read (a value no check can read stays refused).
 */
function translationOnSource(field: FieldDef, source: unknown, value: unknown): string | null {
  if (field.type !== "richtext" || typeof source !== "string" || typeof value !== "string") {
    return null;
  }
  try {
    return onSourceMarkup(source, value);
  } catch {
    return null;
  }
}

const NO_MEDIA: ReadonlyMap<string, PluginMediaFacts> = new Map();

/** Why an overlay value cannot replace a stored one; null when it can. */
function overlayValueProblem(
  field: FieldDef | undefined,
  value: unknown,
  address: string,
): string | null {
  if (!field) return "the entry's node declares no such field";
  if (STRUCTURAL_TYPES.has(field.type)) {
    return `a ${field.type} field changes structure, an overlay may only replace values`;
  }
  const bad = validateFieldValue({ ...field, required: false }, value, address);
  return bad.length > 0 ? (bad[0]?.message ?? "invalid value") : null;
}

// ─── Context ─────────────────────────────────────────────────────────

/** Build the render-wide list context from loaded data. */
export function createListRenderContext(
  data: ListRenderData,
  opts: ListRenderContextOptions = {},
): ListRenderContext {
  const overlayIssues: ListOverlayIssue[] = [];
  const overlays = prepareOverlays(data, overlayIssues);
  const dateFormat = makeDateFormatter(data.siteLanguage);
  const collator = new Intl.Collator(data.siteLanguage);
  const pageList = [...data.pages.values()];
  const listItemIndex = new Map<string, Map<string, { item: ListItem; depth: number }>>();
  const itemsOf = (list: LoadedList): Map<string, { item: ListItem; depth: number }> => {
    let idx = listItemIndex.get(list.id);
    if (!idx) {
      idx = new Map();
      const go = (items: readonly ListItem[], depth: number): void => {
        for (const it of items) {
          idx?.set(it.id, { item: it, depth });
          if (it.children) go(it.children, depth + 1);
        }
      };
      go(list.items, 1);
      listItemIndex.set(list.id, idx);
    }
    return idx;
  };
  // #1754 — who names whom, built on the first query that asks: a
  // `refers_to` query reads the pages naming its page, never every page.
  let refIndexMemo: Map<string, Map<string, ListPageRecord[]>> | undefined;
  const referrers = (target: string, property: string): readonly ListPageRecord[] => {
    if (refIndexMemo === undefined) {
      refIndexMemo = new Map();
      for (const p of pageList) {
        for (const [prop, ids] of pageRefsOfProperties(p.properties)) {
          for (const id of new Set(ids)) {
            let byProp = refIndexMemo.get(id);
            if (!byProp) {
              byProp = new Map();
              refIndexMemo.set(id, byProp);
            }
            const naming = byProp.get(prop);
            if (naming) naming.push(p);
            else byProp.set(prop, [p]);
          }
        }
      }
    }
    return refIndexMemo.get(target)?.get(property) ?? [];
  };
  // The `link-resolve` groups: a page and its other language versions.
  let groupsMemo: Map<string, string[]> | undefined;
  const versionsOf = (pageId: string): readonly string[] => {
    const group = data.pageVariants?.get(pageId)?.group ?? null;
    if (group === null) return [pageId];
    if (groupsMemo === undefined) {
      groupsMemo = new Map();
      for (const [id, v] of data.pageVariants ?? []) {
        if (v.group === null) continue;
        const members = groupsMemo.get(v.group);
        if (members) members.push(id);
        else groupsMemo.set(v.group, [id]);
      }
    }
    return groupsMemo.get(group) ?? [pageId];
  };
  const parentIndex = new Map<string, Map<string, string | null>>();
  const parentsOf = (list: LoadedList): Map<string, string | null> => {
    let idx = parentIndex.get(list.id);
    if (!idx) {
      const out = new Map<string, string | null>();
      const go = (items: readonly ListItem[], parent: string | null): void => {
        for (const it of items) {
          out.set(it.id, parent);
          if (it.children) go(it.children, it.id);
        }
      };
      go(list.items, null);
      idx = out;
      parentIndex.set(list.id, idx);
    }
    return idx;
  };
  const shared: SharedState = {
    data,
    overlays,
    dateFormat,
    collator,
    pageList,
    itemsOf,
    parentsOf,
    referrers,
    versionsOf,
    dormant: opts.dormantPluginSources ?? {},
    pageProps: pagePropertyIndex(data.pageTypes),
  };
  return {
    overlayIssues,
    forPage: (pageId, pageOpts = {}) => createPageContext(shared, pageId, pageOpts, overlayIssues),
  };
}

interface SharedState {
  readonly data: ListRenderData;
  readonly overlays: ReadonlyMap<string, PreparedOverlay>;
  readonly dateFormat: (iso: string) => string;
  readonly collator: Intl.Collator;
  readonly pageList: readonly ListPageRecord[];
  readonly itemsOf: (list: LoadedList) => Map<string, { item: ListItem; depth: number }>;
  /** Entry id → its parent entry's id (null at the top) of a list's tree. */
  readonly parentsOf: (list: LoadedList) => Map<string, string | null>;
  /** #1754 — the pages whose `page` property `property` names `target`. */
  readonly referrers: (target: string, property: string) => readonly ListPageRecord[];
  /** #1754 — a page and its other language versions (its `link-resolve` group). */
  readonly versionsOf: (pageId: string) => readonly string[];
  readonly dormant: Readonly<Record<string, string>>;
  /** #1561 — every property the site's page types declare. */
  readonly pageProps: PagePropertyIndex;
}

/** Where a stored tree lives — decides item attributes, overlays and markers. */
interface TreeCtx {
  readonly type: ListTypeDef;
  /** The module field (for markers) or the vocabulary slug for term entries. */
  readonly field: string;
  /** Prefix of `data-caelo-list-item` values; null = entries carry none. */
  readonly attrPrefix: string;
  /** Overlay values for an entry id. */
  readonly overlayValues: (itemId: string) => ReadonlyMap<string, unknown> | undefined;
  readonly hidden: (itemId: string) => boolean;
  /**
   * Validate an overlay value lazily (instance overlays): the value to use
   * (#1729: checked for its field, §4.5), or `undefined` to render the
   * stored one.
   */
  readonly checkOverlay?: (
    item: ListItem,
    field: FieldDef,
    value: unknown,
  ) => { readonly value: unknown } | undefined;
  /** Term entries alias `link` to their overview page (`landing_page`, #1754). */
  readonly termLink: boolean;
}

interface Position {
  readonly index: number;
  readonly count: number;
  readonly depth: number;
}

function createPageContext(
  s: SharedState,
  pageId: string | null,
  opts: ListPageOptions,
  renderIssues: readonly ListOverlayIssue[],
): ListPageContext {
  // #1878 — every lookup through `data` lands in the page's build record;
  // `raw` is for the scans below, which record what they filter by instead.
  const raw = s.data;
  const reads = opts.reads ?? NO_READS;
  const data = opts.reads ? recordingListData(raw, opts.reads) : raw;
  const current = pageId === null ? null : (raw.pages.get(pageId) ?? null);
  const variant = pageId === null ? null : (raw.pageVariants?.get(pageId)?.variant ?? null);
  /** The variant of a page as a scan's filter reads it. */
  const variantOfPage = (id: string): string | null => raw.pageVariants?.get(id)?.variant ?? null;
  /**
   * A page and its other language versions, recorded as a read of the
   * group's members (a page joining or leaving the group reaches the
   * reader), or of the page itself while it has no group.
   */
  const versionsOf = (id: string): readonly string[] => {
    const group = raw.pageVariants?.get(id)?.group ?? null;
    reads.key(group === null ? readKey.entry(id) : readKey.group(group));
    return s.versionsOf(id);
  };
  /** The filter each scan's hits came from, recorded once the reader knows what it shows. */
  const scanned = new WeakMap<readonly ListPageRecord[], PageSetPredicate>();
  /** The pages of `candidates` in the set `predicate` (see {@link recordScan}). */
  const scan = (
    candidates: readonly ListPageRecord[],
    predicate: PageSetPredicate,
  ): ListPageRecord[] => {
    const hits = candidates.filter((p) =>
      pageSetMatches(predicate, p.id, {
        inBuild: p.inBuild,
        variant: variantOfPage(p.id),
        pageTypeSlug: p.pageTypeSlug,
        parentId: p.parentId,
        terms: p.terms,
        refs: () => pageRefsOfProperties(p.properties),
      }),
    );
    scanned.set(hits, predicate);
    return hits;
  };
  /**
   * #1878 — record a scan as a page-set read, with how much of it the reader
   * shows (`window`); the pages it shows are recorded as entries.
   */
  const recordScan = (hits: readonly ListPageRecord[], window: PageSetWindow | null): void => {
    const predicate = scanned.get(hits);
    if (predicate) reads.pageSet(window === null ? predicate : { ...predicate, window });
  };
  /** A scan the reader shows whole (children, siblings), recorded. */
  const shownWhole = (hits: ListPageRecord[]): ListPageRecord[] => {
    recordScan(hits, null);
    return hits;
  };
  const overlay = variant === null ? undefined : s.overlays.get(variant);
  const resolver = opts.linkResolver;
  const pageIssues: ListOverlayIssue[] = [];
  let trail: readonly string[] | null = null;
  // #1257 — pagination and cut lists of this render.
  const requestedPage = opts.pagination?.page ?? 1;
  let paged:
    | (Omit<ListPaginationState, "pagerShown" | "pagerEarly" | "page"> & { readonly key: string })
    | null = null;
  let pagerShown = false;
  let pagerEarly = false;
  const truncated = new Map<string, TruncatedList>();
  // #1759 — the pages query lists showed, and the paginated slice.
  const listed: string[] = [];
  let pagedListed: readonly string[] | null = null;
  const urlOf = (href: string): string | null => {
    const ref = parseLinkRef(href);
    if (ref === null) return href.startsWith("/") ? normaliseUrl(href) : null;
    if (!resolver) return null;
    const r = resolver.resolve(ref);
    return r.status === "resolved" || r.status === "unpublished" ? normaliseUrl(r.url) : null;
  };
  let currentUrlMemo: string | null | undefined;
  const currentUrl = (): string | null => {
    if (currentUrlMemo === undefined) {
      currentUrlMemo = pageId === null ? null : urlOf(`caelo:page/${pageId}`);
    }
    return currentUrlMemo;
  };
  /** True when `href` points at the rendering page. */
  const isCurrentHref = (href: string): boolean => {
    if (href.length === 0 || pageId === null) return false;
    const ref = parseLinkRef(href);
    if (ref?.kind === "page" && ref.pageId === pageId) return true;
    if (ref?.kind === "media") return false;
    const here = currentUrl();
    return here !== null && urlOf(href) === here;
  };
  /** True when the rendering page sits below page `ancestorId` in the page tree. */
  const isPageAncestor = (ancestorId: string): boolean => {
    let p = current?.parentId ?? null;
    const seen = new Set<string>();
    while (p !== null && !seen.has(p)) {
      if (p === ancestorId) return true;
      seen.add(p);
      p = data.pages.get(p)?.parentId ?? null;
    }
    return false;
  };

  const valueEnv: ValueEnv = {
    data,
    formatDate: s.dateFormat,
    termEntries: (refs, field) => termEntries(refs, field),
    pageRefEntries: (refs, field) => pageRefEntries(refs, field),
  };

  // ── Stored trees ──

  /** Structural check of a stored tree before any entry renders. */
  const checkTree = (
    type: ListTypeDef,
    items: unknown,
    field: string,
  ): { ok: true; items: readonly ListItem[] } | { ok: false; marker: string } => {
    if (!Array.isArray(items)) return { ok: false, marker: `list-malformed:${field}[items]` };
    const max = effectiveMaxDepth(type);
    const walk = (level: readonly unknown[], depth: number, path: string): string | null => {
      for (let i = 0; i < level.length; i += 1) {
        const it = level[i] as Partial<ListItem> | null;
        const at = `${path}[${i}]`;
        if (
          typeof it !== "object" ||
          it === null ||
          typeof it.id !== "string" ||
          typeof it.node !== "string" ||
          typeof it.values !== "object" ||
          it.values === null
        ) {
          return at;
        }
        if (!type.nodes[it.node]) return `${at}.node`;
        if (depth > max) return at;
        if (it.children !== undefined) {
          if (!Array.isArray(it.children)) return `${at}.children`;
          const bad = walk(it.children, depth + 1, `${at}.children`);
          if (bad) return bad;
        }
      }
      return null;
    };
    const bad = walk(items, 1, "items");
    return bad === null
      ? { ok: true, items: items as ListItem[] }
      : { ok: false, marker: `list-malformed:${field}[${bad}]` };
  };

  const entriesOf = (items: readonly ListItem[], tree: TreeCtx, depth: number): ScopeEntry[] => {
    const visible = items.filter((it) => !tree.hidden(it.id));
    return visible.map((it, index) =>
      storedEntry(it, tree, { index, count: visible.length, depth }),
    );
  };

  const storedEntry = (item: ListItem, tree: TreeCtx, pos: Position): ScopeEntry => {
    const node = tree.type.nodes[item.node] as NodeDef;
    const overlayValues = tree.overlayValues(item.id);
    const memo = new Map<string, ScopeValue | undefined>();
    const storedValue = (f: FieldDef): unknown => {
      if (overlayValues?.has(f.name)) {
        const v = overlayValues.get(f.name);
        if (!tree.checkOverlay) return v;
        const checked = tree.checkOverlay(item, f, v);
        if (checked) return checked.value;
      }
      return item.values[f.name];
    };
    const children = (): ScopeEntry[] =>
      item.children ? entriesOf(item.children, tree, pos.depth + 1) : [];
    let isCurrentMemo: boolean | undefined;
    const isCurrent = (): boolean => {
      if (isCurrentMemo === undefined) {
        const f = node.current_from ? node.fields.find((x) => x.name === node.current_from) : null;
        const v = f ? plainValue(storedValue(f)) : undefined;
        const href =
          typeof (v as { href?: unknown })?.href === "string" ? (v as { href: string }).href : "";
        isCurrentMemo = isCurrentHref(href);
      }
      return isCurrentMemo;
    };
    const isAncestor = (): boolean => {
      const f = node.current_from ? node.fields.find((x) => x.name === node.current_from) : null;
      const v = f ? plainValue(storedValue(f)) : undefined;
      const href =
        typeof (v as { href?: unknown })?.href === "string" ? (v as { href: string }).href : "";
      const ref = href ? parseLinkRef(href) : null;
      if (ref?.kind === "page" && ref.pageId !== pageId && isPageAncestor(ref.pageId)) return true;
      const anyBelow = (entries: readonly ScopeEntry[]): boolean =>
        entries.some((e) => {
          const c = e.get("is_current");
          const a = e.get("is_ancestor");
          return (c?.kind === "bool" && c.value) || (a?.kind === "bool" && a.value);
        });
      return anyBelow(children());
    };
    const items = (): ScopeValue =>
      node.source ? sourceItems(node.source, item, node, tree.field) : EMPTY_LIST;
    const compute = (key: string): ScopeValue | undefined => {
      const field = node.fields.find((f) => f.name === key);
      if (field) return fieldValue(field, storedValue(field), valueEnv);
      if (key === "id") return text(item.id);
      if (key === "node") return text(item.node);
      const p = positionValue(key, pos);
      if (p) return p;
      if (key === "is_current") return bool(node.current_from ? isCurrent() : false);
      // Descendant-based, so a node without its own link (a column) is
      // still an ancestor of the current entry below it.
      if (key === "is_ancestor") return bool(isAncestor());
      const kids = node.children?.name;
      if (kids !== undefined && key === kids) return listValue(children());
      // `items` is reserved: a node without a source simply has none, so
      // a block shared by mixed node kinds needs no `is_<node>` guard.
      if (key === "items") return items();
      if (key.startsWith("has_") || key.startsWith("count_")) {
        const target = key.startsWith("has_") ? key.slice(4) : key.slice(6);
        let n: number | null = null;
        if (kids !== undefined && target === kids) n = children().length;
        else if (target === "items") {
          const v = items();
          n = v.kind === "list" ? v.entries.length : 0;
        }
        if (n === null) return undefined;
        return key.startsWith("has_") ? bool(n > 0) : text(String(n));
      }
      if (key.startsWith("is_") && tree.type.nodes[key.slice(3)]) {
        return bool(key.slice(3) === item.node);
      }
      const flag = selectFlag(node.fields, item.values, key);
      if (flag) return flag;
      if (tree.termLink && key === "link") {
        const lp = node.fields.find((f) => f.name === TERM_OVERVIEW_FIELD && f.type === "link");
        return lp ? fieldValue(lp, storedValue(lp), valueEnv) : linkValue({ href: "" }, null);
      }
      return undefined;
    };
    return {
      id: item.id,
      itemAttr: `${tree.attrPrefix}${item.id}`,
      childrenKey: node.children?.name ?? null,
      depth: pos.depth,
      get(key) {
        if (!memo.has(key)) memo.set(key, compute(key));
        return memo.get(key);
      },
    };
  };

  const sharedTree = (
    list: LoadedList,
    type: ListTypeDef,
    field: string,
    termLink: boolean,
  ): TreeCtx => ({
    type,
    field,
    attrPrefix: `${list.id}/`,
    overlayValues: (itemId) => overlay?.listValues.get(`${list.id}/${itemId}`),
    hidden: (itemId) => overlay?.listHidden.has(`${list.id}/${itemId}`) ?? false,
    termLink,
  });

  // ── Terms ──

  const termEntries = (refs: readonly string[], field: string): ScopeValue => {
    const out: ScopeEntry[] = [];
    const found: { list: LoadedList; type: ListTypeDef; item: ListItem; depth: number }[] = [];
    for (const ref of refs) {
      const m = TERM_REF_RE.exec(ref);
      if (!m) return { kind: "failed", marker: `list-malformed:${field}[${ref}]` };
      const [, listId, itemId] = m as unknown as [string, string, string];
      const list = data.lists.get(listId);
      if (!list) return { kind: "failed", marker: `list-missing:${listId}` };
      const type = data.listTypes.get(list.typeSlug);
      if (!type) return { kind: "failed", marker: `list-type-missing:${list.typeSlug}` };
      const hit = s.itemsOf(list).get(itemId);
      if (!hit) return { kind: "failed", marker: `list-missing:${listId}/item/${itemId}` };
      if (overlay?.listHidden.has(`${listId}/${itemId}`)) continue;
      found.push({ list, type: type.def, item: hit.item, depth: hit.depth });
    }
    found.forEach((t, index) => {
      out.push(
        storedEntry(t.item, sharedTree(t.list, t.type, field, true), {
          index,
          count: found.length,
          depth: t.depth,
        }),
      );
    });
    return listValue(out);
  };

  // ── Pages ──

  /**
   * `props.<name>` of a page: a property its type declares, or the option
   * flag of one of its `select` properties (`props.layout_wide`). Anything
   * else is absent when another page type declares it (a module shared by
   * several page types) and a loud failure when none does (#1561,
   * `page-props.ts`).
   */
  const propsValue = (p: ListPageRecord): ScopeValue => {
    const defs = data.pageTypes.get(p.pageTypeSlug)?.def.properties ?? [];
    const propOverlay = overlay?.pageProps.get(p.id);
    // #1880 — a page's properties in a language a list-resolve plugin
    // answers for: what it reads of their translations counts for the page,
    // whether or not one is translated yet (the first one changes it).
    if (overlay) reads.key(readKey.overlayUnit(`page/${p.id}`));
    const stored = (name: string): unknown =>
      propOverlay?.has(name) ? propOverlay.get(name) : p.properties[name];
    const memo = new Map<string, ScopeValue>();
    const compute = (key: string): ScopeValue => {
      const def = defs.find((d) => d.name === key);
      if (def) return fieldValue(def, stored(key), valueEnv);
      const selects = defs.filter((d) => d.type === "select");
      const flag = selectFlag(
        selects,
        Object.fromEntries(selects.map((d) => [d.name, stored(d.name)])),
        key,
      );
      if (flag) return flag;
      // What other page types declare under this name: every page type.
      reads.key(readKey.pageTypes());
      return s.pageProps.absent(key) ?? { kind: "failed", marker: pagePropUnknownMarker(key) };
    };
    return {
      kind: "record",
      text: null,
      present: true,
      get(key) {
        let v = memo.get(key);
        if (v === undefined) {
          v = compute(key);
          memo.set(key, v);
        }
        return v;
      },
    };
  };

  /** `terms.<vocabulary slug>` of a page. */
  const pageTermsValue = (p: ListPageRecord): ScopeValue => ({
    kind: "record",
    text: null,
    present: p.terms.length > 0,
    get(slug) {
      // #1878 — a lookup by slug: a list taking this slug later reaches the page.
      reads.key(readKey.listSlug(slug));
      const lists = [...raw.lists.values()].filter((l) => l.slug === slug);
      for (const l of lists) reads.key(readKey.list(l.id));
      if (lists.length === 0) return undefined;
      const ids = new Set(lists.map((l) => l.id));
      return termEntries(
        p.terms.filter((t) => ids.has(TERM_REF_RE.exec(t)?.[1] ?? "")),
        `terms.${slug}`,
      );
    },
  });

  const pageValue = (p: ListPageRecord): ((key: string) => ScopeValue | undefined) => {
    const memo = new Map<string, ScopeValue | undefined>();
    const compute = (key: string): ScopeValue | undefined => {
      switch (key) {
        case "id":
          return text(p.id);
        case "title":
          return text(p.title);
        case "short_title":
          return text(p.shortTitle);
        case "link":
          return linkValue({ href: `caelo:page/${p.id}` }, data);
        case "published_at":
          return p.firstPublishedAt === null
            ? dateValue("", valueEnv)
            : dateValue(p.firstPublishedAt, valueEnv);
        case "updated_at":
          // #1900 — when what the page shows last changed live: a token the
          // caller dates once the page is (lists/page-updated.ts). A page
          // that never went live and does not go live has none.
          return p.firstPublishedAt === null
            ? dateValue("", valueEnv)
            : record(pageUpdatedToken(p.id, "iso"), true, {
                formatted: text(pageUpdatedToken(p.id, "formatted")),
              });
        case "summary":
          return text(p.summary ?? "");
        case "image":
          return p.image === null ? mediaValue("", data) : mediaValue(p.image, data);
        case "page_type":
          return text(p.pageTypeSlug);
        case "props":
          return propsValue(p);
        case "terms":
          return pageTermsValue(p);
        case "is_current":
          return bool(p.id === pageId);
        case "is_ancestor":
          return bool(p.id !== pageId && isPageAncestor(p.id));
        default:
          return undefined;
      }
    };
    return (key) => {
      if (!memo.has(key)) memo.set(key, compute(key));
      return memo.get(key);
    };
  };

  /**
   * #1717 / #1727 — the type of page `p`'s `props.<name>`: its own page
   * type's declaration, else the types other page types declare it with
   * (`link|text` when they disagree); null when no page type declares it.
   */
  const propertyTypeOf = (p: ListPageRecord, name: string): string | null => {
    const own = data.pageTypes.get(p.pageTypeSlug)?.def.properties.find((d) => d.name === name);
    if (own) return own.type;
    reads.key(readKey.pageTypes());
    const elsewhere = s.pageProps.types(name);
    return elsewhere.length > 0 ? elsewhere.join("|") : null;
  };

  /**
   * Page-shaped entries. `ancestor` overrides `is_ancestor` where the
   * source knows better than the page tree: a breadcrumb trail's home
   * crumb sits above the current page without being its parent.
   */
  const pageEntries = (
    pages: readonly ListPageRecord[],
    ancestor?: (p: ListPageRecord, index: number) => boolean,
  ): ScopeEntry[] =>
    pages.map((p, index) => {
      // #1878 — a page shown is a page read: its face is in the record.
      reads.key(readKey.entry(p.id));
      const get = pageValue(p);
      const pos = { index, count: pages.length, depth: 1 };
      const isAncestor = ancestor ? bool(ancestor(p, index)) : undefined;
      return {
        id: p.id,
        itemAttr: null,
        childrenKey: null,
        depth: 1,
        get: (key) =>
          (key === "is_ancestor" ? isAncestor : undefined) ?? get(key) ?? positionValue(key, pos),
        propertyType: (name) => propertyTypeOf(p, name),
      };
    });

  /**
   * The home page in the rendering page's variant: the designated home
   * itself, or its version in the variant's `link-resolve` group. Null
   * when no home is designated or the variant has no version of it yet
   * (an untranslated home is absent, never the other language's page).
   */
  const homeOfVariant = (): ListPageRecord | null => {
    if (data.homePageId === null) return null;
    const home = data.pages.get(data.homePageId) ?? null;
    if (home === null || variant === null) return home;
    const hv = data.pageVariants?.get(home.id);
    if (hv === undefined || hv.variant === variant) return home;
    if (hv.group === null) return null;
    reads.key(readKey.group(hv.group));
    for (const [id, v] of raw.pageVariants ?? []) {
      if (v.group === hv.group && v.variant === variant) return data.pages.get(id) ?? null;
    }
    return null;
  };

  const sameVariant = (p: ListPageRecord): boolean =>
    variant === null || data.pageVariants?.get(p.id)?.variant === variant;

  /**
   * #1754 — page `p` as the rendering page's language shows it: its
   * version in the rendering page's variant (same `link-resolve` group),
   * else `p` itself, whose link then fails like every link to a page
   * without that version (`link-variant-missing`).
   */
  const inVariant = (p: ListPageRecord): ListPageRecord => {
    if (sameVariant(p)) return p;
    for (const id of versionsOf(p.id)) {
      const version = data.pages.get(id);
      if (version && sameVariant(version)) return version;
    }
    return p;
  };

  /**
   * #1754 — a `page` field's pages as page-shaped entries, in stored
   * order. Like every generated page entry, only pages this build ships
   * (#1598); a referenced page that is gone is a loud failure.
   */
  const pageRefEntries = (refs: readonly string[], field: string): ScopeValue => {
    const shown: ListPageRecord[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const id = parsePageRef(ref);
      if (id === null) return { kind: "failed", marker: `list-malformed:${field}[${ref}]` };
      const page = data.pages.get(id);
      if (!page) return { kind: "failed", marker: `list-missing:page/${id}` };
      const version = inVariant(page);
      if (!version.inBuild || seen.has(version.id)) continue;
      seen.add(version.id);
      shown.push(version);
    }
    return listValue(pageEntries(shown));
  };

  /**
   * #1754 — a `refers_to` naming a property no page type declares as a
   * `page` property matches nothing, ever: refused loudly with the fix.
   */
  const refersToProblem = (q: PageQuery, field: string): ScopeValue | null => {
    const property = q.refers_to?.property;
    if (property === undefined) return null;
    reads.key(readKey.pageTypes());
    if (s.pageProps.types(property).includes("page")) return null;
    return {
      kind: "failed",
      marker: `list-malformed:${field}[query.refers_to.property]`,
      detail: `no page type has a page property "${property}" — refers_to.property names a property of type page (list_page_types shows them, e.g. authors).`,
    };
  };

  /** The pages whose `page` property `property` names one of `targets`. */
  const referrersOf = (property: string, targets: readonly string[]): ListPageRecord[] => {
    const out: ListPageRecord[] = [];
    const seen = new Set<string>();
    for (const t of targets) {
      for (const p of s.referrers(t, property)) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  };

  /** Every page a query matches, in its order. */
  const queryHits = (q: PageQuery): ListPageRecord[] => {
    const parent = q.parent
      ? ((parseLinkRef(q.parent) as { pageId: string } | null)?.pageId ?? null)
      : null;
    const terms = q.terms ?? [];
    // #1754 — the pages naming the rendering page (or a fixed one), in any
    // of its language versions: an article names the author page of its
    // own language or, untranslated, the original's.
    const ref = q.refers_to;
    const target = ref === undefined ? null : ref.page === "self" ? pageId : parsePageRef(ref.page);
    const refersTo =
      ref === undefined
        ? null
        : {
            property: ref.property,
            pages: target === null ? [] : [...versionsOf(target)].sort(),
          };
    const excludeCurrent = q.exclude_current ?? true;
    const mode = q.terms_mode ?? "any";
    const candidates =
      refersTo === null ? s.pageList : referrersOf(refersTo.property, refersTo.pages);
    // #1878 — the filter is a page set: the record keeps it, and the
    // planner evaluates the same filter against a changed page.
    const hits = scan(candidates, {
      variant,
      ...(q.page_type !== undefined ? { pageType: q.page_type } : {}),
      ...(parent !== null ? { parent } : {}),
      ...(excludeCurrent && pageId !== null ? { exclude: pageId } : {}),
      ...(terms.length > 0 ? { terms: { ids: terms, mode } } : {}),
      ...(refersTo !== null
        ? { refersTo: { property: refersTo.property, targets: refersTo.pages } }
        : {}),
    });
    hits.sort(pageOrder(q.order, s.collator));
    orderOf.set(hits, q.order);
    return hits;
  };

  /** The order each sorted scan's hits are in. */
  const orderOf = new WeakMap<readonly ListPageRecord[], PageQuery["order"]>();
  /** The first `limit` hits; a cut is recorded, never silent (#1257). */
  const cutAt = (hits: readonly ListPageRecord[], limit: number, field: string): ScopeValue => {
    const last = hits[limit - 1];
    const order = orderOf.get(hits);
    recordScan(
      hits,
      hits.length > limit && last !== undefined && order !== undefined
        ? { order, last: pageSortKeyOf(order, last) }
        : null,
    );
    if (hits.length > limit) {
      const key = `${field}:${limit}:${hits.length}`;
      if (!truncated.has(key))
        truncated.set(key, { field, shown: limit, total: hits.length, limit });
    }
    for (const h of hits.slice(0, limit)) if (!listed.includes(h.id)) listed.push(h.id);
    return listValue(pageEntries(hits.slice(0, limit)));
  };

  const runQuery = (q: PageQuery, field: string): ScopeValue =>
    refersToProblem(q, field) ?? cutAt(queryHits(q), q.limit, field);

  /**
   * The slice of a paginated list this render shows. One paginated list
   * per page: a second one (another query or page size) is refused.
   */
  const paginate = (
    field: string,
    key: string,
    hits: readonly ListPageRecord[],
    eff: EffectivePagination,
  ): ScopeValue => {
    const fullKey = JSON.stringify([key, eff.perPage, eff.followUps]);
    if (paged !== null && paged.key !== fullKey) {
      return { kind: "failed", marker: `list-pagination-conflict:${field}` };
    }
    paged = {
      key: fullKey,
      field,
      perPage: eff.perPage,
      total: hits.length,
      pageCount: pageCountOf(hits.length, eff.perPage),
      followUps: eff.followUps,
    };
    recordScan(hits, "paged");
    const from = (requestedPage - 1) * eff.perPage;
    pagedListed = hits.slice(from, from + eff.perPage).map((h) => h.id);
    return listValue(pageEntries(hits.slice(from, from + eff.perPage)));
  };

  /** Hits of the term_pages source for `terms`. */
  const termPageHits = (terms: readonly string[]): ListPageRecord[] => {
    if (terms.length === 0) return [];
    const hits = scan(s.pageList, {
      variant,
      terms: { ids: terms, mode: "any" },
      ...(pageId !== null ? { exclude: pageId } : {}),
    }).sort(byTitle);
    orderOf.set(hits, "title_asc");
    return hits;
  };

  /**
   * The `pagination` source: one entry per page of the page's paginated
   * list (`number`, `link`, `is_current`, `is_prev`, `is_next`); empty
   * while everything fits on one page.
   */
  const pagerEntries = (): ScopeValue => {
    pagerShown = true;
    const known = opts.pagination?.pageCount ?? paged?.pageCount;
    if (known === undefined) {
      // The list renders later on this page: the caller renders again
      // with the page count (ListPaginationState.pagerEarly).
      pagerEarly = true;
      return EMPTY_LIST;
    }
    if (known <= 1) return EMPTY_LIST;
    const self = pageId === null ? null : parseLinkRef(`caelo:page/${pageId}`);
    const r = self !== null && resolver ? resolver.resolve(self) : null;
    const style = opts.pageUrlStyle;
    if (
      r === null ||
      style === undefined ||
      (r.status !== "resolved" && r.status !== "unpublished")
    ) {
      return { kind: "failed", marker: "list-context-unavailable:pagination" };
    }
    const entries: ScopeEntry[] = [];
    for (let n = 1; n <= known; n += 1) {
      const href = n === 1 ? r.url : pagedUrl(r.url, n, style);
      const pos = { index: n - 1, count: known, depth: 1 };
      const values: Record<string, ScopeValue> = {
        number: text(String(n)),
        link: linkValue({ href }, null),
        is_current: bool(n === requestedPage),
        is_prev: bool(n === requestedPage - 1),
        is_next: bool(n === requestedPage + 1),
        is_ancestor: bool(false),
      };
      entries.push({
        id: `page-${n}`,
        itemAttr: null,
        childrenKey: null,
        depth: 1,
        get: (key) => values[key] ?? positionValue(key, pos),
      });
    }
    return listValue(entries);
  };

  const byTitle = (a: ListPageRecord, b: ListPageRecord): number =>
    s.collator.compare(a.title, b.title) || compareIds(a.id, b.id);

  /**
   * #1754 — the overview page a breadcrumb trail leads through: of the
   * page's first term in `vocabularyIds` that has one in this build, the
   * term entry's own `landing_page`, else its nearest parent entry's. A
   * page in another language than the rendering page's never counts (the
   * home crumb's rule). Null when no term leads anywhere.
   */
  const termOverviewPage = (
    page: ListPageRecord,
    vocabularyIds: readonly string[],
  ): ListPageRecord | null => {
    const vocabularies = new Set(vocabularyIds);
    for (const term of page.terms) {
      const m = TERM_REF_RE.exec(term);
      const list = m?.[1] && vocabularies.has(m[1]) ? data.lists.get(m[1]) : undefined;
      if (!list || !m?.[2]) continue;
      const parents = s.parentsOf(list);
      const items = s.itemsOf(list);
      for (
        let itemId: string | null = m[2];
        itemId !== null;
        itemId = parents.get(itemId) ?? null
      ) {
        const key = `${list.id}/${itemId}`;
        const item = items.get(itemId)?.item;
        if (!item || overlay?.listHidden.has(key)) break;
        const translated = overlay?.listValues.get(key);
        // An overlay value a plugin set is wrapped with its origin (#1729).
        const raw = plainValue(
          translated?.has(TERM_OVERVIEW_FIELD)
            ? translated.get(TERM_OVERVIEW_FIELD)
            : item.values[TERM_OVERVIEW_FIELD],
        );
        const href = (raw as { href?: unknown } | undefined)?.href;
        const ref = typeof href === "string" ? parseLinkRef(href) : null;
        const target = ref?.kind === "page" ? data.pages.get(ref.pageId) : undefined;
        const shown = target ? inVariant(target) : undefined;
        if (shown?.inBuild && shown.id !== page.id && sameVariant(shown)) return shown;
      }
    }
    return null;
  };

  const systemSource = (
    name: SystemSourceName,
    terms: readonly string[],
    vocabularyIds: readonly string[] | null,
    field: string,
  ): ScopeValue => {
    switch (name) {
      case "breadcrumbs": {
        if (!current) return EMPTY_LIST;
        const via = vocabularyIds === null ? null : termOverviewPage(current, vocabularyIds);
        // #1598 — every crumb but the rendering page's own links its page,
        // so a page this build does not ship (a draft ancestor) is left
        // out, the rule of children and siblings. The walk still climbs
        // through it: the crumbs above it are still the page's ancestors,
        // in order. The BreadcrumbList JSON-LD names only pages with a
        // public URL, so it lists exactly these crumbs. A text-only crumb
        // instead would need a ListItem without a URL, which is valid only
        // in the last position, and would render `href=""` in every
        // template that links `{{link}}`. The rendering page is always in
        // the build that renders it (the editor preview also renders drafts).
        let seen = new Set<string>();
        const walk = (start: ListPageRecord, walked: Set<string>): ListPageRecord[] => {
          const out: ListPageRecord[] = [];
          let p: ListPageRecord | undefined = start;
          while (p && !walked.has(p.id)) {
            if (p === current || p.inBuild) out.unshift(p);
            walked.add(p.id);
            p = p.parentId === null ? undefined : data.pages.get(p.parentId);
          }
          return out;
        };
        let chain = walk(current, seen);
        // #1754 — given a vocabulary, the trail leads through the overview
        // page of the page's term (a curated topic page) when the page tree
        // does not already: Home → … → Topic → Article. The overview page's
        // own place in the tree gives the crumbs above it, and only those
        // count as walked: the page's own ancestors (a home page above it,
        // say) are no longer in the trail.
        if (via !== null && !seen.has(via.id)) {
          const walked = new Set<string>([current.id]);
          chain = [...walk(via, walked), current];
          seen = walked;
        }
        // The home page is no parent in the tree, yet every trail starts
        // there; its short name is the "Start" crumb, translated with it.
        const home = homeOfVariant();
        if (home?.inBuild && !seen.has(home.id)) chain.unshift(home);
        trail = chain.map((pg) => pg.id);
        const last = chain.length - 1;
        return listValue(pageEntries(chain, (_pg, index) => index < last));
      }
      case "children": {
        if (!current) return EMPTY_LIST;
        return listValue(
          pageEntries(
            shownWhole(scan(s.pageList, { variant: null, parent: current.id }).sort(byTitle)),
          ),
        );
      }
      case "siblings": {
        if (!current) return EMPTY_LIST;
        return listValue(
          pageEntries(
            shownWhole(scan(s.pageList, { variant: null, parent: current.parentId }).sort(byTitle)),
          ),
        );
      }
      case "page_terms": {
        if (!current) return EMPTY_LIST;
        const ids = vocabularyIds === null ? null : new Set(vocabularyIds);
        return termEntries(
          current.terms.filter((t) => ids === null || ids.has(TERM_REF_RE.exec(t)?.[1] ?? "")),
          field,
        );
      }
      case "term_pages":
        return cutAt(termPageHits(terms), LIST_QUERY_MAX_LIMIT, field);
      case "pagination":
        return pagerEntries();
    }
  };

  const pluginEntries = (name: string): ScopeValue => {
    // #1880 — the page shows the source: its point's reads count for it,
    // and in a language a list-resolve plugin answers for, so do its reads
    // of the source's translations.
    reads.key(readKey.listSource(name));
    if (overlay) reads.key(readKey.overlayUnit(`source/${name}`));
    const entries = opts.pluginSources?.[name];
    if (entries === undefined) {
      const owner = s.dormant[name] ?? "unknown";
      return { kind: "failed", marker: `list-source-unavailable:${name} plugin=${owner}` };
    }
    return listValue(
      entries.map((e, index) => {
        const pos = { index, count: entries.length, depth: 1 };
        return {
          id: e.id,
          itemAttr: null,
          childrenKey: null,
          depth: 1,
          get: (key: string): ScopeValue | undefined => {
            // #1729 — the entry's id is the plugin's too: `href="{{id}}"` holds it to the link rule.
            if (key === "id") {
              return text(e.id, {
                plugin: e.plugin ?? "unknown",
                point: name,
                address: "id",
                type: "text",
              });
            }
            if (Object.hasOwn(e.values, key)) {
              // #1729 — a value the plugin host refused stays raw and fails.
              const refused = refusedPluginValueMarker(e.values[key]);
              if (refused !== null) return { kind: "failed", marker: refused };
              // Epic #1893 — a value checked as a date is a date here too,
              // so `{{submitted_at.formatted}}` reads the site's date format.
              const owned = pluginValueOf(e.values[key]);
              if (owned?.origin.type === "date") {
                return dateValue(
                  typeof owned.value === "string" ? owned.value : "",
                  valueEnv,
                  owned.origin,
                );
              }
              return untypedValue(e.values[key]) ?? EMPTY_TEXT;
            }
            return positionValue(key, pos);
          },
        };
      }),
    );
  };

  /** Generated entries of a source node (`{{#items}}`). */
  const sourceItems = (
    source: SourceDef,
    item: ListItem,
    node: NodeDef,
    field: string,
  ): ScopeValue => {
    switch (source.kind) {
      case "query": {
        const q = mergeQuerySource(source, item.query, field, `${item.id}.query`);
        return "marker" in q
          ? { kind: "failed", marker: q.marker, detail: q.detail }
          : runQuery(q, field);
      }
      case "system": {
        const termFields = node.fields.filter((f) => f.type === "term");
        const terms = termFields.flatMap((f) => {
          const v = plainValue(item.values[f.name]);
          return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
        });
        const vocabSlugs = termFields.map((f) => (f.type === "term" ? f.list : ""));
        for (const slug of vocabSlugs) reads.key(readKey.listSlug(slug));
        const vocabIds =
          vocabSlugs.length === 0
            ? null
            : [...raw.lists.values()].filter((l) => vocabSlugs.includes(l.slug)).map((l) => l.id);
        for (const id of vocabIds ?? []) reads.key(readKey.list(id));
        return systemSource(source.name, terms, vocabIds, field);
      }
      case "plugin":
        return pluginEntries(source.name);
    }
  };

  const fromValue = (v: ScopeValue): ListFieldResolution =>
    v.kind === "failed"
      ? { ok: false, marker: v.marker, ...(v.detail !== undefined ? { detail: v.detail } : {}) }
      : { ok: true, entries: v.kind === "list" ? v.entries : [] };

  /**
   * A paginated source field (#1257): a query, or the term_pages system
   * source. The page size replaces the query's `limit`; the placement
   * value may carry `paginate` overrides next to its knobs.
   */
  const resolvePaginated = (
    field: ListFieldSpec,
    settings: ListPaginationSettings,
    value: unknown,
  ): ListFieldResolution => {
    const { paginate: overrides, rest } = splitPaginationValue(value);
    const valid = listPaginationSchema.safeParse(settings);
    const eff = valid.success ? effectivePagination(valid.data, overrides) : null;
    if (eff === null) return { ok: false, marker: `list-malformed:${field.name}[paginate]` };
    const source = field.source;
    if (source?.kind === "query") {
      const q = mergeQuerySource(
        { ...source, defaults: { ...source.defaults, limit: eff.perPage } },
        rest,
        field.name,
        "query",
        true,
      );
      if ("marker" in q) return { ok: false, marker: q.marker, detail: q.detail };
      const bad = refersToProblem(q, field.name);
      if (bad !== null) return fromValue(bad);
      const key = JSON.stringify(["query", { ...q, limit: null }]);
      return fromValue(paginate(field.name, key, queryHits(q), eff));
    }
    if (source?.kind === "system" && source.name === "term_pages") {
      const terms = (rest as { terms?: unknown } | undefined)?.terms;
      const list = Array.isArray(terms)
        ? terms.filter((t): t is string => typeof t === "string")
        : [];
      const key = JSON.stringify(["term_pages", [...list].sort()]);
      return fromValue(paginate(field.name, key, termPageHits(list), eff));
    }
    return { ok: false, marker: `list-malformed:${field.name}[paginate]` };
  };

  const resolveField = (
    field: ListFieldSpec,
    value: unknown,
    holder: ListHolder,
  ): ListFieldResolution => {
    const bind = field.bind ?? "local";
    if (bind === "source" && field.paginate !== undefined) {
      return resolvePaginated(field, field.paginate, value);
    }
    if (bind === "source") {
      const source = field.source;
      if (!source) return { ok: false, marker: `list-malformed:${field.name}[source]` };
      switch (source.kind) {
        case "query": {
          const q = mergeQuerySource(source, value, field.name, "query");
          return "marker" in q
            ? { ok: false, marker: q.marker, detail: q.detail }
            : fromValue(runQuery(q, field.name));
        }
        case "system": {
          const overrides = (value ?? {}) as { terms?: unknown };
          const terms = Array.isArray(overrides.terms)
            ? overrides.terms.filter((t): t is string => typeof t === "string")
            : [];
          const vocab = field.list === undefined ? null : parseListRef(field.list);
          return fromValue(
            systemSource(source.name, terms, vocab === null ? null : [vocab], field.name),
          );
        }
        case "plugin":
          return fromValue(pluginEntries(source.name));
      }
    }
    const typeRow = data.listTypes.get(field.listType);
    if (!typeRow) return { ok: false, marker: `list-type-missing:${field.listType}` };
    const type = typeRow.def;
    if (bind === "shared") {
      const raw = field.list ?? (typeof value === "string" ? value : undefined) ?? field.default;
      if (raw === undefined || raw === null || raw === "") {
        return { ok: false, marker: `list-unbound:${field.name}` };
      }
      const listId = typeof raw === "string" ? parseListRef(raw) : null;
      if (listId === null) return { ok: false, marker: `list-malformed:${field.name}[list]` };
      const list = data.lists.get(listId);
      if (!list) return { ok: false, marker: `list-missing:${listId}` };
      if (list.typeSlug !== field.listType) {
        return { ok: false, marker: `list-malformed:${field.name}[listType]` };
      }
      const checked = checkTree(type, list.items, field.name);
      if (!checked.ok) return checked;
      return {
        ok: true,
        entries: entriesOf(checked.items, sharedTree(list, type, field.name, false), 1),
      };
    }
    const given = value === undefined || value === null ? field.default : value;
    // #1729 (§4.5) — entries a plugin handed the placement (a content
    // variant) are checked here, where their list type is known.
    const fromPlugin = pluginLocalListOf(given);
    const raw = fromPlugin ? fromPlugin.entries : given;
    if (raw === undefined || raw === null) return { ok: true, entries: [] };
    const tree = checkTree(type, raw, field.name);
    if (!tree.ok && fromPlugin) {
      const { plugin, address } = fromPlugin.owner;
      return {
        ok: false,
        marker: pluginValueRefusedMarker(plugin, "content-variants", address, "list-shape"),
      };
    }
    if (!tree.ok) return tree;
    const checked = fromPlugin
      ? { ok: true as const, items: checkPluginListEntries(type, tree.items, fromPlugin.owner) }
      : tree;
    const ci = holder.contentInstanceId;
    // #1880 — a content's local list in a language a list-resolve plugin
    // answers for: what it reads of the content's translations counts for
    // the page.
    if (ci !== null && overlay) reads.key(readKey.overlayUnit(`instance/${ci}`));
    const local: TreeCtx = {
      type,
      field: field.name,
      attrPrefix: ci === null ? `local/${field.name}/` : `instance/${ci}/${field.name}/`,
      overlayValues: (itemId) =>
        ci === null ? undefined : overlay?.instanceValues.get(`${ci}/${field.name}/${itemId}`),
      hidden: (itemId) =>
        ci !== null && (overlay?.instanceHidden.has(`${ci}/${field.name}/${itemId}`) ?? false),
      checkOverlay: (item, f, v) => {
        const address = `instance/${ci}/${field.name}/item/${item.id}/${f.name}`;
        const problem = overlayValueProblem(f, v, address);
        if (problem && variant !== null && !pageIssues.some((i) => i.address === address)) {
          pageIssues.push({ variant, address, reason: problem });
        }
        if (problem !== null) return undefined;
        return {
          value: overlay ? pluginOverlayValue(overlay, f, v, address, item.values[f.name]) : v,
        };
      },
      termLink: false,
    };
    if (ci !== null && overlay) {
      // Instance overlay addresses naming an entry or field this list
      // does not have can only be found here, where the stored entries
      // are known.
      const ids = new Set<string>();
      const fieldsByItem = new Map<string, NodeDef>();
      const go = (items: readonly ListItem[]): void => {
        for (const it of items) {
          ids.add(it.id);
          fieldsByItem.set(it.id, type.nodes[it.node] as NodeDef);
          if (it.children) go(it.children);
        }
      };
      go(checked.items);
      const prefix = `${ci}/${field.name}/`;
      for (const [key, values] of overlay.instanceValues) {
        if (!key.startsWith(prefix) || variant === null) continue;
        const itemId = key.slice(prefix.length);
        const node = fieldsByItem.get(itemId);
        for (const f of values.keys()) {
          const address = `instance/${ci}/${field.name}/item/${itemId}/${f}`;
          if (!node?.fields.some((x) => x.name === f)) {
            if (!pageIssues.some((i) => i.address === address)) {
              pageIssues.push({
                variant,
                address,
                reason: node ? "the entry's node declares no such field" : "no such list entry",
              });
            }
          }
        }
      }
    }
    return { ok: true, entries: entriesOf(checked.items, local, 1) };
  };

  let siteTextMemo: ScopeValue | undefined;
  /** `{{site_text.<key>}}` — see {@link ListPageContext.siteTextScope}. */
  const siteTextScope = (): ScopeValue => {
    if (siteTextMemo !== undefined) return siteTextMemo;
    const byKey = new Map<string, { list: LoadedList; item: ListItem }[]>();
    // #1878 — every site-texts list: a list of that type added later reaches the page.
    reads.key(readKey.listsOfType(SITE_TEXTS_LIST_TYPE));
    for (const list of raw.lists.values()) {
      if (list.typeSlug !== SITE_TEXTS_LIST_TYPE) continue;
      reads.key(readKey.list(list.id));
      for (const item of list.items) {
        if (overlay?.listHidden.has(`${list.id}/${item.id}`)) continue;
        const key = item.values.key;
        if (typeof key !== "string") continue;
        byKey.set(key, [...(byKey.get(key) ?? []), { list, item }]);
      }
    }
    const memo = new Map<string, ScopeValue>();
    siteTextMemo = {
      kind: "record",
      text: null,
      present: true,
      get(key) {
        const hit = memo.get(key);
        if (hit) return hit;
        const found = byKey.get(key) ?? [];
        let v: ScopeValue;
        if (found.length === 0) v = { kind: "failed", marker: `site-text-missing:${key}` };
        else if (found.length > 1) v = { kind: "failed", marker: `site-text-duplicate:${key}` };
        else {
          const { list, item } = found[0] as { list: LoadedList; item: ListItem };
          const translated = overlay?.listValues.get(`${list.id}/${item.id}`)?.get("text");
          const stored = translated ?? item.values.text;
          const refused = refusedPluginValueMarker(stored);
          // #1729 — a plugin's translation keeps its origin, so the engine
          // checks it where `{{site_text.<key>}}` lands.
          const owned = pluginValueOf(stored);
          const raw = owned ? owned.value : stored;
          v =
            refused !== null
              ? { kind: "failed", marker: refused }
              : typeof raw === "string"
                ? text(raw, owned?.origin)
                : { kind: "failed", marker: `site-text-missing:${key}` };
        }
        memo.set(key, v);
        return v;
      },
    };
    return siteTextMemo;
  };

  let pageScopeMemo: ScopeValue | null | undefined;
  return {
    pageId,
    resolveField,
    siteTextScope,
    linkScope: (link, plugin) => linkValue(link, data, plugin),
    breadcrumbTrail: () => trail,
    listedPages: () => pagedListed ?? listed,
    pagePropertyType: (name) => (current === null ? null : propertyTypeOf(current, name)),
    pageScope: () => {
      if (pageScopeMemo === undefined) {
        if (current === null) pageScopeMemo = null;
        else {
          const get = pageValue(current);
          pageScopeMemo = { kind: "record", text: null, present: true, get };
        }
      }
      return pageScopeMemo;
    },
    pluginSource: (name) => {
      if (opts.pluginSources?.[name] === undefined && s.dormant[name] === undefined) return null;
      return fromValue(pluginEntries(name));
    },
    sourceRegion: (name) =>
      opts.pluginSources?.[name] === undefined ? null : (opts.sourceRegions?.(name) ?? null),
    overlayIssues: () => [...renderIssues, ...pageIssues],
    pagination: () =>
      paged === null
        ? null
        : {
            field: paged.field,
            perPage: paged.perPage,
            total: paged.total,
            pageCount: paged.pageCount,
            page: requestedPage,
            followUps: paged.followUps,
            pagerShown,
            pagerEarly,
          },
    truncatedLists: () => [...truncated.values()],
  };
}

function normaliseUrl(url: string): string {
  const cut = url.split(/[?#]/, 1)[0] ?? url;
  return cut.length > 1 && cut.endsWith("/") ? cut.slice(0, -1) : cut;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * #1878 — what of `p` the order `order` sorts by (the build record keeps the
 * last page a cut list showed, to tell whether a changed page moves in).
 */
export function pageSortKeyOf(order: PageQuery["order"], p: ListPageRecord): PageSortKey {
  const prop = order.startsWith("prop_") ? order.slice(order.indexOf(":") + 1) : null;
  return {
    id: p.id,
    f: p.firstPublishedAt,
    u: p.updatedAt,
    t: p.title,
    ...(prop !== null ? { p: p.properties[prop] ?? null } : {}),
  };
}

/**
 * #1878 — whether `p` sorts before the page with sort key `last` under
 * `order` (the resolver's own order, so the planner and the render agree).
 */
export function sortsBefore(
  order: PageQuery["order"],
  last: PageSortKey,
  p: ListPageRecord,
  collator: Intl.Collator,
): boolean {
  const prop = order.startsWith("prop_") ? order.slice(order.indexOf(":") + 1) : null;
  const lastRecord = {
    id: last.id,
    firstPublishedAt: last.f,
    updatedAt: last.u,
    title: last.t,
    properties: prop !== null ? { [prop]: last.p } : {},
  } as unknown as ListPageRecord;
  return pageOrder(order, collator)(p, lastRecord) < 0;
}

/** Sort order of a query. Pages without the sort key sort last; ties break by id (deterministic). */
function pageOrder(
  order: PageQuery["order"],
  collator: Intl.Collator,
): (a: ListPageRecord, b: ListPageRecord) => number {
  const nullsLast = <T>(
    a: T | null | undefined,
    b: T | null | undefined,
    cmp: (x: T, y: T) => number,
  ): number => {
    const an = a === null || a === undefined;
    const bn = b === null || b === undefined;
    if (an || bn) return an === bn ? 0 : an ? 1 : -1;
    return cmp(a as T, b as T);
  };
  const cmpValue = (x: unknown, y: unknown): number => {
    if (typeof x === "number" && typeof y === "number") return x - y;
    return collator.compare(String(x), String(y));
  };
  switch (order) {
    case "published_desc":
      return (a, b) =>
        nullsLast(a.firstPublishedAt, b.firstPublishedAt, (x, y) => compareIds(y, x)) ||
        compareIds(b.updatedAt, a.updatedAt) ||
        compareIds(a.id, b.id);
    case "published_asc":
      return (a, b) =>
        nullsLast(a.firstPublishedAt, b.firstPublishedAt, compareIds) ||
        compareIds(a.updatedAt, b.updatedAt) ||
        compareIds(a.id, b.id);
    case "title_asc":
      return (a, b) => collator.compare(a.title, b.title) || compareIds(a.id, b.id);
    default: {
      const desc = order.startsWith("prop_desc:");
      const prop = order.slice(order.indexOf(":") + 1);
      return (a, b) =>
        nullsLast(a.properties[prop], b.properties[prop], (x, y) =>
          desc ? cmpValue(y, x) : cmpValue(x, y),
        ) || compareIds(a.id, b.id);
    }
  }
}

/** Every embedded module a set of shared lists references (`module` fields), for batch loading. */
export function collectListModuleRefs(
  data: Pick<ListRenderData, "lists" | "listTypes">,
): { moduleId: string; contentInstanceId: string }[] {
  const out: { moduleId: string; contentInstanceId: string }[] = [];
  for (const list of data.lists.values()) {
    const type = data.listTypes.get(list.typeSlug)?.def;
    if (!type) continue;
    const go = (items: readonly ListItem[]): void => {
      for (const it of items) {
        for (const f of type.nodes[it.node]?.fields ?? []) {
          if (f.type !== "module") continue;
          const v = it.values[f.name] as
            | { moduleId?: unknown; contentInstanceId?: unknown }
            | undefined;
          if (typeof v?.moduleId === "string" && typeof v.contentInstanceId === "string") {
            out.push({ moduleId: v.moduleId, contentInstanceId: v.contentInstanceId });
          }
        }
        if (it.children) go(it.children);
      }
    };
    go(list.items);
  }
  return out;
}
