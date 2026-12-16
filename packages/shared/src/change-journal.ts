// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the change journal's registry: which `cms_admin` tables
 * write journal rows, under which kind, and why every other table does not.
 * The contract is `docs/dev/state-and-changes.md`.
 *
 * The journal (`entity_changes`, migration 0430) is written by generic row
 * triggers that migrations attach with `caelo_journal_attach(...)`. This
 * file is the readable copy of that set, and the CI test
 * `change-journal-registry.integration.test.ts` holds both in step: every
 * `cms_admin` table must be either journaled here with the exact trigger
 * arguments the database carries, or exempt here with a written reason. A
 * new table that is neither fails CI, so no table can silently fall
 * outside the journal.
 *
 * Plugin storage tables (`plugin_<slug>.*`) are not listed: the host
 * attaches the trigger when it provisions a plugin's schema, under the kind
 * `plugin_storage` keyed on the plugin's id (never on its reusable slug), so
 * a new plugin or domain needs no journal migration.
 */

/** Every kind a journal row can carry. A consumer names the kinds it reads. */
export const JOURNAL_KINDS = [
  "page",
  "page_terms",
  "page_seo",
  "page_layout",
  "page_module_content",
  "module",
  "template",
  "template_blocks",
  "layout",
  "layout_blocks",
  "layout_module",
  "content_instance",
  "list",
  "list_type",
  "page_type",
  "theme",
  "media",
  "media_variant",
  "media_crop",
  "font",
  "redirect",
  "pending_redirect",
  "static_file",
  "domain",
  "site_defaults",
  "site_settings",
  "site_memory",
  "skill",
  "plugin",
  "plugin_installation",
  "plugin_grant",
  "plugin_file",
  "plugin_row",
  "plugin_storage",
  "snapshot",
] as const;

/** One kind of the journal (`entity_changes.kind`). */
export type JournalKind = (typeof JOURNAL_KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set(JOURNAL_KINDS);

/** Is `value` a journal kind? */
export function isJournalKind(value: string): value is JournalKind {
  return KIND_SET.has(value);
}

/**
 * How a journaled table's rows map to journal rows (the trigger's
 * arguments, `caelo_journal_attach` in migration 0430):
 *
 * - `row` — a live entity table. The journal row carries the entity id
 *   (`key`), the row's own branch when the table has one (`branch`), and
 *   the chat from the writing transaction's attribution settings.
 * - `snapshot` — an entity snapshot table. Branch, chat and snapshot id
 *   come from the snapshot's `site_snapshots` header, and an inserted
 *   snapshot records the snapshot it replaces on the same line
 *   (`prev_snapshot_id`), so a consumer can diff the two states.
 * - `header` — `site_snapshots` itself: Stage (`staged_at`), undo
 *   (`undone_at`) and lock takeover (`chat_branch_id`) are UPDATEs of it.
 */
export type JournalMode = "row" | "snapshot" | "header";

/** One journaled table, exactly as its trigger is attached. */
export interface JournaledTable {
  readonly kind: JournalKind;
  readonly mode: JournalMode;
  /** The column that holds the entity id (`entity_changes.row_id`). */
  readonly key: string;
  /** The primary-key columns an UPDATE's old and new rows are paired on. */
  readonly pair: readonly string[];
  /** A column naming the entity this row belongs to (`entity_changes.parent_id`). */
  readonly parent?: string;
  /** The row's own branch column (`row` mode only). */
  readonly branch?: string;
  /** The column holding the owning plugin's id. */
  readonly plugin?: string;
}

const row = (
  kind: JournalKind,
  key: string,
  pair: readonly string[],
  extra: Partial<Pick<JournaledTable, "parent" | "branch" | "plugin">> = {},
): JournaledTable => ({ kind, mode: "row", key, pair, ...extra });

const snapshot = (
  kind: JournalKind,
  key: string,
  extra: Partial<Pick<JournaledTable, "parent" | "plugin">> = {},
): JournaledTable => ({ kind, mode: "snapshot", key, pair: ["id"], ...extra });

/**
 * The journaled `cms_admin` tables. Everything an editor, a render, a
 * build or a plugin derives from: content and its snapshots, media,
 * settings that render into pages, redirects, plugins and their grants.
 */
export const JOURNALED_TABLES: Readonly<Record<string, JournaledTable>> = {
  pages: row("page", "id", ["id"], { branch: "chat_branch_id" }),
  page_terms: row("page_terms", "page_id", ["page_id", "list_id", "item_id"]),
  pages_seo: row("page_seo", "page_id", ["page_id"]),
  page_modules: row("page_layout", "page_id", ["page_id", "block_name", "position"]),
  page_module_content: row("page_module_content", "id", ["id"], { parent: "page_id" }),
  modules: row("module", "id", ["id"], { branch: "chat_branch_id" }),
  templates: row("template", "id", ["id"], { branch: "chat_branch_id" }),
  template_blocks: row("template_blocks", "template_id", ["template_id", "name"]),
  layouts: row("layout", "id", ["id"], { branch: "chat_branch_id" }),
  layout_blocks: row("layout_blocks", "layout_id", ["layout_id", "name"]),
  layout_modules: row("layout_module", "layout_id", ["layout_id", "block_name", "position"]),
  content_instances: row("content_instance", "id", ["id"], {
    branch: "chat_branch_id",
    parent: "module_id",
  }),
  lists: row("list", "id", ["id"], { branch: "chat_branch_id" }),
  list_types: row("list_type", "id", ["id"], { branch: "chat_branch_id" }),
  page_types: row("page_type", "id", ["id"], { branch: "chat_branch_id" }),
  themes: row("theme", "id", ["id"]),
  media_assets: row("media", "id", ["id"]),
  media_variants: row("media_variant", "asset_id", ["asset_id", "variant"]),
  media_crops: row("media_crop", "id", ["id"], { parent: "asset_id" }),
  font_assets: row("font", "id", ["id"]),
  redirects: row("redirect", "id", ["id"]),
  pending_redirects: row("pending_redirect", "id", ["id"], { branch: "chat_branch_id" }),
  static_files: row("static_file", "id", ["id"]),
  domains: row("domain", "id", ["id"]),
  site_defaults: row("site_defaults", "id", ["id"]),
  site_settings: row("site_settings", "id", ["id"]),
  site_ai_memory: row("site_memory", "id", ["id"]),
  skills: row("skill", "id", ["id"]),
  plugins: row("plugin", "id", ["id"]),
  plugin_installation_versions: row("plugin_installation", "id", ["id"], { parent: "plugin_id" }),
  plugin_capability_grants: row("plugin_grant", "id", ["id"], { parent: "plugin_id" }),
  plugin_private_files: row("plugin_file", "id", ["plugin_id", "id"], { plugin: "plugin_id" }),

  site_snapshots: { kind: "snapshot", mode: "header", key: "id", pair: ["id"] },
  page_snapshots: snapshot("page", "page_id"),
  page_layout_snapshots: snapshot("page_layout", "page_id"),
  page_module_content_snapshots: snapshot("page_module_content", "page_module_content_id", {
    parent: "page_id",
  }),
  module_snapshots: snapshot("module", "module_id"),
  template_snapshots: snapshot("template", "template_id"),
  layout_module_snapshots: snapshot("layout_module", "layout_id"),
  content_instance_snapshots: snapshot("content_instance", "content_instance_id"),
  list_snapshots: snapshot("list", "list_id"),
  list_type_snapshots: snapshot("list_type", "list_type_id"),
  page_type_snapshots: snapshot("page_type", "page_type_id"),
  theme_snapshots: snapshot("theme", "theme_id"),
  static_file_snapshots: snapshot("static_file", "static_file_id"),
  plugin_row_snapshots: snapshot("plugin_row", "row_id", {
    parent: "table_name",
    plugin: "plugin_id",
  }),
};

const QUEUE = "a proposal queue; its changes reach editors as the op-classified `pending` topic";
const LOG = "an append-only log or history; nothing is derived from it";
const LEASE = "a lease or lock that coordinates processes; nothing is derived from it";
const SECURITY = "identity and permission rows, read per request by the auth layer";
const RUNTIME = "runtime bookkeeping of a process (health, progress, cache)";
const RETIRED = "retired by #1267; nothing reads it any more, migration 0442 drops it";
const RETIRED_SIGNAL =
  "retired by #1267; nothing reads it, its writer triggers stay one release for the previous image (roll, rollback), migration 0442 drops both";

/**
 * Every `cms_admin` table that writes no journal rows, with the reason.
 * Adding a table here is a decision a reviewer reads, not a default.
 */
export const JOURNAL_EXEMPT_TABLES: Readonly<Record<string, string>> = {
  __drizzle_migrations: "the migration runner's own bookkeeping",
  entity_changes: "the journal itself",
  entity_change_horizons: "the journal's garbage-collection horizons",
  change_consumers: "the journal's consumer cursors",
  domain_events: RETIRED,
  font_usage_changes: RETIRED_SIGNAL,
  site_view_generation: RETIRED_SIGNAL,
  plugin_event_cursors: RETIRED,

  actors: SECURITY,
  users: SECURITY,
  roles: SECURITY,
  permissions: SECURITY,
  role_permissions: SECURITY,
  user_roles: SECURITY,
  sessions: SECURITY,
  password_reset_tokens: SECURITY,
  owner_bootstrap_tokens: SECURITY,
  mcp_tokens: SECURITY,
  mcp_remote_connections: SECURITY,
  mcp_remote_access_blocks: SECURITY,
  mcp_transport_sessions: SECURITY,
  mcp_unbound_work_sessions: SECURITY,
  operator_oauth_client: SECURITY,
  google_organisation_record: SECURITY,
  credential_handoffs:
    "one-time credentials an approval left; delivered as the `credentials` topic",
  user_preferences: "one person's editor preferences, read only by that person's own requests",
  skill_pin_defaults: "one person's skill pins, read only by that person's own chats",

  audit_events: LOG,
  ai_calls: LOG,
  ai_bug_reports: LOG,
  ai_moduleize_attempts: LOG,
  page_edit_log: LOG,
  import_run_events: LOG,
  platform_update_events: LOG,
  plugin_errors: LOG,
  redirect_syncs: LOG,
  redirect_release_log:
    "#1550: every write of the live redirects, per address (release, take-over, Go live now, rollback); a rollback reads it, nothing is derived from it",
  operator_access_sync_runs: LOG,
  link_migration_runs: LOG,

  chat_sessions:
    "conversation metadata; what a chat changed is journaled through its snapshots, its run state reaches editors as the `agents` topic",
  chat_messages: "conversation history (the provider's message log)",
  chat_tool_results: "conversation history (tool results)",
  chat_agent_runs: "running agents; reach editors as the op-classified `agents` topic",
  chat_turn_approvals: "paused approval cards; reach editors as the `pending` topic",
  chat_turn_leases: LEASE,
  chat_entity_locks:
    "cross-branch entity locks; a takeover re-points the snapshots, which are journaled",
  chat_lock_takeovers: LOG,
  chat_branch_publish_marks:
    "which branch states reached main; the Stage that writes it also updates the journaled site_snapshots",
  draft_entity_observations: "which draft entity states a chat has read (conflict detection)",
  draft_pending_entities:
    "the draft head (#1268): derived state, maintained by triggers from the journaled snapshot tables and rebuildable from them",
  subagent_runs: "subagent bookkeeping of a chat turn",
  mcp_approval_handoffs: "approval hand-offs to an MCP client",
  tool_approval_actions: "approval decisions of chat tool calls",
  plugin_tool_approval_bindings: "the binding of an approved plugin tool call to its arguments",
  site_draft: "the shared draft branch's registry row; branch changes are journaled as snapshots",
  genesis_drafts: "design drafts before a site exists; no page renders from them",
  image_requests: "image generation requests; the resulting media asset is journaled",
  media_alt_proposals:
    "alt-text suggestions awaiting review; the accepted alt is journaled on media_assets",
  entity_leases: LEASE,
  deploy_leases: LEASE,
  plugin_activation_leases: LEASE,
  rate_limit_buckets: "visitor and login rate-limit counters",
  rate_limit_profiles: "gateway rate-limit profiles, published to the gateway's projection",
  plugin_rate_limit_overrides:
    "gateway rate-limit overrides, published to the gateway's projection",
  plugin_rate_limit_proposals: QUEUE,

  ai_providers: "Owner AI configuration; read per call, nothing is derived from it",
  mcp_only_mode:
    "#1460: the Owner's choice to run without an AI key; read per call, nothing is derived from it",
  ai_budgets: "Owner AI budgets; read per call, nothing is derived from it",
  ai_pricing: "Owner AI pricing; read per call, nothing is derived from it",
  email_config: "Owner email configuration; read per send",
  mail_delivery_caps: "#1337: the Owner's caps on the mails the admin sends; read per send",
  plugin_mail_caps:
    "#1735: the Owner's lower daily mail cap per plugin; read per send, nothing is derived from it",
  visitor_ai_settings:
    "#1654: the Owner's visitor-AI settings; read per call, and published to the gateways by its projection trigger",
  public_mail_deliveries:
    "#1337, #1896: the ledger of the mails the admin sent; only counted for the delivery caps",
  gateway_mail_config:
    "#1896: the Owner's gateway mail settings; read per send by the gateways through the settings section, nothing is derived from it",
  telemetry_settings: "the install's telemetry consent",
  staging_access:
    "staging access settings, synced to the hosting provider on save (docs/dev/redirects-and-settings-sync.md)",
  provisioning_outputs: "what the provisioner recorded about the install",
  release_check_cache: RUNTIME,
  deploy_targets: "deploy target configuration; read by the deploy ops",
  deploy_runs: "deploy runs; reach editors as the op-classified `deploys` topic",
  live_page_versions:
    "the record of what production serves per page, appended only by the runs that change production (docs/dev/search-engine-feed.md); nothing is derived from its changes",
  staged_page_changes:
    "what a Stage found changed against live_page_versions, read once by the Publish live that ships it",
  search_engine_notifications:
    "the WebSub and IndexNow sends of production runs; read by their sender and Settings → SEO",
  redirect_sync_state: RUNTIME,
  projection_boot_publish: RUNTIME,
  gateway_refresh_state: RUNTIME,
  redirect_changes:
    "which transactions changed redirects, folded by the redirect sync; the journaled redirects table is the source",
  // Epic #1893 part B — page data regions (migration 1177).
  deploy_source_templates:
    "build output like deploy_runs: the frozen region templates a run's files carry, written by its build",
  deploy_source_regions:
    "build output like deploy_runs: where a run's files carry page data regions, written by its build",
  check_verdicts:
    "#1875 D2: clean verdicts of two pure build checks, keyed by the fingerprint of their input; no entity state, read and written only by the build",
  collection_changes:
    "plugin collection writes waiting for an index (#1648): the indexing job consumes them, nothing reads them as state",
  stage_output_commits:
    "build state of a Stage (#1647): which Stages' page output counts, in build order",
  stage_build_state:
    "derived build record of a Stage (#1878): rebuilt by every full build; the journal is its source",
  stage_page_records:
    "derived build record of a Stage (#1878): rebuilt by every full build; the journal is its source",
  stage_page_records_pending:
    "a running Stage's rows of the build record (#1878), applied when it finishes",
  stage_page_deps:
    "derived build record of a Stage (#1878): each built page's read keys; rebuilt by every full build",
  stage_changed_keys:
    "the Stage's change consumer's output (#1878): what changed since the record, drained from the journal",
  stage_run_pages: "build state of a Stage (#1878): which pages a run built or removed",
  stage_build_progress:
    "build state of a Stage (#1883): the runs of a build that has not ended, which the next Stage continues",
  stage_build_runs:
    "build state of a Stage (#1883): the mark and facts each run of an unfinished build planned with",
  stage_build_face_changes:
    "build state of a Stage (#1883): the page faces each run of an unfinished build saw change",
  stage_reference_pages:
    "derived state of the Stage's reference check (#1926): each page's link issues and what its references read; rebuilt by a check of every page",
  stage_page_dep_keys:
    "derived build record of a Stage (#1964): each built page's read keys as rows, derived from stage_page_deps in the same statement; rebuilt from it by stage_build.rebuild_read_keys",
  stage_reference_keys:
    "derived state of the Stage's reference check (#1964): each page's reference read keys as rows, derived from stage_reference_pages in the same statement; rebuilt from it by stage_build.rebuild_read_keys",
  stage_page_dep_key_groups:
    "derived build record of a Stage (#2001): the sets of read keys many built pages share, stored once, derived from stage_page_deps in the same transaction; rebuilt from it by stage_build.rebuild_read_keys",
  stage_page_dep_group_keys:
    "derived build record of a Stage (#2001): each shared set's read keys as rows, derived from stage_page_dep_key_groups in the same transaction; rebuilt from stage_page_deps by stage_build.rebuild_read_keys",
  stage_page_dep_own_keys:
    "derived build record of a Stage (#2001): each built page's read keys outside its shared set as rows, derived from stage_page_deps in the same transaction; rebuilt from it by stage_build.rebuild_read_keys",
  stage_reference_key_groups:
    "derived state of the Stage's reference check (#2001): the sets of reference read keys many pages share, stored once, derived from stage_reference_pages in the same transaction; rebuilt from it by stage_build.rebuild_read_keys",
  stage_reference_group_keys:
    "derived state of the Stage's reference check (#2001): each shared set's reference read keys as rows, derived from stage_reference_key_groups in the same transaction; rebuilt from stage_reference_pages by stage_build.rebuild_read_keys",
  stage_reference_own_keys:
    "derived state of the Stage's reference check (#2001): each page's reference read keys outside its shared set as rows, derived from stage_reference_pages in the same transaction; rebuilt from it by stage_build.rebuild_read_keys",
  stage_pipeline_state:
    "derived record of a Stage built by the pipeline (#1872): the committed generation and what it was built under; rebuilt by a build of every page (stage_pipeline.rebuild)",
  stage_pipeline_pages:
    "derived record of a Stage built by the pipeline (#1872): each page's digests and the pack that holds its index, per generation; rebuilt by a build of every page",
  stage_pipeline_key_groups:
    "derived record of a Stage built by the pipeline (#1872): the sets of read keys many built pages share, stored once; rebuilt by a build of every page",
  stage_pipeline_group_keys:
    "derived record of a Stage built by the pipeline (#1872): each shared set's read keys as rows, written with stage_pipeline_key_groups; rebuilt by a build of every page",
  stage_pipeline_keys:
    "derived record of a Stage built by the pipeline (#1872): each built page's read keys outside its shared set, per generation; rebuilt by a build of every page",
  stage_pipeline_findings:
    "derived record of a Stage built by the pipeline (#1872): what its internal checks found per page, per generation; rebuilt by a build of every page",
  stage_pipeline_run_chunks:
    "build state of a Stage built by the pipeline (#1872): the pages each chunk of a run wrote, by which a failed run's rows are removed and superseded rows collected",
  stage_pipeline_changes:
    "derived record of a Stage built by the pipeline (#1872): each page that differs from what is live, per generation, for the Publish live that ships the Stage; rebuilt by a build of every page",
  stage_pipeline_gens:
    "derived record of a Stage built by the pipeline (#1872): each Stage's generation and the live record's head its changes are against; written with the Stage's commit",
  stage_reference_state:
    "derived state of the Stage's reference check (#1926): which Stage brought the per-page records up to date",
  stage_run_plugin_reads:
    "build state of a Stage (#1883): what a run's plugin calls read, for the Stage that continues it",
  collection_release_changes:
    "build state of a Stage (#1648): which changes each collection release is built from",
  collection_releases:
    "build state of a Stage like deploy_runs (#1648): which collection release each run produced; the projection publishes the pointed run's",
  plugin_page_observations:
    "retired by the content feed (#1843): nothing reads or writes it; a contract release drops it",
  plugin_page_observation_pending:
    "retired by the content feed (#1843): nothing reads or writes it; a contract release drops it",
  plugin_module_counts:
    "derived from Stage output (#1647, #1843): the placement counts a feed subscriber last received",
  plugin_module_count_pending:
    "a running Stage's placement counts (#1647, #1843), committed or dropped with the run",
  plugin_page_observers:
    "retired by the content feed (#1843): nothing reads or writes it; a contract release drops it",
  plugin_page_observer_pending:
    "retired by the content feed (#1843): nothing reads or writes it; a contract release drops it",
  plugin_feed_states:
    "derived (#1843): the digest a feed subscriber received every page under and its full pass's cursor; losing it only runs the pass again",
  plugin_feed_deliveries:
    "derived from Stage output (#1843): the hashes a feed subscriber last received; losing it only re-sends pages",
  plugin_feed_delivery_pending:
    "a running Stage's feed deliveries (#1843), committed or dropped with the run",
  stage_page_facts:
    "derived from Stage output (#1843): each page's facts as the last Stage read them; a Stage refills what is missing",
  stage_page_store:
    "derived from Stage output (#1843): whether a Stage filled the staged page store, its page and placement counts",
  plugin_feed_findings:
    "derived from Stage output (#1843): each feed subscriber's audit findings per staged page, replaced when the page comes again; losing it only makes the audit wait for a full pass",
  plugin_feed_findings_pending:
    "a running Stage's feed findings (#1843), committed or dropped with the run",
  stage_page_store_pending:
    "a running Stage's end of the staged page store (#1843): its counts and the pages it no longer builds, applied or dropped with the run",
  stage_page_fact_sets:
    "each Stage's page facts (#1843): the staged page store names a committed Stage's sets, a failed Stage's go with the run; derived from the build",
  stage_pages:
    "the staged page store of S3 (#1876, migration 1174): each page's own facts' hashes, chrome parts and placements as the last committed Stage built them; a Stage reads a page whose source changed, and content_feed.rebuild_store empties it so the next Stage reads every page",
  stage_page_sets:
    "each Stage's rows of the S3 store (#1876): the store names a committed Stage's sets, a failed Stage's go with the run; derived from the build",
  stage_chrome_part_sets:
    "each Stage's new chrome parts (#1876): the store names a committed Stage's parts, a failed Stage's go with the run; derived from the build",
  stage_chrome_parts:
    "derived from Stage output (#1876): which Stage's set holds each chrome part and how many store pages name it; the count is maintained by each commit, recounted by content_feed.check_store and rebuilt by content_feed.rebuild_store (which empties the store; the next Stage reads every page)",
  plugin_feed_rows_pending:
    "a running Stage's feed answer rows (#1843): applied as the plugin, through its storage operations (journaled there), at the Stage's commit, or dropped with the run",
  plugin_feed_run_plugins:
    "a running Stage's view of its feed plugins at its start (#1843): what its commit checks before it counts their deliveries; dropped with the run",
  plugin_draft_feed_states:
    "derived (#1843): the digest a draft-feed subscriber received every draft item under and its full pass's progress; losing it only runs the pass again",
  plugin_batch_runs:
    "the run log of plugin batch operations (#1646): queued, running and how each ended; read by its list op, nothing is derived from it",
  content_instance_refs:
    "derived (synchronous, #1287): the ids and media slugs each content instance's values reference, maintained by triggers on the journaled content_instances; rebuilt by content_instances.rebuild_refs",
  content_instance_snapshot_refs:
    "derived (synchronous, #1391): the ids and media slugs each content-instance snapshot state references, maintained by triggers on the journaled content_instance_snapshots; rebuilt by content_instances.rebuild_refs",
  page_layout_snapshot_refs:
    "derived (synchronous, #1391): the ids each page-layout snapshot state references, maintained by triggers on the journaled page_layout_snapshots; rebuilt by content_instances.rebuild_refs",
  list_refs:
    "derived (synchronous, #1391): the ids and media slugs each list's items reference, maintained by triggers on the journaled lists; rebuilt by content_instances.rebuild_refs",
  module_refs:
    "derived (synchronous, #1391): the ids and media slugs each module's fields (their defaults) reference, maintained by triggers on the journaled modules; rebuilt by content_instances.rebuild_refs",
  list_snapshot_refs:
    "derived (synchronous, #1391): the ids and media slugs each list snapshot state's items reference, maintained by triggers on the journaled list_snapshots; rebuilt by content_instances.rebuild_refs",
  module_snapshot_refs:
    "derived (synchronous, #1391): the ids and media slugs each module snapshot state's fields reference, maintained by triggers on the journaled module_snapshots; rebuilt by content_instances.rebuild_refs",
  content_font_texts:
    "derived (synchronous, #1882): the text of each content instance that can name a font, as the font usage scan reads it, maintained by triggers on the journaled content_instances; rebuilt by themes.rebuild_content_font_texts",
  content_value_hashes:
    "derived (synchronous, #1062/#1269): the md5 of each content instance's field values of 20+ characters, maintained by triggers on the journaled content_instances; rebuilt by content_instances.rebuild_value_hashes",
  draft_pending_content_value_hashes:
    "derived (synchronous, #1062/#1269): the same hashes of each pending content-instance state of the draft head, maintained by triggers on draft_pending_entities; rebuilt by content_instances.rebuild_value_hashes",
  page_search_words:
    "derived (synchronous, #1269): the search words of each page's title, short title and slug, maintained by triggers on the journaled pages; rebuilt by pages.rebuild_search_words",
  draft_pending_page_words:
    "derived (synchronous, #1269): the search words of each pending page state of the draft head, maintained by triggers on draft_pending_entities; rebuilt by pages.rebuild_search_words",
  page_snapshot_refs:
    "derived (synchronous, #1269): the ids each page snapshot state's terms reference, maintained by triggers on the journaled page_snapshots; rebuilt by content_instances.rebuild_refs",
  plugin_collect_state:
    "epic #1893: where each plugin table's collect stands (last drain, backlog, errors), rewritten by every collect run and read by plugin health; nothing derives from it",
  plugin_source_state:
    "#1990: where each external source of a plugin stands (the document applied, a held result, paused, the last run), written by the source runs and by the pause and held-result decisions and read by plugin health; nothing derives from it, and the table a source fills is journaled like every plugin table",
  plugin_legacy_rows:
    "epic #1893: rows core kept for a plugin before manifest format 2, drained once into the plugin's admin twin by the loader (the twin's insert is journaled)",
  plugin_data_build_state: RUNTIME,
  plugin_data_stale_pages: "derived: which pages' baked plugin regions are stale",
  plugin_runtime: RUNTIME,
  plugin_schema_migrations: "plugin DDL bookkeeping",
  plugin_schema_provisions: "plugin DDL bookkeeping",
  plugin_storage_keys:
    "#1659: the key each private plugin table is upserted by, read by the Stage merge; host bookkeeping, nothing derives from it",
  plugin_private_file_chunks:
    "the bytes of plugin_private_files rows, journaled through the file row",
  public_projection_outbox: "the outbox of the cms_public projection, drained by its publisher",
  projection_releases:
    "#1329: the frozen release state of a deploy run, written once by the deploy ops (and amended only by the format-2 legacy step, which carries rows that were live already, #1893) and read only by the projection publisher",
  projection_release_pointers:
    "#1329: which frozen release each public database serves, moved by the deploy ops; a move marks the projection's outbox",
  platform_update_agent: RUNTIME,
  platform_update_notifications: RUNTIME,
  platform_update_policy: "the Owner's update policy, read by the update scheduler",
  platform_update_requests: "update requests, run by the upgrader job",
  platform_update_scheduler: RUNTIME,
  scheduled_tasks: RUNTIME,
  reporting_jobs: LEASE,
  job_capacity_bookings:
    "#1776: the vCPU each running or waiting job execution holds, read by the admission that starts the next; nothing is derived from it",
  job_capacity_budget:
    "#1776: the last read of the project's Cloud Run CPU quota (none on a self-hosted install), read by the admission",
  job_pieces: LEASE,
  reporting_job_uploads:
    "#1359: the parts of a job's report too large for one request, read by the action that names them",
  build_orders:
    "#1574: what a build carrier's request builds and how it ended, read by the request that waits for it; the deploy run is the build's record",

  import_runs: "site-import runs; reach editors as the op-classified `crawl` topic",
  data_imports:
    "data import runs (docs/data-imports.md); read by id or list on the editor's own actions, their release follows the deploy runs",
  data_import_items:
    "the rows of a data import, read through the import's ops by kind or import; nothing is derived from them",
  data_uploads:
    "files handed over for a data import, kept 7 days; read by the import that names them",
  import_pages: "crawled pages of a site import, before they become pages",
  import_run_links: "links found by a site import",
  quality_audit_runs: "quality audits; reach editors as the op-classified `quality` topic",
  quality_audit_pages: "quality audit results per page",
  quality_fact_parts:
    "#1885: parts of the audit's kept page facts, each once per target by its digest; derived, swept daily, an audit missing one reads the page again",
  quality_page_facts:
    "#1885: what the audit's checks took of each staged page, kept by the page's bytes; derived, an audit without a row reads the page again",
  quality_audit_plugin_calls:
    "#1839: a running audit's plugin calls and their answers, read only by the same audit's later reports; deleted when the audit ends",
  quality_baselines: "quality baselines per page, written by the audit worker",
  quality_acceptances: "accepted quality findings; reach editors as the `quality` topic",
  site_memory_proposals: QUEUE,
  skill_proposals: QUEUE,

  ai_providers_pending_actions: QUEUE,
  deploy_pending_actions: QUEUE,
  domain_pending_actions: QUEUE,
  static_file_pending_actions: QUEUE,
  plugin_config_pending_actions: QUEUE,
  redirect_pending_actions: QUEUE,
  email_config_pending_actions: QUEUE,
  layout_pending_actions: QUEUE,
  mcp_token_pending_actions: QUEUE,
  owner_settings_pending_actions: QUEUE,
  plugin_pending_actions: QUEUE,
  plugin_release_preapprovals:
    "#1894: the Owner's approvals of shipped-plugin manifests given besides the current one; the plugin host applies one onto the journaled plugins row, and its projection trigger publishes them to the gateways",
  quality_pending_actions: QUEUE,
  role_pending_actions: QUEUE,
  site_defaults_pending_actions: QUEUE,
  snapshot_revert_pending_actions: QUEUE,
  template_pending_actions: QUEUE,
  theme_pending_actions: QUEUE,
  url_migration_pending_actions: QUEUE,
  user_pending_actions: QUEUE,
};

/** NOTIFY channel the journal trigger wakes consumers on (payload empty). */
export const JOURNAL_CHANNEL = "caelo_entity_changes";

/** NOTIFY channel carrying operation-classified live topics across instances. */
export const LIVE_TOPICS_CHANNEL = "caelo_live_topics";
