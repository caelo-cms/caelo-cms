// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c), #1845 — an install updated to the content feed keeps
 * international-site running and its translations' statuses.
 *
 * Before #1843 the plugin followed the change journal with a consumer of
 * its own (`plugin:<id>`), and a worker of the plugin gave every version
 * translated before #1267 its source's fingerprint, marked as adopted
 * (`backfill:<hash>`). The update removes both: the draft feed's consumer
 * (`feed:<id>`) retires the old one when it is created and starts with a
 * full pass, which judges every version as the old rebuild did.
 *
 * This starts from the state such an install has after the update's
 * migrations and before the plugin's first drain: the old consumer with a
 * continuous cursor, no draft-feed consumer or state, the worker's settings
 * rows, versions with an adopted fingerprint, an exact one and none, and a
 * source edited while the plugin waited for the Owner's approval of its new
 * release (editing keeps working then). After the drains of a new admin
 * process: the plugin runs and records no failure, the old consumer is
 * gone, the adopted and exact fingerprints stay a basis, and the versions
 * the pass cannot judge (no fingerprint) or that are out of date (the
 * source edited meanwhile) are flagged, as the rebuild flagged them.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import {
  type BilingualSite,
  scriptedTranslator,
  seedBilingualSite,
  wipeBilingualSite,
} from "./fixtures/bilingual-site.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "iuh" };
const PFX = "iuh";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let site: BilingualSite;
let pluginId = "";
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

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

/** The plugin's rows are RLS-scoped to its id. */
async function asPlugin(tx: Bun.SQL): Promise<void> {
  await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pluginId}', true)`);
}

async function ok<T>(op: string, input: unknown, ctx: ExecutionContext = HUMAN): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Drains until nothing is left to deliver (a full pass included). */
async function settle(): Promise<void> {
  for (let round = 0; round < 40; round++) {
    const reports = await drainChangeConsumers({ adapter, registry });
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    if (reports.every((r) => !r.more && !r.rebuilding)) return;
  }
  throw new Error("the plugin's changes did not settle in 40 drains");
}

/** An admin process with international-site loaded, as after a restart. */
async function startHost(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  } as Parameters<typeof bootstrap>[0]);
  expect(r.failed).toEqual([]);
  await syncPluginHost(true);
}

/** Status and kind of fingerprint of the German version of each group. */
async function versions(): Promise<Map<string, { status: string; hash: string }>> {
  const rows = await sqlSystem(async (tx) => {
    await asPlugin(tx);
    return (await tx.unsafe(
      `SELECT page_id::text AS page_id, translation_status AS status,
              CASE WHEN source_hash IS NULL THEN 'none'
                   WHEN source_hash LIKE 'backfill:%' THEN 'adopted' ELSE 'exact' END AS hash
         FROM plugin_international_site.page_variants
        WHERE locale_code = 'de' AND caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL`,
    )) as { page_id: string; status: string; hash: string }[];
  });
  return new Map(rows.map((r) => [r.page_id, { status: r.status, hash: r.hash }]));
}

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-iuh-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: root,
    CAELO_COLLECTIONS_STAGING_STORE: `file://${root}/collections-staging`,
    CAELO_COLLECTIONS_LIVE_STORE: `file://${root}/collections-live`,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }
  resetCollectionStores();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await startHost();
  site = await seedBilingualSite({ adminUrl: ADMIN_URL as string, adapter, registry }, PFX, 6, 0);
  await syncPluginHost(true);
  const [row] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`) as {
        id: string;
      }[],
  );
  pluginId = row?.id as string;
  await settle();
}, 600_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetCollectionStores();
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  for (const r of restore) await r();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("international-site after the update to the content feed (#1843)", () => {
  it("runs on, retires its old consumer and keeps every status a fingerprint decides", async () => {
    const pair = (n: number) => site.pairs[n] as (typeof site.pairs)[number];
    const seeded = await versions();
    // The fixture links every German page as translated as it stands.
    for (let n = 0; n < site.pairs.length; n++)
      expect(seeded.get(pair(n).de)).toEqual({ status: "up_to_date", hash: "exact" });

    // The install as the update's migrations leave it (the plugin's
    // release before #1843 ran; its rows and consumer are what it wrote).
    await sqlSystem(async (tx) => {
      await tx`DELETE FROM change_consumers WHERE plugin_id = ${pluginId}::uuid`;
      await tx`DELETE FROM plugin_draft_feed_states WHERE plugin_id = ${pluginId}::uuid`;
      await tx`DELETE FROM plugin_errors WHERE plugin_slug = 'international-site'`;
      await asPlugin(tx);
      // pair 1: the worker adopted its source's fingerprint; pair 2: a
      // version translated before #1267 the worker had not reached.
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET source_hash = 'backfill:' || source_hash
          WHERE page_id = '${pair(1).de}'`,
      );
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET source_hash = NULL
          WHERE page_id = '${pair(2).de}'`,
      );
      await tx.unsafe(
        `INSERT INTO plugin_international_site.settings (key, value)
         VALUES ('source_hash_backfill', '{"filled": 1}'::jsonb)`,
      );
      // The old consumer, continuous: no rebuild was pending.
      await tx`
        INSERT INTO change_consumers (name, plugin_id, cursor_snapshot, rebuild_pending)
        VALUES (${`plugin:${pluginId}`}, ${pluginId}::uuid, pg_current_snapshot(), false)`;
    });
    // While the new release waited for the Owner, an editor changed the
    // copy of pair 3's source page.
    await ok("content_instances.set_values", {
      id: pair(3).enBody,
      values: { body: "<p>Rewritten while the plugin waited for its approval.</p>" },
    });

    await startHost();
    await settle();

    const consumers = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT name, rebuild_pending FROM change_consumers
           WHERE plugin_id = ${pluginId}::uuid ORDER BY name`) as {
          name: string;
          rebuild_pending: boolean;
        }[],
    );
    expect(consumers).toEqual([{ name: `feed:${pluginId}`, rebuild_pending: false }]);
    const [state] = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT p.status, s.passed_at IS NOT NULL AS passed, s.pass_reason, s.pass_error
            FROM plugins p JOIN plugin_draft_feed_states s ON s.plugin_id = p.id
           WHERE p.id = ${pluginId}::uuid`) as {
          status: string;
          passed: boolean;
          pass_reason: string | null;
          pass_error: string | null;
        }[],
    );
    expect(state).toEqual({ status: "active", passed: true, pass_reason: null, pass_error: null });
    const errors = await sqlSystem(
      async (tx) =>
        (await tx`SELECT phase, message FROM plugin_errors WHERE plugin_slug = 'international-site'`) as unknown[],
    );
    expect(errors).toEqual([]);

    const after = await versions();
    expect(after.get(pair(0).de)).toEqual({ status: "up_to_date", hash: "exact" });
    // An adopted fingerprint is a basis for the pass, as for the rebuild.
    expect(after.get(pair(1).de)).toEqual({ status: "up_to_date", hash: "adopted" });
    // No fingerprint: nothing to compare with, flagged as the rebuild did.
    expect(after.get(pair(2).de)).toEqual({ status: "needs_update", hash: "none" });
    // The edit the retired consumer had not delivered yet is seen.
    expect(after.get(pair(3).de)).toEqual({ status: "needs_update", hash: "exact" });
    for (let n = 4; n < site.pairs.length; n++)
      expect(after.get(pair(n).de)).toEqual({ status: "up_to_date", hash: "exact" });
  }, 600_000);
});
