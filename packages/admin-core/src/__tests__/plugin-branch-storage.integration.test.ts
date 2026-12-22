// SPDX-License-Identifier: MPL-2.0

/**
 * Branch-aware plugin storage (docs/branch-aware-plugin-storage.md,
 * CMS_REQUIREMENTS §14.7): a plugin's private rows follow the same
 * branch model as core content. Pinned here, end to end through the
 * plugin host and the chat ops:
 *
 * - `onActivate` seeds on main before anything reads;
 * - a chat's writes stay on its branch (live rows untouched, overlay
 *   visible only to that chat) and lock the rows they touch;
 * - Stage merges the branch state live and snapshots it on main;
 * - `chat.discard_branch` drops what the branch created, and a
 *   discarded chat can never be merged;
 * - render calls cannot write private storage;
 * - `ctx.cms.call` from a chat writes core entities on the chat's branch.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  branchOverlayReadCount,
  branchOverlayRowsRead,
  clearBranchOverlayCache,
  loadBranchOverlay,
  loadBranchRowStates,
  MAIN_RENDER,
  type PluginHostInfra,
  type PluginRowState,
  resetPluginHost,
  resolveListSources,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import {
  definePlugin,
  type PluginAdminQuery,
  type PluginCms,
  type PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, pluginValueOf } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";

// Issue #620 — these chats run on ISOLATED branches (experiments): the
// suite covers the per-branch mechanics isolated chats keep (experiments,
// migrations, pre-draft chats). The shared draft has its own suite
// (shared-draft.integration.test.ts).

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SLUG = "t-pbs";
const SCHEMA = "plugin_t_pbs";
const PFX = "t-pbs-";
const HUMAN = "00000000-0000-0000-0000-00000000ffff";
const AI = "00000000-0000-0000-0000-000000000a1a";
const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const humanCtx: ExecutionContext = { actorId: HUMAN, actorKind: "system", requestId: "pbs" };

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

type Ctx = { adminQuery?: PluginAdminQuery; cms?: PluginCms };
const q = (ctx: unknown): PluginAdminQuery => {
  const handle = (ctx as Ctx).adminQuery;
  if (!handle) throw new Error("adminQuery missing");
  return handle;
};

const plugin = definePlugin({
  slug: SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    notes: {
      description: "notes.",
      columns: { label: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["label"]],
    },
  },
  requestedCapabilities: ["cms_admin", "list_sources"],
  listSources: [
    {
      name: "pbs_notes",
      label: "Notes",
      description: "Every note label.",
      node: { label: "Note", fields: [{ name: "label", label: "Label", type: "text" }] },
    },
  ],
  listSourcesOperation: "note_lists",
  onActivate: async (ctx) => {
    const existing = await q(ctx).list("notes", { limit: 1 });
    if (existing.length === 0) await q(ctx).insert("notes", { label: "seed" });
  },
  operations: {
    add: async (ctx, args) => q(ctx).insert("notes", { label: (args as { label: string }).label }),
    rename: async (ctx, args) => {
      const a = args as { id: string; label: string };
      await q(ctx).update("notes", a.id, { label: a.label });
      return {};
    },
    preview: async (ctx) => {
      const notes = await q(ctx).list("notes", { orderBy: "label", orderDir: "asc" });
      return { html: `<p>${notes.map((n) => String(n.label)).join(",")}</p>` };
    },
    preview_write: async (ctx) => q(ctx).insert("notes", { label: "from-preview" }),
    swap: async (ctx, args) => {
      const a = args as { id: string; from: string; to: string };
      return q(ctx).compareAndSwap("notes", a.id, { label: a.from }, { label: a.to });
    },
    relabel_many: async (ctx, args) => {
      const a = args as { ids: string[]; label: string };
      await q(ctx).updateMany("notes", a.ids, { label: a.label });
      return {};
    },
    remove: async (ctx, args) => {
      await q(ctx).delete("notes", (args as { id: string }).id);
      return {};
    },
    list: async (ctx) => q(ctx).list("notes", { orderBy: "label", orderDir: "asc" }),
    // #1669 — changes the rows a list returned, then lists again.
    list_after_changing: async (ctx) => {
      const rows = await q(ctx).list("notes", { orderBy: "label", orderDir: "asc" });
      for (const row of rows) row.label = "changed-in-memory";
      return q(ctx).list("notes", { orderBy: "label", orderDir: "asc" });
    },
    // #1843 — the distinct labels among `labels`, in a created_at window.
    distinct_labels: async (ctx, args) => {
      const a = args as { labels: string[]; since?: string; before?: string };
      const values = await q(ctx).distinct("notes", "label", {
        anyOf: { label: a.labels },
        ...(a.since ? { since: a.since } : {}),
        ...(a.before ? { before: a.before } : {}),
      });
      return values.map(String).sort();
    },
    // #1213 — keyset paging by id (+ an optional anyOf), `pageSize` rows a read.
    page_by_id: async (ctx, args) => {
      const a = args as { pageSize: number; labels?: string[] };
      const out: { id: string; label: string }[] = [];
      let afterId: string | undefined;
      for (let reads = 1; ; reads++) {
        const page = (await q(ctx).list("notes", {
          orderBy: "id",
          orderDir: "asc",
          limit: a.pageSize,
          ...(a.labels ? { anyOf: { label: a.labels } } : {}),
          ...(afterId ? { afterId } : {}),
        })) as { id: string; label: string }[];
        out.push(...page);
        if (page.length < a.pageSize) return { rows: out, reads };
        afterId = page[page.length - 1]?.id;
      }
    },
    note_lists: async (ctx, args) => {
      const notes = await q(ctx).list("notes", { orderBy: "label", orderDir: "asc" });
      const items = notes.map((n) => ({ id: String(n.id), values: { label: String(n.label) } }));
      const pageIds = (args as { pageIds: string[] }).pageIds;
      return { sources: Object.fromEntries(pageIds.map((id) => [id, { pbs_notes: items }])) };
    },
    retitle_page: async (ctx, args) => {
      const cms = (ctx as Ctx).cms;
      if (!cms) throw new Error("cms missing");
      const a = args as { pageId: string; title: string };
      await cms.call("pages.update", { pageId: a.pageId, title: a.title });
      return {};
    },
  },
});

async function withSystemSql<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL!);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  resetPluginHost();
  await withSystemSql(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    const byPluginActor = `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`;
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug = '${SLUG}'`);
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
  });
}

/** Live rows, host columns included, read inside the plugin's RLS scope. */
async function liveRows(): Promise<
  { id: string; label: string; caelo_deleted_at: unknown; caelo_chat_branch_id: string | null }[]
> {
  return withSystemSql(async (tx) => {
    const [p] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
      id: string;
    }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${p?.id}', true)`);
    return (await tx.unsafe(
      `SELECT id::text AS id, label, caelo_deleted_at, caelo_chat_branch_id::text AS caelo_chat_branch_id FROM "${SCHEMA}".notes ORDER BY label`,
    )) as never;
  });
}

interface Chat {
  readonly chatSessionId: string;
  readonly chatBranchId: string;
  readonly invocation: PluginInvocation;
}

async function newChat(title: string): Promise<Chat> {
  const r = await execute(registry, adapter, humanCtx, "chat.create_session", {
    isolation: "experiment",
    title: `${PFX}${title}`,
  });
  if (!r.ok) throw new Error("create chat");
  const { chatSessionId, chatBranchId } = r.value as {
    chatSessionId: string;
    chatBranchId: string;
  };
  return {
    chatSessionId,
    chatBranchId,
    invocation: {
      origin: "chat",
      actorId: AI,
      operatorActorId: HUMAN,
      chatBranchId,
      chatTaskId: chatSessionId,
    },
  };
}

const MAIN: PluginInvocation = { origin: "owner-panel", actorId: HUMAN };

async function call(invocation: PluginInvocation, operationName: string, args: unknown = {}) {
  return runPluginOperation({ pluginSlug: SLUG, operationName, args, invocation });
}

async function labels(invocation: PluginInvocation): Promise<string[]> {
  const r = await call(invocation, "list");
  if (!r.ok) throw new Error(r.error.message);
  return (r.value as { label: string }[]).map((n) => n.label);
}

function idOf(value: unknown): string {
  return (value as { id: string }).id;
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const infra: PluginHostInfra = { adapter, registry, lockPluginRow };
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: plugin }],
  });
  expect(report.failed).toEqual([]);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("branch-aware plugin storage", () => {
  let seedId = "";

  it("onActivate seeds on main before anything reads", async () => {
    expect(await labels(MAIN)).toEqual(["seed"]);
    const [seed] = await liveRows();
    expect(seed?.caelo_chat_branch_id).toBeNull();
    seedId = seed?.id ?? "";
  });

  it("keeps a chat's writes on its branch and locks the rows it touches", async () => {
    const a = await newChat("a");
    const added = await call(a.invocation, "add", { label: "a-new" });
    if (!added.ok) throw new Error(added.error.message);
    expect((await call(a.invocation, "rename", { id: seedId, label: "seed-a" })).ok).toBe(true);

    // The chat sees its own state; main and the live rows do not.
    expect(await labels(a.invocation)).toEqual(["a-new", "seed-a"]);
    expect(await labels(MAIN)).toEqual(["seed"]);
    const live = await liveRows();
    expect(live.find((r) => r.id === seedId)?.label).toBe("seed");
    expect(live.find((r) => r.id === idOf(added.value))?.caelo_chat_branch_id).toBe(a.chatBranchId);

    // Pending changes and the change counter list both rows.
    const pending = await execute(registry, adapter, humanCtx, "chat.list_pending_changes", {
      chatSessionId: a.chatSessionId,
    });
    if (!pending.ok) throw new Error("pending");
    const globals = (pending.value as { pending: { globals: { kind: string; label: string }[] } })
      .pending.globals;
    expect(globals.filter((g) => g.kind === "pluginRow").map((g) => g.label)).toEqual([
      `${SLUG} · notes`,
      `${SLUG} · notes`,
    ]);
    const count = await execute(registry, adapter, humanCtx, "chat.branch_change_count", {
      chatSessionId: a.chatSessionId,
    });
    if (!count.ok) throw new Error("count");
    expect((count.value as { byKind: { pluginRows: number } }).byKind.pluginRows).toBe(2);

    // A preview render of the chat shows its branch; a main render does not.
    const PAGE = "00000000-0000-4000-8000-0000000000aa";
    const listed = async (chatBranchId: string | null) =>
      (
        (await resolveListSources([PAGE], { chatBranchId }, "directory", "skip")).get(PAGE)
          ?.pbs_notes ?? []
      ).map((i) => pluginValueOf(i.values.label)?.value ?? i.values.label);
    expect(await listed(a.chatBranchId)).toEqual(["a-new", "seed-a"]);
    expect(await listed(MAIN_RENDER.chatBranchId)).toEqual(["seed"]);

    // Stage merges the branch state live.
    const merged = await execute(registry, adapter, humanCtx, "chat.merge_to_main", {
      chatSessionId: a.chatSessionId,
    });
    if (!merged.ok) throw new Error(JSON.stringify(merged.error));
    expect(await labels(MAIN)).toEqual(["a-new", "seed-a"]);
    for (const row of await liveRows()) expect(row.caelo_chat_branch_id).toBeNull();

    // The merge left main-line snapshots for undo after publish.
    const mainCopies = await withSystemSql(
      async (tx) =>
        (await tx`
          SELECT count(*)::int AS n FROM plugin_row_snapshots prs
          JOIN site_snapshots ss ON ss.id = prs.site_snapshot_id
          WHERE ss.op_kind = 'chat.merge_to_main' AND ss.chat_branch_id IS NULL
            AND prs.schema_name = ${SCHEMA}
        `) as { n: number }[],
    );
    expect(mainCopies[0]?.n).toBe(2);

    // Stage released the lock: the other chat acquires the row freely.
    const b = await newChat("b");
    expect((await call(b.invocation, "rename", { id: seedId, label: "seed-b" })).ok).toBe(true);

    // Issue #620 — a held row is taken over, not blocked: chat A's write
    // adopts B's unstaged rename (A builds on it, B's pending set loses it).
    expect((await call(a.invocation, "rename", { id: seedId, label: "seed-a2" })).ok).toBe(true);
    expect(await labels(a.invocation)).toContain("seed-a2");
    const bPending = await execute(registry, adapter, humanCtx, "chat.list_pending_changes", {
      chatSessionId: b.chatSessionId,
    });
    if (!bPending.ok) throw new Error("pending b");
    expect(
      (bPending.value as { pending: { globals: { kind: string }[] } }).pending.globals.filter(
        (g) => g.kind === "pluginRow",
      ),
    ).toEqual([]);
    const takeover = await withSystemSql(
      async (tx) =>
        (await tx`
          SELECT adopted_snapshot_count AS n FROM chat_lock_takeovers
          WHERE entity_kind = 'pluginRow' AND entity_id = ${seedId}::uuid
        `) as { n: number }[],
    );
    expect(takeover.map((t) => t.n)).toEqual([1]);
    // Main is untouched by both unstaged edits.
    expect(await labels(MAIN)).toEqual(["a-new", "seed-a"]);
  });

  it("discards a chat's branch state and never merges a discarded chat", async () => {
    const c = await newChat("c");
    const added = await call(c.invocation, "add", { label: "c-new" });
    if (!added.ok) throw new Error(added.error.message);
    const aNew = (await liveRows()).find((r) => r.label === "a-new");
    expect((await call(c.invocation, "remove", { id: aNew?.id })).ok).toBe(true);
    expect(await labels(c.invocation)).toEqual(["c-new", "seed-a"]);

    const discarded = await execute(registry, adapter, humanCtx, "chat.discard_branch", {
      chatSessionId: c.chatSessionId,
    });
    if (!discarded.ok) throw new Error(JSON.stringify(discarded.error));
    expect((discarded.value as { droppedRows: number }).droppedRows).toBe(1);

    const live = await liveRows();
    expect(live.find((r) => r.label === "c-new")?.caelo_deleted_at).not.toBeNull();
    expect(live.find((r) => r.label === "a-new")?.caelo_deleted_at).toBeNull();
    expect(await labels(MAIN)).toEqual(["a-new", "seed-a"]);

    const publish = await execute(registry, adapter, humanCtx, "chat.publish", {
      chatSessionId: c.chatSessionId,
    });
    expect(publish.ok).toBe(false);
    if (!publish.ok) expect(JSON.stringify(publish.error)).toContain("discarded");
  });

  it("refuses a write from an archived chat and keeps nothing of it (#1102)", async () => {
    const closed = await newChat("closed");
    const archived = await execute(registry, adapter, humanCtx, "chat.archive_session", {
      chatSessionId: closed.chatSessionId,
    });
    if (!archived.ok) throw new Error(JSON.stringify(archived.error));
    const before = (await liveRows()).length;
    const added = await call(closed.invocation, "add", { label: "into-closed" });
    expect(added.ok).toBe(false);
    if (!added.ok) {
      expect(added.error.message).toContain("this chat was archived, so the change was not saved");
    }
    expect((await liveRows()).length).toBe(before);
    expect((await liveRows()).some((r) => r.label === "into-closed")).toBe(false);
  });

  it("refuses private-storage writes from a render call", async () => {
    const r = await call({ origin: "render", actorId: SYSTEM_ACTOR_ID }, "add", { label: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("cannot write from a render call");
  });

  // #1212 — a render call only reads; the preview makes several per view
  // of a page, and an audit row (in a transaction of its own) per call
  // recorded nothing anyone acted on.
  it("keeps no audit row for a render call, and one for an authoring call", async () => {
    const auditRows = async () =>
      withSystemSql(async (tx) => {
        const rows = (await tx`
          SELECT count(*)::int AS n FROM audit_events WHERE operation = ${`${SLUG}.list`}
        `) as { n: number }[];
        return rows[0]?.n ?? 0;
      });
    const before = await auditRows();
    const rendered = await call({ origin: "render", actorId: SYSTEM_ACTOR_ID }, "list");
    expect(rendered.ok).toBe(true);
    expect(await auditRows()).toBe(before);
    const authored = await call({ origin: "system", actorId: SYSTEM_ACTOR_ID }, "list");
    expect(authored.ok).toBe(true);
    expect(await auditRows()).toBe(before + 1);
  });

  it("writes core entities from a chat on the chat's branch", async () => {
    const t = await execute(registry, adapter, humanCtx, "templates.create", {
      pageType: "home",
      slug: `${PFX}t`,
      displayName: "T",
      html: '<caelo-slot name="content"></caelo-slot>',
      css: "",
    });
    if (!t.ok) throw new Error("seed template");
    const p = await execute(registry, adapter, humanCtx, "pages.create", {
      slug: `${PFX}p`,
      title: "Before",
      templateId: (t.value as { templateId: string }).templateId,
    });
    if (!p.ok) throw new Error("seed page");
    const pageId = (p.value as { pageId: string }).pageId;

    const d = await newChat("d");
    const r = await call(d.invocation, "retitle_page", { pageId, title: "After" });
    if (!r.ok) throw new Error(r.error.message);

    const rows = await withSystemSql(
      async (tx) =>
        (await tx`
          SELECT p.title,
                 (SELECT count(*)::int FROM page_snapshots ps
                    JOIN site_snapshots ss ON ss.id = ps.site_snapshot_id
                   WHERE ps.page_id = p.id AND ss.chat_branch_id = ${d.chatBranchId}::uuid) AS branched
          FROM pages p WHERE p.id = ${pageId}::uuid
        `) as { title: string; branched: number }[],
    );
    expect(rows[0]?.title).toBe("Before");
    expect(rows[0]?.branched).toBeGreaterThan(0);
  });

  it("compare-and-swap in a chat checks the chat's view and leaves main alone", async () => {
    const added = await call(MAIN, "add", { label: "cas-base" });
    if (!added.ok) throw new Error(added.error.message);
    const id = idOf(added.value);
    const f = await newChat("f");
    const swap = async (invocation: PluginInvocation, from: string, to: string) => {
      const r = await call(invocation, "swap", { id, from, to });
      if (!r.ok) throw new Error(r.error.message);
      return r.value;
    };
    expect(await swap(f.invocation, "cas-base", "cas-f")).toBe(true);
    // The chat now sees its own value; a second swap from the old value loses.
    expect(await swap(f.invocation, "cas-base", "cas-x")).toBe(false);
    expect(await labels(f.invocation)).toContain("cas-f");
    // Main never saw the branch write.
    expect(await labels(MAIN)).toContain("cas-base");
    expect((await liveRows()).find((r) => r.id === id)?.label).toBe("cas-base");
  });

  it("updates many rows in a chat on its branch under one header, every row or none (#1391)", async () => {
    const ids: string[] = [];
    for (const label of ["um-1", "um-2", "um-3"]) {
      const added = await call(MAIN, "add", { label });
      if (!added.ok) throw new Error(added.error.message);
      ids.push(idOf(added.value));
    }
    const g = await newChat("g");
    // One row already edited in the chat: the bulk write starts from that state.
    expect((await call(g.invocation, "rename", { id: ids[0], label: "um-1-chat" })).ok).toBe(true);
    const missing = [crypto.randomUUID(), crypto.randomUUID()];
    const refused = await call(g.invocation, "relabel_many", {
      ids: [missing[0], ...ids, missing[1]],
      label: "um-x",
    });
    expect(refused.ok).toBe(false);
    // Every missing row is named, so one retry can drop them all.
    if (!refused.ok) for (const id of missing) expect(refused.error.message).toContain(id);
    expect(await labels(g.invocation)).not.toContain("um-x");

    const done = await call(g.invocation, "relabel_many", { ids, label: "um-bulk" });
    if (!done.ok) throw new Error(done.error.message);
    expect((await labels(g.invocation)).filter((l) => l === "um-bulk")).toHaveLength(3);
    // Main and the live rows never saw the branch write.
    expect(await labels(MAIN)).toEqual(expect.arrayContaining(["um-1", "um-2", "um-3"]));
    const live = await liveRows();
    expect(ids.map((id) => live.find((r) => r.id === id)?.label)).toEqual(["um-1", "um-2", "um-3"]);
    const headers = await withSystemSql(
      async (tx) =>
        (await tx`
          SELECT h.id, count(*)::int AS n FROM site_snapshots h
          JOIN plugin_row_snapshots prs ON prs.site_snapshot_id = h.id
          WHERE h.chat_branch_id = ${g.chatBranchId}::uuid AND prs.row_id = ANY(${ids}::uuid[])
          GROUP BY h.id ORDER BY n
        `) as { n: number }[],
    );
    // The single rename, then one header for the three rows of the bulk write.
    expect(headers.map((h) => h.n)).toEqual([1, 3]);
  });

  it("runs two bulk writes over the same rows in opposite orders without a deadlock (#1391)", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const added = await call(MAIN, "add", { label: `ud-${i}` });
      if (!added.ok) throw new Error(added.error.message);
      ids.push(idOf(added.value));
    }
    const h = await newChat("h");
    const results = await Promise.all([
      call(h.invocation, "relabel_many", { ids, label: "ud-a" }),
      call(h.invocation, "relabel_many", { ids: [...ids].reverse(), label: "ud-b" }),
    ]);
    // Both wait their turn on the rows; neither is aborted as a deadlock.
    expect(results.map((r) => (r.ok ? "ok" : r.error.message))).toEqual(["ok", "ok"]);
    const seen = await labels(h.invocation);
    const final = seen.filter((l) => l === "ud-a" || l === "ud-b");
    expect(final).toHaveLength(6);
    expect(new Set(final).size).toBe(1);
  });

  it("a later write wins even when its transaction began first (#1573)", async () => {
    // Snapshot headers used to be dated by transaction start. A write whose
    // transaction began first and got the row's lock second dated itself
    // before the write it built on, so the chat kept seeing the older value
    // (and two writes begun in the same microsecond tied, each row going to
    // the random snapshot id: the mixed labels of the test above).
    const rows: string[] = [];
    for (const label of ["ul-w", "ul-x"]) {
      const added = await call(MAIN, "add", { label });
      if (!added.ok) throw new Error(added.error.message);
      rows.push(idOf(added.value));
    }
    const [w, x] = [...rows].sort() as [string, string];
    const h = await newChat("h");
    // The chat's first write to `w` creates its lock row.
    expect((await call(h.invocation, "rename", { id: w, label: "ul-w1" })).ok).toBe(true);

    const sql = new SQL(ADMIN_URL!);
    const reserved = await sql.reserve();
    try {
      // Hold `w`'s lock row, so the late call (w first, then x, in id
      // order) starts its transaction and waits there.
      await reserved.unsafe("BEGIN");
      await reserved.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await reserved`
        SELECT 1 FROM chat_entity_locks
        WHERE entity_kind = 'pluginRow' AND entity_id = ${w}::uuid FOR UPDATE
      `;
      const late = call(h.invocation, "relabel_many", { ids: [w, x], label: "ul-late" });
      for (let i = 0; i < 200; i += 1) {
        const [waiting] = (await sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `) as { n: number }[];
        if ((waiting?.n ?? 0) > 0) break;
        await Bun.sleep(10);
      }
      // Meanwhile a second call writes `x` to the end.
      const early = await call(h.invocation, "relabel_many", { ids: [x], label: "ul-early" });
      expect(early.ok).toBe(true);
      await reserved.unsafe("COMMIT");
      expect((await late).ok).toBe(true);
    } finally {
      reserved.release();
      await sql.end();
    }
    // The late call read "ul-early" and wrote over it: its value stands.
    const seen = await labels(h.invocation);
    expect(seen.filter((l) => l.startsWith("ul-"))).toEqual(["ul-late", "ul-late"]);
  });

  it("pages by id and filters by anyOf across a chat's overlay, each row once (#1213)", async () => {
    for (const label of ["p-1", "p-2", "p-3", "p-4", "p-5"]) {
      expect((await call(MAIN, "add", { label })).ok).toBe(true);
    }
    const h = await newChat("h");
    const live = await liveRows();
    const p2 = live.find((r) => r.label === "p-2")?.id ?? "";
    const p4 = live.find((r) => r.label === "p-4")?.id ?? "";
    // The chat renames one live row, deletes another and adds two of its own.
    expect((await call(h.invocation, "rename", { id: p2, label: "p-2h" })).ok).toBe(true);
    expect((await call(h.invocation, "remove", { id: p4 })).ok).toBe(true);
    expect((await call(h.invocation, "add", { label: "h-1" })).ok).toBe(true);
    expect((await call(h.invocation, "add", { label: "h-2" })).ok).toBe(true);

    const paged = async (invocation: PluginInvocation, args: object) => {
      const r = await call(invocation, "page_by_id", args);
      if (!r.ok) throw new Error(r.error.message);
      return r.value as { rows: { id: string; label: string }[]; reads: number };
    };
    const all = await labels(h.invocation);
    const byTwo = await paged(h.invocation, { pageSize: 2 });
    // Every row of the chat's view, none twice, in id order.
    expect(byTwo.rows.map((r) => r.label).sort()).toEqual([...all].sort());
    expect(new Set(byTwo.rows.map((r) => r.id)).size).toBe(byTwo.rows.length);
    expect(byTwo.rows.map((r) => r.id)).toEqual(byTwo.rows.map((r) => r.id).sort());
    expect(byTwo.reads).toBe(Math.floor(all.length / 2) + 1);

    // anyOf matches the chat's values: the renamed row under its new label,
    // the deleted row not at all, a branch-created row too.
    const wanted = ["p-2", "p-2h", "p-4", "h-2", "p-5"];
    const some = await paged(h.invocation, { pageSize: 2, labels: wanted });
    expect(some.rows.map((r) => r.label).sort()).toEqual(["h-2", "p-2h", "p-5"]);
    // Main still sees its own rows only.
    const mainSome = await paged(MAIN, { pageSize: 1000, labels: wanted });
    expect(mainSome.rows.map((r) => r.label).sort()).toEqual(["p-2", "p-4", "p-5"]);
  });

  it("distinct applies since and before to a chat's overlay rows as to main's (Codex on #1845)", async () => {
    for (const label of ["w-1", "w-2"]) {
      expect((await call(MAIN, "add", { label })).ok).toBe(true);
    }
    const w2 = (await liveRows()).find((r) => r.label === "w-2")?.id ?? "";
    await Bun.sleep(20);
    const cut = new Date().toISOString();
    await Bun.sleep(20);
    const h = await newChat("w");
    // An overlay row created before the cut (a renamed main row) and one after it.
    expect((await call(h.invocation, "rename", { id: w2, label: "w-2h" })).ok).toBe(true);
    expect((await call(h.invocation, "add", { label: "w-3" })).ok).toBe(true);
    const distinct = async (window: { since?: string; before?: string }) => {
      const r = await call(h.invocation, "distinct_labels", {
        labels: ["w-1", "w-2", "w-2h", "w-3"],
        ...window,
      });
      if (!r.ok) throw new Error(r.error.message);
      return r.value as string[];
    };
    expect(await distinct({ since: cut })).toEqual(["w-3"]);
    expect(await distinct({ before: cut })).toEqual(["w-1", "w-2h"]);
    expect(await distinct({})).toEqual(["w-1", "w-2h", "w-3"]);
  });

  it("refuses anyOf with more than 1000 values instead of cutting the list (#1213)", async () => {
    const r = await call(MAIN, "page_by_id", {
      pageSize: 2,
      labels: Array.from({ length: 1001 }, (_, i) => `x-${i}`),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("at most 1000 values");
  });

  it("previews the author's chat drafts read-only, and main from the panel", async () => {
    const g = await newChat("g");
    const added = await call(g.invocation, "add", { label: "draft-g" });
    if (!added.ok) throw new Error(added.error.message);
    const preview = async (invocation: PluginInvocation) => {
      const r = await runPluginOperation({
        pluginSlug: SLUG,
        operationName: "preview",
        args: {},
        readOnlyPreview: true,
        invocation,
      });
      if (!r.ok) throw new Error(r.error.message);
      return (r.value as { html: string }).html;
    };
    const author: PluginInvocation = {
      origin: "chat",
      actorId: HUMAN,
      operatorActorId: HUMAN,
      chatBranchId: g.chatBranchId,
    };
    expect(await preview(author)).toContain("draft-g");
    expect(await preview(MAIN)).not.toContain("draft-g");
    // Only the declared preview operation, and it cannot write.
    const write = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "preview_write",
      args: {},
      readOnlyPreview: true,
      invocation: author,
    });
    expect(write.ok).toBe(false);
  });
});

async function pluginIdOf(): Promise<string> {
  const rows = await withSystemSql(
    async (tx) =>
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as { id: string }[],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`plugin ${SLUG} not installed`);
  return id;
}

const sortedStates = (m: ReadonlyMap<string, PluginRowState>) =>
  [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

/** The remembered pending rows of `notes` on the branch are what a fresh read gives (#1669). */
async function expectOverlayExact(chatBranchId: string): Promise<void> {
  const input = { pluginId: await pluginIdOf(), table: "notes", chatBranchId };
  await adapter.withAdminTransaction(humanCtx, async (tx) => {
    const remembered = await loadBranchOverlay(tx, input);
    const fresh = await loadBranchRowStates(tx, input);
    expect(sortedStates(remembered)).toEqual(sortedStates(fresh));
  });
}

describe("#1669 — a branch's pending rows, carried by the journal between reads", () => {
  it("reads them once, again only after a change, and stays exact through every kind of change", async () => {
    const x = await newChat("x1669");
    const y = await newChat("y1669");
    for (const label of ["x-one", "x-two", "x-three"]) {
      const added = await call(x.invocation, "add", { label });
      if (!added.ok) throw new Error(added.error.message);
    }
    const main = await labels(MAIN);
    const live = await liveRows();
    const mainRow = live.find(
      (r) => r.caelo_chat_branch_id === null && r.caelo_deleted_at === null,
    );
    if (!mainRow) throw new Error("no main row");
    const byLabel = (label: string) => live.find((r) => r.label === label)?.id;

    clearBranchOverlayCache();
    const before = branchOverlayReadCount();
    const first = await labels(x.invocation);
    expect(first).toEqual([...main, "x-one", "x-three", "x-two"].sort());
    expect(await labels(x.invocation)).toEqual(first);
    expect(await labels(x.invocation)).toEqual(first);
    // Three lists, one read of the pending rows.
    expect(branchOverlayReadCount()).toBe(before + 1);
    await expectOverlayExact(x.chatBranchId);

    // An update and a delete on the branch: each is seen by the next list.
    expect(
      (await call(x.invocation, "rename", { id: byLabel("x-two"), label: "x-two-b" })).ok,
    ).toBe(true);
    expect(await labels(x.invocation)).toContain("x-two-b");
    expect((await call(x.invocation, "remove", { id: byLabel("x-three") })).ok).toBe(true);
    expect(await labels(x.invocation)).not.toContain("x-three");
    await expectOverlayExact(x.chatBranchId);

    // A takeover moves x's pending rename of a main row to y.
    expect((await call(x.invocation, "rename", { id: mainRow.id, label: "main-x" })).ok).toBe(true);
    expect(await labels(x.invocation)).toContain("main-x");
    expect((await call(y.invocation, "rename", { id: mainRow.id, label: "main-y" })).ok).toBe(true);
    expect(await labels(x.invocation)).not.toContain("main-x");
    expect(await labels(x.invocation)).toContain(mainRow.label);
    expect(await labels(y.invocation)).toContain("main-y");
    await expectOverlayExact(x.chatBranchId);
    await expectOverlayExact(y.chatBranchId);

    // Stage: x's rows leave the branch's pending set and are main rows now.
    const merged = await execute(registry, adapter, humanCtx, "chat.merge_to_main", {
      chatSessionId: x.chatSessionId,
    });
    if (!merged.ok) throw new Error(JSON.stringify(merged.error));
    expect(await labels(MAIN)).toEqual(expect.arrayContaining(["x-one", "x-two-b"]));
    await expectOverlayExact(x.chatBranchId);
    await expectOverlayExact(y.chatBranchId);
  });

  it("#1965 — a write carries the remembered rows forward: N writes, each followed by a read, read each row about once", async () => {
    const v = await newChat("v1965");
    clearBranchOverlayCache();
    expect(await labels(v.invocation)).not.toContain("v-0");
    const N = 30;
    const reads = branchOverlayReadCount();
    const rows = branchOverlayRowsRead();
    for (let i = 0; i < N; i += 1) {
      const added = await call(v.invocation, "add", { label: `v-${i}` });
      if (!added.ok) throw new Error(added.error.message);
      // Read after each write, as the translation step's next write does.
      expect(await labels(v.invocation)).toContain(`v-${i}`);
    }
    // Each pending row is read once (it is new), not once per later write:
    // the whole overlay is read again by no read, so 1 + 2 + … + N = 465
    // rows became N.
    expect(branchOverlayReadCount()).toBe(reads);
    expect(branchOverlayRowsRead() - rows).toBeLessThanOrEqual(N + 2);
    await expectOverlayExact(v.chatBranchId);
    // A change the journal rows cannot narrow (a Stage moves the pending
    // rows to main: snapshot headers change) still reads the overlay whole,
    // and exactly.
    const merged = await execute(registry, adapter, humanCtx, "chat.merge_to_main", {
      chatSessionId: v.chatSessionId,
    });
    if (!merged.ok) throw new Error(JSON.stringify(merged.error));
    expect(await labels(v.invocation)).toContain(`v-${N - 1}`);
    expect(branchOverlayReadCount()).toBe(reads + 1);
    await expectOverlayExact(v.chatBranchId);
  });

  it("hands out copies: a caller that changes a listed row changes no later read", async () => {
    const w = await newChat("w1669");
    const added = await call(w.invocation, "add", { label: "w-kept" });
    if (!added.ok) throw new Error(added.error.message);
    const expected = await labels(w.invocation);
    expect(expected).toContain("w-kept");
    const changed = await call(w.invocation, "list_after_changing");
    if (!changed.ok) throw new Error(changed.error.message);
    expect((changed.value as { label: string }[]).map((n) => n.label)).toEqual(expected);
    expect(await labels(w.invocation)).toEqual(expected);
    await expectOverlayExact(w.chatBranchId);
  });

  it("never keeps what a transaction saw of its own uncommitted writes", async () => {
    const z = await newChat("z1669");
    const added = await call(z.invocation, "add", { label: "z-kept" });
    if (!added.ok) throw new Error(added.error.message);
    // Remembered now.
    expect(await labels(z.invocation)).toContain("z-kept");
    const input = { pluginId: await pluginIdOf(), table: "notes", chatBranchId: z.chatBranchId };
    const phantom = crypto.randomUUID();
    const state = JSON.stringify({
      schemaVersion: 1,
      values: { id: phantom, label: "z-phantom" },
      deletedAt: null,
      version: 1,
    });
    const rolledBack = adapter.withAdminTransaction(humanCtx, async (tx) => {
      await tx.execute(sql`
        WITH h AS (
          INSERT INTO site_snapshots (actor_id, op_kind, description, chat_task_id, chat_branch_id)
          VALUES (${HUMAN}::uuid, 'plugin_storage.insert', ${`${PFX}phantom`},
                  ${z.chatSessionId}::uuid, ${z.chatBranchId}::uuid)
          RETURNING id)
        INSERT INTO plugin_row_snapshots (site_snapshot_id, plugin_id, schema_name, table_name, row_id, state)
        SELECT h.id, ${input.pluginId}::uuid, ${SCHEMA}, 'notes', ${phantom}::uuid, (${state}::text)::jsonb
          FROM h`);
      // The transaction sees its own pending row...
      expect((await loadBranchOverlay(tx, input)).has(phantom)).toBe(true);
      throw new Error("roll back");
    });
    await expect(rolledBack).rejects.toThrow("roll back");
    // ...and nothing of it is remembered once it rolled back.
    expect(await labels(z.invocation)).not.toContain("z-phantom");
    expect(await labels(z.invocation)).toContain("z-kept");
    await expectOverlayExact(z.chatBranchId);
  });
});

describe("#1853 — a Stage takes a branch's plugin rows together", () => {
  // The merge counts the branch's pending plugin rows in the draft head
  // (it joined every plugin row state to the pending headers before).
  // Same verdicts as before: a part of them is refused, all of them merge,
  // and a row written twice or taken back counts as what is pending.
  it("refuses a part of the pending plugin rows and merges all of them", async () => {
    const c = await newChat("together");
    const one = await call(c.invocation, "add", { label: "t-one" });
    const two = await call(c.invocation, "add", { label: "t-two" });
    if (!one.ok || !two.ok) throw new Error("add");
    // A second pending state of the same row is still one row.
    expect((await call(c.invocation, "rename", { id: idOf(one.value), label: "t-one-b" })).ok).toBe(
      true,
    );
    const stage = (entityIds: readonly string[]) =>
      execute(registry, adapter, humanCtx, "chat.merge_to_main", {
        chatSessionId: c.chatSessionId,
        entities: entityIds.map((entityId) => ({ kind: "pluginRow", entityId })),
      });

    const part = await stage([idOf(one.value)]);
    expect(part.ok).toBe(false);
    if (!part.ok) {
      expect(JSON.stringify(part.error)).toContain(
        "plugin changes in this chat must be published together",
      );
    }
    expect(await labels(MAIN)).not.toContain("t-one-b");

    // The draft head holds exactly the rows the pending headers hold.
    const counted = await withSystemSql(async (tx) => {
      const head = await tx`
        SELECT count(DISTINCT entity_id)::int AS n FROM draft_pending_entities
         WHERE chat_branch_id = ${c.chatBranchId}::uuid AND entity_kind = 'pluginRow'`;
      const headers = await tx`
        SELECT count(DISTINCT prs.row_id)::int AS n
          FROM plugin_row_snapshots prs JOIN site_snapshots ss ON ss.id = prs.site_snapshot_id
         WHERE ss.chat_branch_id = ${c.chatBranchId}::uuid
           AND ss.staged_at IS NULL AND ss.undone_at IS NULL`;
      return { head: head[0]?.n as number, headers: headers[0]?.n as number };
    });
    expect(counted).toEqual({ head: 2, headers: 2 });

    const all = await stage([idOf(one.value), idOf(two.value)]);
    if (!all.ok) throw new Error(JSON.stringify(all.error));
    const live = await labels(MAIN);
    expect(live).toContain("t-one-b");
    expect(live).toContain("t-two");
  });
});
