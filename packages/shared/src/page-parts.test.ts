// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  assertNoPageParts,
  PAGE_BODY_START,
  PAGE_BODY_STOP,
  PAGE_PART_CUT,
  splitPageParts,
  stripPageParts,
} from "./page-parts.js";
import { composePageWithLayout } from "./preview-compose.js";

describe("splitPageParts", () => {
  it("removes the marks and keeps where they stood", () => {
    const html = `<body>${PAGE_PART_CUT}<nav>…</nav>${PAGE_PART_CUT}${PAGE_BODY_START}<main>…</main>${PAGE_BODY_STOP}</body>`;
    const parts = splitPageParts(html);
    expect(parts.html).toBe("<body><nav>…</nav><main>…</main></body>");
    expect(parts.boundaries).toEqual([6, 18, 18, 32]);
    expect(parts.marks).toBe("c6,c18,s18,e32");
    expect(parts.body).toEqual({ start: 18, stop: 32, index: 2 });
    expect(stripPageParts(html)).toBe(parts.html);
  });

  it("leaves a page without marks as it is", () => {
    expect(splitPageParts("<p>x</p>")).toEqual({
      html: "<p>x</p>",
      boundaries: [],
      marks: "",
      body: null,
    });
  });

  it("tells no body apart when a layout shows its content twice", () => {
    const html = `${PAGE_BODY_START}a${PAGE_BODY_STOP}${PAGE_BODY_START}b${PAGE_BODY_STOP}`;
    expect(splitPageParts(html)).toEqual({
      html: "ab",
      boundaries: [0, 1, 1, 2],
      marks: "s0,e1,s1,e2",
      body: null,
    });
  });

  it("keeps text that only looks like a mark", () => {
    const fake = "\u0000caelo:part:not-this-process:cut\u0000";
    expect(splitPageParts(`a${fake}b`).html).toBe(`a${fake}b`);
  });

  it("names the body by its start mark when the body is empty (review of #1952, N3)", () => {
    const html = `${PAGE_PART_CUT}h${PAGE_PART_CUT}${PAGE_BODY_START}${PAGE_BODY_STOP}${PAGE_PART_CUT}f${PAGE_PART_CUT}`;
    const parts = splitPageParts(html);
    expect(parts.boundaries).toEqual([0, 1, 1, 1, 1, 2]);
    expect(parts.body).toEqual({ start: 1, stop: 1, index: 2 });
  });
});

describe("assertNoPageParts (review of #1952, N5)", () => {
  it("passes a page whose marks are gone", () => {
    expect(() =>
      assertNoPageParts(stripPageParts(`a${PAGE_PART_CUT}b`), "/index.html"),
    ).not.toThrow();
  });

  it("fails loudly on a mark that survived", () => {
    const fake = "\u0000caelo:part:not-this-process:cut\u0000";
    expect(() => assertNoPageParts(stripPageParts(`a${fake}b`), "/index.html")).toThrow(
      /\/index\.html: the page still holds a content-feed part mark/,
    );
  });
});

describe("composePageWithLayout markParts", () => {
  const input = {
    templateHtml: '<div class="t"><caelo-slot name="main"></caelo-slot></div>',
    templateCss: "",
    blocks: [
      {
        blockName: "main",
        modules: [
          {
            moduleId: "body-1",
            slug: "b",
            html: "<p>Body</p>",
            css: "",
            js: "",
            fields: [],
            values: {},
          },
        ],
      },
    ],
    layoutHtml:
      '<html><head></head><body><header><caelo-slot name="header"></caelo-slot></header><main><caelo-slot name="content"></caelo-slot></main><footer><caelo-slot name="footer"></caelo-slot></footer></body></html>',
    layoutCss: "",
    layoutBlocks: [
      {
        blockName: "header",
        modules: [
          {
            moduleId: "head-1",
            slug: "h",
            html: "<nav>Menu</nav>",
            css: "",
            js: "",
            fields: [],
            values: {},
          },
        ],
      },
      {
        blockName: "footer",
        modules: [
          {
            moduleId: "foot-1",
            slug: "f",
            html: "<p>Foot</p>",
            css: "",
            js: "",
            fields: [],
            values: {},
          },
        ],
      },
    ],
  } as unknown as Parameters<typeof composePageWithLayout>[0];

  it("marks the body and each layout placement, and changes nothing else", () => {
    const plain = composePageWithLayout(input).html;
    const marked = composePageWithLayout({ ...input, markParts: true });
    expect(stripPageParts(marked.html)).toBe(plain);
    const parts = splitPageParts(marked.html);
    expect(parts.body).not.toBeNull();
    const body = parts.html.slice(parts.body?.start, parts.body?.stop);
    expect(body).toContain("Body");
    expect(body).not.toContain("Menu");
    expect(body).not.toContain("Foot");
    // Two cuts per layout placement, two body marks.
    expect(parts.boundaries.length).toBe(6);
    expect(marked.contentHtml).not.toContain(PAGE_BODY_START);
  });
});
