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
import {
  type PluginMediaFacts,
  parsePluginValueRefused,
  pluginValueRefusedMarker,
  refusedReferenceImage,
} from "./plugin-values.js";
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
              [at("caption"), "<p>x</p><p>y</p><script>alert(1)</script>"],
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
      `plugin-value-refused:probe.list-resolve.${at("image")}:media-reference@${REFERENCE}`,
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
    ["an added element", EN.replace("</svg>", '<a href="https://x.example">x</a></svg>')],
    ["a changed path", EN.replace("M0 0h10", "M0 0h9")],
    ["an added handler", EN.replace('role="img"', 'role="img" onload="alert(1)"')],
    ["an added script", EN.replace("</svg>", "<script>alert(1)</script></svg>")],
  ])(
    "%s never reaches the page: the texts stand on the source's markup (#1821 review)",
    (_what, value) => {
      const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", value);
      expect(r.missingSlots).toEqual([]);
      expect(r.html).toContain(`">${EN}</li></ul>`);
      expect(r.html).not.toMatch(/onload|<script|<a |M0 0h9/);
    },
  );

  it("a text holding U+0000 is refused whole, never rebuilt on the source (review of #1952)", () => {
    const forged = EN.replace("Revenue</title>", "Rev\u0000caelo:part:x:cut\u0000enue</title>");
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", forged);
    expect(r.missingSlots).toEqual([`plugin-value-refused:probe.list-resolve.${at}:nul-character`]);
    expect(r.html).not.toContain("\u0000");
  });

  it("another number of texts is refused", () => {
    const value = EN.replace("</svg>", "<text>More</text></svg>");
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", value);
    expect(r.missingSlots).toEqual([`plugin-value-refused:probe.list-resolve.${at}:element-svg`]);
    expect(r.html).not.toContain("Revenue");
  });

  it("a source whose markup changed since the translation frames the old texts in its new markup", () => {
    // A stale translation is redone by its plugin (its source text changed);
    // until then it renders on the source as it is now, never refused for it.
    const r = render(
      "<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>",
      EN.replace("M0 0h10", "M5 5h1"),
    );
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain('<path d="M0 0h10"/>');
  });

  it("the plugin's text is escaped again by the host, never its own bytes", () => {
    const sneaky = EN.replace("<title>Revenue", "<title>Rev &lt;img src=x onerror=alert(1)&gt;");
    const r = render("<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>", sneaky);
    expect(r.missingSlots).toEqual([]);
    expect(r.html).toContain("<title>Rev &lt;img src=x onerror=alert(1)></title>");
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
          overlays: overlay([[cap, EN.replace("</svg>", "<text>More</text></svg>")]]),
        }),
      ),
      { caption: DE },
    );
    expect(failed(bad.get("caption"))).toBe(
      `plugin-value-refused:probe.list-resolve.${cap}:element-svg`,
    );
  });

  it("#1880: a page property shown from an overlay records the page's overlay unit", () => {
    const pageVariants = new Map<string, LinkPageVariant>([
      [PAGE.newsA, { variant: "de", group: null }],
    ]);
    const data = fixtureData({
      pageVariants,
      overlays: overlay([[`page/${PAGE.newsA}/props/grafik`, EN]]),
      pages: PAGES.map((p) =>
        p.id === PAGE.newsA ? { ...p, properties: { ...p.properties, grafik: DE } } : p,
      ),
    });
    const news = data.pageTypes.get("news");
    if (!news) throw new Error("the fixture has no news page type");
    (news.def.properties as FieldDef[]).push({ name: "grafik", label: "Grafik", type: "text" });
    const keys: string[] = [];
    renderTemplate({
      html: "<figure>{{page.props.grafik}}</figure>",
      fields: [],
      contentValues: {},
      lists: createListRenderContext(data).forPage(PAGE.newsA, {
        linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
        reads: { key: (k) => keys.push(k), pageSet: () => {}, clock: () => {} },
      }),
      linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
    });
    expect(keys).toContain(`overlayUnit:page/${PAGE.newsA}`);
  });

  it("#1880: a page property not translated yet records the page's overlay unit too", () => {
    const pageVariants = new Map<string, LinkPageVariant>([
      [PAGE.newsA, { variant: "de", group: null }],
    ]);
    // The language has overlays, none of them this page's.
    const data = fixtureData({
      pageVariants,
      overlays: overlay([[`page/${PAGE.home}/props/grafik`, EN]]),
      pages: PAGES.map((p) =>
        p.id === PAGE.newsA ? { ...p, properties: { ...p.properties, grafik: DE } } : p,
      ),
    });
    const news = data.pageTypes.get("news");
    if (!news) throw new Error("the fixture has no news page type");
    (news.def.properties as FieldDef[]).push({ name: "grafik", label: "Grafik", type: "text" });
    const keys: string[] = [];
    renderTemplate({
      html: "<figure>{{page.props.grafik}}</figure>",
      fields: [],
      contentValues: {},
      lists: createListRenderContext(data).forPage(PAGE.newsA, {
        linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
        reads: { key: (k) => keys.push(k), pageSet: () => {}, clock: () => {} },
      }),
      linkResolver: fixtureLinkIndex(pageVariants).forPage(PAGE.newsA),
    });
    expect(keys).toContain(`overlayUnit:page/${PAGE.newsA}`);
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
    expect(renderProp(EN.replace("</svg>", "<text>1</text></svg>")).missingSlots).toEqual([
      `plugin-value-refused:probe.list-resolve.${prop}:element-svg`,
    ]);
  });

  describe("#1821 review — no plugin text inside code, and the core value's own checks", () => {
    const renderCore = (core: string, translated: string) => {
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
              items: [{ id: PIC, node: "pic", values: { caption: core } }],
            },
          ],
        }),
      );
      return renderTemplate({
        html: "<ul>{{#pics}}<li>{{caption}}</li>{{/pics}}</ul>",
        fields: [PICS],
        contentValues: {},
        lists: createListRenderContext(data).forPage(PAGE.home, {
          linkResolver: fixtureLinkIndex(variants).forPage(PAGE.home),
        }),
        linkResolver: fixtureLinkIndex(variants).forPage(PAGE.home),
      });
    };

    it.each([
      [
        "an SVG left open before a script",
        "<svg><text>Label</svg><script>var x = 1; /* <b> */ y = 2;</script>",
        "<svg><text>Etikett</svg><script>var x = 1; /* <b> */ window.__pwned = 1; //</script>",
      ],
      [
        "a </p> breakout inside SVG text",
        "<svg><text>A</p><script>/*<b>*/ go();</script></text></svg>",
        "<svg><text>B</p><script>/*<b>*/ window.__pwned = 2;</script></text></svg>",
      ],
      [
        "an ignored </foreignObject> over an open div",
        "<svg><foreignObject><div></foreignObject><script>/*<b>*/ go();</script></div></svg>",
        "<svg><foreignObject><div></foreignObject><script>/*<b>*/ window.__pwned = 3;</script></div></svg>",
      ],
      [
        "an ignored </title> over an open p",
        "<svg><title><p></title><script>/*<b>*/ go();</script></svg>",
        "<svg><title><p></title><script>/*<b>*/ window.__pwned = 4;</script></svg>",
      ],
    ])("%s: the plugin's text never lands in the script", (_what, core, translated) => {
      const r = renderCore(core, translated);
      expect(r.html).not.toContain("__pwned");
      expect(r.missingSlots).toEqual([`plugin-value-refused:probe.list-resolve.${at}:element-svg`]);
    });

    it("a CDATA section inside SVG text is no place for a translation", () => {
      const r = renderCore(
        "<svg><text><![CDATA[a>b]]></text></svg>",
        "<svg><text><![CDATA[a>c]]></text></svg>",
      );
      expect(r.html).not.toContain("a>c");
    });

    it("a core value that breaks the markup around it is flagged in every language (#1748)", () => {
      const r = renderCore(
        "<svg><text>Hi</text></svg><b>open",
        "<svg><text>Hallo</text></svg><b>offen",
      );
      expect(r.missingSlots.some((m) => m.startsWith("value-breaks-markup:"))).toBe(true);
    });
  });
});

describe("review of #1972 — a refused reference image is named by its marker", () => {
  const ID = "0f6b1a52-6d2e-4c4b-9a3e-2b5f1c0d9e81";

  it("names the image a Stage reads, for a reference image only", () => {
    expect(
      refusedReferenceImage(
        pluginValueRefusedMarker("p", "share-images", "image", "media-reference", ID),
      ),
    ).toBe(ID);
    // No change of the media lifts these: the page reads no image for them.
    for (const rule of ["media-missing", "media-not-image"])
      expect(
        refusedReferenceImage(pluginValueRefusedMarker("p", "share-images", "image", rule, ID)),
      ).toBeNull();
    expect(
      refusedReferenceImage(
        pluginValueRefusedMarker("p", "share-images", "image", "image-id-invalid"),
      ),
    ).toBeNull();
    expect(refusedReferenceImage("site-text-missing:media-reference")).toBeNull();
  });

  it("parses back without the image in the rule, so every hint keeps its rule", () => {
    const marker = pluginValueRefusedMarker(
      "p",
      "content-variants",
      "layout:h:0/logo",
      "media-reference",
      ID,
    );
    expect(marker).toBe(
      `plugin-value-refused:p.content-variants.layout:h:0/logo:media-reference@${ID}`,
    );
    expect(parsePluginValueRefused(marker.slice("plugin-value-refused:".length))).toEqual({
      plugin: "p",
      source: "content-variants",
      field: "layout:h:0/logo",
      rule: "media-reference",
      mediaId: ID,
    });
  });

  it("refuses a media refusal that does not name its image", () => {
    expect(() => pluginValueRefusedMarker("p", "share-images", "image", "media-reference")).toThrow(
      /must name its image/,
    );
  });
});
