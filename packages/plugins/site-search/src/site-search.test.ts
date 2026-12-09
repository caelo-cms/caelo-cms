// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type CollectionDocInput,
  type ContentFeedAnswer,
  type ContentFeedArgs,
  configDefaults,
  indexCheckedQuery,
  manifestFromDefinition,
  type PageOutputFacts,
  type PageOutputModule,
  type PlacementChange,
  parseConfigSchema,
  pluginManifest,
} from "@caelo-cms/plugin-sdk";
import { SITE_SEARCH_CONFIG } from "./config.js";
import { anchorDocuments, normalizeAnchorText, pageDocument, sectionsOf } from "./documents.js";
import plugin from "./index.js";
import { aggregate, isPopularCandidate } from "./learn.js";
import { type ModuleReportRow, verdictsOf } from "./observe.js";
import { listSearches } from "./searches.js";
import { COUNTING_SOURCE, POPULAR_SOURCE, WINDOW_DAYS } from "./tables.js";
import { RESULTS_TEMPLATE, SITE_SEARCH_TEMPLATES } from "./template.js";
import { searchWriteHints } from "./write-hints.js";

/** A Stage's call as the tests write it: the pages' facts, the run, the final call's lists. */
interface StageCall {
  readonly runId: string;
  readonly pages: readonly PageOutputFacts[];
  readonly removed: readonly string[];
  readonly placementChanges: readonly PlacementChange[];
  readonly final: boolean;
  readonly publishedPageCount: number;
}

/** The collection handles of a fake context, as core applies an answer to them. */
interface FakeCollections {
  readonly collections: Record<
    string,
    {
      replace(
        field: string,
        values: readonly string[],
        docs: readonly CollectionDocInput[],
      ): Promise<void>;
      delete(ids: readonly string[]): Promise<void>;
      upsert(docs: readonly CollectionDocInput[]): Promise<void>;
      setProfile(profile: unknown): Promise<void>;
    }
  >;
}

/**
 * The feed handler called as core calls it (each page with its output and
 * the plugin's settings, which the fake keeps empty), and its answer
 * stored as core stores it: per collection the replacements, the deletes,
 * the upserts, the profile.
 */
async function observeOp(ctx: unknown, a: StageCall): Promise<ContentFeedAnswer> {
  const args: ContentFeedArgs = {
    feed: "stage",
    subscription: "pages",
    runId: a.runId,
    pass: null,
    pages: a.pages.map((output) => ({
      pageId: output.pageId,
      output,
      settings: { page: {}, modules: {}, contentInstances: {} },
      ownRows: {},
    })),
    removed: a.removed,
    placementChanges: a.placementChanges,
    final: a.final,
    publishedPageCount: a.publishedPageCount,
    run: { lists: {}, ownTables: {} },
    more: null,
    chrome: {},
    chromeChanges: [],
  };
  const answer = (await (plugin.operations.observe as (c: unknown, x: unknown) => Promise<unknown>)(
    ctx,
    args,
  )) as ContentFeedAnswer;
  const handles = (ctx as FakeCollections).collections;
  for (const [name, write] of Object.entries(answer.collections ?? {})) {
    const h = handles[name];
    if (!h) throw new Error(`answered entries of an undeclared collection ${name}`);
    for (const r of write.replace ?? [])
      await h.replace(r.field, r.values, r.docs as unknown as CollectionDocInput[]);
    if ((write.delete ?? []).length > 0) await h.delete(write.delete ?? []);
    if ((write.upsert ?? []).length > 0)
      await h.upsert((write.upsert ?? []) as unknown as CollectionDocInput[]);
    if (write.profile) await h.setProfile(write.profile);
  }
  return answer;
}

import { buildProfile, linkedPageId } from "./profile.js";
import { moduleReportWrites, type StoredModuleRow } from "./report.js";
import { moduleWeighting, pageExclusion } from "./rules.js";
import { RUNTIME_JS } from "./runtime.js";
import {
  hashSearchUrl,
  RUNTIME_LOGIC,
  searchQueryOf,
  searchRetryDelayMs,
} from "./runtime-logic.js";

const COUNTING = { fullMax: 10, reducedMax: 49, chromeLinks: true };

const mod = (over: Partial<PageOutputModule>): PageOutputModule => ({
  moduleId: "m",
  name: "Block",
  kind: "content",
  zone: "page",
  contentInstanceId: null,
  placementCount: 1,
  ...over,
  contentPlacementCount: over.contentPlacementCount ?? over.placementCount ?? 1,
});

const text = (t: string, over: Partial<PageOutputFacts["texts"][number]> = {}) => ({
  text: t,
  moduleId: "m-body",
  contentInstanceId: null,
  listItem: null,
  pluginSlug: null,
  pluginSource: null,
  source: "text",
  heading: null,
  anchor: null,
  inForm: false,
  inLink: false,
  ...over,
});

function facts(over: Partial<PageOutputFacts> = {}): PageOutputFacts {
  return {
    pageId: "p-preise",
    url: "https://example.com/preise/",
    path: "/preise/",
    lang: "de",
    title: "Preise",
    shortTitle: null,
    metaDescription: "Was es kostet.",
    pageType: "product",
    properties: {},
    terms: { tags: ["t1"] },
    breadcrumb: ["Start", "Preise"],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: [
      mod({ moduleId: "m-body", placementCount: 1 }),
      mod({ moduleId: "m-teaser", placementCount: 300 }),
      mod({ moduleId: "m-footer", zone: "layout", kind: "chrome", placementCount: 400 }),
    ],
    texts: [
      text("Pakete", { heading: 2, anchor: "pakete" }),
      text("Für Agenturen, monatlich kündbar.", { anchor: "pakete" }),
      text("Jetzt testen", { moduleId: "m-teaser" }),
      text("Impressum Datenschutz", { moduleId: "m-footer" }),
      text("E-Mail", { inForm: true }),
      text("Bewertungen", { pluginSlug: "ratings", pluginSource: "stars" }),
    ],
    links: [
      {
        href: "/kontakt/",
        path: "/kontakt/",
        targetPageId: "p-kontakt",
        text: "Kontakt",
        moduleId: "m-footer",
        zone: "layout",
        pluginSlug: null,
        pluginSource: null,
      },
      {
        href: "/blog/",
        path: "/blog/",
        targetPageId: "p-blog",
        text: "Unser Blog",
        moduleId: "m-body",
        zone: "page",
        pluginSlug: null,
        pluginSource: null,
      },
      {
        href: "https://x.org",
        path: null,
        targetPageId: null,
        text: "extern",
        moduleId: "m-body",
        zone: "page",
        pluginSlug: null,
        pluginSource: null,
      },
    ],
    outputHash: "h",
    ...over,
  };
}

describe("the manifest", () => {
  it("validates as a plugin manifest", () => {
    const r = pluginManifest.safeParse(manifestFromDefinition(plugin as never));
    if (!r.success) throw new Error(JSON.stringify(r.error.issues.slice(0, 5)));
    expect(r.data.collections?.pages?.fields.sections?.kind).toBe("passages");
  });

  it("is manifest format 2 with no format-1 field left (epic #1893)", () => {
    const m = pluginManifest.parse(manifestFromDefinition(plugin as never));
    expect(m.manifestFormat).toBe(2);
    expect(m.requestedCapabilities).toContain("list_sources");
    // The format-1 names, so an install's rows move with the legacy step.
    expect(Object.keys(m.tables ?? {}).sort()).toEqual([
      "index_report",
      "insights",
      "module_counting",
      "popular_queries",
      "search_events",
    ]);
  });

  it("collects visitors' searches for the learning window; everything else stays in the admin without a draft", () => {
    const m = pluginManifest.parse(manifestFromDefinition(plugin as never));
    const events = m.tables?.search_events;
    expect(events?.direction).toEqual({ collect: { within: "1h" } });
    expect(events?.retention).toEqual({ live: `${WINDOW_DAYS}d` });
    expect(events?.dailyCap).toBeGreaterThan(0);
    // `record` inserts exactly what visitors send; nothing team-decided.
    const record = m.publicOperations?.find((o) => o.name === "record");
    expect(record?.writes).toEqual(["search_events"]);
    expect(record?.reads).toEqual([]);
    expect(events?.visitors?.insert?.slice().sort()).toEqual(
      ["day", "kind", "lang", "previous", "results", "target", "text"].sort(),
    );
    for (const t of ["module_counting", "index_report", "popular_queries", "insights"])
      expect(m.tables?.[t]?.direction).toEqual({ adminOnly: { draft: false } });
  });

  it("counts only while the released switch is on, which the gateway may read", () => {
    const m = pluginManifest.parse(manifestFromDefinition(plugin as never));
    const run = m.publicOperations?.find((o) => o.name === "record")?.run as {
      onlyIf?: unknown;
    };
    expect(run.onlyIf).toEqual({
      config: "popular_suggestions",
      equals: true,
      answer: { recorded: true },
    });
    const leaf = SITE_SEARCH_CONFIG.popular_suggestions as {
      visitorVisible?: boolean;
      scope?: string;
      gate?: string;
    };
    expect(leaf.visitorVisible).toBe(true);
    expect(leaf.scope).toBe("release");
    expect(leaf.gate).toBe("approval");
  });

  it("puts the approved popular queries and the counting switch on the page as declared data", () => {
    const m = pluginManifest.parse(manifestFromDefinition(plugin as never));
    const sources = new Map((m.listSources ?? []).map((s) => [s.name, s]));
    const popular = sources.get(POPULAR_SOURCE) as { from?: Record<string, unknown> } | undefined;
    expect(popular?.from).toMatchObject({
      table: "popular_queries",
      key: "site",
      where: { status: "approved" },
      when: { config: "popular_suggestions", equals: true },
    });
    const counting = sources.get(COUNTING_SOURCE) as { from?: Record<string, unknown> } | undefined;
    expect(counting?.from).toEqual({ config: { counting: "popular_suggestions" } });
    const template = m.moduleTemplates?.find((t) => t.name === RESULTS_TEMPLATE);
    expect(template?.sources.slice().sort()).toEqual([COUNTING_SOURCE, POPULAR_SOURCE].sort());
    expect(m.writeHintsOperation).toBe("write_hints");
    expect(m.operations).toContain("write_hints");
  });

  it("ships a Search queries view over the collected rows, with Live/Test and paging", () => {
    const m = pluginManifest.parse(manifestFromDefinition(plugin as never));
    const section = m.adminPanels
      ?.flatMap((p) => p.sections)
      .find((s) => s.kind === "table" && s.id === "searches") as
      | {
          operation: string;
          environments?: { arg: string };
          paging?: { nextCursorKey?: string };
          columns: { key: string }[];
        }
      | undefined;
    expect(section?.operation).toBe("list_searches");
    expect(section?.environments).toEqual({ arg: "environment" });
    expect(section?.paging?.nextCursorKey).toBe("nextCursor");
    expect(section?.columns.map((c) => c.key)).toEqual(
      expect.arrayContaining(["text", "lang", "day", "results", "kind"]),
    );
    const tool = m.tools?.find((t) => t.name === "list_site_searches");
    expect(tool?.operationName).toBe("list_searches");
  });

  it("never promises an approval within minutes: it waits for the next Publish live", () => {
    const m = manifestFromDefinition(plugin as never);
    expect(JSON.stringify(m)).not.toMatch(/within minutes/);
    expect(JSON.stringify(plugin.skills)).not.toMatch(/within minutes/);
  });
});

describe("the results template and the write hints", () => {
  const template = SITE_SEARCH_TEMPLATES[0];
  it("carries the whole results contract, the counting marker and the popular list", () => {
    expect(template?.html).toContain("data-caelo-search-results");
    expect(template?.html).toContain("data-caelo-search-list");
    expect(template?.html).toContain("<template data-caelo-search-hit>");
    expect(template?.html).toContain(`{{#${COUNTING_SOURCE}}}{{#counting}}`);
    expect(template?.html).toContain(`{{#${POPULAR_SOURCE}}}`);
    expect(template?.js).toBeUndefined();
  });

  it("finds nothing to say about the template itself", () => {
    expect(
      searchWriteHints([{ kind: "module", moduleId: "m", html: template?.html ?? "", fields: [] }]),
    ).toEqual([]);
  });

  it("names the old placeholder, a missing list, the missing counting marker and popular list", () => {
    const hints = searchWriteHints([
      {
        kind: "module",
        moduleId: "m",
        html: '<section data-caelo-search-results><p data-caelo-search-summary></p></section><div data-caelo-plugin="site-search" data-page-id="{{page.id}}"></div>',
        fields: [],
      },
    ]);
    expect(hints.some((h) => h.includes("placeholder shows nothing"))).toBe(true);
    expect(hints.some((h) => h.includes("data-caelo-search-list"))).toBe(true);
    expect(hints.some((h) => h.includes("never counts a search"))).toBe(true);
    expect(hints.some((h) => h.includes("no popular searches"))).toBe(true);
    expect(hints.length).toBeLessThanOrEqual(5);
  });

  it("asks a search form for a field it can read, and says nothing to other modules", () => {
    expect(
      searchWriteHints([
        {
          kind: "module",
          moduleId: "m",
          html: '<form data-caelo-search action="/suche/"></form>',
          fields: [],
        },
      ]),
    ).toHaveLength(1);
    expect(
      searchWriteHints([
        {
          kind: "module",
          moduleId: "m",
          html: '<form data-caelo-search action="/suche/"><input name="q"></form><p>Hallo</p>',
          fields: [],
        },
      ]),
    ).toEqual([]);
  });
});

describe("what counts (rules)", () => {
  const w = (m: PageOutputModule, pageId = "p", settings?: Parameters<typeof moduleWeighting>[4]) =>
    moduleWeighting(m, pageId, 10_000, COUNTING, settings, undefined).weighting;
  it("a module on 5 pages counts fully, on 30 reduced, on 300 only on its home page", () => {
    expect(w(mod({ placementCount: 5 }))).toBe("full");
    expect(w(mod({ placementCount: 30 }))).toBe("reduced");
    expect(w(mod({ placementCount: 300 }))).toBe("none");
    expect(w(mod({ placementCount: 300 }), "home", { mode: "auto", homePage: "home" })).toBe(
      "full",
    );
  });
  it("more than half of a small site's pages is the last step from 11 pages on", () => {
    expect(
      moduleWeighting(mod({ placementCount: 12 }), "p", 20, COUNTING, undefined, undefined)
        .weighting,
    ).toBe("none");
    expect(
      moduleWeighting(mod({ placementCount: 10 }), "p", 15, COUNTING, undefined, undefined)
        .weighting,
    ).toBe("full");
  });
  it("chrome text never counts (S3, #1876); templates always; explicit modes win", () => {
    expect(w(mod({ zone: "layout", placementCount: 3 }))).toBe("none");
    // The layout's chrome comes apart from the page: neither a home page
    // nor an explicit mode makes its text a page's.
    expect(w(mod({ zone: "layout" }), "contact", { mode: "auto", homePage: "contact" })).toBe(
      "none",
    );
    expect(w(mod({ zone: "layout" }), "p", { mode: "full", homePage: null })).toBe("none");
    expect(w(mod({ zone: "template", placementCount: 5000 }))).toBe("full");
    expect(w(mod({ placementCount: 300 }), "p", { mode: "full", homePage: null })).toBe("full");
    expect(
      moduleWeighting(
        mod({ placementCount: 2, contentInstanceId: "ci" }),
        "p",
        10,
        COUNTING,
        { mode: "full", homePage: null },
        "never",
      ).weighting,
    ).toBe("none");
  });
  it("leaves out noindex, 404, the results page and excluded pages", () => {
    expect(pageExclusion(facts({ noindex: true }), { resultsPage: null, excluded: false })).toBe(
      "noindex",
    );
    expect(
      pageExclusion(facts({ notFoundPage: true }), { resultsPage: null, excluded: false }),
    ).toBe("not-found-page");
    expect(pageExclusion(facts(), { resultsPage: "p-preise", excluded: false })).toBe(
      "results-page",
    );
    expect(pageExclusion(facts(), { resultsPage: null, excluded: true })).toBe("excluded");
    expect(pageExclusion(facts(), { resultsPage: null, excluded: false })).toBeNull();
  });
});

describe("documents", () => {
  it("builds sections from counted text, never form fields, plugin regions or chrome", () => {
    const f = facts();
    const verdicts = new Map([
      ["m-body", { weighting: "full" as const, reason: "own" as const }],
      ["m-teaser", { weighting: "reduced" as const, reason: "few-pages" as const }],
      ["m-footer", { weighting: "none" as const, reason: "chrome" as const }],
    ]);
    const doc = pageDocument(f, verdicts);
    // The address links name it by (anchors' targets), next to its own URL.
    expect([doc.values.url, doc.values.site_path]).toEqual(["/preise/", "/preise"]);
    expect(doc.values.sections).toEqual([
      { anchor: "pakete", heading: "Pakete", text: "Für Agenturen, monatlich kündbar." },
    ]);
    expect(doc.values.reduced).toEqual([{ anchor: "", heading: "", text: "Jetzt testen" }]);
    expect(JSON.stringify(doc)).not.toContain("Impressum");
    expect(JSON.stringify(doc)).not.toContain("E-Mail");
    expect(JSON.stringify(doc)).not.toContain("Bewertungen");
    expect(doc.values.terms).toEqual(["tags:t1"]);
  });
  it("counts no text and no link of a comments region (plugin page data, epic #1893)", () => {
    // As core reads a page whose module shows the approved comments: the
    // module's heading is its own, the rows' text and links the plugin's.
    const region = {
      moduleId: "m-body",
      pluginSlug: "comments",
      pluginSource: "approved_comments",
    };
    const f = facts({
      texts: [
        text("Kommentare", { heading: 2, anchor: "kommentare" }),
        text("Ann", { ...region, anchor: "kommentare" }),
        text("Zauberwort im Kommentar", { ...region, anchor: "kommentare" }),
      ],
      links: [
        {
          href: "/blog/",
          path: "/blog/",
          targetPageId: "p-blog",
          text: "Zauberwort Blog",
          contentInstanceId: null,
          zone: "page",
          ...region,
        },
      ],
    });
    const doc = pageDocument(f, new Map([["m-body", { weighting: "full", reason: "own" }]]));
    expect(doc.values.sections).toEqual([
      { anchor: "kommentare", heading: "Kommentare", text: "" },
    ]);
    expect(JSON.stringify(doc)).not.toContain("Zauberwort");
    expect(anchorDocuments(f, { chromeLinks: true, placementOf: () => 1 })).toEqual([]);
  });
  it("starts a section at every heading", () => {
    const f = facts({
      texts: [text("A", { heading: 2 }), text("one"), text("B", { heading: 2 }), text("two")],
    });
    expect(sectionsOf(f, () => true).map((s) => s.heading)).toEqual(["A", "B"]);
  });
  it("turns site links into anchor documents; navigation links once per block", () => {
    // A link names an address: the search finds the page there when it runs.
    const docs = anchorDocuments(facts(), { chromeLinks: true, placementOf: () => 400 });
    expect(docs.map((d) => [d.values.source, d.values.target, d.values.sources]).sort()).toEqual([
      ["m:m-footer", "/kontakt", 400],
      ["p:p-preise", "/blog", 1],
    ]);
    expect(anchorDocuments(facts(), { chromeLinks: false, placementOf: () => 1 })).toHaveLength(1);
    expect(normalizeAnchorText("  Unser   Blog!  ")).toBe("unser blog");
  });
  it("each placement of one design counts by its own content's settings", () => {
    const f = facts({
      modules: [
        mod({ moduleId: "m-text", contentInstanceId: "ci-a" }),
        mod({ moduleId: "m-text", contentInstanceId: "ci-b" }),
      ],
      texts: [
        text("Erster Block", { moduleId: "m-text", contentInstanceId: "ci-a" }),
        text("Zweiter Block", { moduleId: "m-text", contentInstanceId: "ci-b" }),
      ],
    });
    const verdicts = verdictsOf(
      f,
      100,
      COUNTING,
      new Map(),
      new Map([["ci-b", { mode: "never" }]]),
    );
    const doc = pageDocument(f, verdicts);
    const words = JSON.stringify(doc.values.sections);
    expect(words).toContain("Erster Block");
    expect(words).not.toContain("Zweiter Block");
  });

  it("a navigation block yields its whole link set on every page, its link to that page included", () => {
    const nav = (target: string, label: string) => ({
      href: `/${target}/`,
      path: `/${target}/`,
      targetPageId: target,
      text: label,
      moduleId: "m-nav",
      zone: "layout" as const,
      pluginSlug: null,
    });
    const selfLink = {
      href: "/a/",
      path: "/a/",
      targetPageId: "a",
      text: "Hier",
      moduleId: "m-body",
      zone: "page" as const,
      pluginSlug: null,
    };
    const on = (pageId: string) =>
      anchorDocuments(
        facts({ pageId, links: [nav("a", "Preise"), nav("b", "Kontakt"), selfLink] }),
        { chromeLinks: true, placementOf: () => 2 },
      )
        .filter((d) => d.values.source === "m:m-nav")
        .map((d) => d.id)
        .sort();
    // Delivering only page A must not drop the block's link to A.
    expect(on("a")).toEqual(on("b"));
    expect(on("a")).toHaveLength(2);
    // A page's own link to itself still says nothing about it.
    const own = anchorDocuments(facts({ pageId: "a", path: "/a/", links: [selfLink] }), {
      chromeLinks: true,
      placementOf: () => 1,
    });
    expect(own).toEqual([]);
  });
});

describe("the profile", () => {
  const config = {
    reducedWeight: 0.3,
    titleWeight: 3,
    anchorWeight: 1.5,
    typos: true,
    crossLanguage: false,
    pageTypeWeights: { product: 1.5 },
    semantic: { enabled: false, weight: 1 },
  };
  it("turns the lists into synonyms, pinned results, start questions and protected words", () => {
    const pageRef = "caelo:page/11111111-1111-4111-8111-111111111111";
    const r = buildProfile(
      config,
      {
        synonyms: [
          { node: "synonym", values: { words: "Kosten, Preise", lang: "de" } },
          {
            node: "synonym",
            values: { words: "seo, suchmaschinenoptimierung", one_way: true, lang: "de" },
          },
          { node: "synonym", values: { words: "allein" } },
        ],
        bestBets: [
          { node: "bet", values: { query: "Angebot", target_page: { href: pageRef }, lang: "de" } },
          { node: "bet", values: { query: "Angebot", target_page: { href: "https://x.org" } } },
        ],
        suggestions: [{ node: "suggestion", values: { text: "Was kostet es?", lang: "de" } }],
        protectedTerms: [{ node: "term", values: { word: "searchVIU" } }],
      },
      ["de"],
      { has: () => true },
    );
    expect(r.profile.synonyms?.de?.kosten).toEqual(["Preise"]);
    expect(r.profile.synonyms?.de?.preise).toEqual(["Kosten"]);
    expect(r.profile.synonyms?.de?.seo).toEqual(["suchmaschinenoptimierung"]);
    expect(r.profile.synonyms?.de?.suchmaschinenoptimierung).toBeUndefined();
    expect(r.profile.bestBets?.de).toEqual([
      { query: "Angebot", ids: ["11111111-1111-4111-8111-111111111111"] },
    ]);
    expect(r.profile.suggestions?.de).toEqual([{ text: "Was kostet es?", source: "curated" }]);
    expect(r.profile.protectedTerms).toEqual(["searchviu"]);
    expect(r.profile.boosts).toEqual([{ field: "page_type", values: { product: 1.5 } }]);
    expect(r.notes).toHaveLength(2);
    expect(linkedPageId({ href: `${pageRef}#x` })).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("counting visitors' searches", () => {
  it("calls a query popular after 5 searches on 3 days that found something", () => {
    const ev = (day: string, results = 3) =>
      ({
        kind: "search",
        text: "Preise",
        lang: "de",
        day,
        results,
        target: "",
        previous: "",
      }) as const;
    const { queries } = aggregate([
      ev("2026-11-01"),
      ev("2026-11-01"),
      ev("2026-11-02"),
      ev("2026-11-03"),
      ev("2026-11-03"),
    ]);
    expect(isPopularCandidate(queries[0] as never)).toBe(true);
    const few = aggregate([
      ev("2026-11-01"),
      ev("2026-11-01"),
      ev("2026-11-01"),
      ev("2026-11-01"),
      ev("2026-11-02"),
    ]);
    expect(isPopularCandidate(few.queries[0] as never)).toBe(false);
  });

  it("a search naming the query before it is a reformulation; a first search is none", () => {
    const search = (text: string, previous: string | null) =>
      ({
        kind: "search",
        text,
        lang: "de",
        day: "2026-11-01",
        results: 1,
        target: null,
        previous,
      }) as const;
    const { reformulations, queries } = aggregate([
      search("rabat", null),
      search("rabatte", "rabat"),
      search("Rabatte", "rabat"),
      search("rabatte", "rabatte"),
    ]);
    expect(reformulations).toEqual([{ from: "rabat", to: "rabatte", lang: "de", count: 2 }]);
    expect(queries.find((q) => q.text === "rabatte")?.searches).toBe(3);
  });
});

/** An in-memory stand-in for the host's handles, enough for the observer. */
function fakeCtx() {
  const collections = new Map<string, Map<string, CollectionDocInput>>();
  const calls: { op: string; collection: string; n: number }[] = [];
  const coll = (name: string) => {
    let c = collections.get(name);
    if (!c) {
      c = new Map();
      collections.set(name, c);
    }
    return c;
  };
  const handle = (name: string) => ({
    upsert: async (docs: readonly CollectionDocInput[]) => {
      calls.push({ op: "upsert", collection: name, n: docs.length });
      for (const d of docs) coll(name).set(d.id, d);
    },
    delete: async (ids: readonly string[]) => {
      calls.push({ op: "delete", collection: name, n: ids.length });
      for (const id of ids) coll(name).delete(id);
    },
    replace: async (
      field: string,
      values: readonly string[],
      docs: readonly CollectionDocInput[],
    ) => {
      calls.push({ op: "replace", collection: name, n: docs.length });
      for (const [id, d] of coll(name))
        if (values.includes(String(d.values[field]))) coll(name).delete(id);
      for (const d of docs) coll(name).set(d.id, d);
    },
    get: async (id: string) => coll(name).get(id) ?? null,
    getMany: async (ids: readonly string[]) => ({
      docs: new Map(
        ids.flatMap((id) =>
          coll(name).has(id) ? [[id, coll(name).get(id) as CollectionDocInput]] : [],
        ),
      ),
      pending: false,
    }),
    setProfile: async () => {},
    query: async () => ({ state: "none" as const, error: null, status: 503, body: null }),
  });
  const tables = new Map<string, Record<string, unknown>[]>();
  /** Every private-storage write, one entry per call (a call is one operation). */
  const writes: { op: string; table: string; rows: number }[] = [];
  // The host's read rule in front of list() (#1536): a read no declared
  // index can drive fails here as it would in storage.
  const adminQuery = indexCheckedQuery(plugin, "tables", {
    list: async (
      table: string,
      filter: { anyOf?: Record<string, unknown[]>; limit?: number } = {},
    ) =>
      (tables.get(table) ?? [])
        .filter((r) => Object.entries(filter.anyOf ?? {}).every(([k, vs]) => vs.includes(r[k])))
        .slice(0, filter.limit ?? 1000),
    insert: async (table: string, row: Record<string, unknown>) => {
      writes.push({ op: "insert", table, rows: 1 });
      const id = crypto.randomUUID();
      tables.set(table, [...(tables.get(table) ?? []), { ...row, id }]);
      return { id };
    },
    update: async (table: string, id: string, patch: Record<string, unknown>) => {
      writes.push({ op: "update", table, rows: 1 });
      tables.set(
        table,
        (tables.get(table) ?? []).map((r) => (r.id === id ? { ...r, ...patch } : r)),
      );
    },
    updateMany: async (table: string, ids: readonly string[], patch: Record<string, unknown>) => {
      writes.push({ op: "updateMany", table, rows: ids.length });
      tables.set(
        table,
        (tables.get(table) ?? []).map((r) => (ids.includes(String(r.id)) ? { ...r, ...patch } : r)),
      );
      return { updated: ids.length };
    },
  });
  const values = configDefaults(parseConfigSchema(SITE_SEARCH_CONFIG));
  const ctx = {
    config: {
      get: async () => values,
      entity: async () => ({}),
      entities: async (_k: string, ids: readonly string[]) => new Map(ids.map((id) => [id, {}])),
      configured: async () => [],
    },
    collections: { pages: handle("pages"), anchors: handle("anchors") },
    adminQuery,
    invocation: { origin: "feed", feed: "stage", actorId: "system", stageRunId: "r" },
  };
  return { ctx, collections, calls, coll, tables, writes };
}

/** The link texts of an anchors collection, without the blocks' state documents. */
const linkTexts = (docs: ReadonlyMap<string, CollectionDocInput>): string[] =>
  [...docs.values()]
    .filter((d) => !d.id.startsWith("b:"))
    .map((d) => String(d.values.text))
    .sort();

const args = (pages: PageOutputFacts[], final = false): StageCall => ({
  runId: "r",
  pages,
  removed: [],
  placementChanges: [],
  final,
  publishedPageCount: 1000,
});

describe("the feed handler", () => {
  it("writes a page once, and nothing when it comes again unchanged — a footer edit included", async () => {
    const { ctx, calls, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    expect(coll("pages").size).toBe(1);
    expect(linkTexts(coll("anchors"))).toHaveLength(2);
    calls.length = 0;
    // The footer's text changed (it does not count), its links did not.
    const footerEdited = facts({
      texts: facts().texts.map((t) =>
        t.moduleId === "m-footer" ? { ...t, text: "Impressum · AGB" } : t,
      ),
    });
    const r = await observeOp(ctx, args([footerEdited]));
    expect(r.collections?.pages?.upsert ?? []).toEqual([]);
    expect(calls.filter((c) => c.op !== "replace" || c.n > 0)).toEqual([]);
  });

  it("rewrites the navigation block's anchor texts when its links change", async () => {
    const { ctx, calls, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    calls.length = 0;
    const renamed = facts({
      links: facts().links.map((l) =>
        l.moduleId === "m-footer" ? { ...l, text: "Kontakt & Anfahrt" } : l,
      ),
    });
    await observeOp(ctx, args([renamed]));
    expect(calls.some((c) => c.collection === "anchors" && c.op === "replace")).toBe(true);
    expect(linkTexts(coll("anchors"))).toEqual(["Kontakt & Anfahrt", "Unser Blog"]);
  });

  it("keeps the links to a page taken offline, so they count again when it comes back", async () => {
    const { ctx, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    // Both link targets go offline; the page linking them does not change.
    await observeOp(ctx, { ...args([], true), removed: ["p-kontakt", "p-blog"] });
    expect(linkTexts(coll("anchors"))).toEqual(["Kontakt", "Unser Blog"]);
    // They come back, and the unchanged page is delivered again.
    await observeOp(ctx, args([facts()]));
    expect(linkTexts(coll("anchors"))).toEqual(["Kontakt", "Unser Blog"]);
  });

  it("takes a page gone out of the index on a call before the final one (Codex on #1845)", async () => {
    const { ctx, calls, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    expect(coll("pages").has("p-preise")).toBe(true);
    calls.length = 0;
    // More pages gone than one call takes come first, in calls of their own.
    await observeOp(ctx, { ...args([], false), removed: ["p-preise"] });
    expect(calls.some((c) => c.collection === "pages" && c.op === "delete")).toBe(true);
    expect(coll("pages").has("p-preise")).toBe(false);
  });

  it("writes a navigation block again when the index lost its last write with a failed Stage", async () => {
    const { ctx, calls, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    const indexed = new Map(coll("anchors"));
    const renamed = facts({
      links: facts().links.map((l) =>
        l.moduleId === "m-footer" ? { ...l, text: "Kontakt & Anfahrt" } : l,
      ),
    });
    await observeOp(ctx, args([renamed]));
    // That Stage failed: its writes were discarded, the index holds the old links.
    coll("anchors").clear();
    for (const [id, d] of indexed) coll("anchors").set(id, d);
    calls.length = 0;
    await observeOp(ctx, args([renamed]));
    expect(calls.some((c) => c.collection === "anchors" && c.op === "replace")).toBe(true);
    expect(linkTexts(coll("anchors"))).toEqual(["Kontakt & Anfahrt", "Unser Blog"]);
    // And once the index holds it, the same links write nothing.
    calls.length = 0;
    await observeOp(ctx, args([renamed]));
    expect(calls.filter((c) => c.collection === "anchors")).toEqual([]);
  });

  it("removes an excluded page's document but keeps its links as anchor texts", async () => {
    const { ctx, coll } = fakeCtx();
    await observeOp(ctx, args([facts()]));
    await observeOp(ctx, args([facts({ noindex: true })]));
    expect(coll("pages").size).toBe(0);
    expect(linkTexts(coll("anchors"))).toHaveLength(2);
  });
});

describe("#1707 — the query in the fragment (the code the browser runs)", () => {
  it("reads #q= first, then ?q=, and tells a skip link from a search", () => {
    expect(searchQueryOf("", "#q=Kosten+Preise")).toEqual({
      query: "Kosten Preise",
      anchor: false,
    });
    expect(searchQueryOf("?q=alt", "#q=neu")).toEqual({ query: "neu", anchor: false });
    expect(searchQueryOf("?q=%20Rabatte%20", "")).toEqual({ query: "Rabatte", anchor: false });
    // An emptied fragment query is a query of its own: the results clear.
    expect(searchQueryOf("?q=alt", "#q=")).toEqual({ query: "", anchor: false });
    // A jump on the page is no search: the results stay.
    expect(searchQueryOf("", "#main")).toEqual({ query: "", anchor: true });
    expect(searchQueryOf("?q=Rabatte", "#rabatte")).toEqual({ query: "Rabatte", anchor: true });
    expect(searchQueryOf("", "")).toEqual({ query: "", anchor: false });
  });

  it("sends a hash-mode search to the results page with the query in the fragment only", () => {
    const here = "https://example.com/preise/?utm=x#top";
    expect(hashSearchUrl("/suche/", here, "Kosten & Preise")).toBe("/suche/#q=Kosten+%26+Preise");
    // A q the action carries never reaches the request.
    expect(hashSearchUrl("/suche/?q=alt&lang=de", here, "neu")).toBe("/suche/?lang=de#q=neu");
    // No action: this page (its query string kept, its fragment replaced).
    expect(hashSearchUrl("", here, "neu")).toBe("/preise/?utm=x#q=neu");
    // What it writes, it reads back.
    const u = new URL(hashSearchUrl("/suche/", here, "Größe 10% #1"), here);
    expect(searchQueryOf(u.search, u.hash).query).toBe("Größe 10% #1");
  });

  it("ships that logic, the hash mode and the start event in the browser script", () => {
    expect(() => new Function(RUNTIME_JS)).not.toThrow();
    for (const f of RUNTIME_LOGIC) expect(RUNTIME_JS).toContain(`function ${f.name}(`);
    expect(RUNTIME_JS).toContain('"data-caelo-search-mode"');
    expect(RUNTIME_JS).toContain('"hashchange"');
    expect(RUNTIME_JS).toContain('"caelo-search-start"');
    expect(RUNTIME_JS).toContain('"caelo-search-results"');
    // The address is never rewritten to carry the query.
    expect(RUNTIME_JS).not.toContain("replaceState");
    expect(RUNTIME_JS).not.toContain("pushState");
    expect(RUNTIME_JS).not.toContain("innerHTML");
  });
});

// #1745 — a first search on searchVIU lost its gateway instance and the
// page showed "Suche nicht erreichbar" at once; a failed search is now sent
// once more first (the browser half: e2e site-search-visitor.browser.ts).
describe("a failed search is asked for once more (the code the browser runs)", () => {
  it("retries an answer that never came and a 5xx, after 1 s", () => {
    expect(searchRetryDelayMs(0, null)).toBe(1000);
    for (const status of [500, 502, 503, 504]) expect(searchRetryDelayMs(status, null)).toBe(1000);
  });

  it("waits as long as Retry-After asks, at most 5 s", () => {
    expect(searchRetryDelayMs(503, "2")).toBe(2000);
    expect(searchRetryDelayMs(503, "0")).toBe(0);
    expect(searchRetryDelayMs(503, "60")).toBe(5000);
    // An HTTP date or junk: the default wait.
    expect(searchRetryDelayMs(503, "Wed, 26 Nov 2026 14:18:49 GMT")).toBe(1000);
    expect(searchRetryDelayMs(503, " ")).toBe(1000);
  });

  it("never repeats a request the gateway refused for its own reasons", () => {
    for (const status of [400, 401, 403, 404, 409, 429]) {
      expect(searchRetryDelayMs(status, "1")).toBeNull();
    }
  });

  it("ships the decision in the browser script and repeats at most once", () => {
    expect(RUNTIME_JS).toContain("function searchRetryDelayMs(");
    expect(RUNTIME_JS).toContain("retried ? null : searchRetryDelayMs(");
  });
});

describe("the module counting report (searchVIU, 2026-11-26)", () => {
  /** A site of `n` pages: shared chrome, a teaser on every page, each page's own body. */
  const site = (n: number, published = n): PageOutputFacts[] =>
    Array.from({ length: n }, (_, i) =>
      facts({
        pageId: `p-${i}`,
        url: `https://example.com/p-${i}/`,
        path: `/p-${i}/`,
        modules: [
          mod({ moduleId: "m-header", zone: "layout", kind: "chrome", placementCount: published }),
          mod({ moduleId: "m-footer", zone: "layout", kind: "chrome", placementCount: published }),
          mod({ moduleId: "m-teaser", placementCount: published }),
          mod({ moduleId: `m-body-${i}`, placementCount: 1 }),
        ],
        texts: [text(`Seite ${i}`, { moduleId: `m-body-${i}` })],
        links: [],
      }),
    );

  /** One Stage delivering `pages` in feed calls of `per` pages, as the host batches them. */
  async function stage(
    ctx: unknown,
    runId: string,
    pages: readonly PageOutputFacts[],
    per = 20,
  ): Promise<void> {
    for (let i = 0; i < pages.length; i += per)
      await observeOp(ctx, {
        runId,
        pages: pages.slice(i, i + per),
        removed: [],
        placementChanges: [],
        final: false,
        publishedPageCount: pages.length,
      });
  }

  const reportWrites = (writes: readonly { table: string }[]) =>
    writes.filter((w) => w.table === "module_counting");

  it("writes each module once per Stage, however many calls report it", async () => {
    const { ctx, writes, tables } = fakeCtx();
    await stage(ctx, "r1", site(60));
    // 3 shared modules and 60 bodies; before, every call rewrote the chrome
    // and the teaser: 63 inserts and 6 updates on 60 pages, and on searchVIU
    // about 2,400 writes per Stage.
    expect(reportWrites(writes)).toHaveLength(63);
    expect(reportWrites(writes).every((w) => w.op === "insert")).toBe(true);
    expect(tables.get("module_counting")).toHaveLength(63);
  });

  it("writes nothing when a Stage delivers the whole site again unchanged", async () => {
    const { ctx, writes } = fakeCtx();
    await stage(ctx, "r1", site(60));
    writes.length = 0;
    // A configuration change re-delivers every page (the feed digest's full pass).
    await stage(ctx, "r2", site(60));
    expect(reportWrites(writes)).toEqual([]);
  });

  it("writes rows that change the same way in one call", async () => {
    const { ctx, writes, tables } = fakeCtx();
    await stage(ctx, "r1", site(60));
    writes.length = 0;
    // One page more: the chrome and the teaser sit on 61 pages now.
    await stage(ctx, "r2", site(61));
    const changed = reportWrites(writes);
    expect(changed.filter((w) => w.op === "insert")).toHaveLength(1);
    // The header, the footer and the teaser change alike: one call.
    expect(changed.filter((w) => w.op === "updateMany").map((w) => w.rows)).toEqual([3]);
    const rows = tables.get("module_counting") ?? [];
    expect(rows.find((r) => r.module_id === "m-footer")).toMatchObject({
      placement: 61,
      run_id: "r2",
    });
    // A row nothing changed keeps the Stage that last changed it.
    expect(rows.find((r) => r.module_id === "m-body-0")?.run_id).toBe("r1");
  });
});

describe("moduleReportWrites", () => {
  const row = (over: Partial<StoredModuleRow> = {}): StoredModuleRow => ({
    id: "row-1",
    module_id: "m-footer",
    name: "Footer",
    zone: "layout",
    placement: 300,
    weighting: "none",
    reason: "chrome",
    run_id: "r1",
    ...over,
  });
  const reported = (over: Partial<ModuleReportRow> = {}): ModuleReportRow => ({
    moduleId: "m-footer",
    name: "Footer",
    zone: "layout",
    placement: 300,
    weighting: "none",
    reason: "chrome",
    ...over,
  });

  it("leaves a row alone whose shown columns say the same in another Stage", () => {
    const writes = moduleReportWrites(new Map([["m-footer", row()]]), [reported()], "r2");
    expect(writes).toEqual({ inserts: [], updates: [] });
  });

  it("never lets a home-page verdict replace one this Stage already wrote", () => {
    const home = reported({ weighting: "full", reason: "home-page" });
    // The other pages' batch came first in this Stage: it stays.
    expect(
      moduleReportWrites(new Map([["m-footer", row({ run_id: "r2" })]]), [home], "r2"),
    ).toEqual({ inserts: [], updates: [] });
    // From an earlier Stage, the home page's verdict is the news.
    expect(moduleReportWrites(new Map([["m-footer", row()]]), [home], "r2").updates).toEqual([
      { ids: ["row-1"], patch: { weighting: "full", reason: "home-page", run_id: "r2" } },
    ]);
    // And the other pages' verdict replaces this Stage's home-page one.
    const homeRow = row({ weighting: "full", reason: "home-page", run_id: "r2" });
    expect(
      moduleReportWrites(new Map([["m-footer", homeRow]]), [reported()], "r2").updates,
    ).toEqual([{ ids: ["row-1"], patch: { weighting: "none", reason: "chrome", run_id: "r2" } }]);
  });
});

/**
 * A stand-in for `search_events`' admin twin as the host serves it: the
 * column keeps microseconds, a read hands the time back at milliseconds
 * (as the driver does), `since`/`before` compare strictly against the
 * stored microseconds, and rows of one time come back in no fixed order
 * (here: reverse id order, the worst case for a cursor).
 */
function eventsStore(
  rows: ReadonlyArray<{ id: string; micros: number; environment: string; results: number }>,
) {
  const microsOf = (iso: string) => {
    const m = /^(.*\.\d{3})(\d{0,3})Z$/.exec(iso);
    if (!m) return Date.parse(iso) * 1000;
    return Date.parse(`${m[1]}Z`) * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
  };
  const reads: Record<string, unknown>[] = [];
  const query = indexCheckedQuery(plugin, "tables", {
    list: async (_table: string, f: Record<string, unknown> = {}) => {
      reads.push(f);
      let out = rows.filter(
        (r) =>
          (f.environment === undefined || r.environment === f.environment) &&
          (f.results === undefined || r.results === f.results) &&
          (f.since === undefined || r.micros > microsOf(String(f.since))) &&
          (f.before === undefined || r.micros < microsOf(String(f.before))) &&
          (f.afterId === undefined || r.id > String(f.afterId)),
      );
      out =
        f.orderBy === "id"
          ? out.sort((a, b) => a.id.localeCompare(b.id))
          : out.sort(
              (a, b) =>
                Math.floor(b.micros / 1000) - Math.floor(a.micros / 1000) ||
                b.id.localeCompare(a.id),
            );
      return out.slice(0, Number(f.limit ?? 1000)).map((r) => ({
        id: r.id,
        created_at: new Date(Math.floor(r.micros / 1000)).toISOString(),
        environment: r.environment,
        kind: "search",
        text: `q-${r.id.slice(0, 2)}`,
        lang: "de",
        day: "2026-12-02",
        results: r.results,
        target: null,
        previous: null,
      }));
    },
  });
  return { query, reads };
}

describe("the Search queries view (list_searches)", () => {
  const T = Date.parse("2026-12-02T10:00:00.000Z") * 1000;
  const id = (n: number) => `${String(n).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
  // Four rows in one millisecond (different microseconds), five that share
  // one exact time (rows an older install moved in), and single ones.
  const rows = [
    { id: id(1), micros: T + 9_000_100, environment: "live", results: 3 },
    { id: id(2), micros: T + 5_000_900, environment: "staging", results: 0 },
    { id: id(3), micros: T + 5_000_100, environment: "live", results: 2 },
    { id: id(4), micros: T + 5_000_500, environment: "live", results: 0 },
    { id: id(5), micros: T + 5_000_000, environment: "live", results: 1 },
    ...[6, 7, 8, 9, 10].map((n) => ({
      id: id(n),
      micros: T + 2_000_123,
      environment: "live",
      results: 4,
    })),
    { id: id(11), micros: T + 1_000_000, environment: "live", results: 0 },
  ];

  async function all(input: { environment?: "live" | "staging"; results?: "none" }, limit: number) {
    const { query } = eventsStore(rows);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await listSearches(query, { ...input, limit, ...(cursor ? { cursor } : {}) });
      expect(page.untrusted).toBe(true);
      expect(page.searches.length).toBeLessThanOrEqual(limit);
      seen.push(...page.searches.map((r) => r.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        return seen;
      }
      cursor = page.nextCursor ?? undefined;
      expect(cursor).toBeDefined();
    }
    throw new Error("paging did not end");
  }

  it("shows every row once, newest first, whatever the page size, across a shared millisecond", async () => {
    const want = rows.map((r) => r.id);
    for (const limit of [1, 2, 3, 4, 5, 7, 50]) {
      const seen = await all({}, limit);
      expect(seen.slice().sort()).toEqual(want.slice().sort());
      expect(new Set(seen).size).toBe(seen.length);
      // Newest first by millisecond.
      const ms = seen.map((s) => Math.floor((rows.find((r) => r.id === s)?.micros ?? 0) / 1000));
      expect(ms).toEqual(ms.slice().sort((a, b) => b - a));
    }
  });

  it("filters by site and by searches that found nothing", async () => {
    expect((await all({ environment: "staging" }, 2)).sort()).toEqual([id(2)]);
    expect((await all({ environment: "live" }, 3)).length).toBe(rows.length - 1);
    expect((await all({ results: "none" }, 1)).sort()).toEqual([id(2), id(4), id(11)].sort());
    expect((await all({ environment: "live", results: "none" }, 1)).sort()).toEqual(
      [id(4), id(11)].sort(),
    );
  });

  it("answers the rows in the view's shape, with the environment that marks test data", async () => {
    const { query } = eventsStore(rows);
    const page = await listSearches(query, { environment: "staging" });
    expect(page.searches).toEqual([
      {
        id: id(2),
        createdAt: "2026-12-02T10:00:05.000Z",
        environment: "staging",
        kind: "search",
        text: "q-02",
        lang: "de",
        day: "2026-12-02",
        results: 0,
        target: null,
        previous: null,
      },
    ]);
  });
});

describe("learning from counted searches", () => {
  it("reads only the live site's searches of the learning window", async () => {
    const calls: string[] = [];
    const reads: Record<string, unknown>[] = [];
    const inserted: { table: string; row: Record<string, unknown> }[] = [];
    const live = (day: string) => ({
      id: crypto.randomUUID(),
      kind: "search",
      text: "Preise",
      lang: "de",
      day,
      results: 3,
      target: null,
      previous: null,
    });
    const adminQuery = indexCheckedQuery(plugin, "tables", {
      collectNow: async (table: string) => {
        calls.push(`collect:${table}`);
        return { collected: 0 };
      },
      list: async (table: string, f: Record<string, unknown> = {}) => {
        calls.push(`list:${table}`);
        if (table !== "search_events") return [];
        reads.push(f);
        // Only the live rows: a read that asked for both would see staging too.
        if (f.environment !== "live") return [{ ...live("2026-11-01"), text: "staging only" }];
        return f.afterId
          ? []
          : ["2026-11-01", "2026-11-01", "2026-11-02", "2026-11-03", "2026-11-03"].map(live);
      },
      insert: async (table: string, row: Record<string, unknown>) => {
        inserted.push({ table, row });
        return { id: crypto.randomUUID() };
      },
      update: async () => {},
    });
    const r = (await (plugin.operations.learn as (c: unknown, a: unknown) => Promise<unknown>)(
      { adminQuery, config: { get: async () => ({}) }, invocation: { origin: "batch" } },
      { trigger: "schedule" },
    )) as { events: number; candidates: number };
    // The tick collects; a batch reads what it collected.
    expect(calls).not.toContain("collect:search_events");
    expect(reads.every((f) => f.environment === "live" && typeof f.since === "string")).toBe(true);
    const since = Date.parse(String(reads[0]?.since));
    expect(Math.abs(Date.now() - WINDOW_DAYS * 86_400_000 - since)).toBeLessThan(60_000);
    expect(r).toMatchObject({ events: 5, candidates: 1 });
    expect(inserted.filter((i) => i.table === "popular_queries").map((i) => i.row.text)).toEqual([
      "Preise",
    ]);
  });
});
