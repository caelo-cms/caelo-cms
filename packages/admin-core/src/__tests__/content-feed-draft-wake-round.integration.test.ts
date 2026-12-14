// SPDX-License-Identifier: MPL-2.0

/**
 * #1998 (review of #2000) — a small site's draft-feed pass ends in the
 * round that started it, with the production pacing.
 *
 * A round nobody waits for (the wake-up after an activation or new
 * settings, a journal NOTIFY) gives a passing subscriber up to 2 s
 * (`PASS_WAKE_SLICE_MS`). A site of about 50 pages has about 1,850 items;
 * #1729's ten chunks of 200 ended such a pass in that one round, so a Stage
 * right after the activation found the plugin caught up. With one chunk per
 * such round its audit waited for the next scheduler tick.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  resetPluginHost,
  resetPluginHostSync,
  startChangeConsumers,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1998w",
};
const SLUG = "t1998-wake";
const PFX = "t1998w-";
/** Four chunks of 500: about a 50-page site's instances. */
const INSTANCES = 1_950;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let pluginId = "";

const subscriber = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["page_output", "change_journal", "cms_admin"],
  contentFeed: {
    operation: "feed",
    subscriptions: [{ name: "instances", feed: "draft", items: "sharedContent", lines: "main" }],
  },
  operations: { feed: async () => undefined },
});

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

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function passing(): Promise<boolean> {
  const [row] = (await sqlSystem(
    (tx) => tx`
      SELECT (s.pass_digest IS NOT NULL OR s.pass_requested_at IS NOT NULL OR c.rebuild_pending)
               AS passing
        FROM plugin_draft_feed_states s
        JOIN change_consumers c ON c.name = 'feed:' || s.plugin_id::text
       WHERE s.plugin_id = ${pluginId}::uuid`,
  )) as { passing: boolean }[];
  return row?.passing ?? true;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    const plugin = "SELECT id FROM plugins WHERE slug = $1";
    const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugin})`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`, [SLUG]);
    await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugin})`, [SLUG]);
    await tx.unsafe("DELETE FROM plugins WHERE slug = $1", [SLUG]);
    await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${SLUG.replace(/-/g, "_")}" CASCADE`);
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const m = await ok<{ moduleId: string }>("modules.create", {
    slug: `${PFX}m`,
    displayName: "M",
    html: "<p>{{text}}</p>",
    css: "",
    js: "",
    fields: [{ name: "text", kind: "text", label: "Text" }],
  });
  await sqlSystem(
    (tx) => tx`
      INSERT INTO content_instances (module_id, values)
      SELECT ${m.moduleId}::uuid, jsonb_build_object('text', 'item ' || g)
        FROM generate_series(1, ${INSTANCES}) g`,
  );
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: subscriber }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  const [row] = (await sqlSystem(
    (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`,
  )) as { id: string }[];
  pluginId = row?.id as string;
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("a small site's draft-feed pass (#1998, review of #2000)", () => {
  it("ends in the round nobody waits for that starts it: the wake-up after its activation", async () => {
    // Every round reads the subscribers' states once: one read, one round.
    let rounds = 0;
    const lookup = registry.lookup.bind(registry);
    registry.lookup = ((name: string) => {
      if (name === "content_feed.draft_states") rounds += 1;
      return lookup(name);
    }) as typeof registry.lookup;
    // The production limits. The loop's start is a wake-up (its LISTEN), as
    // a journal NOTIFY is: nobody waits for that round.
    const loop = await startChangeConsumers({ adapter, registry });
    try {
      const deadline = Date.now() + 15_000;
      while ((await passing()) && Date.now() < deadline) await Bun.sleep(50);
      expect(await passing()).toBe(false);
      // Four chunks of 500 (and the module's) and the pass's end, in the
      // round that started it.
      expect(rounds).toBe(1);
    } finally {
      registry.lookup = lookup;
      await loop.stop();
    }
  }, 60_000);
});
