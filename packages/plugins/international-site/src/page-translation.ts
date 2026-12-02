// SPDX-License-Identifier: MPL-2.0

/**
 * #397 — one context-aware translation pass for a variant page, split at
 * the model call (#741).
 *
 * The whole page goes to the model in ONE call (never sentence by
 * sentence); the structural lock is validated post-hoc; the result lands
 * on the DRAFT variant. #591 — the meta description (og:description) is
 * translated in the same call; writing it back follows core's fill-once
 * rule.
 *
 * Why the split: on the Power-MCP the calling agent does the AI work on
 * its own subscription. {@link preparePageTranslation} computes
 * everything up to the prompt; the install path sends it to `ctx.ai`, a
 * delegated call hands it out as a work item. Either way the answer
 * passes through the same {@link parsePageTranslationAnswer} and
 * {@link writePageTranslation}, so an agent's answer meets exactly the
 * contract the install's own model is held to.
 */

import {
  type ListTypeDef,
  type PageTypeDef,
  type PluginAdminQuery,
  type PluginAi,
  segmentMarkup,
} from "@caelo-cms/plugin-sdk";
import { applyStrings, type ChromeField, translatableStrings } from "./chrome.js";
import {
  contentRef,
  type FieldWrite,
  type FieldWriteRow,
  fieldStateOf,
  loadFieldWrites,
  propRef,
  recordFieldWrites,
  settleFieldWrites,
  sourceChangedSince,
  valueDigest,
} from "./field-writes.js";
import type { LocaleRow, PageVariantRow } from "./index.js";
import { isTranslatableField } from "./list-translation.js";
import { translationGlossary } from "./neutral-terms.js";
import {
  decodeAnswers,
  existingTranslation,
  type OfferedString,
  type SegmentedStrings,
  segmentStrings,
} from "./segment-strings.js";
import { basisOf, stableJson } from "./stable-json.js";
import { chunked } from "./store-reads.js";
import {
  alignSlots,
  buildFullTranslationPrompt,
  buildSlotIndex,
  buildUpdateTranslationPrompt,
  type ContentSlot,
  type GlossaryEntry,
  type SlotAlignment,
  type SlotTarget,
  slotKeyOf,
  stripJsonFence,
  type TranslationResultPayload,
  validateHeadTexts,
  validateMetaDescription,
  validateStructuralLock,
  variantSlotsBySource,
} from "./translation.js";
import {
  HEAD_TEXT_KEYS,
  type HeadTexts,
  type TranslationContract,
  toTranslationPayload,
  translationAnswerSchema,
  translationContractOf,
  translationJsonSchema,
} from "./translation-contract.js";

/** Ids of one bulk read: what `anyOf` and `rendered_on_many` take at most. */
const READ_BATCH = 1000;

/** What a page translation needs from the plugin. */
export interface TranslationDeps {
  readonly q: PluginAdminQuery;
  readonly cms: { call: <O>(opName: string, input: unknown) => Promise<O> };
  /** Fresh locale registry (code → row). */
  readonly locales: ReadonlyMap<string, LocaleRow>;
}

export interface GlossaryRow {
  id: string;
  term: string;
  locale_code: string;
  translation: string;
  context: string | null;
}

export interface StyleGuideRow {
  id: string;
  locale_code: string;
  body: string;
}

/**
 * What happened to the variant's meta description (#591): core's
 * fill-once verdict (`pages_seo.apply_translation`), or `untranslated`
 * when the source has none or an update pass left it unchanged.
 */
export type TranslatedSeoOutcome = "filled" | "unchanged" | "marked_stale" | "untranslated";

/** Told to the AI when a live variant's SEO was kept, not overwritten. */
export const SEO_STALE_NEXT_STEP =
  "The variant is live and already had a meta description, so the new translation did not overwrite it (SEO fill-once rule). It is now flagged as stale SEO. If the operator wants the translated description, re-optimize it explicitly with bulk_optimize_seo (page-seo skill).";

/** The next step a written translation leaves the AI, or undefined. */
export function outcomeNextStep(o: PageTranslationOutcome): string | undefined {
  return o.seo === "marked_stale" ? SEO_STALE_NEXT_STEP : undefined;
}

/** Everything one page translation is built from, up to the prompt. */
export interface PreparedPageTranslation {
  readonly variantPageId: string;
  readonly variantRowId: string;
  readonly sourceLocale: LocaleRow;
  readonly targetLocale: LocaleRow;
  readonly mode: "full" | "update";
  readonly prompt: { readonly system: string; readonly user: string };
  readonly sourceTitle: string;
  readonly variantTitle: string;
  readonly sourceShortTitle: string;
  readonly variantShortTitle: string;
  readonly sourceMetaDescription: string;
  readonly variantMetaDescription: string;
  /** #1752 — the pages' own SEO title, og:title and og:description ("" = none). */
  readonly sourceHeadTexts: HeadTexts;
  readonly variantHeadTexts: HeadTexts;
  readonly sourceSlots: readonly ContentSlot[];
  readonly variantSlots: readonly ContentSlot[];
  /** Per slot key: what the write merges into (see {@link SlotBase}). */
  readonly sourceBases: ReadonlyMap<string, SlotBase>;
  readonly variantBases: ReadonlyMap<string, SlotBase>;
  readonly alignment: readonly SlotAlignment[];
  readonly glossary: readonly GlossaryEntry[];
  readonly styleGuide: string | null;
  /**
   * #1819 — the source slots as the translator sees them (same order and
   * ids as `sourceSlots`): own versions left out, rich texts as their
   * segments. The answer contract is built from these.
   */
  readonly offeredSlots: readonly ContentSlot[];
  /** Per source slot key: how its answer becomes values again. */
  readonly slotSegments: ReadonlyMap<string, SegmentedStrings>;
  /** The source page's translatable property texts (the fingerprint's). */
  readonly sourceProperties: Readonly<Record<string, string>>;
  /** The variant's own properties as stored now. */
  readonly variantProperties: Readonly<Record<string, unknown>>;
  /** The properties as the translator sees them, and how their answer decodes. */
  readonly propertySegments: SegmentedStrings;
  /** Fields of the language page kept as own versions (ledger keys, ./field-writes.ts). */
  readonly ownFields: ReadonlySet<string>;
  /** Fields handed back to the translator by `resumeAutomatic`. */
  readonly resumedFields: ReadonlySet<string>;
}

/** What a written translation did. */
export interface PageTranslationOutcome {
  mode: "full" | "update";
  slotsApplied: number;
  titleApplied: boolean;
  /** #1819 — page properties written into the language page. */
  propertiesApplied: number;
  /** #1819 — fields kept as the page's own versions (not translated). */
  ownVersionsKept: number;
  /** #1821 review — fields set on the page while the translation ran: kept as its own. */
  changedMeanwhile?: string[];
  seo: TranslatedSeoOutcome;
}

/** A module field as `page_module_content.list_for_page` returns it. */
interface PageField extends ChromeField {
  readonly default?: unknown;
}

/** One piece of a page's content as core reads it: a placement or nested content. */
interface ContentRead {
  readonly moduleSlug: string;
  readonly values: Record<string, unknown>;
  readonly fields: readonly PageField[];
}

interface PlacementRead extends ContentRead {
  readonly blockName: string;
  readonly position: number;
  readonly contentInstanceId: string;
  readonly nested: readonly (ContentRead & {
    readonly path: string;
    readonly contentInstanceId: string;
  })[];
}

/**
 * What the write needs of one slot beyond its text: the stored values
 * the translation merges into, the fields (for defaults), and the
 * instance that holds them.
 */
export interface SlotBase {
  readonly values: Readonly<Record<string, unknown>>;
  readonly fields: readonly PageField[];
  readonly contentInstanceId: string;
}

/** A page's content as translation slots, with the bases to write them back. */
export interface PageSlots {
  readonly slots: ContentSlot[];
  readonly bases: Map<string, SlotBase>;
  /** #1819 — per slot key, the paths that hold rich text. */
  readonly rich: Map<string, Set<string>>;
}

/**
 * The values that render: stored values, and the default of every field
 * the content stores no value for. The module extractor turns literal
 * copy (button labels, form labels, menu entries) into such defaults —
 * text a reader of the stored values alone never sees, so it would stay
 * in the source language.
 */
export function effectiveValues(
  fields: readonly PageField[],
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  for (const f of fields) {
    if (out[f.name] === undefined && f.default !== undefined) {
      out[f.name] = structuredClone(f.default);
    }
  }
  return out;
}

/**
 * The translatable strings of one piece of content, as a slot's path →
 * text, and which of those paths hold rich text (#1819: offered to the
 * translator by their segments).
 */
function slotTexts(
  content: ContentRead,
  listTypes: ReadonlyMap<string, ListTypeDef>,
): { values: Record<string, unknown>; rich: Set<string> } {
  const strings = translatableStrings(
    content.fields,
    effectiveValues(content.fields, content.values),
    // A page's own local lists belong to its translation: list-resolve
    // translates by address only the instances a default-language page
    // shares with other languages (./list-translation-ops.ts).
    { listTypes, includeLists: true },
  );
  const out: Record<string, unknown> = Object.fromEntries(strings.map((t) => [t.path, t.text]));
  // A stored string under a name the module declares no field for (a
  // module authored before field schemas) is offered as text, as it
  // always was; the declared fields say which values are NOT text.
  const declared = new Set(content.fields.map((f) => f.name));
  for (const [k, v] of Object.entries(content.values)) {
    if (!declared.has(k) && typeof v === "string" && v.trim().length > 0) out[k] = v;
  }
  return { values: out, rich: new Set(strings.filter((t) => t.richtext).map((t) => t.path)) };
}

/**
 * Every slot of a page — each placement and each nested content inside
 * it — with the path → text record the translator sees.
 */
export function pageSlotsOf(
  placements: readonly PlacementRead[],
  listTypes: ReadonlyMap<string, ListTypeDef>,
): PageSlots {
  const slots: ContentSlot[] = [];
  const bases = new Map<string, SlotBase>();
  const rich = new Map<string, Set<string>>();
  for (const p of placements) {
    const texts = slotTexts(p, listTypes);
    const slot: ContentSlot = {
      blockName: p.blockName,
      position: p.position,
      moduleSlug: p.moduleSlug,
      values: texts.values,
    };
    slots.push(slot);
    bases.set(slotKeyOf(slot), {
      values: p.values,
      fields: p.fields,
      contentInstanceId: p.contentInstanceId,
    });
    rich.set(slotKeyOf(slot), texts.rich);
    for (const n of p.nested) {
      const nestedTexts = slotTexts(n, listTypes);
      const nested: ContentSlot = {
        blockName: p.blockName,
        position: p.position,
        nestedPath: n.path,
        moduleSlug: n.moduleSlug,
        values: nestedTexts.values,
      };
      slots.push(nested);
      bases.set(slotKeyOf(nested), {
        values: n.values,
        fields: n.fields,
        contentInstanceId: n.contentInstanceId,
      });
      rich.set(slotKeyOf(nested), nestedTexts.rich);
    }
  }
  return { slots, bases, rich };
}

async function loadPageSlots(
  deps: Pick<TranslationDeps, "cms">,
  pageId: string,
  listTypes: ReadonlyMap<string, ListTypeDef>,
): Promise<PageSlots> {
  const r = await deps.cms.call<{ placements: PlacementRead[] }>(
    "page_module_content.list_for_page",
    { pageId },
  );
  return pageSlotsOf(r.placements, listTypes);
}

async function loadListTypes(
  deps: Pick<TranslationDeps, "cms">,
): Promise<Map<string, ListTypeDef>> {
  const r = await deps.cms.call<{ listTypes: { slug: string; definition: ListTypeDef }[] }>(
    "list_types.list",
    {},
  );
  return new Map(r.listTypes.map((t) => [t.slug, t.definition]));
}

/**
 * The values to write for one slot: the variant's stored values with the
 * translated strings applied. A field the variant stores no value for
 * starts from its default (that is the text the visitor saw). A list
 * field takes the SOURCE's entries — the structure is the source's, the
 * translation only supplies the language — keeping the variant's text of
 * every entry it already has, so an update pass that re-translates one
 * entry leaves the others as they were.
 */
export function translatedValues(
  variant: SlotBase,
  source: SlotBase,
  strings: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const base: Record<string, unknown> = structuredClone({ ...variant.values });
  const sourceValues = effectiveValues(source.fields, source.values);
  const variantValues = effectiveValues(variant.fields, variant.values);
  const touched = new Set(Object.keys(strings).map((p) => p.split("[")[0] as string));
  for (const field of touched) {
    const def = variant.fields.find((f) => f.name === field);
    if (def?.kind === "list") {
      base[field] = keepEntryTexts(sourceValues[field], variantValues[field]);
    } else if (base[field] === undefined) {
      base[field] = structuredClone(variantValues[field]);
    }
  }
  return applyStrings(base, strings);
}

interface Entry {
  id?: unknown;
  values?: Record<string, unknown>;
  children?: unknown;
}

/** `source` list entries with the string values of same-id `variant` entries. */
function keepEntryTexts(source: unknown, variant: unknown): unknown {
  const textsById = new Map<string, Record<string, unknown>>();
  const collect = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const raw of items as Entry[]) {
      if (raw && typeof raw.id === "string" && raw.values) textsById.set(raw.id, raw.values);
      collect(raw?.children);
    }
  };
  collect(variant);
  const out = structuredClone(source);
  const apply = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const raw of items as Entry[]) {
      const own = raw && typeof raw.id === "string" ? textsById.get(raw.id) : undefined;
      if (own && raw.values) {
        for (const [k, v] of Object.entries(own)) {
          if (typeof v === "string" && typeof raw.values[k] === "string") raw.values[k] = v;
        }
      }
      apply(raw?.children);
    }
  };
  apply(out);
  return out;
}

/**
 * #1752 — a page's own SEO texts: the meta description and the head texts
 * (SEO title, og:title, og:description); "" for each the page has none of.
 */
async function loadSeoTexts(
  deps: Pick<TranslationDeps, "cms">,
  pageId: string,
): Promise<{ readonly metaDescription: string; readonly head: HeadTexts }> {
  const r = await deps.cms.call<{
    seo: {
      metaDescription: string;
      seoTitle?: string;
      ogTitle?: string;
      ogDescription?: string;
    } | null;
  }>("pages_seo.get", { pageId });
  return {
    metaDescription: r.seo?.metaDescription ?? "",
    head: {
      seoTitle: r.seo?.seoTitle ?? "",
      ogTitle: r.seo?.ogTitle ?? "",
      ogDescription: r.seo?.ogDescription ?? "",
    },
  };
}

/**
 * The head texts a fingerprint names: only those the page has, so a page
 * without any fingerprints exactly as before #1752 (no variant turns stale
 * by the upgrade alone).
 */
function headTextsBasis(head: HeadTexts | undefined): Partial<HeadTexts> {
  const out: Partial<Record<keyof HeadTexts, string>> = {};
  for (const k of HEAD_TEXT_KEYS) if (head && head[k].length > 0) out[k] = head[k];
  return out;
}

/**
 * #1267 — the source content a page translation is made from. A variant's
 * `source_hash` is its fingerprint at the moment the variant became up to
 * date, so whether the source changed since is decided from the content
 * alone: a rebuild of translation staleness (a fresh activation, a cursor
 * behind the journal's horizon) flags exactly the variants whose source
 * differs, not every one.
 */
export interface PageSource {
  readonly title: string;
  readonly shortTitle: string;
  readonly metaDescription: string;
  /** #1752 — its own SEO title, og:title, og:description; none when omitted. */
  readonly headTexts?: HeadTexts;
  readonly slots: readonly ContentSlot[];
  /**
   * #1819 — its translatable page property texts by name (text and rich
   * text properties its type translates, with a value); none when omitted.
   */
  readonly properties?: Readonly<Record<string, string>>;
}

/**
 * Fingerprint of a page's translatable source content ({@link PageSource}).
 * Properties count only when the page has translatable ones, so a page
 * without fingerprints exactly as before #1819.
 */
export function pageSourceFingerprint(src: PageSource): Promise<string> {
  const properties = src.properties ?? {};
  return basisOf({
    kind: "page-source",
    title: src.title,
    shortTitle: src.shortTitle,
    metaDescription: src.metaDescription,
    ...headTextsBasis(src.headTexts),
    slots: src.slots,
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
  });
}

/** Page fields a page translation reads (`pages.list`). */
interface PageRead {
  readonly id: string;
  readonly title: string;
  readonly shortTitle: string;
  readonly pageType?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

/**
 * #1819 — the page properties a translation covers: the text and rich
 * text properties the page's type translates (the `translate` attribute,
 * as for list fields) that hold a text. A language version holds its own
 * copy of each (create_variant copies them); the translation writes it.
 *
 * @returns the texts by name and which of them are rich text.
 */
export function translatableProperties(
  pageType: PageTypeDef | undefined,
  properties: Readonly<Record<string, unknown>> | undefined,
): { readonly texts: Record<string, string>; readonly rich: Set<string> } {
  const texts: Record<string, string> = {};
  const rich = new Set<string>();
  for (const f of pageType?.properties ?? []) {
    const v = properties?.[f.name];
    if (!isTranslatableField(f) || typeof v !== "string" || v.trim() === "") continue;
    texts[f.name] = v;
    if (f.type === "richtext") rich.add(f.name);
  }
  return { texts, rich };
}

/** The site's page types by slug (`page_types.list` returns each definition on the row). */
export async function loadPageTypes(
  deps: Pick<TranslationDeps, "cms">,
): Promise<Map<string, PageTypeDef>> {
  const r = await deps.cms.call<{ pageTypes: PageTypeDef[] }>("page_types.list", {});
  return new Map(r.pageTypes.map((t) => [t.slug, t]));
}

/**
 * #1819 — whether a variant translated before page properties joined the
 * page translation still shows a source property untranslated: one it
 * lacks, or one that equals the source's, with no translation stored the
 * old way (which ./page-prop-move.ts moves into the page). Such a variant
 * is out of date, not up to date with a fingerprint that only lacked its
 * properties.
 *
 * @param variant the version page's own properties, and its rows of
 *   `page_prop_translations` (the draft feed hands both over with the page).
 */
export function propertiesStillCopies(
  variant: {
    readonly properties: Readonly<Record<string, unknown>>;
    readonly stored: readonly {
      readonly field: string;
      readonly value: string | null;
      readonly source_hash: string | null;
    }[];
  },
  source: PageSource,
): boolean {
  const names = Object.keys(source.properties ?? {});
  if (names.length === 0) return false;
  // #1821 review — only a translation of the CURRENT source text counts:
  // one made from an older source (needs_update, or a hash that no longer
  // matches) leaves the variant out of date.
  const translatedOldWay = new Set(
    variant.stored
      .filter(
        (r) => r.value !== null && r.source_hash === valueDigest(source.properties?.[r.field]),
      )
      .map((r) => r.field),
  );
  // A property the version lacks is as untranslated as a copy of the source's.
  return names.some((n) => {
    if (translatedOldWay.has(n)) return false;
    const value = variant.properties[n];
    return (
      typeof value !== "string" ||
      value.trim() === "" ||
      valueDigest(value) === valueDigest(source.properties?.[n])
    );
  });
}

/**
 * The fingerprint a variant adopts when its source only GAINED a meta
 * description after the translation, or null when the variant is out of
 * date.
 *
 * A variant translated while its source had no meta description carries
 * none from the translation; its own is filled independently (the SEO
 * autofill fills every page of a first Stage, the variant in its own
 * language). The source's first meta description is then nothing the
 * variant lacks, so flagging it would send the operator to re-translate a
 * page that is complete. Adopting the current fingerprint keeps every later
 * change — a meta description edit included — comparable.
 *
 * @param args.storedHash the variant's `source_hash` (an exact one; a
 *   backfilled hash is no basis, see BACKFILLED_HASH in index.ts).
 * @param args.variantMetaDescription the version page's own meta description.
 * @returns the source's current fingerprint to store, or null.
 */
export async function adoptedAfterSourceMetaFill(args: {
  storedHash: string | null;
  source: PageSource;
  variantMetaDescription: string;
}): Promise<string | null> {
  if (args.storedHash === null || args.source.metaDescription === "") return null;
  const beforeFill = await pageSourceFingerprint({ ...args.source, metaDescription: "" });
  if (args.storedHash !== beforeFill) return null;
  if (args.variantMetaDescription === "") return null;
  return pageSourceFingerprint(args.source);
}

/**
 * The {@link PageSource} of a page as the draft feed hands it over
 * (`details: ["content"]`: the page's row, its placements and SEO texts, as
 * `page_module_content.list_for_pages` reads them): what a translation pass
 * reads of it, without a read.
 */
export function pageSourceOfDraft(
  page: {
    readonly title?: unknown;
    readonly shortTitle?: unknown;
    readonly pageType?: unknown;
    readonly properties?: unknown;
    readonly placements?: readonly unknown[];
    readonly seo?: {
      readonly metaDescription: string;
      readonly seoTitle: string;
      readonly ogTitle: string;
      readonly ogDescription: string;
    };
  },
  listTypes: ReadonlyMap<string, ListTypeDef>,
  pageTypes: ReadonlyMap<string, PageTypeDef>,
): PageSource {
  if (!page.placements || !page.seo)
    throw new Error(
      'international-site: a draft page came without its content — the pages subscription must carry details: ["content"]',
    );
  const { slots } = pageSlotsOf(page.placements as PlacementRead[], listTypes);
  const props = translatableProperties(
    pageTypes.get(typeof page.pageType === "string" ? page.pageType : ""),
    page.properties as Readonly<Record<string, unknown>> | undefined,
  );
  return {
    title: String(page.title ?? ""),
    shortTitle: String(page.shortTitle ?? ""),
    metaDescription: page.seo.metaDescription,
    headTexts: {
      seoTitle: page.seo.seoTitle,
      ogTitle: page.seo.ogTitle,
      ogDescription: page.seo.ogDescription,
    },
    slots,
    properties: props.texts,
  };
}

/**
 * Read a page's {@link PageSource} as a translation pass reads it.
 *
 * @returns null when the page is deleted (a soft delete keeps its variant
 *   linkage, and an undo brings it back): a deleted source is no basis to
 *   compare a translation with, so callers leave its variants as they are.
 */
export async function loadPageSource(
  deps: Pick<TranslationDeps, "cms">,
  pageId: string,
  listTypes: ReadonlyMap<string, ListTypeDef>,
  pageTypes?: ReadonlyMap<string, PageTypeDef>,
): Promise<PageSource | null> {
  const types = pageTypes ?? (await loadPageTypes(deps));
  return (await loadPageSources(deps, [pageId], listTypes, types)).get(pageId) ?? null;
}

/** Pages one `page_module_content.list_for_pages` call reads (the op's maximum). */
const PAGES_CONTENT_CALL = 200;

/** One page of a `page_module_content.list_for_pages` answer. */
interface PageContentRead {
  readonly pageId: string;
  readonly seo: {
    readonly metaDescription: string;
    readonly seoTitle: string;
    readonly ogTitle: string;
    readonly ogDescription: string;
  };
  readonly placements: PlacementRead[];
}

/**
 * The {@link PageSource} of each of `pageIds` that exists (a deleted page
 * has none, see {@link loadPageSource}).
 *
 * #1843 — the pages come in one read per 1000, their SEO texts and
 * placements in one per 200 (`page_module_content.list_for_pages`), where
 * each page took two reads of its own: a change of content that many
 * pages show, and every rebuild, read twice per page.
 */
export async function loadPageSources(
  deps: Pick<TranslationDeps, "cms">,
  pageIds: readonly string[],
  listTypes: ReadonlyMap<string, ListTypeDef>,
  pageTypes: ReadonlyMap<string, PageTypeDef>,
): Promise<Map<string, PageSource>> {
  const out = new Map<string, PageSource>();
  for (const slice of chunked([...new Set(pageIds)])) {
    const listed = await deps.cms.call<{ pages: PageRead[] }>("pages.list", { pageIds: slice });
    for (const part of chunked(listed.pages, PAGES_CONTENT_CALL)) {
      const read = await deps.cms.call<{ pages: PageContentRead[] }>(
        "page_module_content.list_for_pages",
        { pageIds: part.map((p) => p.id) },
      );
      const contentOf = new Map(read.pages.map((p) => [p.pageId, p]));
      for (const page of part) {
        const content = contentOf.get(page.id.toLowerCase());
        if (!content) {
          throw new Error(
            `page_module_content.list_for_pages answered nothing for page ${page.id} — this is a fault in Caelo; report it with bug_report`,
          );
        }
        const { slots } = pageSlotsOf(content.placements, listTypes);
        const props = translatableProperties(pageTypes.get(page.pageType ?? ""), page.properties);
        out.set(page.id, {
          title: page.title,
          shortTitle: page.shortTitle,
          metaDescription: content.seo.metaDescription,
          headTexts: {
            seoTitle: content.seo.seoTitle,
            ogTitle: content.seo.ogTitle,
            ogDescription: content.seo.ogDescription,
          },
          slots,
          properties: props.texts,
        });
      }
    }
  }
  return out;
}

/**
 * The current fingerprint of a source page, for a variant that becomes up
 * to date without a translation pass (linking an existing page).
 */
export async function currentSourceFingerprint(
  deps: Pick<TranslationDeps, "cms">,
  sourcePageId: string,
): Promise<string> {
  const listTypes = await loadListTypes(deps);
  const source = await loadPageSource(deps, sourcePageId, listTypes);
  if (!source) {
    throw new Error(
      `the source page ${sourcePageId} of this variant group is deleted — restore it (undo) or link the page into another group`,
    );
  }
  return pageSourceFingerprint(source);
}

/**
 * Read the variant, its group's source, both pages' content and the
 * target locale's glossary + style guide, resolve the mode, and build the
 * prompt. Read-only.
 *
 * @param args.mode `auto` (or omitted) picks `full` for an untouched
 *   clone and `update` for anything already (partially) translated.
 */
export async function preparePageTranslation(
  deps: TranslationDeps,
  args: {
    variantPageId: string;
    mode?: "auto" | "full" | "update";
    /** #1819 — fields (intl_status refs) handed back from an own version to the translator. */
    resumeAutomatic?: readonly string[];
  },
): Promise<PreparedPageTranslation> {
  const { q, cms } = deps;
  const variantRows = (await q.list("page_variants", {
    page_id: args.variantPageId,
    limit: 1,
  })) as unknown as PageVariantRow[];
  const variantRow = variantRows[0];
  if (!variantRow) {
    throw new Error(
      `page ${args.variantPageId} is not in a variant group — create_variant / link_page_variants first`,
    );
  }
  const group = (await q.list("page_variants", {
    group_id: variantRow.group_id,
    limit: 100,
  })) as unknown as PageVariantRow[];
  const sourceRow = group.find((v) => v.translation_status === "source");
  if (!sourceRow) {
    throw new Error(
      `variant group ${variantRow.group_id} has no source variant — link the original page first`,
    );
  }
  if (sourceRow.page_id === args.variantPageId) {
    throw new Error("this page IS the source of its group — pick a target variant to translate");
  }
  const sourceLocale = deps.locales.get(sourceRow.locale_code);
  const targetLocale = deps.locales.get(variantRow.locale_code);
  if (!sourceLocale || !targetLocale) {
    throw new Error("group references locales that are no longer registered — fix via set_locales");
  }

  // Titles and properties of the two pages via the open read surface.
  const pages = await cms.call<{ pages: PageRead[] }>("pages.list", {
    pageIds: [sourceRow.page_id, args.variantPageId],
  });
  const sourcePage = pages.pages.find((p) => p.id === sourceRow.page_id);
  const variantPage = pages.pages.find((p) => p.id === args.variantPageId);
  const sourceTitle = sourcePage?.title ?? "";
  const variantTitle = variantPage?.title ?? "";
  const sourceShortTitle = sourcePage?.shortTitle ?? "";
  const variantShortTitle = variantPage?.shortTitle ?? "";

  const sourceSeo = await loadSeoTexts(deps, sourceRow.page_id);
  const variantSeo = await loadSeoTexts(deps, args.variantPageId);
  const sourceMetaDescription = sourceSeo.metaDescription;
  const variantMetaDescription = variantSeo.metaDescription;
  const sourceHeadTexts = sourceSeo.head;
  const variantHeadTexts = variantSeo.head;
  const listTypes = await loadListTypes(deps);
  const source = await loadPageSlots(deps, sourceRow.page_id, listTypes);
  const variant = await loadPageSlots(deps, args.variantPageId, listTypes);
  const sourceSlots = source.slots;
  const variantSlots = variant.slots;
  const alignment = alignSlots(sourceSlots, variantSlots);
  const pageTypes = await loadPageTypes(deps);
  const sourceProps = translatableProperties(
    pageTypes.get(sourcePage?.pageType ?? ""),
    sourcePage?.properties,
  );
  const variantProperties = { ...(variantPage?.properties ?? {}) };
  const fields = offerFields({
    sourceSlots,
    alignment,
    sourceRich: source.rich,
    sourceProps,
    variantProperties,
    ledger: await loadFieldWrites(q, args.variantPageId),
    resume: args.resumeAutomatic ?? [],
  });

  // Glossary + style guide for the TARGET locale.
  const glossary = await translationGlossary(q, targetLocale.code, [
    sourceTitle,
    sourceShortTitle,
    sourceMetaDescription,
    ...HEAD_TEXT_KEYS.map((k) => sourceHeadTexts[k]),
    ...fields.offeredSlots.flatMap((s) =>
      Object.values(s.values).filter((v): v is string => typeof v === "string"),
    ),
    ...fields.propertySegments.offered.map((o) => o.text),
  ]);
  const styleRows = (await q.list("style_guides", {
    locale_code: targetLocale.code,
    limit: 1,
  })) as unknown as StyleGuideRow[];
  const styleGuide = styleRows[0]?.body ?? null;

  // Mode: a fresh clone still carries the source strings verbatim →
  // full; anything already (partially) translated → update, which
  // preserves human polish on slots the model omits.
  let mode: "full" | "update";
  if (args.mode === "full" || args.mode === "update") {
    mode = args.mode;
  } else {
    const untouched = alignment
      .filter((a) => a.kind === "aligned")
      .every(
        (a) =>
          a.kind === "aligned" &&
          JSON.stringify(a.source.values) === JSON.stringify(a.variant.values),
      );
    mode = untouched ? "full" : "update";
  }

  const segmentContext =
    (offered: ReadonlyMap<string, readonly OfferedString[]>) =>
    (slot: ContentSlot, path: string): string | undefined =>
      offered.get(slotKeyOf(slot))?.find((o) => o.path === path)?.context;
  const sourceOffered = new Map(
    [...fields.slotSegments].map(([key, seg]) => [key, seg.offered] as const),
  );
  const prompt =
    mode === "full"
      ? buildFullTranslationPrompt({
          sourceLocale: sourceLocale.code,
          targetLocale: targetLocale.code,
          targetLocaleDisplayName: targetLocale.display_name,
          sourceTitle,
          sourceShortTitle,
          sourceMetaDescription,
          sourceHeadTexts,
          sourceSlots: fields.offeredSlots,
          sourceProperties: fields.propertySegments.offered,
          contextOf: segmentContext(sourceOffered),
          glossary,
          styleGuide,
        })
      : buildUpdateTranslationPrompt({
          sourceLocale: sourceLocale.code,
          targetLocale: targetLocale.code,
          targetLocaleDisplayName: targetLocale.display_name,
          sourceTitle,
          sourceShortTitle,
          sourceMetaDescription,
          sourceSlots: fields.offeredSlots,
          sourceProperties: fields.propertySegments.offered,
          contextOf: segmentContext(sourceOffered),
          variantTitle,
          variantShortTitle,
          variantMetaDescription,
          sourceHeadTexts,
          variantHeadTexts,
          variantSlots: fields.offeredVariantSlots,
          variantProperties: fields.variantPropertyStrings,
          variantContextOf: segmentContext(fields.variantOffered),
          alignment,
          glossary,
          styleGuide,
        });

  return {
    variantPageId: args.variantPageId,
    variantRowId: variantRow.id,
    sourceLocale,
    targetLocale,
    mode,
    prompt,
    sourceTitle,
    variantTitle,
    sourceShortTitle,
    variantShortTitle,
    sourceMetaDescription,
    variantMetaDescription,
    sourceHeadTexts,
    variantHeadTexts,
    sourceSlots,
    variantSlots,
    sourceBases: source.bases,
    variantBases: variant.bases,
    alignment,
    glossary,
    styleGuide,
    offeredSlots: fields.offeredSlots,
    slotSegments: fields.slotSegments,
    sourceProperties: sourceProps.texts,
    variantProperties,
    propertySegments: fields.propertySegments,
    ownFields: fields.own,
    resumedFields: new Set(args.resumeAutomatic ?? []),
  };
}

/** What {@link offerFields} decides: what the translator sees, and what it must not touch. */
interface OfferedFields {
  readonly offeredSlots: ContentSlot[];
  readonly slotSegments: Map<string, SegmentedStrings>;
  readonly offeredVariantSlots: ContentSlot[];
  /** Per variant slot key: the strings its existing translation is listed by. */
  readonly variantOffered: Map<string, readonly OfferedString[]>;
  readonly propertySegments: SegmentedStrings;
  readonly variantPropertyStrings: readonly OfferedString[];
  readonly own: Set<string>;
}

/**
 * #1819 — the fields a translation offers. A field the language page
 * holds an own version of (./field-writes.ts) is left out entirely —
 * the translator never sees it, and the write cannot touch it — unless
 * `resume` hands it back. Every rich text is offered by its segments.
 *
 * @throws on a `resume` ref that names no field this translation covers.
 */
function offerFields(input: {
  readonly sourceSlots: readonly ContentSlot[];
  readonly alignment: readonly SlotAlignment[];
  readonly sourceRich: ReadonlyMap<string, ReadonlySet<string>>;
  readonly sourceProps: {
    readonly texts: Readonly<Record<string, string>>;
    readonly rich: ReadonlySet<string>;
  };
  readonly variantProperties: Readonly<Record<string, unknown>>;
  readonly ledger: ReadonlyMap<string, FieldWriteRow>;
  readonly resume: readonly string[];
}): OfferedFields {
  const variantOf = variantSlotsBySource(input.alignment);
  const resume = new Set(input.resume);
  const known = new Set<string>();
  const own = new Set<string>();
  const decide = (ref: string, current: unknown, source: unknown) => {
    known.add(ref);
    if (resume.has(ref)) return;
    if (fieldStateOf(input.ledger.get(ref), current, source) === "own") own.add(ref);
  };
  for (const a of input.alignment) {
    if (a.kind !== "aligned") continue;
    for (const [path, text] of Object.entries(a.source.values)) {
      if (typeof text !== "string") continue;
      decide(contentRef(slotKeyOf(a.variant), path), a.variant.values[path], text);
    }
  }
  for (const [name, text] of Object.entries(input.sourceProps.texts)) {
    decide(propRef(name), input.variantProperties[name], text);
  }
  const unknown = [...resume].filter((r) => !known.has(r));
  if (unknown.length > 0) {
    throw new Error(
      `resumeAutomatic: ${unknown.map((r) => `"${r}"`).join(", ")} ${unknown.length === 1 ? "is no field" : "are no fields"} this page's translation covers — intl_status({ pageId }) lists each field's ref (valid here: ${[...known].slice(0, 20).join(", ")}${known.size > 20 ? ", …" : ""})`,
    );
  }
  const slotSegments = new Map<string, SegmentedStrings>();
  const offeredSlots = input.sourceSlots.map((s) => {
    const v = variantOf.get(slotKeyOf(s));
    const rich = input.sourceRich.get(slotKeyOf(s));
    const segmented = segmentStrings(
      Object.entries(s.values).flatMap(([path, text]) =>
        typeof text !== "string" || (v !== undefined && own.has(contentRef(slotKeyOf(v), path)))
          ? []
          : [{ path, text, kind: kindOf(rich?.has(path) === true) }],
      ),
    );
    slotSegments.set(slotKeyOf(s), segmented);
    return { ...s, values: Object.fromEntries(segmented.offered.map((o) => [o.path, o.text])) };
  });
  // #1821 review — the existing translation is listed under the SOURCE's
  // paths and ids (one numbering), each text where the source's sits.
  const variantOffered = new Map<string, readonly OfferedString[]>();
  const offeredVariantSlots = input.alignment.flatMap((a) => {
    if (a.kind !== "aligned") return [];
    const segmented = slotSegments.get(slotKeyOf(a.source));
    const listed = segmented ? existingTranslation(segmented, a.variant.values) : [];
    variantOffered.set(slotKeyOf(a.variant), listed);
    return [{ ...a.variant, values: Object.fromEntries(listed.map((o) => [o.path, o.text])) }];
  });
  const propertySegments = segmentStrings(
    Object.entries(input.sourceProps.texts).flatMap(([name, text]) =>
      own.has(propRef(name))
        ? []
        : [{ path: name, text, kind: kindOf(input.sourceProps.rich.has(name)) }],
    ),
  );
  const variantPropertyStrings = existingTranslation(propertySegments, input.variantProperties);
  return {
    offeredSlots,
    slotSegments,
    offeredVariantSlots,
    variantOffered,
    propertySegments,
    variantPropertyStrings,
    own,
  };
}

/**
 * A page translation writes into core fields, which core substitutes raw:
 * a plain text is read as markup too, so a translated answer can never
 * become markup there (#1821 review, ./segment-strings.ts).
 */
function kindOf(rich: boolean): "rich" | "core-text" {
  return rich ? "rich" : "core-text";
}

/**
 * #741 — fingerprint of the content a prepared translation was built
 * from. Both pages' content counts, not just the prompt: in full mode the
 * prompt omits the variant, yet the write merges over its current values
 * and compares its title.
 */
export function pageTranslationBasis(p: PreparedPageTranslation): Promise<string> {
  return basisOf({
    kind: "page",
    variantPageId: p.variantPageId,
    mode: p.mode,
    sourceLocale: p.sourceLocale.code,
    targetLocale: p.targetLocale.code,
    sourceTitle: p.sourceTitle,
    variantTitle: p.variantTitle,
    sourceShortTitle: p.sourceShortTitle,
    variantShortTitle: p.variantShortTitle,
    sourceMetaDescription: p.sourceMetaDescription,
    variantMetaDescription: p.variantMetaDescription,
    // #1752 — only the head texts the pages have (older bases stay equal).
    ...(Object.keys(headTextsBasis(p.sourceHeadTexts)).length > 0
      ? { sourceHeadTexts: headTextsBasis(p.sourceHeadTexts) }
      : {}),
    ...(Object.keys(headTextsBasis(p.variantHeadTexts)).length > 0
      ? { variantHeadTexts: headTextsBasis(p.variantHeadTexts) }
      : {}),
    sourceSlots: p.sourceSlots,
    variantSlots: p.variantSlots,
    glossary: p.glossary,
    styleGuide: p.styleGuide,
    // #1819 — only when the page has them (older bases stay equal).
    ...(Object.keys(p.sourceProperties).length > 0
      ? { sourceProperties: p.sourceProperties, variantProperties: p.variantProperties }
      : {}),
    ...(p.ownFields.size > 0 ? { ownFields: [...p.ownFields].sort() } : {}),
  });
}

/**
 * Parse a model's answer and hold it to the structural lock and the meta
 * description contract. Throws on anything that may not be written.
 *
 * @param answer the raw answer text (a ```json fence is tolerated), or
 *   the JSON value an agent already parsed.
 * @param retryHint the next step named when the answer is not the JSON
 *   the prompt asked for.
 */
export function parsePageTranslationAnswer(
  answer: string | Readonly<Record<string, unknown>>,
  p: PreparedPageTranslation,
  retryHint: string,
): TranslationResultPayload {
  let payload: TranslationResultPayload;
  try {
    payload = toTranslationPayload(
      translationAnswerSchema(pageTranslationContract(p)).parse(
        typeof answer === "string" ? JSON.parse(stripJsonFence(answer)) : answer,
      ),
    );
  } catch (e) {
    throw new Error(
      `translation response did not match the contract: ${(e as Error).message}. ${retryHint}`,
    );
  }
  // The translator answers with opaque slot ids; resolve them back to
  // (blockName, position) against the very index the prompt was built
  // from.
  validateStructuralLock(payload, p.alignment, p.mode, buildSlotIndex(p.sourceSlots));
  validateMetaDescription(payload, p.mode, p.sourceMetaDescription, p.variantMetaDescription);
  validateHeadTexts(payload, p.mode, p.sourceHeadTexts, p.variantHeadTexts);
  try {
    return decodePageAnswer(p, payload);
  } catch (e) {
    throw new Error(
      `translation response did not match the contract: ${(e as Error).message}. ${retryHint}`,
    );
  }
}

/** Whether `text` holds markup (a tag, a comment), as a browser reads it. */
function holdsMarkup(text: string): boolean {
  const seg = segmentMarkup(text);
  return seg.parts.some((p) => p.kind === "raw" && p.source.trim() !== "");
}

/**
 * #1819 — hold an answer to exactly what was offered and decode it: a
 * slot's fields and the properties must be offered paths (an own version
 * is never one, so no answer can overwrite it), full mode answers every
 * offered property, and each rich text's segments become its value again
 * on the source's markup.
 */
function decodePageAnswer(
  p: PreparedPageTranslation,
  payload: TranslationResultPayload,
): TranslationResultPayload {
  // #1821 review — a title is plain text, used outside HTML too (a <title>,
  // a menu, a feed): markup in it is refused, never escaped into entities.
  for (const key of ["title", "shortTitle"] as const) {
    const text = payload[key];
    if (text !== undefined && holdsMarkup(text)) {
      throw new Error(
        `${key} "${text}" holds markup; a title is plain text — answer it without tags`,
      );
    }
  }
  const slotIndex = buildSlotIndex(p.sourceSlots);
  const slots = payload.slots.map((entry) => {
    const target = slotIndex.get(entry.slot);
    const key = target ? slotKeyOf(target) : "";
    const offered = p.offeredSlots.find((s) => slotKeyOf(s) === key);
    const paths = new Set(Object.keys(offered?.values ?? {}));
    for (const field of Object.keys(entry.values)) {
      if (!paths.has(field)) {
        throw new Error(
          `slot ${entry.slot} answers "${field}", which was not offered in it (offered: ${[...paths].join(", ") || "none"})`,
        );
      }
    }
    const segmented = p.slotSegments.get(key);
    return {
      slot: entry.slot,
      values: segmented
        ? decodeAnswers(segmented, entry.values, `slot ${entry.slot}`)
        : { ...entry.values },
    };
  });
  const offeredProps = new Set(p.propertySegments.offered.map((o) => o.path));
  const answered = payload.properties ?? {};
  for (const path of Object.keys(answered)) {
    if (!offeredProps.has(path)) {
      throw new Error(
        `properties answer "${path}", which was not offered (offered: ${[...offeredProps].join(", ") || "none"})`,
      );
    }
  }
  if (p.mode === "full") {
    const missing = [...offeredProps].filter((path) => !Object.hasOwn(answered, path));
    if (missing.length > 0) {
      throw new Error(`properties are missing ${missing.join(", ")} (full mode translates each)`);
    }
  }
  // A text-free rich property (a graphic only) follows its source: it is
  // part of every decoded answer, and written where it differs.
  const properties = decodeAnswers(p.propertySegments, answered, "properties");
  const { properties: _raw, ...rest } = payload;
  return {
    ...rest,
    slots,
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
  };
}

/** The answer contract of a prepared translation — what the prompt
 *  describes and the answer is held to (./translation-contract.ts). */
export function pageTranslationContract(p: PreparedPageTranslation): TranslationContract {
  return translationContractOf({
    mode: p.mode,
    sourceSlots: p.offeredSlots,
    alignment: p.alignment,
    sourceMetaDescription: p.sourceMetaDescription,
    variantMetaDescription: p.variantMetaDescription,
    sourceHeadTexts: p.sourceHeadTexts,
    variantHeadTexts: p.variantHeadTexts,
    propertyPaths: p.propertySegments.offered.map((o) => o.path),
  });
}

/** One answered slot whose text differs from what the variant stores. */
interface SlotChange {
  readonly source: SlotBase;
  readonly variant: ContentSlot;
  readonly variantKey: string;
  readonly strings: Readonly<Record<string, string>>;
}

/**
 * Whether writing `strings` changes what `variant` renders. An answer
 * that repeats the current text is no change: writing it would snapshot
 * nothing, and copying content for it would end its sharing for nothing.
 */
function changesContent(
  variant: SlotBase,
  source: SlotBase,
  strings: Readonly<Record<string, string>>,
): boolean {
  const next = translatedValues(variant, source, strings);
  return (
    stableJson(effectiveValues(variant.fields, next)) !==
    stableJson(effectiveValues(variant.fields, variant.values))
  );
}

/** The slots from a slot's placement down to the slot itself. */
function chainOf(slot: ContentSlot): SlotTarget[] {
  const at = { blockName: slot.blockName, position: slot.position };
  const chain: SlotTarget[] = [at];
  let path = "";
  for (const step of slot.nestedPath?.split(">") ?? []) {
    path = path === "" ? step : `${path}>${step}`;
    chain.push({ ...at, nestedPath: path });
  }
  return chain;
}

/** The language of each page: its variant's, the default for a page in no group. */
async function languagesOf(
  deps: Pick<TranslationDeps, "q" | "locales">,
  pageIds: readonly string[],
): Promise<(pageId: string) => string | null> {
  const defaultCode = [...deps.locales.values()].find((l) => l.is_default)?.code ?? null;
  const byPage = new Map<string, string>();
  for (let i = 0; i < pageIds.length; i += READ_BATCH) {
    const rows = (await deps.q.list("page_variants", {
      anyOf: { page_id: pageIds.slice(i, i + READ_BATCH) },
      limit: READ_BATCH,
    })) as unknown as PageVariantRow[];
    for (const r of rows) byPage.set(r.page_id, r.locale_code);
  }
  return (pageId) => byPage.get(pageId) ?? defaultCode;
}

/**
 * What a translation may change in place, and what it must copy.
 *
 * Pages of one language share content on purpose (a tool's data on two
 * comparison pages), and a translation of that language belongs in the
 * shared instance. Content another language renders, the source above all,
 * must not change: it gets a copy. So the line runs between languages, not
 * between pages (#1453). What renders in chrome or a shared list counts as
 * every language's.
 *
 * @returns `copied`: the instances of the changed chains to copy;
 *   `otherPages`: the pages of the target language those chains render on,
 *   which core checks every in-place write against.
 */
async function sharingOf(
  deps: TranslationDeps,
  p: PreparedPageTranslation,
  changes: readonly SlotChange[],
): Promise<{ copied: ReadonlySet<string>; otherPages: readonly string[] }> {
  const ids = new Set<string>();
  for (const c of changes) {
    for (const link of chainOf(c.variant)) {
      const id = p.variantBases.get(slotKeyOf(link))?.contentInstanceId;
      if (id !== undefined) ids.add(id);
    }
  }
  if (ids.size === 0) return { copied: new Set(), otherPages: [] };
  const instances: { id: string; pageIds: string[]; siteWide: boolean }[] = [];
  const idList = [...ids];
  for (let i = 0; i < idList.length; i += READ_BATCH) {
    const read = await deps.cms.call<{ instances: typeof instances }>(
      "content_instances.rendered_on_many",
      { ids: idList.slice(i, i + READ_BATCH) },
    );
    instances.push(...read.instances);
  }
  const pages = [...new Set(instances.flatMap((i) => i.pageIds))].filter(
    (id) => id !== p.variantPageId,
  );
  const languageOf = await languagesOf(deps, pages);
  const target = p.targetLocale.code;
  const copied = instances
    .filter(
      (i) =>
        i.siteWide || i.pageIds.some((id) => id !== p.variantPageId && languageOf(id) !== target),
    )
    .map((i) => i.id);
  return {
    copied: new Set(copied),
    otherPages: pages.filter((id) => languageOf(id) === target),
  };
}

/**
 * Write a validated answer onto the DRAFT variant: merge translated
 * strings over the variant's current values, update the title, apply the
 * meta description through core's fill-once rule, and mark the variant up
 * to date.
 *
 * Every slot is written where its ALIGNED variant slot sits (identity,
 * not position: a variant with its sections in another order gets each
 * text in its own section). Only slots whose text changes are written, so
 * unchanged content keeps its instance whatever it is shared with.
 *
 * A write never changes what another language renders (#1309), and never
 * ends sharing inside the target language (#1453): {@link sharingOf} draws
 * that line, the instances on the far side of it are copied one by one
 * (`placement.fork_paths`, with every instance above them that is on the
 * far side too), and the writes land in the instances the variant holds
 * then. Core refuses a write that reaches any page not named to it.
 */
export async function writePageTranslation(
  deps: TranslationDeps,
  prepared: PreparedPageTranslation,
  answered: TranslationResultPayload,
): Promise<PageTranslationOutcome> {
  const { q, cms } = deps;
  // #1821 review — compare-and-set: the model call takes time, and the
  // language page may be written meanwhile (an own value set by an editor
  // or the AI). It is read again now: a field that no longer holds what the
  // prepare step read is someone's own and is not written, and every other
  // field is merged over the page as it is now, so nothing written
  // meanwhile reverts.
  const fresh = await variantNow(deps, prepared);
  const { payload, changedMeanwhile } = withoutChangedMeanwhile(prepared, answered, fresh);
  const p: PreparedPageTranslation = {
    ...prepared,
    variantBases: fresh.bases,
    variantProperties: fresh.properties,
  };
  const slotIndex = buildSlotIndex(p.sourceSlots);
  const variantOf = variantSlotsBySource(p.alignment);
  const changes = payload.slots.flatMap((entry): SlotChange[] => {
    const target = slotIndex.get(entry.slot);
    // validateStructuralLock already refused unknown ids.
    if (!target) return [];
    const key = slotKeyOf(target);
    // Full-mode 'added' slots have no variant counterpart: nothing to write.
    const variant = variantOf.get(key);
    const source = p.sourceBases.get(key);
    if (!variant || !source) return [];
    const variantKey = slotKeyOf(variant);
    const current = p.variantBases.get(variantKey);
    if (!current || !changesContent(current, source, entry.values)) return [];
    return [{ source, variant, variantKey, strings: entry.values }];
  });

  // #1819 / #1821 review — the ledger first, naming the value each field
  // holds now: a write that fails below leaves no false own version.
  const ledgerWrites = fieldWritesOf(p, payload);
  await recordFieldWrites(q, p.variantPageId, ledgerWrites);
  const { copied, otherPages } = await sharingOf(deps, p, changes);
  const forks = new Map<string, { root: boolean; nestedPaths: Set<string>; slot: ContentSlot }>();
  for (const c of changes) {
    for (const link of chainOf(c.variant)) {
      const id = p.variantBases.get(slotKeyOf(link))?.contentInstanceId;
      if (id === undefined || !copied.has(id)) continue;
      const key = `${link.blockName}|${link.position}`;
      const fork = forks.get(key) ?? { root: false, nestedPaths: new Set(), slot: c.variant };
      if (link.nestedPath === undefined) fork.root = true;
      else fork.nestedPaths.add(link.nestedPath);
      forks.set(key, fork);
    }
  }
  const placementOf = (v: ContentSlot) => ({
    pageId: p.variantPageId,
    blockName: v.blockName,
    position: v.position,
  });
  for (const fork of forks.values()) {
    await cms.call("placement.fork_paths", {
      ...placementOf(fork.slot),
      root: fork.root,
      nestedPaths: [...fork.nestedPaths],
      alsoChangesPages: otherPages,
    });
  }
  // A copy changes the references in the values above it, so the bases
  // are read back BEFORE anything is written over them: writing the
  // prepared values would point the variant back at what it just left.
  const bases =
    forks.size === 0
      ? p.variantBases
      : (await loadPageSlots(deps, p.variantPageId, await loadListTypes(deps))).bases;
  // Two slots can show one instance, and a write replaces its values: the
  // slots' texts are merged per instance, or the later would undo the
  // earlier.
  const writes = new Map<string, { slot: ContentSlot; values: Record<string, unknown> }>();
  for (const c of changes) {
    const current = bases.get(c.variantKey);
    if (!current) throw new Error(`slot ${c.variantKey} vanished from the variant`);
    const earlier = writes.get(current.contentInstanceId);
    writes.set(current.contentInstanceId, {
      slot: earlier?.slot ?? c.variant,
      values: translatedValues(
        earlier ? { ...current, values: earlier.values } : current,
        c.source,
        c.strings,
      ),
    });
  }
  for (const { slot, values } of writes.values()) {
    await cms.call("page_module_content.set", {
      ...placementOf(slot),
      ...(slot.nestedPath === undefined ? {} : { nestedPath: slot.nestedPath }),
      contentValues: values,
      alsoChangesPages: otherPages,
    });
  }
  const slotsApplied = changes.length;
  let titleApplied = false;
  const title = payload.title && payload.title !== p.variantTitle ? payload.title : undefined;
  const shortTitle =
    payload.shortTitle && payload.shortTitle !== p.variantShortTitle
      ? payload.shortTitle
      : undefined;
  // #1819 — the page's own properties, written into the language page
  // with its title (an own version was never offered, so none is here).
  const properties = Object.fromEntries(
    Object.entries(payload.properties ?? {}).filter(
      ([name, value]) =>
        !p.ownFields.has(propRef(name)) &&
        valueDigest(p.variantProperties[name]) !== valueDigest(value),
    ),
  );
  const propertiesApplied = Object.keys(properties).length;
  if (title !== undefined || shortTitle !== undefined || propertiesApplied > 0) {
    await cms.call("pages.update", {
      pageId: p.variantPageId,
      ...(title !== undefined ? { title } : {}),
      ...(shortTitle !== undefined ? { shortTitle } : {}),
      ...(propertiesApplied > 0 ? { properties } : {}),
    });
    titleApplied = title !== undefined || shortTitle !== undefined;
  }
  await settleFieldWrites(q, p.variantPageId, ledgerWrites);
  let seo: TranslatedSeoOutcome = "untranslated";
  // #1752 — every own SEO text the answer carries, in one call: core
  // decides fill-once per text (pages_seo.apply_translation).
  const seoTexts = {
    ...(payload.metaDescription !== undefined ? { metaDescription: payload.metaDescription } : {}),
    ...(payload.seoTitle !== undefined ? { seoTitle: payload.seoTitle } : {}),
    ...(payload.ogTitle !== undefined ? { ogTitle: payload.ogTitle } : {}),
    ...(payload.ogDescription !== undefined ? { ogDescription: payload.ogDescription } : {}),
  };
  if (Object.keys(seoTexts).length > 0) {
    const applied = await cms.call<{ outcome: "filled" | "unchanged" | "marked_stale" }>(
      "pages_seo.apply_translation",
      { pageId: p.variantPageId, ...seoTexts },
    );
    seo = applied.outcome;
  }
  // The source this translation was made from: a source edit after the
  // prepare step leaves the hash behind, so the variant reads as stale.
  const sourceHash = await pageSourceFingerprint({
    title: p.sourceTitle,
    shortTitle: p.sourceShortTitle,
    metaDescription: p.sourceMetaDescription,
    headTexts: p.sourceHeadTexts,
    slots: p.sourceSlots,
    properties: p.sourceProperties,
  });
  await q.update("page_variants", p.variantRowId, {
    translation_status: "up_to_date",
    source_hash: sourceHash,
  });
  return {
    mode: p.mode,
    slotsApplied,
    titleApplied,
    propertiesApplied,
    ownVersionsKept: p.ownFields.size + changedMeanwhile.length,
    ...(changedMeanwhile.length > 0 ? { changedMeanwhile } : {}),
    seo,
  };
}

/** The language page as it is now: its content by slot key, and its properties. */
async function variantNow(
  deps: TranslationDeps,
  p: PreparedPageTranslation,
): Promise<{
  readonly values: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly bases: Map<string, SlotBase>;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly title: string;
  readonly shortTitle: string;
}> {
  const slots = await loadPageSlots(deps, p.variantPageId, await loadListTypes(deps));
  const listed = await deps.cms.call<{ pages: PageRead[] }>("pages.list", {
    pageIds: [p.variantPageId],
  });
  const page = listed.pages.find((x) => x.id === p.variantPageId);
  return {
    values: new Map(slots.slots.map((s) => [slotKeyOf(s), s.values])),
    bases: slots.bases,
    properties: { ...(page?.properties ?? {}) },
    title: page?.title ?? p.variantTitle,
    shortTitle: page?.shortTitle ?? p.variantShortTitle,
  };
}

/**
 * #1821 review — `payload` without the fields the language page changed
 * since the prepare step read it (compared by digest), and their ledger
 * refs: those are own versions now.
 */
function withoutChangedMeanwhile(
  p: PreparedPageTranslation,
  payload: TranslationResultPayload,
  fresh: Awaited<ReturnType<typeof variantNow>>,
): { payload: TranslationResultPayload; changedMeanwhile: string[] } {
  const changed: string[] = [];
  const slotIndex = buildSlotIndex(p.sourceSlots);
  const variantOf = variantSlotsBySource(p.alignment);
  const slots = payload.slots.map((entry) => {
    const target = slotIndex.get(entry.slot);
    const variant = target ? variantOf.get(slotKeyOf(target)) : undefined;
    if (!variant) return entry;
    const now = fresh.values.get(slotKeyOf(variant)) ?? {};
    const values: Record<string, string> = {};
    for (const [path, value] of Object.entries(entry.values)) {
      if (valueDigest(now[path]) !== valueDigest(variant.values[path])) {
        changed.push(contentRef(slotKeyOf(variant), path));
        continue;
      }
      values[path] = value;
    }
    return { slot: entry.slot, values };
  });
  const properties: Record<string, string> = {};
  for (const [name, value] of Object.entries(payload.properties ?? {})) {
    if (valueDigest(fresh.properties[name]) !== valueDigest(p.variantProperties[name])) {
      changed.push(propRef(name));
      continue;
    }
    properties[name] = value;
  }
  // A title set meanwhile stands too.
  const { title, shortTitle, ...rest } = payload;
  if (title !== undefined && fresh.title !== p.variantTitle) changed.push("title");
  if (shortTitle !== undefined && fresh.shortTitle !== p.variantShortTitle) {
    changed.push("shortTitle");
  }
  return {
    payload: {
      ...rest,
      ...(title !== undefined && fresh.title === p.variantTitle ? { title } : {}),
      ...(shortTitle !== undefined && fresh.shortTitle === p.variantShortTitle
        ? { shortTitle }
        : {}),
      slots,
      ...(payload.properties !== undefined ? { properties } : {}),
    },
    changedMeanwhile: changed,
  };
}

/**
 * #1819 — the ledger rows a written answer leaves: per answered field of
 * the language page, the source text it was made from and the value it
 * holds now (./field-writes.ts). Fields the answer repeats unchanged are
 * recorded too: from then on the page's value is the plugin's, so a later
 * edit of it reads as an own version.
 */
function fieldWritesOf(
  p: PreparedPageTranslation,
  payload: TranslationResultPayload,
): FieldWrite[] {
  const out: FieldWrite[] = [];
  const slotIndex = buildSlotIndex(p.sourceSlots);
  const variantOf = variantSlotsBySource(p.alignment);
  const sourceByKey = new Map(p.sourceSlots.map((s) => [slotKeyOf(s), s]));
  for (const entry of payload.slots) {
    const target = slotIndex.get(entry.slot);
    if (!target) continue;
    const variant = variantOf.get(slotKeyOf(target));
    const source = sourceByKey.get(slotKeyOf(target));
    if (!variant || !source) continue;
    for (const [path, written] of Object.entries(entry.values)) {
      const ref = contentRef(slotKeyOf(variant), path);
      if (p.ownFields.has(ref)) continue;
      out.push({
        field: ref,
        source: source.values[path],
        written,
        by: "translation",
        prior: variant.values[path],
      });
    }
  }
  for (const [name, written] of Object.entries(payload.properties ?? {})) {
    if (p.ownFields.has(propRef(name))) continue;
    out.push({
      field: propRef(name),
      source: p.sourceProperties[name],
      written,
      by: "translation",
      prior: p.variantProperties[name],
    });
  }
  return out;
}

/**
 * The install-side pass: prepare → the install's AI → write. The answer
 * comes back as SDK structured output constrained to this page's contract
 * (CLAUDE.md §12), so the model cannot offer a key the page has no value
 * for; the Zod + structural-lock checks still run on it.
 */
export async function translateVariantPage(
  deps: TranslationDeps,
  ai: PluginAi,
  args: {
    variantPageId: string;
    mode?: "auto" | "full" | "update";
    resumeAutomatic?: readonly string[];
  },
): Promise<PageTranslationOutcome> {
  const prepared = await preparePageTranslation(deps, args);
  const retryHint =
    "Re-run translate_variant; if this repeats, the page may contain content the model cannot return as JSON.";
  const result = await ai.generateObject({
    system: prepared.prompt.system,
    messages: [{ role: "user", content: prepared.prompt.user }],
    jsonSchema: translationJsonSchema(pageTranslationContract(prepared)),
    maxTokens: 16_000,
    purpose: "translation",
  });
  if (result.object === undefined || result.object === null || typeof result.object !== "object") {
    throw new Error(
      `translation response did not match the contract: the model returned no object that fits the schema. ${retryHint}`,
    );
  }
  const payload = parsePageTranslationAnswer(
    result.object as Readonly<Record<string, unknown>>,
    prepared,
    retryHint,
  );
  return writePageTranslation(deps, prepared, payload);
}

/**
 * #1819 — record a fresh language version's copied fields (create_variant)
 * in the ledger: from then on a value someone writes there on purpose
 * differs from what the plugin wrote, and the translation keeps it.
 */
export async function recordCopiedFields(
  deps: Pick<TranslationDeps, "q" | "cms">,
  pageId: string,
): Promise<void> {
  const listTypes = await loadListTypes(deps);
  const { slots } = await loadPageSlots(deps, pageId, listTypes);
  const writes: FieldWrite[] = [];
  for (const slot of slots) {
    for (const [path, value] of Object.entries(slot.values)) {
      if (typeof value !== "string") continue;
      writes.push({
        field: contentRef(slotKeyOf(slot), path),
        source: value,
        written: value,
        by: "copy",
        prior: value,
      });
    }
  }
  const listed = await deps.cms.call<{ pages: PageRead[] }>("pages.list", { pageIds: [pageId] });
  const page = listed.pages.find((p) => p.id === pageId);
  const types = await loadPageTypes(deps);
  const props = translatableProperties(types.get(page?.pageType ?? ""), page?.properties);
  for (const [name, value] of Object.entries(props.texts)) {
    writes.push({ field: propRef(name), source: value, written: value, by: "copy", prior: value });
  }
  await recordFieldWrites(deps.q, pageId, writes);
}

/** #1819 — one field of a language page, as intl_status shows it. */
export interface PageFieldState {
  /** The ledger ref (`props.<name>`, `content:<slot>:<path>`); `resumeAutomatic` takes it. */
  readonly ref: string;
  /** `automatic` (the translation's), `own` (set on purpose, kept), `untranslated` (the source's copy). */
  readonly state: "automatic" | "own" | "untranslated";
  /** The source text changed since the plugin last wrote this field. */
  readonly sourceChanged: boolean;
  /** Where its source text is: the group's source page and the field there. */
  readonly source: { readonly pageId: string; readonly ref: string };
}

/**
 * #1819 — per field of one language page (module content and page
 * properties the translation covers): automatic translation or own
 * version, and whether its source changed since. Read-only; values are
 * not repeated here — the page reads return them whole, markup included.
 *
 * @returns null when the page is no language version (a group's source,
 *   or in no group).
 */
export async function pageFieldStates(
  deps: TranslationDeps,
  variantPageId: string,
): Promise<{
  readonly pageId: string;
  readonly locale: string;
  readonly sourcePageId: string;
  readonly fields: readonly PageFieldState[];
} | null> {
  const { q, cms } = deps;
  const own = (
    (await q.list("page_variants", {
      page_id: variantPageId,
      limit: 1,
    })) as unknown as PageVariantRow[]
  )[0];
  if (!own || own.translation_status === "source") return null;
  const source = (
    (await q.list("page_variants", {
      group_id: own.group_id,
      translation_status: "source",
      limit: 1,
    })) as unknown as PageVariantRow[]
  )[0];
  if (!source) return null;
  const listTypes = await loadListTypes(deps);
  const [sourceSlots, variantSlots, listed, pageTypes, ledger] = await Promise.all([
    loadPageSlots(deps, source.page_id, listTypes),
    loadPageSlots(deps, variantPageId, listTypes),
    cms.call<{ pages: PageRead[] }>("pages.list", { pageIds: [source.page_id, variantPageId] }),
    loadPageTypes(deps),
    loadFieldWrites(q, variantPageId),
  ]);
  const sourcePage = listed.pages.find((p) => p.id === source.page_id);
  const variantPage = listed.pages.find((p) => p.id === variantPageId);
  const fields: PageFieldState[] = [];
  const add = (ref: string, sourceRef: string, current: unknown, sourceText: unknown) => {
    const row = ledger.get(ref);
    fields.push({
      ref,
      state: fieldStateOf(row, current, sourceText),
      sourceChanged: sourceChangedSince(row, sourceText),
      source: { pageId: source.page_id, ref: sourceRef },
    });
  };
  for (const a of alignSlots(sourceSlots.slots, variantSlots.slots)) {
    if (a.kind !== "aligned") continue;
    for (const [path, text] of Object.entries(a.source.values)) {
      if (typeof text !== "string") continue;
      add(
        contentRef(slotKeyOf(a.variant), path),
        contentRef(slotKeyOf(a.source), path),
        a.variant.values[path],
        text,
      );
    }
  }
  const props = translatableProperties(
    pageTypes.get(sourcePage?.pageType ?? ""),
    sourcePage?.properties,
  );
  for (const [name, text] of Object.entries(props.texts)) {
    add(propRef(name), propRef(name), variantPage?.properties?.[name], text);
  }
  return { pageId: variantPageId, locale: own.locale_code, sourcePageId: source.page_id, fields };
}
