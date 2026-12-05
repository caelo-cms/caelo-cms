// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 review — a Stage's commit applies its feed answers' own rows in
 * bounded parts, and a plugin's rows still land whole or not at all.
 *
 * The commit used to read every pending row of the run into memory at
 * once (at 50,000 pages, every page's rows of every plugin). It now reads
 * a plugin's records in parts, applies each part through the plugin's
 * storage, and takes the earlier parts back when a later one fails.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { applyStageRows, bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry, type TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { commitContentFeedRun } from "../ops/content_feed_commit.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1845p",
};
const SLUG = "t1845p-parts";
const SCHEMA = "plugin_t1845p_parts";

let adapter: DatabaseAdapter;
let pluginId = "";

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

/** A running Stage with `records` pending answer records, one note each; `bad` names a missing table. */
async function stageWith(
  records: number,
  bad?: number,
): Promise<{ runId: string; pages: string[] }> {
  const runId = crypto.randomUUID();
  const pages = Array.from({ length: records }, () => crypto.randomUUID());
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
             SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', clock_timestamp()
             FROM deploy_targets t WHERE t.name = 'staging'`;
    const rows = pages.map((page, i) => ({
      table_name: i === bad ? "missing" : "notes",
      writes: { upsert: [{ key: { page_id: page }, values: { title: `t${i}` } }] },
    }));
    await tx`
      INSERT INTO plugin_feed_rows_pending (run_id, plugin_id, table_name, writes)
      SELECT ${runId}::uuid, ${pluginId}::uuid, e->>'table_name', e->'writes'
      FROM jsonb_array_elements(${JSON.stringify(rows)}::text::jsonb) WITH ORDINALITY AS t(e, n)
      ORDER BY t.n`;
  });
  return { runId, pages };
}

async function notesOf(pages: readonly string[]): Promise<number> {
  return sqlSystem(async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
    const [row] = (await tx.unsafe(
      `SELECT count(*)::int AS n FROM ${SCHEMA}.notes WHERE page_id = ANY($1::uuid[])`,
      [pages],
    )) as { n: number }[];
    return row?.n ?? -1;
  });
}

/** Commits `runId`, applying through the plugin's storage; the parts it was handed. */
async function commit(runId: string) {
  const parts: number[] = [];
  const out = await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
    commitContentFeedRun(tx, {
      runId,
      failed: [],
      applyRows: (id, writes) => {
        parts.push(writes.length);
        return applyStageRows(id, writes);
      },
    }),
  );
  return { out, parts };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  resetPluginHost();
  await sqlSystem((tx) => tx.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`));
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      {
        definition: definePlugin<PluginContextTier1>({
          slug: SLUG,
          version: "1.0.0",
          tier: 1,
          manifestFormat: 2,
          tables: {
            notes: {
              description: "notes.",
              columns: { page_id: "uuid", title: "text" },
              direction: { adminOnly: { draft: true } },
              indexes: [["page_id"]],
            },
          },
          operations: {},
        }),
      },
    ],
  });
  expect(report.failed).toEqual([]);
  const [row] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as { id: string }[],
  );
  pluginId = row?.id as string;
});

afterAll(async () => {
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM deploy_runs`;
    await tx.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  });
  resetPluginHost();
  await adapter.close();
});

describe("the commit's pending rows, in parts (#1845 review)", () => {
  it("hands a plugin its records in bounded parts, in answer order, and stores them all", async () => {
    const { runId, pages } = await stageWith(120);
    const { out, parts } = await commit(runId);
    expect(out.failed).toEqual([]);
    expect(parts).toEqual([50, 50, 20]);
    expect(await notesOf(pages)).toBe(120);
    const left = await sqlSystem(
      async (tx) =>
        (await tx`SELECT count(*)::int AS n FROM plugin_feed_rows_pending WHERE run_id = ${runId}::uuid`) as {
          n: number;
        }[],
    );
    expect(left[0]?.n).toBe(0);
  });

  it("a part that fails takes the plugin's earlier parts back with it", async () => {
    const { runId, pages } = await stageWith(120, 110);
    const { out, parts } = await commit(runId);
    expect(parts).toEqual([50, 50, 20]);
    expect(out.failed.map((f) => f.pluginId)).toEqual([pluginId]);
    expect(out.failed[0]?.error).toContain('"missing"');
    // None of its 119 good notes landed: the plugin records nothing of the run.
    expect(await notesOf(pages)).toBe(0);
  });
});
