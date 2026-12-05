// SPDX-License-Identifier: MPL-2.0

/**
 * The fingerprint of what a page itself shows (docs/dev/search-engine-feed.md):
 * the `<title>` search results show, its meta description, and the visible
 * text, link targets, image sources and alternative texts of its own body —
 * the template with the page's modules, never the layout's header and footer.
 *
 * Search engines want a page's date to move when its content changes, not
 * when a class name, a script or a shared footer does: a date that moves on
 * every Publish live is soon ignored. So markup, styles, scripts and every
 * attribute but the ones that carry content are left out, and whitespace
 * runs count as one space. Navigation inside the body (`<nav>`: a
 * breadcrumb trail, an in-page menu) is left out like the layout's header
 * and footer: renaming the home page's breadcrumb label is not a change of
 * every page that shows the trail (#1900).
 *
 * The formula is versioned ({@link FINGERPRINT_VERSION} in shared, recorded
 * with every row). This file computes the current one and, for a page whose
 * live row still carries version 1, that one too
 * ({@link pageContentFingerprintV1}): the record compares like with like,
 * so a new formula never dates a page whose content stayed the same.
 *
 * What plugins show on a page (approved comments, a language switcher)
 * is a second fingerprint, {@link pluginRegionsDigest}: the page-data
 * regions (declared plugin data, `caelo-src` markers, epic #1893), which
 * count in the plugin fingerprint, never in the body's, because the
 * plugin-data build changes them without a Publish live. It is taken from
 * the finished page — by the build, and by the plugin-data build from the
 * live files it re-renders (#1155) — so both reach the same value for the
 * same output. Its formula did not change with version 2.
 */

import { createHash } from "node:crypto";
import { FINGERPRINT_VERSION, findSourceRegions, replaceSourceRegions } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";

/** Elements whose content is never shown as text. */
const SKIPPED = new Set(["script", "style"]);

/** Attributes that carry content: where a link goes, what an image shows. */
const CONTENT_ATTRIBUTES = ["href", "src", "srcset", "alt", "poster"] as const;

/** Navigation: left out of the version-2 body (see the file header). */
const NAVIGATION = "nav";

/** What a body shows, once with navigation (version 1) and once without (version 2). */
export interface VisibleContents {
  /** Everything the body shows: the version-1 reading. */
  readonly all: string;
  /** Without `<nav>` subtrees: the version-2 reading. */
  readonly withoutNavigation: string;
}

/**
 * The page body reduced to what it shows, in one pass: text with
 * whitespace collapsed, plus one `attr=value` token per content attribute,
 * in document order — with and without navigation.
 */
export function visibleContents(html: string): VisibleContents {
  const all: string[] = [];
  const own: string[] = [];
  let skipping = 0;
  let navigation = 0;
  const push = (part: string): void => {
    all.push(part);
    if (navigation === 0) own.push(part);
  };
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (SKIPPED.has(name)) {
          skipping += 1;
          return;
        }
        if (skipping > 0) return;
        if (name === NAVIGATION) navigation += 1;
        for (const attr of CONTENT_ATTRIBUTES) {
          const value = attributes[attr];
          if (value !== undefined && value.trim().length > 0) {
            push(` \u0001${attr}=${value.trim()} `);
          }
        }
      },
      ontext(text) {
        if (skipping === 0) push(text);
      },
      onclosetag(name) {
        if (SKIPPED.has(name) && skipping > 0) {
          skipping -= 1;
          return;
        }
        if (skipping === 0 && name === NAVIGATION && navigation > 0) navigation -= 1;
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();
  const collapse = (parts: string[]): string => parts.join("").replace(/\s+/g, " ").trim();
  return { all: collapse(all), withoutNavigation: collapse(own) };
}

/** Everything a body shows, navigation included (the reading plugin regions use). */
export function visibleContent(html: string): string {
  return visibleContents(html).all;
}

/** The digests of a page body under each fingerprint formula. */
export interface BodyDigests {
  /** The current formula's ({@link FINGERPRINT_VERSION}): navigation left out. */
  readonly current: string;
  /** Version 1's: everything the body shows. */
  readonly v1: string;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The body with every page-data region taken out, markers and all. */
const withoutSourceRegions = (bodyHtml: string): string => replaceSourceRegions(bodyHtml, () => "");

/**
 * sha256 (hex) of what a page body shows, for each formula. Taken when the
 * page is composed, so the body HTML need not be kept until the SEO pass.
 *
 * @param v1BodyHtml - the body as version 1 saw it, when that differs: it
 *   showed `{{page.updated_at}}` as the page row's date where the body now
 *   holds a token (#1900). The current formula reads the token, which is
 *   the same on every build, so the date never moves the fingerprint.
 *
 * Page-data regions are left out of both readings: they count in
 * {@link pluginRegionsDigest}, because the plugin-data build changes them
 * without a Publish live (epic #1893).
 */
export function bodyContentDigests(
  bodyHtml: string,
  v1BodyHtml: string = bodyHtml,
  /**
   * False when the build knows the body holds no page-data region: it is
   * read as it is (#1875: one pass less per page). Marker-shaped comments
   * in it are comments, which show nothing either way.
   */
  regions = true,
): BodyDigests {
  const strip = regions ? withoutSourceRegions : (html: string) => html;
  const v = visibleContents(strip(bodyHtml));
  const v1 = v1BodyHtml === bodyHtml ? v.all : visibleContents(strip(v1BodyHtml)).all;
  return { current: sha256(v.withoutNavigation), v1: sha256(v1) };
}

/**
 * The current fingerprint ({@link FINGERPRINT_VERSION}) of what a page
 * shows: the `<title>` search results show (the page title, an own SEO
 * title or a title template's result, #1752), its description and its body
 * without navigation. The page title counts where the page shows it — in
 * the `<title>` or as a heading in the body — and nowhere else: moving a
 * title into the SEO title without changing the `<title>` is no change.
 */
export function pageContentFingerprint(page: {
  readonly headTitle: string;
  readonly metaDescription: string;
  readonly bodyDigests: BodyDigests;
}): string {
  return createHash("sha256")
    .update(`caelo-fingerprint-v${FINGERPRINT_VERSION}`)
    .update("\u0000")
    .update(page.headTitle.trim())
    .update("\u0000")
    .update(page.metaDescription.trim())
    .update("\u0000")
    .update(page.bodyDigests.current)
    .digest("hex");
}

/**
 * Version 1 of the fingerprint (#1660, #1752): the page title, the
 * description, the whole body, and the `<title>` when it is not the page
 * title. Kept for the pages whose live row was fingerprinted with it: a
 * build compares such a page under version 1 once more, and records the
 * same content under the current version as `rehashed`, keeping its date.
 * An install's record can hold version-1 rows for as long as a page was
 * not published since, so this stays.
 */
export function pageContentFingerprintV1(page: {
  readonly title: string;
  readonly headTitle: string;
  readonly metaDescription: string;
  readonly bodyDigests: BodyDigests;
}): string {
  const hash = createHash("sha256")
    .update(page.title.trim())
    .update("\u0000")
    .update(page.metaDescription.trim())
    .update("\u0000")
    .update(page.bodyDigests.v1);
  if (page.headTitle.trim() !== page.title.trim()) {
    hash.update("\u0000").update(page.headTitle.trim());
  }
  return hash.digest("hex");
}

/**
 * sha256 (hex) of what the page-data regions of a finished page show: the
 * {@link visibleContent} of each region, by plugin and source in key
 * order. Null when the page has none. The markers carry no content, so a
 * fresh render of the same rows gives the same digest.
 */
export function pluginRegionsDigest(pageHtml: string): string | null {
  const bySlug = new Map<string, string>();
  for (const region of findSourceRegions(pageHtml)) {
    const key = `${region.slug}:${region.source}`;
    bySlug.set(key, `${bySlug.get(key) ?? ""}${visibleContent(region.inner)}\u0001`);
  }
  if (bySlug.size === 0) return null;
  const hash = createHash("sha256");
  for (const slug of [...bySlug.keys()].sort()) {
    hash
      .update(slug)
      .update("\u0000")
      .update(bySlug.get(slug) ?? "")
      .update("\u0000");
  }
  return hash.digest("hex");
}
