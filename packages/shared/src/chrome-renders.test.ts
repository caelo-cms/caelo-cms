// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 — a layout's chrome renders once per batch, layout module, content
 * and variant where it reads nothing of the page, and every page comes out
 * exactly as without the kept renders: the same HTML, failures, link record
 * and parts. A chrome module that reads the page (the active menu entry,
 * the breadcrumb trail, a plugin's language switcher) renders for each page.
 */

import { describe, expect, it } from "bun:test";
import { ChromeRenders } from "./chrome-renders.js";
import type { LinkPageVariant } from "./link-refs.js";
import { fixtureData, fixtureLinkIndex, LIST, PAGE } from "./lists/list-fixtures.test.js";
import { createListRenderContext, type SourceRegionRecorder } from "./lists/resolve.js";
import {
  type ComposeLayoutBlock,
  type ComposeModule,
  type ComposeWithLayoutInput,
  composePageWithLayout,
} from "./preview-compose.js";

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const LAYOUT =
  '<!doctype html><html><head><title>t</title></head><body><caelo-slot name="header"></caelo-slot><main><caelo-slot name="content"></caelo-slot></main><caelo-slot name="footer"></caelo-slot></body></html>';

const menu: ComposeModule = {
  moduleId: id(9001),
  slug: "menu",
  displayName: "Menu",
  html: '<nav>{{#nav}}<a href="{{link}}"{{#is_current}} aria-current="page"{{/is_current}}>{{label}}</a>{{/nav}}</nav>',
  css: ".menu{}",
  js: "",
  fields: [
    {
      name: "nav",
      kind: "list",
      listType: "menu",
      bind: "shared",
      list: `caelo:list/${LIST.header}`,
    },
  ],
};
const crumbs: ComposeModule = {
  moduleId: id(9002),
  slug: "crumbs",
  displayName: "Breadcrumbs",
  html: '<ol>{{#crumbs}}<li><a href="{{link}}">{{short_title}}</a></li>{{/crumbs}}</ol>',
  css: "",
  js: "",
  fields: [
    {
      name: "crumbs",
      kind: "list",
      listType: "links",
      bind: "source",
      source: { kind: "system", name: "breadcrumbs" },
    },
  ],
};
const switcher: ComposeModule = {
  moduleId: id(9003),
  slug: "switcher",
  displayName: "Language switch",
  html: '<p class="lang">{{#language_links}}<a href="{{href}}" hreflang="{{locale}}">{{label}}</a>{{/language_links}}</p>',
  css: "",
  js: "",
  fields: [],
};
const footer: ComposeModule = {
  moduleId: id(9004),
  slug: "footer",
  displayName: "Footer",
  html: `<footer><a href="caelo:page/${PAGE.about}">About us</a><a href="caelo:page/${PAGE.newsDraft}">Draft</a><p>{{copyright}}</p></footer>`,
  css: ".footer{}",
  js: "console.log(1)",
  fields: [{ name: "copyright", kind: "text", default: "Copyright 2026" }],
};

/** The German footer: a content variant's values for the same module. */
const footerDe: ComposeModule = { ...footer, contentValues: { copyright: "Alle Rechte" } };

const VARIANTS = new Map<string, LinkPageVariant>([
  [PAGE.home, { variant: "en", group: "g-home" }],
  [PAGE.about, { variant: "en", group: "g-about" }],
  [PAGE.team, { variant: "en", group: null }],
  [PAGE.news, { variant: "de", group: "g-home" }],
  [PAGE.newsA, { variant: "de", group: "g-about" }],
  [PAGE.newsB, { variant: "de", group: null }],
]);
const PAGES = [PAGE.home, PAGE.about, PAGE.team, PAGE.news, PAGE.newsA, PAGE.newsB];

const data = fixtureData({ pageVariants: VARIANTS });
const context = createListRenderContext(data);
const links = fixtureLinkIndex(VARIANTS);

/** One page's compose input; a fresh link resolver and list view, as the build makes them. */
function inputFor(pageId: string) {
  const linkResolver = links.forPage(pageId);
  const variant = VARIANTS.get(pageId)?.variant ?? null;
  const lists = context.forPage(pageId, {
    linkResolver,
    pluginSources: {
      language_links: [
        {
          id: `${pageId}-en`,
          plugin: "international-site",
          values: { href: `/en/${pageId.slice(-2)}/`, locale: "en", label: "English" },
        },
        {
          id: `${pageId}-de`,
          plugin: "international-site",
          values: { href: `/de/${pageId.slice(-2)}/`, locale: "de", label: "Deutsch" },
        },
      ],
    },
  });
  const layoutBlocks: ComposeLayoutBlock[] = [
    { blockName: "header", modules: [menu, crumbs, switcher] },
    { blockName: "footer", modules: [variant === "de" ? footerDe : footer] },
  ];
  const input: ComposeWithLayoutInput = {
    templateHtml: '<caelo-slot name="content"></caelo-slot>',
    templateCss: "",
    blocks: [
      {
        blockName: "content",
        modules: [
          {
            moduleId: id(9100),
            slug: "body",
            displayName: "Body",
            html: "<article><h1>{{title}}</h1></article>",
            css: "",
            js: "",
            fields: [{ name: "title", kind: "text" }],
            contentValues: { title: `Page ${pageId.slice(-2)}` },
          },
        ],
      },
    ],
    layoutHtml: LAYOUT,
    layoutCss: "",
    layoutBlocks,
    lists,
    linkResolver,
  };
  return { input, linkResolver, lists, variant };
}

/** What a composed page is: its output and what its render left on the page's link record and list view. */
function composeAll(chrome: ChromeRenders | null) {
  return PAGES.map((pageId) => {
    const { input, linkResolver, lists, variant } = inputFor(pageId);
    const { bodyEndInContent, ...out } = composePageWithLayout(
      chrome === null ? input : { ...input, chrome: { renders: chrome, variant: String(variant) } },
    );
    return {
      // The answer, not the function that works it out (#1929 review).
      out: { ...out, bodyEndInContent: bodyEndInContent() },
      observed: linkResolver.observed,
      trail: lists.breadcrumbTrail(),
      issues: lists.overlayIssues(),
    };
  });
}

describe("chrome rendered once per variant (#1875)", () => {
  const without = composeAll(null);
  const renders = new ChromeRenders();
  const withChrome = composeAll(renders);

  it("every page is byte-identical to its render without kept chrome (the preview's path)", () => {
    for (const [i, page] of withChrome.entries()) {
      expect(page).toEqual(without[i] as (typeof without)[number]);
    }
  });

  it("the footer renders once per variant; menu, trail and switcher once per page", () => {
    // 6 pages x 4 layout modules; the footer twice (en, de), the rest 6 x 3.
    expect(renders.stats()).toEqual({ renders: 2 + 6 * 3, reused: 4 });
  });

  it("the active menu entry is the page's own on every page", () => {
    const current = (html: string) =>
      [...html.matchAll(/aria-current="page"[^>]*>([^<]*)<\/a>/g)].map((m) => m[1]);
    // On the English home page the German "News" links its English
    // version, the home page itself.
    expect(current(withChrome[0]?.out.html ?? "")).toEqual(["Home", "News"]);
    expect(current(withChrome[1]?.out.html ?? "")).toEqual(["About"]);
    expect(current(withChrome[2]?.out.html ?? "")).toEqual([]);
  });

  it("the breadcrumb trail is the page's own on every page", () => {
    expect(withChrome[2]?.trail).toEqual([PAGE.home, PAGE.about, PAGE.team]);
    expect(withChrome[2]?.out.html).toContain(">Team</a></li></ol>");
    expect(withChrome[1]?.trail).toEqual([PAGE.home, PAGE.about]);
  });

  it("the language switch links the page's own versions on every page", () => {
    for (const [i, pageId] of PAGES.entries()) {
      expect(withChrome[i]?.out.html).toContain(
        `<a href="/de/${pageId.slice(-2)}/" hreflang="de">Deutsch</a>`,
      );
    }
  });

  it("a kept footer's references are resolved again per page: the link record is the render's", () => {
    // The footer links a draft page: the record says so on every page.
    for (const page of withChrome) {
      expect(
        page.observed.some((o) => o.ref.kind === "page" && o.ref.pageId === PAGE.newsDraft),
      ).toBe(true);
    }
    expect(withChrome[4]?.out.html).toContain("<p>Alle Rechte</p>");
    expect(withChrome[1]?.out.html).toContain("<p>Copyright 2026</p>");
  });
});

describe("a chrome key names the module's template itself (#1875)", () => {
  it("another text or another fields array is another key; the same is the same", () => {
    const r = new ChromeRenders();
    const fields = [{ name: "x", kind: "text" }];
    expect(r.moduleKey("<a>{{x}}</a>", fields)).toBe(r.moduleKey("<a>{{x}}</a>", fields));
    expect(r.moduleKey("<a>{{x}}</a>", fields)).not.toBe(r.moduleKey("<b>{{x}}</b>", fields));
    expect(r.moduleKey("<a>{{x}}</a>", fields)).not.toBe(
      r.moduleKey("<a>{{x}}</a>", [{ name: "x", kind: "text" }]),
    );
    expect(r.moduleKey("<a>{{x}}</a>", undefined)).not.toBe(r.moduleKey("<a>{{x}}</a>", fields));
  });
});

describe("a chrome module that shows a page-data region renders for each page (epic #1893)", () => {
  // A footer with the site's approved comments as a page-data region: the
  // region's markers name the page, so a render kept for the next page
  // would carry the first page's region.
  const comments: ComposeModule = {
    moduleId: id(9005),
    slug: "comments",
    displayName: "Comments",
    html: "<aside><ul>{{#approved_comments}}<li>{{author}}</li>{{/approved_comments}}</ul></aside>",
    css: "",
    js: "",
    fields: [],
  };
  const asked: string[] = [];

  function composeRegionPage(pageId: string, renders: ChromeRenders) {
    const linkResolver = links.forPage(pageId);
    const recorder: SourceRegionRecorder = {
      entryKeys: new Set(["author", "id", "index", "first", "last", "depth"]),
      render: () => {
        asked.push(pageId);
        return { key: `<!--region:${pageId}-->`, missing: [] };
      },
    };
    const lists = context.forPage(pageId, {
      linkResolver,
      pluginSources: {
        approved_comments: [{ id: `${pageId}-c1`, plugin: "comments", values: { author: "Ann" } }],
      },
      sourceRegions: (name) => (name === "approved_comments" ? recorder : null),
    });
    return composePageWithLayout({
      templateHtml: '<caelo-slot name="content"></caelo-slot>',
      templateCss: "",
      blocks: [],
      layoutHtml: LAYOUT,
      layoutCss: "",
      layoutBlocks: [{ blockName: "footer", modules: [comments] }],
      lists,
      linkResolver,
      chrome: { renders, variant: "en" },
    });
  }

  it("asks each page's region recorder and keeps no render", () => {
    const renders = new ChromeRenders();
    const pages = [PAGE.home, PAGE.about, PAGE.team];
    const out = pages.map((pageId) => composeRegionPage(pageId, renders));
    expect(asked).toEqual(pages);
    for (const [i, pageId] of pages.entries()) {
      expect(out[i]?.html).toContain(`<ul><!--region:${pageId}--></ul>`);
    }
    expect(renders.stats()).toEqual({ renders: 3, reused: 0 });
  });
});
