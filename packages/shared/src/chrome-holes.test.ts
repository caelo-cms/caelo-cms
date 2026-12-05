// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D3 — chrome kept per page answers (`chrome-renders.ts`, the holes):
 * a menu that marks the page's place renders once per distinct answer, and
 * every page is exactly what the full render makes of it: the same HTML,
 * failures, parts, link record, breadcrumb trail and overlay issues.
 *
 * The fuzz test draws menus (random trees over the fixture's pages, drafts
 * and an outside link among them) and templates that read the flags in
 * every way the engine offers (sections, inverted sections, the flag as
 * text, children read only under a flag, a key that binds the render to
 * the page), and compares every page against the full render. The link
 * record is compared as its readers take it: the set of its unpublished and
 * cross-variant resolutions.
 */

import { describe, expect, it } from "bun:test";
import { RenderReads, SwitchedReads } from "./build-record/reads.js";
import { ChromeRenders } from "./chrome-renders.js";
import type { LinkPageVariant } from "./link-refs.js";
import type { ListItem } from "./lists/items.js";
import { fixtureData, fixtureLinkIndex, PAGE } from "./lists/list-fixtures.test.js";
import type { LoadedList } from "./lists/render-data.js";
import { createListRenderContext } from "./lists/resolve.js";
import {
  type ComposeModule,
  type ComposeWithLayoutInput,
  composePageWithLayout,
} from "./preview-compose.js";

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LAYOUT =
  '<!doctype html><html><head><title>t</title></head><body><caelo-slot name="header"></caelo-slot><main><caelo-slot name="content"></caelo-slot></main></body></html>';
const VARIANTS = new Map<string, LinkPageVariant>([
  [PAGE.home, { variant: "en", group: "g-home" }],
  [PAGE.about, { variant: "en", group: "g-about" }],
  [PAGE.team, { variant: "en", group: null }],
  [PAGE.news, { variant: "de", group: "g-home" }],
  [PAGE.newsA, { variant: "de", group: "g-about" }],
  [PAGE.newsB, { variant: "de", group: null }],
]);
const PAGES = [PAGE.home, PAGE.about, PAGE.team, PAGE.news, PAGE.newsA, PAGE.newsB];
const MENU_LIST = id(7001);
const links = fixtureLinkIndex(VARIANTS);

/** Templates reading the page's place in the menu in each way the engine offers. */
const TEMPLATES = [
  '<nav>{{#nav}}<a href="{{link}}"{{#is_current}} aria-current="page"{{/is_current}}{{#is_ancestor}} class="up"{{/is_ancestor}}>{{label}}</a>{{#children}}<i>{{label}}{{#is_current}}*{{/is_current}}</i>{{/children}}{{/nav}}</nav>',
  '<ul>{{#nav}}<li>{{^is_current}}<a href="{{link}}">{{label}}</a>{{/is_current}}{{#is_current}}<b>{{label}}</b>{{/is_current}}</li>{{/nav}}</ul>',
  "<p>{{#nav}}{{label}}={{is_current}}/{{is_ancestor}};{{/nav}}</p>",
  '<div>{{#nav}}{{#is_ancestor}}{{#children}}<a href="{{link}}">{{label}}</a>{{#is_current}}!{{/is_current}}{{/children}}{{/is_ancestor}}{{/nav}}</div>',
  "<div>{{#nav}}{{label}}{{#has_items}}+{{/has_items}}{{/nav}}</div>",
] as const;

/** A small deterministic generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TARGETS = [...PAGES, PAGE.newsDraft, "outside"];

/** A random menu tree (up to three levels). */
function menuItems(rand: () => number, depth: number, next: { n: number }): ListItem[] {
  const count = 1 + Math.floor(rand() * (depth === 0 ? 5 : 3));
  return Array.from({ length: count }, () => {
    next.n += 1;
    const target = TARGETS[Math.floor(rand() * TARGETS.length)] as string;
    const href = target === "outside" ? "https://example.com/x" : `caelo:page/${target}`;
    const children = depth < 2 && rand() < 0.4 ? menuItems(rand, depth + 1, next) : [];
    return {
      id: id(8000 + next.n),
      node: "entry",
      values: { label: `L${next.n}`, link: { href } },
      ...(children.length > 0 ? { children } : {}),
    };
  });
}

function menuModule(html: string): ComposeModule {
  return {
    moduleId: id(9101),
    slug: "fuzz-menu",
    displayName: "Menu",
    html,
    css: "",
    js: "",
    fields: [
      {
        name: "nav",
        kind: "list",
        listType: "menu",
        bind: "shared",
        list: `caelo:list/${MENU_LIST}`,
      },
    ],
  };
}

/** Every page composed with `chrome` (or without), and what its render left behind. */
function composeAll(menuList: LoadedList, menu: ComposeModule, chrome: ChromeRenders | null) {
  const context = createListRenderContext(
    fixtureData({ pageVariants: VARIANTS, lists: [menuList] }),
  );
  return PAGES.map((pageId) => {
    // The page's build record: what the planner reads of a page's render.
    const pageReads = new RenderReads();
    const linkResolver = links.forPage(pageId, pageReads);
    const lists = context.forPage(pageId, { linkResolver, reads: pageReads });
    const variant = String(VARIANTS.get(pageId)?.variant ?? null);
    const input: ComposeWithLayoutInput = {
      templateHtml: '<caelo-slot name="content"></caelo-slot>',
      templateCss: "",
      blocks: [
        {
          blockName: "content",
          modules: [
            {
              moduleId: id(9200),
              slug: "body",
              displayName: "Body",
              html: "<article>{{t}}</article>",
              css: "",
              js: "",
              fields: [{ name: "t", kind: "text" }],
              contentValues: { t: pageId.slice(-2) },
            },
          ],
        },
      ],
      layoutHtml: LAYOUT,
      layoutCss: "",
      layoutBlocks: [{ blockName: "header", modules: [menu] }],
      lists,
      linkResolver,
      reads: pageReads,
      ...(chrome
        ? {
            chrome: {
              renders: chrome,
              variant,
              answersView: () => {
                const reads = new SwitchedReads();
                const resolver = links.forPage(pageId, reads);
                return {
                  resolver,
                  reads,
                  lists: context.forPage(pageId, { linkResolver: resolver, reads }),
                };
              },
            },
          }
        : {}),
    };
    const { bodyEndInContent, ...out } = composePageWithLayout(input);
    return {
      out: { ...out, bodyEndInContent: bodyEndInContent() },
      // The link record as its readers take it: the unpublished and
      // cross-variant resolutions, each per target (the build's reports).
      // Where in the page's renders the list view resolves a link can move
      // with a kept render, and resolved links are read by no one (#1875 D3).
      observed: [
        ...new Set(
          linkResolver.observed
            .filter((o) => o.resolution.status !== "resolved")
            .map((o) => JSON.stringify(o)),
        ),
      ].sort(),
      reads: {
        keys: pageReads.keys(),
        sets: pageReads.pageSets(),
        clock: pageReads.readsClock(),
      },
      trail: lists.breadcrumbTrail(),
      issues: lists.overlayIssues(),
    };
  });
}

describe("#1875 D3 — chrome kept per page answers", () => {
  it("a menu renders once for the pages it does not lead to, and each page is the full render", () => {
    // Only the home page and the news page are in the menu: about, team,
    // newsA and newsB answer every flag false (about and team are English,
    // newsA and newsB German: two variants).
    const items: ListItem[] = [
      {
        id: id(8901),
        node: "entry",
        values: { label: "Home", link: { href: `caelo:page/${PAGE.home}` } },
      },
      {
        id: id(8902),
        node: "entry",
        values: { label: "News", link: { href: `caelo:page/${PAGE.news}` } },
      },
    ];
    const menuList: LoadedList = {
      id: MENU_LIST,
      slug: "fuzz",
      name: "fuzz",
      typeSlug: "menu",
      items,
    };
    const menu = menuModule(TEMPLATES[0]);
    const renders = new ChromeRenders();
    expect(composeAll(menuList, menu, renders)).toEqual(composeAll(menuList, menu, null));
    // home, about (all false, en), news, newsA (all false, de); team and
    // newsB reuse about's and newsA's renders.
    expect(renders.stats().reused).toBe(2);
  });

  it("fuzz: every page equals the full render, for random menus and templates", () => {
    let reused = 0;
    let bound = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const rand = random(seed);
      const items = menuItems(rand, 0, { n: 0 });
      const menuList: LoadedList = {
        id: MENU_LIST,
        slug: "fuzz",
        name: "fuzz",
        typeSlug: "menu",
        items,
      };
      const template = TEMPLATES[Math.floor(rand() * TEMPLATES.length)] as string;
      const menu = menuModule(template);
      const renders = new ChromeRenders();
      const kept = composeAll(menuList, menu, renders);
      const full = composeAll(menuList, menu, null);
      expect({ seed, pages: kept }).toEqual({ seed, pages: full });
      reused += renders.stats().reused;
      if (template.includes("has_items") && renders.stats().reused === 0) bound += 1;
    }
    // The cache was used, and the template that binds to the page never reused.
    expect(reused).toBeGreaterThan(100);
    expect(bound).toBeGreaterThan(0);
  });
});
