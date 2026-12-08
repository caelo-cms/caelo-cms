// SPDX-License-Identifier: MPL-2.0

/**
 * v0.4.0 — Content truncate. Wipes every "content + history" table in
 * cms_admin (pages, modules, snapshots, chats, audit events, etc.) so
 * the operator can start authoring fresh against a new schema version
 * WITHOUT destroying the install (users, roles, AI providers, domains,
 * provisioning outputs, site defaults stay intact).
 *
 *   bun run src/truncate.ts admin
 *   bun run src/truncate.ts public
 *
 * Use case: post-schema-change (e.g. v0.4.0's module/content split)
 * when AI-authored pages built against the old shape would render
 * with literal `{{fieldName}}` placeholders. Operator wants a clean
 * slate without `provisioning destroy` + reprovision.
 *
 * The Cloud Run job wrapper (provisioning/migration-runner.ts's
 * `truncateViaCloudRunJob`) runs this against the install's Cloud SQL
 * over the private VPC connector.
 */

import { databaseUrlFromEnv } from "@caelo-cms/shared";
import type { SQL as SQLType } from "bun";
import { SEED_SITE_TEXTS_LIST_SQL } from "./seed-site-texts.js";

type SQL = SQLType;
const SQL = (globalThis as { Bun?: { SQL: new (url: string) => SQLType } }).Bun
  ?.SQL as unknown as new (
  url: string,
) => SQLType;

type Target = "admin" | "public";

const target = process.argv[2] as Target;
if (target !== "admin" && target !== "public") {
  console.error("usage: bun run src/truncate.ts <admin|public>");
  process.exit(1);
}

const url = databaseUrlFromEnv([
  target === "admin" ? "ADMIN_DATABASE_URL" : "PUBLIC_ADMIN_DATABASE_URL",
]);
if (!url) {
  console.error(
    `missing env var: ${target === "admin" ? "ADMIN_DATABASE_URL" : "PUBLIC_ADMIN_DATABASE_URL"}`,
  );
  process.exit(1);
}

/**
 * Tables to wipe in cms_admin. Order matters because of FK constraints
 * even with CASCADE — listing snapshot tables + page_modules + content
 * first avoids partial-cascade errors on tables that reference deleted
 * rows.
 *
 * Tables INTENTIONALLY preserved:
 *   - users / sessions / actors / roles  → login + identity
 *   - ai_providers + ai_pricing          → API key + cost defaults
 *   - domains                            → DNS + TLS state
 *   - site_defaults                      → default layout / template IDs
 *   - deploy_targets                     → staging / production targets
 *   - provisioning_outputs               → DNS records the wizard saved
 *   - skills / skill_proposals           → AI behaviour
 *   - bootstrap_tokens (cleared anyway)  → next setup token
 *   - __drizzle_migrations               → migration bookkeeping
 *
 * site_ai_memory IS wiped per operator direction — brand voice can be
 * re-curated on the fresh install.
 */
const ADMIN_TABLES = [
  // Snapshots (referencing content + chats)
  "content_instance_snapshots",
  "list_snapshots",
  "list_type_snapshots",
  "page_type_snapshots",
  "page_module_content_snapshots",
  "module_snapshots",
  "template_snapshots",
  "page_snapshots",
  "page_layout_snapshots",
  "site_snapshots",
  "chat_branch_publish_marks",

  // Chat data
  "chat_messages",
  "ai_calls",
  "chat_sessions",

  // issue #264 — per-entity sub-leases (branch-scoped, no FK cascade;
  // wiped alongside chat state so a fresh install starts unleased).
  "entity_leases",

  // Content
  "page_modules", // FK to content_instances — must drop before content_instances
  "content_instances",
  "page_module_content",
  "pages_seo",
  "page_terms",
  "pages",
  // Epic #1107 — page types list templates (wiped below) by id; shared
  // lists are content. List types are the shipped seed and stay.
  "page_types",
  "lists",
  "template_blocks",
  "templates",
  "layout_modules",
  "layouts",
  "modules",
  "redirects",
  // #1461 — static files are site content; their snapshots cascade.
  "static_file_pending_actions",
  "plugin_config_pending_actions",
  "collection_changes",
  "collection_release_changes",
  "stage_output_commits",
  "collection_releases",
  "plugin_page_observations",
  "plugin_page_observation_pending",
  "plugin_module_counts",
  "plugin_module_count_pending",
  "plugin_page_observers",
  "plugin_page_observer_pending",
  // #1843 — the content feed's bookkeeping and the staged page store.
  "plugin_feed_states",
  "plugin_feed_deliveries",
  "plugin_feed_delivery_pending",
  "stage_page_facts",
  "stage_page_store",
  "stage_pages",
  "stage_page_sets",
  "stage_chrome_parts",
  "stage_chrome_part_sets",
  "plugin_feed_findings",
  "plugin_feed_findings_pending",
  "stage_page_store_pending",
  "plugin_draft_feed_states",
  "stage_page_facts_pending",
  "plugin_feed_rows_pending",
  "plugin_feed_run_plugins",
  "plugin_batch_runs",
  "redirect_pending_actions",
  "static_files",
  // Data imports (docs/data-imports.md): items cascade with their import.
  "data_import_items",
  "data_imports",
  "data_uploads",

  // Media
  "media_asset_usages",
  "media_alt_proposals",
  "media_assets",
  "media_crops",

  // Audit history (chat + content)
  "audit_events",

  // v0.4.1 — site memory (Owner brand voice) + AI-proposed memory queue.
  // Per operator direction: truncate alongside content so post-truncate
  // installs start with a clean brand-voice slate.
  "site_memory_proposals",
  "site_ai_memory",

  // Pending proposals (always tied to specific entities)
  "ai_providers_pending",
  "domain_pending",
  "email_config_pending",
  "import_pending",
  "layout_pending",
  "locale_pending",
  "mcp_token_pending_actions",
  "owner_settings_pending_actions",
  "plugin_pending",
  "rate_limit_pending",
  "role_pending",
  "site_defaults_pending_actions",
  "template_pending",
  "user_pending",

  // Site imports
  "imports",
];

/**
 * Tables to wipe in cms_public. Plugin tables are namespaced
 * `cms_public.<slug>.*` and live under each tier-2 plugin's schema;
 * we wipe by truncating the entire cms_public.<table> set the host
 * controls (visitor sessions, comments, etc.).
 */
const PUBLIC_TABLES = [
  "comments",
  "newsletter_subscribers",
  "newsletter_double_opt_in",
  "form_submissions",
  "ratings",
  "visitor_sessions",
  // #1654 — what visitors' AI conversations spent.
  "visitor_ai_calls",
];

const tables = target === "admin" ? ADMIN_TABLES : PUBLIC_TABLES;

if (!SQL) {
  console.error("Bun.SQL not available; this script must run under Bun");
  process.exit(1);
}
const sql = new SQL(url);

console.log(`truncate target=${target} tables=${tables.length}`);

async function tableExists(name: string): Promise<boolean> {
  const rows = (await sql`
    SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = ${name} LIMIT 1
  `) as unknown as { exists?: number }[];
  return rows.length > 0;
}

await sql.begin(async (tx: SQL) => {
  await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
  const existing: string[] = [];
  for (const t of tables) {
    if (await tableExists(t)) existing.push(t);
  }
  if (existing.length === 0) {
    console.log("no matching tables; nothing to truncate");
    return;
  }
  const tableList = existing.map((t) => `"${t}"`).join(", ");
  console.log(`TRUNCATE ${tableList} RESTART IDENTITY CASCADE`);
  await tx.unsafe(`TRUNCATE ${tableList} RESTART IDENTITY CASCADE`);
  if (target === "admin") await tx.unsafe(SEED_SITE_TEXTS_LIST_SQL);
});

console.log("truncate complete");
await sql.end();
