// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — external data sources against a real database: the host fetches
 * a document, the plugin's operation reads it into rows with the document
 * as its only handle, and `plugin_storage.sync_rows` writes the difference
 * into the plugin's table, or holds a result that would remove most of it.
 * The fetcher is a fake the tests control: no test reaches the network.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginExternalSource,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { makePluginContext } from "../capabilities.js";
import { type LoadedPlugin, type PluginHostInfra, runPluginOperation } from "../dispatch.js";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";
import type { SourceFetchRequest, SourceFetchResult } from "./fetch.js";
import { declaredSource, runPluginSource, sourceReaderFingerprint } from "./run.js";
import { runPluginSources } from "./tick.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "ext-source-a";

const TABLES = {
  updates: {
    description: "One row per update of the outside feed.",
    columns: {
      entry_id: "string",
      title: "text",
      published_at: "timestamp",
      tags: { list: "string", max: 5 },
      meta: "jsonb",
    },
    direction: { adminOnly: { draft: false } },
    indexes: [["entry_id"]],
  },
  archive: {
    description: "Entries that are only ever added.",
    columns: { entry_id: "string", title: "text" },
    direction: { adminOnly: { draft: true } },
    indexes: [["entry_id"]],
  },
  notes: {
    description: "The plugin's own notes.",
    columns: { note: "text" },
    direction: { adminOnly: { draft: false } },
  },
} satisfies PluginTables;

const base = {
  schedule: "17 * * * *",
  maxBytes: 1_000_000,
  maxRows: 1000,
} as const;
const UPDATES: PluginExternalSource = {
  ...base,
  name: "updates",
  description: "Updates from the outside feed.",
  url: "https://example.org/updates.json",
  operation: "read_updates",
  fills: "updates",
  key: "entry_id",
  mode: "mirror",
};
const ARCHIVE: PluginExternalSource = {
  ...base,
  name: "archive",
  description: "The feed's latest entries, kept for good.",
  url: "https://example.org/latest.json",
  operation: "read_archive",
  fills: "archive",
  key: "entry_id",
  mode: "append",
};

interface Entry {
  entry_id: string;
  title: string;
  published_at?: string;
  tags?: string[];
  meta?: unknown;
  [extra: string]: unknown;
}

/** What the fake server answers, per address. */
const served = new Map<string, { body: string; etag: string | null } | Error>();
const requests: SourceFetchRequest[] = [];
/** The handles and origin the plugin's reader saw on its last call. */
let readerSaw: { keys: string[]; origin: string; source: unknown } | null = null;
let readerCalls = 0;

function serve(source: PluginExternalSource, entries: Entry[], etag: string | null = null): void {
  served.set(source.url, { body: JSON.stringify({ entries }), etag });
}

/** Runs once inside the next fetch, before it answers: another run in between. */
let duringFetch: (() => Promise<void>) | null = null;

async function fetcher(request: SourceFetchRequest): Promise<SourceFetchResult> {
  requests.push(request);
  const between = duringFetch;
  duringFetch = null;
  if (between) await between();
  const answer = served.get(request.url);
  if (!answer) throw new Error(`${request.url} answered HTTP 404`);
  if (answer instanceof Error) throw answer;
  if (request.etag !== null && request.etag === answer.etag) return { kind: "not-modified" };
  return {
    kind: "document",
    bytes: new TextEncoder().encode(answer.body),
    contentType: "application/json",
    etag: answer.etag,
  };
}

let adapter: DatabaseAdapter;
let infra: PluginHostInfra;
let plugin: LoadedPlugin;
let own: PluginContextTier1;
const registry = new OperationRegistry();

const read = async (ctx: {
  source?: { text(): Promise<string> };
  invocation: { origin: string };
}) => {
  readerCalls += 1;
  readerSaw = {
    keys: Object.keys(ctx).sort(),
    origin: ctx.invocation.origin,
    source: ctx.source,
  };
  if (!ctx.source) throw new Error("no document");
  return { rows: (JSON.parse(await ctx.source.text()) as { entries: Entry[] }).entries };
};

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("DB URLs required");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  infra = { adapter, registry, fetchSourceDocument: fetcher };
  const definition = definePlugin<PluginContextTier1>({
    slug: SLUG,
    tier: 1,
    version: "1.0.0",
    manifestFormat: 2,
    tables: TABLES,
    requestedCapabilities: ["external_data", "cms_admin"],
    externalSources: [UPDATES, ARCHIVE],
    operations: {
      read_updates: read,
      read_archive: read,
      // A plugin that tries to run the host's sync itself (adversarial).
      sync_by_hand: async (ctx, args) => ctx.cms.call("plugin_storage.sync_rows", args),
      write_updates: async (ctx) =>
        ctx.adminQuery.insert("updates", {
          entry_id: "by-hand",
          title: "x",
          published_at: "2026-01-01T00:00:00Z",
        }),
    },
  });
  const result = await bootstrap({
    infra,
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [{ definition }],
  });
  expect(result.failed).toEqual([]);
  const loaded = loadedPlugins.bySlug(SLUG);
  if (!loaded) throw new Error("not loaded");
  plugin = loaded;
  own = (await makePluginContext({
    plugin,
    infra,
    invocation: { origin: "system", actorId },
  })) as PluginContextTier1;
});

afterAll(async () => {
  resetPluginHost();
  await adapter.close();
});

/** Empties the plugin's tables and its sources' state, as the system. */
async function reset(): Promise<void> {
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${plugin.pluginId}'`);
      await tx.unsafe('DELETE FROM "plugin_ext_source_a"."updates"');
      await tx.unsafe('DELETE FROM "plugin_ext_source_a"."archive"');
      await tx`DELETE FROM plugin_source_state WHERE plugin_id = ${plugin.pluginId}::uuid`;
    });
  } finally {
    await sql.end();
  }
  served.clear();
  requests.length = 0;
  readerCalls = 0;
  readerSaw = null;
}

/** One statement as the system, for what the tests set or read past the handles. */
async function systemSql<T>(run: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${plugin.pluginId}'`);
      return run(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function state(source: string): Promise<Record<string, unknown> | undefined> {
  const rows = await systemSql(
    (tx) =>
      tx`SELECT * FROM plugin_source_state WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = ${source}`,
  );
  return (rows as Record<string, unknown>[])[0];
}

async function titles(table: "updates" | "archive"): Promise<Record<string, string>> {
  const rows = await own.adminQuery.readAll<"updates" | "archive", Entry>(table);
  return Object.fromEntries(rows.map((r) => [r.entry_id, r.title]));
}

const entry = (n: number, title = `Update ${n}`): Entry => ({
  entry_id: `e${n}`,
  title,
  published_at: "2026-03-01T10:00:00Z",
  tags: ["search"],
  meta: { rank: n, kind: "core" },
});
const many = (n: number): Entry[] => Array.from({ length: n }, (_, i) => entry(i + 1));
const manual = { trigger: "manual" } as const;
const scheduled = { trigger: "schedule" } as const;

beforeEach(reset);

describe("an external source's run (#1990)", () => {
  it("fills the table from the document and notes where it stands", async () => {
    serve(UPDATES, many(3), '"v1"');
    const r = await runPluginSource(infra, plugin, UPDATES, manual);
    expect(r).toEqual({
      outcome: "applied",
      changed: true,
      counts: { stored: 0, result: 3, inserted: 3, updated: 0, removed: 0 },
    });
    expect(await titles("updates")).toEqual({ e1: "Update 1", e2: "Update 2", e3: "Update 3" });
    const s = await state("updates");
    expect(s?.last_outcome).toBe("applied");
    expect(s?.row_count).toBe(3);
    expect(s?.etag).toBe('"v1"');
    expect(s?.applied_by).toBe(sourceReaderFingerprint(plugin, UPDATES, null));
    expect(s?.last_error).toBeNull();
  });

  it("gives the plugin's reader the document and its settings, and no other handle", async () => {
    serve(UPDATES, many(1));
    await runPluginSource(infra, plugin, UPDATES, manual);
    expect(readerSaw?.origin).toBe("source");
    expect(readerSaw?.keys).toEqual(["api", "captcha", "invocation", "source", "theme", "visitor"]);
    expect(readerSaw?.source).toMatchObject({ name: "updates", contentType: "application/json" });
  });

  it("ends a scheduled run at the document's digest, without calling the plugin", async () => {
    serve(UPDATES, many(3));
    await runPluginSource(infra, plugin, UPDATES, manual);
    expect(readerCalls).toBe(1);
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toEqual({
      outcome: "unchanged",
    });
    expect(readerCalls).toBe(1);
    // A person's run reads the document again, and finds nothing to write.
    const again = await runPluginSource(infra, plugin, UPDATES, manual);
    expect(again).toMatchObject({ outcome: "applied", changed: false });
    expect(readerCalls).toBe(2);
  });

  it("asks with the validator it knows, and takes 'not modified' as unchanged", async () => {
    serve(UPDATES, many(2), '"v1"');
    await runPluginSource(infra, plugin, UPDATES, manual);
    requests.length = 0;
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toEqual({
      outcome: "unchanged",
    });
    expect(requests).toEqual([{ url: UPDATES.url, maxBytes: UPDATES.maxBytes, etag: '"v1"' }]);
    // A person's run asks for the document itself.
    requests.length = 0;
    await runPluginSource(infra, plugin, UPDATES, manual);
    expect(requests[0]?.etag).toBeNull();
  });

  it("writes only what differs: new, changed and gone rows, and leaves the rest untouched", async () => {
    serve(UPDATES, many(3));
    await runPluginSource(infra, plugin, UPDATES, manual);
    serve(UPDATES, [entry(1), entry(2, "Update 2, corrected"), entry(4)]);
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r).toEqual({
      outcome: "applied",
      changed: true,
      counts: { stored: 3, result: 3, inserted: 1, updated: 1, removed: 1 },
    });
    expect(await titles("updates")).toEqual({
      e1: "Update 1",
      e2: "Update 2, corrected",
      e4: "Update 4",
    });
    const versions = (await systemSql(
      (tx) =>
        tx`SELECT entry_id, caelo_version AS v FROM "plugin_ext_source_a"."updates" WHERE caelo_deleted_at IS NULL ORDER BY entry_id`,
    )) as { entry_id: string; v: number }[];
    // e1 was not written again; e2 was; e4 is new.
    expect(versions.map((x) => [x.entry_id, Number(x.v)])).toEqual([
      ["e1", 1],
      ["e2", 2],
      ["e4", 1],
    ]);
  });

  it("reads two spellings of one value as one value", async () => {
    serve(UPDATES, [entry(1)]);
    await runPluginSource(infra, plugin, UPDATES, manual);
    // The same instant with another offset, the same JSON with other key order.
    serve(UPDATES, [
      {
        ...entry(1),
        published_at: "2026-03-01T11:00:00+01:00",
        meta: { kind: "core", rank: 1 },
      },
    ]);
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r).toMatchObject({ outcome: "applied", changed: false });
  });

  it("writes nothing when another run of the source applied a document in between", async () => {
    serve(UPDATES, many(2));
    await runPluginSource(infra, plugin, UPDATES, manual);
    // This run fetches the older document; while it waits, another run
    // applies a newer one.
    serve(UPDATES, many(3));
    duringFetch = async () => {
      serve(UPDATES, many(5));
      expect(await runPluginSource(infra, plugin, UPDATES, manual)).toMatchObject({
        outcome: "applied",
        counts: { result: 5 },
      });
      serve(UPDATES, many(3));
    };
    expect(await runPluginSource(infra, plugin, UPDATES, manual)).toEqual({
      outcome: "superseded",
    });
    // The table and where the source stands are the newer run's, together.
    expect(Object.keys(await titles("updates"))).toHaveLength(5);
    expect((await state("updates"))?.row_count).toBe(5);
  });

  it("never removes a row in append mode", async () => {
    const short = (n: number) => ({ entry_id: `e${n}`, title: `Entry ${n}` });
    serve(ARCHIVE, [short(1), short(2)]);
    await runPluginSource(infra, plugin, ARCHIVE, manual);
    serve(ARCHIVE, [short(3)]);
    const r = await runPluginSource(infra, plugin, ARCHIVE, scheduled);
    expect(r).toMatchObject({ outcome: "applied", counts: { inserted: 1, removed: 0 } });
    expect(Object.keys(await titles("archive")).sort()).toEqual(["e1", "e2", "e3"]);
    // An empty document adds nothing and holds nothing.
    serve(ARCHIVE, []);
    expect(await runPluginSource(infra, plugin, ARCHIVE, scheduled)).toMatchObject({
      outcome: "applied",
      changed: false,
    });
  });

  it("records row snapshots on a table with a draft and none on one without", async () => {
    serve(ARCHIVE, [{ entry_id: "e1", title: "Entry 1" }]);
    serve(UPDATES, many(1));
    await runPluginSource(infra, plugin, ARCHIVE, manual);
    await runPluginSource(infra, plugin, UPDATES, manual);
    const snapshots = (await systemSql(
      (tx) =>
        tx`SELECT table_name, count(*)::int AS n FROM plugin_row_snapshots WHERE plugin_id = ${plugin.pluginId}::uuid GROUP BY table_name`,
    )) as { table_name: string; n: number }[];
    expect(snapshots.find((s) => s.table_name === "archive")?.n).toBeGreaterThan(0);
    expect(snapshots.find((s) => s.table_name === "updates")).toBeUndefined();
    // A changed row of the draft table: its new state under an update header.
    serve(ARCHIVE, [{ entry_id: "e1", title: "Entry 1, corrected" }]);
    await runPluginSource(infra, plugin, ARCHIVE, manual);
    const [row] = await own.adminQuery.readAll<"archive", { id: string }>("archive");
    const kinds = (await systemSql(
      (tx) =>
        tx`SELECT h.op_kind, prs.state->'values'->>'title' AS title, (prs.state->>'version')::int AS version
             FROM plugin_row_snapshots prs JOIN site_snapshots h ON h.id = prs.site_snapshot_id
            WHERE prs.row_id = ${row?.id ?? null}::uuid
            ORDER BY version`,
    )) as { op_kind: string; title: string; version: number }[];
    expect(kinds).toEqual([
      { op_kind: "plugin_storage.insert", title: "Entry 1", version: 1 },
      { op_kind: "plugin_storage.update", title: "Entry 1, corrected", version: 2 },
    ]);
  });
});

describe("a result that would remove most of the table (#1990)", () => {
  it("is held: nothing is written until a person decides", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    serve(UPDATES, many(5));
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r).toMatchObject({
      outcome: "held",
      summary: { stored: 30, result: 5, removed: 25, inserted: 0 },
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    const s = await state("updates");
    expect(s?.held_state).toBe("pending");
    const summary = s?.held_summary as { removedKeys: string[] } | undefined;
    expect(summary?.removedKeys).toHaveLength(10);
    // The next scheduled run finds the same document and asks the plugin nothing.
    const calls = readerCalls;
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toMatchObject({
      outcome: "held",
    });
    expect(readerCalls).toBe(calls);
  });

  it("is skipped once discarded, until the document changes", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    serve(UPDATES, many(5));
    await runPluginSource(infra, plugin, UPDATES, scheduled);
    await systemSql(
      (tx) =>
        tx`UPDATE plugin_source_state SET held_state = 'discarded' WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = 'updates'`,
    );
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toEqual({
      outcome: "discarded",
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    // Another document is judged on its own: 29 of 30 stay, so it applies.
    serve(UPDATES, many(29));
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toMatchObject({
      outcome: "applied",
      counts: { removed: 1 },
    });
    expect((await state("updates"))?.held_digest).toBeNull();
  });

  it("is applied once confirmed, and only that document", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    serve(UPDATES, many(5));
    await runPluginSource(infra, plugin, UPDATES, scheduled);
    await systemSql(
      (tx) =>
        tx`UPDATE plugin_source_state SET held_state = 'confirmed' WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = 'updates'`,
    );
    // The document changed after the confirmation: the new one is held on its own.
    serve(UPDATES, many(4));
    expect(await runPluginSource(infra, plugin, UPDATES, manual)).toMatchObject({
      outcome: "held",
      summary: { result: 4 },
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    await systemSql(
      (tx) =>
        tx`UPDATE plugin_source_state SET held_state = 'confirmed' WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = 'updates'`,
    );
    expect(await runPluginSource(infra, plugin, UPDATES, manual)).toMatchObject({
      outcome: "applied",
      counts: { removed: 26 },
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(4);
  });

  it("is this reader's result: another plugin version or other settings judge the document again", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    serve(UPDATES, many(5));
    await runPluginSource(infra, plugin, UPDATES, scheduled);
    const mine = (await state("updates"))?.held_by;
    expect(mine).toBe(sourceReaderFingerprint(plugin, UPDATES, null));
    // The result was held by another reader (an earlier version of the plugin),
    // and a person confirmed the counts that reader produced.
    await systemSql(
      (tx) =>
        tx`UPDATE plugin_source_state SET held_by = ${"c".repeat(64)}, held_state = 'confirmed' WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = 'updates'`,
    );
    const calls = readerCalls;
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    // Read again by this reader, and held anew: the confirmation does not carry over.
    expect(readerCalls).toBe(calls + 1);
    expect(r).toMatchObject({ outcome: "held", summary: { removed: 25 } });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    const s = await state("updates");
    expect(s?.held_state).toBe("pending");
    expect(s?.held_by).toBe(mine);
  });

  it("counts every row it would remove, also further rows of one key", async () => {
    serve(UPDATES, many(10));
    await runPluginSource(infra, plugin, UPDATES, manual);
    // The same ten keys again, as a site revert can leave them: 20 rows, 10 keys.
    await systemSql((tx) =>
      tx.unsafe(
        `INSERT INTO "plugin_ext_source_a"."updates" (entry_id, title, published_at)
           SELECT entry_id, title, published_at FROM "plugin_ext_source_a"."updates"`,
      ),
    );
    serve(UPDATES, many(9));
    // 1 key gone and 10 further rows: 11 of 20, more than half.
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r).toMatchObject({ outcome: "held", summary: { stored: 20, result: 9, removed: 11 } });
    await systemSql(
      (tx) =>
        tx`UPDATE plugin_source_state SET held_state = 'confirmed' WHERE plugin_id = ${plugin.pluginId}::uuid AND source_name = 'updates'`,
    );
    expect(await runPluginSource(infra, plugin, UPDATES, manual)).toMatchObject({
      outcome: "applied",
      counts: { removed: 11 },
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(9);
  });

  it("holds an empty result at any size, and lets a small table shrink", async () => {
    serve(UPDATES, many(4));
    await runPluginSource(infra, plugin, UPDATES, manual);
    // 1 of 4 left: below 20 stored rows the share does not count.
    serve(UPDATES, many(1));
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toMatchObject({
      outcome: "applied",
      counts: { removed: 3 },
    });
    serve(UPDATES, []);
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toMatchObject({
      outcome: "held",
      summary: { stored: 1, result: 0, removed: 1 },
    });
    expect(Object.keys(await titles("updates"))).toEqual(["e1"]);
  });
});

describe("a run that cannot be applied (#1990)", () => {
  beforeEach(async () => {
    serve(UPDATES, many(2));
    await runPluginSource(infra, plugin, UPDATES, manual);
  });

  const failsWith = async (entries: Entry[], problem: string) => {
    serve(UPDATES, entries);
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r.outcome).toBe("failed");
    expect((r as { message: string }).message).toContain(problem);
    // All or nothing: the table is as it was.
    expect(await titles("updates")).toEqual({ e1: "Update 1", e2: "Update 2" });
  };

  it("refuses an undeclared column, a repeated key, a missing date and a value that does not fit", async () => {
    await failsWith([{ ...entry(1), script: "<script>" }], `"script" is not a column`);
    await failsWith([entry(1), entry(1, "again")], "have the same key");
    await failsWith([{ entry_id: "e9", title: "no date" }], `"published_at" is a timestamp column`);
    await failsWith([{ ...entry(1), tags: ["a", "b", "c", "d", "e", "f"] }], "updates.tags");
    await failsWith([{ ...entry(1), entry_id: "" }], `the key "entry_id" is empty`);
  });

  it("refuses more rows than the source declares", async () => {
    await failsWith(many(1001), "more than the source's maxRows (1000)");
  });

  it("notes the failure, keeps the rows and clears the note with the next good run", async () => {
    served.set(UPDATES.url, new Error(`${UPDATES.url} answered HTTP 503`));
    const r = await runPluginSource(infra, plugin, UPDATES, scheduled);
    expect(r).toMatchObject({ outcome: "failed" });
    let s = await state("updates");
    expect(s?.last_outcome).toBe("failed");
    expect(String(s?.last_error)).toContain("HTTP 503");
    expect(s?.failures).toBe(1);
    expect(await titles("updates")).toEqual({ e1: "Update 1", e2: "Update 2" });
    serve(UPDATES, many(3));
    await runPluginSource(infra, plugin, UPDATES, scheduled);
    s = await state("updates");
    expect(s?.last_error).toBeNull();
    expect(s?.failures).toBe(0);
  });
});

describe("a trial run, a pause and the tick (#1990)", () => {
  it("answers what a run would do and writes nothing, not even where the source stands", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    const before = await state("updates");
    serve(UPDATES, many(5));
    const r = await runPluginSource(infra, plugin, UPDATES, { trigger: "manual", dryRun: true });
    expect(r).toMatchObject({
      outcome: "dry-run",
      wouldHold: true,
      counts: { stored: 30, result: 5, removed: 25 },
    });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    expect(await state("updates")).toEqual(before);
  });

  it("fetches nothing for a paused source on the schedule, and runs it for a person", async () => {
    serve(UPDATES, many(2));
    await systemSql(
      (tx) =>
        tx`INSERT INTO plugin_source_state (plugin_id, source_name, paused) VALUES (${plugin.pluginId}::uuid, 'updates', true)`,
    );
    expect(await runPluginSource(infra, plugin, UPDATES, scheduled)).toEqual({ outcome: "paused" });
    expect(requests).toHaveLength(0);
    expect(await runPluginSource(infra, plugin, UPDATES, manual)).toMatchObject({
      outcome: "applied",
    });
  });

  it("runs every due source on the tick, once per schedule", async () => {
    serve(UPDATES, many(2));
    serve(ARCHIVE, [{ entry_id: "e1", title: "Entry 1" }]);
    const first = await runPluginSources(infra, { deadline: Date.now() + 60_000 });
    expect(first.lines).toEqual([
      `${SLUG}/updates: 2 new, 0 changed, 0 removed`,
      `${SLUG}/archive: 1 new, 0 changed, 0 removed`,
    ]);
    // Both ran a moment ago: neither is due before its next occurrence.
    const calls = requests.length;
    expect((await runPluginSources(infra, { deadline: Date.now() + 60_000 })).lines).toEqual([]);
    expect(requests).toHaveLength(calls);
    // Two hours on, both are due again; the documents did not change.
    const later = () => Date.now() + 2 * 60 * 60_000;
    await runPluginSources(infra, { deadline: later() + 60_000, now: later });
    expect(requests).toHaveLength(calls + 2);
  });

  it("names a failing source on the tick without failing the others", async () => {
    serve(ARCHIVE, [{ entry_id: "e1", title: "Entry 1" }]);
    const r = await runPluginSources(infra, { deadline: Date.now() + 60_000 });
    expect(r.lines).toContain(`${SLUG}/archive: 1 new, 0 changed, 0 removed`);
    expect(r.lines.some((l) => l.startsWith(`${SLUG}/updates: failed (`))).toBe(true);
  });
});

describe("a table an external source fills (#1990)", () => {
  it("takes no other write of the plugin, and its other tables take theirs", async () => {
    await expect(
      own.adminQuery.insert("updates", {
        entry_id: "by-hand",
        title: "x",
        published_at: "2026-01-01T00:00:00Z",
      }),
    ).rejects.toThrow(`is filled by its external source "updates"`);
    await expect(
      own.adminQuery.upsertMany("updates", [{ key: { entry_id: "x" }, values: { title: "y" } }]),
    ).rejects.toThrow("is filled by its external source");
    await expect(own.adminQuery.insert("notes", { note: "mine" })).resolves.toMatchObject({});
  });

  it("is found by its declaration", () => {
    expect(declaredSource(plugin, "archive")).toEqual(ARCHIVE);
    expect(declaredSource(plugin, "nope")).toBeUndefined();
  });

  /** A direct call of the sync operation, as `actor`. */
  const sync = (actor: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    execute(registry, adapter, { requestId: "t", ...actor } as never, "plugin_storage.sync_rows", {
      schema: "plugin_ext_source_a",
      table: "updates",
      columns: {
        entry_id: "string",
        title: "text",
        published_at: "timestamp",
        tags: "list:string",
        meta: "jsonb",
      },
      draft: false,
      source: "updates",
      digest: "a".repeat(64),
      reader: "b".repeat(64),
      etag: null,
      startedAt: new Date().toISOString(),
      expectApplied: null,
      rows: [],
      dryRun: false,
      ...over,
    });
  const asPlugin = () => ({
    actorId: plugin.pluginActorId,
    actorKind: "plugin",
    pluginId: plugin.pluginId,
  });

  it("cannot be synced by the plugin's own code: no handle reaches the operation (adversarial)", async () => {
    serve(UPDATES, many(3));
    await runPluginSource(infra, plugin, UPDATES, manual);
    const r = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "sync_by_hand",
      args: { schema: "plugin_ext_source_a", table: "updates", source: "updates", rows: [] },
      invocation: { origin: "system", actorId },
    });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("backs one of the plugin's own handles");
    // The storage handle has no call for it either.
    expect(Object.keys(own.adminQuery).some((k) => /sync/i.test(k))).toBe(false);
    expect(Object.keys(await titles("updates"))).toHaveLength(3);
  });

  it("is synced only as the plugin whose table it is", async () => {
    expect((await sync({ actorId, actorKind: "system" })).ok).toBe(false);
  });

  it("takes the table, the key and the mode from the declaration, never from the call", async () => {
    // Another table of the same plugin, and a source it does not declare.
    const other = await sync(asPlugin(), { table: "notes", columns: { note: "text" } });
    expect(JSON.stringify(other)).toContain("is not the table an external source");
    const unknown = await sync(asPlugin(), { source: "nope" });
    expect(JSON.stringify(unknown)).toContain("is not the table an external source");
    // The call cannot choose them: the operation's input has no such field.
    for (const extra of [{ key: "title" }, { mode: "append" }, { allowShrink: true }])
      expect((await sync(asPlugin(), extra)).ok).toBe(false);
  });

  it("cannot be told to apply a shrinking result: only the source's own row confirms one", async () => {
    serve(UPDATES, many(30));
    await runPluginSource(infra, plugin, UPDATES, manual);
    const applied = (await state("updates"))?.applied_digest;
    // An empty result, as if a caller wanted the table emptied.
    const r = await sync(asPlugin(), { expectApplied: applied });
    expect(r.ok && r.value).toMatchObject({ held: true, applied: false });
    expect(Object.keys(await titles("updates"))).toHaveLength(30);
    expect((await state("updates"))?.held_state).toBe("pending");
  });
});
