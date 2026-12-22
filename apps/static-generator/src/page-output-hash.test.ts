// SPDX-License-Identifier: MPL-2.0

/**
 * #1843, Codex on #1845 — the staged page store keys a page by what its
 * facts are read from: its HTML and page data, the site's hosts and the
 * sitemap's alternates for it. A Stage that changes only a public domain
 * or the sitemap setting reads the pages again.
 */

import { describe, expect, it } from "bun:test";
import {
  composePageWithLayout,
  PAGE_BODY_START,
  PAGE_BODY_STOP,
  PAGE_PART_CUT,
  splitPageParts,
} from "@caelo-cms/shared";
import { linkTargetsOf, stagedPageHash } from "./page-output.js";

const html = "<html><body><a href='https://example.org/x'>x</a></body></html>";
const hosts = new Set(["example.com"]);

describe("stagedPageHash", () => {
  it("is the same for the same inputs, whatever the hosts' order", () => {
    expect(stagedPageHash(html, undefined, new Set(["a.com", "b.com"]), null)).toBe(
      stagedPageHash(html, undefined, new Set(["b.com", "a.com"]), null),
    );
  });

  it("changes with the site's hosts", () => {
    expect(stagedPageHash(html, undefined, hosts, null)).not.toBe(
      stagedPageHash(html, undefined, new Set([...hosts, "example.org"]), null),
    );
  });

  it("changes with the sitemap's alternates for the page", () => {
    const base = stagedPageHash(html, undefined, hosts, null);
    expect(stagedPageHash(html, undefined, hosts, "no-sitemap")).not.toBe(base);
    expect(
      stagedPageHash(html, undefined, hosts, [
        { href: "https://example.com/de/x", path: "/de/x", hreflang: "de" },
      ]),
    ).not.toBe(base);
  });

  it("changes with the HTML and the page data", () => {
    const base = stagedPageHash(html, undefined, hosts, null);
    expect(stagedPageHash(`${html} `, undefined, hosts, null)).not.toBe(base);
    expect(
      stagedPageHash(
        html,
        { shortTitle: "x", pageType: null, properties: {}, terms: {} },
        hosts,
        null,
      ),
    ).not.toBe(base);
  });

  describe("where the page's parts are cut (Codex on #1952)", () => {
    const hashOf = (marked: string) => {
      const split = splitPageParts(marked);
      return stagedPageHash(split.html, undefined, hosts, null, split.marks);
    };

    it("changes when markup moves across a boundary and the HTML stays the same", () => {
      const inChrome = `<body>${PAGE_PART_CUT}<a href="/target/">Target</a>${PAGE_PART_CUT}${PAGE_BODY_START}<p>Body</p>${PAGE_BODY_STOP}</body>`;
      const inBody = `<body>${PAGE_PART_CUT}${PAGE_PART_CUT}${PAGE_BODY_START}<a href="/target/">Target</a><p>Body</p>${PAGE_BODY_STOP}</body>`;
      expect(splitPageParts(inChrome).html).toBe(splitPageParts(inBody).html);
      expect(hashOf(inChrome)).not.toBe(hashOf(inBody));
    });

    it("changes when a link moves from before the layout's content slot to the template's start", () => {
      const compose = (layoutHtml: string, templateHtml: string) =>
        composePageWithLayout({
          templateHtml,
          templateCss: "",
          blocks: [],
          layoutHtml,
          layoutCss: "",
          layoutBlocks: [],
          stampContentInstances: true,
          markParts: true,
        } as unknown as Parameters<typeof composePageWithLayout>[0]).html;
      const head = "<html><head><title>T</title></head><body>";
      const inLayout = compose(
        `${head}<a href="/target/">Target</a><caelo-slot name="content"></caelo-slot></body></html>`,
        "<p>Body</p>",
      );
      const inTemplate = compose(
        `${head}<caelo-slot name="content"></caelo-slot></body></html>`,
        `<a href="/target/">Target</a><p>Body</p>`,
      );
      expect(hashOf(inLayout)).not.toBe(hashOf(inTemplate));
    });

    it("does not depend on the process's mark token", () => {
      const marked = `<body>${PAGE_PART_CUT}<nav></nav>${PAGE_PART_CUT}${PAGE_BODY_START}<p>B</p>${PAGE_BODY_STOP}</body>`;
      const split = splitPageParts(marked);
      expect(split.marks).toBe("c6,c17,s17,e25");
      expect(hashOf(marked)).toBe(
        stagedPageHash(split.html, undefined, hosts, null, "c6,c17,s17,e25"),
      );
    });
  });
});

describe("the staged page hash covers what the page's links resolve to (#1940)", () => {
  const origins = new Set(["https://example.com"]);
  const html =
    '<p><a href="/x">x</a> <a href=\'/y/\'>y</a> <a href=/z?q=1>z</a> <a href="https://other.org/x">out</a> <a href="#top">top</a></p>';

  it("names every site path the anchors link to, with its page", () => {
    const targets = linkTargetsOf(
      html,
      "https://example.com/page/",
      origins,
      new Map([
        ["/x", "page-x"],
        ["/y", "page-y"],
      ]),
    );
    expect(targets.map(([path]) => path)).toEqual(["/x", "/y", "/z"]);
    expect(Object.fromEntries(targets)).toEqual({ "/x": "page-x", "/y": "page-y", "/z": null });
  });

  it("changes when another page takes a linked path, the HTML the same", () => {
    const before = linkTargetsOf(html, "https://example.com/", origins, new Map([["/x", "old"]]));
    const after = linkTargetsOf(html, "https://example.com/", origins, new Map([["/x", "new"]]));
    const hosts = new Set(["example.com"]);
    expect(stagedPageHash(html, undefined, hosts, null, "", before)).not.toBe(
      stagedPageHash(html, undefined, hosts, null, "", after),
    );
    expect(stagedPageHash(html, undefined, hosts, null, "", before)).toBe(
      stagedPageHash(html, undefined, hosts, null, "", [...before]),
    );
  });
});
