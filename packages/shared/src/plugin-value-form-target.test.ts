// SPDX-License-Identifier: MPL-2.0

/**
 * #1817 — a plugin's value as a form's target (`<form action>`,
 * `formaction`). A multilingual header is one module for every language,
 * and its search form needs the results page of the page's own language:
 * `<form data-caelo-search action="{{site_text.search_path}}">`, the site
 * text supplied per language by the international-site plugin. Since
 * v0.12.18 every plugin value there was refused (`context-form-target`),
 * so the form kept the raw placeholder.
 *
 * A form sends what the visitor typed, so a plugin may send it only to this
 * site: the value is accepted when it is the whole target and a same-origin
 * path — after the browser's attribute decoding it starts with exactly one
 * `/` (not `//` or `/\`, which name another host), with no scheme, no
 * whitespace, no control character and no backslash anywhere. Stricter
 * than the link rule on purpose: a link may lead to any https address.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, PAGE } from "./lists/list-fixtures.test.js";
import { type PluginValueOrigin, pluginValue } from "./lists/plugin-values.js";
import type { ListVariantOverlay } from "./lists/render-data.js";
import { createListRenderContext } from "./lists/resolve.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";

const ORIGIN: PluginValueOrigin = {
  plugin: "international-site",
  point: "content-variants",
  address: "layout:header:0/search_path",
  type: "text",
};
const owned = (value: string) => pluginValue(ORIGIN, value);
const refusal = (rule: string) =>
  `plugin-value-refused:international-site.content-variants.layout:header:0/search_path:${rule}`;
const FIELDS: TemplateField[] = [
  { name: "search_path", kind: "text" },
  { name: "on", kind: "boolean" },
];
const FORM = `<form data-caelo-search action="{{search_path}}" role="search"><input type="search" name="q"></form>`;

function render(html: string, value: unknown) {
  return renderTemplate({ html, fields: FIELDS, contentValues: { search_path: value, on: true } });
}

describe("a plugin's value as a form's target (#1817)", () => {
  it("renders a same-origin path as the form's action and a button's formaction", () => {
    for (const path of ["/de/suche/", "/en/search", "/", "/suche/?lang=de#ergebnisse", "/a&b"]) {
      const r = render(FORM, owned(path));
      expect({ path, missing: r.missingSlots }).toEqual({ path, missing: [] });
      expect(r.html).toBe(FORM.replace("{{search_path}}", path.replaceAll("&", "&amp;")));
    }
    const button = render(
      `<button formaction="{{search_path}}">Suchen</button>`,
      owned("/de/suche/"),
    );
    expect(button.missingSlots).toEqual([]);
    expect(button.html).toBe(`<button formaction="/de/suche/">Suchen</button>`);
    // Unquoted, the path is the whole value as well.
    const unquoted = render(
      `<form action={{search_path}}><input name="q"></form>`,
      owned("/de/suche/"),
    );
    expect(unquoted.missingSlots).toEqual([]);
    expect(unquoted.html).toBe(`<form action=/de/suche/><input name="q"></form>`);
  });

  it("refuses every other spelling, and keeps the placeholder raw", () => {
    const cases: [string, string][] = [
      // Another host.
      ["//evil.example/collect", "url-protocol-relative"],
      ["/\\evil.example/collect", "url-characters"],
      ["\\\\evil.example", "url-characters"],
      ["https://evil.example/collect", "url-not-same-origin"],
      ["http://evil.example", "url-not-same-origin"],
      ["mailto:a@evil.example", "url-not-same-origin"],
      // Code.
      ["javascript:alert(1)", "url-scheme"],
      ["data:text/html,x", "url-scheme"],
      // Entity-encoded: what the browser decodes is what counts.
      ["&#47;&#47;evil.example", "url-protocol-relative"],
      ["/&#47;evil.example", "url-protocol-relative"],
      ["/&#x2F;evil.example", "url-protocol-relative"],
      ["/&#92;evil.example", "url-characters"],
      ["&#x2f;\\evil.example", "url-characters"],
      ["javascript&#58;alert(1)", "url-scheme"],
      // Whitespace and control characters, anywhere.
      [" /de/suche/", "url-characters"],
      ["/de/ suche/", "url-characters"],
      ["/de/\tsuche", "url-characters"],
      ["/de/\nsuche", "url-characters"],
      ["/de/\u0000suche", "url-characters"],
      ["/de/\u007fsuche", "url-characters"],
      ["/de/ suche", "url-not-same-origin"],
      ["/de/&#9;suche", "url-characters"],
      // Not a path of this site from its root.
      ["de/suche/", "url-not-same-origin"],
      ["?q=x", "url-not-same-origin"],
      ["#suche", "url-not-same-origin"],
      ["", "url-not-same-origin"],
    ];
    for (const [value, rule] of cases) {
      const r = render(FORM, owned(value));
      expect({ value, missing: r.missingSlots }).toEqual({ value, missing: [refusal(rule)] });
      expect(r.html).toBe(FORM);
    }
  });

  it("refuses a plugin's value that is only part of the target, in the module's markup", () => {
    for (const html of [
      `<form action="/de{{search_path}}"></form>`,
      `<form action="{{search_path}}/suche"></form>`,
      `<form action=" {{search_path}}"></form>`,
      `<form action="{{#on}}{{search_path}}{{/on}}"></form>`,
      `<button formaction="https://{{search_path}}">x</button>`,
    ]) {
      const r = render(html, owned("/de/suche/"));
      expect({ html, missing: r.missingSlots }).toEqual({
        html,
        missing: [refusal("context-form-target")],
      });
    }
  });

  it("renders a core value in a form's target exactly as before", () => {
    const r = render(FORM, "https://other.example/search");
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toBe(FORM.replace("{{search_path}}", "https://other.example/search"));
  });
});

describe("a per-language site text as the search form's target (#1817)", () => {
  const SITE_TEXTS = "00000000-0000-4000-8000-0000000000e1";
  const TEXT_ITEM = "00000000-0000-4000-9000-0000000000e2";
  const at = `list/${SITE_TEXTS}/item/${TEXT_ITEM}/text`;
  const HEADER = `<header><form data-caelo-search action="{{site_text.search_path}}" role="search"><input type="search" name="q" data-caelo-search-input></form></header>`;
  /** The header as the German page renders it, the site text translated by the plugin. */
  const renderGerman = (translated: string) =>
    renderTemplate({
      html: HEADER,
      fields: [],
      contentValues: {},
      lists: createListRenderContext(
        fixtureData({
          pageVariants: new Map([[PAGE.home, { variant: "de", group: null }]]),
          overlays: new Map<string, ListVariantOverlay>([
            [
              "de",
              {
                values: new Map([[at, translated]]),
                hidden: new Set<string>(),
                owners: new Map([[at, "international-site"]]),
                media: new Map(),
              },
            ],
          ]),
          lists: [
            {
              id: SITE_TEXTS,
              slug: "site-texts",
              name: "Site texts",
              typeSlug: "site-texts",
              items: [
                {
                  id: TEXT_ITEM,
                  node: "text",
                  values: { key: "search_path", text: "/en/search/" },
                },
              ],
            },
          ],
        }),
      ).forPage(PAGE.home, {}),
    });

  it("renders the German results page as the header form's action", () => {
    const r = renderGerman("/de/suche/");
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain('<form data-caelo-search action="/de/suche/" role="search">');
  });

  it("refuses a translation that names another site", () => {
    const r = renderGerman("https://evil.example/suche");
    expect(r.missingSlots).toEqual([
      `plugin-value-refused:international-site.list-resolve.${at}:url-not-same-origin`,
    ]);
    expect(r.html).not.toContain("evil.example");
  });
});
