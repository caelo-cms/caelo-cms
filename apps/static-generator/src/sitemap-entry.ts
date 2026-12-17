// SPDX-License-Identifier: MPL-2.0

/**
 * One `<url>` entry of the sitemap: written from its fields, and read back
 * from the exact text this writes.
 *
 * The SEO pass writes a page's entries (seo-pass.ts); a build record and
 * the Stage pipeline keep them as text, and the site's sitemap parts are
 * those texts one after the other. Epic #1872 — a pipeline shard's output
 * is untrusted (`docs/dev/stage-pipeline.md`, section 8), so the
 * coordinator reads each entry back with {@link parseSitemapUrlBlock}
 * before it goes into a part: what does not read back as an entry this
 * file writes, byte for byte, is refused, and its fields are held to the
 * plan (`pipeline/entries-check.ts`). A part never carries text a shard
 * made up: only entries this writer would write.
 */

import { CHANGEFREQ_VALUES } from "@caelo-cms/shared";
import { sitemapImageLines } from "./sitemap-images.js";

/** One `<url>` entry's fields. */
export interface SitemapUrlEntry {
  readonly loc: string;
  /** Contributed hreflang alternates, in their written order. */
  readonly alternates: readonly { readonly hreflang: string; readonly href: string }[];
  /** Library images it lists (absolute URLs). */
  readonly images: readonly string[];
  readonly lastmod: string;
  readonly changefreq: string;
  readonly priority: number;
}

function enc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The entry's text. */
export function sitemapUrlBlock(e: SitemapUrlEntry): string {
  return [
    "  <url>",
    `    <loc>${enc(e.loc)}</loc>`,
    ...e.alternates.map(
      (a) =>
        `    <xhtml:link rel="alternate" hreflang="${enc(a.hreflang)}" href="${enc(a.href)}" />`,
    ),
    ...sitemapImageLines(e.images),
    `    <lastmod>${e.lastmod}</lastmod>`,
    `    <changefreq>${e.changefreq}</changefreq>`,
    `    <priority>${e.priority.toFixed(1)}</priority>`,
    "  </url>",
  ].join("\n");
}

/** Text escaped as {@link enc} escapes it, decoded; null when it is not. */
function decode(text: string, quotes: boolean): string | null {
  if (/[<>]/.test(text) || (quotes && text.includes('"'))) return null;
  let bad = false;
  const out = text.replace(/&([a-z]+);|&/g, (m, name: string | undefined) => {
    if (name === "amp") return "&";
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "quot" && quotes) return '"';
    bad = true;
    return m;
  });
  return bad ? null : out;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * The fields of an entry this file writes; null for any other text. The
 * fields written again ({@link sitemapUrlBlock}) give exactly `block`.
 */
export function parseSitemapUrlBlock(block: string): SitemapUrlEntry | null {
  const lines = block.split("\n");
  if (lines[0] !== "  <url>" || lines[lines.length - 1] !== "  </url>") return null;
  let at = 1;
  const locLine = /^ {4}<loc>([^<]*)<\/loc>$/.exec(lines[at] ?? "");
  const loc = locLine ? decode(locLine[1] as string, true) : null;
  if (loc === null) return null;
  at += 1;
  const alternates: { hreflang: string; href: string }[] = [];
  for (;;) {
    const m = /^ {4}<xhtml:link rel="alternate" hreflang="([^"]*)" href="([^"]*)" \/>$/.exec(
      lines[at] ?? "",
    );
    if (!m) break;
    const hreflang = decode(m[1] as string, true);
    const href = decode(m[2] as string, true);
    if (hreflang === null || href === null) return null;
    alternates.push({ hreflang, href });
    at += 1;
  }
  const images: string[] = [];
  while (lines[at] === "    <image:image>") {
    const m = /^ {6}<image:loc>([^<]*)<\/image:loc>$/.exec(lines[at + 1] ?? "");
    const url = m ? decode(m[1] as string, false) : null;
    if (url === null || lines[at + 2] !== "    </image:image>") return null;
    images.push(url);
    at += 3;
  }
  const lastmod = /^ {4}<lastmod>([^<]*)<\/lastmod>$/.exec(lines[at] ?? "")?.[1];
  const changefreq = /^ {4}<changefreq>([a-z]+)<\/changefreq>$/.exec(lines[at + 1] ?? "")?.[1];
  const priority = /^ {4}<priority>([01]\.\d)<\/priority>$/.exec(lines[at + 2] ?? "")?.[1];
  if (
    lastmod === undefined ||
    !ISO_DATE.test(lastmod) ||
    changefreq === undefined ||
    !(CHANGEFREQ_VALUES as readonly string[]).includes(changefreq) ||
    priority === undefined ||
    Number(priority) > 1 ||
    at + 4 !== lines.length
  ) {
    return null;
  }
  const entry: SitemapUrlEntry = {
    loc,
    alternates,
    images,
    lastmod,
    changefreq,
    priority: Number(priority),
  };
  return sitemapUrlBlock(entry) === block ? entry : null;
}
