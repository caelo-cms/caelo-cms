// SPDX-License-Identifier: MPL-2.0

/**
 * What a staged page shows, for build observers (epic #1644, R1, #1647).
 *
 * The generator calls this on each page's final HTML, exactly as Publish
 * live ships it, for the pages whose output changed. Unlike the audit's
 * facts (admin-core quality/checks/page-facts.ts), nothing is cut: an
 * observer indexes the whole page. Every text run says where it sits:
 *
 * - the module (`data-caelo-module-id`, inherited by nested modules), its
 *   list entry and the page-data region it sits in (`<!--caelo-src:…-->`,
 *   the shared grammar's `sourceRegionLookup`: the plugin and the declared
 *   source whose rows the module shows there), as the audit facts do;
 * - the zone of the placement it belongs to (layout chrome or the page's own
 *   placements), from the composition: a module nested in another module's
 *   field inherits its parent's zone;
 * - the heading level when it is inside `h1`–`h6`, and the anchor of its
 *   section: the `id` of the nearest heading or `section`/`article` at or
 *   before it, so a search hit can link to the section;
 * - whether it is inside a `<form>`, whose labels and buttons are form text.
 *
 * The host adds what the HTML does not say (page type, properties, terms,
 * short title, module kinds and placement counts) before an observer sees
 * the facts.
 */

import { createHash } from "node:crypto";
import { canonicalSitePath, headingLevel, placementKey } from "@caelo-cms/plugin-sdk";
import {
  CONTENT_INSTANCE_ATTRIBUTE,
  type SourceRegion,
  sourceRegionLookup,
} from "@caelo-cms/shared";
import { Parser } from "htmlparser2";

/** Where a module sits in a page's composition. */
export type PageOutputZone = "layout" | "template" | "page";

/** One module the composition placed on the page. */
export interface ComposedModuleRef {
  readonly moduleId: string;
  readonly zone: PageOutputZone;
  readonly contentInstanceId: string | null;
}

/** One visible text run. */
export interface PageHtmlText {
  readonly text: string;
  readonly moduleId: string | null;
  /** The content instance of the placement it sits in (two placements of one design differ). */
  readonly contentInstanceId: string | null;
  readonly listItem: string | null;
  /** The plugin whose page data (a `caelo-src` region) the run sits in, if any. */
  readonly pluginSlug: string | null;
  /** That region's declared source. */
  readonly pluginSource: string | null;
  readonly source: string;
  readonly heading: number | null;
  readonly anchor: string | null;
  readonly inForm: boolean;
  /** Inside a link: its words describe the page the link points to. */
  readonly inLink: boolean;
}

/** One link of the body. */
export interface PageHtmlLink {
  readonly href: string;
  /** The site path it names (`/de/preise`), null for an external link. */
  readonly path: string | null;
  readonly text: string;
  readonly moduleId: string | null;
  readonly contentInstanceId: string | null;
  readonly zone: PageOutputZone | null;
  /** The plugin whose page data (a `caelo-src` region) the link sits in, if any. */
  readonly pluginSlug: string | null;
  /** That region's declared source. */
  readonly pluginSource: string | null;
}

/** The facts of one page as the generator reads them from the HTML. */
export interface PageHtmlFacts {
  readonly pageId: string;
  /** The page's public path (`/de/preise/`). */
  readonly path: string;
  readonly lang: string | null;
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly robots: string | null;
  /** Placements of the composition plus modules found nested in the HTML, each once (by module and content instance). */
  readonly modules: readonly ComposedModuleRef[];
  readonly texts: readonly PageHtmlText[];
  readonly links: readonly PageHtmlLink[];
  /**
   * A module a plugin withholds until the visitor consents
   * (`data-caelo-deferred`): some visitors see other text. A page-data
   * region is no such thing (every visitor gets its rows in the HTML), and
   * `data-caelo-plugin` marks a plugin's scripts and styles, or a 1.x
   * placeholder nothing fills any more.
   */
  readonly hasDeferredContent: boolean;
  /** Text or links past the bounds were left out. */
  readonly truncated: boolean;
  /** SHA-256 of the facts above: equal digests, equal facts. */
  readonly outputHash: string;
}

const INVISIBLE = new Set(["script", "style", "noscript", "template", "head"]);
const LITERAL = new Set(["code", "pre", "kbd", "samp", "var"]);
const VISIBLE_ATTRS = ["alt", "placeholder", "aria-label", "title"] as const;
const BUTTON_INPUTS = new Set(["button", "submit", "reset"]);

interface Scope {
  readonly tag: string;
  readonly moduleId: string | null;
  readonly contentInstanceId: string | null;
  readonly zone: PageOutputZone | null;
  readonly listItem: string | null;
  /** The page-data region the element opened in. */
  readonly region: SourceRegion | null;
  readonly invisible: boolean;
  readonly literal: boolean;
  readonly noTranslate: boolean;
  readonly heading: number | null;
  readonly inForm: boolean;
}

const ROOT: Scope = {
  tag: "",
  moduleId: null,
  contentInstanceId: null,
  zone: null,
  listItem: null,
  region: null,
  invisible: false,
  literal: false,
  noTranslate: false,
  heading: null,
  inForm: false,
};

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** The site path a link names, or null when it leaves the site or is no page link. */
export function sitePathOf(
  href: string,
  pageUrl: string,
  siteOrigins: ReadonlySet<string>,
): string | null {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed.startsWith("#") || /^(mailto|tel|javascript|data):/i.test(trimmed))
    return null;
  let url: URL;
  try {
    url = new URL(trimmed, pageUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!siteOrigins.has(url.origin)) return null;
  return canonicalSitePath(url.pathname);
}

/** Inputs of {@link extractPageHtmlFacts}. */
export interface PageHtmlInput {
  readonly pageId: string;
  readonly path: string;
  /** The page's absolute URL, the base of its relative links. */
  readonly url: string;
  readonly html: string;
  /** Modules the composition placed, with their zone. */
  readonly composed: readonly ComposedModuleRef[];
  /** Origins that are this site (the build's base URL and its other hosts). */
  readonly siteOrigins: ReadonlySet<string>;
}

/** Text characters one page's facts carry at most (about 120 printed pages). */
export const MAX_PAGE_TEXT_CHARS = 200_000;

/** Links one page's facts carry at most. */
export const MAX_PAGE_LINKS = 2_000;

/**
 * Where the parser stands: htmlparser2's `startIndex` (the current tag's
 * first character) and `endIndex` (a text run's last character). One
 * parser may drive several sinks (staged-page-facts.ts), each reading the
 * same cursor.
 */
export interface ParseCursor {
  readonly startIndex: number;
  readonly endIndex: number;
}

/** The parser callbacks a sink takes, in document order. */
export interface ParseSink {
  onopentag(name: string, attrs: Record<string, string>): void;
  ontext(raw: string): void;
  onclosetag(name: string): void;
}

/**
 * Where each entry of a page's text and link lists was taken: the parser
 * offset at the moment it was added (a text run's end, an attribute's
 * element, a link's close tag). Ascending in list order, so a list cut at
 * offsets stays in document order (staged-page-facts.ts).
 */
export interface FactOffsets {
  readonly texts: readonly number[];
  readonly links: readonly number[];
}

/**
 * The output-facts reader as a sink of one parser pass over `input.html`
 * ({@link extractPageHtmlFacts} drives it alone; the content feed drives it
 * beside the audit facts' reader, one parse for both).
 */
export function pageHtmlFactsSink(
  input: PageHtmlInput,
  cursor: () => ParseCursor,
): ParseSink & {
  facts(): Omit<PageHtmlFacts, "outputHash">;
  offsets(): FactOffsets;
} {
  // Keyed by placement: one design placed twice with two content instances
  // is two blocks, each with its own settings.
  const zoneOf = new Map<string, PageOutputZone>();
  for (const m of input.composed) {
    zoneOf.set(placementKey(m.moduleId, m.contentInstanceId), m.zone);
    if (!zoneOf.has(m.moduleId)) zoneOf.set(m.moduleId, m.zone);
  }
  const modules = new Map(
    input.composed.map((m) => [placementKey(m.moduleId, m.contentInstanceId), m] as const),
  );
  // A root without the stamp (none was asked for, or a withheld module)
  // belongs to the design's only placement when it has one; with several,
  // it cannot be told apart and stays a block of its own.
  const placementsOf = new Map<string, (string | null)[]>();
  for (const m of input.composed)
    placementsOf.set(m.moduleId, [...(placementsOf.get(m.moduleId) ?? []), m.contentInstanceId]);
  const onlyInstanceOf = (moduleId: string): string | null => {
    const list = placementsOf.get(moduleId);
    return list?.length === 1 ? (list[0] ?? null) : null;
  };
  let lang: string | null = null;
  let title: string | null = null;
  let metaDescription: string | null = null;
  let robots: string | null = null;
  let hasDeferredContent = false;
  let truncated = false;
  let anchor: string | null = null;
  let inTitle = false;
  let titleText = "";
  const texts: PageHtmlText[] = [];
  const textAt: number[] = [];
  const links: PageHtmlLink[] = [];
  const linkAt: number[] = [];
  const stack: Scope[] = [];
  const open: {
    href: string;
    label: string | null;
    scope: Scope;
    text: string;
    depth: number;
    /** Where its open tag starts: a link belongs to the part it opens in. */
    at: number;
  }[] = [];
  const top = (): Scope => stack[stack.length - 1] ?? ROOT;
  const regionAt = sourceRegionLookup(input.html);
  let textChars = 0;
  /**
   * `region`: the one at a text node's own offset, or an attribute's
   * element's; `at`: the offset the run is taken at.
   */
  const addText = (
    raw: string,
    scope: Scope,
    source: string,
    region: SourceRegion | null,
    at: number,
  ): void => {
    const text = collapse(raw);
    if (text === "" || !/\p{L}|\p{N}/u.test(text)) return;
    // A page's facts stay deliverable in one observer call (the sandbox's
    // 1 MB line): text past the bound is left out and the facts say so.
    if (textChars + text.length > MAX_PAGE_TEXT_CHARS) {
      truncated = true;
      return;
    }
    textChars += text.length;
    texts.push({
      text,
      moduleId: scope.moduleId,
      contentInstanceId: scope.contentInstanceId,
      listItem: scope.listItem,
      pluginSlug: region?.slug ?? null,
      pluginSource: region?.source ?? null,
      source: scope.literal || scope.noTranslate ? "literal" : source,
      heading: scope.heading,
      anchor,
      inForm: scope.inForm,
      inLink: open.length > 0,
    });
    textAt.push(at);
  };
  return {
    onopentag(name, attrs) {
      const at = cursor().startIndex;
      const parent = top();
      const moduleId = attrs["data-caelo-module-id"];
      // A module root names its placement's content instance when the
      // generator stamped it; a nested module has none of its own.
      const instance =
        moduleId !== undefined
          ? (attrs[CONTENT_INSTANCE_ATTRIBUTE] ?? onlyInstanceOf(moduleId))
          : parent.contentInstanceId;
      const translate = attrs.translate?.toLowerCase();
      const level = headingLevel(name);
      const key = moduleId !== undefined ? placementKey(moduleId, instance) : null;
      const zone =
        moduleId !== undefined
          ? (zoneOf.get(key as string) ?? zoneOf.get(moduleId) ?? parent.zone ?? "page")
          : parent.zone;
      if (moduleId !== undefined && !modules.has(key as string))
        modules.set(key as string, {
          moduleId,
          zone: zone ?? "page",
          contentInstanceId: instance,
        });
      const scope: Scope = {
        tag: name,
        moduleId: moduleId ?? parent.moduleId,
        contentInstanceId: instance,
        zone,
        listItem:
          attrs["data-caelo-list-item"] ?? (moduleId === undefined ? parent.listItem : null),
        region: regionAt(at),
        invisible: parent.invisible || INVISIBLE.has(name),
        literal: parent.literal || LITERAL.has(name),
        noTranslate: translate === "no" || (translate !== "yes" && parent.noTranslate),
        heading: level ?? parent.heading,
        inForm: parent.inForm || name === "form",
      };
      stack.push(scope);
      if (attrs["data-caelo-deferred"] !== undefined) hasDeferredContent = true;
      if (name === "html" && attrs.lang !== undefined) lang = attrs.lang;
      if (name === "title" && stack.some((s) => s.tag === "head")) {
        inTitle = true;
        titleText = "";
      }
      if (name === "meta") {
        const key = (attrs.name ?? attrs.property ?? "").toLowerCase();
        if (attrs.content !== undefined) {
          if (key === "description") metaDescription = attrs.content;
          else if (key === "robots") robots = attrs.content.toLowerCase();
        }
      }
      if (scope.invisible) return;
      if (
        attrs.id !== undefined &&
        attrs.id !== "" &&
        (level !== null || name === "section" || name === "article")
      )
        anchor = attrs.id;
      for (const attr of VISIBLE_ATTRS) {
        const v = attrs[attr];
        if (v !== undefined) addText(v, scope, attr, scope.region, at);
      }
      if (
        name === "input" &&
        BUTTON_INPUTS.has((attrs.type ?? "").toLowerCase()) &&
        attrs.value !== undefined
      )
        addText(attrs.value, scope, "value", scope.region, at);
      if (name === "a" && attrs.href !== undefined) {
        open.push({
          href: attrs.href,
          label: attrs["aria-label"] ?? attrs.title ?? null,
          scope,
          text: "",
          depth: stack.length,
          at,
        });
      }
    },
    ontext(raw) {
      if (inTitle) titleText += raw;
      const scope = top();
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
        links.push({
          href: last.href,
          path: sitePathOf(last.href, input.url, input.siteOrigins),
          text: collapse(last.text) || collapse(last.label ?? ""),
          moduleId: last.scope.moduleId,
          contentInstanceId: last.scope.contentInstanceId,
          zone: last.scope.zone,
          pluginSlug: last.scope.region?.slug ?? null,
          pluginSource: last.scope.region?.source ?? null,
        });
        // At its open tag (review of #1952, N4): a link the parser closes
        // past the body's end, implied by a later close tag, stays the body's.
        linkAt.push(last.at);
      }
      stack.pop();
    },
    facts() {
      return {
        pageId: input.pageId,
        path: input.path,
        lang,
        title,
        metaDescription,
        robots,
        modules: [...modules.values()],
        texts,
        links: links.slice(0, MAX_PAGE_LINKS),
        hasDeferredContent,
        truncated: truncated || links.length > MAX_PAGE_LINKS,
      };
    },
    offsets() {
      return { texts: textAt, links: linkAt.slice(0, MAX_PAGE_LINKS) };
    },
  };
}

/** The parser options every page-fact reader parses with. */
export const PAGE_PARSE_OPTIONS = {
  decodeEntities: true,
  lowerCaseTags: true,
  lowerCaseAttributeNames: true,
} as const;

/** Reads the facts of one page's final HTML. */
export function extractPageHtmlFacts(input: PageHtmlInput): PageHtmlFacts {
  let parser: Parser | null = null;
  const sink = pageHtmlFactsSink(input, () => parser as Parser);
  parser = new Parser(sink, PAGE_PARSE_OPTIONS);
  parser.write(input.html);
  parser.end();
  const facts = sink.facts();
  return { ...facts, outputHash: createHash("sha256").update(JSON.stringify(facts)).digest("hex") };
}

/** SHA-256 of a page's final HTML: the cheap first test of whether its facts can have changed. */
export function pageHtmlHash(html: string): string {
  return createHash("sha256").update(html).digest("hex");
}
