// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — what one page's render read: the vocabulary
 * of the build record (`docs/dev/build-record.md`).
 *
 * A Stage builds only the pages a change can reach. It learns which pages
 * that is from a record of what every page's last build read, joined with
 * what changed since (the change journal, and the "faces" every page shows
 * to other pages). This file is the record's vocabulary and the collector
 * the composer fills while it renders: the list resolver, the link
 * resolver, the nested-module resolver and the chrome cache report into a
 * {@link RenderReads}, so the record says exactly what the composer read,
 * in the composer's own words. There is no second definition of "what a
 * page shows" to keep in step with the renderer.
 *
 * Three kinds of reads:
 *
 * - **keys** — an entity or a set the render read by name: `module:<id>`,
 *   `instance:<id>`, `list:<id>`, `entry:<pageId>` (another page's face:
 *   its title, path, dates, … see `faces.ts`), `group:<id>` (who is in a
 *   language group), `plugin:<slug>` (a plugin's per-page answer). A change
 *   that names a key reaches every page whose record holds it.
 * - **page sets** — a scan over the site's pages with a filter (a page
 *   query, children, siblings, term pages, the pages naming a page). A page
 *   whose face changed reaches the reader when it matches the filter before
 *   or after the change (`page-set.ts`); ordering and limits are left out,
 *   which can only add pages to a plan, never drop one.
 * - **the clock** — the render showed the run's own start time
 *   (`publishAt`), so it is built again at every Stage: a news sitemap
 *   entry (its window), and since #1954 only a page that is dated with the
 *   run's start because nothing of its own dates its change (edited while
 *   the build ran, or a live page whose row did not move since it went
 *   live); any other page that differs from what is live shows its last
 *   content change (`notLiveDate`).
 */

import type { PageSetPredicate } from "./page-set.js";
import { pageSetKey } from "./page-set.js";

/** A dependency key of the build record (see the file header). */
export type ReadKey = string;

/** The key builders: one spelling of every key, used by the collector and the planner alike. */
export const readKey = {
  /** The page's own rows: its row, SEO, terms, placements and placement content. */
  page: (id: string): ReadKey => `page:${id}`,
  module: (id: string): ReadKey => `module:${id}`,
  instance: (id: string): ReadKey => `instance:${id}`,
  template: (id: string): ReadKey => `template:${id}`,
  layout: (id: string): ReadKey => `layout:${id}`,
  list: (id: string): ReadKey => `list:${id}`,
  /** A lookup of lists by slug (a vocabulary named in a template): a list taking that slug reaches it. */
  listSlug: (slug: string): ReadKey => `listSlug:${slug}`,
  /** A scan of every list of a type (the site texts): a list of that type reaches it. */
  listsOfType: (typeSlug: string): ReadKey => `listsOfType:${typeSlug}`,
  listType: (id: string): ReadKey => `listType:${id}`,
  /** A list type looked up by slug that did not exist: a type taking that slug reaches it. */
  listTypeSlug: (slug: string): ReadKey => `listTypeSlug:${slug}`,
  pageType: (id: string): ReadKey => `pageType:${id}`,
  /** A page type looked up by slug that did not exist. */
  pageTypeSlug: (slug: string): ReadKey => `pageTypeSlug:${slug}`,
  /** Every page type at once (the property index): any page type change reaches it. */
  pageTypes: (): ReadKey => "pageTypes:*",
  media: (id: string): ReadKey => `media:${id}`,
  /** A media file named by its slug in the page's HTML: an asset taking that slug reaches it. */
  mediaSlug: (slug: string): ReadKey => `mediaSlug:${slug}`,
  /** Another page's face (faces.ts): its title, path, dates, terms, language, … */
  entry: (pageId: string): ReadKey => `entry:${pageId}`,
  /**
   * A link to another page: only what a link renders of it (its address,
   * whether it is published, its language and group), so a page edit that
   * leaves those alone reaches the pages that show it, not every page that
   * links to it.
   */
  target: (pageId: string): ReadKey => `target:${pageId}`,
  /** The members of a language group (`link-resolve`): a page joining or leaving it reaches the reader. */
  group: (groupId: string): ReadKey => `group:${groupId}`,
  /** A literal site path the page links to: the page served there now. */
  path: (path: string): ReadKey => `path:${path}`,
  /** A plugin's per-page answer (list source, variant, structured data, …): its data. */
  plugin: (slug: string): ReadKey => `plugin:${slug}`,
  /**
   * Epic #1893 — the page shows a plugin's declared source
   * (`listSources[].from`, read by core, docs/plugin-page-data.md). A change
   * of the source's rows whose key the Stage cannot name (a row deleted for
   * good, a changed key column), any change of a site-keyed source, and an
   * import of the plugin that the Stage stamped or stamped undone reach every
   * page that shows the source.
   */
  pluginSource: (pluginId: string, source: string): ReadKey => `pluginSource:${pluginId}/${source}`,
  /**
   * Epic #1893 — the rows of a declared source the page read by its key:
   * the rows naming the page (`page`, also how a group source finds the
   * page's group) or the rows of the page's language group (`group`). A
   * changed row names the key values it holds, so it reaches only the pages
   * that show it (#1880).
   */
  pluginSourceKey: (
    pluginId: string,
    source: string,
    kind: "page" | "group",
    value: string,
  ): ReadKey => `pluginSourceKey:${pluginId}/${source}/${kind}:${value}`,
  /**
   * #1880 — a code render point read the plugin's rows of `table` whose
   * `column` holds `value` (the page, its group, its language, a fixed
   * key): a changed row names the values its key columns hold now, so it
   * reaches only the pages that read them.
   */
  pluginRow: (pluginId: string, table: string, column: string, value: string): ReadKey =>
    `pluginRow:${pluginId}/${table}/${column}=${value}`,
  /** #1880 — the rows of `table` whose `column` starts with `prefix` (a family of settings). */
  pluginRowPrefix: (pluginId: string, table: string, column: string, prefix: string): ReadKey =>
    `pluginRow:${pluginId}/${table}/${column}^${prefix}`,
  /**
   * #1880 — the rows of `table` whose `column` holds a list address of
   * `unit` (`list/<id>`, `instance/<id>`, `page/<id>`, `source/<name>`):
   * a list's translations follow the list.
   */
  pluginRowUnit: (pluginId: string, table: string, column: string, unit: string): ReadKey =>
    `pluginRow:${pluginId}/${table}/${column}@${unit}`,
  /**
   * #1880 — the page read rows of `table` by a key: a change whose earlier
   * key the row cannot show (a row deleted for good, a changed key column)
   * reaches every such reader. A table read whole is `pluginTable:` (any
   * change reaches it).
   */
  pluginReaders: (pluginId: string, table: string): ReadKey => `pluginReaders:${pluginId}/${table}`,
  /**
   * #1880 — the page shows a plugin's code list source (`{{#name}}`): the
   * source point's reads count for the page only then.
   */
  listSource: (name: string): ReadKey => `listSource:${name}`,
  /**
   * #1880 — the page shows the local list of a content instance in a
   * language (`instance/<id>`): a list-resolve plugin's reads of that
   * content's translations count for it.
   */
  overlayUnit: (unit: string): ReadKey => `overlayUnit:${unit}`,
} as const;

/**
 * #1880 — the unit a list address names (`list/<id>`, `instance/<id>`,
 * `page/<id>`, `source/<name>`), or null when it is no list address. The
 * list overlay's addresses (`docs/lists.md`): `list/<id>/item/<item>/<field>`,
 * `instance/<id>/<field>/item/<item>/<field>`, `page/<id>/props/<prop>`,
 * `source/<name>/item/<item>/<field>`.
 */
export function listAddressUnit(address: string): string | null {
  const m = /^(list|instance|page|source)\/([^/]+)(?:\/|$)/.exec(address);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Where a render reports what it read. Every collector method is cheap and synchronous. */
export interface RenderReadSink {
  /** The render read `key`. */
  key(key: ReadKey): void;
  /** The render scanned the site's pages with `predicate`. */
  pageSet(predicate: PageSetPredicate): void;
  /** The render showed the run's start time (`publishAt`). */
  clock(): void;
}

/**
 * The reads of one page's render. Chrome renders kept across pages
 * (`chrome-renders.ts`) capture their reads with {@link teeInto} and hand
 * them to every page that reuses the render ({@link absorb}), so a kept
 * render leaves the same record as one rendered for the page.
 */
export class RenderReads implements RenderReadSink {
  readonly #keys = new Set<ReadKey>();
  readonly #sets = new Map<string, PageSetPredicate>();
  #clock = false;
  readonly #tees: RenderReads[] = [];

  key(key: ReadKey): void {
    this.#keys.add(key);
    for (const t of this.#tees) t.key(key);
  }

  pageSet(predicate: PageSetPredicate): void {
    const k = pageSetKey(predicate);
    if (!this.#sets.has(k)) this.#sets.set(k, predicate);
    for (const t of this.#tees) t.pageSet(predicate);
  }

  clock(): void {
    this.#clock = true;
    for (const t of this.#tees) t.clock();
  }

  /**
   * Run `fn` while every read also reaches `capture` — the chrome cache's
   * way to learn what one render read. Synchronous on purpose: the
   * template engine is, so no other render can interleave.
   */
  teeInto<T>(capture: RenderReads, fn: () => T): T {
    this.#tees.push(capture);
    try {
      return fn();
    } finally {
      this.#tees.splice(this.#tees.lastIndexOf(capture), 1);
    }
  }

  /** Take every read of `other` (a kept chrome render's) as this render's own. */
  absorb(other: RenderReads): void {
    for (const k of other.#keys) this.key(k);
    for (const p of other.#sets.values()) this.pageSet(p);
    if (other.#clock) this.clock();
  }

  /** Whether the render read `key`. */
  has(key: ReadKey): boolean {
    return this.#keys.has(key);
  }

  /** The keys, sorted (the record stores them sorted, so two builds compare equal). */
  keys(): ReadKey[] {
    return [...this.#keys].sort();
  }

  /** The page sets, in a stable order. */
  pageSets(): PageSetPredicate[] {
    return [...this.#sets.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, p]) => p);
  }

  /** Whether the render showed the run's start time. */
  readsClock(): boolean {
    return this.#clock;
  }
}

/** A sink that drops everything: renders outside a build (the editor preview) pass none. */
export const NO_READS: RenderReadSink = {
  key() {},
  pageSet() {},
  clock() {},
};
