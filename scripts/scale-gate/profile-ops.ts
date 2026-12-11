// SPDX-License-Identifier: MPL-2.0

/**
 * What each request-scoped operation costs the database on the seeded
 * fixture: statements, rows returned, buffers touched, temp blocks written
 * and execution time, per call, from `pg_stat_statements` reset right
 * before the call. Run it on the same site with a short and a long history
 * (`fixture.ts --history searchviu --history-factor 0.1` and `1`) and
 * compare with `--baseline`: an operation whose numbers follow the history
 * reads it.
 *
 *   CAELO_SCALE_GATE_THROWAWAY_DB=1 bun scripts/scale-gate/profile-ops.ts \
 *     --out ops.json [--baseline ops-short-history.json] [--only op,op]
 *
 * It measures the call shapes of the rows-read test's registry
 * (packages/admin-core/src/__tests__/rows-read/inputs.ts): the test holds
 * each to a bar in PR CI on its own fixture, this script shows the same
 * shapes at a real install's size. The database needs `pg_stat_statements`
 * loaded and the extension created, and nothing else running against it.
 */

import { clearBranchOverlayCache, forgetIndexLeadColumns } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { clearSiteFontUsageCache } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import type { FixtureRefs } from "../../packages/admin-core/src/__tests__/rows-read/fixture.ts";
import {
  inputKey,
  ROWS_READ_INPUTS,
} from "../../packages/admin-core/src/__tests__/rows-read/inputs.ts";
import { registerAdminOps } from "../../packages/admin-core/src/register.ts";
import { clearSiteViewCache } from "../../packages/admin-core/src/site-view.ts";

/** One call's database cost. */
export interface OpCost {
  readonly statements: number;
  readonly rows: number;
  readonly blocks: number;
  readonly tempBlocks: number;
  readonly ms: number;
  readonly error?: string;
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
/** The registry's operations that write (the rest are reads). */
const WRITES = /\.(update|set_values|duplicate|refresh_current_path)$/;

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The rows the registry's inputs name, found on the scale-gate fixture. */
async function fixtureRefs(raw: SQL): Promise<FixtureRefs> {
  const rows = (await raw.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    await tx.unsafe(`
      INSERT INTO media_assets (sha256, original_name, mime, size_bytes, storage_key, created_by, slug, alt)
      SELECT md5('sg-profile') || md5('sg-profile'), 'profile.png', 'image/png', 1, 'sg/profile',
             '${SYSTEM_ACTOR_ID}', 'sg-profile', 'Profile image'
       WHERE NOT EXISTS (SELECT 1 FROM media_assets WHERE slug = 'sg-profile')`);
    await tx.unsafe(`
      WITH target AS (
        INSERT INTO deploy_targets (name, env, out_dir)
        SELECT 'sg-profile-staging', 'staging', '/tmp/sg-profile'
         WHERE NOT EXISTS (SELECT 1 FROM deploy_targets WHERE name = 'sg-profile-staging')
        RETURNING id),
      run AS (
        INSERT INTO deploy_runs (target_id, actor_id, status)
        SELECT id, '${SYSTEM_ACTOR_ID}', 'succeeded' FROM target RETURNING id)
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, started_at)
      SELECT id, '${SYSTEM_ACTOR_ID}', 'running', '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now()
        FROM run`);
    return tx.unsafe(`
      SELECT
        (SELECT id::text FROM pages WHERE slug = 'news-1') AS page_id,
        (SELECT pm.content_instance_id::text FROM page_modules pm JOIN pages p ON p.id = pm.page_id
          WHERE p.slug = 'news-1' AND pm.position = 0) AS instance_id,
        (SELECT id::text FROM modules WHERE slug = 'sg-article') AS module_id,
        (SELECT id::text FROM pages WHERE slug = 'news-2') AS write_page_id,
        (SELECT pm.content_instance_id::text FROM page_modules pm JOIN pages p ON p.id = pm.page_id
          WHERE p.slug = 'news-2' AND pm.position = 0) AS write_instance_id,
        (SELECT id::text FROM modules WHERE slug = 'sg-video') AS write_module_id,
        (SELECT id::text FROM lists WHERE slug = 'sg-header') AS list_id,
        (SELECT id::text FROM media_assets WHERE slug = 'sg-profile') AS media_id,
        (SELECT branch_id::text FROM site_draft WHERE id = 1) AS branch_id,
        (SELECT d.owner_chat_session_id::text FROM draft_pending_entities d
          WHERE d.chat_branch_id = (SELECT branch_id FROM site_draft WHERE id = 1)
            AND d.owner_chat_session_id IS NOT NULL
          GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS chat_id,
        (SELECT q.id::text FROM quality_audit_runs q JOIN deploy_runs d ON d.id = q.deploy_run_id
           JOIN deploy_targets t ON t.id = d.target_id WHERE t.name = 'sg-profile-staging' LIMIT 1) AS audit_id`);
  })) as Record<string, string | null>[];
  const r = rows[0] ?? {};
  for (const [k, v] of Object.entries(r)) {
    if (!v) throw new Error(`profile-ops: the fixture has no ${k} (seed it with fixture.ts first)`);
  }
  const need = (k: string) => r[k] as string;
  return {
    auditRunId: need("audit_id"),
    moduleId: need("module_id"),
    pageId: need("page_id"),
    instanceId: need("instance_id"),
    write: {
      moduleId: need("write_module_id"),
      pageId: need("write_page_id"),
      instanceId: need("write_instance_id"),
    },
    listId: need("list_id"),
    mediaId: need("media_id"),
    chatSessionId: need("chat_id"),
    chatBranchId: need("branch_id"),
    chat: {
      actorId: SYSTEM_ACTOR_ID,
      actorKind: "ai",
      requestId: "profile-ops-chat",
      chatBranchId: need("branch_id"),
      chatTaskId: need("chat_id"),
    },
  };
}

async function main(): Promise<void> {
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      "profile-ops.ts writes to the database it measures: point it at the seeded throwaway database and set CAELO_SCALE_GATE_THROWAWAY_DB=1",
    );
  }
  const adminUrl = process.env.ADMIN_DATABASE_URL ?? "";
  const publicUrl = process.env.PUBLIC_ADMIN_DATABASE_URL ?? "";
  if (!adminUrl || !publicUrl) throw new Error("ADMIN_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL");
  const only = argValue("--only")?.split(",");
  const out = argValue("--out");
  const baselinePath = argValue("--baseline");
  const detail = argValue("--detail");
  const baseline = baselinePath
    ? ((await Bun.file(baselinePath).json()) as Record<string, OpCost>)
    : null;

  // #1971 — no lifetime: a call's numbers must not depend on whether its
  // connection was replaced just before it (a fresh one reads its catalog
  // and plans every statement anew).
  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: adminUrl,
    publicDatabaseUrl: publicUrl,
    poolMaxLifetimeSeconds: 0,
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const raw = new SQL(adminUrl, { max: 1 });
  const system: ExecutionContext = {
    actorId: SYSTEM_ACTOR_ID,
    actorKind: "system",
    requestId: "profile-ops",
  };
  const costs: Record<string, OpCost> = {};
  try {
    const refs = await fixtureRefs(raw);
    // Every pooled connection runs every read once first: a backend's
    // first use of a table or function loads its catalog rows, which
    // pg_stat_statements counts as that statement's buffers. Writes are
    // left out of the two lanes (two lanes writing the same targets at
    // once would contend and fail) and warmed one after the other below.
    const lane = async (name: string) => {
      for (const entry of ROWS_READ_INPUTS) {
        if (only && !only.includes(inputKey(entry))) continue;
        if (WRITES.test(entry.op)) continue;
        const ctx = entry.ctx === "chat" ? refs.chat : system;
        await execute(registry, adapter, ctx, entry.op, entry.input(refs, `${name}-${Date.now()}`));
      }
    };
    await Promise.all([lane("lane-a"), lane("lane-b")]);
    for (const entry of ROWS_READ_INPUTS) {
      const key = inputKey(entry);
      if (only && !only.includes(key)) continue;
      const ctx = entry.ctx === "chat" ? refs.chat : system;
      // A write is warmed three times in a row, so each pooled connection
      // has very likely run its triggers before the measured call. Every
      // warm-up is a real write: the measured one changes an entity that
      // already has a few pending snapshots of this run.
      for (let warm = 0; warm < (WRITES.test(entry.op) ? 3 : 1); warm += 1) {
        await execute(
          registry,
          adapter,
          ctx,
          entry.op,
          entry.input(refs, `warm-${warm}-${Date.now()}`),
        );
      }
      clearSiteViewCache();
      clearSiteFontUsageCache();
      clearBranchOverlayCache();
      forgetIndexLeadColumns();
      await raw`SELECT pg_stat_statements_reset()`;
      const r = await execute(
        registry,
        adapter,
        ctx,
        entry.op,
        entry.input(refs, `m-${Date.now()}`),
      );
      const stat = (await raw`
        SELECT COALESCE(sum(calls) FILTER (WHERE toplevel), 0)::int AS statements,
               COALESCE(sum(rows) FILTER (WHERE toplevel), 0)::bigint AS rows,
               COALESCE(sum(shared_blks_hit + shared_blks_read) FILTER (WHERE toplevel), 0)::bigint AS blocks,
               COALESCE(sum(temp_blks_written) FILTER (WHERE toplevel), 0)::bigint AS temp,
               COALESCE(sum(total_exec_time) FILTER (WHERE toplevel), 0)::float8 AS ms
          FROM pg_stat_statements
         WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND query NOT ILIKE '%pg_stat_statements%'`) as {
        statements: number;
        rows: string;
        blocks: string;
        temp: string;
        ms: number;
      }[];
      const s = stat[0];
      costs[key] = {
        statements: s?.statements ?? 0,
        rows: Number(s?.rows ?? 0),
        blocks: Number(s?.blocks ?? 0),
        tempBlocks: Number(s?.temp ?? 0),
        ms: Math.round((s?.ms ?? 0) * 10) / 10,
        ...(r.ok ? {} : { error: `${r.error.kind}: ${JSON.stringify(r.error).slice(0, 200)}` }),
      };
      if (detail === key) {
        const top = await raw`
          SELECT calls, rows, shared_blks_hit + shared_blks_read AS blocks, temp_blks_written AS temp,
                 round(total_exec_time::numeric, 1) AS ms, left(query, 600) AS query
            FROM pg_stat_statements
           WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND toplevel AND query NOT ILIKE '%pg_stat_statements%'
           ORDER BY shared_blks_hit + shared_blks_read DESC LIMIT 6`;
        console.log(`${key} statements:`, top);
      }
    }
  } finally {
    await raw.end();
    await adapter.close();
  }

  const lines = [
    "| operation | statements | rows | buffers | temp blocks | ms |",
    "|---|---|---|---|---|---|",
  ];
  const cell = (key: string, field: "statements" | "rows" | "blocks" | "tempBlocks" | "ms") => {
    const now = costs[key]?.[field] ?? 0;
    const was = baseline?.[key]?.[field];
    return was === undefined ? `${now}` : `${was} → ${now}`;
  };
  for (const key of Object.keys(costs)) {
    lines.push(
      `| ${key}${costs[key]?.error ? " (failed)" : ""} | ${cell(key, "statements")} | ${cell(key, "rows")} | ${cell(key, "blocks")} | ${cell(key, "tempBlocks")} | ${cell(key, "ms")} |`,
    );
  }
  console.log(lines.join("\n"));
  for (const [key, c] of Object.entries(costs)) if (c.error) console.log(`${key}: ${c.error}`);
  if (out) await Bun.write(out, JSON.stringify(costs, null, 2));
}

await main();
process.exit(0);
