// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a module written before manifest format 2 still holds the
 * switcher's placeholder, which nothing fills any more: the Stage audit
 * names it, with the template that replaces it.
 */

import { describe, expect, it } from "bun:test";
import { legacySwitcherFindings } from "./site-audit.js";

describe("the outdated language switcher", () => {
  it("names the modules that still hold the format-1 placeholder", () => {
    const findings = legacySwitcherFindings([
      {
        slug: "header",
        html: '<header><div data-caelo-plugin="international-site" data-page-id="{{page.id}}"></div></header>',
      },
      {
        slug: "switcher",
        html: "<nav><ul>{{#language_links}}<li>{{label}}</li>{{/language_links}}</ul></nav>",
      },
    ]);
    expect(findings.map((f) => [f.rule, f.severity, f.fix?.tool])).toEqual([
      ["language-switcher-outdated", "warning", "insert_module_template"],
    ]);
    expect(findings[0]?.message).toContain("header");
    expect(findings[0]?.message).not.toContain("switcher,");
    expect(findings[0]?.fix?.hint).toContain('"language-switcher"');
  });

  it("finds nothing on a site without the placeholder", () => {
    expect(legacySwitcherFindings([{ slug: "footer", html: "<footer></footer>" }])).toEqual([]);
  });
});
