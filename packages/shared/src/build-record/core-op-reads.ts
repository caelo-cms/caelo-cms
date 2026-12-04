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

import type { ReadKey } from "./reads.js";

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
