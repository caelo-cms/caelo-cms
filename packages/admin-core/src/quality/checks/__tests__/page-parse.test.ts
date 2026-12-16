// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — one parse of a page for three readers (page-parse.ts) reads
 * what each reader read with a parser of its own: the structure check's
 * markup, the links check's URL attributes, the page facts the
 * structured-data check takes a page's JSON-LD from. And the facts every
 * check takes through the shared parse are the facts it takes alone.
 */

import { describe, expect, it } from "bun:test";
import { auditPageFactsSink } from "@caelo-cms/plugin-host";
import { markupReader, parseMarkup } from "@caelo-cms/shared";
import type { PreparedFacts, StagedPage } from "../check.js";
import { coreFactSteps } from "../core-facts.js";
import { linkFacts } from "../links.js";
import { extractLinks, linkReader } from "../links-analysis.js";
import { extractPageFacts } from "../page-facts.js";
import { type StepFailure, takeFacts } from "../page-facts-pipeline.js";
import { PageParse, pageParseOf, sharePageParse } from "../page-parse.js";
import { structurePageFacts } from "../structure.js";
import { prepareStructure, type StructureModule } from "../structure-analysis.js";
import { structuredDataFacts } from "../structured-data.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MENU = id(50);
const CARDS = id(51);
const LIST_ITEM = `${id(70)}/${id(71)}`;

const MODULES: StructureModule[] = [
  {
    id: MENU,
    slug: "menu",
    displayName: "Menu",
    html: '<nav class="menu"><ul>{{#entries}}<li><a href="{{link}}">{{label}}</a></li>{{/entries}}</ul></nav>',
    js: "",
    css: "",
    kind: "chrome",
    defaultModuleIds: [],
    listFields: ["entries"],
    moduleListFields: [],
    fieldNames: ["entries"],
    entryKeys: { entries: ["label", "link"] },
  },
  {
    id: CARDS,
    slug: "cards",
    displayName: "Cards",
    html: '<section class="cards"><h2>{{title}}</h2>{{body}}</section>',
    js: "",
    css: "",
    kind: "content",
    defaultModuleIds: [],
    listFields: [],
    moduleListFields: [],
    fieldNames: ["title", "body"],
    entryKeys: {},
  },
];

const card = (t: string) =>
  `<div class="card"><div class="card-body"><h3>${t}</h3><p>Text of ${t}.</p></div><span class="tag">new</span></div>`;

/** Pages that exercise what the three readers differ on: every tag and attribute they read. */
const PAGES: Record<string, string> = {
  ordinary: `<!doctype html><html lang="en"><head><title>A &amp; B</title><base href="/sub/"><link rel="canonical" href="https://example.test/a"><link rel="preconnect" href="https://cdn.test"><link rel="stylesheet" href="/_assets/site.css"><meta property="og:image" content="/_assets/share.png"><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage","@id":"https://example.test/a"}]}</script></head><body><header><nav class="menu" data-caelo-module-id="${MENU}"><ul><li data-caelo-list-item="${LIST_ITEM}"><a href="/pricing">Pricing</a></li></ul></nav></header><main><section class="cards" data-caelo-module-id="${CARDS}"><h2>Cards</h2>${card("Alpha")}${card("Beta")}<p><a href="team">relative</a> <a href="#top">top</a> <a href="mailto:a@b.test">mail</a> <img src="/_assets/a.png" srcset="/_assets/a-2x.png 2x, /_assets/a-3x.png 3x" alt="An image"></p></section></main></body></html>`,
  "upper case, entities and odd markup": `<HTML><BODY><DIV CLASS="Box One" DATA-CAELO-MODULE-ID="${CARDS}"><A HREF="/Caf&eacute;?x=1&amp;y=2">Caf&eacute;</A><p>open paragraph<div class="inner">closes it</div><br/><span/>after a self-closed span<li>stray item</ul></p></DIV></BODY></HTML>`,
  "svg, template, script and style": `<html><head><style>.a > .b { color: red } /* <a href="/in-css"> */</style><script>var s = '<a href="/in-script">x</a>';</script></head><body><svg viewBox="0 0 1 1"><use href="#icon"/><image href="/_assets/i.svg"/><path d="M0 0"/></svg><template><a href="/in-template">t</a><script type="application/ld+json">{"@id":"#inert"}</script></template><noscript><img src="/_assets/noscript.png" alt=""></noscript><iframe src="/embed"></iframe><video poster="/_assets/p.jpg" src="/_assets/v.mp4"></video></body></html>`,
  "json-ld a parser refuses, in a module": `<html><body><div data-caelo-module-id="${CARDS}"><script type="application/ld+json">{"@context":"https://schema.org","@id":"#x"</script><script type="application/ld+json">{"@id":"#x"}</script><button onclick="go()">Go</button></div></body></html>`,
  "page-data regions": `<html><body><section data-caelo-module-id="${CARDS}"><!--caelo-src:events:list--><ul><li><a href="/e/1">One</a></li></ul><!--/caelo-src--><a href="/after">after</a></section></body></html>`,
  empty: "",
  "text only": "no markup at all, just text with /a/path and <",
};

const pageOf = (name: string, html: string): StagedPage => ({
  pageId: id(1),
  path: `/${name.length}`,
  url: `https://staged.caelo.invalid/${name.length}/`,
  html,
});

/** As JSON: the markup forest has parent links, facts come back through JSON anyway. */
const forest = (roots: ReturnType<typeof parseMarkup>): unknown =>
  JSON.parse(JSON.stringify(roots, (key, value) => (key === "parent" ? undefined : value)));

describe("#1872 — one parse for three readers", () => {
  for (const [name, html] of Object.entries(PAGES)) {
    it(`reads what each reader reads alone: ${name}`, () => {
      const page = pageOf(name, html);
      const shared = new PageParse(page);
      expect(forest(shared.markup())).toEqual(forest(parseMarkup(html)));
      expect(shared.links()).toEqual(extractLinks(html));
      expect(shared.pageFacts()).toEqual(extractPageFacts(page, new Set(), "no-sitemap"));
    });

    it(`gives every check the facts it takes alone: ${name}`, () => {
      const prepared = prepareStructure(MODULES);
      const page = pageOf(name, html);
      // Alone: no shared parse is set up for the page.
      expect(pageParseOf(page)).toBeUndefined();
      const alone = {
        structure: structurePageFacts(page, prepared, () => {}),
        links: linkFacts(page),
        "structured-data": structuredDataFacts(page),
      };
      // Through takeFacts, which sets one up for the page it hands the steps.
      const failures = new Map<string, StepFailure>();
      const taken = takeFacts(
        page,
        coreFactSteps(prepared, (m) => prepared.digests.get(m) ?? ""),
        failures,
      );
      expect(failures.size).toBe(0);
      expect(JSON.parse(JSON.stringify(taken.facts))).toEqual(JSON.parse(JSON.stringify(alone)));
    });
  }

  it("is the parse every core step reads the page through when the facts are taken", () => {
    const prepared = prepareStructure(MODULES);
    const steps = coreFactSteps(prepared, (m) => prepared.digests.get(m) ?? "");
    expect([...steps.keys()].sort()).toEqual(["links", "structure", "structured-data"]);
    for (const [checkId, step] of steps) {
      // A probe that runs before the step: it sees the page the steps are
      // handed, with a shared parse set up and nothing parsed yet.
      let handed: PageParse | undefined;
      const probe: PreparedFacts = {
        extract(page) {
          handed = pageParseOf(page);
          expect(handed?.parsed).toBe(false);
          return {};
        },
        digest: () => "",
      };
      const failures = new Map<string, StepFailure>();
      takeFacts(
        pageOf("handed", PAGES.ordinary as string),
        new Map([
          ["probe", probe],
          [checkId, step],
        ]),
        failures,
      );
      expect(failures.size).toBe(0);
      // The step asked the shared parse: it made no parse of its own.
      expect(handed?.parsed).toBe(true);
    }
  });

  it("parses a page once, however many readers ask", () => {
    const page = pageOf("once", PAGES.ordinary as string);
    sharePageParse(page);
    const parse = pageParseOf(page) as PageParse;
    // The same objects: nothing was read a second time.
    expect(parse.markup()).toBe(parse.markup());
    expect(parse.links()).toBe(parse.links());
    expect(parse.pageFacts()).toBe(parse.pageFacts());
    // Setting it up again keeps the parse made.
    sharePageParse(page);
    expect(pageParseOf(page)).toBe(parse);
  });

  it("cuts off a reader that throws and lets the others read on", () => {
    const html = PAGES.ordinary as string;
    const page = pageOf("throws", html);
    // The links' reader gives up at its third tag.
    const parse = new PageParse(page, (p, cursor) => {
      const links = linkReader(p.html, cursor);
      let tags = 0;
      return {
        markup: markupReader(),
        links: {
          ...links,
          onopentag(name, attrs) {
            tags += 1;
            if (tags === 3) throw new Error("the links' reader broke");
            links.onopentag(name, attrs);
          },
        },
        pageFacts: auditPageFactsSink(p, new Set(), "no-sitemap", cursor),
      };
    });
    // Its step gets its error, each time it asks.
    expect(() => parse.links()).toThrow("the links' reader broke");
    expect(() => parse.links()).toThrow("the links' reader broke");
    // The other readers read the whole page, as they do alone.
    expect(forest(parse.markup())).toEqual(forest(parseMarkup(html)));
    expect(parse.pageFacts()).toEqual(extractPageFacts(page, new Set(), "no-sitemap"));
  });
});
