// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1293 — the query index gate's allowlist (docs/dev/query-index-gate.md).
 *
 * A finding is (op, relation, normalised filter) as analyze.ts prints it.
 * A rule matches by `table` (schema-qualified, `*` globs), optionally
 * narrowed by `op` (globs), the exact `filter` and the `kind`. Every rule
 * must match at least one finding of the run — a stale rule fails the gate,
 * so the list never outlives the code it describes.
 *
 * Each entry is a reasoned, permanent exemption — a singleton or fixed-size
 * table, a deliberate whole-table read, a maintenance scan, test-fixture SQL
 * run inside an adapter transaction. Pattern of `LICENSE_EXCEPTIONS` in
 * scripts/license-check.ts. Anything else gets an index.
 */

/** What an allowlist entry matches. */
export interface GateRule {
  /** Schema-qualified relation; `*` matches any run of characters. */
  readonly table: string;
  /** Operation / holder name; `*` globs. Omitted: any. */
  readonly op?: string;
  /** Exact normalised filter. Omitted: any. */
  readonly filter?: string;
  /** Omitted: both kinds. */
  readonly kind?: "filter" | "fk";
}

/** A permanent exemption and why the scan is fine. */
export interface AllowedRule extends GateRule {
  readonly reason: string;
}

/** Reason shared by the catalog-sized tables below. */
const FIXED_SIZE = (what: string) =>
  `${what} An index would not beat reading the few pages the table has, and every index costs each write.`;

/** Reason shared by test SQL that runs inside an adapter transaction (so it carries a tag). */
const FIXTURE = (what: string) =>
  `Test fixture SQL inside adapter.withAdminTransaction / withPublicTransaction (${what}); no operation runs this query.`;

export const ALLOWED: readonly AllowedRule[] = [
  {
    table: "public.ai_providers",
    op: "ai_providers.*",
    filter: "(is_active)",
    reason: FIXED_SIZE("One row per supported AI provider, four today."),
  },
  // #1853 — the same read of `ai_providers.get_mode`, inside the editor's
  // composed reads (they run its handler in their own transaction).
  {
    table: "public.ai_providers",
    op: "admin_shell.read",
    filter: "(is_active)",
    reason: FIXED_SIZE("One row per supported AI provider, four today."),
  },
  {
    table: "public.ai_providers",
    op: "editor.read_open",
    filter: "(is_active)",
    reason: FIXED_SIZE("One row per supported AI provider, four today."),
  },
  {
    table: "public.deploy_targets",
    reason: FIXED_SIZE("One row per environment (dev / staging / production)."),
  },
  {
    table: "public.site_defaults",
    op: "imports.*",
    filter: "((p.id = home_page_id) OR (p.id = pending_home_page_id))",
    reason: FIXED_SIZE(
      "site_defaults holds exactly one row (singleton table); the import lookups match a page against its home and pending home designations (#1497).",
    ),
  },
  {
    table: "public.genesis_drafts",
    reason: FIXED_SIZE(
      "The design-direction drafts of one Site Genesis run: a few variants per scope, replaced by the next run (#149).",
    ),
  },
  {
    table: "public.list_types",
    reason: FIXED_SIZE(
      "The list-type catalog: one row per kind of list (tens); list writes read the catalog whole to validate entries against it (#1107).",
    ),
  },
  {
    table: "public.page_types",
    reason: FIXED_SIZE("The page-type catalog: one row per page type (tens) (#1107)."),
  },
  {
    table: "public.layouts",
    reason: FIXED_SIZE("A site has a handful of layouts (site chrome)."),
  },
  {
    table: "public.layout_modules",
    reason: FIXED_SIZE(
      "The chrome placements of a site's handful of layouts; #1291 left layout_modules.module_id unindexed because modules are never hard-deleted.",
    ),
  },
  {
    table: "public.templates",
    reason: FIXED_SIZE("A site has a handful of templates."),
  },
  {
    table: "public.platform_update_requests",
    reason: FIXED_SIZE("One row per Caelo release install attempt: tens per year (#696)."),
  },
  {
    table: "public.plugins",
    reason: FIXED_SIZE("One row per installed plugin."),
  },
  {
    table: "public.plugin_installation_versions",
    reason: FIXED_SIZE("One row per submitted plugin version."),
  },
  {
    table: "public.published_projection_sections",
    reason:
      "cms_public side of the projection: one row per published section (tens); the publisher replaces the plugin sections wholesale.",
  },
  {
    table: "public.plugin_data_stale_pages",
    op: "deploy.finish_rollback",
    reason:
      "A rollback resets the bake mark of every stale page (#1155): a whole-table update by design, run once per rollback.",
  },
  {
    table: "public.font_assets",
    op: "fonts.find",
    reason:
      "Substring search over the family names of the site's acquired fonts (a few dozen): position(lower(q) in lower(family)) matches anywhere in the name, which no b-tree serves, and a trigram index cannot become an index condition under RLS (#1297). Operator/AI search, not a per-request path.",
  },
  {
    table: "plugin_*.*",
    op: "plugin_storage.list",
    filter:
      "(caelo_deleted_at IS NULL) AND (caelo_chat_branch_id IS NULL) AND (id <> ALL (?)) AND ((caelo_import_id IS NULL) OR EXISTS(SubPlan ?))",
    reason:
      "A plugin's unfiltered private list on a branch: every live row minus the rows the branch overlays (private-storage.ts privateListSql), with the import rule every read of a format-2 table applies (importedRowShownSql, epic #1893). A whole-table read the plugin asked for; the exclusion selects nearly every row.",
  },
  ...[
    "(caelo_deleted_at IS NULL) AND (caelo_chat_branch_id IS NULL) AND ((caelo_import_id IS NULL) OR EXISTS(SubPlan ?))",
    "(caelo_deleted_at IS NULL) AND (caelo_chat_branch_id IS NULL) AND ((caelo_import_id IS NULL) OR (ANY (caelo_import_id = (hashed SubPlan ?).col1)))",
  ].map((filter) => ({
    table: "plugin_*.*",
    op: "plugin_storage.list",
    filter,
    reason:
      "A plugin's unfiltered private list on the main line: every live row of a table the plugin reads whole (a settings row, the locales, a report), with the import rule every read of a format-2 table applies (importedRowShownSql, epic #1893). The plugin asked for the whole table; a filtered list names its columns and is served by the table's declared indexes.",
  })),
  ...["deploy.start_trigger", "withAdminTransaction"].map((op) => ({
    table: "plugin_*.*",
    op,
    filter:
      "(caelo_deleted_at IS NULL) AND (caelo_chat_branch_id IS NULL) AND ((caelo_import_id IS NULL) OR (ANY (caelo_import_id = (hashed SubPlan ?).col1)))",
    reason:
      "The release freeze reads every live row of a plugin's publish-release table (migrations public-projection.ts, epic #1893): a whole-table read by design, once per Stage or production build (deploy.start_trigger) and in the tests that freeze a release directly.",
  })),
  ...[
    "(public_user_id ~* ?)",
    "((public_user_id)~* ?)",
    "(lower(btrim(NORMALIZE(email, NFC))) ~ ?) AND (char_length(lower(btrim(NORMALIZE(email, NFC)))) <= ?)",
  ].map((filter) => ({
    table: "plugin_*.*",
    op: "plugin_tables.block_legacy_move",
    filter,
    reason:
      "The one-time move of a format-1 visitor-login or double-opt-in table into its format-2 table (tables/block-legacy.ts): every old row is read once, checked and copied, then the old table goes. Runs at the first load of the new version, never again.",
  })),
  {
    table: "plugin_*.*",
    op: "plugin_tables.publish_now_outside_ids",
    filter: "(NOT caelo_pending)",
    reason:
      "The publish-now consumer's rebuild (tables/publish-now.ts): after a lost journal cursor it walks every outside row of a both table once, by id, to delete those the admin no longer holds. A whole-table walk by design, only on a rebuild.",
  },
  {
    table: "public.audit_events",
    op: "withAdminTransaction",
    filter: "(operation = ?)",
    reason: FIXTURE("assertions read audit rows by operation"),
  },
  {
    table: "public.audit_events",
    op: "rollback.count_mine",
    reason: FIXTURE("rollback.integration.test.ts's own test operation counts audit rows"),
  },
  // #1853 — `list_content_instances`' filter matches the module by a
  // substring of its slug; the matching modules are looked up first, then
  // their instances are read off the module index in the list's order.
  {
    table: "public.modules",
    op: "content_instances.list",
    reason: FIXED_SIZE(
      "A site's module catalogue (tens to a few hundred rows; html, css and js are stored out of line), matched by a substring of the slug, which no btree serves.",
    ),
  },
  {
    table: "public.modules",
    op: "withAdminTransaction",
    reason: FIXTURE("tests rewrite and delete their modules by slug or display name"),
  },
  // The media library's search (`media.list` with a query, find_media).
  // Planned as a walk of media_assets_recent_idx (advisory) or as a bitmap
  // read of a partial live-row index (gated), depending on the statistics
  // the shard's earlier files left; the entry covers both (#1966).
  {
    table: "public.media_assets",
    op: "media.list",
    filter: "(deleted_at IS NULL) AND ((alt ~~* ?) OR (original_name ~~* ?))",
    reason:
      "A substring search of the live media rows (migration 0476, #1297): ILIKE is not leakproof, so under the forced row security no index can serve it (a trigram index never drives it, and migrations/src/rls-planner.integration.test.ts refuses one). The search reads every live media row by design.",
  },
  {
    table: "public.theme_snapshots",
    op: "withAdminTransaction",
    reason: FIXTURE("a LIKE over the snapshot state"),
  },
  // #1882 (migration 1110); since #1853 planned as a Bitmap Heap Scan over
  // the partial shared-first index (migration 1172) with no Index Cond: the
  // same whole read, the same filter (analyze.ts reads both shapes).
  {
    table: "public.content_instances",
    op: "themes.rebuild_content_font_texts",
    filter: '(deleted_at IS NULL) AND (("values")~* ?)',
    reason:
      "The repair path of the derived content_font_texts (#1882, migration 1110): a maintenance op that re-derives every instance's font text from the whole table by purpose, run by hand when the triggers drifted, never on a request.",
  },
  {
    table: "public.content_instances",
    op: "withAdminTransaction",
    filter: '(deleted_at IS NULL) AND (("values")~* ?)',
    reason: FIXTURE(
      "content-font-texts.integration.test.ts compares the derived content_font_texts with its rebuild (contentFontTextsDrift)",
    ),
  },
  {
    table: "plugin_ix*.*",
    op: "withAdminTransaction",
    reason: FIXTURE(
      "plugin-indexes-shipped.integration.test.ts (#1292) EXPLAINs reads on its ix<n> copies of the shipped plugins, whose format-2 tables live in cms_admin",
    ),
  },
];
