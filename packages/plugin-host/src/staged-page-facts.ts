// SPDX-License-Identifier: MPL-2.0

/**
 * S3 (#1876, epic #1872) — a staged page's facts for the content feed in
 * ONE parser pass, cut into the page's own part and the parts of its
 * layout's chrome.
 *
 * The composer marks the page's own body (the layout's `content` slot) and
 * both sides of every layout placement (shared `page-parts.ts`). This reads
 * the page as it ships (the marks removed, the feed's placement stamps
 * kept: the output facts tell placements apart by them, the audit facts
 * read no attribute they could change) with the output facts' reader and
 * the audit facts' reader driven by one parser, and cuts every list a part
 * can hold (output texts and links; audit texts, links, headings and
 * images) at the marks:
 *
 * - the page's own part: what lies in its body, and every fact of the page
 *   as a whole (head signals, language, title, JSON-LD and social meta
 *   wherever they stand, the modules, the deferred-content and truncation
 *   flags, the caps' cuts), so the whole page's facts never depend on
 *   which part a list entry went to;
 * - one part per stretch of the chrome between two marks (each layout
 *   placement, and the layout's own markup around them when it shows
 *   anything), in document order before and after the body.
 *
 * Soundness: each list is taken in document order and every entry records
 * the parser offset it was taken at; the offsets ascend with the list, so
 * the parts' lists are consecutive stretches of the whole page's list and
 * the whole page is rebuilt exactly by putting them back in order around
 * the body (`wholePageFacts` in the plugin SDK). The one difference from a
 * whole-page read is decided (epic #1872, S3): a chrome text carries no
 * section anchor, since the heading before a footer says nothing about the
 * footer and a part must read the same on every page that shows it. A page
 * whose offsets do not ascend (no known markup does that) or that carries
 * no body mark is read whole, as its own part with no chrome: correct, only
 * not shared.
 */

import type { PluginAuditPageFacts } from "@caelo-cms/plugin-sdk";
import { MAX_CHROME_PARTS_PER_SIDE, splitPageParts } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import {
  type AuditFactOffsets,
  auditPageFactsSink,
  type SitemapAlternates,
} from "./audit-facts/page-facts.js";
import type { SiteHosts } from "./audit-facts/site-urls.js";
import {
  type ComposedModuleRef,
  type FactOffsets,
  PAGE_PARSE_OPTIONS,
  type PageHtmlFacts,
  type PageHtmlLink,
  type PageHtmlText,
  pageHtmlFactsSink,
} from "./page-output-facts.js";

/** What one stretch of a page's chrome shows, as read from its HTML. */
export interface StagedChromePartFacts {
  readonly output: {
    readonly texts: readonly PageHtmlText[];
    readonly links: readonly PageHtmlLink[];
  };
  readonly audit: Pick<PluginAuditPageFacts, "texts" | "links" | "headings" | "images">;
}

/** A staged page's facts, cut into its own part and its chrome's parts. */
export interface StagedPageFacts {
  /** The page's own output facts: its body's texts and links, everything page-wide. */
  readonly output: Omit<PageHtmlFacts, "outputHash">;
  /** The page's own audit facts: its body's lists, the head and everything page-wide. */
  readonly audit: PluginAuditPageFacts;
  /** The chrome's parts before and after the body, in document order. */
  readonly chrome: {
    readonly before: readonly StagedChromePartFacts[];
    readonly after: readonly StagedChromePartFacts[];
  };
}

/** Inputs of {@link extractStagedPageFacts}. */
export interface StagedPageInput {
  readonly pageId: string;
  readonly path: string;
  /** The page's absolute URL, the base of its relative links. */
  readonly url: string;
  /** The page as the build composed it for the feed: placement stamps and part marks in it. */
  readonly html: string;
  readonly composed: readonly ComposedModuleRef[];
  /** Origins that are this site (the output facts' links). */
  readonly siteOrigins: ReadonlySet<string>;
  /** The site's own hosts (the audit facts' URLs). */
  readonly hosts: SiteHosts;
  readonly sitemap: SitemapAlternates;
}

/** Per entry of a list, the stretch it lies in (the boundaries at or before its offset). */
function stretchesOf(boundaries: readonly number[], offsets: readonly number[]): number[] | null {
  const out: number[] = [];
  let k = 0;
  let last = -1;
  for (const at of offsets) {
    if (at < last) return null;
    last = at;
    while (k < boundaries.length && (boundaries[k] as number) <= at) k += 1;
    out.push(k);
  }
  return out;
}

/** One list cut at the stretches: the body's entries, and each other stretch's. */
function cut<T>(
  items: readonly T[],
  stretches: readonly number[],
  body: number,
): { own: T[]; parts: Map<number, T[]> } {
  const own: T[] = [];
  const parts = new Map<number, T[]>();
  items.forEach((item, i) => {
    const s = stretches[i] as number;
    if (s === body) own.push(item);
    else {
      const list = parts.get(s) ?? [];
      list.push(item);
      parts.set(s, list);
    }
  });
  return { own, parts };
}

/**
 * Reads a staged page's facts in one parser pass and cuts them into its
 * own part and its chrome's parts (see the header).
 *
 * @example
 *   const f = extractStagedPageFacts({ ...page, html: composedWithMarks, hosts, sitemap });
 *   f.chrome.after[0]?.output.links // → the footer's links
 */
export function extractStagedPageFacts(input: StagedPageInput): StagedPageFacts {
  const split = splitPageParts(input.html);
  const page = { ...input, html: split.html };
  let parser: Parser | null = null;
  const cursor = () => parser as Parser;
  const output = pageHtmlFactsSink(page, cursor);
  const audit = auditPageFactsSink(page, input.hosts, input.sitemap, cursor);
  parser = new Parser(
    {
      onopentag(name, attrs) {
        output.onopentag(name, attrs);
        audit.onopentag(name, attrs);
      },
      ontext(raw) {
        output.ontext(raw);
        audit.ontext(raw);
      },
      onclosetag(name) {
        output.onclosetag(name);
        audit.onclosetag(name);
      },
    },
    PAGE_PARSE_OPTIONS,
  );
  parser.write(split.html);
  parser.end();
  const outputFacts = output.facts();
  const auditFacts = audit.facts();
  const whole: StagedPageFacts = {
    output: outputFacts,
    audit: auditFacts,
    chrome: { before: [], after: [] },
  };
  if (split.body === null) return whole;
  const cutAt = split.boundaries;
  const outAt: FactOffsets = output.offsets();
  const audAt: AuditFactOffsets = audit.offsets();
  const s = {
    outTexts: stretchesOf(cutAt, outAt.texts),
    outLinks: stretchesOf(cutAt, outAt.links),
    audTexts: stretchesOf(cutAt, audAt.texts),
    audLinks: stretchesOf(cutAt, audAt.links),
    headings: stretchesOf(cutAt, audAt.headings),
    images: stretchesOf(cutAt, audAt.images),
  };
  if (Object.values(s).some((x) => x === null)) return whole;
  // The stretch after the body-start mark (review of #1952, N3): counting
  // the marks at its offset would take the stop mark of an empty body too.
  const body = split.body.index + 1;
  const outTexts = cut(outputFacts.texts, s.outTexts as number[], body);
  const outLinks = cut(outputFacts.links, s.outLinks as number[], body);
  const audTexts = cut(auditFacts.texts, s.audTexts as number[], body);
  const audLinks = cut(auditFacts.links, s.audLinks as number[], body);
  const headings = cut(auditFacts.headings, s.headings as number[], body);
  const images = cut(auditFacts.images, s.images as number[], body);
  const stretches = [
    ...new Set([
      ...outTexts.parts.keys(),
      ...outLinks.parts.keys(),
      ...audTexts.parts.keys(),
      ...audLinks.parts.keys(),
      ...headings.parts.keys(),
      ...images.parts.keys(),
    ]),
  ].sort((a, b) => a - b);
  // Each part one stretch; past the feed's cap per side (a layout with more
  // placements than it keeps, Codex on #1952), the stretches beyond it
  // come together in the side's last part, in their order.
  const grouped = (list: readonly number[]): number[][] =>
    list.length <= MAX_CHROME_PARTS_PER_SIDE
      ? list.map((k) => [k])
      : [
          ...list.slice(0, MAX_CHROME_PARTS_PER_SIDE - 1).map((k) => [k]),
          list.slice(MAX_CHROME_PARTS_PER_SIDE - 1),
        ];
  const of = <T>(parts: Map<number, T[]>, ks: readonly number[]): T[] =>
    ks.flatMap((k) => parts.get(k) ?? []);
  const partOf = (ks: readonly number[]): StagedChromePartFacts => ({
    output: {
      // Decided (S3): a chrome text has no section anchor of its own.
      texts: of(outTexts.parts, ks).map((t) => ({ ...t, anchor: null })),
      links: of(outLinks.parts, ks),
    },
    audit: {
      texts: of(audTexts.parts, ks),
      links: of(audLinks.parts, ks),
      headings: of(headings.parts, ks),
      images: of(images.parts, ks),
    },
  });
  const sides = {
    before: grouped(stretches.filter((k) => k < body)),
    after: grouped(stretches.filter((k) => k > body)),
  };
  return {
    output: { ...outputFacts, texts: outTexts.own, links: outLinks.own },
    audit: {
      ...auditFacts,
      texts: audTexts.own,
      links: audLinks.own,
      headings: headings.own,
      images: images.own,
    },
    chrome: { before: sides.before.map(partOf), after: sides.after.map(partOf) },
  };
}
