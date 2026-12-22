// SPDX-License-Identifier: MPL-2.0

/**
 * S3 (#1876) — the one-parse read of a staged page, cut into its own part
 * and its chrome's parts, puts the whole page back exactly: the facts a
 * whole-page read gives (both extractors, as the feed used them before),
 * but that a chrome text has no section anchor. Generated pages vary the
 * layout's markup, its placements and the body, entities, broken markup
 * and the caps that cut a long page.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedChromePart,
  type PageOutputFacts,
  type PluginAuditPageFacts,
  wholePageFacts,
} from "@caelo-cms/plugin-sdk";
import {
  type ComposeModule,
  composePageWithLayout,
  PAGE_BODY_START,
  PAGE_BODY_STOP,
  PAGE_PART_CUT,
  splitPageParts,
  stripContentInstances,
} from "@caelo-cms/shared";
import { extractPageFacts } from "./audit-facts/page-facts.js";
import { siteHostsOf } from "./audit-facts/site-urls.js";
import { type ComposedModuleRef, extractPageHtmlFacts } from "./page-output-facts.js";
import { extractStagedPageFacts } from "./staged-page-facts.js";

const ORIGINS = new Set(["https://example.com"]);
const HOSTS = siteHostsOf(["https://example.com"]);
const URL = "https://example.com/de/preise/";

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SNIPPETS = [
  (n: number) => `<h2 id="s${n}">Abschnitt ${n}</h2>`,
  (n: number) => `<p>Text ${n} mit <b>fett</b> &amp; <a href="/de/seite-${n}/">Link ${n}</a>.</p>`,
  (n: number) => `<section id="sec-${n}"><h3>Teil ${n}</h3><p>Absatz ${n}</p></section>`,
  (n: number) => `<img src="/_assets/bild-${n}.0123456789abcdef.webp" alt="Bild ${n}">`,
  () => `<img src="/x.png">`,
  (n: number) => `<a href="https://other.org/${n}"><img src="/logo.png" alt="Logo ${n}"></a>`,
  () => `<form><label>E-Mail</label><input type="submit" value="Senden"></form>`,
  () => `<pre>code()</pre><p translate="no">Marke</p>`,
  (n: number) => `<ul><li data-caelo-list-item="i${n}"><a href="/de/">Start</a></li></ul>`,
  (n: number) => `<h1>Titel ${n}</h1>`,
  () => `<h4></h4>`,
  () => `<script type="application/ld+json">{"@type":"Thing","name":"x"}</script>`,
  () => `<p>Offen <b>nicht geschlossen`,
  (n: number) => `<button title="Knopf ${n}">${n}</button>`,
  (n: number) => `<article id="a${n}"><p>Artikel ${n}</p></article>`,
];

function moduleHtml(r: () => number, n: number): string {
  const count = 1 + Math.floor(r() * 4);
  let html = "";
  for (let i = 0; i < count; i += 1) {
    const s = SNIPPETS[Math.floor(r() * SNIPPETS.length)] as (n: number) => string;
    html += s(n * 10 + i);
  }
  return `<div>${html}</div>`;
}

function mod(id: string, html: string): ComposeModule {
  return { moduleId: id, slug: id, html, css: "", js: "", fields: [], values: {} } as ComposeModule;
}

/** A generated page: its layout (frame text maybe), header and footer placements, a body. */
function page(seed: number, longBody: boolean) {
  const r = rng(seed);
  const frame = r() < 0.5 ? `<a href="/de/">Zur Startseite</a><span>Rahmen</span>` : "";
  const headers = Array.from({ length: Math.floor(r() * 3) }, (_, i) =>
    mod(`h${i}`, moduleHtml(r, 100 + i)),
  );
  const footers = Array.from({ length: Math.floor(r() * 3) }, (_, i) =>
    mod(`f${i}`, moduleHtml(r, 200 + i)),
  );
  const bodyCount = longBody ? 400 : 1 + Math.floor(r() * 4);
  const body = Array.from({ length: bodyCount }, (_, i) =>
    mod(`b${i % 7}`, longBody ? `<p>${"Wort ".repeat(120)}${i}</p>` : moduleHtml(r, i)),
  );
  const adjacent = r() < 0.3;
  const layoutHtml = adjacent
    ? `<html lang="de"><head><title>Preise</title><meta name="description" content="d"></head><body>${frame}<caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot><caelo-slot name="footer"></caelo-slot>${frame}</body></html>`
    : `<html lang="de"><head><title>Preise</title><script type="application/ld+json">{"@type":"WebPage"}</script><meta property="og:title" content="P"><link rel="canonical" href="${URL}"></head><body>${frame}<header><caelo-slot name="header"></caelo-slot></header><main id="main"><caelo-slot name="content"></caelo-slot></main><footer><h2 id="f">Fuß</h2><caelo-slot name="footer"></caelo-slot></footer></body></html>`;
  const input = {
    templateHtml: '<div class="t"><caelo-slot name="main"></caelo-slot></div>',
    templateCss: "",
    blocks: [{ blockName: "main", modules: body }],
    layoutHtml,
    layoutCss: "",
    layoutBlocks: [
      { blockName: "header", modules: headers },
      { blockName: "footer", modules: footers },
    ],
    stampContentInstances: true,
    markParts: true,
  } as unknown as Parameters<typeof composePageWithLayout>[0];
  const composed: ComposedModuleRef[] = [
    ...headers.map((m) => ({
      moduleId: m.moduleId,
      zone: "layout" as const,
      contentInstanceId: null,
    })),
    ...footers.map((m) => ({
      moduleId: m.moduleId,
      zone: "layout" as const,
      contentInstanceId: null,
    })),
    ...body.map((m) => ({ moduleId: m.moduleId, zone: "page" as const, contentInstanceId: null })),
  ];
  return { html: composePageWithLayout(input).html, composed };
}

/** The page's facts as the feed read them before: two whole-page parses. */
function before(html: string, composed: readonly ComposedModuleRef[]) {
  const shipped = splitPageParts(html).html;
  const output = extractPageHtmlFacts({
    pageId: "p",
    path: "/de/preise/",
    url: URL,
    html: shipped,
    composed,
    siteOrigins: ORIGINS,
  });
  const audit = extractPageFacts(
    { pageId: "p", path: "/de/preise/", url: URL, html: stripContentInstances(shipped) },
    HOSTS,
    "no-sitemap",
  );
  return { output, audit };
}

/** The page's facts read in one pass, cut into parts and put back together. */
function after(html: string, composed: readonly ComposedModuleRef[]) {
  const read = extractStagedPageFacts({
    pageId: "p",
    path: "/de/preise/",
    url: URL,
    html,
    composed,
    siteOrigins: ORIGINS,
    hosts: HOSTS,
    sitemap: "no-sitemap",
  });
  const chrome: Record<string, ContentFeedChromePart> = {};
  const refs = (list: typeof read.chrome.before, side: string) =>
    list.map((p, i) => {
      const hash = `${side}${i}`;
      chrome[hash] = {
        hash,
        output: {
          texts: p.output.texts,
          links: p.output.links.map((l) => ({ ...l, targetPageId: null })),
        },
        audit: p.audit,
      };
      return hash;
    });
  const page = {
    pageId: "p",
    output: {
      ...read.output,
      links: read.output.links.map((l) => ({ ...l, targetPageId: null })),
    } as unknown as PageOutputFacts,
    audit: read.audit,
    chrome: { before: refs(read.chrome.before, "b"), after: refs(read.chrome.after, "a") },
  };
  const whole = wholePageFacts(page, chrome);
  const chromeTexts =
    read.chrome.before.flatMap((p) => p.output.texts).length +
    read.chrome.after.flatMap((p) => p.output.texts).length;
  return {
    read,
    output: whole.output as PageOutputFacts,
    audit: whole.audit as PluginAuditPageFacts,
    chromeTexts,
    beforeTexts: read.chrome.before.flatMap((p) => p.output.texts).length,
    ownTexts: read.output.texts.length,
  };
}

function expectWhole(seed: number, longBody = false) {
  const { html, composed } = page(seed, longBody);
  const old = before(html, composed);
  const now = after(html, composed);
  // The audit facts: exactly the same.
  expect(now.audit).toEqual(old.audit);
  // The output facts: the same, a chrome text without its anchor.
  const { outputHash: _hash, ...oldOutput } = old.output;
  const expected = {
    ...oldOutput,
    texts: oldOutput.texts.map((t, i) =>
      i < now.beforeTexts || i >= now.beforeTexts + now.ownTexts ? { ...t, anchor: null } : t,
    ),
    links: oldOutput.links.map((l) => ({ ...l, targetPageId: null })),
  };
  // The digest is the generator's to set (over the own facts) and
  // wholePageFacts' to extend with the parts' hashes: not compared here.
  const { outputHash: _whole, ...nowOutput } = now.output;
  expect(nowOutput).toEqual(expected as unknown as typeof nowOutput);
  return now;
}

describe("extractStagedPageFacts", () => {
  it("puts every generated page back as a whole-page read gives it", () => {
    let parts = 0;
    for (let seed = 1; seed <= 300; seed += 1) parts += expectWhole(seed).read.chrome.before.length;
    // The generator really makes chrome parts (not only bodies).
    expect(parts).toBeGreaterThan(100);
  });

  it("puts a page cut at the caps back as well", () => {
    for (let seed = 1; seed <= 5; seed += 1) {
      const now = expectWhole(seed, true);
      expect(now.read.output.truncated || now.read.audit.truncated).toBe(true);
    }
  });

  it("keeps the head, JSON-LD and page-wide flags in the page's own part", () => {
    const { html, composed } = page(7, false);
    const now = after(html, composed);
    expect(now.read.audit.title).toBe("Preise");
    for (const p of [...now.read.chrome.before, ...now.read.chrome.after])
      expect(Object.keys(p.audit).sort()).toEqual(["headings", "images", "links", "texts"]);
  });

  it("gives a chrome text no anchor, and a body text the anchor before it", () => {
    const html = page(11, false).html;
    const read = extractStagedPageFacts({
      pageId: "p",
      path: "/de/preise/",
      url: URL,
      html,
      composed: [],
      siteOrigins: ORIGINS,
      hosts: HOSTS,
      sitemap: "no-sitemap",
    });
    for (const p of [...read.chrome.before, ...read.chrome.after])
      for (const t of p.output.texts) expect(t.anchor).toBeNull();
  });

  it("reads a page without part marks whole, as its own part", () => {
    const html =
      "<html><body><header><a href='/de/'>Start</a></header><main><p>Text</p></main></body></html>";
    const read = extractStagedPageFacts({
      pageId: "p",
      path: "/",
      url: URL,
      html,
      composed: [],
      siteOrigins: ORIGINS,
      hosts: HOSTS,
      sitemap: "no-sitemap",
    });
    expect(read.chrome).toEqual({ before: [], after: [] });
    expect(read.output.texts.map((t) => t.text)).toEqual(["Start", "Text"]);
  });
});

describe("extractStagedPageFacts at the body's edges (review of #1952)", () => {
  const layout = (around: string) =>
    `<html lang="de"><head><title>Preise</title></head><body>${around}</body></html>`;
  const read = (html: string) =>
    extractStagedPageFacts({
      pageId: "p",
      path: "/de/preise/",
      url: URL,
      html,
      composed: [],
      siteOrigins: ORIGINS,
      hosts: HOSTS,
      sitemap: "no-sitemap",
    });
  const linkTexts = (parts: readonly { output: { links: readonly { text: string }[] } }[]) =>
    parts.flatMap((p) => p.output.links.map((l) => l.text));

  it("keeps the footer after an empty body (N3: a template that renders nothing)", () => {
    // As the build ships it: the slots unwrapped, the empty body's marks at
    // one offset with the footer's first cut.
    const html = layout(
      `${PAGE_PART_CUT}<nav><a href="/de/">Start</a></nav>${PAGE_PART_CUT}${PAGE_BODY_START}${PAGE_BODY_STOP}${PAGE_PART_CUT}<div><a href="/de/impressum/">Impressum</a></div>${PAGE_PART_CUT}`,
    );
    const split = splitPageParts(html);
    expect(split.body?.start).toBe(split.body?.stop as number);
    const facts = read(html);
    expect(facts.output.links).toEqual([]);
    expect(linkTexts(facts.chrome.before)).toEqual(["Start"]);
    expect(linkTexts(facts.chrome.after)).toEqual(["Impressum"]);
    const old = before(html, []);
    const now = after(html, []);
    expect(now.audit).toEqual(old.audit);
  });

  it("keeps a link the layout closes in the body it opens in (N4)", () => {
    // The body's last link left open: the layout's `</main>` closes it.
    const html = layout(
      `${PAGE_PART_CUT}<nav><a href="/de/">Start</a></nav>${PAGE_PART_CUT}<main>${PAGE_BODY_START}<p>Text <a href="/de/x/">Offen${PAGE_BODY_STOP}</main>${PAGE_PART_CUT}<div><a href="/de/impressum/">Impressum</a></div>${PAGE_PART_CUT}`,
    );
    const facts = read(html);
    expect(facts.output.links.map((l) => l.text)).toEqual(["Offen"]);
    expect(facts.audit.links.map((l) => l.text)).toEqual(["Offen"]);
    expect(linkTexts(facts.chrome.after)).toEqual(["Impressum"]);
    const old = before(html, []);
    const now = after(html, []);
    expect(now.audit).toEqual(old.audit);
  });
});

describe("extractStagedPageFacts caps (Codex on #1952)", () => {
  it("joins the parts past the feed's cap per side into the side's last part", () => {
    const placements = Array.from(
      { length: 205 },
      (_, i) => `${PAGE_PART_CUT}<p>Teil ${i}</p>${PAGE_PART_CUT}`,
    ).join("");
    const html = `<html><body>${placements}${PAGE_BODY_START}<p>Text</p>${PAGE_BODY_STOP}</body></html>`;
    const read = extractStagedPageFacts({
      pageId: "p",
      path: "/de/preise/",
      url: URL,
      html,
      composed: [],
      siteOrigins: ORIGINS,
      hosts: HOSTS,
      sitemap: "no-sitemap",
    });
    expect(read.chrome.before).toHaveLength(200);
    expect(read.chrome.before[198]?.output.texts.map((t) => t.text)).toEqual(["Teil 198"]);
    expect(read.chrome.before[199]?.output.texts.map((t) => t.text)).toEqual([
      "Teil 199",
      "Teil 200",
      "Teil 201",
      "Teil 202",
      "Teil 203",
      "Teil 204",
    ]);
    // Put back together, the page is whole as before.
    const old = before(html, []);
    const now = after(html, []);
    expect(now.audit).toEqual(old.audit);
    expect(now.output.texts.map((t) => t.text)).toEqual(old.output.texts.map((t) => t.text));
  });
});
