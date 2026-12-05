// SPDX-License-Identifier: MPL-2.0

/**
 * Bun test preload — wired in `bunfig.toml` `[test] preload`.
 *
 * Solves two long-standing pain points in the integration suite that
 * shipped intermittent flakes (e.g. step 12 of the workflow runs):
 *
 *   1. **Cross-file Postgres state pollution.** 60+ integration test files
 *      share one `cms_admin` + `cms_public` database. Each file only wipes
 *      its own prefix-scoped rows, so debris (chat sessions, snapshots,
 *      audit events, rate-limit buckets, …) accumulates as the suite
 *      progresses. Queries that scan churn tables (the cross-chat scan
 *      with 6 correlated subqueries per row, the rate limiter's first
 *      INSERT, the wipe DELETEs) get slower file-by-file, until
 *      they trip Bun's 5-second hook timeout — or in the rate limiter's
 *      case, the transaction takes long enough that `pg_now()` (captured
 *      at tx start) lags JS `Date.now()` by the time the await resolves,
 *      and `retryAfterMs = max(0, expires - Date.now())` collapses to 0.
 *
 *   2. **Pool churn from transient `new SQL(URL)` instances** in 127
 *      test-helper `wipe()` calls. Each opens a fresh Bun.SQL pool just
 *      to run a few DELETEs and then `.end()`s it; cold-connect (TCP +
 *      auth + role-identity probe) costs add up under load.
 *
 * The fix here addresses (1) directly and (2) indirectly. With Bun
 * `--isolate` (set on the test script in package.json), the top-level
 * `beforeAll` registered here fires per file, so every file starts with
 * a freshly-truncated DB regardless of what the preceding files did.
 * That alone collapses the load symptom: queries stay fast, transactions
 * commit in milliseconds, hooks finish well under their budget.
 *
 * Approach: dynamically enumerate every user table in `cms_admin` /
 * `cms_public`, subtract a curated `PRESERVE` allowlist of seed-bearing
 * tables (the layout / template / site_defaults seed
 * chain, builtin roles + permissions, etc.), and TRUNCATE the rest in
 * one statement with CASCADE. Dynamic enumeration means new churn
 * tables added in future migrations are picked up automatically; the
 * allowlist only needs editing when a NEW seed-bearing table lands.
 *
 * Two carve-outs handled specially:
 *
 *   - **`plugins`** has `actors.plugin_id` FK with `ON DELETE SET NULL`.
 *     TRUNCATE plugins CASCADE would cascade *into* `actors` (truncating
 *     the system-actor seed) — wrong. Plain `DELETE FROM plugins`
 *     respects the SET NULL rule and leaves the actor row intact.
 *
 *   - **`__drizzle_migrations`** and **`rls_sentinel`** are infrastructure
 *     tables; preserving them keeps migration state and the RLS probe
 *     row that some adversarial-RLS tests depend on.
 *
 * Also bumps Bun's default test + hook timeout from the 5s default to
 * 30s. Several integration `beforeAll` / `afterEach` hooks open a
 * fresh `Bun.SQL` pool, run a multi-statement wipe transaction, and
 * close — under load the cold-connect + identity probe + DELETEs were
 * exceeding 5s. The truncate fix above removes the load that pushed
 * hooks over budget; the timeout bump is belt-and-braces so a slow CI
 * runner can't flake on a one-off slow query.
 *
 * If `ADMIN_DATABASE_URL` / `PUBLIC_ADMIN_DATABASE_URL` are unset
 * (running `bun test` against a non-integration target), the preload
 * is a no-op except for the timeout bump.
 *
 * DESTRUCTIVE-RESET OPT-IN (`CAELO_TEST_DB_RESET=1`): the reset also
 * stays OFF unless this env var is explicitly set. The DB URLs being
 * present is NOT consent to truncate — a dev worktree with `.env`
 * linked points these URLs at a dev install holding real operator data
 * (chat history, pages, ai_calls), and a casual `bun test <unit-file>`
 * must never wipe it. That exact accident happened on 2026-07-14: a
 * unit-test run in a worktree with a linked `.env` truncated the dev
 * DB and destroyed a chat log needed for analysis. The canonical
 * entry points opt in: `bun run test` / `bun run coverage`
 * (package.json sets the var) and the coverage gate's INTEGRATION
 * pass (scripts/coverage-check.ts sets it per-spawn; the unit pass
 * deliberately does not — unit tests must not depend on DB state).
 * Running an integration FILE directly without the var fails on dirty
 * data instead of destroying it — loud failure over silent data loss.
 */

import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";
import { SEED_SITE_TEXTS_LIST_SQL } from "../packages/migrations/src/seed-site-texts.ts";
import { findDoubleEncodedJsonb } from "./jsonb-double-encoding-scan.ts";

// Bound every DatabaseAdapter constructed during the test run. This preload
// runs before any test module builds an adapter, so all ~83 inline
// `new DatabaseAdapter(...)` call sites inherit this cap without per-file
// edits — the adapter reads `CAELO_DB_POOL_MAX` (see packages/query-api
// resolvePoolMax). Two pools per adapter (admin + public) x 3 = 6 connections
// instead of Bun's default 2 x 10 = 20. The suite runs sequentially (one file
// at a time under `--isolate`; see bunfig.toml on why it must not be made
// parallel), so only one file's pools are live at once, keeping the suite well
// under Postgres `max_connections` (100). `??=` lets an explicit override win.
// 3 (not 1) avoids the single-connection self-deadlock; see resolvePoolMax.
process.env.CAELO_DB_POOL_MAX ??= "3";

// docs/dev/search-engine-feed.md — a test's Publish live must never ping the
// public WebSub hub or IndexNow; the sender's own tests pass a fake fetch.
process.env.CAELO_SEARCH_NOTIFY ??= "off";

// Default hook + test timeout. Integration `wipe()` helpers open a
// fresh Bun.SQL pool every call; the cold-connect path can spike past
// the 5-second Bun default under load. 30s matches the longest
// per-test budget already set in the suite (chat-list-open-with-pending).
setDefaultTimeout(30_000);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL ?? process.env.PUBLIC_DATABASE_URL;

/**
 * Tables in `cms_admin` whose rows come from migrations (not test
 * inserts). Truncating them would force every file to re-seed the
 * builtin roles / permissions / layout chain / etc., which is
 * the wrong layer to do that at. New entries here only when a NEW
 * seed-bearing table lands in a migration.
 */
export const ADMIN_PRESERVE: ReadonlySet<string> = new Set([
  "__drizzle_migrations",
  "actors",
  "ai_pricing",
  "deploy_targets",
  "email_config",
  // #1896 — one seeded row per gateway environment; the settings publish
  // refuses without them.
  "gateway_mail_config",
  "layout_blocks",
  "layouts",
  // Seed-bearing since 0611 (#1337): the Owner's caps on the admin's mail.
  // Tests that change them restore them (mail-settings.integration.test.ts).
  "mail_delivery_caps",
  // Seed-bearing since 0740 (#1654): the Owner's visitor-AI settings.
  // Tests that change them restore them (visitor-ai*.integration.test.ts).
  "visitor_ai_settings",
  // Seed-bearing since 0352 (epic #1107): the shipped list types.
  "list_types",
  "permissions",
  // Seed-bearing since 0267 (#696): the automatic-update policy singleton.
  // Tests that change it restore it themselves
  // (platform-update-install.integration.test.ts).
  "platform_update_policy",
  // Seed-bearing since 0271 (#696 Phase 5): the auto-update scheduler's
  // lease + status singleton.
  "platform_update_scheduler",
  // Seed-bearing since 0371 (#1155): the plugin-data tick's state
  // singleton. Tests that change it reset it themselves
  // (plugin-data-build.integration.test.ts).
  "plugin_data_build_state",
  "rate_limit_profiles",
  "release_check_cache",
  "role_permissions",
  "roles",
  "site_defaults",
  "site_settings",
  // Seed-bearing since 0394 (#1212); retired by #1267 (nothing writes or
  // reads it any more), dropped by 0442. Kept until then like its seed.
  "site_view_generation",
  // Seed-bearing since 0246 (issue #620): the singleton row naming the
  // site's shared draft branch; every new chat binds to it.
  "site_draft",
  "skills",
  // Seed-bearing since 0251 (issue #650): the staging access gate's
  // singleton settings row. Tests that change it restore it themselves
  // (staging-domain.integration.test.ts).
  "staging_access",
  "telemetry_settings",
  "template_blocks",
  "templates",
  // Seed-bearing since 0351 (epic #1107): the page types derived from the
  // seeded templates (the `home` type of home-template, which test seeds
  // add their templates to); every page references one.
  "page_types",
  // Seed-bearing since 0097/0099 (the `site-default` row + its tokens).
  // Truncating it left dev installs with NO active theme: the themes UI
  // showed an empty state, POST_CHAT_SEED's fast-forward UPDATE matched
  // no row, and the cold-start gate fired on every mock-AI spec (#112).
  // Tests that mutate themes wipe their own slug-prefixed rows and
  // restore the active flag themselves (see
  // themes-pending.integration.test.ts).
  "themes",
]);

/**
 * `cms_public` has no seed-bearing tables today. `rls_sentinel` is a
 * one-row marker used by adversarial-RLS tests to confirm the public
 * pool can read its own DB; preserve it so those tests don't false-fail
 * after a reset.
 */
export const PUBLIC_PRESERVE: ReadonlySet<string> = new Set([
  "__drizzle_migrations",
  "rls_sentinel",
]);

/**
 * Tables whose churn rows must go, but whose TRUNCATE ... CASCADE would
 * wipe a PRESERVE table that references them — CASCADE truncates every
 * referencing table regardless of the allowlist, while plain DELETE
 * honours the FK's ON DELETE action:
 *
 *   - `plugins`: `actors.plugin_id` is ON DELETE SET NULL; CASCADE
 *     would clear the system-actor seed.
 *   - `media_assets` (#112): the seeded `themes` row's asset slots
 *     (`logo_media_id` etc.) are ON DELETE SET NULL; CASCADE truncated
 *     `themes` and left installs with no active theme (empty themes UI,
 *     cold-start gate firing on every mock-AI spec).
 *   - `pages` (#0184): `site_defaults.home_page_id` is ON DELETE SET
 *     NULL; `pages`' only outbound FK targets `templates` (a PRESERVE
 *     table), so protecting it opens no new hole (invariant test #112).
 *
 * These DELETEs run AFTER the truncate so plain NO ACTION references
 * from churn tables (e.g. `pages_seo.og_image_asset_id`) are already
 * gone and can't block the DELETE.
 */
export const DELETE_NOT_TRUNCATE: ReadonlySet<string> = new Set([
  "plugins",
  "media_assets",
  "pages",
]);

async function resetDatabase(url: string, preserve: ReadonlySet<string>): Promise<void> {
  // The reset runs one `.begin()` (a single connection) plus a table
  // enumeration query — cap the transient pool so it cannot contribute to
  // connection-slot pressure when many workers reset concurrently.
  const sql = new SQL(url, { max: 2 });
  try {
    const allTables = (await sql`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
    `) as unknown as { tablename: string }[];

    const truncateTargets = allTables
      .map((t) => t.tablename)
      .filter((name) => !preserve.has(name) && !DELETE_NOT_TRUNCATE.has(name));

    const deleteTargets = allTables
      .map((t) => t.tablename)
      .filter((name) => DELETE_NOT_TRUNCATE.has(name));

    if (truncateTargets.length === 0 && deleteTargets.length === 0) return;

    await sql.begin(async (tx) => {
      // RLS policies on most tables require a non-empty actor_kind. The
      // table owner (admin_role) bypasses RLS for TRUNCATE but DELETE
      // honours it under FORCE ROW LEVEL SECURITY, so set the session
      // var defensively.
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");

      // TRUNCATE the churn set in one statement. CASCADE propagates to
      // referencing tables, which is why any table a PRESERVE table
      // references must sit in DELETE_NOT_TRUNCATE instead — see its
      // doc comment.
      if (truncateTargets.length > 0) {
        const quoted = truncateTargets.map((t) => `"${t}"`).join(", ");
        await tx.unsafe(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
      }

      // DELETE after the truncate: churn rows referencing these tables
      // are already gone, and the FKs' ON DELETE SET NULL keeps the
      // seeded rows in `actors` / `themes` alive.
      // A plugin's list types (0357) are kept on purpose when its row goes
      // (they become the operator's site types), so deleting `plugins`
      // here would hand the next file a type its plugin's activation
      // refuses as someone else's. They go with the plugin rows the reset
      // removes; the shipped seed types (no plugin) stay.
      if (
        deleteTargets.includes("plugins") &&
        allTables.some((t) => t.tablename === "list_types")
      ) {
        await tx.unsafe("DELETE FROM list_types WHERE plugin_id IS NOT NULL");
      }
      for (const t of deleteTargets) {
        await tx.unsafe(`DELETE FROM "${t}"`);
      }
      // Seed rows inside a churn table: put them back like a fresh install.
      if (allTables.some((t) => t.tablename === "lists")) {
        await tx.unsafe(SEED_SITE_TEXTS_LIST_SQL);
      }
    });
  } finally {
    await sql.end();
  }
}

const RESET_OPTED_IN = process.env.CAELO_TEST_DB_RESET === "1";

/**
 * #68 — after each integration file, no jsonb value may be stored
 * double-encoded (a string scalar holding JSON text). Whatever write path
 * the file exercised — op, helper or the file's own seed SQL — that bound
 * `JSON.stringify(x)` to a jsonb column fails the file here, naming the
 * column, instead of surfacing later as a reader that gets a string.
 */
async function assertNoDoubleEncodedJsonb(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const found = await findDoubleEncodedJsonb(sql);
    if (found.length > 0) {
      throw new Error(
        `jsonb stored double-encoded (#68) in ${found.map((f) => `${f.column} (e.g. ${f.sample})`).join("; ")}. ` +
          "A write bound a JSON string to a jsonb column: pass the value through jsonbParam() " +
          "(packages/admin-core/src/sql-helpers.ts) or cast the JSON text with ::text before ::jsonb.",
      );
    }
  } finally {
    await sql.end();
  }
}

/**
 * #1268 — after each integration file, the maintained draft head
 * (`draft_pending_entities`) must equal the head rebuilt from the snapshot
 * history (rule 3 of docs/dev/state-and-changes.md). Every write path the
 * file exercised — an op, a Stage, an undo, a takeover, seed SQL — is held
 * to it; a maintainer bug fails the file here instead of a reader showing a
 * wrong count later.
 */
async function assertDraftHeadConsistent(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const rows = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH computed AS (SELECT * FROM caelo_draft_head_computed())
        SELECT 'stale' AS side, to_jsonb(s) AS row FROM
          (SELECT * FROM draft_pending_entities EXCEPT SELECT * FROM computed) s
        UNION ALL
        SELECT 'missing', to_jsonb(m) FROM
          (SELECT * FROM computed EXCEPT SELECT * FROM draft_pending_entities) m
        LIMIT 5`);
    })) as unknown as { side: string; row: unknown }[];
    if (rows.length > 0) {
      throw new Error(
        `draft head (draft_pending_entities) differs from its rebuild (#1268): ${JSON.stringify(rows)}. ` +
          "A write path changed snapshots without the 0477 maintainers keeping the head exact — " +
          "fix the maintainer (caelo_draft_head_rows / caelo_draft_head_headers), never the reader.",
      );
    }
  } finally {
    await sql.end();
  }
}

/**
 * #1287 — rule 3 of docs/dev/state-and-changes.md: after each integration
 * file the maintained `content_instance_refs` equal what the extraction
 * (`caelo_content_instance_ref_rows`, migration 0458) derives from the
 * values now. Whatever the file wrote — an op, a helper, its own seed SQL,
 * a Stage or a revert — a path the triggers miss fails here.
 */
/**
 * #1391 — rule 3 again for the snapshot reference tables of migration
 * 0533: after each integration file they equal what the extraction derives
 * from the content-instance and page-layout snapshot states now. The SQL
 * mirrors `SNAPSHOT_REFS_DRIFT_SQL` (admin-core content-instance-refs.ts),
 * which the rebuild op reports.
 */
async function assertSnapshotRefsExact(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const drift = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH expected AS (
          SELECT 'ci' AS t, s.id AS snapshot_row_id, r.ref_kind, r.ref
            FROM content_instance_snapshots s
           CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.state -> 'values') r
          UNION ALL
          SELECT 'pl', s.id, r.ref_kind, r.ref
            FROM page_layout_snapshots s
           CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.state) r
          UNION ALL
          SELECT 'p', s.id, r.ref_kind, r.ref
            FROM page_snapshots s
           CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.state -> 'terms') r
          UNION ALL
          SELECT 'l', s.id, r.ref_kind, r.ref
            FROM lists s CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.items) r
          UNION ALL
          SELECT 'm', s.id, r.ref_kind, r.ref
            FROM modules s CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.fields) r
          UNION ALL
          SELECT 'ls', s.id, r.ref_kind, r.ref
            FROM list_snapshots s CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.state -> 'items') r
          UNION ALL
          SELECT 'ms', s.id, r.ref_kind, r.ref
            FROM module_snapshots s CROSS JOIN LATERAL caelo_content_instance_ref_rows(s.state -> 'fields') r
        ), maintained AS (
          SELECT 'ci' AS t, snapshot_row_id, ref_kind, ref FROM content_instance_snapshot_refs
          UNION ALL
          SELECT 'pl', snapshot_row_id, ref_kind, ref FROM page_layout_snapshot_refs
          UNION ALL
          SELECT 'p', snapshot_row_id, ref_kind, ref FROM page_snapshot_refs
          UNION ALL
          SELECT 'l', list_id, ref_kind, ref FROM list_refs
          UNION ALL
          SELECT 'm', module_id, ref_kind, ref FROM module_refs
          UNION ALL
          SELECT 'ls', snapshot_row_id, ref_kind, ref FROM list_snapshot_refs
          UNION ALL
          SELECT 'ms', snapshot_row_id, ref_kind, ref FROM module_snapshot_refs
        )
        SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) d) AS missing,
               (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) d) AS extra`);
    })) as { missing: number; extra: number }[];
    const d = drift[0];
    if (d && (d.missing > 0 || d.extra > 0)) {
      throw new Error(
        `the snapshot reference tables drifted from the snapshot states (#1391): ${d.missing} missing, ${d.extra} extra. ` +
          "A snapshot write went past the triggers of migration 0533 " +
          "(a disabled trigger, a write into the tables themselves); content_instances.rebuild_refs repairs it.",
      );
    }
  } finally {
    await sql.end();
  }
}

async function assertContentValueHashesExact(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const drift = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH expected AS (SELECT * FROM caelo_content_value_hashes_expected()),
             maintained AS (
               SELECT 'live'::text AS t, NULL::uuid AS chat_branch_id, NULL::uuid AS snapshot_row_id,
                      module_id, field::text AS field, hash::text AS hash, instance_id
                 FROM content_value_hashes
               UNION ALL
               SELECT 'draft', chat_branch_id, snapshot_row_id, NULL::uuid, field::text, hash::text,
                      instance_id
                 FROM draft_pending_content_value_hashes)
        SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) d) AS missing,
               (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) d) AS extra`);
    })) as { missing: number; extra: number }[];
    const d = drift[0];
    if (d && (d.missing > 0 || d.extra > 0)) {
      throw new Error(
        `the content value hashes drifted from the instances and the draft head (#1062): ${d.missing} missing, ${d.extra} extra. ` +
          "A write went past the triggers of migration 0658 " +
          "(a disabled trigger, a write into the tables themselves); content_instances.rebuild_value_hashes repairs it.",
      );
    }
  } finally {
    await sql.end();
  }
}

async function assertPageSearchWordsExact(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const drift = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH expected AS (SELECT * FROM caelo_page_search_words_expected()),
             maintained AS (
               SELECT 'live'::text AS t, NULL::uuid AS chat_branch_id, NULL::uuid AS snapshot_row_id,
                      word::text AS word, page_id FROM page_search_words
               UNION ALL
               SELECT 'draft', chat_branch_id, snapshot_row_id, word::text, page_id
                 FROM draft_pending_page_words)
        SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) d) AS missing,
               (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) d) AS extra`);
    })) as { missing: number; extra: number }[];
    const d = drift[0];
    if (d && (d.missing > 0 || d.extra > 0)) {
      throw new Error(
        `the page search words drifted from the pages and the draft head (#1269): ${d.missing} missing, ${d.extra} extra. ` +
          "A write went past the triggers of migration 0612 " +
          "(a disabled trigger, a write into the tables themselves); pages.rebuild_search_words repairs it.",
      );
    }
  } finally {
    await sql.end();
  }
}

async function assertContentInstanceRefsExact(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const drift = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH expected AS (
          SELECT ci.id AS content_instance_id, r.ref_kind, r.ref
            FROM content_instances ci
           CROSS JOIN LATERAL caelo_content_instance_ref_rows(ci."values") r
        )
        SELECT
          (SELECT count(*)::int FROM (SELECT * FROM expected
             EXCEPT SELECT content_instance_id, ref_kind, ref FROM content_instance_refs) d) AS missing,
          (SELECT count(*)::int FROM (SELECT content_instance_id, ref_kind, ref FROM content_instance_refs
             EXCEPT SELECT * FROM expected) d) AS extra`);
    })) as { missing: number; extra: number }[];
    const d = drift[0];
    if (d && (d.missing > 0 || d.extra > 0)) {
      throw new Error(
        `content_instance_refs drifted from content_instances (#1287): ${d.missing} missing, ${d.extra} extra. ` +
          "A write changed content-instance values past the triggers of migration 0458 " +
          "(a disabled trigger, a write into the table itself); content_instances.rebuild_refs repairs it.",
      );
    }
  } finally {
    await sql.end();
  }
}

/**
 * #1882 — rule 3 for the content font texts of migration 1110: after each
 * integration file `content_font_texts` equals what its definition derives
 * from content_instances now. The SQL mirrors `contentFontTextsDrift`
 * (admin-core ops/theme-font-content-texts.ts), which the rebuild op reports.
 */
async function assertContentFontTextsExact(url: string): Promise<void> {
  const sql = new SQL(url, { max: 1 });
  try {
    const drift = (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx.unsafe(`
        WITH expected AS (SELECT * FROM caelo_content_font_texts_expected()),
             maintained AS (SELECT content_instance_id, label, text FROM content_font_texts)
        SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) d) AS missing,
               (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) d) AS extra`);
    })) as { missing: number; extra: number }[];
    const d = drift[0];
    if (d && (d.missing > 0 || d.extra > 0)) {
      throw new Error(
        `content_font_texts drifted from content_instances (#1882): ${d.missing} missing, ${d.extra} extra. ` +
          "A write went past the triggers of migration 1110 " +
          "(a disabled trigger, a write into the table itself); themes.rebuild_content_font_texts repairs it.",
      );
    }
  } finally {
    await sql.end();
  }
}

/**
 * Third review of #1883 — the per-file reset, for a file that needs a fresh
 * database more than once (the chain oracle starts every seed from one, so
 * a seed that fails runs alone exactly as it ran among the others).
 */
export async function resetTestDatabases(): Promise<void> {
  if (!ADMIN_URL || !PUBLIC_URL || !RESET_OPTED_IN)
    throw new Error(
      "resetTestDatabases: needs the database URLs and CAELO_TEST_DB_RESET=1 (bun run test sets both)",
    );
  await Promise.all([
    resetDatabase(ADMIN_URL, ADMIN_PRESERVE),
    resetDatabase(PUBLIC_URL, PUBLIC_PRESERVE),
  ]);
}

if (ADMIN_URL && PUBLIC_URL && RESET_OPTED_IN) {
  beforeAll(async () => {
    await Promise.all([
      resetDatabase(ADMIN_URL, ADMIN_PRESERVE),
      resetDatabase(PUBLIC_URL, PUBLIC_PRESERVE),
    ]);
  });
  afterAll(async () => {
    await Promise.all([
      assertNoDoubleEncodedJsonb(ADMIN_URL),
      assertNoDoubleEncodedJsonb(PUBLIC_URL),
      assertDraftHeadConsistent(ADMIN_URL),
      assertContentInstanceRefsExact(ADMIN_URL),
      assertSnapshotRefsExact(ADMIN_URL),
      assertPageSearchWordsExact(ADMIN_URL),
      assertContentValueHashesExact(ADMIN_URL),
      assertContentFontTextsExact(ADMIN_URL),
    ]);
  });
} else if (ADMIN_URL && PUBLIC_URL) {
  // URLs present but no opt-in: say so once, so an integration file run
  // directly (dirty-data flakes possible) is explainable at a glance.
  console.warn(
    "[test-preload] DB URLs set but CAELO_TEST_DB_RESET != 1 — per-file DB reset DISABLED. " +
      "Unit tests are unaffected; integration files may see pre-existing rows. " +
      "Use `bun run test` (or set CAELO_TEST_DB_RESET=1) for the destructive per-file reset.",
  );
}
