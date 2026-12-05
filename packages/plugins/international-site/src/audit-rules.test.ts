// SPDX-License-Identifier: MPL-2.0

/**
 * The plugin's Stage-audit rules over the plugin's data and the facts
 * core extracts from the staged pages. The footer case is the reason the
 * rules exist: a footer that links "English" to a fixed `/en/` instead of
 * the `language_links` list source shows a dead link on every page
 * without an English version.
 */

import { describe, expect, it } from "bun:test";
import type { PluginAuditFinding, PluginAuditPageFacts } from "@caelo-cms/plugin-sdk";
import {
  type AuditState,
  BuildModel,
  groupFindings,
  hreflangProblem,
  hreflangTargetBroken,
  languageLinks,
  siteFindings,
} from "./audit-rules.js";
import type { LocaleRow, PageVariantRow } from "./index.js";

/**
 * Every page rule over `facts`, on a model that knows the whole build:
 * what the content-feed handler answers per language group
 * (`groupFindings`) and what the whole-site check adds from each page's
 * links and alternates (#1843).
 */
function pageFindings(
  model: BuildModel,
  facts: readonly PluginAuditPageFacts[],
): PluginAuditFinding[] {
  const group = groupFindings(model, facts);
  return facts.flatMap((f) => [
    ...(group.byPage.get(f.pageId) ?? []),
    ...(group.shared.get(f.pageId) ?? []),
    ...hreflangTargetBroken(model, f.pageId, group.alternates.get(f.pageId) ?? []),
    ...languageLinks(model, f),
  ]);
}

const FOOTER = "11111111-1111-4111-8111-111111111111";
const HERO = "22222222-2222-4222-8222-222222222222";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOME_DE = id(1);
const HOME_EN = id(2);
const PRICES_DE = id(3);
const PRICES_EN = id(4);
const TEAM_DE = id(5);

const de: LocaleRow = {
  id: "l-de",
  code: "de",
  display_name: "Deutsch",
  url_strategy: "subdirectory",
  url_host: null,
  is_default: true,
};
const en: LocaleRow = { ...de, id: "l-en", code: "en", display_name: "English", is_default: false };

function variant(
  pageId: string,
  group: string,
  locale: string,
  status: PageVariantRow["translation_status"],
): PageVariantRow {
  return {
    id: `v-${pageId}`,
    group_id: group,
    page_id: pageId,
    locale_code: locale,
    translation_status: status,
    source_event_cursor: null,
  };
}

function state(overrides: Partial<AuditState> = {}): AuditState {
  return {
    locales: new Map([
      ["de", de],
      ["en", en],
    ]),
    variants: [
      variant(HOME_DE, "g-home", "de", "source"),
      variant(HOME_EN, "g-home", "en", "up_to_date"),
      variant(PRICES_DE, "g-prices", "de", "source"),
      variant(PRICES_EN, "g-prices", "en", "up_to_date"),
    ],
    stagedPages: [
      { pageId: HOME_DE, path: "/" },
      { pageId: HOME_EN, path: "/en" },
      { pageId: PRICES_DE, path: "/preise" },
      { pageId: PRICES_EN, path: "/en/pricing" },
      { pageId: TEAM_DE, path: "/team" },
    ],
    siteHomePageId: HOME_DE,
    notFoundPageId: null,
    glossary: [],
    sameOnPurpose: new Map(),
    neutralTerms: [],
    chromeModuleIds: new Set([FOOTER]),
    sharedModulesOn: new Map(),
    staleChrome: [],
    ...overrides,
  };
}

const BASE = "https://example.com";

/** Correct head signals for a page of the fixture's groups. */
function facts(
  pageId: string,
  path: string,
  lang: string,
  extra: Partial<PluginAuditPageFacts> = {},
): PluginAuditPageFacts {
  const groups: Record<string, [string, string][]> = {
    "/": [
      ["de", "/"],
      ["en", "/en"],
    ],
    "/en": [
      ["de", "/"],
      ["en", "/en"],
    ],
    "/preise": [
      ["de", "/preise"],
      ["en", "/en/pricing"],
    ],
    "/en/pricing": [
      ["de", "/preise"],
      ["en", "/en/pricing"],
    ],
  };
  const pairs = groups[path] ?? [];
  const alternates = pairs.length
    ? [
        ...pairs.map(([h, p]) => ({ hreflang: h, href: `${BASE}${p}`, path: p })),
        { hreflang: "x-default", href: `${BASE}${pairs[0]?.[1]}`, path: pairs[0]?.[1] ?? null },
      ]
    : [];
  return {
    pageId,
    path,
    lang,
    title: `${path} title`,
    metaDescription: `${path} description`,
    canonical: { href: `${BASE}${path}`, path },
    robots: null,
    ogLocale: null,
    ogLocaleAlternates: [],
    alternates,
    sitemapAlternates: "no-sitemap",
    links: [],
    texts: [],
    headings: [],
    images: [],
    jsonLd: [],
    socialMeta: [],
    truncated: false,
    truncatedFacts: [],
    ...extra,
  };
}

/** The fixed footer link the operator saw: "English" → /en/ on every page. */
const FIXED_ENGLISH = {
  href: "/en/",
  path: "/en",
  hreflang: null,
  text: "English",
  moduleId: FOOTER,
  listItem: null,
  pluginSlug: null,
  pluginSource: null,
};

const rulesOf = (found: readonly PluginAuditFinding[]) => found.map((f) => [f.rule, f.pageId]);

describe("language links", () => {
  it("a fixed footer link to /en/ is a hardcoded language link where the page has no English version", () => {
    const model = new BuildModel(state());
    const found = pageFindings(model, [
      facts(HOME_DE, "/", "de", { links: [FIXED_ENGLISH] }),
      facts(HOME_EN, "/en", "en"),
      facts(PRICES_DE, "/preise", "de", { links: [FIXED_ENGLISH] }),
      facts(PRICES_EN, "/en/pricing", "en"),
      facts(TEAM_DE, "/team", "de", { links: [FIXED_ENGLISH] }),
    ]);
    const hardcoded = found.filter((f) => f.rule === "hardcoded-language-link");
    // Site-wide, one message for the module: core files it once.
    expect(new Set(hardcoded.map((f) => f.message)).size).toBe(1);
    expect(hardcoded[0]?.pageId).toBeUndefined();
    expect(hardcoded[0]?.severity).toBe("error");
    expect(hardcoded[0]?.message).toContain(`module ${FOOTER}`);
    expect(hardcoded[0]?.fix?.hint).toContain("{{#language_links}}");
    // Where the page HAS an English version, the same link drops visitors on the home page.
    expect(found.some((f) => f.rule === "switcher-to-home")).toBe(true);
    // The home page's link IS its English version: nothing to say there.
    expect(found.filter((f) => f.pageId === HOME_DE)).toEqual([]);
    // /preise offers no way to /en/pricing.
    expect(found.some((f) => f.rule === "switcher-missing")).toBe(true);
  });

  it("names the plugin whose page data holds the link, inside its module (epic #1893)", () => {
    const model = new BuildModel(state());
    const inRows = { ...FIXED_ENGLISH, pluginSlug: "comments", pluginSource: "approved_comments" };
    const found = pageFindings(model, [
      facts(HOME_DE, "/", "de"),
      facts(HOME_EN, "/en", "en"),
      facts(TEAM_DE, "/team", "de", { links: [inRows] }),
    ]);
    const hardcoded = found.find((f) => f.rule === "hardcoded-language-link");
    expect(hardcoded?.message).toContain(`the rows of plugin comments in module ${FOOTER}`);
  });

  it("a switch built from language_links (each page's own versions) raises nothing", () => {
    const model = new BuildModel(state());
    const to = (path: string, locale: string, text: string) => ({
      ...FIXED_ENGLISH,
      href: path,
      path,
      hreflang: locale,
      text,
    });
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { links: [to("/en/pricing", "en", "English")] }),
      facts(PRICES_EN, "/en/pricing", "en", { links: [to("/preise", "de", "Deutsch")] }),
      facts(TEAM_DE, "/team", "de"),
    ]);
    expect(found).toEqual([]);
  });

  it("a content link into the other language is a warning when this language has the page", () => {
    const model = new BuildModel(state());
    // A content-feed call holds whole language groups.
    const found = pageFindings(model, [
      facts(HOME_DE, "/", "de"),
      facts(HOME_EN, "/en", "en", {
        links: [{ ...FIXED_ENGLISH, href: "/preise", path: "/preise", text: "See our prices" }],
      }),
    ]);
    expect(rulesOf(found)).toContainEqual(["cross-locale-content-link", HOME_EN]);
  });
});

describe("hreflang, canonical, sitemap, page language", () => {
  it("reports a one-sided alternate, a missing self-reference and a cross-language canonical", () => {
    const model = new BuildModel(state());
    const en = facts(PRICES_EN, "/en/pricing", "en", {
      // Lists only the German page, and points its canonical there.
      alternates: [{ hreflang: "de", href: `${BASE}/preise`, path: "/preise" }],
      canonical: { href: `${BASE}/preise`, path: "/preise" },
    });
    // The German page does not name the English one.
    const deFacts = facts(PRICES_DE, "/preise", "de", {
      alternates: [
        { hreflang: "de", href: `${BASE}/preise`, path: "/preise" },
        { hreflang: "x-default", href: `${BASE}/preise`, path: "/preise" },
      ],
    });
    const found = pageFindings(model, [deFacts, en]);
    const rules = rulesOf(found);
    expect(rules).toContainEqual(["hreflang-self-missing", PRICES_EN]);
    expect(rules).toContainEqual(["canonical-cross-locale", PRICES_EN]);
    expect(rules).toContainEqual(["x-default-missing", PRICES_EN]);
    expect(rules).toContainEqual(["hreflang-not-reciprocal", PRICES_EN]);
    expect(rules).toContainEqual(["hreflang-missing-version", PRICES_DE]);
    expect(rules).not.toContainEqual(["hreflang-target-not-indexable", PRICES_EN]);
  });

  it("an alternate whose target has its canonical elsewhere is the operator's to fix", () => {
    const model = new BuildModel(state());
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { canonical: { href: `${BASE}/team`, path: "/team" } }),
      facts(PRICES_EN, "/en/pricing", "en"),
    ]);
    const notIndexable = found.filter((f) => f.rule === "hreflang-target-not-indexable");
    // One per alternate naming it (its language and x-default), all on the English page.
    expect([...new Set(notIndexable.map((f) => f.pageId))]).toEqual([PRICES_EN]);
    expect(notIndexable[0]?.message).toContain("has its canonical at");
    expect(notIndexable[0]?.fix?.tool).toBe("set_page_seo_many");
  });

  it("#1305 — the 404 page and its group's other versions expect no hreflang", () => {
    // /seite-nicht-gefunden is the site's 404 page (served as /404.html,
    // noindex); /en/page-not-found is its English version, an ordinary page.
    const NOT_FOUND_DE = id(6);
    const NOT_FOUND_EN = id(7);
    // A French version too: the 404 page then has TWO other versions,
    // which alternate with each other but not with it.
    const NOT_FOUND_FR = id(8);
    const fr: LocaleRow = { ...en, id: "l-fr", code: "fr", display_name: "Français" };
    const base = state();
    const model = new BuildModel(
      state({
        locales: new Map([...base.locales, ["fr", fr]]),
        notFoundPageId: NOT_FOUND_DE,
        variants: [
          ...base.variants,
          variant(NOT_FOUND_DE, "g-404", "de", "source"),
          variant(NOT_FOUND_EN, "g-404", "en", "up_to_date"),
          variant(NOT_FOUND_FR, "g-404", "fr", "up_to_date"),
        ],
        stagedPages: [
          ...base.stagedPages,
          { pageId: NOT_FOUND_DE, path: "/seite-nicht-gefunden" },
          { pageId: NOT_FOUND_EN, path: "/en/page-not-found" },
          { pageId: NOT_FOUND_FR, path: "/fr/page-introuvable" },
        ],
      }),
    );
    const enFr = () =>
      [
        ["en", "/en/page-not-found"],
        ["fr", "/fr/page-introuvable"],
      ].map(([h, p]) => ({ hreflang: h as string, href: `${BASE}${p}`, path: p as string }));
    // What the build renders: nothing on the 404 page; en and fr name
    // each other (no x-default: the default language's version is the 404 page).
    const found = pageFindings(model, [
      facts(NOT_FOUND_DE, "/seite-nicht-gefunden", "de", {
        robots: "noindex",
        canonical: null,
        alternates: [],
      }),
      facts(NOT_FOUND_EN, "/en/page-not-found", "en", { alternates: enFr() }),
      facts(NOT_FOUND_FR, "/fr/page-introuvable", "fr", { alternates: enFr() }),
    ]);
    expect(found.filter((f) => f.pageId === NOT_FOUND_DE)).toEqual([]);
    expect(model.versionsOf(NOT_FOUND_DE)).toEqual(new Map());
    expect(
      found.filter((f) => f.rule.startsWith("hreflang") || f.rule === "x-default-missing"),
    ).toEqual([]);
    expect(model.versionsOf(NOT_FOUND_EN)).toEqual(
      new Map([
        ["en", NOT_FOUND_EN],
        ["fr", NOT_FOUND_FR],
      ]),
    );
    // Every other group still expects its full hreflang set.
    const prices = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de"),
      facts(PRICES_EN, "/en/pricing", "en", { alternates: [] }),
    ]);
    expect(rulesOf(prices)).toContainEqual(["hreflang-self-missing", PRICES_EN]);
  });

  it("reports a wrong <html lang>, invalid codes and a sitemap that disagrees with the head", () => {
    const model = new BuildModel(state());
    const page = facts(PRICES_EN, "/en/pricing", "de", {
      sitemapAlternates: [{ hreflang: "en", href: `${BASE}/en/pricing`, path: "/en/pricing" }],
    });
    const rules = rulesOf(pageFindings(model, [facts(PRICES_DE, "/preise", "de"), page]));
    expect(rules).toContainEqual(["html-lang-mismatch", PRICES_EN]);
    expect(rules).toContainEqual(["sitemap-alternates-mismatch", PRICES_EN]);
    expect(hreflangProblem("en-UK")).toContain('"GB"');
    expect(hreflangProblem("de-AT")).toBeNull();
    expect(hreflangProblem("x-default")).toBeNull();
    expect(hreflangProblem("not a tag")).toContain("not a language tag");
  });
});

describe("noindex versions take no part in hreflang", () => {
  // site-search's results page in two languages: noindex by requirement,
  // still one language group (searchVIU, v0.12.15).
  const SEARCH_DE = id(20);
  const SEARCH_EN = id(21);
  const SEARCH_FR = id(22);
  const fr: LocaleRow = { ...en, id: "l-fr", code: "fr", display_name: "Français" };
  const searchState = (frToo = false) => {
    const base = state();
    return state({
      locales: frToo ? new Map([...base.locales, ["fr", fr]]) : base.locales,
      variants: [
        ...base.variants,
        variant(SEARCH_DE, "g-search", "de", "source"),
        variant(SEARCH_EN, "g-search", "en", "up_to_date"),
        ...(frToo ? [variant(SEARCH_FR, "g-search", "fr", "up_to_date")] : []),
      ],
      stagedPages: [
        ...base.stagedPages,
        { pageId: SEARCH_DE, path: "/suche" },
        { pageId: SEARCH_EN, path: "/en/search" },
        ...(frToo ? [{ pageId: SEARCH_FR, path: "/fr/recherche" }] : []),
      ],
    });
  };
  const alt = (hreflang: string, path: string) => ({ hreflang, href: `${BASE}${path}`, path });
  const link = (path: string, hreflang: string, text: string) => ({
    ...FIXED_ENGLISH,
    moduleId: HERO,
    href: path,
    path,
    hreflang,
    text,
  });
  const hreflangRules = (found: readonly PluginAuditFinding[]) =>
    found.filter(
      (f) =>
        f.rule.startsWith("hreflang") ||
        f.rule === "x-default-missing" ||
        f.rule === "sitemap-alternates-mismatch",
    );

  it("two noindex results pages in one group: no hreflang expected, the language switch stays", () => {
    const model = new BuildModel(searchState());
    // What the plugin renders now: no alternates, a switcher between them.
    const found = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", {
        robots: "noindex",
        sitemapAlternates: null,
        links: [link("/en/search", "en", "English")],
      }),
      facts(SEARCH_EN, "/en/search", "en", {
        robots: "noindex",
        sitemapAlternates: null,
        links: [link("/suche", "de", "Deutsch")],
      }),
    ]);
    expect(found).toEqual([]);
  });

  it("hreflang that still names a noindex page is a Caelo bug, not a reason to index it", () => {
    const model = new BuildModel(searchState());
    // The output before the fix: both pages name each other.
    const both = [alt("de", "/suche"), alt("en", "/en/search"), alt("x-default", "/suche")];
    const found = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", { robots: "noindex", alternates: both }),
      facts(SEARCH_EN, "/en/search", "en", { robots: "noindex", alternates: both }),
    ]);
    expect(rulesOf(hreflangRules(found))).toEqual([
      ["hreflang-target-not-indexable", SEARCH_DE],
      ["hreflang-target-not-indexable", SEARCH_EN],
    ]);
    for (const f of hreflangRules(found)) {
      expect(f.fix?.tool).toBe("bug_report");
      expect(f.message).toContain("/suche (de)");
      expect(f.fix?.hint).toContain("Do not make the page indexable");
    }
  });

  it("an indexable page with a noindex sibling expects no hreflang and must not name it", () => {
    const model = new BuildModel(searchState());
    const clean = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", { alternates: [] }),
      facts(SEARCH_EN, "/en/search", "en", { robots: "noindex", alternates: [] }),
    ]);
    expect(hreflangRules(clean)).toEqual([]);
    // The indexable page naming its noindex sibling: one finding, on it.
    const named = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", {
        alternates: [alt("de", "/suche"), alt("en", "/en/search"), alt("x-default", "/suche")],
      }),
      facts(SEARCH_EN, "/en/search", "en", { robots: "noindex", alternates: [] }),
    ]);
    expect(rulesOf(hreflangRules(named))).toEqual([["hreflang-target-not-indexable", SEARCH_DE]]);
    expect(named[0]?.message).toContain("/en/search (en)");
  });

  it("three languages, one noindex: the other two alternate with each other and x-default", () => {
    const model = new BuildModel(searchState(true));
    const pair = [alt("de", "/suche"), alt("en", "/en/search"), alt("x-default", "/suche")];
    const found = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", { alternates: pair, sitemapAlternates: pair }),
      facts(SEARCH_EN, "/en/search", "en", { alternates: pair, sitemapAlternates: pair }),
      facts(SEARCH_FR, "/fr/recherche", "fr", {
        robots: "noindex",
        alternates: [],
        sitemapAlternates: null,
      }),
    ]);
    expect(hreflangRules(found)).toEqual([]);
    // Leaving the indexable French version out instead is still incomplete.
    const frIndexable = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", { alternates: pair }),
      facts(SEARCH_EN, "/en/search", "en", { alternates: pair }),
      facts(SEARCH_FR, "/fr/recherche", "fr", { alternates: [] }),
    ]);
    expect(rulesOf(frIndexable)).toContainEqual(["hreflang-missing-version", SEARCH_DE]);
    expect(rulesOf(frIndexable)).toContainEqual(["hreflang-self-missing", SEARCH_FR]);
  });

  it("a noindex default-language version leaves the set without x-default", () => {
    const model = new BuildModel(searchState(true));
    const pair = [alt("en", "/en/search"), alt("fr", "/fr/recherche")];
    const found = pageFindings(model, [
      facts(SEARCH_DE, "/suche", "de", { robots: "noindex", alternates: [] }),
      facts(SEARCH_EN, "/en/search", "en", { alternates: pair }),
      facts(SEARCH_FR, "/fr/recherche", "fr", { alternates: pair }),
    ]);
    expect(hreflangRules(found)).toEqual([]);
  });
});

describe("content in the right language", () => {
  const germanTexts = [
    "Faire Preise für jedes Team, ohne versteckte Kosten und ohne Bindung.",
    "Starten Sie kostenlos und wechseln Sie jederzeit in einen größeren Plan.",
    "Alle Pläne enthalten Support per E-Mail und Chat, jeden Werktag.",
  ];
  const t = (text: string, moduleId: string | null = HERO, source = "text") => ({
    text,
    moduleId,
    listItem: null,
    pluginSlug: null,
    pluginSource: null,
    source,
  });

  it("a version that kept the source text is in the wrong language", () => {
    const model = new BuildModel(state());
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { texts: germanTexts.map((x) => t(x)) }),
      facts(PRICES_EN, "/en/pricing", "en", {
        texts: germanTexts.map((x) => t(x)),
        title: "/preise title",
      }),
    ]);
    const rules = rulesOf(found);
    expect(rules).toContainEqual(["content-wrong-language", PRICES_EN]);
    // The source's title on the English version.
    expect(rules).toContainEqual(["seo-untranslated", PRICES_EN]);
  });

  it("left-over source text, untranslated chrome and alt texts are named", () => {
    const model = new BuildModel(state());
    const english = [
      "Fair prices for every team, with no hidden costs and no lock-in at all.",
      "Start for free and move to a bigger plan whenever you need to grow.",
      "Every plan includes support by email and chat on every working day.",
    ];
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", {
        texts: [
          ...germanTexts.map((x) => t(x)),
          t("Demo anfragen"),
          t("Impressum", FOOTER),
          t("Team im Büro", null, "alt"),
        ],
      }),
      facts(PRICES_EN, "/en/pricing", "en", {
        texts: [
          ...english.map((x) => t(x)),
          t("Demo anfragen"),
          t("Impressum", FOOTER),
          t("Team im Büro", null, "alt"),
        ],
      }),
    ]);
    const mixed = found.find((f) => f.rule === "content-mixed-language");
    expect(mixed?.message).toContain('"Demo anfragen"');
    expect(found.find((f) => f.rule === "chrome-untranslated")?.message).toContain(FOOTER);
    expect(rulesOf(found)).toContainEqual(["alt-untranslated", PRICES_EN]);
  });

  it("a plugin text whose current translation reads like its source is not untranslated", () => {
    const facts2 = [
      facts(PRICES_DE, "/preise", "de", { texts: [t("Marketing", FOOTER)] }),
      facts(PRICES_EN, "/en/pricing", "en", { texts: [t("Marketing", FOOTER)] }),
    ];
    const untranslated = pageFindings(new BuildModel(state()), facts2);
    expect(rulesOf(untranslated).map((r) => r[0])).toContain("chrome-untranslated");
    const kept = pageFindings(
      new BuildModel(state({ sameOnPurpose: new Map([["en", new Set(["marketing"])]]) })),
      facts2,
    );
    expect(rulesOf(kept).map((r) => r[0])).not.toContain("chrome-untranslated");
  });

  it("a term the glossary keeps as it is never counts as untranslated", () => {
    const model = new BuildModel(
      state({
        glossary: [
          {
            id: "g1",
            term: "Caelo Cloud",
            locale_code: "en",
            translation: "Caelo Cloud",
            context: null,
          },
        ],
      }),
    );
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { texts: [t("Caelo Cloud")] }),
      facts(PRICES_EN, "/en/pricing", "en", { texts: [t("Caelo Cloud")] }),
    ]);
    expect(found.filter((f) => f.rule.startsWith("content-"))).toEqual([]);
  });

  it("#1449 does not report correct text on an English page", () => {
    const model = new BuildModel(
      state({
        neutralTerms: [
          { id: "n1", term: "Alerts", locale_code: "*" },
          { id: "n2", term: "Webhook", locale_code: "en" },
          { id: "n3", term: "Crawl", locale_code: "fr" },
        ],
      }),
    );
    const shared = [
      t("Alerts & Webhook"),
      t("robots.txt"),
      t("https://example.com/preise"),
      t("curl -X POST", HERO, "literal"),
      t("hreflang=de", HERO, "literal"),
    ];
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { texts: shared }),
      facts(PRICES_EN, "/en/pricing", "en", { texts: shared }),
    ]);
    expect(found.filter((f) => f.rule.startsWith("content-"))).toEqual([]);
  });

  it("#1449 a neutral title, and a number in a literal or address, report nothing", () => {
    const model = new BuildModel(
      state({ neutralTerms: [{ id: "n1", term: "Alerts", locale_code: "*" }] }),
    );
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { title: "Alerts" }),
      facts(PRICES_EN, "/en/pricing", "en", {
        title: "Alerts",
        texts: [t("1.234,56", HERO, "literal"), t("example.com/1.234,56")],
      }),
    ]);
    expect(found.filter((f) => f.rule === "seo-untranslated")).toEqual([]);
    expect(found.filter((f) => f.rule === "locale-format")).toEqual([]);
  });

  it("#1449 still reports what no list covers", () => {
    const model = new BuildModel(
      state({
        neutralTerms: [
          { id: "n1", term: "Webhook", locale_code: "*" },
          { id: "n2", term: "Crawl", locale_code: "fr" },
        ],
      }),
    );
    const shared = [t("Lege einen Webhook an"), t("Crawl")];
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de", { texts: shared }),
      facts(PRICES_EN, "/en/pricing", "en", { texts: shared }),
    ]);
    const mixed = found.find((f) => f.rule === "content-mixed-language");
    expect(mixed?.message).toContain("Lege einen Webhook an");
    // A term neutral in French is no answer for the English page.
    expect(mixed?.message).toContain("Crawl");
    expect(mixed?.fix?.hint).toContain("set_neutral_terms");
  });

  it("#1449 a text in a code element counts for no language rule", () => {
    const model = new BuildModel(
      state({
        glossary: [
          { id: "g1", term: "Checkout", locale_code: "en", translation: "Basket", context: null },
        ],
      }),
    );
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de"),
      facts(PRICES_EN, "/en/pricing", "en", { texts: [t("Checkout", HERO, "literal")] }),
    ]);
    expect(found.filter((f) => f.rule === "glossary-violation")).toEqual([]);
  });

  it("flags a glossary term used against the glossary, and numbers in another language's format", () => {
    const model = new BuildModel(
      state({
        glossary: [
          { id: "g1", term: "Checkout", locale_code: "en", translation: "Basket", context: null },
        ],
      }),
    );
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de"),
      facts(PRICES_EN, "/en/pricing", "en", { texts: [t("Go to Checkout"), t("from 1.234,56 €")] }),
    ]);
    const rules = rulesOf(found);
    expect(rules).toContainEqual(["glossary-violation", PRICES_EN]);
    expect(rules).toContainEqual(["locale-format", PRICES_EN]);
  });

  it("#1843: finds the same terms in a glossary of 20,000 as trying every term would, in the glossary's order", () => {
    const entry = (n: number, term: string, translation: string) => ({
      id: `g${String(n).padStart(6, "0")}`,
      term,
      locale_code: "en",
      translation,
      context: null,
    });
    const glossary = [
      // Terms no page uses, around the ones the page breaks.
      ...Array.from({ length: 10_000 }, (_, i) => entry(i, `filler ${i}`, `Füller ${i}`)),
      entry(10_000, "Checkout", "Basket"),
      entry(10_001, "unique selling point", "USP"),
      entry(10_002, ".NET", "dotnet"),
      entry(10_003, "STRASSE", "street"),
      // Used as the glossary says, part of a longer word, or the page's own word translated.
      entry(10_004, "price", "price tag"),
      entry(10_005, "check", "tick"),
      entry(10_006, "Kasse", "till"),
      ...Array.from({ length: 10_000 }, (_, i) => entry(20_000 + i, `more ${i}`, `mehr ${i}`)),
    ];
    const texts = [
      t("Go to checkout"),
      t("Our Unique Selling Point: built on .NET"),
      t("Hauptstrasse 5 and Strasse 7, with a price tag"),
      t("Kasse or till"),
    ];
    const model = new BuildModel(state({ glossary }));
    const started = performance.now();
    const found = pageFindings(model, [
      facts(PRICES_DE, "/preise", "de"),
      facts(PRICES_EN, "/en/pricing", "en", { texts }),
    ]).filter((f) => f.rule === "glossary-violation");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(found).toHaveLength(1);
    // "check" is no word of the page, "price" comes with its translation,
    // "Kasse" too; the others in the order of the glossary.
    expect(found[0]?.message).toBe(
      'Glossary not followed: the English version uses "Checkout" where the glossary says "Basket", "unique selling point" where the glossary says "USP", ".NET" where the glossary says "dotnet", "STRASSE" where the glossary says "street".',
    );
  });
});

describe("site rules and fact batches", () => {
  it("names stale translations, a language without its home page and broken groups", () => {
    const model = new BuildModel(
      state({
        variants: [
          variant(HOME_DE, "g-home", "de", "source"),
          variant(PRICES_DE, "g-prices", "de", "source"),
          variant(PRICES_EN, "g-prices", "en", "needs_update"),
          variant(TEAM_DE, "g-team", "de", "up_to_date"),
        ],
        stagedPages: [
          { pageId: HOME_DE, path: "/" },
          { pageId: PRICES_DE, path: "/preise" },
          { pageId: PRICES_EN, path: "/en/pricing" },
          { pageId: TEAM_DE, path: "/team" },
        ],
        staleChrome: [{ label: "Footer", localeCode: "en" }],
      }),
    );
    const found = siteFindings(model);
    const rules = rulesOf(found);
    expect(rules).toContainEqual(["translation-stale", PRICES_EN]);
    expect(rules).toContainEqual(["chrome-translation-stale", undefined]);
    expect(rules).toContainEqual(["locale-home-missing", undefined]);
    expect(rules).toContainEqual(["variant-group-broken", TEAM_DE]);
    expect(found.find((f) => f.rule === "coverage")?.severity).toBe("info");
    // A missing translation is a clean 404 by design — never an error.
    expect(
      found
        .filter((f) => f.rule === "coverage" || f.rule === "locale-empty")
        .every((f) => f.severity !== "error"),
    ).toBe(true);
  });
});
