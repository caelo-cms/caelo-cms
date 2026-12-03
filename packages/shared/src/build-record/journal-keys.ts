// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — what each journaled change means to a Stage.
 *
 * The Stage's change consumer reads the main line of the change journal
 * and keeps the keys its rows name (`stage_changed_keys`); the planner joins
 * them with the build record (`reads.ts`). Every journal kind is classified
 * here, and `journal-keys.test.ts` fails on a kind without a class, so a
 * new journaled table cannot silently escape the Stage:
 *
 * - `page` — a page dependency: the change names keys ({@link changeKeys}).
 * - `siteKey` — rendered into every page or into the build as a whole (the
 *   theme, fonts, the rendered settings): the site key, a hash the build
 *   takes over these inputs every time, decides. A changed site key builds
 *   every page, so these rows name nothing.
 * - `fullBuild` — rendered in a way the record cannot follow (a plugin's
 *   activation, version or permissions): the change builds every page and
 *   names its cause.
 * - `plugin` — a plugin's own data: it reaches a page only through the
 *   plugin's render points, so the key names the table and the planner asks
 *   whether the last build's render points read it.
 * - `siteFiles` — only the site-wide files (redirects, static files): they
 *   are written again at every Stage from their tables.
 * - `none` — not rendered, with the reason.
 */

import type { JournalKind } from "../change-journal.js";
import { JOURNALED_TABLES } from "../change-journal.js";
import { CATCH_ALL } from "./core-op-reads.js";
import { type ReadKey, readKey } from "./reads.js";

/** How a Stage treats a journaled kind (see the file header). */
export type StageClass =
  | { readonly class: "page" }
  | { readonly class: "siteKey"; readonly why: string }
  | { readonly class: "fullBuild"; readonly cause: string }
  | { readonly class: "plugin" }
  | { readonly class: "siteFiles"; readonly why: string }
  | { readonly class: "none"; readonly why: string };

const page = { class: "page" } as const;

/** The class of every journal kind. A `Record` over the kinds: a new kind fails to compile here. */
export const STAGE_CLASSES: Readonly<Record<JournalKind, StageClass>> = {
  page,
  page_terms: page,
  page_seo: page,
  page_layout: page,
  page_module_content: page,
  module: page,
  template: page,
  template_blocks: page,
  layout: page,
  layout_blocks: page,
  layout_module: page,
  content_instance: page,
  list: page,
  list_type: page,
  page_type: page,
  media: page,
  media_variant: page,
  media_crop: page,
  theme: { class: "siteKey", why: "the active theme's tokens and assets render into every page" },
  font: { class: "siteKey", why: "the resolved font set renders into every page" },
  // The rendered site defaults (base URL, language, home and 404 page,
  // Organization JSON-LD, title template, feed and sitemap switches) are in
  // the site key; the row's key is for plugins that read it whole.
  site_defaults: page,
  site_settings: {
    class: "siteKey",
    why: "the security headers render into the build's headers file; the other columns are gateway settings",
  },
  plugin: {
    class: "fullBuild",
    cause: "a plugin was activated, switched off, updated or its release approved",
  },
  plugin_installation: {
    class: "fullBuild",
    cause: "a plugin's installed version changed",
  },
  plugin_grant: {
    class: "fullBuild",
    cause: "a plugin's permissions changed, which decides what of it runs",
  },
  plugin_file: { class: "plugin" },
  plugin_row: { class: "plugin" },
  plugin_storage: { class: "plugin" },
  redirect: { class: "siteFiles", why: "the redirect files are written from the table" },
  pending_redirect: {
    class: "siteFiles",
    why: "a pending redirect change goes live with Publish live, never into a page",
  },
  static_file: { class: "siteFiles", why: "static files are written from the table" },
  domain: { class: "none", why: "domains configure hosting, not page content" },
  site_memory: { class: "none", why: "the AI's site memory never renders" },
  skill: { class: "none", why: "skills never render" },
  snapshot: {
    class: "none",
    why: "snapshot headers record history; the live rows a Stage changes are journaled themselves",
  },
};

/** One journal row, as far as the Stage reads it. */
export interface StageJournalChange {
  readonly table: string;
  readonly kind: string;
  readonly rowId: string;
  readonly parentId: string | null;
  readonly pluginId: string | null;
}

/** The plugin data key of a change: the plugin and the table it wrote. */
export function pluginTableKey(pluginId: string, table: string): ReadKey {
  return `pluginTable:${pluginId}/${table}`;
}

/** What a journaled change means to the next Stage: the keys it names, or a full build. */
export type StageChangeMeaning =
  | { readonly keys: readonly ReadKey[] }
  | { readonly fullBuild: string };

const NOTHING: StageChangeMeaning = { keys: [] };

/**
 * The meaning of one main-line journal row (see the file header). A
 * snapshot table's row names nothing: the build reads live rows, and the
 * change that reaches them (a Stage merge, a live write) is journaled on
 * the live table.
 */
export function changeKeys(change: StageJournalChange): StageChangeMeaning {
  const spec = JOURNALED_TABLES[change.table];
  if (spec?.mode === "snapshot" || spec?.mode === "header") return NOTHING;
  const cls = STAGE_CLASSES[change.kind as JournalKind];
  if (cls === undefined) {
    // A kind this release does not know (a newer image wrote it): the
    // record cannot follow it, so everything is built again.
    return { fullBuild: `a change of an unknown kind (${change.kind})` };
  }
  switch (cls.class) {
    case "siteKey":
    case "siteFiles":
    case "none":
      return NOTHING;
    case "fullBuild":
      return { fullBuild: cls.cause };
    case "plugin": {
      if (change.pluginId === null)
        return { fullBuild: `plugin data without its plugin (${change.table})` };
      // plugin_row is keyed on its row, its table is the parent.
      const table =
        change.kind === "plugin_row"
          ? (change.parentId ?? "*")
          : change.kind === "plugin_file"
            ? "caelo_private_files"
            : (change.table.split(".")[1] ?? change.table);
      return { keys: [pluginTableKey(change.pluginId, table)] };
    }
    case "page":
      return { keys: pageKeys(change) };
  }
}

function pageKeys(c: StageJournalChange): ReadKey[] {
  switch (c.kind as JournalKind) {
    case "page":
    case "page_terms":
    case "page_seo":
    case "page_layout":
      return [readKey.page(c.rowId)];
    case "page_module_content":
      return c.parentId === null ? [] : [readKey.page(c.parentId)];
    case "module":
      return [readKey.module(c.rowId)];
    case "template":
    case "template_blocks":
      return [readKey.template(c.rowId)];
    case "layout":
    case "layout_blocks":
    case "layout_module":
      return [readKey.layout(c.rowId)];
    case "content_instance":
      return [readKey.instance(c.rowId)];
    case "list":
      // The list's slug and type keys (`listSlug:`, `listsOfType:`) are
      // added by the planner from the list as it is now.
      return [readKey.list(c.rowId), "lists:*"];
    case "list_type":
      return [readKey.listType(c.rowId), "listTypes:*"];
    case "page_type":
      return [readKey.pageType(c.rowId), readKey.pageTypes()];
    case "media":
    case "media_variant":
      return [readKey.media(c.rowId), "media:*"];
    case "media_crop":
      return c.parentId === null ? ["media:*"] : [readKey.media(c.parentId), "media:*"];
    case "site_defaults":
      return [CATCH_ALL.siteDefaults];
    default:
      return [];
  }
}
