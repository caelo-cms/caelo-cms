// SPDX-License-Identifier: MPL-2.0

/**
 * The site search's content-feed handler (issue #1651, the feed #1843):
 * the pages whose output changed come in batches, each with the plugin's
 * settings for it and its modules; the plugin turns each into its page
 * document and its anchor documents, by the counting rules, and on the
 * last call sets the search profile. It answers the collection entries;
 * core stores them. Its synonyms, best bets, suggestions and protected
 * terms are run inputs, read once per run.
 */

import type {
  CollectionDocInput,
  ContentFeedAnswer,
  ContentFeedArgs,
  ContentFeedListEntry,
  ContentFeedRunInputs,
  PageOutputFacts,
  PluginCollections,
  PluginContext,
  PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { placementKey } from "@caelo-cms/plugin-sdk";
import {
  type AnchorDoc,
  anchorDocuments,
  type BlockDoc,
  blockDocId,
  blockDocument,
  chromeAnchorDocuments,
  pageDocument,
} from "./documents.js";
import { buildProfile, type ListEntry, profileConfigOf } from "./profile.js";
import {
  type CountingSettings,
  type ModuleSettings,
  type ModuleVerdict,
  moduleWeighting,
  pageExclusion,
  type SearchMode,
} from "./rules.js";

type Ctx = PluginContext & Partial<Pick<PluginContextTier1, "adminQuery" | "cms">>;

/** The languages a list entry without a language applies to: every one the engine stems. */
export const ALL_LANGUAGES = [
  "ar",
  "da",
  "de",
  "en",
  "es",
  "fi",
  "fr",
  "hu",
  "it",
  "nl",
  "no",
  "pt",
  "ro",
  "ru",
  "sv",
  "tr",
] as const;

function collectionsOf(ctx: Ctx): PluginCollections & {
  pages: NonNullable<PluginCollections["pages"]>;
  anchors: NonNullable<PluginCollections["anchors"]>;
} {
  const c = ctx.collections;
  if (!c?.pages || !c.anchors)
    throw new Error(
      "site-search: the collections grant is missing (Settings → Plugins approves it)",
    );
  return c as never;
}

function countingOf(values: Readonly<Record<string, unknown>>): CountingSettings {
  const c = (values.counting ?? {}) as Record<string, unknown>;
  return {
    fullMax: Number(c.full_max),
    reducedMax: Number(c.reduced_max),
    chromeLinks: c.chrome_links === true,
  };
}

/**
 * The digests of navigation blocks as the newest index holds them (their
 * state documents), read in getMany's chunks. `pending`: changes no index
 * holds yet exist, so nothing may be skipped.
 */
async function heldBlocks(
  anchors: NonNullable<PluginCollections["anchors"]>,
  moduleIds: readonly string[],
): Promise<{ digests: Map<string, string>; pending: boolean }> {
  const digests = new Map<string, string>();
  let pending = false;
  for (let i = 0; i < moduleIds.length; i += 1000) {
    const ids = moduleIds.slice(i, i + 1000);
    const r = await anchors.getMany(ids.map(blockDocId));
    pending ||= r.pending;
    for (const id of ids) {
      const digest = r.docs.get(blockDocId(id))?.values.block_digest;
      if (typeof digest === "string") digests.set(id, digest);
    }
  }
  return { digests, pending };
}

/** One module's counting as the index report shows it. */
export interface ModuleReportRow {
  readonly moduleId: string;
  readonly name: string;
  readonly zone: string;
  readonly placement: number;
  readonly weighting: string;
  readonly reason: string;
}

/** A 64-bit FNV-1a digest of a JSON value (change detection, not security). */
export function digestOf(value: unknown): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of JSON.stringify(value)) {
    h ^= BigInt(ch.codePointAt(0) ?? 0);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/** What one feed call did, for the tests and the report, and the answer core stores. */
export interface ObserveResult {
  readonly indexed: number;
  readonly excluded: number;
  readonly anchors: number;
  readonly modules: readonly ModuleReportRow[];
  readonly notes: readonly string[];
  readonly answer: ContentFeedAnswer;
}

/** Turns one page's facts into its verdicts per placement ({@link placementKey}). */
export function verdictsOf(
  facts: PageOutputFacts,
  publishedPages: number,
  counting: CountingSettings,
  moduleSettings: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  instanceSettings: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
): Map<string, ModuleVerdict> {
  const out = new Map<string, ModuleVerdict>();
  for (const m of facts.modules) {
    const ms = moduleSettings.get(m.moduleId);
    const settings: ModuleSettings | undefined = ms
      ? {
          mode: (ms.mode as SearchMode) ?? "auto",
          homePage: (ms.home_page as string | null) ?? null,
        }
      : undefined;
    const instanceMode = m.contentInstanceId
      ? (instanceSettings.get(m.contentInstanceId)?.mode as SearchMode | undefined)
      : undefined;
    out.set(
      placementKey(m.moduleId, m.contentInstanceId),
      moduleWeighting(m, facts.pageId, publishedPages, counting, settings, instanceMode),
    );
  }
  return out;
}

/** The configuration paths of the lists the profile reads (`runInputs.lists`). */
export const PROFILE_LISTS = {
  synonyms: "lists.synonyms",
  bestBets: "lists.best_bets",
  suggestions: "lists.suggestions",
  protectedTerms: "lists.protected_terms",
} as const;

/** A run input list's entries, flat (none when the configuration names no list). */
function listEntries(run: ContentFeedRunInputs, path: string): ListEntry[] {
  const flat: ListEntry[] = [];
  const walk = (items: readonly ContentFeedListEntry[]) => {
    for (const it of items) {
      flat.push({ node: it.node, values: it.values });
      walk(it.children);
    }
  };
  walk(run.lists[path]?.items ?? []);
  return flat;
}

/** Most known queries per language the profile carries. */
const KNOWN_QUERIES_PER_LANGUAGE = 200;

/** The approved popular queries per language, for the profile's known queries. */
async function knownQueries(ctx: Ctx): Promise<Record<string, string[]>> {
  if (!ctx.adminQuery) return {};
  const rows = await ctx.adminQuery.list<"popular_queries", { text: string; lang: string }>(
    "popular_queries",
    { status: "approved", limit: 1000 },
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    const lang = r.lang.split("-")[0] as string;
    const list = out[lang] ?? [];
    out[lang] = list;
    if (list.length < KNOWN_QUERIES_PER_LANGUAGE && !list.includes(r.text)) list.push(r.text);
  }
  return out;
}

/** The feed handler. */
export async function observe(ctx: Ctx, args: ContentFeedArgs): Promise<ObserveResult> {
  if (!ctx.config) throw new Error("site-search: its configuration is not readable");
  const { pages, anchors } = collectionsOf(ctx);
  const values = await ctx.config.get();
  const counting = countingOf(values);
  const resultsPage = (values.results_page as string | null) ?? null;
  const delivered: PageOutputFacts[] = [];
  const moduleSettings = new Map<string, Readonly<Record<string, unknown>>>();
  const instanceSettings = new Map<string, Readonly<Record<string, unknown>>>();
  const pageSettings = new Map<string, Readonly<Record<string, unknown>>>();
  for (const p of args.pages) {
    if (!p.output)
      throw new Error("site-search: a page came without its output (subscribe to details: output)");
    delivered.push(p.output);
    for (const [id, v] of Object.entries(p.settings?.modules ?? {})) moduleSettings.set(id, v);
    for (const [id, v] of Object.entries(p.settings?.contentInstances ?? {}))
      instanceSettings.set(id, v);
    if (p.settings?.page) pageSettings.set(p.pageId, p.settings.page);
  }
  const placement = new Map<string, number>();
  for (const p of delivered) for (const m of p.modules) placement.set(m.moduleId, m.placementCount);
  // S3 (#1876, `chrome: "items"`): a page whose only change is its chrome
  // comes as a reference change; its document and own links stay.
  for (const c of args.chromeChanges)
    for (const m of c.modules) placement.set(m.moduleId, m.placementCount);

  // What the index holds for these pages: a page whose document and
  // anchor texts come out the same is not written again (an edit of the
  // footer, which changes every page's HTML, writes nothing). Changes no
  // index holds yet make the comparison unsafe: then everything is written.
  const before = await pages.getMany(delivered.map((p) => p.pageId));
  const trust = !before.pending;

  const upserts: CollectionDocInput[] = [];
  const excluded: string[] = [];
  const anchorDocs = new Map<string, AnchorDoc | BlockDoc>();
  const anchorSources = new Set<string>();
  const chrome = new Map<string, AnchorDoc[]>();
  const report = new Map<string, ModuleReportRow>();
  for (const facts of delivered) {
    const all = anchorDocuments(facts, {
      chromeLinks: counting.chromeLinks,
      placementOf: (id) => placement.get(id) ?? 1,
    });
    const own = all.filter((d) => d.values.source === `p:${facts.pageId}`);
    for (const d of all)
      if (d.values.source.startsWith("m:")) {
        const list = chrome.get(d.values.source.slice(2)) ?? [];
        if (!list.some((x) => x.id === d.id)) list.push(d);
        chrome.set(d.values.source.slice(2), list);
      }
    for (const m of facts.modules)
      if (m.zone === "layout" && !chrome.has(m.moduleId)) chrome.set(m.moduleId, []);
    const anchorsDigest = digestOf(own.map((d) => [d.id, d.values.text]).sort());
    const old = before.docs.get(facts.pageId);
    const ownChanged = !trust || old?.values.anchors_digest !== anchorsDigest;
    const exclusion = pageExclusion(facts, {
      resultsPage,
      excluded: pageSettings.get(facts.pageId)?.excluded === true,
    });
    if (exclusion) {
      // No document keeps its anchor digest, so its texts are always rewritten.
      anchorSources.add(`p:${facts.pageId}`);
      for (const d of own) anchorDocs.set(d.id, d);
      if (!trust || old) excluded.push(facts.pageId);
      continue;
    }
    if (ownChanged) {
      anchorSources.add(`p:${facts.pageId}`);
      for (const d of own) anchorDocs.set(d.id, d);
    }
    const verdicts = verdictsOf(
      facts,
      args.publishedPageCount,
      counting,
      moduleSettings,
      instanceSettings,
    );
    for (const m of facts.modules) {
      const v = verdicts.get(placementKey(m.moduleId, m.contentInstanceId)) as ModuleVerdict;
      // A module's verdict differs only between its home page and the
      // rest; the report shows how it counts on the other pages.
      if (v.reason === "home-page" && report.has(m.moduleId)) continue;
      report.set(m.moduleId, {
        moduleId: m.moduleId,
        name: m.name,
        zone: m.zone,
        placement: m.contentPlacementCount,
        weighting: v.weighting,
        reason: v.reason,
      });
    }
    const doc = pageDocument(facts, verdicts);
    const digest = digestOf(doc.values);
    if (!trust || old?.values.digest !== digest || ownChanged)
      upserts.push({ ...doc, values: { ...doc.values, digest, anchors_digest: anchorsDigest } });
  }
  // S3 (#1876): the chrome's parts come once per call, apart from the pages
  // that show them; their blocks' links count as each page's did.
  const shown: { lang: string; hashes: readonly string[]; modules: PageOutputFacts["modules"] }[] =
    [
      ...args.pages.map((p) => ({
        lang: p.output?.lang ?? "",
        hashes: [...(p.chrome?.before ?? []), ...(p.chrome?.after ?? [])],
        modules: p.output?.modules ?? [],
      })),
      ...args.chromeChanges.map((c) => ({
        lang: c.lang,
        hashes: [...c.chrome.before, ...c.chrome.after],
        modules: c.modules,
      })),
    ];
  for (const s of shown) {
    for (const m of s.modules)
      if (m.zone === "layout" && !chrome.has(m.moduleId)) chrome.set(m.moduleId, []);
    for (const hash of s.hashes) {
      const part = args.chrome[hash];
      if (!part?.output)
        throw new Error(
          `site-search: chrome part ${hash} came without its output facts (a host fault, report it with bug_report)`,
        );
      for (const d of chromeAnchorDocuments(part.output.links, s.lang || "und", {
        chromeLinks: counting.chromeLinks,
        placementOf: (id) => placement.get(id) ?? 1,
      })) {
        const moduleId = d.values.source.slice(2);
        const list = chrome.get(moduleId) ?? [];
        if (!list.some((x) => x.id === d.id)) list.push(d);
        chrome.set(moduleId, list);
      }
    }
  }
  // A navigation block's links: replaced only when they differ from what
  // the index holds (its state document's digest, #1666).
  const held = await heldBlocks(anchors, [...chrome.keys()]);
  for (const [moduleId, docs] of chrome) {
    const d = digestOf(docs.map((x) => [x.id, x.values.text, x.values.sources]).sort());
    if (held.pending || held.digests.get(moduleId) !== d) {
      anchorSources.add(`m:${moduleId}`);
      for (const x of docs) anchorDocs.set(x.id, x);
      anchorDocs.set(blockDocId(moduleId), blockDocument(moduleId, d));
    }
  }
  // The links of these pages and blocks replace what they said before, as
  // one change (the index removes, then adds).
  const anchorReplaces: { field: string; values: string[]; docs: CollectionDocInput[] }[] = [];
  if (anchorSources.size > 0)
    anchorReplaces.push({
      field: "source",
      values: [...anchorSources],
      docs: [...anchorDocs.values()],
    });
  const pageDeletes = [...excluded];

  const notes: string[] = [];
  let pageProfile: Record<string, unknown> | undefined;
  let anchorProfile: Record<string, unknown> | undefined;
  // Pages gone come on the last calls of a Stage or a pass, the final one
  // included (at most FEED_REMOVED_PER_CALL a call).
  if (args.removed.length > 0) {
    pageDeletes.push(...args.removed);
    // What the page said goes. What other pages and blocks say about it
    // stays with them (their digests describe it): the search ignores a
    // link to a page the index does not hold, and when the page comes
    // back, the links to it count again without anyone rewriting them.
    anchorReplaces.push({
      field: "source",
      values: args.removed.map((id) => `p:${id}`),
      docs: [],
    });
  }
  if (args.final) {
    const goneModules = args.placementChanges.filter((c) => c.after === 0);
    if (goneModules.length > 0)
      anchorReplaces.push({
        field: "source",
        values: goneModules.map((c) => `m:${c.moduleId}`),
        docs: [],
      });
    const built = buildProfile(
      profileConfigOf(values),
      {
        synonyms: listEntries(args.run, PROFILE_LISTS.synonyms),
        bestBets: listEntries(args.run, PROFILE_LISTS.bestBets),
        suggestions: listEntries(args.run, PROFILE_LISTS.suggestions),
        protectedTerms: listEntries(args.run, PROFILE_LISTS.protectedTerms),
      },
      ALL_LANGUAGES,
      // The pinned pages are checked by the Stage audit's test queries.
      { has: () => true },
    );
    notes.push(...built.notes);
    // #1785 — the approved popular queries travel in the profile: with
    // semantic search the index embeds them, and the gateway answers them
    // without loading its query model.
    pageProfile = { ...built.profile, knownQueries: await knownQueries(ctx) };
    const anchorWeight = profileConfigOf(values).anchorWeight;
    anchorProfile = {
      ...built.profile,
      weights: { text: anchorWeight },
      boosts: [],
      bestBets: {},
      suggestions: {},
    };
  }
  const docs = (d: readonly CollectionDocInput[]) => d as unknown as Record<string, unknown>[];
  const pagesWrite = {
    ...(pageDeletes.length > 0 ? { delete: pageDeletes } : {}),
    ...(upserts.length > 0 ? { upsert: docs(upserts) } : {}),
    ...(pageProfile ? { profile: pageProfile } : {}),
  };
  const anchorsWrite = {
    ...(anchorReplaces.length > 0
      ? { replace: anchorReplaces.map((r) => ({ ...r, docs: docs(r.docs) })) }
      : {}),
    ...(anchorProfile ? { profile: anchorProfile } : {}),
  };
  const collections = {
    ...(Object.keys(anchorsWrite).length > 0 ? { anchors: anchorsWrite } : {}),
    ...(Object.keys(pagesWrite).length > 0 ? { pages: pagesWrite } : {}),
  };
  return {
    indexed: upserts.length,
    excluded: excluded.length,
    anchors: anchorDocs.size,
    modules: [...report.values()],
    notes,
    answer: Object.keys(collections).length > 0 ? { collections } : {},
  };
}
