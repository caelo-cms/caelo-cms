// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the draft feed and the own rows of a render chunk, on
 * real Postgres with the plugin host:
 *
 * - the first drain runs the full pass (every module and instance of main,
 *   with the plugin's rows); then each batch of changes arrives once, with
 *   the changed items' content, read ONCE for every subscriber;
 * - a chat's change arrives on its branch, and the answer's rows land
 *   there; main keeps its own;
 * - "needs more": an instance names its module, which comes in the second
 *   call with its rows, read after the first answer was stored;
 * - adversarial: a draft handler answering findings, reading core
 *   content, or writing its search collection through `ctx.collections`
 *   (a chat's unstaged text would reach the next Stage's index) is refused
 *   with the next step, and the batch comes again;
 *   a pass interrupted after a chunk goes on from its cursor;
 * - a render chunk carries the plugin's own rows: one read per table and
 *   chunk, whatever the number of pages.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  drainChangeConsumers,
  MAIN_RENDER,
  resetPluginHost,
  resetPluginHostSync,
  resolveListSources,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedDraftArgs,
  definePlugin,
  type PluginContextTier1,
  type RenderOwnRows,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1843d",
};
const A = "t1843d-a";
const B = "t1843d-b";
const PFX = "t1843d-";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

type Mode = "rows" | "findings" | "core" | "needs" | "collections";
let mode: Mode = "rows";
const calls = new Map<string, ContentFeedDraftArgs[]>([
  [A, []],
  [B, []],
]);
const renderCalls: (RenderOwnRows & { slug: string; pageIds: string[] })[] = [];

/** A draft subscriber: a note per module (its html's length), and per instance in `needs` mode. */
function subscriber(slug: string, withInstances: boolean) {
  return definePlugin<PluginContextTier1>({
    slug,
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "notes.",
        columns: { module_id: "uuid", length: "int" },
        direction: { adminOnly: { draft: true } },
        indexes: [["module_id"]],
      },
      pages_seen: {
        description: "pages seen.",
        columns: { page_id: "uuid", label: "text" },
        direction: { adminOnly: { draft: true } },
        indexes: [["page_id"], ["label"]],
      },
      settings: {
        description: "settings.",
        columns: { label: "text" },
        direction: { adminOnly: { draft: true } },
      },
    },
    requestedCapabilities: [
      "page_output",
      "change_journal",
      "cms_admin",
      "list_sources",
      "collections",
    ],
    collections: {
      modules: {
        description: "Every module's markup, for a test search.",
        fields: { html: { kind: "text" } },
        maxDocuments: 1000,
        maxDocumentBytes: 10_000,
      },
    },
    contentFeed: {
      operation: "feed",
      subscriptions: [
        {
          name: "modules",
          feed: "draft",
          items: "modules",
          lines: "all",
          ownRows: [{ table: "notes", key: "module_id" }],
        },
        ...(withInstances
          ? [
              {
                name: "instances",
                feed: "draft" as const,
                items: "sharedContent" as const,
                lines: "all" as const,
              },
            ]
          : []),
      ],
    },
    listSources: [
      {
        name: `t1843d_seen_${slug.slice(-1)}`,
        label: "Seen",
        description: "Test list.",
        node: { label: "Seen", fields: [{ name: "label", label: "Label", type: "text" }] },
      },
    ],
    listSourcesOperation: "lists",
    renderOwnRows: {
      listSources: {
        byItem: [{ table: "pages_seen", key: "page_id" }],
        tables: ["settings"],
        distinct: [{ table: "pages_seen", column: "label" }],
      },
    },
    operations: {
      notes: async (ctx) => ctx.adminQuery?.readAll("notes"),
      seed: async (ctx, args) => {
        const a = args as { table: string; rows: Record<string, unknown>[] };
        return ctx.adminQuery?.insertMany(a.table, a.rows);
      },
      lists: async (_ctx, args) => {
        const a = args as RenderOwnRows & { pageIds: string[] };
        renderCalls.push({ ...a, slug });
        return {
          sources: Object.fromEntries(
            a.pageIds.map((id) => [id, { [`t1843d_seen_${slug.slice(-1)}`]: [] }]),
          ),
        };
      },
      feed: async (ctx, args) => {
        const a = args as ContentFeedDraftArgs;
        calls.get(slug)?.push(a);
        if (slug === A && mode === "findings")
          return {
            findings: [{ pageId: crypto.randomUUID(), rule: "x", severity: "error", message: "m" }],
          };
        if (slug === A && mode === "core") await ctx.cms?.call("modules.list", {});
        if (slug === A && mode === "collections") {
          const handle = ctx.collections?.modules;
          if (!handle) throw new Error("the test plugin's collection handle is missing");
          await handle.upsert(
            a.modules.map((m) => ({
              id: m.id,
              lang: "en",
              values: { html: m.content?.html ?? "" },
            })),
          );
        }
        if (slug === A && mode === "needs" && a.sharedContent.length > 0 && !a.more)
          return {
            needs: {
              modules: [
                ...new Set(a.sharedContent.flatMap((i) => (i.content ? [i.content.moduleId] : []))),
              ],
            },
          };
        const modules = [...a.modules, ...(a.more?.modules ?? [])];
        return {
          rows: {
            notes: {
              upsert: modules
                .filter((m) => m.content)
                .map((m) => ({
                  key: { module_id: m.id },
                  values: { length: m.content?.html.length ?? 0 },
                })),
              delete: modules.filter((m) => !m.content).map((m) => ({ module_id: m.id })),
            },
          },
        };
      },
    },
  });
}

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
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
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    for (const slug of [A, B]) {
      const plugin = "SELECT id FROM plugins WHERE slug = $1";
      const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugin})`;
      await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM plugin_row_snapshots WHERE plugin_id IN (${plugin})`, [slug]);
      await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugin})`, [slug]);
      await tx.unsafe("DELETE FROM plugins WHERE slug = $1", [slug]);
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace(/-/g, "_")}" CASCADE`);
    }
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
  });
}

async function ok<T>(op: string, input: unknown, ctx: ExecutionContext = SYS): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Counts the operations run while `fn` runs, by name. */
async function counting<T>(fn: () => Promise<T>): Promise<{ value: T; ops: Map<string, number> }> {
  const ops = new Map<string, number>();
  const lookup = registry.lookup.bind(registry);
  registry.lookup = ((name: string) => {
    ops.set(name, (ops.get(name) ?? 0) + 1);
    return lookup(name);
  }) as typeof registry.lookup;
  try {
    return { value: await fn(), ops };
  } finally {
    registry.lookup = lookup;
  }
}

/** The draft feed's drain, as a journal wake-up runs it; the reports of the two subscribers. */
async function drain() {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  return new Map(reports.filter((r) => r.slug === A || r.slug === B).map((r) => [r.slug, r]));
}

/** A plugin's note rows as main, or a chat's branch, shows them (its own read). */
async function notes(slug: string, branch: string | null = null) {
  const r = await runPluginOperation({
    invocation: branch
      ? { origin: "chat", actorId: SYSTEM_ACTOR_ID, chatBranchId: branch }
      : { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: slug,
    operationName: "notes",
    args: {},
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value as { module_id: string; length: number }[];
}

const moduleIds: string[] = [];
let instanceId = "";

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  for (const n of [1, 2, 3]) {
    const m = await ok<{ moduleId: string }>("modules.create", {
      slug: `${PFX}m${n}`,
      displayName: `M${n}`,
      html: `<p>${"x".repeat(n)}{{text}}</p>`,
      css: "",
      js: "",
      fields: [{ name: "text", kind: "text", label: "Text" }],
    });
    moduleIds.push(m.moduleId);
  }
  const inst = await ok<{ contentInstanceId: string }>("content_instances.create", {
    moduleId: moduleIds[0],
    slug: `${PFX}i1`,
    purpose: "A test instance.",
    values: { text: "hello" },
  });
  instanceId = inst.contentInstanceId;
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: subscriber(A, true) }, { definition: subscriber(B, false) }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("the draft feed (#1843 wave 3)", () => {
  it("runs the full pass first: every module of main, with its rows, the progress on every call", async () => {
    const reports = await drain();
    expect(reports.get(A)).toMatchObject({ rebuilt: true });
    expect(reports.get(B)).toMatchObject({ rebuilt: true });
    const pass = (calls.get(A) ?? []).filter((c) => c.pass !== null);
    expect(pass.every((c) => c.branchId === null && c.pass?.reason === "new")).toBe(true);
    const seen = pass.flatMap((c) => c.modules.map((m) => m.id));
    for (const id of moduleIds) expect(seen.filter((x) => x === id)).toHaveLength(1);
    expect(pass.at(-1)?.final).toBe(true);
    expect((await notes(A)).filter((n) => moduleIds.includes(n.module_id))).toHaveLength(3);
  });

  it("hands a batch once, with the changed module's content and rows, read once for every subscriber", async () => {
    for (const c of calls.values()) c.length = 0;
    await ok("modules.update", { moduleId: moduleIds[1], html: "<section>changed</section>" });
    const { value: reports, ops } = await counting(drain);
    expect(reports.get(A)?.rebuilt).toBe(false);
    expect(reports.get(A)?.error).toBeUndefined();
    for (const slug of [A, B]) {
      const got = calls.get(slug) ?? [];
      expect(got).toHaveLength(1);
      expect(got[0]?.pass).toBeNull();
      expect(got[0]?.modules.map((m) => m.id)).toEqual([moduleIds[1]]);
      expect(got[0]?.modules[0]?.content?.html).toBe("<section>changed</section>");
      // Its row as the pass stored it (the length of `<p>xx{{text}}</p>`).
      expect(got[0]?.modules[0]?.ownRows.notes?.[0]).toMatchObject({ length: 17 });
    }
    // The changed module was read once for both subscribers, in one
    // transaction with whatever else the batch carries (#1998).
    expect(ops.get("content_feed.draft_contents")).toBe(1);
    expect(ops.get("modules.list")).toBeUndefined();
    expect((await notes(A)).find((n) => n.module_id === moduleIds[1])?.length).toBe(
      "<section>changed</section>".length,
    );
  });

  it("hands a chat's change on its branch, and stores the answer there", async () => {
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      isolation: "experiment",
      title: `${PFX}chat`,
    });
    for (const c of calls.values()) c.length = 0;
    await ok(
      "modules.update",
      { moduleId: moduleIds[2], html: "<div>draft</div>" },
      { ...SYS, chatBranchId: chat.chatBranchId, chatTaskId: chat.chatSessionId },
    );
    await drain();
    expect(calls.get(A)?.[0]?.branchId).toBe(chat.chatBranchId);
    expect(calls.get(A)?.[0]?.modules[0]?.content?.html).toBe("<div>draft</div>");
    // The branch shows the new note; main keeps its own.
    expect(
      (await notes(A, chat.chatBranchId)).find((n) => n.module_id === moduleIds[2])?.length,
    ).toBe(16);
    expect((await notes(A)).find((n) => n.module_id === moduleIds[2])?.length).toBe(18);
  });

  it("brings what an answer needs in a second call, read after the first answer was stored", async () => {
    mode = "needs";
    for (const c of calls.values()) c.length = 0;
    await ok("content_instances.set_values", { id: instanceId, values: { text: "hi" } });
    const reports = await drain();
    mode = "rows";
    expect(reports.get(A)?.error).toBeUndefined();
    const got = calls.get(A) ?? [];
    expect(got).toHaveLength(2);
    expect(got[0]?.sharedContent.map((i) => i.id)).toEqual([instanceId]);
    expect(got[1]?.more?.modules.map((m) => m.id)).toEqual([moduleIds[0]]);
    expect(got[1]?.more?.modules[0]?.ownRows.notes).toHaveLength(1);
  });

  it("refuses findings on a draft call with the next step; the batch comes again", async () => {
    mode = "findings";
    await ok("modules.update", { moduleId: moduleIds[0], html: "<p>refused once</p>" });
    const refused = await drain();
    expect(refused.get(A)?.error).toContain("answered findings on a draft call");
    // Plugin B is not held back by A's failure.
    expect(refused.get(B)?.error).toBeUndefined();
    mode = "rows";
    for (const c of calls.values()) c.length = 0;
    const again = await drain();
    expect(again.get(A)?.error).toBeUndefined();
    expect(calls.get(A)?.[0]?.modules.map((m) => m.id)).toEqual([moduleIds[0]]);
    expect(calls.get(B)).toHaveLength(0);
  });

  it("refuses a draft handler reading core content, with the next step", async () => {
    mode = "core";
    await ok("modules.update", { moduleId: moduleIds[0], html: "<p>core read</p>" });
    const refused = await drain();
    mode = "rows";
    expect(refused.get(A)?.error).toContain("reads no core content itself");
    expect((await drain()).get(A)?.error).toBeUndefined();
  });

  it("refuses a draft handler writing its search collection on a chat's branch, with the next step (#1845)", async () => {
    // A plugin's index is built with a Stage. A draft call on a chat's
    // branch carries that chat's unstaged text: written to the collection,
    // the next Stage's index (and its Publish live) would carry it although
    // the chat was never staged.
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      isolation: "experiment",
      title: `${PFX}collections`,
    });
    mode = "collections";
    for (const c of calls.values()) c.length = 0;
    await ok(
      "modules.update",
      { moduleId: moduleIds[1], html: "<div>unstaged</div>" },
      { ...SYS, chatBranchId: chat.chatBranchId, chatTaskId: chat.chatSessionId },
    );
    const refused = await drain();
    expect(calls.get(A)?.[0]?.branchId).toBe(chat.chatBranchId);
    expect(refused.get(A)?.error).toContain("cannot write its collections from a draft-feed call");
    expect(refused.get(A)?.error).toContain("stage-feed subscription");
    const written = await sqlSystem(
      async (tx) =>
        (await tx`SELECT count(*)::int AS n FROM collection_changes
                  WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${A})`) as {
          n: number;
        }[],
    );
    expect(written[0]?.n).toBe(0);
    // A draft call on main is refused the same way.
    await ok("modules.update", { moduleId: moduleIds[0], html: "<p>on main</p>" });
    expect((await drain()).get(A)?.error).toContain(
      "cannot write its collections from a draft-feed call",
    );
    mode = "rows";
    expect((await drain()).get(A)?.error).toBeUndefined();
  });

  it("an interrupted pass goes on from its cursor and delivers nothing twice", async () => {
    await sqlSystem(
      async (tx) =>
        tx`UPDATE plugin_draft_feed_states SET pass_requested_at = now()
           WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${A})`,
    );
    for (const c of calls.values()) c.length = 0;
    // One chunk per drain: the modules, then the instances, then the end.
    const reports: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await drainChangeConsumers({ adapter, registry }, A, { passSliceMs: 0 })).find(
        (x) => x.slug === A,
      );
      reports.push(r);
      if (r?.rebuilt) break;
    }
    expect(reports[0]).toMatchObject({ rebuilding: true });
    expect(reports.at(-1)).toMatchObject({ rebuilt: true });
    const pass = (calls.get(A) ?? []).filter((c) => c.pass?.reason === "request");
    const ids = pass.flatMap((c) => [...c.modules, ...c.sharedContent].map((x) => x.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [...moduleIds, instanceId]) expect(ids).toContain(id);
  });
});

describe("own rows with a render chunk (#1843 wave 3)", () => {
  it("reads each declared table once per chunk and hands the rows to the call", async () => {
    const pages = Array.from({ length: 40 }, () => crypto.randomUUID());
    // The plugin's own rows, seeded by its own operation on main.
    for (const [table, rows] of [
      ["settings", [{ label: "one" }]],
      ["pages_seen", pages.slice(0, 2).map((page_id, i) => ({ page_id, label: `l${i % 2}` }))],
    ] as const) {
      const r = await runPluginOperation({
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
        pluginSlug: A,
        operationName: "seed",
        args: { table, rows },
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    }
    renderCalls.length = 0;
    const { ops } = await counting(() =>
      resolveListSources(pages, MAIN_RENDER, "directory", "skip"),
    );
    const mine = renderCalls.filter((c) => c.slug === A);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.ownRows.pages_seen?.map((r) => r.page_id).sort()).toEqual(
      pages.slice(0, 2).sort(),
    );
    expect(mine[0]?.ownRows.settings).toHaveLength(1);
    expect(mine[0]?.distinct["pages_seen.label"]?.sort()).toEqual(["l0", "l1"]);
    // One read per declared table and chunk for each of the two plugins,
    // whatever the number of pages.
    expect(ops.get("plugin_storage.read_by_keys")).toBe(2);
    expect(ops.get("plugin_storage.distinct")).toBe(2);
  });
});
