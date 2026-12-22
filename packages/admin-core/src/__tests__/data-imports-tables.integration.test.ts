// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — data imports into a format-2 plugin's tables
 * (docs/data-imports.md, docs/plugin-tables.md) against real Postgres:
 * the apply call's inserts land on the main line stamped with the import;
 * every read shows an imported row as its view shows the import (a
 * build's render what the build carries, everything else the draft), and
 * so do the page-data reader of the plugin-data build (what Publish live
 * shipped: no plugin call shows the live release) and the release freeze
 * of a publish-release table; a rollback takes the rows back with the
 * release; an undo before any build removes them; a table visitors see
 * without a release takes none.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { freezeRelease } from "@caelo-cms/migrations/public-projection";
import {
  activePageDataSources,
  bootstrap,
  declaredSourceUse,
  loadedPlugins,
  makePluginContext,
  readDeclaredSources,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginImportKind,
  type PluginInvocation,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, pluginValueOf, type RenderImportView } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  type ImportKind,
  type PluginOperationRunner,
  pluginImportKind,
} from "../data-imports/kinds.js";
import { stampImportsForRun } from "../data-imports/release.js";
import { type DataImportDeps, runDataImport, undoDataImport } from "../data-imports/run.js";
import { loadedReleaseProjections, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SLUG = "t1893-imports";
const LEGACY_ROW = "5d1f0c3a-8b2e-4c7d-9a61-1893b0000001";
const LEGACY_IMPORT = "5d1f0c3a-8b2e-4c7d-9a61-1893b0000002";
const SCHEMA = "plugin_t1893_imports";
/** The site-wide list of remarks the plugin's pages show. */
const REMARKS_SOURCE = "t1893_remarks_shown";
/** Any page: a site source shows the same rows on every page. */
const SOME_PAGE = "5d1f0c3a-8b2e-4c7d-9a61-1893b0000003";
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1893-imports-system",
};
const HUMAN: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000001893a1",
  actorKind: "human",
  requestId: "t1893-imports-human",
};
const CALLER = {
  ctx: HUMAN,
  invocation: { origin: "owner-panel" as const, actorId: HUMAN.actorId },
};

const TABLES = {
  remarks: {
    description: "What visitors remarked, and remarks taken over from the old site.",
    columns: { author: "string", body: "text" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["author", "body"] },
    retention: { live: "forever" },
    dailyCap: 100,
  },
  entries: {
    description: "Entries the site shows, released with a Stage.",
    columns: { title: "string" },
    direction: { publish: { when: "release", columns: ["title"] } },
  },
  notices: {
    description: "Notices visitors see at once.",
    columns: { title: "string" },
    direction: { publish: { when: "now", columns: ["title"] } },
  },
} as const satisfies PluginTables;

/** An apply operation writing each row into `table` under its row id. */
function applyInto(table: string, column: string, field: string) {
  return async (ctx: PluginContextTier1, args: unknown) => {
    const { rows } = args as {
      rows: { rowId: string; values: Record<string, string | null> }[];
    };
    const insertMany = ctx.adminQuery?.insertMany;
    if (!insertMany) throw new Error("no insertMany");
    await insertMany(
      table,
      rows.map((r) => ({
        id: r.rowId,
        [column]: r.values[field],
        ...(table === "remarks" ? { author: r.values.author } : {}),
      })),
    );
    return { refused: [] };
  };
}

function kindOf(kind: string, apply: string): PluginImportKind {
  return {
    kind,
    label: kind,
    description: `Rows of ${kind}.`,
    release: "stage",
    fields:
      kind === "t1893_remarks"
        ? { author: { type: "string", maxLength: 80 }, body: { type: "text", maxLength: 2000 } }
        : { title: { type: "string", maxLength: 200 } },
    apply,
  } as PluginImportKind;
}

const IMPORTS = [
  kindOf("t1893_remarks", "apply_remarks"),
  kindOf("t1893_entries", "apply_entries"),
  kindOf("t1893_notices", "apply_notices"),
];

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
const registry = new OperationRegistry();
let pluginId = "";
let targetId = "";

/** The host's kinds for the fixture, running its operations through the plugin host. */
function deps(): DataImportDeps {
  const run: PluginOperationRunner = (opts) =>
    runPluginOperation(opts) as ReturnType<PluginOperationRunner>;
  const kinds: ImportKind[] = IMPORTS.map((d) => pluginImportKind(SLUG, d, run));
  return { registry, adapter, kinds: () => kinds, storage: () => undefined as never };
}

async function as<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => as(ADMIN_URL as string, fn);

async function importRows(kind: string, rows: Record<string, string>[], extra = {}) {
  const r = await runDataImport(deps(), CALLER, { kind, rows, sourceLabel: kind, ...extra });
  if (!r.ok) throw new Error(r.message);
  return r.report;
}

/** A deploy run started at `startedAt`. */
async function newRun(startedAt: string): Promise<string> {
  return admin(async (tx) => {
    const [r] = (await tx`
      INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
      VALUES (${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'succeeded', ${startedAt}::timestamptz, now())
      RETURNING id::text AS id`) as { id: string }[];
    return r?.id ?? "";
  });
}

/** A Stage's start: stamp the imports the build carries, then freeze its release, in one transaction. */
async function stage(startedAt: string): Promise<string> {
  const runId = await newRun(startedAt);
  await adapter.withAdminTransaction(HUMAN, async (tx) => {
    await stampImportsForRun(tx, runId);
    await freezeRelease(tx, {
      runId,
      reason: "stage",
      declarations: loadedReleaseProjections(),
      completeness: "as-loaded",
    });
  });
  return runId;
}

async function point(env: "live" | "staging", runId: string): Promise<void> {
  await admin(async (tx) => {
    await tx`
      INSERT INTO projection_release_pointers (environment, run_id) VALUES (${env}, ${runId}::uuid)
      ON CONFLICT (environment) DO UPDATE SET run_id = EXCLUDED.run_id, pointed_at = now()`;
  });
}

/** The entry titles the release of `runId` froze. */
async function frozenEntries(runId: string): Promise<string[]> {
  const [row] = await admin(
    (tx) => tx`SELECT state FROM projection_releases WHERE run_id = ${runId}::uuid`,
  );
  const state = (row as { state: { pluginRows: { table_name: string; row: { title: string } }[] } })
    .state;
  return state.pluginRows
    .filter((r) => r.table_name === "entries")
    .map((r) => r.row.title)
    .sort();
}

/** `table`'s `column` values as the plugin reads them in a call of `invocation`. */
async function read(
  table: string,
  column: string,
  invocation: Partial<PluginInvocation> = {},
): Promise<string[]> {
  const plugin = loadedPlugins.bySlug(SLUG);
  if (!plugin) throw new Error("not loaded");
  const c = (await makePluginContext({
    plugin,
    infra: { adapter, stagingAdapter: staging, registry },
    // `system` reads without collecting first (no visitor rows wait here).
    invocation: { origin: "system", actorId: SYSTEM.actorId, ...invocation },
  })) as PluginContextTier1;
  const rows = (await c.adminQuery?.list(table, { limit: 1000 })) as Record<string, string>[];
  return rows.map((r) => r[column] as string).sort();
}
const render = (view: RenderImportView) => ({ origin: "render" as const, importView: view });

/**
 * The remark bodies the live release shows: the plugin-data build reads
 * them with core's page-data reader (view `live`); no plugin call does.
 */
async function liveRemarks(): Promise<string[]> {
  const binding = activePageDataSources().find(
    (b) => b.pluginSlug === SLUG && b.source.name === REMARKS_SOURCE,
  );
  if (!binding) throw new Error(`${REMARKS_SOURCE} is not registered`);
  const read = await adapter.withAdminTransaction(SYSTEM, (tx) =>
    readDeclaredSources(tx, {
      pageIds: [SOME_PAGE],
      uses: [declaredSourceUse(binding, null)],
      view: { kind: "live" },
      pageUrls: async () => new Map(),
    }),
  );
  return (read.entries.get(SOME_PAGE)?.[REMARKS_SOURCE] ?? [])
    .map((e) => String(pluginValueOf(e.values.body)?.value))
    .sort();
}

async function stamped(importId: string): Promise<number> {
  const rows = await admin(
    (tx) => tx`
      SELECT (SELECT count(*) FROM plugin_t1893_imports.remarks WHERE caelo_import_id = ${importId}::uuid)
           + (SELECT count(*) FROM plugin_t1893_imports.entries WHERE caelo_import_id = ${importId}::uuid)
           AS n`,
  );
  return Number((rows[0] as { n: number | string }).n);
}

beforeAll(async () => {
  for (const url of [ADMIN_URL, PUBLIC_URL, STAGING_URL]) {
    const conn = new SQL(url as string);
    try {
      await conn.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      });
    } finally {
      await conn.end();
    }
  }
  // A remark core kept from an earlier import (comment_archive's, copied
  // in by a contract migration): the load drains it with its stamp.
  await admin(async (tx) => {
    await tx`DELETE FROM plugin_legacy_rows WHERE plugin_slug = ${SLUG}`;
    const values = JSON.stringify({
      author: "Kept",
      body: "kept from an import",
      created_at: "2019-05-04T10:00:00Z",
      caelo_import_id: LEGACY_IMPORT,
    });
    await tx`INSERT INTO plugin_legacy_rows (id, plugin_slug, table_name, row_values)
             VALUES (${LEGACY_ROW}::uuid, ${SLUG}, 'remarks', (${values}::text)::jsonb)`;
  });
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL as string);
  registerAdminOps(registry);
  const result = await bootstrap({
    infra: { adapter, stagingAdapter: staging, registry },
    systemActorId: SYSTEM.actorId,
    pluginsRoot: "/unused",
    testPlugins: [
      {
        definition: definePlugin<PluginContextTier1>({
          slug: SLUG,
          tier: 1,
          version: "1.0.0",
          manifestFormat: 2,
          tables: TABLES,
          requestedCapabilities: ["chat_runner_tools", "list_sources"],
          imports: IMPORTS,
          listSources: [
            {
              name: REMARKS_SOURCE,
              label: "Remarks",
              description: "Every remark the site shows, oldest first.",
              from: {
                table: "remarks",
                key: "site",
                order: [{ column: "created_at", dir: "asc" }],
                max: 100,
              },
              fields: { body: { column: "body", type: "text", label: "Remark" } },
            },
          ],
          operations: {
            apply_remarks: applyInto("remarks", "body", "body"),
            apply_entries: applyInto("entries", "title", "title"),
            apply_notices: applyInto("notices", "title", "title"),
          },
        }),
      },
    ],
  });
  expect(result.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  await as(ADMIN_URL as string, async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${HUMAN.actorId}::uuid, 'human', 'Importer')
             ON CONFLICT DO NOTHING`;
    await tx`DELETE FROM projection_release_pointers`;
    await tx`DELETE FROM data_imports WHERE owner = ${SLUG}`;
    const [target] = (await tx`
      INSERT INTO deploy_targets (env, name, out_dir) VALUES ('staging', 't1893-imports', '/tmp/t1893')
      RETURNING id::text AS id`) as { id: string }[];
    targetId = target?.id ?? "";
  });
});

afterAll(async () => {
  await admin(async (tx) => {
    await tx`DELETE FROM projection_release_pointers`;
    await tx`DELETE FROM data_imports WHERE owner = ${SLUG}`;
    await tx`DELETE FROM projection_releases WHERE run_id IN (SELECT id FROM deploy_runs WHERE target_id = ${targetId}::uuid)`;
    await tx`DELETE FROM deploy_runs WHERE target_id = ${targetId}::uuid`;
    await tx`DELETE FROM deploy_targets WHERE id = ${targetId}::uuid`;
  });
  resetPluginHost();
  await adapter.close();
  await staging.close();
});

describe("an import into a collect table and a draft (publish release) table", () => {
  let remarksImport = "";
  let entriesImport = "";
  let before = "";
  let r1 = "";

  it("is written on the main line, stamped, and hidden before the Stage that releases it", async () => {
    before = await stage("2026-09-01T10:00:00Z");
    // A visitor's remark, collected earlier: no import wrote it.
    await admin(
      (tx) => tx`INSERT INTO plugin_t1893_imports.remarks (author, body, environment)
                 VALUES ('Visitor', 'collected', 'live')`,
    );
    const remarks = await importRows("t1893_remarks", [
      { sourceKey: "r1", author: "Ann", body: "imported one" },
      { sourceKey: "r2", author: "Ben", body: "imported two" },
    ]);
    const entries = await importRows("t1893_entries", [{ sourceKey: "e1", title: "Old entry" }]);
    expect(remarks.counts.imported).toBe(2);
    expect(entries.counts.imported).toBe(1);
    remarksImport = remarks.importId ?? "";
    entriesImport = entries.importId ?? "";
    expect(await stamped(remarksImport)).toBe(2);
    expect(await stamped(entriesImport)).toBe(1);

    expect(await read("remarks", "body", render({ kind: "build", runId: before }))).toEqual([
      "collected",
    ]);
    expect(await liveRemarks()).toEqual(["collected"]);
    // A release frozen while the import waits (for its chat's Stage, say) leaves it out.
    const waiting = await newRun("2026-10-01T10:00:00Z");
    await adapter.withAdminTransaction(HUMAN, (tx) =>
      freezeRelease(tx, {
        runId: waiting,
        reason: "stage",
        declarations: loadedReleaseProjections(),
        completeness: "as-loaded",
      }),
    );
    expect(await frozenEntries(waiting)).toEqual([]);
  });

  it("shows in the draft: the editor's preview, the Owner's panel, a chat", async () => {
    expect(await read("remarks", "body", { origin: "render" })).toEqual([
      "collected",
      "imported one",
      "imported two",
    ]);
    expect(await read("entries", "title")).toEqual(["Old entry"]);
  });

  it("writes the same rows again in place (mode update)", async () => {
    const again = await importRows(
      "t1893_remarks",
      [{ sourceKey: "r2", author: "Ben", body: "imported two, fixed" }],
      { mode: "update", importId: remarksImport },
    );
    expect(again.counts.updated).toBe(1);
    expect(await stamped(remarksImport)).toBe(2);
    expect(await read("remarks", "body")).toEqual([
      "collected",
      "imported one",
      "imported two, fixed",
    ]);
  });

  it("is shown by the build of the Stage that stamps it, whose release carries the entry", async () => {
    r1 = await stage("2026-11-01T10:00:00Z");
    expect(await frozenEntries(r1)).toEqual(["Old entry"]);
    expect(await read("remarks", "body", render({ kind: "build", runId: r1 }))).toEqual([
      "collected",
      "imported one",
      "imported two, fixed",
    ]);
    await point("staging", r1);
    expect(await liveRemarks()).toEqual(["collected"]);
  });

  it("goes live with Publish live, and leaves with a rollback to a release before it", async () => {
    await point("live", r1);
    expect(await liveRemarks()).toEqual(["collected", "imported one", "imported two, fixed"]);
    await point("live", before);
    expect(await liveRemarks()).toEqual(["collected"]);
    await point("live", r1);
  });

  it("undone after it shipped: the rows stay until the undo ships", async () => {
    for (const id of [remarksImport, entriesImport]) {
      const undo = await undoDataImport(deps(), CALLER, id);
      expect(undo.ok && undo.undo.state).toBe("undo-pending");
    }
    expect(await stamped(remarksImport)).toBe(2);
    expect(await read("remarks", "body")).toEqual(["collected"]);
    expect(await liveRemarks()).toEqual(["collected", "imported one", "imported two, fixed"]);
    const r2 = await stage("2026-11-02T10:00:00Z");
    expect(await read("remarks", "body", render({ kind: "build", runId: r2 }))).toEqual([
      "collected",
    ]);
    expect(await frozenEntries(r2)).toEqual([]);
    expect(await frozenEntries(r1)).toEqual(["Old entry"]);
  });

  it("undone before any build carried it: its rows are removed at once", async () => {
    const fresh = await importRows("t1893_entries", [{ sourceKey: "e9", title: "Never shipped" }]);
    const id = fresh.importId ?? "";
    expect(await stamped(id)).toBe(1);
    const undo = await undoDataImport(deps(), CALLER, id);
    expect(undo.ok && undo.undo.state).toBe("undone");
    expect(await stamped(id)).toBe(0);
  });
});

describe("rows core kept from an import (plugin_legacy_rows)", () => {
  it("move into the plugin's table with their import stamp", async () => {
    const rows = await admin(
      (tx) => tx`SELECT caelo_import_id::text AS import_id, body FROM plugin_t1893_imports.remarks
                 WHERE id = ${LEGACY_ROW}::uuid`,
    );
    expect(rows).toEqual([{ import_id: LEGACY_IMPORT, body: "kept from an import" }]);
    const left = await admin(
      (tx) => tx`SELECT 1 FROM plugin_legacy_rows WHERE plugin_slug = ${SLUG}`,
    );
    expect(left).toHaveLength(0);
  });
});

describe("a table visitors see without a release", () => {
  it("takes no imported row", async () => {
    const r = await runDataImport(deps(), CALLER, {
      kind: "t1893_notices",
      rows: [{ sourceKey: "n1", title: "At once" }],
      sourceLabel: "notices",
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("takes no imported row");
    const left = await admin((tx) => tx`SELECT 1 FROM plugin_t1893_imports.notices`);
    expect(left).toHaveLength(0);
  });
});
