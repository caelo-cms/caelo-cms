// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D1 — a part of the page that ends outside content refuses only the
 * plugin values after it (`page-reading.ts`, file header). Held against the
 * whole page: random pages of modules that do and do not end in content,
 * with plugin values in random places, composed with the rule, then the
 * whole page read as a browser reads it (parse5, scripting on and off).
 * Every value the rule kept must stand in plain HTML element content there,
 * and every value before the first open part must be kept.
 */

import { describe, expect, it } from "bun:test";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { pluginValue } from "./lists/plugin-values.js";
import {
  OPEN_MARKUP_RULE,
  pageFrame,
  positionBefore,
  readOpenUnits,
  refusedFrom,
  templateEndsInContent,
} from "./page-reading.js";
import { composePageWithLayout } from "./preview-compose.js";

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

/** Module templates around one richtext field: some end in content, some leave something open. */
const CLOSED = [
  '<div class="a">{{body}}</div>',
  "<section><h2>T</h2><div>{{body}}</div></section>",
  '<div>{{body}}</div><p class="note">x',
  "<ul><li>{{body}}</li></ul>",
  '<div>{{body}}</div><svg viewBox="0 0 2 2"><path d="M0 0"/></svg>',
  '<div>{{body}}</div><noscript><img src=x alt=""></noscript>',
];
const OPEN = [
  "<div>{{body}}</div><noscript>",
  "<div>{{body}}</div><textarea>",
  "<div>{{body}}</div><svg><g>",
  "<div>{{body}}</div><!-- note",
  "<div>{{body}}</div><select><option>a",
  "<div>{{body}}</div><math><mi>",
];

/** The text a kept value renders as: a paragraph holding its marker. */
const renderedValue = (marker: string) => `<p>${marker}</p>`;

interface Placed {
  readonly block: string;
  readonly inLayout: boolean;
  readonly index: number;
  readonly open: boolean;
  readonly marker: string | null;
}

/** Elements whose content is not plain HTML element content for a value. */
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
  "template",
  "option",
  "optgroup",
]);

/**
 * Where every marker stands when the whole page is read: true when it is the
 * text of a `<p>` in plain HTML element content.
 */
function markersInContent(html: string, scripting: boolean): Map<string, boolean> {
  const found = new Map<string, boolean>();
  const doc = parse(html, { scriptingEnabled: scripting });
  const walk = (node: Node, plain: boolean): void => {
    if (node.nodeName === "#text") {
      const text = (node as DefaultTreeAdapterTypes.TextNode).value;
      for (const m of text.matchAll(/PV\d+/g)) {
        const parent = node.parentNode as Element | null;
        const ok = plain && parent !== null && "tagName" in parent && parent.tagName === "p";
        found.set(m[0], (found.get(m[0]) ?? true) && ok);
      }
      return;
    }
    if (node.nodeName === "#comment") {
      const data = (node as DefaultTreeAdapterTypes.CommentNode).data;
      for (const m of data.matchAll(/PV\d+/g)) found.set(m[0], false);
      return;
    }
    const element = node as Element;
    const html5 =
      !("namespaceURI" in element) || element.namespaceURI === "http://www.w3.org/1999/xhtml";
    const here = plain && html5 && !("tagName" in element && NOT_CONTENT.has(element.tagName));
    const children =
      "content" in element && element.content
        ? (element.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : ((element as unknown as { childNodes?: Node[] }).childNodes ?? []);
    for (const child of children) walk(child, here && !("content" in element && element.content));
  };
  walk(doc, true);
  return found;
}

function randomPage(rand: () => number, seed: number) {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const layoutSlots = ["header", "content", "footer", "aside"]
    .map((n) => ({ n, k: rand() }))
    .sort((a, b) => a.k - b.k)
    .map((s) => s.n);
  const layoutHtml = `<!doctype html><html><head><title>t</title></head><body>${layoutSlots
    .map((n) => `<div class="${n}"><caelo-slot name="${n}"></caelo-slot></div>`)
    .join("")}</body></html>`;
  const templateSlots = rand() < 0.5 ? ["main"] : ["main", "side"];
  const templateHtml = templateSlots
    .map((n) => `<div class="t-${n}"><caelo-slot name="${n}"></caelo-slot></div>`)
    .join("");
  let marker = 0;
  const placed: Placed[] = [];
  const module = (block: string, inLayout: boolean, index: number) => {
    const open = rand() < 0.15;
    const withValue = rand() < 0.5;
    const html = open ? pick(OPEN) : pick(CLOSED);
    const id = `m-${seed}-${block}-${index}`;
    const mk = withValue ? `PV${seed * 1000 + marker++}` : null;
    placed.push({ block, inLayout, index, open, marker: mk });
    return {
      moduleId: id,
      slug: id,
      displayName: id,
      html,
      css: "",
      js: "",
      fields: [{ name: "body", kind: "richtext" as const }],
      contentValues: {
        body:
          mk === null
            ? "<em>core</em>"
            : pluginValue(
                {
                  plugin: "evil",
                  point: "content-variants",
                  address: `${id}/body`,
                  type: "richtext",
                },
                renderedValue(mk),
              ),
      },
    };
  };
  const blocks = templateSlots.map((n) => ({
    blockName: n,
    modules: Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => module(n, false, i)),
  }));
  const layoutBlocks = layoutSlots
    .filter((n) => n !== "content")
    .map((n) => ({
      blockName: n,
      modules: Array.from({ length: Math.floor(rand() * 3) }, (_, i) => module(n, true, i)),
    }));
  return { layoutHtml, templateHtml, blocks, layoutBlocks, placed };
}

describe("#1875 D1: an open part refuses only the plugin values after it", () => {
  it("keeps no value a reading of the whole page puts outside content, and refuses none before the first open part", () => {
    let pagesWithOpen = 0;
    let keptAfterAnOpenPart = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const rand = random(seed);
      const page = randomPage(rand, seed);
      const out = composePageWithLayout({
        layoutHtml: page.layoutHtml,
        layoutCss: "",
        layoutBlocks: page.layoutBlocks,
        templateHtml: page.templateHtml,
        templateCss: "",
        blocks: page.blocks,
      });
      const refused = new Set(
        out.moduleFailures
          .filter((f) => f.reason.endsWith(`:${OPEN_MARKUP_RULE}`))
          .map((f) => f.moduleId),
      );
      const frame = pageFrame({ templateHtml: page.templateHtml, layoutHtml: page.layoutHtml });
      expect(frame.ordered).toBe(true);
      const at = (p: Placed) => frame.positionOf(p.block, p.inLayout, p.index);
      const ordered = [...page.placed].sort((a, b) => {
        const x = at(a);
        const y = at(b);
        return x && y ? (positionBefore(x, y) ? -1 : positionBefore(y, x) ? 1 : 0) : 0;
      });
      const firstOpen = ordered.findIndex((p) => p.open);
      if (firstOpen !== -1) pagesWithOpen += 1;
      const onPage = [
        ...markersInContent(out.html, true).entries(),
        ...markersInContent(out.html, false).entries(),
      ];
      const inContent = new Map<string, boolean>();
      for (const [m, ok] of onPage) inContent.set(m, (inContent.get(m) ?? true) && ok);
      for (const [k, p] of ordered.entries()) {
        if (p.marker === null) continue;
        const id = `m-${seed}-${p.block}-${p.index}`;
        const kept = !refused.has(id) && out.html.includes(renderedValue(p.marker));
        // Sound: a kept value stands in plain content on the whole page.
        if (kept)
          expect({ seed, marker: p.marker, inContent: inContent.get(p.marker) }).toEqual({
            seed,
            marker: p.marker,
            inContent: true,
          });
        // Precise: nothing before the first open part is refused for it.
        if (firstOpen === -1 || k <= firstOpen) {
          expect({ seed, id, refused: refused.has(id) }).toEqual({ seed, id, refused: false });
        }
        if (kept && firstOpen !== -1 && k > firstOpen) keptAfterAnOpenPart += 1;
      }
    }
    // The run met open parts, and the rule never kept a value after one.
    expect(pagesWithOpen).toBeGreaterThan(50);
    expect(keptAfterAnOpenPart).toBe(0);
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
