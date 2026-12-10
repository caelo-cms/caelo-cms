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
 * - `plugin` — a plugin's own data: it reaches a page through the plugin's
 *   render points, so the key names the table and the planner asks whether
 *   the last build's render points read it, and through the plugin's
 *   declared sources, whose readers the Stage's drain names by the changed
 *   rows' keys (epic #1893).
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
  media_crop: {
    class: "none",
    why: "no render reads a crop (the generator never reads media_crops): the renditions a crop asks for are media_variant rows, journaled and followed themselves",
  },
  theme: { class: "siteKey", why: "the active theme's tokens and assets render into every page" },
  font: { class: "siteKey", why: "the resolved font set renders into every page" },
  // The rendered site defaults (base URL, language, home and 404 page,
  // Organization JSON-LD, title template, feed and sitemap switches) are in
  // the site key; the row's key is for plugins that read it whole.
  site_defaults: page,
  site_settings: {
    class: "siteFiles",
    why: "the security headers go into the build's headers file, which every Stage writes from the table; no page renders the row, and its other columns are gateway settings",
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
  domain: {
    class: "none",
    why: "domains configure hosting, not page content; the content feed's hosts are in the site key",
  },
  site_memory: { class: "none", why: "the AI's site memory never renders" },
  skill: { class: "none", why: "skills never render" },
  snapshot: {
    class: "none",
    why: "snapshot headers record history; the live rows a Stage changes are journaled themselves",
  },
};

/**
 * Review of #1927, decision A — a `page` kind is followed page by page only
 * where that is proven; a change of any other kind builds every page and
 * names the kind. A kind is precise when every path that reads it during a
 * render records a key, and an oracle mutation test proves it: a page that
 * reads the kind, changed, builds to the same bytes and record as a build of
 * every page (incremental-stage*.integration.test.ts). Each precise kind
 * names those tests; `journal-keys.test.ts` fails on a name no test has,
 * and each named test checks that its mutation wrote the kind. A stale page
 * would ship to Publish live; a full build only costs time, so precision
 * grows kind by kind, each with its proof.
 */
export const PRECISE_KINDS: Readonly<Partial<Record<JournalKind, readonly string[]>>> = {
  page: [
    "a page's short title: the page, the trails that show it and its overview",
    "a page's address: every page that links to it",
    "a new child page: the overview, the latest news and the new page",
    "an unpublished and a deleted page: their files go, their readers follow",
    "the author's short title, which the article's HTML does not show: the article is built again",
  ],
  page_seo: ["a page's meta description: that page and the pages that show it"],
  page_layout: ["one page's content: that page only"],
  module: ["one page's content: that page only", "the header module's markup: every page"],
  content_instance: ["one page's content: that page only"],
  list: [
    "the shared menu: every page with the header",
    "a vocabulary term's name, which only the page's JSON-LD shows: that page is built again",
    "a vocabulary's slug, which only the page-output observers are told: the tagged page is built again",
  ],
  // #1960 — incremental-stage-media.integration.test.ts, each with its
  // negative control (the media keys taken away: the pages stay as they
  // were, and the Stage differs from a build of every page).
  media: [
    "an upload no page shows: no page is built",
    "an image's alt text, which two pages show: those two pages only",
    "a page's share image deleted: that page only",
    "an image crossing the CDN copy threshold: no page is built, the manifest copies it",
  ],
  media_variant: [
    "an upload no page shows: no page is built",
    "a new rendition of an image: the page that shows it only",
  ],
};

/**
 * #1880 — how a plugin's render point reads a table, as its declaration
 * says (`renderOwnRows.<point>`): by the page (`byItem` key), by its group
 * (`byItem` group), by its language (`byLanguage`), by fixed keys or a key
 * prefix (`byValue`), whole (`tables`, `distinct`, and `byKey`: values the
 * call finds itself, which depend on every page of the call, so a page
 * records the table whole), or by list address (`byKey` with `as:
 * "address"`, list resolve).
 */
export type RenderReadKind =
  | "page"
  | "group"
  | "language"
  | "value"
  | "prefix"
  | "table"
  | "address";

/**
 * #1880 — the render-read kinds a Stage follows row by row, each with the
 * plugin-oracle test that proves it (incremental-stage-plugins:
 * `preciseRead(name, kind, …)`): its change writes a table read that way,
 * its Stage builds exactly the pages the kind claims and equals a build of
 * every page, and with the kind's mapping switched off the same change
 * reaches none of them and the Stage differs (the negative control). A
 * changed row of a table some point reads by a kind without proof builds
 * every page and names the kind, as an unproven journal kind does
 * ({@link PRECISE_KINDS}; plugin-host `renderReadChangeKeys` takes the
 * proofs as an argument, so that branch is tested too).
 */
export const PRECISE_RENDER_READS: Readonly<Record<RenderReadKind, readonly string[]>> = {
  page: ["a page's own row: that page only"],
  group: ["a row joins a page group: the group's pages only"],
  language: ["a language's own header: that language's pages"],
  value: ["a row of a fixed key: the pages that read it"],
  prefix: ["a row of a key prefix: the pages that read the prefix"],
  table: ["a row of a table read whole: the pages that read the table"],
  address: ["a content's local list entry translated into German: the pages that show the content"],
};

/** What the cause names for a kind the Stage does not follow page by page. */
const KIND_NAMES: Readonly<Partial<Record<JournalKind, string>>> = {
  page_terms: "a page's terms",
  page_module_content: "a placement's own content",
  template: "a template",
  template_blocks: "a template's blocks",
  layout: "a layout",
  layout_blocks: "a layout's blocks",
  layout_module: "a layout's modules",
  list_type: "a list type",
  page_type: "a page type",
  site_defaults: "a site setting",
};

/** One journal row, as far as the Stage reads it. */
export interface StageJournalChange {
  readonly table: string;
  readonly kind: string;
  readonly rowId: string;
  readonly parentId: string | null;
  readonly pluginId: string | null;
  /** The journal row's operation (`insert`, `update`, …); absent: unknown. */
  readonly op?: string;
  /** An update's changed columns; null or absent: unknown (every column). */
  readonly changedColumns?: readonly string[] | null;
}

/**
 * Columns of a kind that no page renders, with the reason: an update that
 * changed only these (and `updated_at`, which the journal never counts)
 * names no key. Only for columns whose every reader is rebuilt at every
 * Stage anyway.
 */
export const UNRENDERED_COLUMNS: Readonly<
  Partial<Record<JournalKind, { readonly columns: readonly string[]; readonly why: string }>>
> = {
  media: {
    columns: ["usage_count", "last_used_at"],
    why: "a media item's use counter and last use: their only reader in a build is the CDN copy manifest, which every Stage writes anew from the table (media-pass.ts); no page shows them",
  },
};

/** Whether `change` is an update of a kind's unrendered columns only. */
export function changesUnrenderedColumnsOnly(change: StageJournalChange): boolean {
  const unrendered = UNRENDERED_COLUMNS[change.kind as JournalKind];
  if (unrendered === undefined || change.op !== "update") return false;
  const cols = change.changedColumns;
  if (cols == null || cols.length === 0) return false;
  return cols.every((c) => unrendered.columns.includes(c) || c === "updated_at");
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
  if (changesUnrenderedColumnsOnly(change)) return NOTHING;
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
      // Epic #1893 — the pages that show a declared source over the table
      // follow its rows by their keys: the Stage's drain reads the changed
      // rows' key values (plugin-host `declaredSourceChangeKeys`).
      return { keys: [pluginTableKey(change.pluginId, table)] };
    }
    case "page":
      if (PRECISE_KINDS[change.kind as JournalKind] === undefined)
        return {
          fullBuild: `${KIND_NAMES[change.kind as JournalKind] ?? change.kind} changed, which a Stage does not yet follow page by page`,
        };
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
      // A variant row is journaled under its asset's id (change-journal.ts).
      // The asset's slug as it is now joins in the planner (`expandKey`): a
      // page that named the slug before the asset existed recorded only
      // `mediaSlug:`.
      return [readKey.media(c.rowId), "media:*"];
    case "site_defaults":
      return [CATCH_ALL.siteDefaults];
    default:
      return [];
  }
}
