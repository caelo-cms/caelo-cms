// SPDX-License-Identifier: MPL-2.0

/**
 * #1843, Codex on #1845 — the staged page store keys a page by what its
 * facts are read from: its HTML and page data, the site's hosts and the
 * sitemap's alternates for it. A Stage that changes only a public domain
 * or the sitemap setting reads the pages again.
 */

import { describe, expect, it } from "bun:test";
import { stagedPageHash } from "./page-output.js";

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
});
