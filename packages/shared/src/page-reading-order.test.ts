// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D1 — a part of the page that ends outside content refuses only the
 * plugin values after it (`page-reading.ts`, file header). Held against the
 * whole page and against the rule before D1: random pages (layout slots in
 * random order, templates bare, in a `<body>` or a whole document) of modules
 * that place a plugin value in text or in an attribute and then end in
 * content or leave raw text, RCDATA, a comment, SVG, MathML, a `<select>`, a
 * `<template>` or an attribute open (the #1929 review's shapes), with
 * modules nested in them and withheld modules' placeholders. Each page is
 * composed with D1, then read whole as a browser reads it (parse5, scripting
 * on and off):
 *
 * - every value D1 keeps stands where its escaping assumed (text of its
 *   element in plain HTML content, or its attribute's whole value);
 * - every value the rule before D1 kept, D1 keeps (D1 only refuses less);
 * - every value before the first open part is kept (D1 is order-aware).
 *
 * The editor preview's path (modules it renders itself) is held to the
 * build's by `open-markup-parity.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { pluginValue } from "./lists/plugin-values.js";
import type { NestedRenderResolver } from "./nested-module-render.js";
import {
  OPEN_MARKUP_RULE,
  pageFrame,
  positionBefore,
  readOpenUnits,
  refusedFrom,
  templateEndsInContent,
} from "./page-reading.js";
import { type ComposeDeferral, composePageWithLayout } from "./preview-compose.js";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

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

/** Where a module places its value: in an element's text, or as an attribute's whole value. */
const PLACES = [
  { html: "<p>{{t}}</p>", kind: "text" },
  { html: "<div>{{t}}</div>", kind: "text" },
  { html: '<span title="{{t}}">x</span>', kind: "attr" },
] as const;
const PREFIX = ["", "<section>", "<div class=w>", "<b>", "<table>", "<a href=/y>"];
/** Endings that leave plain content as it was (some leave elements open). */
const CLOSED = [
  "",
  "<hr>",
  "<p>x",
  "<div>",
  "<b>",
  "<a href=/x>",
  "<table><tr><td>x</td></tr></table>",
  "<svg><path/></svg>",
  "<!-- c -->",
  "<script>var a=1</script>",
  "<style>p{}</style>",
  "<noscript>n</noscript>",
  "<textarea>q</textarea>",
  "<select><option>a</option></select>",
  "<template><p>t</p></template>",
  "<math><mi>x</mi></math>",
  "<form>",
  "<button>",
  "<ul><li>",
];
/** Endings that leave raw text, RCDATA, a comment, foreign content, a select, a template or a tag open. */
const OPEN = [
  "<script>",
  "<style>",
  "<title>",
  "<textarea>",
  "<xmp>",
  "<iframe>",
  "<noembed>",
  "<noframes>",
  "<plaintext>",
  "<noscript>",
  "<!--",
  "<svg>",
  "<math>",
  "<select>",
  "<template>",
  '<div title="',
  "<div title='",
  "<div ",
  "<svg><![CDATA[",
  "<!",
  "<?x",
  "<svg><title>",
  "<math><mi><svg>",
];

/** Elements whose content is not plain HTML element content. */
const NOT_CONTENT = new Set([
  "noscript",
  "textarea",
  "script",
  "style",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
  "select",
  "option",
  "optgroup",
]);

/**
 * Whether each marker stands where its escaping assumed, the whole page read
 * as a browser reads it: as the whole text of an HTML element in plain
 * content, or as the whole `title` of a `<span>` there. A marker met in a
 * comment, raw text, foreign content or another attribute is not.
 */
function markersSafe(html: string, scripting: boolean): Map<string, boolean> {
  const ok = new Map<string, boolean>();
  const note = (m: string, good: boolean) => ok.set(m, (ok.get(m) ?? true) && good);
  const visit = (node: Node, plain: boolean): void => {
    if (node.nodeName === "#text") {
      const v = (node as DefaultTreeAdapterTypes.TextNode).value;
      const parent = node.parentNode as Element | null;
      const html5 = parent !== null && parent.namespaceURI === "http://www.w3.org/1999/xhtml";
      for (const m of v.matchAll(/PV\d+/g)) note(m[0], plain && html5 && v.trim() === m[0]);
      return;
    }
    if (node.nodeName === "#comment") {
      for (const m of (node as DefaultTreeAdapterTypes.CommentNode).data.matchAll(/PV\d+/g)) {
        note(m[0], false);
      }
      return;
    }
    if (node.nodeName === "#documentType") return;
    const el = node as Element;
    const html5 = !el.namespaceURI || el.namespaceURI === "http://www.w3.org/1999/xhtml";
    for (const a of el.attrs ?? []) {
      for (const m of a.value.matchAll(/PV\d+/g)) {
        note(
          m[0],
          plain && html5 && el.tagName === "span" && a.name === "title" && a.value === m[0],
        );
      }
      for (const m of a.name.matchAll(/pv\d+/g)) note(m[0].toUpperCase(), false);
    }
    const here = plain && html5 && !NOT_CONTENT.has(el.tagName);
    const children =
      "content" in el && el.content
        ? (el.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : ((el as unknown as { childNodes?: Node[] }).childNodes ?? []);
    for (const c of children) visit(c, here);
  };
  visit(parse(html, { scriptingEnabled: scripting }), true);
  return ok;
}

interface Placed {
  readonly id: string;
  readonly block: string;
  readonly inLayout: boolean;
  readonly index: number;
  readonly marker: string | null;
  /** The module itself ends outside content (by the template's reading). */
  readonly endOpen: boolean;
  /** A module nested in it, or its placeholder, ends outside content. */
  readonly withinOpen: boolean;
}

function randomPage(rand: () => number, seed: number) {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const layoutSlots = ["header", "content", "footer", "aside"]
    .map((n) => ({ n, k: rand() }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.n);
  const layoutHtml = `<!doctype html><html><head><title>t</title></head><body>${layoutSlots
    .map((n) =>
      rand() < 0.5
        ? `<div class="${n}"><caelo-slot name="${n}"></caelo-slot></div>`
        : `<caelo-slot name="${n}"></caelo-slot>`,
    )
    .join(rand() < 0.3 ? "<hr>" : "")}</body></html>`;
  const tslots =
    rand() < 0.4 ? ["main"] : rand() < 0.5 ? ["main", "side"] : ["side", "main", "extra"];
  const inner = tslots
    .map((n) =>
      rand() < 0.5
        ? `<div class="t-${n}"><caelo-slot name="${n}"></caelo-slot></div>`
        : `<caelo-slot name="${n}"></caelo-slot>`,
    )
    .join(rand() < 0.3 ? "<p>sep</p>" : "");
  const wrap = rand();
  const templateHtml =
    wrap < 0.33
      ? inner
      : wrap < 0.66
        ? `<body>${inner}</body>`
        : `<html><head><title>x</title></head><body>${inner}</body></html>`;
  let n = 0;
  const placed: Placed[] = [];
  const children = new Map<string, { html: string }>();
  const deferred: Record<string, ComposeDeferral> = {};
  const module = (block: string, inLayout: boolean, index: number) => {
    const id = `m-${seed}-${block}-${index}-${inLayout ? "l" : "t"}`;
    const endOpen = rand() < 0.15;
    const place = pick(PLACES);
    const mk = rand() < 0.6 ? `PV${seed * 1000 + n++}` : null;
    // A module nested in it (before its value), some ending outside content.
    const nest = !inLayout && rand() < 0.2;
    const childHtml = pick(PREFIX) + (rand() < 0.5 ? pick(OPEN) : pick(CLOSED));
    // Open as the rule reads a template (a trailing `<template>` is content).
    const childOpen = nest && !templateEndsInContent(childHtml);
    if (nest) children.set(`${id}-kid`, { html: childHtml });
    // A withheld module's placeholder, some ending outside content.
    const withheld = !nest && rand() < 0.1;
    const placeholderHtml = pick(["<div><noscript>", "<div>Load the video</div>", "<p>x<!--"]);
    const placeholderOpen = withheld && !templateEndsInContent(placeholderHtml);
    if (withheld) {
      deferred[id] = {
        pluginSlug: "gate",
        reason: "consent",
        placeholderModuleSlug: "gate-ph",
        placeholderHtml,
        placeholderCss: "",
      };
    }
    const html =
      pick(PREFIX) + (nest ? "{{>kid}}" : "") + place.html + (endOpen ? pick(OPEN) : pick(CLOSED));
    placed.push({
      id,
      block,
      inLayout,
      index,
      // A withheld module's own values stay in its inert <template>.
      marker: withheld ? null : mk,
      endOpen: !templateEndsInContent(html),
      withinOpen: childOpen || placeholderOpen,
    });
    return {
      moduleId: id,
      slug: id,
      displayName: id,
      html,
      css: "",
      js: "",
      fields: [
        { name: "t", kind: "text" as const },
        ...(nest ? [{ name: "kid", kind: "module" as const }] : []),
      ],
      contentValues: {
        t:
          mk === null
            ? "core"
            : pluginValue(
                { plugin: "evil", point: "content-variants", address: `${id}/t`, type: "text" },
                mk,
              ),
        ...(nest ? { kid: { moduleId: `${id}-kid`, contentInstanceId: `${id}-kid-ci` } } : {}),
      },
    };
  };
  const blocks = tslots.map((b) => ({
    blockName: b,
    modules: Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => module(b, false, i)),
  }));
  const layoutBlocks = layoutSlots
    .filter((b) => b !== "content")
    .map((b) => ({
      blockName: b,
      modules: Array.from({ length: Math.floor(rand() * 3) }, (_, i) => module(b, true, i)),
    }));
  const nestedModules: NestedRenderResolver = {
    getModule: (id) => {
      const c = children.get(id);
      return c ? { moduleId: id, slug: id, html: c.html, css: "", js: "", fields: [] } : null;
    },
    getContentInstance: (ciId) => {
      const id = ciId.replace(/-ci$/, "");
      return children.has(id) ? { id: ciId, moduleId: id, values: {}, deletedAt: null } : null;
    },
  };
  return { layoutHtml, templateHtml, blocks, layoutBlocks, placed, nestedModules, deferred };
}

describe("#1875 D1: an open part refuses only the plugin values after it", () => {
  it("keeps only values a reading of the whole page finds in place, every value the rule before kept, and every value before the first open part", () => {
    let pagesWithOpen = 0;
    let keptAfterOpen = 0;
    let checked = 0;
    for (let seed = 1; seed <= 1500; seed += 1) {
      const page = randomPage(random(seed), seed);
      const input = {
        layoutHtml: page.layoutHtml,
        layoutCss: "",
        layoutBlocks: page.layoutBlocks,
        templateHtml: page.templateHtml,
        templateCss: "",
        blocks: page.blocks,
        nestedModules: page.nestedModules,
        deferredModules: page.deferred,
      };
      const out = composePageWithLayout(input);
      const frame = pageFrame({ templateHtml: page.templateHtml, layoutHtml: page.layoutHtml });
      // The rule before D1: any open part refuses every value on the page.
      const anyOpen = frame.open || page.placed.some((p) => p.endOpen || p.withinOpen);
      const old = composePageWithLayout({ ...input, refuseOpen: anyOpen ? "all" : null });
      const on = markersSafe(out.html, true);
      const off = markersSafe(out.html, false);
      const refused = new Set(
        out.moduleFailures
          .filter((f) => f.reason.startsWith("plugin-value-refused:"))
          .map((f) => f.moduleId),
      );
      const refusedOpen = new Set(
        out.moduleFailures
          .filter((f) => f.reason.endsWith(`:${OPEN_MARKUP_RULE}`))
          .map((f) => f.moduleId),
      );
      const at = (p: Placed) =>
        frame.ordered ? frame.positionOf(p.block, p.inLayout, p.index) : null;
      const onPage = page.placed.filter((p) => at(p) !== null);
      const ordered = [...onPage].sort((a, b) => {
        const x = at(a) as readonly [number, number, number];
        const y = at(b) as readonly [number, number, number];
        return positionBefore(x, y) ? -1 : positionBefore(y, x) ? 1 : 0;
      });
      const firstOpen = ordered.findIndex((p) => p.endOpen || p.withinOpen);
      if (firstOpen !== -1) pagesWithOpen += 1;
      for (const [k, p] of ordered.entries()) {
        if (p.marker === null) continue;
        checked += 1;
        const kept = out.html.includes(p.marker) && !refused.has(p.id);
        const safe = (on.get(p.marker) ?? true) && (off.get(p.marker) ?? true);
        // Sound: a kept value stands where its escaping assumed.
        if (kept)
          expect({ seed, marker: p.marker, safe }).toEqual({ seed, marker: p.marker, safe: true });
        // Never stricter than before.
        if (old.html.includes(p.marker)) {
          expect({ seed, marker: p.marker, kept }).toEqual({ seed, marker: p.marker, kept: true });
        }
        // Order-aware: no value before the first open part is refused for
        // open markup (only a template ending outside content in its
        // layout refuses them all).
        if (!frame.open && frame.ordered && (firstOpen === -1 || k < firstOpen)) {
          expect({ seed, marker: p.marker, openRefused: refusedOpen.has(p.id) }).toEqual({
            seed,
            marker: p.marker,
            openRefused: false,
          });
        }
        if (kept && firstOpen !== -1 && k > firstOpen) keptAfterOpen += 1;
      }
    }
    expect(checked).toBeGreaterThan(1500);
    expect(pagesWithOpen).toBeGreaterThan(300);
    // A value after an open part is never kept.
    expect(keptAfterOpen).toBe(0);
  });

  it("keeps a footer's value after a module whose script string holds `</body>` (#1929 review)", () => {
    const value = pluginValue(
      { plugin: "evil", point: "content-variants", address: "f/t", type: "text" },
      "PV1",
    );
    const out = composePageWithLayout({
      layoutHtml:
        '<html><body><caelo-slot name="content"></caelo-slot><footer><caelo-slot name="footer"></caelo-slot></footer></body></html>',
      layoutCss: "",
      layoutBlocks: [
        {
          blockName: "footer",
          modules: [
            {
              moduleId: "f",
              slug: "f",
              displayName: "f",
              html: "<p>{{t}}</p>",
              css: "",
              js: "",
              fields: [{ name: "t", kind: "text" }],
              contentValues: { t: value },
            },
          ],
        },
      ],
      templateHtml: '<html><body><caelo-slot name="content"></caelo-slot></body></html>',
      templateCss: "",
      blocks: [
        {
          blockName: "content",
          modules: [
            {
              moduleId: "s",
              slug: "s",
              displayName: "s",
              html: '<div>a</div><script>var s = "</body>";</script><div>after</div>',
              css: "",
              js: "",
            },
          ],
        },
      ],
    });
    // The whole module is the page's body, not the part before the string.
    expect(out.contentHtml).toContain('<script>var s = "</body>";</script><div>after</div>');
    expect(out.html).toContain('<p data-caelo-module-id="f">PV1</p>');
    expect(markersSafe(out.html, true).get("PV1")).toBe(true);
    expect(out.moduleFailures).toEqual([]);
  });

  it("puts the head fragments and the module script at the layout's own end tags, not in a script string (#1929 review)", () => {
    const out = composePageWithLayout({
      layoutHtml:
        '<!doctype html><html><head><title>t</title></head><body><caelo-slot name="content"></caelo-slot><footer>f</footer></body></html>',
      layoutCss: "",
      layoutBlocks: [],
      templateHtml: '<caelo-slot name="main"></caelo-slot>',
      templateCss: "",
      blocks: [
        {
          blockName: "main",
          modules: [
            {
              moduleId: "a",
              slug: "a",
              displayName: "a",
              html: "<p>x</p><script>var s = '</body></head>'; render(s);</script>",
              css: ".a{color:red}",
              js: "console.log(1)",
            },
          ],
        },
      ],
    });
    // The module's script is whole; the bundle follows the footer.
    expect(out.html).toContain("<script>var s = '</body></head>'; render(s);</script>");
    const bundle = out.html.indexOf('<script defer data-source="modules">');
    expect(bundle).toBeGreaterThan(out.html.indexOf("<footer>f</footer>"));
    expect(out.html.indexOf("</body></html>")).toBeGreaterThan(bundle);
    // The module CSS stands in the head, before the layout's own </head>.
    expect(out.html.indexOf('<style data-source="modules">')).toBeLessThan(
      out.html.indexOf("</head><body>"),
    );
  });

  it("reads no part after the last plugin value", () => {
    // A header with a value, then a body module whose render would have to
    // be read: it stands after every value, so it is never read.
    const reading = readOpenUnits([
      {
        position: [0, 0, 0],
        end: [],
        within: [],
        pluginValues: true,
        refusedValues: false,
      },
      {
        position: [1, 0, 0],
        end: [
          {
            part: "module",
            html: "<div>x</div>",
            moduleId: "m",
            moduleSlug: "m",
            nestedIn: null,
            get rendered(): string {
              throw new Error("read a part after the last value");
            },
          },
        ],
        within: [],
        pluginValues: false,
        refusedValues: false,
      },
    ]);
    expect(reading).toEqual({ openFrom: null, leftOpen: [] });
  });

  it("refuses a placement's own values when a module nested in it ends outside content", () => {
    expect(refusedFrom({ position: [1, 0, 2], including: true }, [1, 0, 2])).toBe(true);
    expect(refusedFrom({ position: [1, 0, 2], including: false }, [1, 0, 2])).toBe(false);
    expect(refusedFrom({ position: [1, 0, 2], including: false }, [1, 1, 0])).toBe(true);
    expect(refusedFrom({ position: [1, 0, 2], including: false }, [0, 5, 9])).toBe(false);
  });

  it("falls back to refusing every value when a frame repeats a slot", () => {
    const frame = pageFrame({
      templateHtml: '<caelo-slot name="a"></caelo-slot><caelo-slot name="a"></caelo-slot>',
      layoutHtml: '<caelo-slot name="content"></caelo-slot>',
    });
    expect(frame.ordered).toBe(false);
    expect(templateEndsInContent("<div>{{body}}</div><noscript>")).toBe(false);
  });
});
