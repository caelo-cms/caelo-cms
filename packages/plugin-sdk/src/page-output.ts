// SPDX-License-Identifier: MPL-2.0

/**
 * Page output (epic #1644, R1, issue #1647): what core reads from one
 * staged page, exactly as Publish live ships it. The content feed hands it
 * to the plugins that subscribe to a page's `output` (content-feed.ts,
 * #1843).
 */

/** Where a module sits in a page's composition. */
export const PAGE_OUTPUT_ZONES = ["layout", "template", "page"] as const;
export type PageOutputZone = (typeof PAGE_OUTPUT_ZONES)[number];

/**
 * The key of one placement: a module design with the content instance it
 * shows. One design placed twice with two content instances is two blocks
 * (each with its own settings); a module without an instance is keyed by
 * itself.
 */
export function placementKey(moduleId: string, contentInstanceId: string | null): string {
  return contentInstanceId ? `${moduleId}/${contentInstanceId}` : moduleId;
}

/** One module placed on the page (one entry per placement, {@link placementKey}). */
export interface PageOutputModule {
  /** The module design id (`data-caelo-module-id`). */
  readonly moduleId: string;
  readonly name: string;
  /** The module's declared kind (`chrome | hero | content | cta | utility`), null when it has none. */
  readonly kind: string | null;
  /** Layout chrome, a template block, or a placement of the page itself. */
  readonly zone: PageOutputZone;
  /** The content instance the placement shows, null for a module without one. */
  readonly contentInstanceId: string | null;
  /** On how many published pages this module appears, counting every zone. */
  readonly placementCount: number;
  /**
   * On how many published pages this placement shows the SAME content: its
   * content instance's pages (1 for a page's own, all of them for synced
   * content), or the module's count when it has no instance. A design
   * reused with each page's own words is not a repeated block.
   */
  readonly contentPlacementCount: number;
}

/** A heading level, `h1` → 1 … `h6` → 6. */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

const HEADING_TAG = /^h([1-6])$/;

/**
 * The level of a heading element, or null for any other element. One rule
 * for every fact core reads from a page: the feed's
 * {@link PageOutputText.heading} and the audit's `PluginAuditHeading.level`.
 *
 * @param tag the element name, lower-case (as an HTML parser reports it).
 * @example headingLevel("h2") // → 2; headingLevel("header") // → null
 */
export function headingLevel(tag: string): HeadingLevel | null {
  const m = HEADING_TAG.exec(tag);
  return m ? (Number(m[1]) as HeadingLevel) : null;
}

/** One visible text run. */
export interface PageOutputText {
  readonly text: string;
  readonly moduleId: string | null;
  /** The content instance of the placement the run sits in ({@link placementKey}). */
  readonly contentInstanceId: string | null;
  readonly listItem: string | null;
  /**
   * The plugin whose page data the run sits in: a page-data region
   * (`<!--caelo-src:…-->`), where a module shows a plugin's declared source
   * (approved comments, a rating), null outside every region.
   */
  readonly pluginSlug: string | null;
  /** That region's declared source (`approved_comments`), null outside every region. */
  readonly pluginSource: string | null;
  /** `text`, a visible attribute (`alt`, `placeholder`, …), or `literal` (code, `translate="no"`). */
  readonly source: string;
  /** 1–6 when the run is inside a heading ({@link headingLevel}), else null. */
  readonly heading: number | null;
  /**
   * The `id` of the nearest heading or section at or before the run: the
   * link target of its section. Null in a chrome part (S3, #1876): the
   * layout's text belongs to no section of the page.
   */
  readonly anchor: string | null;
  /** True inside a `<form>`; field labels and buttons are form text. */
  readonly inForm: boolean;
  /** True inside a link (`<a href>`): its words describe the page it points to. */
  readonly inLink: boolean;
}

/**
 * A site path in one spelling: no query or hash, no `index.html`, no
 * trailing slash except the root. `PageOutputLink.path` is in this form; a
 * plugin that matches links to pages puts the page's path through it too.
 */
export function canonicalSitePath(pathname: string): string {
  let p = pathname;
  try {
    p = decodeURI(p);
  } catch {
    // A malformed escape stays as written.
  }
  p = p.replace(/\/index\.html?$/i, "/");
  // Trailing slashes off, in linear time (a `/\/+$/` scan is quadratic on
  // a path of many slashes, and the path comes from the page's markup).
  if (p.length > 1) {
    let end = p.length;
    while (end > 0 && p.charCodeAt(end - 1) === 47) end--;
    p = p.slice(0, end);
  }
  return p === "" ? "/" : p;
}

/** One link of the page body. */
export interface PageOutputLink {
  readonly href: string;
  /** The site path it names ({@link canonicalSitePath}), null for external links. */
  readonly path: string | null;
  /**
   * The page this build ships at that path, or null. A page's facts come
   * again only when its own output changes, so this is what the link named
   * when they were taken: a page published or created at the path later
   * does not show here until the linking page changes. A plugin whose
   * state must follow that keys links by `path` (site-search's anchors do).
   */
  readonly targetPageId: string | null;
  readonly text: string;
  readonly moduleId: string | null;
  /** The content instance of the placement it sits in ({@link placementKey}). */
  readonly contentInstanceId: string | null;
  /** The zone of the module it sits in, null outside every module. */
  readonly zone: PageOutputZone | null;
  /** The plugin whose page data (a page-data region) it sits in, as {@link PageOutputText.pluginSlug}. */
  readonly pluginSlug: string | null;
  /** That region's declared source. */
  readonly pluginSource: string | null;
}

/** What one staged page shows. */
export interface PageOutputFacts {
  readonly pageId: string;
  readonly url: string;
  readonly path: string;
  readonly lang: string;
  readonly title: string;
  readonly shortTitle: string | null;
  readonly metaDescription: string | null;
  readonly pageType: string | null;
  /** Page-type properties as stored, by property key. */
  readonly properties: Readonly<Record<string, unknown>>;
  /** Vocabulary terms per vocabulary key. */
  readonly terms: Readonly<Record<string, readonly string[]>>;
  /** The titles of the page's breadcrumb trail, as its breadcrumbs show them (empty without breadcrumbs). */
  readonly breadcrumb: readonly string[];
  /** `<meta name="robots">` holds `noindex`. */
  readonly noindex: boolean;
  /** The site's 404 page. */
  readonly notFoundPage: boolean;
  /**
   * The page carries a module a plugin withholds until the visitor consents
   * (`data-caelo-deferred`): some visitors see different text. Core has no
   * login-protected pages; withheld content is what a plugin can tell. A
   * page-data region is not withheld: every visitor gets its rows in the
   * HTML ({@link PageOutputText.pluginSlug} says which text came with them).
   */
  readonly hasDeferredContent: boolean;
  /** Text past 200,000 characters or links past 2,000 were left out of these facts. */
  readonly truncated: boolean;
  readonly modules: readonly PageOutputModule[];
  readonly texts: readonly PageOutputText[];
  readonly links: readonly PageOutputLink[];
  /**
   * A digest of everything above; equal digests, equal facts. A content-feed
   * page's own facts digest its body's facts; put together with its chrome
   * parts (`wholePageFacts`) it is that digest and the parts' hashes in
   * document order, joined by `.`.
   */
  readonly outputHash: string;
}

/** A module whose placement count changed since the plugin last received the site. */
export interface PlacementChange {
  readonly moduleId: string;
  readonly before: number;
  readonly after: number;
}

/**
 * The step of a module on `count` of `pages` published pages under
 * `thresholds` (ascending): 0 up to the first, 1 up to the second, …; past
 * the last, or on more than half of the pages from `halfFrom`, the last step.
 */
export function placementStep(
  count: number,
  pages: number,
  thresholds: readonly number[],
  halfFrom?: number,
): number {
  if (halfFrom !== undefined && count >= halfFrom && count * 2 > pages) return thresholds.length;
  const i = thresholds.findIndex((t) => count <= t);
  return i === -1 ? thresholds.length : i;
}
