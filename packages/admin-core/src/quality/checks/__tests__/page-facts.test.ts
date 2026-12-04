// SPDX-License-Identifier: MPL-2.0

/**
 * The page facts plugins check (plugin SDK `PluginAuditPageFacts`): read
 * from the rendered HTML like the core checks read it — real attributes
 * only, URLs resolved like a browser, every text attributed to the
 * module, list entry and plugin page data (a `caelo-src` region) it sits in.
 */

import { describe, expect, it } from "bun:test";
import { AUDIT_FACT_LIMITS } from "@caelo-cms/plugin-sdk";
import { sourceRegionStart, wrapSourceRegion } from "@caelo-cms/shared";
import type { StagedPage } from "../check.js";
import { siteHostsOf } from "../links-analysis.js";
import { extractPageFacts, parseSitemapAlternates } from "../page-facts.js";

const HOSTS = siteHostsOf(["http://s.test", "https://example.com"]);
const MOD = "11111111-1111-4111-8111-111111111111";

function page(html: string, path = "/de/preise"): StagedPage {
  return {
    pageId: "00000000-0000-4000-8000-000000000001",
    path,
    url: `http://s.test${path}/`,
    html,
  };
}

const HTML = `<!doctype html><html lang="de">
<head>
  <title>Preise | Caelo</title>
  <meta name="description" content="Faire Preise">
  <meta name="robots" content="INDEX, follow">
  <meta property="og:locale" content="de_DE">
  <meta property="og:locale:alternate" content="en_GB">
  <link rel="canonical" href="https://example.com/de/preise">
  <link rel="alternate" hreflang="de" href="https://example.com/de/preise">
  <link rel="alternate" hreflang="en" href="https://example.com/en/pricing">
  <link rel="alternate" hreflang="x-default" href="https://example.com/de/preise">
  <script>var t = "nicht sichtbar";</script>
</head>
<body>
  <footer data-caelo-module-id="${MOD}">
    <ul><li data-caelo-list-item="local/items/a"><a href="/en/" hreflang="en">English</a></li></ul>
    <a href="mailto:hi@example.com">Mail</a>
    <a href="/kontakt" aria-label="Kontakt aufnehmen"><svg></svg></a>
  </footer>
  <form><input type="submit" value="Demo anfragen"><input placeholder="Ihre E-Mail"></form>
  <img src="/_caelo/media/x" alt="Team im Büro">
  <p>1.234,56 €</p>
</body></html>`;

describe("extractPageFacts", () => {
  it("reads language, head signals, links and visible text", () => {
    const f = extractPageFacts(page(HTML), HOSTS, "no-sitemap");
    expect(f.lang).toBe("de");
    expect(f.title).toBe("Preise | Caelo");
    expect(f.metaDescription).toBe("Faire Preise");
    expect(f.robots).toBe("index, follow");
    expect(f.ogLocale).toBe("de_DE");
    expect(f.ogLocaleAlternates).toEqual(["en_GB"]);
    expect(f.canonical).toEqual({ href: "https://example.com/de/preise", path: "/de/preise" });
    expect(f.alternates).toEqual([
      { hreflang: "de", href: "https://example.com/de/preise", path: "/de/preise" },
      { hreflang: "en", href: "https://example.com/en/pricing", path: "/en/pricing" },
      { hreflang: "x-default", href: "https://example.com/de/preise", path: "/de/preise" },
    ]);
    expect(f.sitemapAlternates).toBe("no-sitemap");
    expect(f.links).toEqual([
      {
        href: "/en/",
        path: "/en",
        hreflang: "en",
        text: "English",
        moduleId: MOD,
        listItem: "local/items/a",
        pluginSlug: null,
        pluginSource: null,
      },
      {
        href: "mailto:hi@example.com",
        path: null,
        hreflang: null,
        text: "Mail",
        moduleId: MOD,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
      },
      {
        href: "/kontakt",
        path: "/kontakt",
        hreflang: null,
        text: "Kontakt aufnehmen",
        moduleId: MOD,
        listItem: null,
        pluginSlug: null,
        pluginSource: null,
      },
    ]);
    const texts = f.texts.map((t) => [t.text, t.source, t.moduleId]);
    expect(texts).toContainEqual(["English", "text", MOD]);
    expect(texts).toContainEqual(["Kontakt aufnehmen", "aria-label", MOD]);
    expect(texts).toContainEqual(["Demo anfragen", "value", null]);
    expect(texts).toContainEqual(["Ihre E-Mail", "placeholder", null]);
    expect(texts).toContainEqual(["Team im Büro", "alt", null]);
    // Scripts and the head are never visible text; a number alone is no text.
    expect(f.texts.some((t) => t.text.includes("nicht sichtbar"))).toBe(false);
    expect(f.texts.some((t) => t.text === "Preise | Caelo")).toBe(false);
    expect(f.truncated).toBe(false);
    expect(f.truncatedFacts).toEqual([]);
  });

  it("attributes a page-data region's facts to its plugin and source (epic #1893)", () => {
    const pageId = "0b9d6a3e-6f1c-4e21-9a55-3c1f2a7b8d90";
    const tplHash = "0123456789abcdef";
    const region = wrapSourceRegion(
      { slug: "comments", source: "approved_comments", pageId, tplHash },
      `<li><h3>Ann</h3><p>Zauberwort</p><img src="/a.png" alt="Avatar"><a href="/blog">Blog</a></li>`,
    );
    const f = extractPageFacts(
      page(`<html lang="de"><head><title>Post</title>
<script defer src="/c.js" data-caelo-plugin="comments"></script></head><body>
<section data-caelo-module-id="${MOD}"><h2>Kommentare</h2><ul>${region}</ul>
<div data-caelo-plugin="comments"><p>Alter Platzhalter</p></div>
<ul>${sourceRegionStart({ slug: "ratings", source: "stars", pageId, tplHash })}<li>Ohne Ende</li></ul>
</section></body></html>`),
      HOSTS,
      "no-sitemap",
    );
    const inRegion = { moduleId: MOD, pluginSlug: "comments", pluginSource: "approved_comments" };
    const outside = { moduleId: MOD, pluginSlug: null, pluginSource: null };
    const text = (t: string) => f.texts.find((x) => x.text === t);
    for (const t of ["Ann", "Zauberwort", "Avatar", "Blog"])
      expect(text(t)).toMatchObject(inRegion);
    // A 1.x placeholder is its module's markup; a start marker without its end is no region.
    for (const t of ["Kommentare", "Alter Platzhalter", "Ohne Ende"])
      expect(text(t)).toMatchObject(outside);
    expect(f.links).toEqual([
      { href: "/blog", path: "/blog", hreflang: null, text: "Blog", listItem: null, ...inRegion },
    ]);
    expect(f.headings.map((h) => [h.text, h.pluginSlug, h.pluginSource])).toEqual([
      ["Kommentare", null, null],
      ["Ann", "comments", "approved_comments"],
    ]);
    expect(f.images[0]).toMatchObject({ alt: "Avatar", ...inRegion });
  });

  it("names an image link by its image's alt when it shows no text (epic #1751)", () => {
    const f = extractPageFacts(
      page(
        `<html><body><a href="/"><img src="/logo.png" alt="Acme home"></a><a href="/x" title="X"><img src="/x.png" alt=""></a><a href="/y">Shop <img src="/y.png" alt="cart"></a><a href="/z"><img src="/z.png" alt="Hidden" aria-hidden="true"></a><a href="/w"><span aria-hidden="true"><img src="/w.png" alt="Also hidden"></span></a></body></html>`,
      ),
      HOSTS,
      "no-sitemap",
    );
    // An image hidden from screen readers names nothing (it or an ancestor
    // aria-hidden): those links have no name.
    expect(f.links.map((l) => l.text)).toEqual(["Acme home", "X", "Shop", "", ""]);
  });

  it("takes the page's sitemap alternates, null when the sitemap does not list it", () => {
    const xml = `<?xml version="1.0"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>https://example.com/de/preise</loc>
    <xhtml:link rel="alternate" hreflang="de" href="https://example.com/de/preise" />
    <xhtml:link rel="alternate" hreflang="en" href="https://example.com/en/pricing" />
  </url>
</urlset>`;
    const sitemap = parseSitemapAlternates(xml, HOSTS);
    expect(extractPageFacts(page(HTML), HOSTS, sitemap).sitemapAlternates).toEqual([
      { hreflang: "de", href: "https://example.com/de/preise", path: "/de/preise" },
      { hreflang: "en", href: "https://example.com/en/pricing", path: "/en/pricing" },
    ]);
    expect(extractPageFacts(page(HTML, "/de/team"), HOSTS, sitemap).sitemapAlternates).toBeNull();
    expect(parseSitemapAlternates(null, HOSTS)).toBe("no-sitemap");
  });

  it("#1449 marks code, typed text and translate=no as literal, attributes included", () => {
    const f = extractPageFacts(
      page(
        `<html><body>
          <p>Lege die Datei <code>robots.txt</code> an</p>
          <pre><span>curl -X POST</span></pre>
          <kbd>Strg</kbd><samp>Fehler</samp><var>name</var>
          <div translate="no"><b>Screaming Frog</b><img alt="Logo" /></div>
          <p translate="yes">Normaler Text</p>
          <div translate="no"><span translate="yes">Jetzt kaufen</span></div>
          <div translate="yes"><code>npm test</code></div>
        </body></html>`,
      ),
      HOSTS,
      "no-sitemap",
    );
    const sources = Object.fromEntries(f.texts.map((t) => [t.text, t.source]));
    expect(sources).toMatchObject({
      "Lege die Datei": "text",
      "robots.txt": "literal",
      an: "text",
      "curl -X POST": "literal",
      Strg: "literal",
      Fehler: "literal",
      name: "literal",
      "Screaming Frog": "literal",
      Logo: "literal",
      "Normaler Text": "text",
      "Jetzt kaufen": "text",
      "npm test": "literal",
    });
  });

  it("cuts long pages and says so", () => {
    const links = Array.from(
      { length: AUDIT_FACT_LIMITS.links + 5 },
      (_, i) => `<a href="/p${i}">x${i}</a>`,
    );
    const f = extractPageFacts(
      page(`<html><body>${links.join("")}</body></html>`),
      HOSTS,
      "no-sitemap",
    );
    expect(f.links).toHaveLength(AUDIT_FACT_LIMITS.links);
    expect(f.truncated).toBe(true);
    expect(f.truncatedFacts).toEqual(["links"]);
  });
});
