// SPDX-License-Identifier: MPL-2.0

/**
 * The edit history of a real install, per page — measured on searchVIU on
 * 2026-12-01 (362 pages, 51,927 snapshot headers, cms_admin 539 MB), the
 * day its db-f1-micro stalled twice.
 *
 * The scale-gate fixture's own history is page snapshots on the shared
 * draft only. A real site's history looks different, and the difference is
 * what the stalls came from:
 *
 * - **most headers are main-line plugin writes** (a plugin's change
 *   consumer or Stage hook writing its own rows: 18,377 of 51,927), which
 *   no Stage ever closes — `staged_at` stays NULL on them for good;
 * - **a Stage's merge records every merged entity under one main-line
 *   header** (about 125 content-instance states per merge header);
 * - **the draft's staged history is content-instance edits** (19,354 of
 *   its 29,517 staged headers), not page edits;
 * - **an isolated branch carries thousands of pending plugin rows nobody
 *   owns** (a change consumer dispatched on an experiment branch);
 * - **a page is about 37 content instances** (sections that nest cards),
 *   not one.
 *
 * {@link addNestedContent} and {@link seedHistoryShape} add exactly that to
 * a seeded fixture, scaled by a page count (`pages`) and by `factor` (1 =
 * searchVIU's history per page), so the same shape exists at 362 and at
 * 50,000 pages. Bulk SQL, like the rest of a fixture's volume. Two
 * fixtures use it: the scale gate's (`scripts/scale-gate/fixture.ts
 * --history searchviu`) and the rows-read test's history phases
 * (`fixture.ts` next to this file), which grow the closed history tenfold
 * under an unchanged site and hold every measured operation flat.
 */

import type { SQL } from "bun";

/** searchVIU's rows per page (its counts divided by 362). */
export const SEARCHVIU_PER_PAGE = {
  /** Sections a page places besides its article, and the cards each nests. */
  sections: 4,
  cardsPerSection: 8,
  /** Main-line headers of plugin writes, and the plugin row states under them. */
  mainPluginHeaders: 50.8,
  mainPluginRows: 70.4,
  /** Main-line headers of a Stage's merge, and the states one records. */
  mainMergeHeaders: 1.15,
  mainMergeInstances: 96.5,
  mainMergePages: 6.9,
  mainMergeLayouts: 2.5,
  mainMergeModules: 2.8,
  mainMergeLists: 0.67,
  /** Main-line headers without entity rows of the kinds below (list types at every boot). */
  mainOtherHeaders: 1.3,
  /** The shared draft's staged history. */
  draftStagedHeaders: 81.5,
  draftStagedInstances: 70.7,
  draftStagedPluginRows: 16.4,
  draftStagedPages: 8.06,
  draftStagedLayouts: 2.7,
  draftStagedModules: 3.5,
  draftStagedLists: 0.15,
  /** What is pending on the shared draft right now. */
  draftPendingHeaders: 0.145,
  /** Pending plugin rows on an isolated branch, written outside any chat. */
  isolatedPendingHeaders: 6.5,
  /** A second isolated branch whose history is all staged. */
  isolatedStagedHeaders: 2,
} as const;

/** A plugin table whose row states the history holds. */
export interface HistoryPluginTable {
  readonly pluginId: string;
  readonly schema: string;
  readonly table: string;
  /** How many rows of the table the states are spread over. */
  readonly rows: number;
  /** Its share of the plugin row states, in percent (the shares add up to 100). */
  readonly share: number;
}

/** What {@link seedHistoryShape} needs from the fixture it extends. */
export interface HistoryShapeInput {
  /** A transaction running as `system`, statement timeout off. */
  readonly tx: SQL;
  /** The page count the amounts are scaled by. */
  readonly pages: number;
  /** History per page relative to searchVIU's (1 = the same). */
  readonly factor: number;
  /**
   * The page count what is pending is scaled by (default: `pages`). A
   * comparison of two site sizes gives both the same number here, so the
   * larger site has more pages and more closed history but the same open
   * work: what an editor or a Stage reads of pending changes follows the
   * work in progress, not the site.
   */
  readonly pendingPages?: number;
  /**
   * Names this call's rows: a second call with another generation adds
   * history to the same fixture instead of colliding with the first.
   */
  readonly generation: string;
  /**
   * Also write what is pending (the shared draft's open changes, the
   * isolated branch's plugin rows). False adds closed history only: what
   * a Stage merged, and the main line.
   */
  readonly pending: boolean;
  readonly actorId: string;
  /** Open chats on the shared draft. */
  readonly chats: readonly string[];
  readonly draftBranchId: string;
  /** The isolated branch that carries the pending plugin rows. */
  readonly isolatedBranchId: string;
  /**
   * The draft plugin rows' tables and their shares (adding up to 100).
   * Empty for a site with no plugin active (epic #1872's core baseline):
   * it has no plugin rows, so the history carries none.
   */
  readonly pluginTables: readonly HistoryPluginTable[];
}

/** What was written, for the fixture's log. */
export interface HistoryShapeReport {
  readonly headers: number;
  readonly instanceSnapshots: number;
  readonly pluginRowSnapshots: number;
}

/** A uuid derived from the SQL expression `seed`: the same on every run. */
function stableId(seed: string): string {
  return `overlay(overlay(md5(${seed}) placing '4' from 13) placing '8' from 17)::uuid`;
}

const WINDOW_SECONDS = 50 * 24 * 3600;

/**
 * searchVIU's content shape: every page places four sections, each nesting
 * eight cards (37 content instances and five placements per page, with the
 * page's own article). Call once, after the pages exist.
 */
export async function addNestedContent(
  tx: SQL,
  input: { readonly sectionModuleId: string; readonly cardModuleId: string },
): Promise<void> {
  const per = SEARCHVIU_PER_PAGE;
  // --- Content: four sections per page, each nesting eight cards.
  await tx.unsafe(`
    WITH pg AS MATERIALIZED (SELECT id, title FROM pages WHERE deleted_at IS NULL),
    cards AS (
      INSERT INTO content_instances (id, module_id, "values")
      SELECT ${stableId("'card-' || pg.id::text || '-' || s || '-' || c")}, '${input.cardModuleId}',
             jsonb_build_object('card_title', 'Card ' || c || ' of ' || pg.title,
                                'card_text', repeat('A sentence of card text. ', 6))
        FROM pg, generate_series(1, ${per.sections}) s, generate_series(1, ${per.cardsPerSection}) c
      RETURNING 1),
    sections AS (
      INSERT INTO content_instances (id, module_id, "values")
      SELECT ${stableId("'section-' || pg.id::text || '-' || s")}, '${input.sectionModuleId}',
             jsonb_build_object(
               'section_title', 'Section ' || s || ' of ' || pg.title,
               'cards', (SELECT jsonb_agg(jsonb_build_object(
                           'moduleId', '${input.cardModuleId}',
                           'contentInstanceId', ${stableId("'card-' || pg.id::text || '-' || s || '-' || c")}::text))
                           FROM generate_series(1, ${per.cardsPerSection}) c))
        FROM pg, generate_series(1, ${per.sections}) s
      RETURNING 1)
    INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
    SELECT pg.id, 'content', 10 + s, '${input.sectionModuleId}',
           ${stableId("'section-' || pg.id::text || '-' || s")}, 'unsynced'
      FROM pg, generate_series(1, ${per.sections}) s`);
}

/**
 * Add searchVIU's edit history to the seeded fixture. Call after the
 * pages, their content, the modules and the chats exist; call again with
 * another `generation` to add more.
 */
export async function seedHistoryShape(input: HistoryShapeInput): Promise<HistoryShapeReport> {
  const { tx, pages: n, factor } = input;
  const gen = input.generation;
  const per = SEARCHVIU_PER_PAGE;
  const count = (perPage: number, least = 1) => Math.max(least, Math.round(perPage * n * factor));

  // --- The entities the history is about, numbered so a row picks one by
  // index. Numbered by what they are (slug, module, content), not by their
  // random ids: every run of a size then gives the same pages, instances,
  // modules and lists the same history and the same pending edits, so a
  // flow that opens a given page measures the same work each run (the
  // flow budget, #1853). Rows alike in all of that are alike in content.
  await tx.unsafe(`
    DROP TABLE IF EXISTS sg_ci, sg_pg, sg_mod, sg_list;
    CREATE TEMP TABLE sg_ci ON COMMIT DROP AS
      SELECT ci.id, ci.module_id, ci.slug, ci.display_name, ci.version, ci."values",
             row_number() OVER (ORDER BY m.slug, ci.slug, ci."values"::text, ci.id) AS rn
        FROM content_instances ci JOIN modules m ON m.id = ci.module_id;
    CREATE UNIQUE INDEX ON sg_ci (rn);
    CREATE TEMP TABLE sg_pg ON COMMIT DROP AS
      SELECT p.*, row_number() OVER (ORDER BY p.slug, p.current_path, p.id) AS rn FROM pages p;
    CREATE UNIQUE INDEX ON sg_pg (rn);
    CREATE TEMP TABLE sg_mod ON COMMIT DROP AS
      SELECT m.*, row_number() OVER (ORDER BY m.slug, m.id) AS rn FROM modules m WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX ON sg_mod (rn);
    CREATE TEMP TABLE sg_list ON COMMIT DROP AS
      SELECT l.*, row_number() OVER (ORDER BY l.slug, l.id) AS rn FROM lists l WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX ON sg_list (rn);
    ANALYZE sg_ci; ANALYZE sg_pg; ANALYZE sg_mod; ANALYZE sg_list`);
  const size = async (table: string): Promise<number> =>
    ((await tx.unsafe(`SELECT count(*)::int AS n FROM ${table}`)) as { n: number }[])[0]?.n ?? 0;
  const [instances, pageRowsTotal, modules, lists] = [
    await size("sg_ci"),
    await size("sg_pg"),
    await size("sg_mod"),
    await size("sg_list"),
  ];
  if (instances === 0 || pageRowsTotal === 0 || modules === 0) {
    throw new Error("history shape: the fixture needs pages, content instances and modules first");
  }
  const shares = input.pluginTables.reduce((sum, t) => sum + t.share, 0);
  if (input.pluginTables.length > 0 && shares !== 100) {
    throw new Error("history shape: the pluginTables' shares must add up to 100");
  }
  let from = 0;
  const pluginValues = input.pluginTables
    .map((t) => {
      const lo = from;
      from += t.share;
      return `('${t.pluginId}'::uuid, '${t.schema}', '${t.table}', ${Math.max(1, t.rows)}, ${lo}, ${from})`;
    })
    .join(",\n            ");
  const firstPlugin = input.pluginTables[0];

  /** A header group: `count` headers spread over the history window. */
  const headers = async (
    group: string,
    total: number,
    spec: { opKind: string; branch: string | null; chats: boolean; staged: boolean },
  ): Promise<void> => {
    const chatTask = spec.chats
      ? `(ARRAY['${input.chats.join("','")}']::uuid[])[1 + i % ${input.chats.length}]`
      : "NULL";
    const created = `now() - ((${total} - i) * ${WINDOW_SECONDS / total}::float8) * interval '1 second'`;
    await tx.unsafe(`
      INSERT INTO site_snapshots (id, actor_id, op_kind, description, chat_task_id, chat_branch_id,
                                  created_at, staged_at)
      SELECT ${stableId(`'${gen}-${group}-' || i`)}, '${input.actorId}', '${spec.opKind}', 'history ${group}',
             ${chatTask}, ${spec.branch ? `'${spec.branch}'` : "NULL"}, ${created} - interval '2 hours',
             ${spec.staged ? `${created} - interval '1 hour'` : "NULL"}
        FROM generate_series(1, ${total}) i`);
  };
  /**
   * SQL of the header a group's row `j` hangs under: `rows` rows spread
   * over `under` of the group's `total` headers, evenly along the timeline.
   */
  const headerOf = (group: string, total: number, rows: number, under: number): string => {
    const u = Math.max(1, Math.min(under, total, rows));
    const perHeader = Math.ceil(rows / u);
    return `(SELECT id, created_at FROM site_snapshots WHERE id = ${stableId(
      `'${gen}-${group}-' || (1 + floor(((j - 1) / ${perHeader}) * ${total / u}::float8)::int)`,
    )})`;
  };
  const instanceRows = (group: string, total: number, rows: number, under: number) =>
    tx.unsafe(`
      INSERT INTO content_instance_snapshots (id, site_snapshot_id, content_instance_id, state, created_at)
      SELECT ${stableId(`'cis-${gen}-${group}-' || j`)}, h.id, ci.id,
             jsonb_build_object('schemaVersion', 1, 'moduleId', ci.module_id, 'slug', ci.slug,
                                'displayName', ci.display_name, 'version', ci.version, 'deletedAt', null,
                                'values', ci."values" || jsonb_build_object('edit_note', 'history ${group} ' || j)),
             h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN sg_ci ci ON ci.rn = 1 + (j::bigint * 7919) % ${instances}
        JOIN LATERAL ${headerOf(group, total, rows, under)} h ON true`);
  const pageState = `jsonb_build_object(
      'schemaVersion', 1, 'slug', p.slug, 'title', p.title || ' (history)', 'shortTitle', p.short_title,
      'templateId', p.template_id, 'status', p.status, 'version', p.version, 'deletedAt', null,
      'parentPageId', p.parent_page_id, 'pageTypeId', p.page_type_id,
      'pageTypeConfirmed', p.page_type_confirmed, 'properties', p.properties, 'terms', '[]'::jsonb)`;
  const pageRows = (group: string, total: number, rows: number, under: number) =>
    tx.unsafe(`
      INSERT INTO page_snapshots (id, site_snapshot_id, page_id, state, created_at)
      SELECT ${stableId(`'ps-${gen}-${group}-' || j`)}, h.id, p.id, ${pageState}, h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN sg_pg p ON p.rn = 1 + (j::bigint * 7919) % ${pageRowsTotal}
        JOIN LATERAL ${headerOf(group, total, rows, under)} h ON true`);
  const layoutRows = (group: string, total: number, rows: number, under: number) =>
    tx.unsafe(`
      INSERT INTO page_layout_snapshots (id, site_snapshot_id, page_id, state, created_at)
      SELECT ${stableId(`'pls-${gen}-${group}-' || j`)}, h.id, p.id,
             jsonb_build_object('schemaVersion', 1, 'blocks', jsonb_build_array(jsonb_build_object(
               'blockName', 'content',
               'moduleIds', (SELECT jsonb_agg(pm.module_id ORDER BY pm.position)
                               FROM page_modules pm WHERE pm.page_id = p.id AND pm.block_name = 'content'),
               'placements', (SELECT jsonb_agg(jsonb_build_object(
                                'moduleId', pm.module_id, 'contentInstanceId', pm.content_instance_id,
                                'syncMode', pm.sync_mode) ORDER BY pm.position)
                                FROM page_modules pm WHERE pm.page_id = p.id AND pm.block_name = 'content')))),
             h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN sg_pg p ON p.rn = 1 + (j::bigint * 7919) % ${pageRowsTotal}
        JOIN LATERAL ${headerOf(group, total, rows, under)} h ON true`);
  const moduleRows = (group: string, total: number, rows: number, under: number) =>
    tx.unsafe(`
      INSERT INTO module_snapshots (id, site_snapshot_id, module_id, state, created_at)
      SELECT ${stableId(`'ms-${gen}-${group}-' || j`)}, h.id, m.id,
             jsonb_build_object('schemaVersion', 1, 'slug', m.slug, 'displayName', m.display_name,
                                'type', m.type, 'html', m.html, 'css', m.css, 'js', m.js,
                                'fields', m.fields, 'deletedAt', null),
             h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN sg_mod m ON m.rn = 1 + (j::bigint * 7919) % ${modules}
        JOIN LATERAL ${headerOf(group, total, rows, under)} h ON true`);
  const listRows = (group: string, total: number, rows: number, under: number) =>
    tx.unsafe(`
      INSERT INTO list_snapshots (id, site_snapshot_id, list_id, state, created_at)
      SELECT ${stableId(`'ls-${gen}-${group}-' || j`)}, h.id, l.id,
             (SELECT s.state FROM list_snapshots s WHERE s.list_id = l.id ORDER BY s.created_at LIMIT 1),
             h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN sg_list l ON l.rn = 1 + (j::bigint * 7919) % ${lists}
        JOIN LATERAL ${headerOf(group, total, rows, under)} h ON true
       WHERE EXISTS (SELECT 1 FROM list_snapshots s WHERE s.list_id = l.id)`);
  /**
   * Plugin row states, spread over the given tables by their shares
   * (searchVIU: two thirds a module report of few rows rewritten at every
   * Stage, the rest many rows with a few states each). `distinctRows`
   * gives every state a row of its own, in the first table: a consumer's
   * first pass over a branch.
   */
  const pluginRows = (group: string, total: number, rows: number, distinctRows = false) =>
    tx.unsafe(`
      INSERT INTO plugin_row_snapshots (id, site_snapshot_id, plugin_id, schema_name, table_name, row_id,
                                        state, created_at)
      SELECT ${stableId(`'prs-${gen}-${group}-' || j`)}, h.id, k.plugin_id, k.schema_name, k.table_name,
             ${stableId("k.table_name || '-row-' || k.row_no")},
             jsonb_build_object('schemaVersion', 1, 'version', 1 + j % 50, 'deletedAt', null,
               'values', jsonb_build_object('id', ${stableId("k.table_name || '-row-' || k.row_no")},
                                            'note', 'history ${group} ' || j,
                                            'text', repeat('plugin row state ', 20))),
             h.created_at
        FROM generate_series(1, ${rows}) j
        JOIN LATERAL (
          ${
            distinctRows && firstPlugin
              ? `SELECT '${firstPlugin.pluginId}'::uuid AS plugin_id, '${firstPlugin.schema}' AS schema_name,
                        '${firstPlugin.table}' AS table_name, '${gen}-${group}-' || j AS row_no`
              : `SELECT v.plugin_id, v.schema_name, v.table_name, (j % v.row_count)::text AS row_no
                   FROM (VALUES
            ${pluginValues}
                   ) AS v(plugin_id, schema_name, table_name, row_count, lo, hi)
                  WHERE j % 100 >= v.lo AND j % 100 < v.hi`
          }) k ON true
        JOIN LATERAL ${headerOf(group, total, rows, total)} h ON true`);

  let headerCount = 0;
  let instanceSnapshots = 0;
  let pluginRowSnapshots = 0;
  const group = async (
    name: string,
    total: number,
    spec: { opKind: string; branch: string | null; chats: boolean; staged: boolean },
    rows: {
      instances?: [number, number];
      pages?: [number, number];
      layouts?: [number, number];
      modules?: [number, number];
      lists?: [number, number];
      pluginRows?: number;
      /** Every plugin row state is of a row of its own. */
      distinctPluginRows?: boolean;
    },
  ): Promise<void> => {
    await headers(name, total, spec);
    headerCount += total;
    if (rows.instances) {
      await instanceRows(name, total, rows.instances[0], rows.instances[1]);
      instanceSnapshots += rows.instances[0];
    }
    if (rows.pages) await pageRows(name, total, rows.pages[0], rows.pages[1]);
    if (rows.layouts) await layoutRows(name, total, rows.layouts[0], rows.layouts[1]);
    if (rows.modules) await moduleRows(name, total, rows.modules[0], rows.modules[1]);
    if (rows.lists && lists > 0) await listRows(name, total, rows.lists[0], rows.lists[1]);
    if (rows.pluginRows && input.pluginTables.length > 0) {
      await pluginRows(name, total, rows.pluginRows, rows.distinctPluginRows);
      pluginRowSnapshots += rows.pluginRows;
    }
  };

  const draft = input.draftBranchId;
  // Main line: plugin writes, one or two row states per header.
  await group(
    "main-plugin",
    count(per.mainPluginHeaders),
    { opKind: "plugin_storage.update", branch: null, chats: false, staged: false },
    { pluginRows: count(per.mainPluginRows) },
  );
  // Main line: each Stage's merge, every merged entity under one header.
  const merges = count(per.mainMergeHeaders);
  await group(
    "main-merge",
    merges,
    { opKind: "chat.merge_to_main", branch: null, chats: false, staged: false },
    {
      instances: [count(per.mainMergeInstances), Math.round(merges * 0.67)],
      pages: [count(per.mainMergePages), Math.round(merges * 0.32)],
      layouts: [count(per.mainMergeLayouts), Math.round(merges * 0.27)],
      modules: [count(per.mainMergeModules), Math.round(merges * 0.57)],
      lists: [count(per.mainMergeLists), Math.round(merges * 0.5)],
    },
  );
  await group(
    "main-other",
    count(per.mainOtherHeaders),
    { opKind: "list_types.upsert_many", branch: null, chats: false, staged: false },
    {},
  );
  // The shared draft: what chats wrote and a Stage has merged since.
  const staged = count(per.draftStagedHeaders);
  await group(
    "draft-staged",
    staged,
    { opKind: "content_instances.set_values", branch: draft, chats: true, staged: true },
    {
      instances: [count(per.draftStagedInstances), Math.round(staged * 0.66)],
      pluginRows: count(per.draftStagedPluginRows),
      pages: [count(per.draftStagedPages), Math.round(staged * 0.095)],
      layouts: [count(per.draftStagedLayouts), count(per.draftStagedLayouts)],
      modules: [count(per.draftStagedModules), count(per.draftStagedModules)],
      lists: [count(per.draftStagedLists), count(per.draftStagedLists)],
    },
  );
  // A second isolated branch, long since staged.
  const isolatedStaged = count(per.isolatedStagedHeaders);
  await group(
    "isolated-staged",
    isolatedStaged,
    {
      opKind: "content_instances.set_values",
      branch: "00000000-0000-4000-8000-0000000051a9",
      chats: false,
      staged: true,
    },
    { instances: [isolatedStaged, isolatedStaged] },
  );
  if (!input.pending) {
    return { headers: headerCount, instanceSnapshots, pluginRowSnapshots };
  }
  // The shared draft: what is pending now.
  const pendingPages = input.pendingPages ?? n;
  const countPending = (perPage: number, least = 1) =>
    Math.max(least, Math.round(perPage * pendingPages * factor));
  const pending = countPending(per.draftPendingHeaders, 10);
  await group(
    "draft-pending",
    pending,
    { opKind: "content_instances.set_values", branch: draft, chats: true, staged: false },
    {
      instances: [Math.max(1, Math.round(pending * 0.69)), pending],
      pages: [Math.max(1, Math.round(pending * 0.2)), pending],
      layouts: [Math.max(1, Math.round(pending * 0.06)), pending],
      modules: [1, 1],
    },
  );
  // An isolated branch: pending plugin rows written outside any chat.
  await group(
    "isolated-pending",
    countPending(per.isolatedPendingHeaders),
    {
      opKind: "plugin_storage.update",
      branch: input.isolatedBranchId,
      chats: false,
      staged: false,
    },
    { pluginRows: countPending(per.isolatedPendingHeaders), distinctPluginRows: true },
  );
  return { headers: headerCount, instanceSnapshots, pluginRowSnapshots };
}
