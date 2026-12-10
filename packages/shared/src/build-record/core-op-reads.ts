// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1878) — what a core operation a plugin's page output calls
 * reads, in the build record's keys.
 *
 * A plugin answers per-page render points (language links, content
 * variants, head entries, …), and some of them ask core for data while
 * they answer (`ctx.cms.call`). The host notes which operations they called
 * (`plugin-host` render-reads.ts); the Stage's planner needs to know what
 * data that answer could show. Each operation here names the catch-all
 * keys of everything it can read: a change to any of it reaches every page
 * the plugin answered for, so that Stage builds every page and names the
 * plugin. An operation not listed here can read anything: any change
 * builds every page. Until plugins say which pages their data reaches
 * (#1880), these are deliberately whole-kind keys.
 */

import { type ReadKey, readKey } from "./reads.js";

/** Catch-all keys the planner names when anything of the kind changed. */
export const CATCH_ALL = {
  /** Any page's face (faces.ts). */
  pages: "pages:*",
  /** Any page's link face: address, status, language, group. */
  targets: "targets:*",
  /** Any page's own rows: its placements, terms, SEO. */
  placements: "placements:*",
  instances: "instances:*",
  modules: "modules:*",
  templates: "templates:*",
  layouts: "layouts:*",
  lists: "lists:*",
  listTypes: "listTypes:*",
  pageTypes: "pageTypes:*",
  media: "media:*",
  /** The site defaults row (home page, language, base URL, …). */
  siteDefaults: "siteDefaults:*",
} as const;

/** What each core operation a plugin's page output may call can read. */
export const CORE_OP_READS: Readonly<Record<string, readonly ReadKey[]>> = {
  "pages.list_statuses": [CATCH_ALL.targets],
  "pages.resolve_public_urls": [CATCH_ALL.targets],
  "pages.list_shared_content": [
    CATCH_ALL.layouts,
    CATCH_ALL.modules,
    CATCH_ALL.instances,
    CATCH_ALL.placements,
  ],
  "site_defaults.get": [CATCH_ALL.siteDefaults],
  "lists.list": [CATCH_ALL.lists],
  "list_types.list": [CATCH_ALL.listTypes],
};

/**
 * #1880 — what a core read a render point declares (`renderOwnRows.<point>.core`)
 * reaches, page by page. The host checks every call against the declaration
 * and records these keys for the pages the call answered:
 *
 * - `pages` — the operation reads named pages: for each page `m` its input
 *   may name (the item itself, or each page of the item's group), the keys
 *   of `m` (its face: status, address, language, group, `noindex`, the
 *   canonical — `faces.ts` in the generator).
 * - `site` — the catch-all keys of what it reads, for every page that
 *   called the point.
 * - `scope` — list resolve's: the lists, contents and pages of the scope are
 *   what each page records itself as it renders them; these are the keys
 *   beyond them (the pages a content is placed on).
 */
export const RENDER_CORE_READS: Readonly<
  Record<
    string,
    {
      readonly pages?: (pageId: string) => readonly ReadKey[];
      readonly site?: readonly ReadKey[];
      readonly scope?: readonly ReadKey[];
    }
  >
> = {
  "pages.list_statuses": { pages: (id) => [readKey.entry(id)] },
  "pages.resolve_public_urls": { pages: (id) => [readKey.entry(id)] },
  "site_defaults.get": { site: [CATCH_ALL.siteDefaults] },
  "list_types.list": { site: [CATCH_ALL.listTypes], scope: [CATCH_ALL.listTypes] },
  // Its vocabularies name shared lists by slug.
  "page_types.list": { site: [CATCH_ALL.pageTypes, CATCH_ALL.lists] },
  "lists.list": { scope: [] },
  "modules.list": { scope: [] },
  "content_instances.list": { scope: [] },
  // Paths and pages a list entry names (whether its link has a version in a
  // language): any page's link face. A list-resolve call answers a batch,
  // not a page, so the paths one call read cannot be told apart per page;
  // the host hands it the pages' link faces only (id, path, status:
  // plugin-host render-gate.ts `coreAnswer`), so nothing else of them counts.
  "pages.list": { scope: [CATCH_ALL.targets] },
  // Which pages a content is placed on, and in which language: any page's
  // placements.
  "pages.list_shared_content": { scope: [CATCH_ALL.placements] },
};
