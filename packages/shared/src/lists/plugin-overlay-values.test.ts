// SPDX-License-Identifier: MPL-2.0

/**
 * #1729 — a `list-resolve` overlay value a plugin set is held to the rule
 * for its field (docs/dev/external-plugin-brokers.md §4.5), for every
 * plugin: text escaped, richtext prose, links to the allowed schemes, media
 * to library images. A refused value fails with `plugin-value-refused`
 * (the spot stays raw and Publish live refuses), never a cleaned value and
 * never the stored, untranslated one. Values without an owner are core's
 * own and stay as they are. #1819: a richtext with the core value's markup
 * and other text stands as that value would.
 */

import { describe, expect, it } from "bun:test";
import type { LinkPageVariant } from "../link-refs.js";
import { renderTemplate, type TemplateField } from "../template-engine.js";
import type { FieldDef } from "./fields.js";
import { fixtureData, fixtureLinkIndex, ITEM, LIST, PAGE, PAGES } from "./list-fixtures.test.js";
import type { ListTypeDef } from "./list-type.js";
import type { PluginMediaFacts } from "./plugin-values.js";
import type { ListRenderData, ListVariantOverlay } from "./render-data.js";
import { createListRenderContext, type ListFieldSpec } from "./resolve.js";
import type { ScopeEntry, ScopeValue } from "./scope.js";

const variants = new Map<string, LinkPageVariant>([[PAGE.home, { variant: "de", group: null }]]);
const HEADER: ListFieldSpec = {
  name: "menu",
  listType: "menu",
  bind: "shared",
  list: `caelo:list/${LIST.header}`,
};
const LABEL = `list/${LIST.header}/item/${ITEM.home}/label`;
const LINK = `list/${LIST.header}/item/${ITEM.home}/link`;
const CI = "00000000-0000-4000-8000-000000000999";
const ITEM_ID = "00000000-0000-4000-9000-000000000001";
const IMAGE = "00000000-0000-4000-8000-0000000000a1";
const REFERENCE = "00000000-0000-4000-8000-0000000000a2";
const GALLERY: ListTypeDef = {
  slug: "gallery",
  name: "Gallery",
  purpose: "Images with a caption.",
  root: { allow: ["pic"] },
  nodes: {
    pic: {
      label: "Picture",
      fields: [
        { name: "image", label: "Image", type: "media" },
        { name: "caption", label: "Caption", type: "richtext" },
      ],
    },
  },
};

function overlay(
  values: [string, unknown][],
  owned = true,
  media: [string, PluginMediaFacts][] = [],
): ReadonlyMap<string, ListVariantOverlay> {
  return new Map([
    [
      "de",
      {
        values: new Map(values),
        hidden: new Set<string>(),
        ...(owned ? { owners: new Map(values.map(([a]) => [a, "probe"])) } : {}),
        media: new Map(media),
      },
    ],
  ]);
}

function withGallery(data: ListRenderData): ListRenderData {
  (data.listTypes as Map<string, { id: string; def: ListTypeDef }>).set("gallery", {
    id: "00000000-0000-4000-8000-000000000777",
    def: GALLERY,
  });
  return data;
}

function headerEntry(data: ListRenderData): ScopeEntry {
  const ctx = createListRenderContext(data).forPage(PAGE.home, {
    linkResolver: fixtureLinkIndex(data.pageVariants).forPage(PAGE.home),
  });
  const r = ctx.resolveField(HEADER, undefined, { contentInstanceId: null });
  if (!r.ok) throw new Error(r.marker);
  return r.entries[0] as ScopeEntry;
}

function galleryEntry(data: ListRenderData, values: Record<string, unknown>): ScopeEntry {
  const ctx = createListRenderContext(data).forPage(PAGE.home, {
    linkResolver: fixtureLinkIndex(data.pageVariants).forPage(PAGE.home),
  });
  const r = ctx.resolveField(
    { name: "pics", listType: "gallery" },
    [{ id: ITEM_ID, node: "pic", values }],
    { contentInstanceId: CI },
  );
  if (!r.ok) throw new Error(r.marker);
  return r.entries[0] as ScopeEntry;
}

const failed = (v: ScopeValue | undefined) => (v?.kind === "failed" ? v.marker : null);

describe("list-resolve values (#1729, §4.5)", () => {
  it("keeps a text value a plugin set as the plugin's, for the engine to escape where it lands; core's own values stay as stored", () => {
    const markup = "<img src=x onerror=alert(1)>";
    const owned = headerEntry(
      fixtureData({ pageVariants: variants, overlays: overlay([[LABEL, markup]]) }),
    );
    // Escaped or refused where the module places it (plugin-value-contexts.test.ts).
    expect(owned.get("label")).toEqual({
      kind: "text",
      text: markup,
      plugin: { plugin: "probe", point: "list-resolve", address: LABEL, type: "text" },
    });
    const core = headerEntry(
      fixtureData({ pageVariants: variants, overlays: overlay([[LABEL, markup]], false) }),
    );
    expect(core.get("label")).toEqual({ kind: "text", text: markup });
  });

  it.each([
    ["javascript:alert(1)", "url-scheme"],
    ["//evil.example/x", "url-protocol-relative"],
    ['https://example.com/" onmouseover="x', "url-characters"],
  ])("refuses the link %p (%s), naming the plugin and the address", (href, rule) => {
    const entry = headerEntry(
      fixtureData({ pageVariants: variants, overlays: overlay([[LINK, { href }]]) }),
    );
    expect(failed(entry.get("link"))).toBe(
      `plugin-value-refused:probe.list-resolve.${LINK}:${rule}`,
    );
  });

  it("holds a local list's richtext and media to prose and library images", () => {
    const at = (f: string) => `instance/${CI}/pics/item/${ITEM_ID}/${f}`;
    const media: [string, PluginMediaFacts][] = [
      [IMAGE, { visibility: "library", mime: "image/png" }],
      [REFERENCE, { visibility: "reference", mime: "image/png" }],
    ];
    const ok = galleryEntry(
      withGallery(
        fixtureData({
          pageVariants: variants,
          overlays: overlay(
            [
              [at("caption"), "<p>Ein <strong>Bild</strong></p>"],
              [at("image"), `caelo:media/${IMAGE}`],
            ],
            true,
            media,
          ),
        }),
      ),
      { caption: "<p>A picture</p>", image: `caelo:media/${IMAGE}` },
    );
    expect(failed(ok.get("caption"))).toBeNull();
    expect(failed(ok.get("image"))).toBeNull();

    const bad = galleryEntry(
      withGallery(
        fixtureData({
          pageVariants: variants,
          overlays: overlay(
            [
              [at("caption"), "<p>x</p><script>alert(1)</script>"],
              [at("image"), `caelo:media/${REFERENCE}`],
            ],
            true,
            media,
          ),
        }),
      ),
      { caption: "<p>A picture</p>", image: `caelo:media/${IMAGE}` },
    );
    expect(failed(bad.get("caption"))).toBe(
      `plugin-value-refused:probe.list-resolve.${at("caption")}:element-script`,
    );
    expect(failed(bad.get("image"))).toBe(
      `plugin-value-refused:probe.list-resolve.${at("image")}:media-reference`,
    );
  });
});

describe("a plugin's translation of a site text (#1729, §4.5)", () => {
  const SITE_TEXTS = "00000000-0000-4000-8000-0000000000e1";
  const TEXT_ITEM = "00000000-0000-4000-9000-0000000000e2";
  const at = `list/${SITE_TEXTS}/item/${TEXT_ITEM}/text`;
  const render = (html: string, translated: string) =>
    renderTemplate({
      html,
      fields: [],
      contentValues: {},
      lists: createListRenderContext(
        fixtureData({
          pageVariants: variants,
          overlays: overlay([[at, translated]]),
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
                  values: { key: "breadcrumb_label", text: "Breadcrumb" },
                },
              ],
            },
          ],
        }),
      ).forPage(PAGE.home, {}),
    });

  it("renders through {{site_text.<key>}}", () => {
    const r = render('<nav aria-label="{{site_text.breadcrumb_label}}"></nav>', "Brotkrumen");
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toBe('<nav aria-label="Brotkrumen"></nav>');
  });

  it("keeps the plugin's origin, so it is held to the rule where it lands", () => {
    const r = render('<a href="{{site_text.breadcrumb_label}}">x</a>', "javascript:alert(1)");
    expect(r.html).not.toContain("javascript:");
    expect(r.missingSlots).toContain(`plugin-value-refused:probe.list-resolve.${at}:url-scheme`);
  });
});

describe("#1819 — a translated overlay on the core value's markup (§4.5)", () => {
  const SHARED = "00000000-0000-4000-8000-0000000001a1";
  const PIC = "00000000-0000-4000-9000-0000000001a2";
  const at = `list/${SHARED}/item/${PIC}/caption`;
  const DE =
    '<svg role="img" aria-label="Grafik Umsatz" viewBox="0 0 10 10"><title>Umsatz</title><path d="M0 0h10"/></svg>';
  const EN =
    '<svg role="img" aria-label="Revenue chart" viewBox="0 0 10 10"><title>Revenue</title><path d="M0 0h10"/></svg>';
  const PICS: TemplateField = {
    name: "pics",
    kind: "list",
    listType: "gallery",
    bind: "shared",
    list: `caelo:list/${SHARED}`,
  };
  const render = (html: string, translated: string) => {
    const data = withGallery(
      fixtureData({
        pageVariants: variants,
        overlays: overlay([[at, translated]]),
        lists: [
          {
            id: SHARED,
            slug: "charts",
            name: "Charts",
            typeSlug: "gallery",
            items: [{ id: PIC, node: "pic", values: { caption: DE } }],
          },
        ],
      }),
    );
    return renderTemplate({
      html,
      fields: [PICS],
      contentValues: {},
      lists: createListRenderContext(data).forPage(PAGE.home, {
        linkResolver: fixtureLinkIndex(variants).forPage(PAGE.home),
      }),
      linkResolver: fixtureLinkIndex(variants).forPage(PAGE.home),
    });
  };

  it("a translation that changes only text renders as markup, like the source", () => {
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", EN);
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain(`">${EN}</li></ul>`);
  });

  it.each([
    [
      "an added element",
      EN.replace("</svg>", '<a href="https://x.example">x</a></svg>'),
      "element-svg",
    ],
    ["a changed path", EN.replace("M0 0h10", "M0 0h9"), "element-svg"],
    ["an added handler", EN.replace('role="img"', 'role="img" onload="alert(1)"'), "element-svg"],
  ])("%s is still refused", (_what, value, rule) => {
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", value);
    expect(r.missingSlots).toEqual([`plugin-value-refused:probe.list-resolve.${at}:${rule}`]);
    expect(r.html).not.toContain("Revenue");
  });

  it("the plugin's text is escaped again by the host, never its own bytes", () => {
    const sneaky = EN.replace("<title>Revenue", "<title>Rev &lt;img src=x onerror=alert(1)&gt;");
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", sneaky);
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain("<title>Rev &lt;img src=x onerror=alert(1)&gt;</title>");
    expect(r.html).not.toContain("<img");
  });

  it("in an attribute it is escaped, as every plugin richtext", () => {
    const r = render('{{#pics}}<span title="{{caption}}"></span>{{/pics}}', EN);
    expect(r.missingSlots).toEqual([]);
    expect(r.html).not.toContain("<svg");
    expect(r.html).toContain("&lt;svg");
  });

  it("a local list's richtext keeps the instance entry's markup the same way", () => {
    const cap = `instance/${CI}/pics/item/${ITEM_ID}/caption`;
    const ok = galleryEntry(
      withGallery(fixtureData({ pageVariants: variants, overlays: overlay([[cap, EN]]) })),
      { caption: DE },
    );
    expect(failed(ok.get("caption"))).toBeNull();
    const bad = galleryEntry(
      withGallery(
        fixtureData({
          pageVariants: variants,
          overlays: overlay([[cap, EN.replace("M0 0h10", "M1 1")]]),
        }),
      ),
      { caption: DE },
    );
    expect(failed(bad.get("caption"))).toBe(
      `plugin-value-refused:probe.list-resolve.${cap}:element-svg`,
    );
  });

  it("a page property's overlay keeps the page's own markup the same way", () => {
    const pageVariants = new Map<string, LinkPageVariant>([
      [PAGE.newsA, { variant: "de", group: null }],
    ]);
    const prop = `page/${PAGE.newsA}/props/grafik`;
    const renderProp = (translated: string) => {
      const data = fixtureData({
        pageVariants,
        overlays: overlay([[prop, translated]]),
        pages: PAGES.map((p) =>
          p.id === PAGE.newsA ? { ...p, properties: { ...p.properties, grafik: DE } } : p,
        ),
      });
      const news = data.pageTypes.get("news");
      if (!news) throw new Error("the fixture has no news page type");
      (news.def.properties as FieldDef[]).push({
        name: "grafik",
        label: "Grafik",
        type: "richtext",
      });
      return renderTemplate({
        html: "<figure>{{page.props.grafik}}</figure>",
        fields: [],
        contentValues: {},
        lists: createListRenderContext(data).forPage(PAGE.newsA, {
          linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
        }),
        linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
      });
    };
    expect(renderProp(EN)).toMatchObject({ html: `<figure>${EN}</figure>`, missingSlots: [] });
    expect(renderProp(EN.replace("</svg>", "<script>1</script></svg>")).missingSlots).toEqual([
      `plugin-value-refused:probe.list-resolve.${prop}:element-svg`,
    ]);
  });
});
