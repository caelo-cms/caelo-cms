// SPDX-License-Identifier: MPL-2.0

/**
 * The facts of a staged page that plugins check (`PluginAuditPageFacts`
 * in the plugin SDK): language, head signals (canonical, robots,
 * hreflang, og:locale), the sitemap's alternates for the page, every
 * body link, the visible text, and (#1755, ./collectors.ts)
 * headings, images, JSON-LD and Open Graph / Twitter tags — each
 * attributed to the module and list entry it sits in, and to the plugin
 * page data around it: a page-data region (`<!--caelo-src:…-->`, the
 * shared grammar's `sourceRegionLookup`), where the module shows a
 * plugin's declared source. A text run belongs to the region at its own
 * offset, an element (and its attributes, a link, a heading) to the one it
 * opens in. `data-caelo-plugin` marks no plugin output: the build stamps it
 * on plugin scripts and styles, and a 1.x placeholder that still carries it
 * is its module's own markup. One parser pass reads all of them.
 *
 * Why core extracts them: a plugin's backend runs in the sandbox, whose
 * bundle resolves nothing but the plugin entry and the SDK — no HTML
 * parser. And one extractor means every plugin reads a page the same way
 * the core checks do (htmlparser2, real attributes only, URLs resolved
 * like a browser resolves them, see ./site-urls.ts).
 *
 * #1843 — it lives in the plugin host: the generator extracts the facts of
 * each page a Stage reads (`details: ["audit"]` of the content feed), and
 * admin-core's quality checks read them the same way (they re-export it).
 *
 * Long pages are cut at the SDK's `AUDIT_FACT_LIMITS` and flagged
 * `truncated`, with the facts that were cut in `truncatedFacts`, so a
 * plugin can say it saw part of a page instead of reporting on a guess.
 */

import {
  AUDIT_FACT_LIMITS,
  type PluginAuditFactName,
  type PluginAuditPageFacts,
  type PluginAuditUrl,
} from "@caelo-cms/plugin-sdk";
import { type SourceRegion, sourceRegionLookup } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import { PAGE_PARSE_OPTIONS, type ParseCursor, type ParseSink } from "../page-output-facts.js";
import {
  type CollectorScope,
  createJsonLdCollector,
  createPageFactCollectors,
} from "./collectors.js";
import { resolveLink, type SiteHosts } from "./site-urls.js";

/** A rendered page as the facts are read from it. */
export interface AuditFactsPage {
  readonly pageId: string;
  /** The page's path on the site (`/`, `/about`). */
  readonly path: string;
  /** The URL the page is served at: the base of its relative URLs. */
  readonly url: string;
  /** The rendered HTML as the build ships it. */
  readonly html: string;
}

/** The order `truncatedFacts` lists cut facts in. */
const FACT_ORDER: readonly PluginAuditFactName[] = [
  "links",
  "texts",
  "headings",
  "images",
  "jsonLd",
  "socialMeta",
];

/** Elements whose content is never visible text. */
const INVISIBLE = new Set(["script", "style", "noscript", "template", "head"]);

/**
 * Elements whose text is a literal, not language: code, commands and what a
 * visitor types. It reads the same in every language, so a plugin that
 * judges language must be able to leave it out.
 */
const LITERAL = new Set(["code", "pre", "kbd", "samp", "var"]);

/** Attributes whose value a visitor reads (or a screen reader announces). */
const VISIBLE_ATTRS = ["alt", "placeholder", "aria-label", "title"] as const;

/** `<input type>`s whose `value` is the button label. */
const BUTTON_INPUTS = new Set(["submit", "button", "reset"]);

type Alternate = PluginAuditUrl & { readonly hreflang: string };

/** Sitemap alternates per page path key, or "no-sitemap". */
export type SitemapAlternates = ReadonlyMap<string, readonly Alternate[]> | "no-sitemap";

interface Scope extends CollectorScope {
  readonly tag: string;
  /** Inside a {@link LITERAL} element. */
  readonly code: boolean;
  /** The `translate` state: `no` holds until a descendant says `yes`. */
  readonly noTranslate: boolean;
}

interface OpenLink {
  readonly href: string;
  readonly hreflang: string | null;
  readonly label: string | null;
  readonly scope: Scope;
  text: string;
  /** The `alt` of the images inside it: an image link's name (a linked logo). */
  imageAlt: string;
  readonly depth: number;
  /** Where its open tag starts: a link belongs to the part it opens in. */
  readonly at: number;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function cut(s: string): string {
  return s.length > AUDIT_FACT_LIMITS.textLength ? s.slice(0, AUDIT_FACT_LIMITS.textLength) : s;
}

/** The region an element opened in, as its scope carries it. */
function placeRegion(scope: Scope): Pick<SourceRegion, "slug" | "source"> | null {
  return scope.pluginSlug === null || scope.pluginSource === null
    ? null
    : { slug: scope.pluginSlug, source: scope.pluginSource };
}

function urlOf(raw: string, base: string, hosts: SiteHosts): PluginAuditUrl {
  const r = resolveLink(raw, base, hosts);
  return { href: raw, path: r.kind === "same-site" ? r.key : null };
}

/**
 * The sitemap's `<xhtml:link rel="alternate">` entries per `<loc>` path.
 *
 * @param xml the staged `sitemap.xml`, or null when the build has none.
 */
export function parseSitemapAlternates(xml: string | null, hosts: SiteHosts): SitemapAlternates {
  if (xml === null) return "no-sitemap";
  const out = new Map<string, Alternate[]>();
  let loc: string | null = null;
  let inLoc = false;
  let current: Alternate[] = [];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === "url") {
          loc = null;
          current = [];
        } else if (name === "loc") {
          inLoc = true;
          loc = "";
        } else if (name === "xhtml:link" && (attrs.rel ?? "").toLowerCase() === "alternate") {
          if (attrs.hreflang !== undefined && attrs.href !== undefined) {
            current.push({
              hreflang: attrs.hreflang,
              ...urlOf(attrs.href, attrs.href, hosts),
            });
          }
        }
      },
      ontext(text) {
        if (inLoc) loc = `${loc ?? ""}${text}`;
      },
      onclosetag(name) {
        if (name === "loc") inLoc = false;
        if (name === "url" && loc !== null) {
          const l = loc.trim();
          const r = resolveLink(l, l, hosts);
          if (r.kind === "same-site") out.set(r.key, current);
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return out;
}

/**
 * The facts of one staged page.
 *
 * @param hosts the site's own hosts (see `siteHostsOf`): a URL on one of
 *   them gets a `path`.
 * @param sitemap the parsed staged sitemap.
 *
 * @example
 *   extractPageFacts(page, hosts, "no-sitemap").links
 *   // → [{ href: "/en/", path: "/en", hreflang: "en", text: "English", moduleId: "…", … }]
 */
export function extractPageFacts(
  page: AuditFactsPage,
  hosts: SiteHosts,
  sitemap: SitemapAlternates,
): PluginAuditPageFacts {
  let parser: Parser | null = null;
  const sink = auditPageFactsSink(page, hosts, sitemap, () => parser as Parser);
  parser = new Parser(sink, PAGE_PARSE_OPTIONS);
  parser.write(page.html);
  parser.end();
  return sink.facts();
}

/** Where each entry of the audit facts' cut-able lists was taken (see `FactOffsets`). */
export interface AuditFactOffsets {
  readonly texts: readonly number[];
  readonly links: readonly number[];
  readonly headings: readonly number[];
  readonly images: readonly number[];
}

/**
 * The audit-facts reader as a sink of one parser pass over `page.html`
 * ({@link extractPageFacts} drives it alone; the content feed drives it
 * beside the output facts' reader, one parse for both).
 */
export function auditPageFactsSink(
  page: AuditFactsPage,
  hosts: SiteHosts,
  sitemap: SitemapAlternates,
  cursor: () => ParseCursor,
): ParseSink & { facts(): PluginAuditPageFacts; offsets(): AuditFactOffsets } {
  let lang: string | null = null;
  let title: string | null = null;
  let metaDescription: string | null = null;
  let canonical: PluginAuditUrl | null = null;
  let robots: string | null = null;
  let ogLocale: string | null = null;
  const ogLocaleAlternates: string[] = [];
  const alternates: Alternate[] = [];
  const links: PluginAuditPageFacts["links"][number][] = [];
  const linkAt: number[] = [];
  const texts: PluginAuditPageFacts["texts"][number][] = [];
  const textAt: number[] = [];
  const cutFacts = new Set<PluginAuditFactName>();
  let base = page.url;
  let inTitle = false;
  let titleText = "";
  const stack: Scope[] = [];
  const open: OpenLink[] = [];
  const top = (): Scope =>
    stack[stack.length - 1] ?? {
      tag: "",
      moduleId: null,
      listItem: null,
      pluginSlug: null,
      pluginSource: null,
      invisible: false,
      inert: false,
      ariaHidden: false,
      code: false,
      noTranslate: false,
    };
  const collectors = createPageFactCollectors(
    (raw) => urlOf(raw, base, hosts),
    (fact) => cutFacts.add(fact),
    () => cursor().startIndex,
  );
  const regionAt = sourceRegionLookup(page.html);
  /**
   * `region`: the one at a text node's own offset, or an attribute's
   * element's; `at`: the offset the run is taken at.
   */
  const addText = (
    raw: string,
    scope: Scope,
    source: string,
    region: Pick<SourceRegion, "slug" | "source"> | null,
    at: number,
  ) => {
    const text = collapse(raw);
    if (text === "" || !/\p{L}/u.test(text)) return;
    if (texts.length >= AUDIT_FACT_LIMITS.texts) {
      cutFacts.add("texts");
      return;
    }
    texts.push({
      text: cut(text),
      moduleId: scope.moduleId,
      listItem: scope.listItem,
      pluginSlug: region?.slug ?? null,
      pluginSource: region?.source ?? null,
      source: scope.code || scope.noTranslate ? "literal" : source,
    });
    textAt.push(at);
  };
  return {
    onopentag(name, attrs) {
      const at = cursor().startIndex;
      const parent = top();
      const moduleId = attrs["data-caelo-module-id"];
      const translate = attrs.translate?.toLowerCase();
      const region = regionAt(at);
      const scope: Scope = {
        tag: name,
        moduleId: moduleId ?? parent.moduleId,
        // A nested module root starts outside every list entry.
        listItem:
          attrs["data-caelo-list-item"] ?? (moduleId === undefined ? parent.listItem : null),
        pluginSlug: region?.slug ?? null,
        pluginSource: region?.source ?? null,
        invisible: parent.invisible || INVISIBLE.has(name),
        inert: parent.inert || name === "template",
        ariaHidden: parent.ariaHidden || attrs["aria-hidden"]?.trim().toLowerCase() === "true",
        code: parent.code || LITERAL.has(name),
        noTranslate: translate === "no" || (translate !== "yes" && parent.noTranslate),
      };
      stack.push(scope);
      collectors.open(name, attrs, scope, stack.length);
      if (name === "html" && attrs.lang !== undefined) lang = attrs.lang;
      if (name === "base" && attrs.href !== undefined && base === page.url) {
        try {
          base = new URL(attrs.href, page.url).toString();
        } catch {
          // A malformed <base> leaves the page URL as the base, as browsers do.
        }
      }
      if (name === "title" && stack.some((s) => s.tag === "head")) {
        inTitle = true;
        titleText = "";
      }
      if (name === "meta") {
        const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
        const content = attrs.content;
        if (content !== undefined) {
          if (key === "description") metaDescription = content;
          else if (key === "robots") robots = content.toLowerCase();
          else if (key === "og:locale") ogLocale = content;
          else if (key === "og:locale:alternate") ogLocaleAlternates.push(content);
        }
      }
      if (name === "link" && attrs.href !== undefined) {
        const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
        if (rels.includes("canonical") && canonical === null) {
          canonical = urlOf(attrs.href, base, hosts);
        }
        if (rels.includes("alternate") && attrs.hreflang !== undefined) {
          alternates.push({ hreflang: attrs.hreflang, ...urlOf(attrs.href, base, hosts) });
        }
      }
      if (scope.invisible) return;
      for (const attr of VISIBLE_ATTRS) {
        const v = attrs[attr];
        if (v !== undefined) addText(v, scope, attr, placeRegion(scope), at);
      }
      // An image hidden from assistive technology (aria-hidden on it or
      // around it) names nothing: screen readers never read its alt.
      if (name === "img" && attrs.alt !== undefined && !scope.ariaHidden) {
        for (const l of open) l.imageAlt += ` ${attrs.alt}`;
      }
      if (name === "input" && BUTTON_INPUTS.has((attrs.type ?? "").toLowerCase())) {
        if (attrs.value !== undefined) addText(attrs.value, scope, "value", placeRegion(scope), at);
      }
      if (name === "a" && attrs.href !== undefined) {
        open.push({
          href: attrs.href,
          hreflang: attrs.hreflang ?? null,
          label: attrs["aria-label"] ?? attrs.title ?? null,
          scope,
          text: "",
          imageAlt: "",
          depth: stack.length,
          at,
        });
      }
    },
    ontext(raw) {
      if (inTitle) titleText += raw;
      const scope = top();
      collectors.text(raw, scope);
      if (scope.invisible) return;
      for (const l of open) l.text += raw;
      const at = cursor().endIndex;
      addText(raw, scope, "text", regionAt(at), at);
    },
    onclosetag(name) {
      if (name === "title" && inTitle) {
        inTitle = false;
        if (title === null) title = collapse(titleText);
      }
      const last = open[open.length - 1];
      if (name === "a" && last && last.depth === stack.length) {
        open.pop();
        if (links.length >= AUDIT_FACT_LIMITS.links) cutFacts.add("links");
        else {
          links.push({
            ...urlOf(last.href, base, hosts),
            hreflang: last.hreflang,
            // The link's name: its visible text, else the alt of its
            // images (a linked logo), else aria-label / title.
            text: cut(collapse(last.text) || collapse(last.imageAlt) || collapse(last.label ?? "")),
            moduleId: last.scope.moduleId,
            listItem: last.scope.listItem,
            pluginSlug: last.scope.pluginSlug,
            pluginSource: last.scope.pluginSource,
          });
          // At its open tag (review of #1952, N4), as the output facts do.
          linkAt.push(last.at);
        }
      }
      collectors.close(name, stack.length);
      stack.pop();
    },
    facts() {
      return {
        pageId: page.pageId,
        path: page.path,
        lang,
        title,
        metaDescription,
        canonical,
        robots,
        ogLocale,
        ogLocaleAlternates,
        alternates,
        sitemapAlternates: pageSitemapAlternates(page, hosts, sitemap),
        links,
        texts,
        ...collectors.result(),
        truncated: cutFacts.size > 0,
        truncatedFacts: FACT_ORDER.filter((f) => cutFacts.has(f)),
      };
    },
    offsets() {
      return { texts: textAt, links: linkAt, ...collectors.offsets() };
    },
  };
}

/**
 * Epic #1872 — the JSON-LD blocks of one page and nothing else, as a sink
 * of one parser pass: what the quality audit's structured-data check
 * reads of a page (`jsonLdBlocksOf`). The blocks are the ones
 * {@link auditPageFactsSink} collects (the same collector, the same scope
 * of each element: module, list entry, plugin page data, `<template>`),
 * without the texts, links, headings and images the sink also reads,
 * which were most of the work of a parse for the check.
 */
export function jsonLdSink(
  page: Pick<AuditFactsPage, "html">,
  cursor: () => ParseCursor,
): ParseSink & { jsonLd(): PluginAuditPageFacts["jsonLd"] } {
  type JsonLdScope = Pick<
    CollectorScope,
    "moduleId" | "listItem" | "pluginSlug" | "pluginSource" | "inert"
  >;
  const stack: JsonLdScope[] = [];
  const outside: JsonLdScope = {
    moduleId: null,
    listItem: null,
    pluginSlug: null,
    pluginSource: null,
    inert: false,
  };
  // The collector reads the scope's place and `inert`; nothing it reads
  // of a block depends on the scope's visibility.
  const asCollectorScope = (scope: JsonLdScope): CollectorScope => ({
    ...scope,
    invisible: false,
    ariaHidden: false,
  });
  const collector = createJsonLdCollector(() => {});
  const regionAt = sourceRegionLookup(page.html);
  return {
    onopentag(name, attrs) {
      const parent = stack[stack.length - 1] ?? outside;
      const moduleId = attrs["data-caelo-module-id"];
      const region = regionAt(cursor().startIndex);
      const scope: JsonLdScope = {
        moduleId: moduleId ?? parent.moduleId,
        // A nested module root starts outside every list entry.
        listItem:
          attrs["data-caelo-list-item"] ?? (moduleId === undefined ? parent.listItem : null),
        pluginSlug: region?.slug ?? null,
        pluginSource: region?.source ?? null,
        inert: parent.inert || name === "template",
      };
      stack.push(scope);
      collector.open(name, attrs, asCollectorScope(scope), stack.length);
    },
    ontext(raw) {
      collector.text(raw);
    },
    onclosetag(name) {
      collector.close(name, stack.length);
      stack.pop();
    },
    jsonLd: () => collector.result(),
  };
}

/**
 * The JSON-LD blocks of `page` (as {@link extractPageFacts} reads them),
 * in a parse of their own.
 *
 * @example
 *   extractJsonLd({ html: '<script type="application/ld+json">{"@id":"#a"}</script>' })
 *   // → [{ kind: "parsed", data: { "@id": "#a" }, moduleId: null, … }]
 */
export function extractJsonLd(page: Pick<AuditFactsPage, "html">): PluginAuditPageFacts["jsonLd"] {
  let parser: Parser | null = null;
  const sink = jsonLdSink(page, () => parser as Parser);
  parser = new Parser(sink, PAGE_PARSE_OPTIONS);
  parser.write(page.html);
  parser.end();
  return sink.jsonLd();
}

/**
 * The sitemap's alternates for one page, as its audit facts carry them:
 * "no-sitemap" when the build has none, null when it lists none for it.
 * Exported so a build can tell when a page's facts change though its HTML
 * did not (the staged page store keys pages by what they are read from).
 */
export function pageSitemapAlternates(
  page: Pick<AuditFactsPage, "path" | "url">,
  hosts: SiteHosts,
  sitemap: SitemapAlternates,
): "no-sitemap" | readonly Alternate[] | null {
  return sitemap === "no-sitemap"
    ? "no-sitemap"
    : (sitemap.get(resolvePathKey(page, hosts)) ?? null);
}

/** The page's own path key, as the sitemap's `<loc>` resolves to. */
function resolvePathKey(page: Pick<AuditFactsPage, "path" | "url">, hosts: SiteHosts): string {
  const r = resolveLink(page.path, page.url, hosts);
  return r.kind === "same-site" ? r.key : page.path;
}
