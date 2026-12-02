// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #620 Part A — the site's shared draft.
 *
 * Every new chat binds to ONE branch per site, the draft (`site_draft`),
 * instead of opening its own branch. Chats become conversations over a
 * shared working state: two chats see each other's changes in preview, and
 * there are no locks between them (optimistic versioning instead — see
 * `locks.ts`). Experiments ("try a redesign") and site migrations bind to
 * an isolated branch; chats that existed before the draft keep their own
 * branches ('legacy') until they are staged or discarded.
 *
 * What is pending is a per-SNAPSHOT property (`site_snapshots.staged_at` /
 * `undone_at`): a Stage of selected draft chats consumes exactly the
 * snapshots it merged, and "undo this chat" drops exactly that chat's
 * snapshots. Each snapshot belongs to the chat named by its chat task (a
 * subagent's task maps to its parent chat — `caelo_chat_owner`).
 *
 * Two selections are computed here, both CLOSED so nothing is half-shipped
 * or half-undone:
 *   - a Stage of chats S takes every pending snapshot of every entity S
 *     touched (the merge ships an entity's latest draft state, which may
 *     include another chat's later edit — that chat is reported), every
 *     pending snapshot of a row created in the draft that the selection
 *     references (a placement of a module another chat created must not
 *     reach main without that module), plus every plugin row when one is
 *     included (plugin rows can shape URLs and go live together);
 *   - an undo of chat C drops C's snapshots plus every LATER pending
 *     snapshot of the same entities (those were built on C's change), plus
 *     snapshots that belong to or reference rows C created (a page's
 *     sections, a placement of C's module) — the other chats affected are
 *     reported so the AI warns and asks before confirming.
 */

import {
  executeWithCustomPlan,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";
import { lockedEntityLabel } from "./entity-labels.js";
import { createdOnBranch, referencedEntities } from "./entity-refs.js";
import type { LockedEntityKind } from "./locks.js";

/** How a chat is bound to a branch. */
export type BranchKind = "draft" | "experiment" | "migration" | "legacy";

/** A chat's binding plus the session facts the stage/undo paths need. */
export interface ChatBinding {
  readonly chatSessionId: string;
  readonly branchId: string;
  readonly kind: BranchKind;
  readonly createdBy: string;
  readonly title: string;
  readonly publishedAt: string | null;
  readonly archivedAt: string | null;
  readonly discardedAt: string | null;
}

/** The draft branch id. Fails loudly when the 0246 seed row is missing. */
export async function draftBranchId(tx: TransactionRunner): Promise<string> {
  const rows = (await tx.execute(sql`
    SELECT branch_id::text AS branch_id FROM site_draft WHERE id = 1
  `)) as unknown as { branch_id: string }[];
  const id = rows[0]?.branch_id;
  if (!id) {
    throw new Error(
      "site_draft has no row — migration 0246 seeds it; the shared draft branch cannot be resolved",
    );
  }
  return id;
}

function iso(v: string | Date | null): string | null {
  if (v === null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

/** Load a chat's binding, or null when the session does not exist. */
export async function loadChatBinding(
  tx: TransactionRunner,
  chatSessionId: string,
): Promise<ChatBinding | null> {
  const rows = (await tx.execute(sql`
    SELECT chat_branch_id::text AS branch_id, branch_kind, created_by::text AS created_by,
           title, published_at, archived_at, discarded_at
    FROM chat_sessions WHERE id = ${chatSessionId}::uuid
  `)) as unknown as {
    branch_id: string;
    branch_kind: BranchKind;
    created_by: string;
    title: string;
    published_at: string | Date | null;
    archived_at: string | Date | null;
    discarded_at: string | Date | null;
  }[];
  const r = rows[0];
  if (!r) return null;
  return {
    chatSessionId,
    branchId: r.branch_id,
    kind: r.branch_kind,
    createdBy: r.created_by,
    title: r.title,
    publishedAt: iso(r.published_at),
    archivedAt: iso(r.archived_at),
    discardedAt: iso(r.discarded_at),
  };
}

/**
 * SQL predicate: the snapshot header under `alias` is still pending (not
 * merged by a Stage, not undone). Every branch-overlay read and every
 * pending-change listing filters with it.
 */
export function pendingSnapshotSql(alias = "ss"): SQL {
  return sql.raw(`${alias}.staged_at IS NULL AND ${alias}.undone_at IS NULL`);
}

/**
 * SQL predicate: the header under `alias` is one of THIS chat's pending
 * changes — on its branch, pending, and (on the shared draft) written by
 * this chat or one of its subagents.
 */
export function chatPendingSql(binding: ChatBinding, alias = "ss"): SQL {
  const owner =
    binding.kind === "draft"
      ? sql` AND caelo_chat_owner(${sql.raw(alias)}.chat_task_id) = ${binding.chatSessionId}::uuid`
      : sql``;
  return sql`${sql.raw(alias)}.chat_branch_id = ${binding.branchId}::uuid AND ${pendingSnapshotSql(alias)}${owner}`;
}

/**
 * Issue #1268 — the draft head (`draft_pending_entities`, migration 0477):
 * one row per (branch, kind, entity, owner chat) pointing at the newest
 * pending snapshot that owner wrote of the entity, maintained by triggers
 * in the writing transaction. Readers of "what is pending" read the head
 * instead of walking the history; `caelo_draft_head_source()` in 0477 is
 * the one definition both the maintainers and `chat.rebuild_draft_head`
 * run. This list mirrors `caelo_draft_head_tables()` plus the header kind
 * `layoutChrome` (a test holds the two in step).
 */
export const DRAFT_HEAD_KINDS = [
  "module",
  "template",
  "page",
  "pageLayout",
  "pageModuleContent",
  "listType",
  "list",
  "pageType",
  "contentInstance",
  "theme",
  "layoutBlock",
  "pluginRow",
  "layoutChrome",
] as const;

/** A kind of the draft head. */
export type DraftHeadKind = (typeof DRAFT_HEAD_KINDS)[number];

/**
 * THE pending changes a chat shows — the pill, the cross-chat banner, the
 * changes page and the Stage list count and list exactly these kinds, one
 * per head entity. `layoutBlock` is left out: a layout's chrome change is
 * counted once, through its `layout_modules.set` header (`layoutChrome`),
 * which is how the editor has always reported it.
 */
export const PENDING_CHANGE_KINDS: readonly DraftHeadKind[] = DRAFT_HEAD_KINDS.filter(
  (k) => k !== "layoutBlock",
);

/**
 * SQL predicate: the head row under `alias` is one of THIS chat's pending
 * changes — on its branch and (on the shared draft) owned by this chat or
 * one of its subagents. An isolated branch belongs to its chat, so every
 * pending row on it counts, whoever wrote it.
 */
export function chatHeadSql(binding: ChatBinding, alias = "d"): SQL {
  const owner =
    binding.kind === "draft"
      ? sql` AND ${sql.raw(alias)}.owner_chat_session_id = ${binding.chatSessionId}::uuid`
      : sql``;
  return sql`${sql.raw(alias)}.chat_branch_id = ${binding.branchId}::uuid${owner}`;
}

/**
 * Correlated form of {@link chatHeadSql}: the head rows of the chat whose
 * id, branch and branch kind are the SQL expressions given, as a row source
 * for `CROSS JOIN LATERAL (...) d` or `EXISTS (...)`. Two arms instead of
 * `(kind <> 'draft' OR owner = chat)`: the OR keeps Postgres from using the
 * owner column of the index, so every chat would scan the whole shared
 * draft's head; each arm here is one index range, the other is switched off
 * by its constant test on the outer row. `where` adds a predicate on `d`.
 */
export function chatHeadRowsSql(
  chat: { readonly id: string; readonly branch: string; readonly kind: string },
  where: SQL = sql`true`,
): SQL {
  const id = sql.raw(chat.id);
  const branch = sql.raw(chat.branch);
  const kind = sql.raw(chat.kind);
  return sql`
    SELECT d.* FROM draft_pending_entities d
     WHERE ${kind} = 'draft' AND d.chat_branch_id = ${branch}
       AND d.owner_chat_session_id = ${id} AND ${where}
    UNION ALL
    SELECT d.* FROM draft_pending_entities d
     WHERE ${kind} <> 'draft' AND d.chat_branch_id = ${branch} AND ${where}`;
}

/**
 * SQL predicate: the `chat_sessions` row under `csAlias` has a pending
 * change. A count, not `EXISTS` / `LIMIT 1`: with an early exit Postgres 17
 * costs a sequential scan of the head as cheap ("the first match comes
 * soon"), but head rows sit clustered by the chat that wrote them, so each
 * probe read the shared draft's head up to its chat's rows (rows-read gate:
 * 453 -> 6680 buffers). Counting all of the chat's rows makes the
 * (branch, owner, kind) index the plan, and costs what the chat changed.
 */
export function sessionHasPendingSql(csAlias = "cs"): SQL {
  return sql`(SELECT count(*) FROM (${sessionHeadRowsSql(csAlias, pendingChangeKindSql())}) p) > 0`;
}

/** {@link chatHeadRowsSql} for a `chat_sessions` row under `csAlias`. */
export function sessionHeadRowsSql(csAlias = "cs", where?: SQL): SQL {
  return chatHeadRowsSql(
    {
      id: `${csAlias}.id`,
      branch: `${csAlias}.chat_branch_id`,
      kind: `${csAlias}.branch_kind`,
    },
    where,
  );
}

/** SQL predicate: the head row under `alias` is of a {@link PENDING_CHANGE_KINDS} kind. */
export function pendingChangeKindSql(alias = "d"): SQL {
  return sql`${sql.raw(alias)}.entity_kind = ANY(${textArray(PENDING_CHANGE_KINDS)})`;
}

/**
 * SQL of a branch overlay: the newest pending snapshot row (alias `es`) of
 * each entity of `kind` on `branchId`, across owners, found through the
 * draft head — so an overlay reads one head row per pending entity instead
 * of the entity's whole pending history. Selects `entity_id` (text) plus
 * `columns` (default `es.state`). `ids` narrows to those entities; `where`
 * adds a predicate on `d` / `es`, applied to the newest state.
 *
 * The newest head row of each entity is picked from the head alone (its
 * key index), and only that row's snapshot state is read (#1269): an
 * entity several chats changed has one head row per chat, and joining
 * every one of them to its state first read each state to discard all
 * but one.
 */
export function headOverlaySql(spec: {
  readonly kind: Exclude<DraftHeadKind, "layoutChrome">;
  readonly table: string;
  readonly branchId: string;
  readonly ids?: readonly string[];
  readonly columns?: SQL;
  readonly where?: SQL;
}): SQL {
  return sql`
    SELECT d.entity_id::text AS entity_id,
           ${spec.columns ?? sql`es.state`}
      FROM (SELECT DISTINCT ON (h.entity_id, h.entity_sub) h.*
              FROM draft_pending_entities h
             WHERE h.chat_branch_id = ${spec.branchId}::uuid AND h.entity_kind = ${spec.kind}
               ${spec.ids ? sql`AND h.entity_id = ANY(${uuidArray(spec.ids)})` : sql``}
             ORDER BY h.entity_id, h.entity_sub,
                      h.header_created_at DESC, h.row_created_at DESC, h.snapshot_row_id DESC) d
      JOIN ${sql.raw(spec.table)} es ON es.id = d.snapshot_row_id
     ${spec.where ? sql`WHERE ${spec.where}` : sql``}
     ORDER BY d.entity_id, d.entity_sub`;
}

/**
 * The snapshot reference tables per draft-head kind: content-instance
 * values and page layouts (migration 0592), page terms (0594), list items
 * and module fields (0595).
 */
const SNAPSHOT_REFS_TABLE = {
  contentInstance: "content_instance_snapshot_refs",
  pageLayout: "page_layout_snapshot_refs",
  page: "page_snapshot_refs",
  list: "list_snapshot_refs",
  module: "module_snapshot_refs",
} as const;

/**
 * The entities of `kind` whose pending state on `branchId` references any
 * of `refs` (ids anywhere in the state, media slugs) — looked up in the
 * snapshot reference tables of migration 0592 (the extraction of
 * `content_instance_refs`), kept only when the snapshot row is a head row
 * of the branch. A superset (another owner's newer state may not match):
 * confirm on the newest state ({@link headOverlaySql}). Empty `refs` select nothing.
 */
export function pendingRefCandidatesSql(spec: {
  readonly kind: keyof typeof SNAPSHOT_REFS_TABLE;
  readonly branchId: string;
  readonly ids?: readonly string[];
  readonly mediaSlugs?: readonly string[];
}): SQL {
  const ids = [...new Set((spec.ids ?? []).map((id) => id.toLowerCase()))];
  const slugs = [...new Set(spec.mediaSlugs ?? [])];
  const terms: SQL[] = [];
  if (ids.length > 0) terms.push(sql`(r.ref_kind = 'id' AND r.ref = ANY(${textArray(ids)}))`);
  if (slugs.length > 0) {
    terms.push(sql`(r.ref_kind = 'media_slug' AND r.ref = ANY(${textArray(slugs)}))`);
  }
  const anyRef = terms.length > 0 ? sql.join(terms, sql` OR `) : sql`false`;
  return sql`
    SELECT DISTINCT d.entity_id::text AS entity_id
      FROM ${sql.raw(SNAPSHOT_REFS_TABLE[spec.kind])} r
      JOIN draft_pending_entities d ON d.snapshot_row_id = r.snapshot_row_id
     WHERE (${anyRef})
       AND d.chat_branch_id = ${spec.branchId}::uuid AND d.entity_kind = ${spec.kind}`;
}

/** The fields of a chat a head read needs (a {@link ChatBinding} has them). */
export interface HeadChat {
  readonly chatSessionId: string;
  readonly branchId: string;
  readonly kind: BranchKind;
}

/**
 * Pending changes per kind for each chat, in one statement over the head:
 * distinct entities, so a change two writers made (a chat and changes
 * written outside any chat, on an isolated branch) counts once. Chats with
 * nothing pending get an empty record.
 */
export async function pendingCountsByKind(
  tx: TransactionRunner,
  chats: readonly HeadChat[],
): Promise<Map<string, Partial<Record<DraftHeadKind, number>>>> {
  const out = new Map<string, Partial<Record<DraftHeadKind, number>>>();
  for (const c of chats) out.set(c.chatSessionId, {});
  if (chats.length === 0) return out;
  const rows = (await tx.execute(sql`
    SELECT c.id::text AS chat, d.entity_kind AS kind,
           count(DISTINCT (d.entity_id, d.entity_sub))::int AS n
    FROM unnest(
      ${uuidArray(chats.map((c) => c.chatSessionId))},
      ${uuidArray(chats.map((c) => c.branchId))},
      ${textArray(chats.map((c) => c.kind))}
    ) AS c(id, branch, branch_kind)
    CROSS JOIN LATERAL (
      ${chatHeadRowsSql({ id: "c.id", branch: "c.branch", kind: "c.branch_kind" }, pendingChangeKindSql())}
    ) d
    GROUP BY c.id, d.entity_kind
  `)) as unknown as { chat: string; kind: DraftHeadKind; n: number }[];
  for (const r of rows) {
    const counts = out.get(r.chat);
    if (counts) counts[r.kind] = r.n;
  }
  return out;
}

/** The total of a {@link pendingCountsByKind} record. */
export function totalPending(counts: Partial<Record<DraftHeadKind, number>>): number {
  return Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
}

/**
 * Entity snapshot tables: the key prefix of the entity each row records,
 * the column naming it (`idExpr` when the identity is not one column), the
 * live row it belongs to (`ownerColumn`: a page's sections and content
 * belong to the page) and the kind passed to `referencedEntities`.
 */
const ENTITY_TABLES: readonly {
  table: string;
  column: string;
  key: string;
  idExpr?: string;
  ownerColumn?: string;
  refKind: LockedEntityKind;
}[] = [
  { table: "module_snapshots", column: "module_id", key: "module", refKind: "module" },
  { table: "template_snapshots", column: "template_id", key: "template", refKind: "template" },
  { table: "page_snapshots", column: "page_id", key: "page", refKind: "page" },
  { table: "page_layout_snapshots", column: "page_id", key: "pageLayout", refKind: "page" },
  {
    table: "page_module_content_snapshots",
    column: "page_module_content_id",
    key: "pageModuleContent",
    ownerColumn: "page_id",
    refKind: "page",
  },
  { table: "list_type_snapshots", column: "list_type_id", key: "listType", refKind: "listType" },
  { table: "list_snapshots", column: "list_id", key: "list", refKind: "list" },
  { table: "page_type_snapshots", column: "page_type_id", key: "pageType", refKind: "pageType" },
  {
    table: "content_instance_snapshots",
    column: "content_instance_id",
    key: "contentInstance",
    refKind: "contentInstance",
  },
  { table: "theme_snapshots", column: "theme_id", key: "theme", refKind: "theme" },
  {
    table: "layout_module_snapshots",
    column: "layout_id",
    key: "layoutBlock",
    idExpr: "layout_id::text || '/' || block_name",
    refKind: "layout",
  },
  { table: "plugin_row_snapshots", column: "row_id", key: "pluginRow", refKind: "pluginRow" },
];

/** Split an entity key `kind:id` (a layout block's id is `layoutId/block`). */
function splitKey(key: string): [string, string] {
  const at = key.indexOf(":");
  return [key.slice(0, at), key.slice(at + 1)];
}

/** One pending header with the chat it belongs to and the entities it records. */
export interface PendingHeader {
  readonly id: string;
  /** Owning chat (null = written outside any chat). */
  readonly owner: string | null;
  readonly createdAt: string;
  /** `kind:id` per entity row under the header. */
  readonly keys: readonly string[];
}

/**
 * Up to this many pending headers, {@link pendingHeaders} looks each one's
 * entities up by index: at most this many lookups per snapshot table
 * (about 50,000 buffers in all), whatever the history holds.
 */
const PENDING_PROBE_LIMIT = 1000;

/**
 * The pending headers of a branch, oldest first, each with the entities it
 * records.
 *
 * Three reads: the headers (the partial pending index), the owner of each
 * distinct chat task, and the entity rows under exactly those headers. Up
 * to {@link PENDING_PROBE_LIMIT} headers the third is one index lookup per
 * header and snapshot table, sized by what is pending; above that the
 * planner decides with the real number of headers, and the read is
 * bounded by the tables (see the two branches below).
 *
 * Why not one statement: joining the snapshot tables to a `pending` CTE
 * left the count to the planner's estimate, which takes the shared draft
 * for thousands of pending headers (it multiplies "the draft's" by
 * "`staged_at IS NULL`", and every main-line header is that too). On
 * searchVIU (2026-12-01: 52 pending headers, 12,087 expected) the plan
 * hashed the CTE against sequential scans of four snapshot tables at a
 * cost of 506,001, above every JIT threshold; at ten times that history
 * it read all of them whole, 613,000 content-instance states included, at
 * every classify, merge and undo of a Stage (#1852).
 *
 * @param probeLimit up to how many headers the entity rows are looked up
 *   by index; tests pass other values to compare the two reads.
 */
export async function pendingHeaders(
  tx: TransactionRunner,
  branchId: string,
  probeLimit = PENDING_PROBE_LIMIT,
): Promise<PendingHeader[]> {
  const headers = (await tx.execute(sql`
    SELECT ss.id::text AS id, ss.chat_task_id::text AS task,
           to_char(ss.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM site_snapshots ss
     WHERE ss.chat_branch_id = ${branchId}::uuid AND ${pendingSnapshotSql()}
     ORDER BY ss.created_at, ss.id
  `)) as unknown as { id: string; task: string | null; created_at: string }[];
  if (headers.length === 0) return [];
  // The owner is resolved once per chat task, not once per header: a chat
  // writes hundreds of headers under one task.
  const tasks = [...new Set(headers.map((h) => h.task).filter((t): t is string => t !== null))];
  const owners = new Map<string, string | null>();
  if (tasks.length > 0) {
    const rows = (await tx.execute(sql`
      SELECT t.task::text AS task, caelo_chat_owner(t.task)::text AS owner
        FROM unnest(${uuidArray(tasks)}) AS t(task)
    `)) as unknown as { task: string; owner: string | null }[];
    for (const r of rows) owners.set(r.task, r.owner);
  }
  const ids = uuidArray(headers.map((h) => h.id));
  const entityKey = (t: (typeof ENTITY_TABLES)[number]) =>
    sql`${t.key} || ':' || (${sql.raw(t.idExpr ?? `${t.column}::text`)})`;
  let entities: { h: string; k: string }[];
  if (headers.length <= probeLimit) {
    // What a Stage normally holds: one lookup per header and table through
    // the `site_snapshot_id` indexes, so the read follows the pending work
    // and never the history. The plan is fixed by the statement's shape
    // (`OFFSET 0` keeps the lateral subquery from being flattened into a
    // join the planner could hash against whole tables): left to its cost
    // model, the planner switched to whole-table joins at about one
    // pending header per 18 table pages, which for 520 pending headers on
    // a 3,620-page site read 289,000 buffers and spilled 28 MB per call
    // where the lookups read about 25,000 (#1853).
    const perTable = sql.join(
      ENTITY_TABLES.map(
        (t) =>
          sql`SELECT ${entityKey(t)} AS k FROM ${sql.raw(t.table)} t WHERE t.site_snapshot_id = u.id`,
      ),
      sql` UNION ALL `,
    );
    entities = (await tx.execute(sql`
      SELECT u.id::text AS h, e.k
        FROM unnest(${ids}) AS u(id)
       CROSS JOIN LATERAL (SELECT x.k FROM (${perTable}) x OFFSET 0) e
    `)) as unknown as { h: string; k: string }[];
  } else {
    // More pending headers than that (a site migration's draft): the
    // lookups would cost more than reading the tables, so the planner
    // decides, with the real number of headers. The ids go in once, as an
    // array it can count (`executeWithCustomPlan`: a cached generic plan
    // would assume ten). This read is bounded by the tables, not by the
    // pending work; a selection that does not load every pending header
    // of the branch is tracked in #1853.
    const entityUnion = sql.join(
      ENTITY_TABLES.map(
        (t) =>
          sql`SELECT t.site_snapshot_id::text AS h, ${entityKey(t)} AS k FROM ${sql.raw(t.table)} t JOIN p ON p.id = t.site_snapshot_id`,
      ),
      sql` UNION ALL `,
    );
    entities = (await executeWithCustomPlan(
      tx,
      sql`
      WITH p AS MATERIALIZED (SELECT u.id FROM unnest(${ids}) AS u(id))
      ${entityUnion}
    `,
    )) as unknown as { h: string; k: string }[];
  }
  const keys = new Map<string, string[]>();
  for (const e of entities) {
    const list = keys.get(e.h);
    if (list) list.push(e.k);
    else keys.set(e.h, [e.k]);
  }
  return headers.map((h) => ({
    id: h.id,
    owner: h.task === null ? null : (owners.get(h.task) ?? null),
    createdAt: h.created_at,
    keys: keys.get(h.id) ?? [],
  }));
}

/** Another chat a draft selection reaches into, with what it touches there. */
export interface AffectedChat {
  /** null = changes written outside any chat. */
  readonly chatSessionId: string | null;
  readonly title: string;
  readonly labels: readonly string[];
}

async function chatTitles(
  tx: TransactionRunner,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, title FROM chat_sessions
    WHERE id = ANY(${uuidArray(ids)})
  `)) as unknown as { id: string; title: string }[];
  return new Map(rows.map((r) => [r.id, r.title]));
}

/** Human label of an entity key (`kind:id`). */
async function keyLabel(tx: TransactionRunner, key: string): Promise<string> {
  const [kind, id] = splitKey(key);
  if (kind === "layoutBlock") {
    const slash = id.indexOf("/");
    const label = await lockedEntityLabel(tx, "layout", id.slice(0, slash));
    return `${label} (${id.slice(slash + 1)})`;
  }
  const lockKind: Partial<Record<string, LockedEntityKind>> = {
    module: "module",
    template: "template",
    page: "page",
    pageLayout: "page",
    listType: "listType",
    list: "list",
    pageType: "pageType",
    contentInstance: "contentInstance",
    theme: "theme",
  };
  const k = lockKind[kind];
  if (k) {
    const label = await lockedEntityLabel(tx, k, id);
    return kind === "pageLayout" ? `${label} (sections)` : label;
  }
  if (kind === "pageModuleContent") {
    const rows = (await tx.execute(sql`
      SELECT COALESCE(p.title, p.slug) AS label FROM page_module_content pmc
      JOIN pages p ON p.id = pmc.page_id WHERE pmc.id = ${id}::uuid
    `)) as unknown as { label: string }[];
    return rows[0] ? `${rows[0].label} (content)` : `content ${id}`;
  }
  return `${kind} ${id}`;
}

async function describeAffected(
  tx: TransactionRunner,
  headers: readonly PendingHeader[],
  selected: ReadonlySet<string>,
  excludeOwners: ReadonlySet<string>,
): Promise<AffectedChat[]> {
  const byOwner = new Map<string | null, Set<string>>();
  for (const h of headers) {
    if (!selected.has(h.id)) continue;
    if (h.owner !== null && excludeOwners.has(h.owner)) continue;
    const set = byOwner.get(h.owner) ?? new Set<string>();
    for (const k of h.keys) set.add(k);
    byOwner.set(h.owner, set);
  }
  const titles = await chatTitles(
    tx,
    [...byOwner.keys()].filter((o): o is string => o !== null),
  );
  const out: AffectedChat[] = [];
  for (const [owner, keys] of byOwner) {
    const labels: string[] = [];
    for (const k of [...keys].slice(0, 20)) labels.push(await keyLabel(tx, k));
    out.push({
      chatSessionId: owner,
      title: owner === null ? "changes made outside a chat" : (titles.get(owner) ?? owner),
      labels,
    });
  }
  return out;
}

/** The closed set of draft snapshots a Stage of `chatSessionIds` merges. */
export interface DraftStageSelection {
  readonly headerIds: readonly string[];
  /** Entity keys (`kind:id`) the selection merges. */
  readonly entityKeys: readonly string[];
  /** Other chats whose changes ride along because they share an entity. */
  readonly alsoIncludes: readonly AffectedChat[];
  /**
   * Only with `fixedHeaderIds`: the ids no longer pending (undone or staged
   * since they were selected) — the caller must select again.
   */
  readonly missingHeaderIds: readonly string[];
}

/**
 * Keys of the rows created in the draft (not yet merged) that the entity
 * states under `headerIds` reference. A Stage including those states must
 * include the rows they point at.
 */
async function branchCreatedRefs(
  tx: TransactionRunner,
  branchId: string,
  headerIds: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (headerIds.length === 0) return out;
  const ids = uuidArray(headerIds);
  const checked = new Set<string>();
  for (const t of ENTITY_TABLES) {
    if (t.key === "pluginRow") continue;
    const rows = (await tx.execute(sql`
      SELECT state FROM ${sql.raw(t.table)} WHERE site_snapshot_id = ANY(${ids})
    `)) as unknown as { state: unknown }[];
    for (const r of rows) {
      const state = r.state;
      for (const ref of referencedEntities(t.refKind, t.table, state)) {
        const key = `${ref.kind}:${ref.id}`;
        if (checked.has(key)) continue;
        checked.add(key);
        if (await createdOnBranch(tx, ref.kind, ref.id, branchId)) out.add(key);
      }
    }
  }
  return out;
}

/**
 * The pending draft snapshots a Stage of the given draft chats merges:
 * their own snapshots, closed over shared entities (all pending snapshots
 * of every entity they touched), over rows created in the draft that they
 * reference (all pending snapshots of those rows), and over plugin rows
 * (all or none), plus changes written outside any chat (they belong to
 * nobody, so the next Stage ships them — reported).
 *
 * @param fixedHeaderIds the selection an earlier call returned (the Stage
 *   flow classifies, then merges exactly that set): the closure is not
 *   recomputed; ids no longer pending come back in `missingHeaderIds`.
 */
export async function draftStageSelection(
  tx: TransactionRunner,
  branchId: string,
  chatSessionIds: readonly string[],
  fixedHeaderIds?: readonly string[],
): Promise<DraftStageSelection> {
  const headers = await pendingHeaders(tx, branchId);
  const chats = new Set(chatSessionIds);
  const keys = new Set<string>();
  if (fixedHeaderIds) {
    const pending = new Set(headers.map((h) => h.id));
    const fixed = new Set(fixedHeaderIds);
    for (const h of headers) if (fixed.has(h.id)) for (const k of h.keys) keys.add(k);
    return {
      headerIds: headers.filter((h) => fixed.has(h.id)).map((h) => h.id),
      entityKeys: [...keys],
      alsoIncludes: await describeAffected(tx, headers, fixed, chats),
      missingHeaderIds: fixedHeaderIds.filter((id) => !pending.has(id)),
    };
  }
  const selected = new Set(
    headers.filter((h) => h.owner === null || chats.has(h.owner)).map((h) => h.id),
  );
  const scanned = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const h of headers) if (selected.has(h.id)) for (const k of h.keys) keys.add(k);
    const unscanned = [...selected].filter((id) => !scanned.has(id));
    for (const id of unscanned) scanned.add(id);
    for (const k of await branchCreatedRefs(tx, branchId, unscanned)) keys.add(k);
    const pluginRows = [...keys].some((k) => k.startsWith("pluginRow:"));
    for (const h of headers) {
      if (selected.has(h.id)) continue;
      if (h.keys.some((k) => keys.has(k) || (pluginRows && k.startsWith("pluginRow:")))) {
        selected.add(h.id);
        changed = true;
      }
    }
  }
  return {
    headerIds: headers.filter((h) => selected.has(h.id)).map((h) => h.id),
    entityKeys: [...keys],
    alsoIncludes: await describeAffected(tx, headers, selected, chats),
    missingHeaderIds: [],
  };
}

/** A row the undone chat created on the draft (soft-deleted by the undo). */
export interface CreatedRow {
  readonly table:
    | "pages"
    | "modules"
    | "templates"
    | "content_instances"
    | "list_types"
    | "lists"
    | "page_types";
  readonly id: string;
}

/** What "undo this chat" drops from the draft. */
export interface DraftUndoSelection {
  readonly headerIds: readonly string[];
  readonly createdRows: readonly CreatedRow[];
  /**
   * Plugin rows first recorded inside the selection. Tombstoned when they
   * were created on the draft; a main row's id here is a no-op (its edit
   * simply stops being pending).
   */
  readonly pluginRowIds: readonly string[];
  /** Other chats whose later changes are undone too — warn, then confirm. */
  readonly overlap: readonly AffectedChat[];
}

const CREATED_TABLE: Readonly<Record<string, CreatedRow["table"]>> = {
  page: "pages",
  module: "modules",
  template: "templates",
  contentInstance: "content_instances",
  listType: "list_types",
  list: "lists",
  pageType: "page_types",
};

/**
 * The pending draft snapshots "undo chat C" drops: C's own snapshots; for
 * every entity they touch, every LATER pending snapshot of that entity
 * (built on C's change, so it cannot survive without it); and every pending
 * snapshot that references a row C created (the row is deleted). Closed:
 * repeats until nothing more joins.
 */
export async function draftUndoSelection(
  tx: TransactionRunner,
  branchId: string,
  chatSessionId: string,
): Promise<DraftUndoSelection> {
  const headers = await pendingHeaders(tx, branchId);
  const selected = new Set(headers.filter((h) => h.owner === chatSessionId).map((h) => h.id));
  const created = new Map<string, CreatedRow>();
  const pluginRowIds = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    // Earliest selected change per entity: everything after it goes too.
    const earliest = new Map<string, string>();
    for (const h of headers) {
      if (!selected.has(h.id)) continue;
      for (const k of h.keys) {
        const at = earliest.get(k);
        if (at === undefined || h.createdAt < at) earliest.set(k, h.createdAt);
      }
    }
    for (const h of headers) {
      if (selected.has(h.id)) continue;
      if (h.keys.some((k) => earliest.has(k) && h.createdAt > (earliest.get(k) ?? ""))) {
        selected.add(h.id);
        changed = true;
      }
    }
    // Rows created inside the selection (still tagged with the draft and
    // first recorded by a selected header) are deleted by the undo; any
    // other pending change pointing at them must go with them.
    for (const key of earliest.keys()) {
      const [kind, id] = splitKey(key);
      const firstHeader = headers.find((h) => h.keys.includes(key));
      if (!firstHeader || !selected.has(firstHeader.id)) continue;
      if (kind === "pluginRow") {
        pluginRowIds.add(id);
        continue;
      }
      const table = CREATED_TABLE[kind];
      if (!table || created.has(key)) continue;
      const rows = (await tx.execute(sql`
        SELECT 1 FROM ${sql.raw(table)} WHERE id = ${id}::uuid AND chat_branch_id = ${branchId}::uuid
      `)) as unknown as unknown[];
      if (rows.length === 0) continue;
      created.set(key, { table, id });
      // Every pending change that belongs to the row (its own column, or
      // the owning column — a page's sections and content) or points at it
      // anywhere in its state (a placement, a nested module reference, a
      // template binding).
      const referencing = (await tx.execute(sql`
        SELECT DISTINCT ss.id::text AS id FROM site_snapshots ss
        WHERE ss.chat_branch_id = ${branchId}::uuid AND ${pendingSnapshotSql()}
          AND (${sql.join(
            ENTITY_TABLES.map(
              (t) =>
                sql`EXISTS (SELECT 1 FROM ${sql.raw(t.table)} es WHERE es.site_snapshot_id = ss.id AND (es.${sql.raw(t.column)}::text = ${id}${t.ownerColumn ? sql` OR es.${sql.raw(t.ownerColumn)}::text = ${id}` : sql``} OR es.state::text LIKE ${`%${id}%`}))`,
            ),
            sql` OR `,
          )})
      `)) as unknown as { id: string }[];
      for (const r of referencing) {
        if (!selected.has(r.id)) {
          selected.add(r.id);
          changed = true;
        }
      }
    }
  }
  return {
    headerIds: headers.filter((h) => selected.has(h.id)).map((h) => h.id),
    createdRows: [...created.values()],
    pluginRowIds: [...pluginRowIds],
    overlap: await describeAffected(tx, headers, selected, new Set([chatSessionId])),
  };
}

/**
 * Per lock kind, the draft head kinds whose pending rows keep the lock: a
 * page lock covers the page's own snapshots and its layout (keyed by the
 * page), a layout lock its blocks. A page's section content
 * (`pageModuleContent`) keeps the page's lock too; its head row names the
 * page in `page_id`, see {@link idleDraftLocksSql}. A kind not listed
 * (redirect, site settings and defaults: live-write kinds) never has a
 * pending snapshot, so its lock is always idle.
 */
const LOCK_HEAD_KINDS: Readonly<Partial<Record<LockedEntityKind, readonly DraftHeadKind[]>>> = {
  module: ["module"],
  template: ["template"],
  page: ["page", "pageLayout"],
  pageLayout: ["pageLayout"],
  listType: ["listType"],
  list: ["list"],
  pageType: ["pageType"],
  contentInstance: ["contentInstance"],
  theme: ["theme"],
  pluginRow: ["pluginRow"],
  layout: ["layoutBlock"],
};

/**
 * The statement {@link releaseIdleDraftLocks} runs, exported so a test can
 * EXPLAIN exactly what runs.
 *
 * It asks the draft head (`draft_pending_entities`, #1268) whether the
 * branch still has a pending change of each locked entity, through the
 * head's key index (branch, kind, entity): the cost follows the branch's
 * locks and pending entities, never its history. Walking the snapshot
 * tables instead (one EXISTS per kind, each joining every snapshot of the
 * entity to its header) read the draft's staged history: 0.6-1.3 s for 84 locks
 * on a quiet database, and past the 60 s statement timeout when a Stage was
 * finalised beside a busy audit on searchVIU (2026-11-26).
 */
export function idleDraftLocksSql(branchId: string): SQL {
  const headKinds = sql.join(
    Object.entries(LOCK_HEAD_KINDS).map(
      ([lock, heads]) => sql`WHEN ${lock} THEN ${textArray(heads ?? [])}`,
    ),
    sql` `,
  );
  return sql`
    DELETE FROM chat_entity_locks l
    WHERE l.chat_branch_id = ${branchId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM draft_pending_entities d
         WHERE d.chat_branch_id = ${branchId}::uuid
           AND d.entity_kind = ANY (CASE l.entity_kind ${headKinds} ELSE '{}'::text[] END)
           AND d.entity_id = l.entity_id
      )
      AND NOT (
        l.entity_kind = 'page' AND EXISTS (
          SELECT 1 FROM draft_pending_entities d
           WHERE d.chat_branch_id = ${branchId}::uuid
             AND d.entity_kind = 'pageModuleContent'
             AND d.page_id = l.entity_id
        )
      )
  `;
}

/**
 * Release draft locks over entities the draft no longer has pending
 * changes on. Draft locks exist only to keep isolated branches (experiments,
 * migrations, legacy chats) from diverging with the draft; once a Stage or
 * an undo consumed an entity's draft changes, its lock has no purpose.
 * Live-write kinds (redirect, site settings/defaults) never have pending
 * snapshots and are released here too; a layout lock stays while the
 * draft has a pending chrome placement change on it.
 *
 * Reads the draft head, which the snapshot writes of this transaction (a
 * Stage's `staged_at`, an undo's `undone_at`) already brought up to date:
 * the head's maintainers run in the writing statement.
 */
export async function releaseIdleDraftLocks(
  tx: TransactionRunner,
  branchId: string,
): Promise<void> {
  await tx.execute(idleDraftLocksSql(branchId));
}
