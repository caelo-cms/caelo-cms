// SPDX-License-Identifier: MPL-2.0

/**
 * The two files of a live build that speak for the live record
 * (docs/dev/search-engine-feed.md): `/feed.xml` and the sitemap's
 * `<lastmod>`. A full build writes them; a plugin-data build (#1155), which
 * changes what plugins baked into some pages and nothing else, brings only
 * those pages' entries up to date in the live copies, so the dates search
 * engines read match the record. Everything else in them stays as published.
 *
 * Both files are this generator's own output (atom-feed.ts, seo-pass.ts),
 * so they are read back in that exact shape and refused otherwise.
 */

import { FEED_ENTRY_LIMIT } from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import { renderAtomFeed } from "./atom-feed.js";
import { type FeedEntry, sameGoLiveOrder } from "./content-states.js";

/** A feed as {@link renderAtomFeed} wrote it. */
export interface ParsedAtomFeed {
  readonly feedUrl: string;
  readonly siteUrl: string;
  readonly title: string;
  readonly language: string;
  readonly hubUrl: string;
  readonly updated: string;
  readonly entries: FeedEntry[];
}

const PAGE_ID_PREFIX = "urn:uuid:";

/** Read a feed this generator wrote. Throws when it is not one. */
export function parseAtomFeed(xml: string): ParsedAtomFeed {
  const feed: Record<string, string> = {};
  const entries: FeedEntry[] = [];
  let entry: Record<string, string> | null = null;
  let field: string | null = null;
  let text = "";
  let inAuthor = false;
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (name === "feed") feed.language = attrs["xml:lang"] ?? "";
        else if (name === "entry") entry = {};
        else if (name === "author") inAuthor = true;
        else if (name === "link") {
          const target = entry ?? feed;
          const rel = attrs.rel ?? "alternate";
          if (attrs.href !== undefined) target[`link:${rel}`] = attrs.href;
        } else if (!inAuthor) {
          field = name;
          text = "";
        }
      },
      ontext(t) {
        if (field !== null) text += t;
      },
      onclosetag(name) {
        if (name === "author") inAuthor = false;
        else if (name === "entry" && entry !== null) {
          const e: Record<string, string> = entry;
          const id = e.id ?? "";
          if (!id.startsWith(PAGE_ID_PREFIX))
            throw new Error(`feed entry id "${id}" names no page`);
          entries.push({
            pageId: id.slice(PAGE_ID_PREFIX.length),
            url: e["link:alternate"] ?? "",
            title: e.title ?? "",
            summary: e.summary ?? "",
            changedAt: e.updated ?? "",
            publishedAt: e.published ?? "",
          });
          entry = null;
        } else if (field === name) {
          (entry ?? feed)[name] = text;
          field = null;
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  const required = ["id", "title", "updated", "link:alternate", "link:hub"] as const;
  for (const k of required) {
    if (feed[k] === undefined)
      throw new Error(`the live feed has no ${k}; Publish live rebuilds it`);
  }
  return {
    feedUrl: feed.id ?? "",
    siteUrl: feed["link:alternate"] ?? "",
    title: feed.title ?? "",
    language: feed.language ?? "",
    hubUrl: feed["link:hub"] ?? "",
    updated: feed.updated ?? "",
    entries,
  };
}

/**
 * The live feed with `changed` pages brought up to date (a plugin-data
 * release, #1155): their entries carry the new date and go first, since
 * their change goes live now, after every version the feed holds; among
 * them {@link sameGoLiveOrder}. Every other entry keeps its place, which a
 * full build gave it by when its version went live, and the newest
 * {@link FEED_ENTRY_LIMIT} stay. That is the order a full build over the
 * record gives once this release is recorded (review of #1972: a re-sort
 * by content date dropped a page published with a draft date). The feed's
 * `<updated>` becomes `liveAt` when that is later, so it never goes back.
 */
export function updateAtomFeed(xml: string, changed: readonly FeedEntry[], liveAt: string): string {
  const feed = parseAtomFeed(xml);
  if (changed.length === 0) return xml;
  const ids = new Set(changed.map((c) => c.pageId));
  const entries = [
    ...[...changed].sort(sameGoLiveOrder),
    ...feed.entries.filter((e) => !ids.has(e.pageId)),
  ].slice(0, FEED_ENTRY_LIMIT);
  const at = new Date(liveAt).toISOString();
  let updated = feed.updated;
  if (Date.parse(at) > Date.parse(updated)) updated = at;
  return renderAtomFeed({
    feedUrl: feed.feedUrl,
    siteUrl: feed.siteUrl,
    title: feed.title,
    language: feed.language,
    hubUrl: feed.hubUrl,
    entries,
    updated,
  });
}

/** XML-escape a URL the way seo-pass.ts writes `<loc>`. */
function locText(url: string): string {
  return url
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The live sitemap with the `<lastmod>` of these URLs replaced; every other
 * byte stays. A URL the sitemap does not list is left out (the page is not
 * in it: noindex, or the sitemap is off).
 */
export function patchSitemapLastmod(
  xml: string,
  lastmodByUrl: ReadonlyMap<string, string>,
): string {
  const byLoc = new Map([...lastmodByUrl].map(([url, at]) => [`<loc>${locText(url)}</loc>`, at]));
  let out = "";
  let at = 0;
  for (;;) {
    const open = xml.indexOf("<url>", at);
    if (open === -1) break;
    const close = xml.indexOf("</url>", open);
    if (close === -1) break;
    const block = xml.slice(open, close);
    let next = block;
    const locStart = block.indexOf("<loc>");
    const locEnd = block.indexOf("</loc>", locStart);
    const lastmod =
      locStart === -1 || locEnd === -1 ? undefined : byLoc.get(block.slice(locStart, locEnd + 6));
    if (lastmod !== undefined) {
      const s = block.indexOf("<lastmod>");
      const e = block.indexOf("</lastmod>", s);
      if (s !== -1 && e !== -1) next = `${block.slice(0, s + 9)}${lastmod}${block.slice(e)}`;
    }
    out += xml.slice(at, open) + next;
    at = close;
  }
  return out + xml.slice(at);
}
