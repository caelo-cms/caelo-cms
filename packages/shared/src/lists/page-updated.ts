// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1900 — `{{page.updated_at}}`: the date what a page shows last
 * changed live. It is the date the sitemap's `<lastmod>`, the page's
 * `dateModified` / `article:modified_time` and the feed give it
 * (docs/dev/search-engine-feed.md), so a visible "Last updated" matches
 * them.
 *
 * That date is known only after the page is rendered: a build compares
 * what the page shows with the live record, and the page's date follows
 * from that. So a render writes a token for the value, and the caller
 * replaces it once the page is dated ({@link setPageUpdatedDates}):
 *
 *  - a build (`seo-pass.ts`): the rendering page gets the date the
 *    comparison gives it; another page the date it has in the live record
 *    when the build starts; a page that goes live with the build that
 *    build's date; a page outside the record (noindex, the not-found page)
 *    its first publication.
 *  - the editor preview and the tools that render like it: the dates live
 *    now, read for the pages the output names.
 *
 * The token also keeps the date out of the page's fingerprint: a date that
 * moved the fingerprint would date the page again on every Publish live.
 *
 * Tokens hold only `[a-z0-9-]`, so they pass every escaping a value meets
 * (element text, attribute values, JSON-LD) unchanged.
 */

const TOKEN_PREFIX = "caelo-page-updated-";

/** The two forms a template reads: `{{page.updated_at}}` and `{{page.updated_at.formatted}}`. */
export type PageUpdatedForm = "iso" | "formatted";

const TOKEN_SOURCE =
  "caelo-page-updated-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(iso|formatted)";
/** One match, no state: a global regex keeps `lastIndex` between calls. */
const TOKEN_TEST_RE = new RegExp(TOKEN_SOURCE);
/** A fresh global regex per scan, so no call starts where another stopped. */
const tokenScan = (): RegExp => new RegExp(TOKEN_SOURCE, "g");

const PAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The token a render writes for one form of a page's `updated_at`. Page ids
 * are lowercase UUIDs (the database's text form); any other id could never
 * be replaced, so it is refused here instead of reaching a visitor.
 */
export function pageUpdatedToken(pageId: string, form: PageUpdatedForm): string {
  if (!PAGE_ID_RE.test(pageId)) {
    throw new Error(`{{page.updated_at}}: page id "${pageId}" is not a lowercase UUID`);
  }
  return `${TOKEN_PREFIX}${pageId}-${form}`;
}

/** Does `html` hold a `{{page.updated_at}}` token? */
export function hasPageUpdatedToken(html: string): boolean {
  return html.includes(TOKEN_PREFIX) && TOKEN_TEST_RE.test(html);
}

/** The pages whose `updated_at` `html` shows, in the order they first appear. */
export function pageUpdatedTokenIds(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(tokenScan())) out.add(m[1] as string);
  return [...out];
}

/**
 * Replace every `{{page.updated_at}}` token in `html` with the date
 * `dateOf` gives the page (ISO), in the form the template asked for.
 * `dateOf` throws for a page it cannot date: a token never ships.
 */
export function setPageUpdatedDates(
  html: string,
  dateOf: (pageId: string) => string,
  formatDate: (iso: string) => string,
): string {
  if (!hasPageUpdatedToken(html)) return html;
  return html.replace(tokenScan(), (_all, pageId: string, form: PageUpdatedForm) => {
    const iso = dateOf(pageId);
    // The token stood where the template put the value, already escaped
    // for that spot; a date holds no markup characters, but a locale's
    // format is not ours to trust blindly.
    return escapeMarkup(form === "iso" ? iso : formatDate(iso));
  });
}

const MARKUP_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeMarkup(s: string): string {
  return s.replace(/[&<>"']/g, (c) => MARKUP_ESCAPES[c] as string);
}

/**
 * How `{{date.formatted}}` and every `.formatted` date of a page render: a
 * long date in `language`, in UTC (`2. Dezember 2026`). One formatter for
 * the render and for {@link setPageUpdatedDates}, so a replaced date reads
 * like every other date on the page.
 */
export function makeDateFormatter(language: string): (iso: string) => string {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat(language, { dateStyle: "long", timeZone: "UTC" });
  } catch {
    // An invalid BCP-47 tag in site_settings is caught on write; the
    // render must not crash on stored data, so format in the root locale.
    fmt = new Intl.DateTimeFormat("und", { dateStyle: "long", timeZone: "UTC" });
  }
  const cache = new Map<string, string>();
  return (iso) => {
    let out = cache.get(iso);
    if (out === undefined) {
      const t = Date.parse(iso);
      out = Number.isNaN(t) ? iso : fmt.format(new Date(t));
      cache.set(iso, out);
    }
    return out;
  };
}
