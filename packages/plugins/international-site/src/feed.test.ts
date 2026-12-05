// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content-feed handler (./feed.ts) and the whole-site rules
 * that read its notes (./site-audit.ts `noteFindings`), on calls built by
 * hand: what a call of one language group answers, what it leaves to the
 * whole-site check, and when it asks for every page again.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedAnswer,
  type ContentFeedArgs,
  type ContentFeedPage,
  type ContentFeedRow,
  indexCheckedQuery,
  type PageOutputFacts,
  type PluginAuditPageFacts,
} from "@caelo-cms/plugin-sdk";
import { BuildModel, type SiteRuleState } from "./audit-rules.js";
import {
  FEED_INPUTS_KEY,
  judgeStagedPages,
  PAGE_AUDIT_TABLE,
  type PageAuditRow,
  runStateOf,
} from "./feed.js";
import plugin, { type LocaleRow, type PageVariantRow } from "./index.js";
import type { KeptTexts } from "./kept-texts.js";
import { noteFindings } from "./site-audit.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PRICES_EN = id(1);
const PRICES_DE = id(2);
const ABOUT_EN = id(3);
const ABOUT_DE = id(4);
const HOME_EN = id(5);
const HOME_DE = id(6);
const HEADER = "11111111-1111-4111-8111-111111111111";
const BODY = "22222222-2222-4222-8222-222222222222";
const BASE = "https://example.com";

const en: LocaleRow = {
  id: "l-en",
  code: "en",
  display_name: "English",
  url_strategy: "subdirectory",
  url_host: null,
  is_default: true,
};
const de: LocaleRow = { ...en, id: "l-de", code: "de", display_name: "Deutsch", is_default: false };

const variant = (
  pageId: string,
  group: string,
  locale: string,
  status: PageVariantRow["translation_status"],
): PageVariantRow =>
  ({
    id: `v-${pageId}`,
    group_id: group,
    page_id: pageId,
    locale_code: locale,
    translation_status: status,
    source_event_cursor: null,
    source_hash: null,
    created_at: "2026-12-01T00:00:00.000Z",
  }) as PageVariantRow;

const prices = [
  variant(PRICES_EN, "g-prices", "en", "source"),
  variant(PRICES_DE, "g-prices", "de", "up_to_date"),
];

interface PageInput {
  readonly pageId: string;
  readonly path: string;
  readonly lang: string;
  /** hreflang → path of the page's head alternates. */
  readonly alternates?: readonly (readonly [string, string])[];
  readonly texts?: readonly (readonly [text: string, moduleId: string])[];
  readonly links?: readonly {
    readonly path: string;
    readonly text: string;
    readonly hreflang?: string;
    readonly target?: string;
  }[];
  readonly variants?: readonly PageVariantRow[];
  readonly note?: PageAuditRow;
}

function page(p: PageInput): ContentFeedPage {
  const audit = {
    pageId: p.pageId,
    path: p.path,
    lang: p.lang,
    title: `${p.path} title`,
    metaDescription: `${p.path} description`,
    canonical: { href: `${BASE}${p.path}`, path: p.path },
    robots: null,
    ogLocale: null,
    ogLocaleAlternates: [],
    alternates: (p.alternates ?? []).map(([hreflang, path]) => ({
      hreflang,
      href: `${BASE}${path}`,
      path,
    })),
    sitemapAlternates: "no-sitemap",
    links: (p.links ?? []).map((l) => ({
      href: l.path,
      path: l.path,
      hreflang: l.hreflang ?? null,
      text: l.text,
      moduleId: HEADER,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
    })),
    texts: (p.texts ?? []).map(([text, moduleId]) => ({
      text,
      moduleId,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
      source: "text",
    })),
    headings: [],
    images: [],
    jsonLd: [],
    socialMeta: [],
    truncated: false,
    truncatedFacts: [],
  } as unknown as PluginAuditPageFacts;
  const output = {
    pageId: p.pageId,
    path: p.path,
    notFoundPage: false,
    modules: [
      {
        moduleId: HEADER,
        name: "header",
        kind: "chrome",
        zone: "layout",
        contentInstanceId: null,
        placementCount: 9,
        contentPlacementCount: 9,
      },
      {
        moduleId: BODY,
        name: "body",
        kind: "content",
        zone: "page",
        contentInstanceId: id(900),
        placementCount: 9,
        contentPlacementCount: 1,
      },
    ],
    links: (p.links ?? []).map((l) => ({
      href: l.path,
      path: l.path,
      targetPageId: l.target ?? null,
      text: l.text,
      moduleId: HEADER,
      contentInstanceId: null,
      zone: "layout",
      pluginSlug: null,
      pluginSource: null,
    })),
  } as unknown as PageOutputFacts;
  return {
    pageId: p.pageId,
    audit,
    output,
    ownRows: {
      page_variants: (p.variants ?? []) as unknown as ContentFeedRow[],
      [PAGE_AUDIT_TABLE]: p.note ? [p.note as unknown as ContentFeedRow] : [],
    },
  };
}

function call(
  pages: readonly ContentFeedPage[],
  over: Partial<ContentFeedArgs> & { settings?: readonly ContentFeedRow[] } = {},
): ContentFeedArgs {
  const { settings, ...rest } = over;
  return {
    feed: "stage",
    subscription: "pages",
    runId: "run-1",
    pass: null,
    pages,
    linkedRows: {},
    removed: [],
    placementChanges: [],
    final: false,
    publishedPageCount: 9,
    run: {
      lists: {},
      listsByRole: {},
      ownTables: {
        locales: [en, de] as unknown as ContentFeedRow[],
        glossary: [],
        neutral_terms: [],
        settings: settings ?? [],
      },
      pluginTexts: { sources: [], failed: [] },
    },
    more: null,
    chrome: {},
    chromeChanges: [],
    ...rest,
  };
}

/** No plugin text kept as it is. */
const NONE_KEPT: KeptTexts = new Map();

/** The handler's answer, with the plugin texts a translation keeps as they are. */
const judge = (args: ContentFeedArgs, kept: KeptTexts = NONE_KEPT): ContentFeedAnswer =>
  judgeStagedPages(args, kept);

/** The note a write stores. */
function noteOf(write: { readonly values: unknown } | undefined): PageAuditRow {
  if (!write) throw new Error("the answer writes no note");
  return write.values as PageAuditRow;
}

const hreflang = [
  ["en", "/pricing"],
  ["de", "/de/preise"],
  ["x-default", "/pricing"],
] as const;
// Past the 200 characters below which a page's language share is not judged.
const LONG =
  "Our platform helps teams ship faster with fewer mistakes, and this sentence is long enough to be judged as the language of the page it is on: it says so at length, twice over if need be, and then once more for good measure.";

describe("the content-feed handler on a language group", () => {
  it("answers a group's findings with their pages and keeps shared markup for the whole-site check", () => {
    const answer = judge(
      call([
        page({
          pageId: PRICES_EN,
          path: "/pricing",
          lang: "en",
          alternates: hreflang,
          variants: prices,
          texts: [
            [LONG, BODY],
            ["Answers for every team", HEADER],
          ],
        }),
        page({
          pageId: PRICES_DE,
          path: "/de/preise",
          lang: "de",
          alternates: hreflang,
          variants: prices,
          texts: [
            [LONG, BODY],
            ["Answers for every team", HEADER],
          ],
        }),
      ]),
    );
    const found = answer.findings ?? [];
    expect(found.map((f) => [f.rule, f.pageId])).toContainEqual([
      "content-wrong-language",
      PRICES_DE,
    ]);
    expect(found.every((f) => f.pageId !== undefined)).toBe(true);
    // The header's source-language text names no page: it goes to the note.
    expect(found.some((f) => f.rule === "chrome-untranslated")).toBe(false);
    // Every page gets its row, with the language it was judged in; only
    // the German page's carries a note.
    const upserts = answer.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    expect(upserts.map((u) => [u.key.page_id, noteOf(u).locale, noteOf(u).noted])).toEqual([
      [PRICES_EN, "en", false],
      [PRICES_DE, "de", true],
    ]);
    const shared = noteOf(upserts[1]).shared;
    expect(shared.map((f) => [f.rule, f.pageId])).toEqual([["chrome-untranslated", undefined]]);
  });

  it("notes only the links into another language, by the linked page's variant row", () => {
    const about = [
      variant(ABOUT_EN, "g-about", "en", "source"),
      variant(ABOUT_DE, "g-about", "de", "up_to_date"),
    ];
    const answer = judge(
      call(
        [
          page({
            pageId: PRICES_EN,
            path: "/pricing",
            lang: "en",
            variants: [prices[0] as PageVariantRow],
            links: [
              { path: "/about", text: "About", target: ABOUT_EN },
              { path: "/de/ueber", text: "Über uns", target: ABOUT_DE },
              { path: "/somewhere", text: "Elsewhere" },
              { path: "/about", text: "Deutsch", hreflang: "de", target: ABOUT_EN },
            ],
          }),
        ],
        { linkedRows: { page_variants: about as unknown as ContentFeedRow[] } },
      ),
    );
    const [write] = answer.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    const links = noteOf(write).links;
    expect(links.map((l) => [l.path, l.text])).toEqual([
      ["/de/ueber", "Über uns"],
      ["/about", "Deutsch"],
    ]);
  });

  it("writes a page's row only when it changed, and clears a note that is empty now", () => {
    const linking = (note?: PageAuditRow) =>
      page({
        pageId: PRICES_EN,
        path: "/pricing",
        lang: "en",
        variants: [prices[0] as PageVariantRow],
        links: [{ path: "/de/ueber", text: "Über uns", target: ABOUT_DE }],
        ...(note ? { note } : {}),
      });
    const linked = {
      page_variants: [
        variant(ABOUT_DE, "g-about", "de", "up_to_date"),
      ] as unknown as ContentFeedRow[],
    };
    const first = judge(call([linking()], { linkedRows: linked }));
    const [write] = first.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    const stored = { id: "n-1", page_id: PRICES_EN, ...write?.values } as unknown as PageAuditRow;
    expect(judge(call([linking(stored)], { linkedRows: linked })).rows).toBeUndefined();
    const gone = judge(
      call([
        page({
          pageId: PRICES_EN,
          path: "/pricing",
          lang: "en",
          variants: [prices[0] as PageVariantRow],
          note: stored,
        }),
      ]),
    );
    expect(gone.rows?.[PAGE_AUDIT_TABLE]).toEqual({
      upsert: [
        {
          key: { page_id: PRICES_EN },
          values: { locale: "en", noted: false, links: [], alternates: [], shared: [] },
        },
      ],
    });
  });

  it("reads only the translations of the texts other plugins offer, per language, once per call", async () => {
    // A feed call's core reads are refused by the host; this operation
    // touches no handle but its own storage, and only to tell which plugin
    // texts a translation keeps as they are (#1845: judged on the call,
    // stored nowhere). No storage read per page, and none at all when no
    // plugin offers a text.
    const reads: { table: string; filter: unknown }[] = [];
    const ctx = new Proxy(
      {
        // The host's read rule applies (#1536): a read no index drives throws.
        adminQuery: indexCheckedQuery(plugin, "tables", {
          list: async (table: string, filter: unknown) => {
            reads.push({ table, filter });
            return [];
          },
        }),
      },
      {
        get: (t, key) => {
          if (key === "adminQuery") return t.adminQuery;
          throw new Error(`the feed handler read ctx.${String(key)}`);
        },
      },
    );
    const run = plugin.operations.content_feed as (ctx: unknown, args: unknown) => Promise<unknown>;
    const pages = [page({ pageId: PRICES_EN, path: "/pricing", lang: "en", variants: prices })];
    expect(await run(ctx, call(pages))).toBeDefined();
    expect(reads).toEqual([]);
    const offered = call(pages);
    const withTexts = {
      ...offered,
      run: {
        ...offered.run,
        pluginTexts: {
          sources: [
            {
              name: "consent_categories",
              label: "Consent categories",
              fields: [
                {
                  name: "label",
                  label: "Label",
                  type: "text",
                  ext: { "international-site": { translate: true } },
                },
              ],
              entries: [{ id: "marketing", values: { label: "Marketing" } }],
            },
          ],
          failed: [],
        },
      },
    } as ContentFeedArgs;
    expect(await run(ctx, withTexts)).toBeDefined();
    // One read for the one language that is not the default.
    expect(reads.map((r) => r.table)).toEqual(["list_value_translations"]);
    expect(reads[0]?.filter).toMatchObject({ locale_code: "de" });
  });

  it("notes a link whose address may get a page of another language later", () => {
    // A German page links an address without a locale prefix where no page
    // answers yet: a page published there will be the default language's.
    const german = judge(
      call([
        page({
          pageId: PRICES_DE,
          path: "/de/preise",
          lang: "de",
          variants: [prices[1] as PageVariantRow],
          links: [
            { path: "/coming-soon", text: "Soon" },
            { path: "/de/bald", text: "Bald" },
          ],
        }),
      ]),
    );
    const [write] = german.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    expect(noteOf(write).links.map((l) => l.path)).toEqual(["/coming-soon"]);
  });

  it("a page that comes with another language than it was judged in asks for every page again", () => {
    // /about was English. It is the German version of a page now, at the
    // address it had (a published page moves only with the Owner's
    // approval). Pages that link it were judged by "English".
    const judged = (locale: string): PageAuditRow => ({
      id: "n-1",
      page_id: ABOUT_EN,
      locale,
      noted: false,
      links: [],
      alternates: [],
      shared: [],
    });
    const nowGerman = page({
      pageId: ABOUT_EN,
      path: "/about",
      lang: "de",
      variants: [variant(ABOUT_EN, "g-about", "de", "up_to_date")],
      note: judged("en"),
    });
    const staged = judge(call([nowGerman]));
    expect(staged.requestFullPass).toBe(true);
    // Also when the page comes with a Stage's last call, on a first run
    // that stores its mark (no stored mark asks for nothing by itself).
    expect(judge(call([nowGerman], { final: true })).requestFullPass).toBe(true);
    const [row] = staged.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    expect(noteOf(row).locale).toBe("de");
    // A pass delivers every page anyway; the same language asks nothing;
    // a page seen for the first time has no language to compare with.
    const pass = { id: "p", reason: "request" as const, done: 0, total: 9 };
    expect(judge(call([nowGerman], { runId: null, pass })).requestFullPass).toBeUndefined();
    const same = page({ pageId: ABOUT_EN, path: "/about", lang: "en", note: judged("en") });
    expect(judge(call([same])).requestFullPass).toBeUndefined();
    const first = page({
      pageId: ABOUT_EN,
      path: "/about",
      lang: "de",
      variants: [variant(ABOUT_EN, "g-about", "de", "up_to_date")],
    });
    expect(judge(call([first])).requestFullPass).toBeUndefined();
  });

  it("where a language has a host of its own, every link to an address no page answers is noted", () => {
    const onHost = { ...de, url_strategy: "domain" as const, url_host: "beispiel.de" };
    const args = call([
      page({
        pageId: ABOUT_EN,
        path: "/about",
        lang: "en",
        links: [{ path: "/coming-soon", text: "Soon" }],
      }),
    ]);
    const answer = judge({
      ...args,
      run: {
        ...args.run,
        ownTables: { ...args.run.ownTables, locales: [en, onHost] as unknown as ContentFeedRow[] },
      },
    });
    const [write] = answer.rows?.[PAGE_AUDIT_TABLE]?.upsert ?? [];
    // The address says nothing about the language of a page published there.
    expect(noteOf(write).links.map((l) => l.path)).toEqual(["/coming-soon"]);
  });

  it("answers nothing while no language is registered", () => {
    const args = call([page({ pageId: PRICES_EN, path: "/pricing", lang: "en" })]);
    const none = {
      ...args,
      run: { ...args.run, ownTables: { ...args.run.ownTables, locales: [] } },
    };
    expect(judge(none)).toEqual({});
  });
});

describe("the content-feed handler's last call", () => {
  const mark = (args: ContentFeedArgs) => runStateOf(args.run, NONE_KEPT).mark();

  it("records what the pages were judged by, and drops the notes of pages that left", () => {
    const answer = judge(call([], { final: true, removed: [PRICES_DE] }));
    expect(answer.rows?.[PAGE_AUDIT_TABLE]).toEqual({ delete: [{ page_id: PRICES_DE }] });
    expect(answer.rows?.settings?.upsert?.[0]?.key).toEqual({ key: FEED_INPUTS_KEY });
    // The first run delivers every page anyway: no pass is asked for.
    expect(answer.requestFullPass).toBeUndefined();
  });

  it("drops the notes of pages that left on a call before the final one (Codex on #1845)", () => {
    // More pages gone than one call takes come first, in calls of their own.
    const answer = judge(call([], { final: false, removed: [PRICES_DE] }));
    expect(answer.rows?.[PAGE_AUDIT_TABLE]).toEqual({ delete: [{ page_id: PRICES_DE }] });
    expect(answer.rows?.settings).toBeUndefined();
  });

  it("asks for every page again when a Stage finds the glossary or the kept texts changed", () => {
    const before = [{ key: FEED_INPUTS_KEY, value: { mark: "an older mark" } }];
    const staged = judge(call([], { final: true, settings: before }));
    expect(staged.requestFullPass).toBe(true);
    // A pass delivers every page: its last call only records the mark.
    const passed = judge(
      call([], {
        final: true,
        runId: null,
        pass: { id: "p", reason: "request", done: 9, total: 9 },
        settings: before,
      }),
    );
    expect(passed.requestFullPass).toBeUndefined();
    expect(passed.rows?.settings?.upsert).toHaveLength(1);
    // Unchanged inputs: nothing to record, nothing to ask.
    const same = call([], { final: true });
    const settled = [{ key: FEED_INPUTS_KEY, value: { mark: mark(same) } }];
    expect(judge(call([], { final: true, settings: settled }))).toEqual({});
    // The texts another plugin keeps as they are count among the inputs.
    const kept = new Map([["de", new Set(["marketing"])]]);
    expect(judge(call([], { final: true, settings: settled }), kept).requestFullPass).toBe(true);
  });
});

describe("the whole-site rules over the pages' notes", () => {
  const stagedPages = [
    { pageId: HOME_EN, path: "/" },
    { pageId: HOME_DE, path: "/de" },
    { pageId: PRICES_EN, path: "/pricing" },
    { pageId: PRICES_DE, path: "/de/preise" },
    { pageId: ABOUT_EN, path: "/about" },
  ];
  const state: SiteRuleState = {
    locales: new Map([
      ["en", en],
      ["de", de],
    ]),
    variants: [
      variant(HOME_EN, "g-home", "en", "source"),
      variant(HOME_DE, "g-home", "de", "up_to_date"),
      ...prices,
    ],
    stagedPages,
    siteHomePageId: HOME_EN,
    notFoundPageId: null,
    staleChrome: [],
  };
  const fixed = {
    href: "/de",
    path: "/de",
    text: "Deutsch",
    hreflang: null,
    moduleId: HEADER,
    pluginSlug: null,
  };
  const note = (pageId: string, over: Partial<PageAuditRow> = {}): PageAuditRow => ({
    page_id: pageId,
    locale: "en",
    noted: true,
    links: [],
    alternates: [],
    shared: [],
    ...over,
  });

  it("judges a fixed language link by the page it is on, and files shared markup once", () => {
    const shared = {
      rule: "chrome-untranslated",
      severity: "warning" as const,
      message: "Shared content not translated: module header shows English text on Deutsch pages.",
    };
    const found = noteFindings(new BuildModel(state), [
      note(PRICES_EN, { links: [fixed] }),
      note(ABOUT_EN, { links: [fixed] }),
      note(PRICES_DE, { shared: [shared] }),
      note(HOME_DE, { shared: [shared] }),
    ]);
    const rules = found.map((f) => f.rule);
    // /pricing has a German version: the link takes the visitor off it.
    expect(rules).toContain("switcher-to-home");
    // /about has none: the fixed link is all there is.
    expect(rules).toContain("hardcoded-language-link");
    expect(rules.filter((r) => r === "chrome-untranslated")).toHaveLength(1);
    // Pages with versions and no link to them, with or without a note.
    expect(rules.filter((r) => r === "switcher-missing")).toHaveLength(1);
  });

  it("judges a noted link by the build as it is: no page there yet, then a page of another language", () => {
    const soon = {
      href: "/coming-soon",
      path: "/coming-soon",
      text: "English",
      hreflang: null,
      moduleId: HEADER,
      pluginSlug: null,
    };
    // /de/preise links an address without a page: nothing to report.
    const before = noteFindings(new BuildModel(state), [note(PRICES_DE, { links: [soon] })]);
    expect(before.filter((f) => f.message.includes("/coming-soon"))).toEqual([]);
    // An English page is published there: the German page was not built
    // again, and its noted link is one into another language now.
    const after = noteFindings(
      new BuildModel({
        ...state,
        stagedPages: [...stagedPages, { pageId: id(77), path: "/coming-soon" }],
      }),
      [note(PRICES_DE, { links: [soon] })],
    );
    expect(after.map((f) => f.rule)).toContain("hardcoded-language-link");
  });

  it("reports an alternate outside the group only when no page of the build answers it", () => {
    const alt = (path: string) => ({ hreflang: "fr", href: `${BASE}${path}`, path });
    const found = noteFindings(new BuildModel(state), [
      note(PRICES_EN, { alternates: [alt("/about"), alt("/fr/prix")] }),
    ]);
    const broken = found.filter((f) => f.rule === "hreflang-target-broken");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.pageId).toBe(PRICES_EN);
    expect(broken[0]?.message).toContain("/fr/prix");
    expect(broken[0]?.message).not.toContain(`${BASE}/about`);
  });
});
