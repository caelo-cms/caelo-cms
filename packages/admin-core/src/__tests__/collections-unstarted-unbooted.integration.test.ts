// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 review — the search index backstop judges a waiting plugin only in
 * a process whose plugin host is up.
 *
 * `collections.unstarted_runs` fails a release that waits for a plugin no
 * longer re-checking the pages (deactivated, or it does not run). It reads
 * that from the host's subscribers; in a process whose host has not loaded
 * its plugins, every plugin read as stopped, and a tick there failed every
 * waiting release with "the plugin was deactivated". This file never
 * bootstraps the host.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { pluginHostBootstrapped } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1845u",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let runId = "";
let pluginId = "";

async function asSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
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

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  runId = crypto.randomUUID();
  pluginId = await asSystem(async (tx) => {
    const [p] = (await tx`
      INSERT INTO plugins (slug, version, tier, status, manifest_json, source_code, submitted_by)
      VALUES (${`t-unbooted-${runId.slice(0, 8)}`}, '1.0.0', 2, 'active',
              ('{}'::text)::jsonb, 'export {};', ${SYS.actorId}::uuid)
      RETURNING id::text AS id`) as { id: string }[];
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, finished_at)
             SELECT ${runId}::uuid, id, ${SYS.actorId}::uuid, 'succeeded', now(), now()
             FROM deploy_targets WHERE name = 'staging'`;
    await tx`INSERT INTO collection_releases (run_id, plugin_id, collection, state)
             VALUES (${runId}::uuid, ${p?.id}::uuid, 'pages', 'waiting')`;
    return p?.id as string;
  });
});

afterAll(async () => {
  await asSystem(async (tx) => {
    await tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`;
    await tx`DELETE FROM plugins WHERE id = ${pluginId}::uuid`;
  });
  await adapter.close();
});

describe("the search index backstop before the plugin host is up (#1845 review)", () => {
  it("leaves a waiting release waiting", async () => {
    expect(pluginHostBootstrapped()).toBeNull();
    const r = await execute(registry, adapter, SYS, "collections.unstarted_runs", { limit: 10 });
    expect(r.ok).toBe(true);
    const [release] = await asSystem(
      async (tx) =>
        (await tx`SELECT state, error FROM collection_releases WHERE run_id = ${runId}::uuid`) as {
          state: string;
          error: string | null;
        }[],
    );
    expect(release).toEqual({ state: "waiting", error: null });
  });
});
