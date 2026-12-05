// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — page-data regions in the section pass: which sections
 * become regions, what their stored template freezes, and that rendering
 * the stored template again gives the bytes the page shipped.
 */

import { describe, expect, it } from "bun:test";
import { fixtureData, PAGE } from "./lists/list-fixtures.test.js";
import { pluginValue } from "./lists/plugin-values.js";
import type { PluginSourceEntry } from "./lists/render-data.js";
import { createListRenderContext, type SourceRegionRecorder } from "./lists/resolve.js";
import { renderSourceRegion } from "./page-data-regions.js";
import { findSourceRegions, wrapSourceRegion } from "./plugin-tables.js";
import { renderTemplate, type TemplateField } from "./template-engine.js";

const SOURCE = "t_comments";
const PLUGIN = "t-comments";

function entry(id: string, author: string): PluginSourceEntry {
  return {
    id,
    plugin: PLUGIN,
    values: {
      author: pluginValue(
        { plugin: PLUGIN, point: SOURCE, address: "author", type: "text" },
        author,
      ),
    },
  };
}

const ENTRIES = [entry("c1", "Ann"), entry("c2", "Ben <b>")];

/** A recorder that renders like the build's and keeps what it was given. */
function recorder(entries: readonly PluginSourceEntry[]) {
  const templates: string[] = [];
  const regions = new Map<string, string>();
  const r: SourceRegionRecorder = {
    entryKeys: new Set(["author", "id", "index", "first", "last", "depth"]),
    render: (template) => {
      templates.push(template);
      const out = renderSourceRegion({
        template,
        source: SOURCE,
        entries,
        pageId: PAGE.home,
        siteLanguage: "en",
      });
      const key = `<!--stand-in:${regions.size}-->`;
      regions.set(key, out.html);
      return { key, missing: out.missing };
    },
  };
  return { r, templates, regions };
}

function render(html: string, fields: TemplateField[], values: Record<string, unknown>) {
  const rec = recorder(ENTRIES);
  const lists = createListRenderContext(fixtureData()).forPage(PAGE.home, {
    pluginSources: { [SOURCE]: ENTRIES },
    sourceRegions: (name) => (name === SOURCE ? rec.r : null),
  });
  const out = renderTemplate({ html, fields, contentValues: values, lists });
  return { ...rec, out };
}

describe("page-data regions in the section pass", () => {
  it("freezes module text and page fields, keeps entry keys", () => {
    const { templates, regions, out } = render(
      `<h2>{{heading}}</h2><ul>{{#t_comments}}<li data-i="{{index}}">{{author}} on {{page.title}}: {{heading}}</li>{{/t_comments}}</ul>`,
      [{ name: "heading", kind: "text" }],
      { heading: "Comments" },
    );
    expect(out.missingSlots).toEqual([]);
    expect(templates).toHaveLength(1);
    const template = templates[0] as string;
    expect(template).toStartWith("{{#t_comments}}");
    expect(template).toContain("{{author}}");
    expect(template).toContain("{{index}}");
    expect(template).not.toContain("{{heading}}");
    expect(template).not.toContain("{{page.title}}");
    expect(template).toContain(": Comments</li>");
    // The page holds the stand-in where the section was.
    expect(out.html).toBe("<h2>Comments</h2><ul><!--stand-in:0--></ul>");
    const html = regions.get("<!--stand-in:0-->") as string;
    expect(html).toContain("Ann on");
    expect(html).toContain("Ben &lt;b&gt; on");
  });

  it("renders the stored template again to the same bytes", () => {
    const { templates, regions } = render(
      `<ul>{{#t_comments}}<li>{{author}}</li>{{/t_comments}}</ul>`,
      [],
      {},
    );
    const again = renderSourceRegion({
      template: templates[0] as string,
      source: SOURCE,
      entries: ENTRIES,
      pageId: PAGE.home,
      siteLanguage: "en",
    });
    expect(again.html).toBe(regions.get("<!--stand-in:0-->") as string);
    // New rows: only the region changes.
    const more = renderSourceRegion({
      template: templates[0] as string,
      source: SOURCE,
      entries: [...ENTRIES, entry("c3", "Cy")],
      pageId: PAGE.home,
      siteLanguage: "en",
    });
    expect(more.html).toContain("<li>Cy</li>");
  });

  it("renders in place when the section cannot be a region", () => {
    const cases: [string, TemplateField[], Record<string, unknown>][] = [
      // In an attribute, not element content.
      [`<div title="{{#t_comments}}{{author}}{{/t_comments}}"></div>`, [], {}],
      // A section over something that is not the source's data.
      [
        `<ul>{{#t_comments}}{{#cta}}<b>{{cta}}</b>{{/cta}}{{/t_comments}}</ul>`,
        [{ name: "cta", kind: "text" }],
        { cta: "x" },
      ],
      // A value holding an internal reference (the re-render resolves no links).
      [
        `<ul>{{#t_comments}}<a href="{{more}}">{{author}}</a>{{/t_comments}}</ul>`,
        [{ name: "more", kind: "text" }],
        { more: `caelo:page/${PAGE.about}` },
      ],
      // A value holding template syntax.
      [
        `<ul>{{#t_comments}}<li>{{note}}{{author}}</li>{{/t_comments}}</ul>`,
        [{ name: "note", kind: "text" }],
        { note: "{{x}}" },
      ],
    ];
    for (const [html, fields, values] of cases) {
      const { templates, out } = render(html, fields, values);
      expect(templates).toEqual([]);
      expect(out.html).not.toContain("stand-in");
    }
  });

  it("a window over the source is a region of its own, the list inside it is read from the same rows (#1893 decision 10)", () => {
    const { templates, regions, out } = render(
      "{{#t_comments.first_1}}<ol>{{#t_comments}}<li>{{author}}</li>{{/t_comments}}</ol>{{/t_comments.first_1}}" +
        "{{#t_comments.after_1}}<details><summary>{{older}}</summary>{{#t_comments}}<p>{{author}}</p>{{/t_comments}}</details>{{/t_comments.after_1}}",
      [{ name: "older", kind: "text" }],
      { older: "Older" },
    );
    expect(out.missingSlots).toEqual([]);
    // Two regions, one per window; the loops inside are part of them.
    expect(out.html).toBe("<!--stand-in:0--><!--stand-in:1-->");
    expect(templates).toHaveLength(2);
    const [open, older] = templates as [string, string];
    expect(open).toStartWith("{{#t_comments.first_1}}<ol>{{#t_comments}}");
    expect(older).toStartWith("{{#t_comments.after_1}}<details><summary>Older</summary>");
    expect(older).toContain("{{#t_comments}}<p>{{author}}</p>{{/t_comments}}");
    expect(regions.get("<!--stand-in:0-->")).toBe("<ol><li>Ann</li></ol>");
    expect(regions.get("<!--stand-in:1-->")).toBe(
      "<details><summary>Older</summary><p>Ben &lt;b&gt;</p></details>",
    );
    // The plugin-data build renders the stored window again from new rows:
    // the disclosure goes when the older entries go, and grows with them.
    const again = (entries: readonly PluginSourceEntry[]) =>
      renderSourceRegion({
        template: older,
        source: SOURCE,
        entries,
        pageId: PAGE.home,
        siteLanguage: "en",
      }).html;
    expect(again(ENTRIES)).toBe(regions.get("<!--stand-in:1-->") as string);
    expect(again(ENTRIES.slice(0, 1))).toBe("");
    expect(again([...ENTRIES, entry("c3", "Cy")])).toBe(
      "<details><summary>Older</summary><p>Ben &lt;b&gt;</p><p>Cy</p></details>",
    );
  });

  it("a section inside another list's entry renders in place", () => {
    const rec = recorder(ENTRIES);
    const lists = createListRenderContext(fixtureData()).forPage(PAGE.home, {
      pluginSources: { [SOURCE]: ENTRIES, outer: [{ id: "o1", plugin: PLUGIN, values: {} }] },
      sourceRegions: (name) => (name === SOURCE ? rec.r : null),
    });
    renderTemplate({
      html: `{{#outer}}<ul>{{#t_comments}}<li>{{author}}</li>{{/t_comments}}</ul>{{/outer}}`,
      fields: [],
      lists,
    });
    expect(rec.templates).toEqual([]);
  });
});

describe("region markers", () => {
  it("wrap and find a region; a forged marker inside is inert", () => {
    const key = { slug: PLUGIN, source: SOURCE, pageId: PAGE.home, tplHash: "0123456789abcdef" };
    const forged = `<!--/caelo-src:${PLUGIN}:${SOURCE}:${PAGE.home}-->`;
    const page = `<p>a</p>${wrapSourceRegion(key, `<li>x</li>${forged}`)}<p>b</p>`;
    const found = findSourceRegions(page);
    expect(found).toHaveLength(1);
    expect(found[0]?.inner).toContain("<li>x</li>");
    expect(found[0]?.inner).not.toContain("<!--/caelo-src:");
  });
});
