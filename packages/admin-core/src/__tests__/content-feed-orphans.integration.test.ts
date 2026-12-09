// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 review — a Stage whose process died leaves nothing of the content
 * feed behind.
 *
 * Its facts sets have no foreign key (a committed Stage's sets outlive its
 * run record), so only a discard drops them; the failure path of a dead
 * process never runs. The orphan sweep that fails such a run now drops what
 * its build wrote for the feed in the same transaction, and the start of
 * every site build drops what a run that failed before its commit left
 * (the backstop), keeping what the store names and what running,
 * succeeded or committed runs wrote. A committed run is not even read: its
 * named sets would cost every build's start a read of each set's row.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { discardOrphanedFeedState, orphanedRunsStatement } from "../ops/content_feed_commit.js";
import { beginRunInTx, failRunIfOrphanedInTx } from "../ops/deploy-run-lifecycle.js";
import { registerAdminOps } from "../register.js";
import {
  clearStagedPageStore,
  seedStageRun,
  seedStoredPages,
} from "./fixtures/staged-page-store.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1845o",
};
const SLUG = "t1845o-feed";
const HASH = "a".repeat(64);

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

/**
 * Statistics for the planner, as a database in use has them: the plans
 * the backstop must not depend on appear once the tables are analyzed.
 * The superuser runs it (admin_role does not own the tables).
 */
async function analyze(): Promise<void> {
  const u = new URL("postgres://localhost/cms_admin");
  u.hostname = process.env.PGHOST ?? "localhost";
  u.port = process.env.POSTGRES_PORT as string;
  u.username = process.env.POSTGRES_USER as string;
  if (process.env.POSTGRES_PASSWORD) u.password = process.env.POSTGRES_PASSWORD;
  const su = new SQL(u.toString());
  try {
    await su.unsafe(
      "ANALYZE stage_page_sets, stage_pages, stage_chrome_part_sets, stage_chrome_parts, stage_output_commits, deploy_runs, plugin_feed_rows_pending, plugin_feed_delivery_pending, plugin_feed_findings_pending",
    );
  } finally {
    await su.end();
  }
}

/** A run of the staging target in `status`, its lease `lease` (SQL) from now. */
async function seedRun(status: "running" | "failed" | "succeeded", lease: string | null) {
  return sqlSystem(async (tx) => {
    const [run] = (await tx.unsafe(
      `INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at, lease_expires_at)
       SELECT id, $1::uuid, $2, now(), CASE WHEN $2 = 'running' THEN NULL ELSE now() END,
              ${lease === null ? "NULL" : `clock_timestamp() + interval '${lease}'`}
       FROM deploy_targets WHERE name = 'staging' RETURNING id::text AS id`,
      [SYSTEM_ACTOR_ID, status],
    )) as { id: string }[];
    return run?.id as string;
  });
}

/**
 * Sets of `runId` no store row names: one with facts, one that names the
 * facts the store holds (only its placements, chrome or source moved), and
 * a chrome part (S3, #1876).
 */
async function seedSets(runId: string): Promise<void> {
  await sqlSystem(async (tx) => {
    await tx`
      INSERT INTO stage_page_sets (run_id, page_id, source_hash, facts_hash, facts, audit_hash, audit_facts)
      VALUES (${runId}::uuid, ${crypto.randomUUID()}::uuid, ${HASH}, ${HASH}, '{}'::jsonb, ${HASH}, '{}'::jsonb)`;
    await tx`
      INSERT INTO stage_page_sets (run_id, page_id, source_hash, facts_hash, audit_hash, placements)
      VALUES (${runId}::uuid, ${crypto.randomUUID()}::uuid, ${HASH}, ${HASH}, ${HASH}, '[]'::jsonb)`;
    await tx`
      INSERT INTO stage_chrome_part_sets (run_id, hash, output, audit)
      VALUES (${runId}::uuid, ${HASH}, '{}'::jsonb, '{}'::jsonb)`;
  });
}

/** What a Stage's build writes for the feed before its commit, for `runId`. */
async function seedPending(runId: string): Promise<void> {
  await seedSets(runId);
  await sqlSystem(async (tx) => {
    const page = crypto.randomUUID();
    await tx`INSERT INTO plugin_feed_rows_pending (run_id, plugin_id, table_name, writes)
             VALUES (${runId}::uuid, ${pluginId}::uuid, 'notes', '{}'::jsonb)`;
    await tx`INSERT INTO plugin_feed_run_plugins (run_id, plugin_id, digest)
             VALUES (${runId}::uuid, ${pluginId}::uuid, ${HASH})`;
    await tx`INSERT INTO plugin_feed_delivery_pending (run_id, plugin_id, item_kind, item_id, removed)
             VALUES (${runId}::uuid, ${pluginId}::uuid, 'page', ${page}::uuid, true)`;
    await tx`INSERT INTO plugin_feed_findings_pending (run_id, plugin_id, page_id, findings)
             VALUES (${runId}::uuid, ${pluginId}::uuid, ${page}::uuid, '[]'::jsonb)`;
    await tx`INSERT INTO plugin_module_count_pending (run_id, plugin_id, module_id, placement_count)
             VALUES (${runId}::uuid, ${pluginId}::uuid, ${crypto.randomUUID()}::uuid, 1)`;
    await tx`INSERT INTO stage_page_store_pending (run_id, page_count) VALUES (${runId}::uuid, 2)`;
  });
}

/** Per feed table, the rows of `runId`. */
async function leftOf(runId: string): Promise<Record<string, number>> {
  return sqlSystem(async (tx) => {
    const out: Record<string, number> = {};
    for (const table of [
      "stage_page_sets",
      "stage_chrome_part_sets",
      "plugin_feed_rows_pending",
      "plugin_feed_run_plugins",
      "plugin_feed_delivery_pending",
      "plugin_feed_findings_pending",
      "plugin_module_count_pending",
      "stage_page_store_pending",
    ]) {
      const [row] = (await tx.unsafe(
        `SELECT count(*)::int AS n FROM ${table} WHERE run_id = $1::uuid`,
        [runId],
      )) as { n: number }[];
      out[table] = row?.n ?? -1;
    }
    return out;
  });
}

const none = {
  stage_page_sets: 0,
  stage_chrome_part_sets: 0,
  plugin_feed_rows_pending: 0,
  plugin_feed_run_plugins: 0,
  plugin_feed_delivery_pending: 0,
  plugin_feed_findings_pending: 0,
  plugin_module_count_pending: 0,
  stage_page_store_pending: 0,
};

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  resetPluginHost();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      {
        definition: definePlugin({
          slug: SLUG,
          version: "1.0.0",
          tier: 1,
          manifestFormat: 2,
          tables: {},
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
  await sqlSystem(clearStagedPageStore);
});

afterAll(async () => {
  await sqlSystem(async (tx) => {
    await clearStagedPageStore(tx);
    await tx`DELETE FROM deploy_runs`;
  });
  resetPluginHost();
  await adapter.close();
});

describe("a Stage whose process died (#1845 review)", () => {
  it("the orphan sweep that fails it drops what its build wrote for the feed", async () => {
    const dead = await seedRun("running", "-1 minute");
    await seedPending(dead);
    expect(Object.values(await leftOf(dead)).every((n) => n > 0)).toBe(true);
    const failedAt = await adapter.withAdminTransaction(SYS, (tx) =>
      failRunIfOrphanedInTx(tx, dead),
    );
    expect(failedAt).not.toBeNull();
    expect(await leftOf(dead)).toEqual(none);
    // A run whose lease still holds is alive: nothing of it goes.
    const alive = await seedRun("running", "10 minutes");
    await seedPending(alive);
    expect(
      await adapter.withAdminTransaction(SYS, (tx) => failRunIfOrphanedInTx(tx, alive)),
    ).toBeNull();
    expect(Object.values(await leftOf(alive)).every((n) => n > 0)).toBe(true);
    await sqlSystem(
      (tx) => tx`UPDATE deploy_runs SET status = 'succeeded' WHERE id = ${alive}::uuid`,
    );
  });

  it("the next site build's start drops the sets of runs that failed before their commit", async () => {
    const failed = await seedRun("failed", null);
    await seedSets(failed);
    // A failed run whose commit ran (its record lost its commit row here,
    // as a deleted run's would): one set the store names says it committed,
    // and it is left alone.
    const committedThenFailed = await seedRun("failed", null);
    const named = crypto.randomUUID();
    await sqlSystem((tx) =>
      seedStoredPages(tx, committedThenFailed, [
        { pageId: named, sourceHash: HASH, factsHash: HASH, facts: {}, auditHash: HASH, audit: {} },
      ]),
    );
    // A succeeded Stage's sets, and those of a Stage still running.
    const succeeded = await sqlSystem((tx) => seedStageRun(tx, SYSTEM_ACTOR_ID));
    await sqlSystem((tx) =>
      seedStoredPages(tx, succeeded, [
        {
          pageId: crypto.randomUUID(),
          sourceHash: HASH,
          factsHash: HASH,
          facts: {},
          auditHash: HASH,
          audit: {},
        },
      ]),
    );
    const running = await seedRun("running", "10 minutes");
    await seedSets(running);
    // Sets whose run record is gone.
    const gone = crypto.randomUUID();
    await seedSets(gone);

    const [target] = await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`) as {
          id: string;
        }[],
    );
    const next = crypto.randomUUID();
    await adapter.withAdminTransaction(SYS, (tx) =>
      beginRunInTx(tx, {
        runId: next,
        targetId: target?.id as string,
        actorId: SYSTEM_ACTOR_ID,
        startedAt: new Date().toISOString(),
        renderFingerprint: null,
        caeloVersion: null,
        pluginProblems: null,
        buildKind: "site",
        baseRunId: null,
        leaseTtlMs: 60_000,
      }),
    );
    const sets = async (runId: string) => (await leftOf(runId)).stage_page_sets;
    expect(await sets(failed)).toBe(0);
    expect(await sets(gone)).toBe(0);
    expect(await sets(committedThenFailed)).toBe(1);
    expect(await sets(succeeded)).toBe(1);
    expect(await sets(running)).toBe(2);
    const store = await sqlSystem(
      async (tx) =>
        (await tx`SELECT page_id::text AS page_id FROM stage_pages WHERE run_id = ${committedThenFailed}::uuid`) as {
          page_id: string;
        }[],
    );
    expect(store.map((r) => r.page_id)).toEqual([named]);
  });

  it("a run that committed and then failed is not read by the backstop (review round 3)", async () => {
    // Its commit named its sets; a DELETE over them read every set's row
    // at every build's start. What the backstop reads must not grow with
    // them, whatever plan the planner picks: measured after ANALYZE, at
    // 2,000 and at 20,000 named sets, in the plan mode the suite runs in
    // (the test shards with sequential scans, the query index gate without
    // them; the first version picked a join over every named set there).
    const committed = await seedRun("failed", null);
    await sqlSystem(
      (tx) =>
        tx`INSERT INTO stage_output_commits (run_id, started_at) VALUES (${committed}::uuid, now())`,
    );
    const name = async (count: number) => {
      await sqlSystem((tx) =>
        seedStoredPages(
          tx,
          committed,
          Array.from({ length: count }, () => ({
            pageId: crypto.randomUUID(),
            sourceHash: HASH,
            factsHash: HASH,
            facts: { texts: ["x".repeat(400)] },
            auditHash: HASH,
            audit: {},
          })),
        ),
      );
      await analyze();
    };
    const read = async () => {
      const [plan] = (await adapter.withAdminTransaction(SYS, (tx) =>
        tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${orphanedRunsStatement()}`),
      )) as unknown as { "QUERY PLAN": { Plan: Record<string, number> }[] }[];
      const top = plan?.["QUERY PLAN"][0]?.Plan ?? {};
      return (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0);
    };
    await name(2000);
    const at2k = await read();
    await name(18000);
    const at20k = await read();
    // A key lookup or two per run: the same at ten times the sets.
    expect(at20k).toBeLessThanOrEqual(at2k + 10);
    expect(at20k).toBeLessThan(200);
    await adapter.withAdminTransaction(SYS, (tx) => discardOrphanedFeedState(tx));
    expect((await leftOf(committed)).stage_page_sets).toBe(20000);
  }, 120_000);

  it("drops the pending rows of a run that failed before its commit (a zombie build)", async () => {
    // The sweep marked it failed while its process lived on; it wrote on,
    // then died before its commit: no sets, but rows, deliveries, findings.
    const zombie = await seedRun("failed", null);
    await seedPending(zombie);
    await sqlSystem((tx) => tx`DELETE FROM stage_page_sets WHERE run_id = ${zombie}::uuid`);
    await adapter.withAdminTransaction(SYS, (tx) => discardOrphanedFeedState(tx));
    expect(await leftOf(zombie)).toEqual(none);
  });

  it("drops a failed run that holds only its pending store end (Copilot on #1935)", async () => {
    // A zero-page build, or one that died after its last delivery: nothing
    // in the sets, rows, deliveries or findings, only the store's end.
    const ended = await seedRun("failed", null);
    await sqlSystem(
      (tx) =>
        tx`INSERT INTO stage_page_store_pending (run_id, page_count) VALUES (${ended}::uuid, 0)`,
    );
    await adapter.withAdminTransaction(SYS, (tx) => discardOrphanedFeedState(tx));
    expect(await leftOf(ended)).toEqual(none);
  });

  /** An unapplied collection change of `runId`, and whether it is still undecided. */
  async function seedChange(runId: string): Promise<() => Promise<boolean>> {
    const [row] = (await sqlSystem(
      (tx) =>
        tx`INSERT INTO collection_changes (plugin_id, collection, run_id, store_key, upserts, deletes, bytes)
           VALUES (${pluginId}::uuid, 'notes', ${runId}::uuid, ${`t1845o/${runId}`}, 1, 0, 10)
           RETURNING id::text AS id`,
    )) as { id: string }[];
    return async () => {
      const [c] = (await sqlSystem(
        (tx) =>
          tx`SELECT discarded_at IS NULL AS open FROM collection_changes WHERE id = ${row?.id as string}::uuid`,
      )) as { open: boolean }[];
      return c?.open === true;
    };
  }

  it("keeps what a stopped run of a build that has not ended delivered; drops it, collection changes too, once no build holds the run (second review of #1883)", async () => {
    const stopped = await seedRun("failed", null);
    await seedPending(stopped);
    const open = await seedChange(stopped);
    await sqlSystem(
      (tx) =>
        tx`INSERT INTO stage_build_progress (target_id, run_ids, site_key, full_build)
           SELECT id, ARRAY[${stopped}::uuid], 'k', true
           FROM deploy_targets WHERE name = 'staging'
           ON CONFLICT (target_id) DO UPDATE SET run_ids = EXCLUDED.run_ids`,
    );
    try {
      // The Stage that continues it takes its state over: the backstop at
      // that Stage's start must leave it.
      await adapter.withAdminTransaction(SYS, (tx) => discardOrphanedFeedState(tx));
      expect((await leftOf(stopped)).plugin_feed_delivery_pending).toBe(1);
      expect(await open()).toBe(true);
    } finally {
      await sqlSystem(
        (tx) =>
          tx`DELETE FROM stage_build_progress WHERE target_id = (SELECT id FROM deploy_targets WHERE name = 'staging')`,
      );
    }
    // The build ended (or another replaced it) without a Stage the feed
    // served: the next site build's start drops what the run left.
    await adapter.withAdminTransaction(SYS, (tx) => discardOrphanedFeedState(tx));
    expect(await leftOf(stopped)).toEqual(none);
    expect(await open()).toBe(false);
  });
});
