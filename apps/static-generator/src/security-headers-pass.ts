// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1454 — what a build ships, read from its finished pages, so its CSP
 * names exactly that (@caelo-cms/shared site-security-headers.ts).
 *
 * The scan runs over each page's final HTML, after every pass that rewrites
 * it: media URLs (a media CDN is an origin here), plugin bakes, the module
 * script file. It keeps sets, never pages, so its memory does not grow with
 * the site. `<template>` content is scanned too: a withheld module's embed
 * is restored from there once the visitor consents. An absolute URL on the
 * site's own origin stays in the lists: `'self'` is the host a page is served
 * from, which is another one on the audit's loopback origin.
 *
 * What a page's script loads at runtime cannot be read from markup. Plugins
 * say it themselves (their grant's origins, #1729), the Owner adds the
 * rest to the policy's `extraSources`, and report-only shows what is missing.
 */

import { createHash } from "node:crypto";
import {
  CSP_SOURCE_KINDS,
  type CspBlocker,
  type CspSourceKind,
  type PluginCspSources,
  type SiteCspFacts,
} from "@caelo-cms/shared";
import { Parser } from "htmlparser2";
import { z } from "zod";

/** Distinct blockers kept per build. */
const MAX_BLOCKERS = 50;

/**
 * What a scanned origin may look like before it enters a header. The URL
 * parser accepts `"`, `{`, `}` and `;` in a host, and a host like that would
 * end a Caddyfile string, expand a Caddy placeholder or add a CSP directive.
 * No real host has them, so such a URL loads nothing and is left out.
 */
const SCANNED_ORIGIN_RE =
  /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
/** Pages named per blocker in the facts (`pageCount` counts every one). */
const MAX_BLOCKER_PAGES = 5;
/** Inline scripts holding the site's origin kept for the staging gateway. */
const MAX_ORIGIN_BOUND_SCRIPTS = 50;

/** The largest string of `values` (code unit order), or undefined when there is none. */
function largestOf(values: Iterable<string>): string | undefined {
  let largest: string | undefined;
  for (const v of values) if (largest === undefined || v > largest) largest = v;
  return largest;
}

/**
 * A blocker and the pages it is on: how many, and the first of them by
 * path. Not every page: a blocker the chrome carries is on every page of
 * the site, and a segment's facts are kept per segment (epic #1872).
 */
interface BlockerPages {
  readonly kind: CspBlocker["kind"];
  readonly detail: string;
  /** The first {@link MAX_BLOCKER_PAGES} pages by path, sorted. */
  pages: string[];
  /** On how many pages it is. */
  count: number;
  /** The page it was last noted on: one page notes a blocker once however often it shows it. */
  last: string | null;
}

/**
 * Epic #1872 — what a scanner holds of the pages it took in, so the pages
 * of a part of the site (a segment) are taken in once and their facts are
 * kept: merging the partials of every part ({@link CspScanner.mergePartial})
 * gives the facts of taking in every page, in any order.
 */
export interface CspPartial {
  readonly o: Readonly<Record<string, readonly string[]>>;
  readonly obj: readonly string[];
  readonly h: readonly string[];
  /** The smallest origin-bound bodies, at most {@link MAX_ORIGIN_BOUND_SCRIPTS}. */
  readonly ob: readonly string[];
  /** The smallest blockers by kind and detail, at most {@link MAX_BLOCKERS}. */
  readonly b: readonly {
    readonly k: CspBlocker["kind"];
    readonly d: string;
    readonly n: number;
    readonly p: readonly string[];
  }[];
}

/** Insert `page` into a sorted list of the smallest pages, keeping at most `max`. */
function keepSmallest(pages: string[], page: string, max: number): void {
  if (pages.length >= max && page >= (pages[pages.length - 1] as string)) return;
  let at = pages.length;
  while (at > 0 && (pages[at - 1] as string) > page) at -= 1;
  if (pages[at - 1] === page) return;
  pages.splice(at, 0, page);
  if (pages.length > max) pages.pop();
}

const URL_IN_CSS_RE = /url\(\s*['"]?((?:https?:)?\/\/[^'")\s]+)/gi;
const IMPORT_IN_CSS_RE = /@import\s+(?:url\(\s*)?['"]?((?:https?:)?\/\/[^'")\s;]+)/gi;
const FONT_FACE_OPEN_RE = /@font-face\s*\{/gi;

/**
 * The `@font-face { … }` blocks of `css` and the CSS around them. A block
 * ends at its first `}`: a font face nests nothing.
 *
 * The `}` is found by index, not by a pattern over the whole block: such a
 * pattern reads on to the end of the sheet from every `@font-face {` that
 * is never closed, which is quadratic in the sheet's size.
 */
function splitFontFaces(css: string): { readonly faces: readonly string[]; readonly rest: string } {
  const faces: string[] = [];
  const around: string[] = [];
  let cursor = 0;
  FONT_FACE_OPEN_RE.lastIndex = 0;
  for (let open = FONT_FACE_OPEN_RE.exec(css); open !== null; open = FONT_FACE_OPEN_RE.exec(css)) {
    const close = css.indexOf("}", FONT_FACE_OPEN_RE.lastIndex);
    // No `}` after this block's `{` means none after a later block's either.
    if (close === -1) break;
    faces.push(css.slice(open.index, close + 1));
    around.push(css.slice(cursor, open.index));
    cursor = close + 1;
    FONT_FACE_OPEN_RE.lastIndex = cursor;
  }
  around.push(css.slice(cursor));
  return { faces, rest: around.join("") };
}

const EXECUTABLE_SCRIPT_TYPES: ReadonlySet<string> = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
]);

/** `sha256` CSP source of an inline script's exact text. */
export function inlineScriptHash(body: string): string {
  return `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
}

/**
 * Epic #1872 (#1879) — what one page adds to the site's CSP, as the build
 * record keeps it: a Stage that keeps the page's file merges these facts
 * instead of reading the page again.
 */
export interface CspPageFacts {
  /** Origins by source kind. */
  readonly o: Readonly<Record<string, readonly string[]>>;
  readonly obj: readonly string[];
  readonly h: readonly string[];
  readonly ob: readonly string[];
  /** Blockers: kind and detail (the page is the one the facts belong to). */
  readonly b: readonly { readonly k: CspBlocker["kind"]; readonly d: string }[];
}

/**
 * Epic #1872 — {@link CspPageFacts} as a scan writes them: origins of the
 * form a scan keeps (nothing that ends a header string or adds a
 * directive), `'self'` for an object on the site, inline-script hashes.
 * A pipeline shard's facts are untrusted and read through this.
 */
export const cspPageFactsSchema = z
  .object({
    o: z.partialRecord(z.enum(CSP_SOURCE_KINDS), z.array(z.string().regex(SCANNED_ORIGIN_RE))),
    obj: z.array(z.union([z.literal("'self'"), z.string().regex(SCANNED_ORIGIN_RE)])),
    h: z.array(z.string().regex(/^'sha256-[A-Za-z0-9+/]{43}='$/)),
    ob: z.array(z.string()),
    b: z.array(
      z
        .object({
          k: z.enum(["inline-handler", "javascript-url", "data-script", "foreign-base"]),
          d: z.string().max(200),
        })
        .strict(),
    ),
  })
  .strict();

/** Scans the pages of one build. */
export class CspScanner {
  readonly #selfOrigin: string;
  readonly #origins = new Map<CspSourceKind, Set<string>>();
  readonly #objects = new Set<string>();
  readonly #hashes = new Set<string>();
  readonly #blockers = new Map<string, BlockerPages>();
  readonly #originBound = new Set<string>();
  readonly #originForms: readonly string[];
  readonly #plugins: SiteCspFacts["plugins"][number][] = [];

  /** @param siteBaseUrl the origin the build renders for. */
  constructor(siteBaseUrl: string) {
    this.#selfOrigin = new URL(siteBaseUrl).origin;
    this.#originForms = [this.#selfOrigin, this.#selfOrigin.replaceAll("/", "\\/")];
  }

  #note(kind: CspSourceKind, origin: string): void {
    const set = this.#origins.get(kind) ?? new Set<string>();
    set.add(origin);
    this.#origins.set(kind, set);
  }

  /** The origin of an absolute `url`, or null for a relative one. */
  #originOf(url: string): string | null {
    const trimmed = url.trim();
    const absolute = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    if (!/^https?:\/\//i.test(absolute)) return null;
    try {
      const origin = new URL(absolute).origin;
      return SCANNED_ORIGIN_RE.test(origin) ? origin : null;
    } catch {
      return null;
    }
  }

  #source(kind: CspSourceKind, url: string | undefined): void {
    if (!url) return;
    const origin = this.#originOf(url);
    if (origin !== null) this.#note(kind, origin);
  }

  #srcset(kind: CspSourceKind, srcset: string | undefined): void {
    for (const candidate of (srcset ?? "").split(",")) {
      this.#source(kind, candidate.trim().split(/\s+/)[0]);
    }
  }

  #css(css: string): void {
    if (!css.includes("url(") && !css.includes("@import")) return;
    for (const m of css.matchAll(IMPORT_IN_CSS_RE)) this.#source("style", m[1]);
    const { faces, rest } = splitFontFaces(css);
    for (const face of faces) {
      for (const m of face.matchAll(URL_IN_CSS_RE)) this.#source("font", m[1]);
    }
    for (const m of rest.replace(IMPORT_IN_CSS_RE, "").matchAll(URL_IN_CSS_RE)) {
      this.#source("img", m[1]);
    }
  }

  /**
   * Epic #1872 — what the scanner keeps past a cap does not depend on the
   * order pages are taken in: the smallest blockers by kind and detail are
   * kept (and the smallest bodies below), so a Stage that merges its
   * pages' facts in another order (segment by segment) gets the same
   * header.
   */
  #blocker(kind: CspBlocker["kind"], detail: string, page: string): void {
    const entry = this.#blockerEntry(kind, detail);
    if (entry === null || entry.last === page) return;
    entry.last = page;
    entry.count += 1;
    keepSmallest(entry.pages, page, MAX_BLOCKER_PAGES);
  }

  /** The entry of a blocker, made when it is among the smallest; null when it is not kept. */
  #blockerEntry(kind: CspBlocker["kind"], detail: string): BlockerPages | null {
    const key = `${kind}:${detail}`;
    let entry = this.#blockers.get(key);
    if (!entry) {
      if (this.#blockers.size >= MAX_BLOCKERS) {
        const largest = largestOf(this.#blockers.keys());
        if (largest === undefined || key >= largest) return null;
        this.#blockers.delete(largest);
      }
      entry = { kind, detail: detail.slice(0, 200), pages: [], count: 0, last: null };
      this.#blockers.set(key, entry);
    }
    return entry;
  }

  /** Keep `body` among the origin-bound scripts: the smallest ones, when there are more than the cap. */
  #keepOriginBound(body: string): void {
    if (this.#originBound.has(body)) return;
    if (this.#originBound.size >= MAX_ORIGIN_BOUND_SCRIPTS) {
      const largest = largestOf(this.#originBound);
      if (largest === undefined || body >= largest) return;
      this.#originBound.delete(largest);
    }
    this.#originBound.add(body);
  }

  #noteInlineScript(body: string): void {
    this.#hashes.add(inlineScriptHash(body));
    if (this.#originForms.some((form) => body.includes(form))) this.#keepOriginBound(body);
  }

  #openTag(name: string, a: Readonly<Record<string, string>>, path: string, inMedia: boolean) {
    for (const attr of Object.keys(a)) {
      if (/^on[a-z]{3,}$/.test(attr) && attr !== "once" && !name.includes("-")) {
        this.#blocker("inline-handler", attr, path);
      }
    }
    for (const attr of ["href", "src", "action", "formaction"]) {
      if (/^\s*javascript:/i.test(a[attr] ?? "")) this.#blocker("javascript-url", name, path);
    }
    if (a.style) this.#css(a.style);
    switch (name) {
      case "script":
        // A data block fetches and runs nothing.
        if (!EXECUTABLE_SCRIPT_TYPES.has((a.type ?? "").trim().toLowerCase())) break;
        if (/^\s*data:/i.test(a.src ?? ""))
          this.#blocker("data-script", "<script src=data:>", path);
        else this.#source("script", a.src);
        break;
      case "link": {
        const rel = (a.rel ?? "").toLowerCase().split(/\s+/);
        if (rel.includes("stylesheet")) this.#source("style", a.href);
        else if (rel.includes("icon")) this.#source("img", a.href);
        else if (rel.includes("modulepreload")) this.#source("script", a.href);
        else if (rel.includes("preload")) {
          const kinds: Readonly<Record<string, CspSourceKind>> = {
            script: "script",
            style: "style",
            font: "font",
            image: "img",
            video: "media",
            audio: "media",
          };
          const kind = kinds[(a.as ?? "").toLowerCase()];
          if (kind) this.#source(kind, a.href);
        }
        break;
      }
      case "img":
        this.#source("img", a.src);
        this.#srcset("img", a.srcset);
        break;
      case "source":
        this.#source(inMedia ? "media" : "img", a.src);
        this.#srcset("img", a.srcset);
        break;
      case "video":
        this.#source("media", a.src);
        this.#source("img", a.poster);
        break;
      case "audio":
      case "track":
        this.#source("media", a.src);
        break;
      case "iframe":
        this.#source("frame", a.src);
        break;
      case "embed":
      case "object": {
        const url = a.src ?? a.data ?? "";
        if (url.length > 0) this.#objects.add(this.#originOf(url) ?? "'self'");
        break;
      }
      case "form":
        this.#source("form", a.action);
        break;
      case "button":
      case "input":
        this.#source("form", a.formaction);
        break;
      case "image":
        this.#source("img", a.href ?? a["xlink:href"]);
        break;
      case "base": {
        const origin = this.#originOf(a.href ?? "");
        if (origin !== null && origin !== this.#selfOrigin) {
          this.#blocker("foreign-base", origin, path);
        }
        break;
      }
    }
  }

  /** Read one finished page. */
  scanPage(html: string, path: string): void {
    let raw: { tag: string; attribs: Record<string, string>; text: string } | null = null;
    let mediaDepth = 0;
    const parser = new Parser(
      {
        onopentag: (name, attribs) => {
          this.#openTag(name, attribs, path, mediaDepth > 0);
          if (name === "video" || name === "audio") mediaDepth += 1;
          if (name === "script" || name === "style") raw = { tag: name, attribs, text: "" };
        },
        ontext: (text) => {
          if (raw) raw.text += text;
        },
        onclosetag: (name) => {
          if (name === "video" || name === "audio") mediaDepth -= 1;
          if (raw?.tag === name) {
            this.#closeRaw(raw);
            raw = null;
          }
        },
      },
      { decodeEntities: false },
    );
    parser.write(html);
    parser.end();
  }

  #closeRaw(el: {
    readonly tag: string;
    readonly attribs: Record<string, string>;
    readonly text: string;
  }): void {
    if (el.tag === "style") {
      this.#css(el.text);
      return;
    }
    if (el.attribs.src !== undefined || el.text.length === 0) return;
    // A withheld module's script: the consent runtime runs its decoded text inline.
    if (el.attribs["data-caelo-deferred-script"] !== undefined) {
      if (el.attribs["data-caelo-encoding"] === "base64") {
        // Base64 hides the origin from staging's rewrite, so one hash holds there too.
        this.#hashes.add(inlineScriptHash(Buffer.from(el.text, "base64").toString("utf8")));
      } else {
        this.#noteInlineScript(el.text);
      }
      return;
    }
    const type = (el.attribs.type ?? "").trim().toLowerCase();
    if (EXECUTABLE_SCRIPT_TYPES.has(type)) this.#noteInlineScript(el.text);
  }

  /** What this scanner saw, as one page's facts (the scanner scanned one page). */
  pageFacts(): CspPageFacts {
    const o: Record<string, string[]> = {};
    for (const [kind, set] of this.#origins) o[kind] = [...set].sort();
    return {
      o,
      obj: [...this.#objects].sort(),
      h: [...this.#hashes].sort(),
      ob: [...this.#originBound],
      b: [...this.#blockers.values()].map((b) => ({ k: b.kind, d: b.detail })),
    };
  }

  /**
   * Take in one page's facts ({@link pageFacts}), as if this scanner had read
   * the page at `path`. A build merges every page's facts in path order, so
   * the capped lists are the same whichever pages it rendered.
   */
  mergePage(facts: CspPageFacts, path: string): void {
    for (const [kind, origins] of Object.entries(facts.o)) {
      for (const origin of origins) this.#note(kind as CspSourceKind, origin);
    }
    for (const origin of facts.obj) this.#objects.add(origin);
    for (const hash of facts.h) this.#hashes.add(hash);
    for (const body of facts.ob) this.#keepOriginBound(body);
    for (const b of facts.b) this.#blocker(b.k, b.d, path);
  }

  /**
   * Epic #1872 — what this scanner holds of the pages it took in
   * ({@link CspPartial}), to be merged with the partials of other pages
   * later. Plugins are not part of it: they are added to the build's
   * scanner once.
   */
  partial(): CspPartial {
    const o: Record<string, string[]> = {};
    for (const [kind, set] of [...this.#origins].sort(([a], [b]) => (a < b ? -1 : 1))) {
      o[kind] = [...set].sort();
    }
    return {
      o,
      obj: [...this.#objects].sort(),
      h: [...this.#hashes].sort(),
      ob: [...this.#originBound].sort(),
      b: [...this.#blockers]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, b]) => ({ k: b.kind, d: b.detail, n: b.count, p: [...b.pages] })),
    };
  }

  /**
   * Take in the pages another scanner took in ({@link partial}). The pages
   * of the two must be distinct: a page's blocker counts once.
   */
  mergePartial(partial: CspPartial): void {
    for (const [kind, origins] of Object.entries(partial.o)) {
      for (const origin of origins) this.#note(kind as CspSourceKind, origin);
    }
    for (const origin of partial.obj) this.#objects.add(origin);
    for (const hash of partial.h) this.#hashes.add(hash);
    for (const body of partial.ob) this.#keepOriginBound(body);
    for (const b of partial.b) {
      const entry = this.#blockerEntry(b.k, b.d);
      if (entry === null) continue;
      entry.count += b.n;
      entry.last = null;
      for (const page of b.p) keepSmallest(entry.pages, page, MAX_BLOCKER_PAGES);
    }
  }

  /** Take in what a plugin says its client code reaches. */
  addPlugin(slug: string, sources: PluginCspSources): void {
    const origins = new Set<string>();
    for (const kind of CSP_SOURCE_KINDS) {
      for (const origin of sources.origins?.[kind] ?? []) {
        this.#note(kind, origin);
        origins.add(origin);
      }
    }
    for (const body of sources.inlineScripts ?? []) this.#noteInlineScript(body);
    this.#plugins.push({
      slug,
      origins: [...origins].sort(),
      inlineScripts: sources.inlineScripts?.length ?? 0,
    });
  }

  /** What the build ships. */
  facts(): SiteCspFacts {
    const origins: SiteCspFacts["origins"] = {};
    for (const [kind, set] of this.#origins) origins[kind] = [...set].sort();
    return {
      origins,
      inlineScriptHashes: [...this.#hashes].sort(),
      objectOrigins: [...this.#objects].sort(),
      originBoundScripts: [...this.#originBound].sort(),
      // By kind and detail, each with its first pages by path: the same
      // whatever order the pages were taken in.
      blockers: [...this.#blockers]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, b]) => b)
        .filter((b) => b.count > 0)
        .map((b) => ({
          kind: b.kind,
          detail: b.detail,
          pages: [...b.pages],
          pageCount: b.count,
        })),
      plugins: this.#plugins,
    };
  }
}
