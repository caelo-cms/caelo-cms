// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the rows-read test's fixture: one shape, grown in place
 * from the small size to the large one (10x along every history
 * dimension, not only pages):
 *
 * | dimension                          | small | large |
 * |------------------------------------|-------|-------|
 * | pages (each with a placement)      | 1k    | 10k   |
 * | pending snapshots on the draft     | 2k    | 20k   |
 * | open chats on the draft            | 20    | 200   |
 * | lists, media, plugin row snapshots | n     | 10n   |
 * | staged snapshots                   | 20k   | 200k  |
 *
 * Volume is bulk SQL (creating 10,000 pages through `pages.create` would
 * measure `pages.create`); structure — the module, the chats — goes
 * through the real operations.
 */

import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { seedHistoryShape } from "./history-shape.js";

/** One fixture size. */
export interface FixtureSize {
  readonly pages: number;
  readonly pending: number;
  readonly chats: number;
  readonly lists: number;
  readonly media: number;
  readonly pluginRows: number;
  readonly staged: number;
}

export const SMALL: FixtureSize = {
  pages: 1_000,
  pending: 2_000,
  chats: 20,
  lists: 20,
  media: 100,
  pluginRows: 200,
  staged: 20_000,
};

/** {@link SMALL} times ten, every dimension. */
export const LARGE: FixtureSize = Object.fromEntries(
  Object.entries(SMALL).map(([k, v]) => [k, v * 10]),
) as unknown as FixtureSize;

export const RR_PREFIX = "rr1267-";

/**
 * What the inputs registry needs to name real rows. The read targets carry
 * no history of their own, at either size, so a read of them measures what
 * the SITE adds; the write targets are fresh per size, so both sizes write
 * an entity in the same state.
 */
export interface FixtureRefs {
  readonly moduleId: string;
  readonly pageId: string;
  readonly instanceId: string;
  readonly write: {
    readonly moduleId: string;
    readonly pageId: string;
    readonly instanceId: string;
  };
  readonly listId: string;
  readonly mediaId: string;
  readonly chatSessionId: string;
  readonly chatBranchId: string;
  readonly chat: ExecutionContext;
  /** #1721 — a running Stage audit (a plugin's batch calls read pages by it). */
  readonly auditRunId: string;
  /**
   * #1852 — the chat of the isolated branch that holds a change consumer's
   * pending plugin rows; only the history phases have one.
   */
  readonly isolatedChatSessionId?: string;
}

const ACTOR = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: ACTOR, actorKind: "system", requestId: "rows-read" };

async function asSystem<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

/** The snapshot tables the fixture bulk-loads (journal trigger off while it does). */
const HISTORY_TABLES = [
  "site_snapshots",
  "page_snapshots",
  "content_instance_snapshots",
  "page_layout_snapshots",
  "plugin_row_snapshots",
] as const;

/**
 * A pending page change on the draft rewrites the page's content too, as
 * an agent's edit does: every pending header gets a content-instance
 * snapshot of the page's own instance (with a body the size of a real
 * article, so a read that sorts states pays for them) and a page-layout
 * snapshot placing it. Headers that have them already are skipped.
 */
async function pendingContentHistory(tx: SQL, moduleId: string): Promise<void> {
  await tx.unsafe(`
    WITH hp AS (
      SELECT ss.id AS header, ps.page_id, pm.content_instance_id AS ci
        FROM site_snapshots ss
        JOIN page_snapshots ps ON ps.site_snapshot_id = ss.id
        JOIN page_modules pm ON pm.page_id = ps.page_id AND pm.position = 0
       WHERE ss.description LIKE '${RR_PREFIX}pending%'
         AND NOT EXISTS (SELECT 1 FROM content_instance_snapshots c WHERE c.site_snapshot_id = ss.id)),
    c AS (
      INSERT INTO content_instance_snapshots (id, site_snapshot_id, content_instance_id, state)
      SELECT ${stableId("'cis-' || header::text")}, header, ci,
             jsonb_build_object('schemaVersion', 1, 'moduleId', '${moduleId}', 'slug', null,
                                'displayName', null, 'version', 2, 'deletedAt', null,
                                'values', jsonb_build_object('heading', 'Rewritten ' || header::text,
                                                             'body', repeat('<p>Body text.</p>', 120)))
        FROM hp
      RETURNING 1)
    INSERT INTO page_layout_snapshots (id, site_snapshot_id, page_id, state)
    SELECT ${stableId("'pls-' || header::text")}, header, page_id,
           jsonb_build_object('schemaVersion', 1, 'blocks', jsonb_build_array(jsonb_build_object(
             'blockName', 'content', 'moduleIds', jsonb_build_array('${moduleId}', '${moduleId}'),
             'placements', jsonb_build_array(
               jsonb_build_object('moduleId', '${moduleId}', 'contentInstanceId', ci::text, 'syncMode', 'unsynced'),
               jsonb_build_object('moduleId', '${moduleId}', 'contentInstanceId', ${SHARED_INSTANCE}::text,
                                  'syncMode', 'synced')))))
      FROM hp`);
}

/**
 * A uuid the same on every run, for the SQL expression `seed`. The bar
 * compares buffer counts, and with `gen_random_uuid()` the ids decided
 * which pages a keyset read lists (bulk rows share one `created_at`, so
 * the id orders them), how their keys sat on the index leaves and which
 * rows shared a heap page: 842–928 buffers on unchanged code (#1441).
 */
function stableId(seed: string): string {
  return `overlay(overlay(md5(${seed}) placing '4' from 13) placing '8' from 17)::uuid`;
}

/** The instance every fixture page places second (SQL expression). */
const SHARED_INSTANCE = stableId("'shared-ci'");

async function count(url: string, query: string): Promise<number> {
  const rows = await asSystem(url, (tx) => tx.unsafe(query) as Promise<{ n: number }[]>);
  return rows[0]?.n ?? 0;
}

/**
 * Grow the fixture to `size` (from empty or from a smaller size) and
 * return the rows the inputs name. Idempotent per size.
 */
export async function growFixture(
  deps: { adapter: DatabaseAdapter; registry: OperationRegistry; adminUrl: string },
  size: FixtureSize,
  /** Names the write targets: a later measurement of the same size gets fresh ones. */
  writeTag = `w-${size.pages}`,
): Promise<FixtureRefs> {
  const url = deps.adminUrl;
  const op = async <T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> => {
    const r = await execute(deps.registry, deps.adapter, ctx, name, input);
    if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  };

  const existing = await asSystem(
    url,
    (tx) =>
      tx`SELECT id::text AS id FROM modules WHERE slug = ${`${RR_PREFIX}article`}` as Promise<
        { id: string }[]
      >,
  );
  const moduleId =
    existing[0]?.id ??
    (
      await op<{ moduleId: string }>(SYS, "modules.create", {
        slug: `${RR_PREFIX}article`,
        displayName: "Article",
        html: "<article><h2>{{heading}}</h2>{{{body}}}</article>",
        fields: [
          { name: "heading", label: "Heading", kind: "text" },
          { name: "body", label: "Body", kind: "richtext" },
        ],
      })
    ).moduleId;

  const defaults = await asSystem(
    url,
    (tx) =>
      // #1276: no stored default type or template; the migration-seeded
      // home template and the `home` page type 0351 made for it.
      tx`SELECT t.id::text AS t, pt.id::text AS pt
           FROM templates t, page_types pt
          WHERE t.slug = 'home-template' AND t.deleted_at IS NULL
            AND pt.slug = 'home' AND pt.chat_branch_id IS NULL AND pt.deleted_at IS NULL` as Promise<
        { t: string; pt: string }[]
      >,
  );
  const templateId = defaults[0]?.t ?? "";
  const pageTypeId = defaults[0]?.pt ?? "";
  if (!templateId || !pageTypeId) throw new Error("home template / home page type seed missing");

  // Chats: open, bound to the shared draft.
  const chatsNow = await count(
    url,
    `SELECT count(*)::int AS n FROM chat_sessions WHERE title LIKE '${RR_PREFIX}%' AND archived_at IS NULL`,
  );
  for (let i = chatsNow; i < size.chats; i++) {
    await op(SYS, "chat.create_session", { title: `${RR_PREFIX}chat-${i}` });
  }
  const chats = await asSystem(
    url,
    (tx) =>
      tx`SELECT id::text AS id, chat_branch_id::text AS branch FROM chat_sessions
          WHERE title LIKE ${`${RR_PREFIX}%`} AND archived_at IS NULL ORDER BY created_at` as Promise<
        { id: string; branch: string }[]
      >,
  );
  const first = chats[0];
  // The chat the per-chat reads measure: it owns its block of pending
  // changes and nothing else — the writes run as `first`, so the small
  // run's writes do not grow what the large run reads.
  const reader = chats[1];
  if (!first || !reader) throw new Error("no fixture chat");

  await asSystem(url, async (tx) => {
    const pagesNow =
      (
        (await tx`SELECT count(*)::int AS n FROM pages WHERE slug LIKE ${`${RR_PREFIX}p-%`}`) as {
          n: number;
        }[]
      )[0]?.n ?? 0;
    // #1674 — one instance every page also places (synced), as a
    // site-wide call to action is: its placements grow with the site, so a
    // read of the page's content that lists them shows here.
    await tx.unsafe(`
      INSERT INTO content_instances (id, module_id, "values")
      VALUES (${SHARED_INSTANCE}, '${moduleId}',
              jsonb_build_object('heading', 'Shared call to action', 'body', '<p>Shared</p>'))
      ON CONFLICT (id) DO NOTHING`);
    if (pagesNow < size.pages) {
      await tx.unsafe(`
        WITH p AS (
          INSERT INTO pages (id, slug, title, short_title, template_id, page_type_id, page_type_confirmed, current_path, status)
          SELECT ${stableId("'page-' || i")}, '${RR_PREFIX}p-' || i, 'Page ' || i, 'Page ' || i, '${templateId}', '${pageTypeId}', true,
                 '/${RR_PREFIX}p-' || i, 'published'
            FROM generate_series(${pagesNow + 1}, ${size.pages}) i
          RETURNING id, title),
        ci AS (
          INSERT INTO content_instances (id, module_id, "values")
          SELECT ${stableId("'ci-' || p.id::text")}, '${moduleId}', jsonb_build_object('heading', p.title, 'body', '<p>Body</p>') FROM p
          RETURNING id),
        pairs AS (
          SELECT p.id AS page_id, c.id AS ci_id
            FROM (SELECT id, row_number() OVER () AS n FROM p) p
            JOIN (SELECT id, row_number() OVER () AS n FROM ci) c USING (n))
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT page_id, 'content', 0, '${moduleId}'::uuid, ci_id, 'unsynced' FROM pairs
        UNION ALL
        SELECT page_id, 'content', 1, '${moduleId}'::uuid, ${SHARED_INSTANCE}, 'synced' FROM pairs`);
    }
    const listsNow =
      (
        (await tx`SELECT count(*)::int AS n FROM lists WHERE slug LIKE ${`${RR_PREFIX}%`}`) as {
          n: number;
        }[]
      )[0]?.n ?? 0;
    if (listsNow < size.lists) {
      await tx.unsafe(`
        INSERT INTO lists (id, slug, name, purpose, list_type_id, items)
        SELECT ${stableId("'list-' || i")}, '${RR_PREFIX}l-' || i, 'List ' || i, 'Fixture list',
               (SELECT id FROM list_types WHERE slug = 'menu' AND deleted_at IS NULL),
               jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'node', 'entry',
                 'values', jsonb_build_object('label', 'Entry ' || i)))
          FROM generate_series(${listsNow + 1}, ${size.lists}) i`);
    }
    const mediaNow =
      (
        (await tx`SELECT count(*)::int AS n FROM media_assets WHERE slug LIKE ${`${RR_PREFIX}%`}`) as {
          n: number;
        }[]
      )[0]?.n ?? 0;
    if (mediaNow < size.media) {
      await tx.unsafe(`
        INSERT INTO media_assets (sha256, original_name, mime, size_bytes, storage_key, created_by, slug, alt)
        SELECT md5(i::text) || md5(i::text), 'm' || i || '.png', 'image/png', 1, 'rr/' || i,
               '${ACTOR}', '${RR_PREFIX}m-' || i, 'Image ' || i
          FROM generate_series(${mediaNow + 1}, ${size.media}) i`);
    }
    // History: staged headers (main line) and pending ones on the draft,
    // each with a page snapshot, spread over the pages and the chats.
    // Pending snapshots go to the chats in blocks of `perChat`, so every
    // chat owns the same number at both sizes (the draft grows by more
    // chats, not by more changes per chat) — #1268's per-chat reads cost
    // what the chat changed. Staged ones are spread round-robin. Growing,
    // both go to the pages without history first (#1269): otherwise the
    // oldest pages gathered more chats' pending states at each size, and a
    // read of them measured that instead of the site.
    const chatArray = `ARRAY['${chats.map((c) => c.id).join("','")}']::uuid[]`;
    const perChat = Math.floor(SMALL.pending / SMALL.chats);
    const snapshotsOf = async (what: "staged" | "pending", target: number) => {
      const now =
        (
          (await tx.unsafe(
            `SELECT count(*)::int AS n FROM site_snapshots WHERE description = '${RR_PREFIX}${what}'`,
          )) as { n: number }[]
        )[0]?.n ?? 0;
      if (now >= target) return;
      await tx.unsafe(`
        WITH pg0 AS (SELECT p.id, p.slug, p.title,
                            EXISTS (SELECT 1 FROM page_snapshots ps
                                      JOIN site_snapshots ss ON ss.id = ps.site_snapshot_id
                                     WHERE ps.page_id = p.id AND ss.description = '${RR_PREFIX}${what}') AS had
                       FROM pages p
                      WHERE p.slug LIKE '${RR_PREFIX}p-%' AND p.slug <> '${RR_PREFIX}p-1'),
             -- New history goes to the pages that have none yet first, so
             -- a page carries as many snapshots on the large fixture as on
             -- the small one: the site grows, not the changes per page.
             fresh AS (SELECT count(*) FILTER (WHERE NOT had) AS n FROM pg0),
             pg AS (SELECT id, slug, title, row_number() OVER (ORDER BY id) AS rn FROM pg0
                     WHERE NOT had OR (SELECT n FROM fresh) = 0),
             cnt AS (SELECT count(*) AS c FROM pg),
             h AS (
               INSERT INTO site_snapshots (id, actor_id, op_kind, description, chat_task_id, chat_branch_id,
                                           created_at, staged_at)
               SELECT ${stableId(`'${what}-' || i`)}, '${ACTOR}', 'pages.update', '${RR_PREFIX}${what}',
                      (${chatArray})[${what === "pending" ? `1 + (i - 1) / ${perChat}` : `1 + i % ${chats.length}`}], '${first.branch}',
                      now() - ((${target} - i) || ' seconds')::interval - interval '2 days',
                      ${what === "staged" ? `now() - ((${target} - i) || ' seconds')::interval - interval '1 day'` : "NULL"}
                 FROM generate_series(${now + 1}, ${target}) i
               RETURNING id, created_at)
        INSERT INTO page_snapshots (id, site_snapshot_id, page_id, state)
        SELECT ${stableId("'ps-' || h.id::text")}, h.id, pg.id,
               jsonb_build_object('schemaVersion', 1, 'slug', pg.slug, 'title', pg.title || ' (h)',
                                  'shortTitle', pg.title, 'templateId', '${templateId}', 'status', 'published',
                                  'version', 1, 'deletedAt', null, 'parentPageId', null,
                                  'pageTypeId', '${pageTypeId}', 'pageTypeConfirmed', true, 'properties', '{}'::jsonb, 'terms', '[]'::jsonb)
          FROM (SELECT id, row_number() OVER (ORDER BY created_at) AS n FROM h) h
         CROSS JOIN cnt
          JOIN pg ON pg.rn = 1 + (h.n % cnt.c)`);
    };
    // Bulk history is loaded without journal rows, inside this transaction
    // only: in production snapshots this old are past the journal's
    // retention, so their rows would be gone; and the per-row previous-
    // snapshot lookup of a 200k-row bulk insert is not what is measured.
    // The previous release's site-view trigger (0394) is a DEFERRED
    // constraint trigger, kept until 0442: its events would be pending
    // at the ALTER TABLE below ("pending trigger events"). Firing it per
    // statement in this transaction keeps it running, just not deferred.
    await tx.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
    for (const t of HISTORY_TABLES) {
      await tx.unsafe(`ALTER TABLE ${t} DISABLE TRIGGER caelo_journal_insert`);
    }
    await snapshotsOf("staged", size.staged);
    await snapshotsOf("pending", size.pending);
    await pendingContentHistory(tx, moduleId);
    // Plugin row snapshots of a plugin that is not installed: history any
    // per-plugin read must not scan.
    const rowsNow =
      (
        (await tx.unsafe(
          `SELECT count(*)::int AS n FROM plugin_row_snapshots WHERE table_name = 'rr_rows'`,
        )) as { n: number }[]
      )[0]?.n ?? 0;
    if (rowsNow < size.pluginRows) {
      await tx.unsafe(`
        WITH pl AS (
          INSERT INTO plugins (id, slug, version, tier, status, manifest_json, manifest_signature, submitted_by)
          VALUES ('00000000-0000-4000-8000-000000001267', 'rr1267-history', '0.1.0', 1, 'disabled',
                  '{}'::jsonb, 'fixture', '${ACTOR}')
          ON CONFLICT (id) DO NOTHING RETURNING id),
        h AS (
          INSERT INTO site_snapshots (actor_id, op_kind, description, chat_branch_id)
          VALUES ('${ACTOR}', 'pages.update', '${RR_PREFIX}plugin-rows', '${first.branch}')
          RETURNING id)
        INSERT INTO plugin_row_snapshots (site_snapshot_id, plugin_id, schema_name, table_name, row_id, state)
        SELECT h.id, '00000000-0000-4000-8000-000000001267', 'plugin_rr', 'rr_rows', ${stableId("'row-' || i")}, '{}'::jsonb
          FROM h, generate_series(${rowsNow + 1}, ${size.pluginRows}) i`);
    }
    for (const t of HISTORY_TABLES) {
      await tx.unsafe(`ALTER TABLE ${t} ENABLE TRIGGER caelo_journal_insert`);
    }
  });
  // Statistics like a site that grew to this size (autovacuum would do it).
  await asSystem(url, async (tx) => {
    for (const t of [
      "pages",
      "page_modules",
      "content_instances",
      "site_snapshots",
      "page_snapshots",
      "content_instance_snapshots",
      "page_layout_snapshots",
      "lists",
      "media_assets",
      "plugin_row_snapshots",
      "chat_sessions",
      "draft_pending_entities",
      // The page search's word tables (0612), filled by the pages' and the
      // draft head's triggers during the bulk load: without statistics the
      // planner takes them for empty and scans them whole.
      "page_search_words",
      "draft_pending_page_words",
      // The content value hashes (0658), filled by the instances' and the
      // draft head's triggers during the bulk load.
      "content_value_hashes",
      "draft_pending_content_value_hashes",
    ]) {
      await tx.unsafe(`ANALYZE ${t}`);
    }
  });

  // Write targets, fresh per size.
  const tag = writeTag;
  const writeModule = await op<{ moduleId: string }>(SYS, "modules.create", {
    slug: `${RR_PREFIX}${tag}`,
    displayName: "Write target",
    html: "<p>{{heading}}</p>",
    fields: [{ name: "heading", label: "Heading", kind: "text" }],
  });
  const written = await asSystem(
    url,
    (tx) =>
      tx.unsafe(`
        WITH p AS (
          INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, current_path, status)
          VALUES ('${RR_PREFIX}${tag}', 'Write target', 'Write target', '${templateId}', '${pageTypeId}', true,
                  '/${RR_PREFIX}${tag}', 'published')
          RETURNING id),
        ci AS (
          INSERT INTO content_instances (module_id, "values")
          VALUES ('${writeModule.moduleId}', '{"heading": "Write target"}'::jsonb) RETURNING id),
        pm AS (
          INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
          SELECT p.id, 'content', 0, '${writeModule.moduleId}', ci.id, 'unsynced' FROM p, ci
          RETURNING page_id, content_instance_id)
        SELECT page_id::text AS page_id, content_instance_id::text AS instance_id FROM pm`) as Promise<
        { page_id: string; instance_id: string }[]
      >,
  );
  const w = written[0];
  if (!w) throw new Error("rows-read fixture: write target missing");
  // One page whose title no other page starts a word of, on every size:
  // the page search for it is the same request on both fixtures.
  await asSystem(url, (tx) =>
    tx.unsafe(`
      INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, current_path, status)
      SELECT '${RR_PREFIX}search-target', 'Zebrafinch landing', 'Zebrafinch landing', '${templateId}',
             '${pageTypeId}', true, '/${RR_PREFIX}search-target', 'published'
       WHERE NOT EXISTS (SELECT 1 FROM pages WHERE slug = '${RR_PREFIX}search-target')`),
  );

  const refs = await asSystem(
    url,
    (tx) =>
      tx`SELECT
          (SELECT id::text FROM pages WHERE slug = ${`${RR_PREFIX}p-1`}) AS page_id,
          (SELECT pm.content_instance_id::text FROM page_modules pm JOIN pages p ON p.id = pm.page_id
            WHERE p.slug = ${`${RR_PREFIX}p-1`} AND pm.position = 0) AS instance_id,
          (SELECT id::text FROM lists WHERE slug = ${`${RR_PREFIX}l-1`}) AS list_id,
          (SELECT id::text FROM media_assets WHERE slug = ${`${RR_PREFIX}m-1`}) AS media_id` as Promise<
        { page_id: string; instance_id: string; list_id: string; media_id: string }[]
      >,
  );
  const r = refs[0];
  if (!r?.page_id || !r.instance_id || !r.list_id || !r.media_id) {
    throw new Error("rows-read fixture: reference rows missing");
  }
  // #1287 — the read target nests one child instance, so the reads of its
  // nested content (`page_module_content.list_for_page`) look up the
  // child's parents across every instance of the site. Added once; the
  // large size reads the same child.
  await asSystem(url, (tx) =>
    tx.unsafe(`
      WITH target AS (
        SELECT id FROM content_instances
         WHERE id = '${r.instance_id}' AND NOT ("values" ? 'card')),
      child AS (
        INSERT INTO content_instances (module_id, "values")
        SELECT '${moduleId}', '{"heading": "Nested card"}'::jsonb FROM target
        RETURNING id)
      UPDATE content_instances ci
         SET "values" = ci."values" || jsonb_build_object('card',
               jsonb_build_object('moduleId', '${moduleId}', 'contentInstanceId', child.id::text))
        FROM child
       WHERE ci.id = '${r.instance_id}'`),
  );
  // #1721 — one running audit of a staging build, added once: both sizes
  // ask the same run about the same pages.
  const audit = await asSystem(
    url,
    (tx) =>
      tx.unsafe(`
        WITH new_target AS (
          INSERT INTO deploy_targets (name, env, out_dir)
          SELECT '${RR_PREFIX}audit-staging', 'staging', '/tmp/rr-audit'
           WHERE NOT EXISTS (SELECT 1 FROM deploy_targets WHERE name = '${RR_PREFIX}audit-staging')
          RETURNING id),
        -- The target may outlive its runs (a test reset keeps the targets).
        target AS (
          SELECT id FROM new_target
          UNION ALL
          SELECT id FROM deploy_targets WHERE name = '${RR_PREFIX}audit-staging'),
        have AS (
          SELECT q.id FROM quality_audit_runs q
            JOIN deploy_runs d ON d.id = q.deploy_run_id
           WHERE d.target_id IN (SELECT id FROM target)
           LIMIT 1),
        run AS (
          INSERT INTO deploy_runs (target_id, actor_id, status)
          SELECT (SELECT id FROM target LIMIT 1), '${ACTOR}', 'succeeded'
           WHERE NOT EXISTS (SELECT 1 FROM have)
          RETURNING id),
        audit AS (
          INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, started_at)
          SELECT id, '${ACTOR}', 'running', '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now()
            FROM run RETURNING id)
        SELECT id::text AS id FROM audit
        UNION ALL
        SELECT id::text FROM have`) as Promise<{ id: string }[]>,
  );
  const auditRunId = audit[0]?.id;
  if (!auditRunId) throw new Error("rows-read fixture: audit run missing");
  return {
    auditRunId,
    moduleId,
    pageId: r.page_id,
    instanceId: r.instance_id,
    write: { moduleId: writeModule.moduleId, pageId: w.page_id, instanceId: w.instance_id },
    listId: r.list_id,
    mediaId: r.media_id,
    chatSessionId: reader.id,
    chatBranchId: first.branch,
    chat: {
      actorId: ACTOR,
      actorKind: "ai",
      requestId: "rows-read-chat",
      chatBranchId: first.branch,
      chatTaskId: first.id,
    },
  };
}

/** A history phase: how much closed history the site holds, relative to a real install's per page. */
export interface HistoryPhase {
  readonly name: string;
  /** History per page, as a share of searchVIU's (history-shape.ts). */
  readonly factor: number;
  /** The first phase also writes what is pending; a later one adds closed history only. */
  readonly pending: boolean;
}

/**
 * The history phases, on top of {@link LARGE}: the same site and the same
 * pending changes, with a real install's closed history (main-line plugin
 * writes, Stage merges recording a hundred states under one header,
 * content-instance edits a Stage has merged; history-shape.ts) once and
 * then ten times over. 14,000 and 143,000 snapshot headers: small next to
 * a real site's, enough for a read of the whole history to show.
 */
export const HISTORY_PHASES: readonly [HistoryPhase, HistoryPhase] = [
  { name: "h1", factor: 0.01, pending: true },
  { name: "h10", factor: 0.09, pending: false },
];

/** The snapshot tables a history phase bulk-loads (journal trigger off while it does). */
const SHAPE_TABLES = [...HISTORY_TABLES, "module_snapshots", "list_snapshots"] as const;

/** The plugin (not installed) whose row states the history phases write. */
const HISTORY_PLUGIN_ID = "00000000-0000-4000-8000-000000001267";

/**
 * Add one history phase to the {@link LARGE} fixture and return the rows
 * the inputs name, with fresh write targets.
 */
export async function growHistory(
  deps: { adapter: DatabaseAdapter; registry: OperationRegistry; adminUrl: string },
  phase: HistoryPhase,
  /** The size the fixture was grown to (the history is scaled by its pages). */
  size: FixtureSize = LARGE,
): Promise<FixtureRefs> {
  const url = deps.adminUrl;
  const chats = await asSystem(
    url,
    (tx) =>
      tx`SELECT id::text AS id, chat_branch_id::text AS branch, branch_kind FROM chat_sessions
          WHERE title LIKE ${`${RR_PREFIX}%`} AND archived_at IS NULL ORDER BY created_at` as Promise<
        { id: string; branch: string; branch_kind: string }[]
      >,
  );
  const draftChats = chats.filter((c) => c.branch_kind === "draft");
  const draftBranch = draftChats[0]?.branch;
  if (!draftBranch) throw new Error("rows-read history: grow the fixture first");
  let isolated = chats.find((c) => c.branch_kind === "experiment")?.branch;
  if (!isolated) {
    const r = await execute(deps.registry, deps.adapter, SYS, "chat.create_session", {
      title: `${RR_PREFIX}experiment`,
      isolation: "experiment",
    });
    if (!r.ok) throw new Error(`chat.create_session: ${JSON.stringify(r.error)}`);
    isolated = (r.value as { chatBranchId: string }).chatBranchId;
  }
  const isolatedBranch = isolated;
  await asSystem(url, async (tx) => {
    await tx.unsafe("SET LOCAL statement_timeout = 0");
    await tx.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
    for (const t of SHAPE_TABLES) {
      await tx.unsafe(`ALTER TABLE ${t} DISABLE TRIGGER caelo_journal_insert`);
    }
    await seedHistoryShape({
      tx,
      pages: size.pages,
      factor: phase.factor,
      generation: `${RR_PREFIX}${phase.name}`,
      pending: phase.pending,
      actorId: ACTOR,
      // The first chat writes, the second is the one the per-chat reads
      // measure: neither gets history of its own here.
      chats: draftChats.slice(2).map((c) => c.id),
      draftBranchId: draftBranch,
      isolatedBranchId: isolatedBranch,
      pluginTables: [
        // Many rows with a few states each, and a report of few rows
        // rewritten at every Stage (searchVIU's mix).
        {
          pluginId: HISTORY_PLUGIN_ID,
          schema: "plugin_rr",
          table: "rr_hosts",
          rows: 20_000,
          share: 35,
        },
        {
          pluginId: HISTORY_PLUGIN_ID,
          schema: "plugin_rr",
          table: "rr_report",
          rows: 200,
          share: 65,
        },
      ],
    });
    for (const t of SHAPE_TABLES) {
      await tx.unsafe(`ALTER TABLE ${t} ENABLE TRIGGER caelo_journal_insert`);
    }
    // The builds of those Stages: site builds on the staging target
    // (searchVIU: 486 runs for 418 merges), one in seven failed. What asks
    // for "the newest runs", "the last build" or "a failed target" must
    // not read them all.
    // A later phase's runs are older than the ones there: history grows
    // behind the newest runs, which stay the same rows.
    const runs = Math.round(size.pages * phase.factor * 20);
    await tx.unsafe(`
      WITH have AS (SELECT count(*) AS n FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
                     WHERE t.name = 'staging')
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, finished_at, page_count,
                               build_id, build_kind)
      SELECT ${stableId(`'${RR_PREFIX}run-${phase.name}-' || i`)}, t.id, '${ACTOR}',
             CASE WHEN i % 7 = 0 THEN 'failed' ELSE 'succeeded' END,
             now() - ((have.n + i) || ' minutes')::interval - interval '1 day',
             now() - ((have.n + i) || ' minutes')::interval - interval '1 day', ${size.pages},
             '${RR_PREFIX}build-${phase.name}-' || i, 'site'
        FROM deploy_targets t, have, generate_series(1, ${runs}) i
       WHERE t.name = 'staging'
      ON CONFLICT (id) DO NOTHING`);
  });
  await asSystem(url, async (tx) => {
    for (const t of [
      ...SHAPE_TABLES,
      "draft_pending_entities",
      "content_instance_snapshot_refs",
      "deploy_runs",
    ]) {
      await tx.unsafe(`ANALYZE ${t}`);
    }
  });
  const refs = await growFixture(deps, size, `history-${phase.name}`);
  const isolatedChat = await asSystem(
    url,
    (tx) =>
      tx`SELECT id::text AS id FROM chat_sessions
          WHERE chat_branch_id = ${isolatedBranch}::uuid ORDER BY created_at LIMIT 1` as Promise<
        { id: string }[]
      >,
  );
  return { ...refs, isolatedChatSessionId: isolatedChat[0]?.id };
}

/**
 * Remove the fixture's staging target with its runs and audits. A test
 * reset keeps `deploy_targets` (seed data), so a test file of the main
 * integration tier that grew the fixture must take its target away again:
 * a second staging target changes what later files see ("several staging
 * targets exist").
 */
export async function removeFixtureDeployTarget(adminUrl: string): Promise<void> {
  await asSystem(adminUrl, async (tx) => {
    const target = `(SELECT id FROM deploy_targets WHERE name = '${RR_PREFIX}audit-staging')`;
    await tx.unsafe(`
      DELETE FROM quality_audit_runs
       WHERE deploy_run_id IN (SELECT id FROM deploy_runs WHERE target_id IN ${target})`);
    await tx.unsafe(`DELETE FROM deploy_runs WHERE target_id IN ${target}`);
    await tx.unsafe(`DELETE FROM deploy_targets WHERE name = '${RR_PREFIX}audit-staging'`);
  });
}
