// SPDX-License-Identifier: MPL-2.0

/**
 * #1998 — a draft-feed plugin's full pass over a large site, on real
 * Postgres with the plugin host:
 *
 * - a drain round runs a pass for a time, not ten chunks: a pass past ten
 *   chunks of the old size ends in one round with a slice long enough;
 * - a chunk costs two operations: its items with their contents
 *   (`content_feed.draft_contents`) and its cursor with its progress
 *   (`content_feed.draft_step`), where main paid four;
 * - the scheduler tick runs a pass on until it ends (`core:draft-feed-passes`),
 *   while an ordinary round moves it one slice;
 * - a caller waiting for a round (a Stage, the end of a tool call) is
 *   released after a short round while the tick runs the pass on;
 * - a chunk another instance took over is counted once;
 * - the audit's wait and the plugin's health name the pass's progress and
 *   when it is expected to end.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  type ChangeConsumersHandle,
  draftAuditStates,
  draftAuditWait,
  drainChangeConsumers,
  resetPluginHost,
  resetPluginHostSync,
  startChangeConsumers,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { describeFeedWait, type ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";
import { draftFeedPassesTask, pluginChangeConsumersTask } from "../scheduler/plugin-workers.js";
import { runSchedulerTick } from "../scheduler/tick.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1998" };
const SLUG = "t1998-pass";
const PFX = "t1998-";
/** Instances on main: twelve chunks of 500, past ten chunks of the old 200. */
const INSTANCES = 5_600;
const CHUNK = 500;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let pluginId = "";
/** How long the handler takes per call (the slow mode of the waiting test). */
let callMs = 0;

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
  // A whole-site check, so a Stage's audit asks where its draft feed stands.
  siteAuditOperation: "audit",
  operations: {
    feed: async () => {
      if (callMs > 0) await Bun.sleep(callMs);
      return undefined;
    },
    audit: async () => ({ findings: [] }),
  },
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

async function ok<T>(op: string, input: unknown, ctx: ExecutionContext = SYS): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Counts the operations looked up (= run) while `fn` runs, by name. */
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

interface PassRow {
  readonly passing: boolean;
  readonly done: number;
  readonly total: number;
  readonly passedAt: string | null;
}

async function pass(): Promise<PassRow> {
  const [row] = (await sqlSystem(
    (tx) => tx`
      SELECT pass_digest IS NOT NULL OR pass_requested_at IS NOT NULL AS passing,
             pass_done AS done, pass_total AS total, passed_at::text AS "passedAt"
        FROM plugin_draft_feed_states WHERE plugin_id = ${pluginId}::uuid`,
  )) as PassRow[];
  if (!row) throw new Error("the subscriber has no draft-feed state");
  return row;
}

async function requestPass(): Promise<void> {
  await sqlSystem(
    (tx) => tx`
      UPDATE plugin_draft_feed_states SET pass_requested_at = now()
       WHERE plugin_id = ${pluginId}::uuid`,
  );
}

/** Main's live instances: what a pass walks. */
async function walked(): Promise<number> {
  const [r] = (await sqlSystem(
    (tx) => tx`
      SELECT count(*)::int AS n FROM content_instances
       WHERE chat_branch_id IS NULL AND deleted_at IS NULL`,
  )) as { n: number }[];
  return r?.n ?? 0;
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
    await tx`DELETE FROM scheduled_tasks WHERE task_key IN ('core:plugin-change-consumers', 'core:draft-feed-passes')`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
  });
}

/** A queued audit of a fresh staging run: its journal mark is now. */
async function queuedAudit(): Promise<string> {
  return sqlSystem(async (tx) => {
    const [run] =
      (await tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
      SELECT t.id, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now(), now() FROM deploy_targets t
      WHERE t.name = 'staging' RETURNING id::text AS id`) as { id: string }[];
    const [audit] =
      (await tx`INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification)
      VALUES (${run?.id}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'queued',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb)
      RETURNING id::text AS id`) as { id: string }[];
    return audit?.id as string;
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
  // A large site's instances, in bulk (one placement's own copy each).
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

describe("the draft feed's full pass on a large site (#1998)", () => {
  it("a round runs a pass for its time, not ten chunks, at two operations a chunk", async () => {
    const { value: reports, ops } = await counting(() =>
      drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 }),
    );
    // Twelve chunks of 500 in one round: main stopped after ten of 200.
    expect(reports.find((r) => r.slug === SLUG)).toMatchObject({ rebuilt: true });
    expect(await pass()).toMatchObject({ passing: false });
    // One walk per chunk, the last one short (it ends the kind).
    const chunks = Math.floor((await walked()) / CHUNK) + 1;
    expect(chunks).toBeGreaterThan(10);
    expect(ops.get("content_feed.draft_contents")).toBe(chunks);
    // Per chunk its cursor with its progress; once the pass's begin and its end.
    expect(ops.get("content_feed.draft_step")).toBe(chunks + 2);
    // What a chunk used to run as operations of their own.
    for (const gone of [
      "content_feed.draft_ids",
      "content_instances.list",
      "plugin_changes.save_rebuild_cursor",
    ])
      expect(ops.get(gone)).toBeUndefined();
  });

  it("a chunk another instance took over is not counted: its cursor and its progress are one write", async () => {
    await requestPass();
    // The pass begins (one chunk), then another instance takes the consumer.
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 0 });
    const before = await pass();
    expect(before).toMatchObject({ passing: true, done: CHUNK });
    const name = `feed:${pluginId}`;
    await ok("plugin_changes.claim", {
      name,
      pluginId,
      holder: "another-instance",
      leaseMs: 60_000,
    });
    const [digest] = (await sqlSystem(
      (tx) =>
        tx`SELECT pass_digest FROM plugin_draft_feed_states WHERE plugin_id = ${pluginId}::uuid`,
    )) as { pass_digest: string }[];
    const r = await ok<{ applied: boolean }>("content_feed.draft_step", {
      kind: "progress",
      pluginId,
      digest: digest?.pass_digest,
      delivered: CHUNK,
      holder: "this-instance",
      cursor: "sharedContent:00000000-0000-0000-0000-000000000000",
      leaseMs: 60_000,
    });
    expect(r.applied).toBe(false);
    expect((await pass()).done).toBe(CHUNK);
    await ok("plugin_changes.release", { name, holder: "another-instance" });
    // Let the pass end, so the next test starts from a quiet subscriber.
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 });
    expect(await pass()).toMatchObject({ passing: false });
  });

  it("the scheduler tick runs a pass on until it ends; a caller's round moves it one chunk", async () => {
    await requestPass();
    callMs = 200;
    const loop = await startChangeConsumers({ adapter, registry });
    try {
      // The loop's start drains once (a round nobody waits for, which hands
      // over to this caller's round before its next chunk).
      await loop.drain();
      const first = await pass();
      expect(first.passing).toBe(true);
      expect(first.done).toBeLessThan(first.total);
      const infra = { adapter, registry };
      const report = await runSchedulerTick({
        adapter,
        registry,
        tasks: [pluginChangeConsumersTask(infra), draftFeedPassesTask(infra)],
        holder: "t1998/1",
        log: () => undefined,
      });
      const passes = report.ran.find((r) => r.key === "core:draft-feed-passes");
      expect(passes).toMatchObject({ outcome: "ok" });
      expect(passes?.detail).toContain("no pass left");
      const after = await pass();
      expect(after.passing).toBe(false);
      expect(after.passedAt).not.toBeNull();
      // With no pass left, the next tick does not even claim the task.
      const idle = await runSchedulerTick({
        adapter,
        registry,
        tasks: [pluginChangeConsumersTask(infra), draftFeedPassesTask(infra)],
        holder: "t1998/2",
        log: () => undefined,
      });
      expect(idle.ran.map((r) => r.key)).toEqual(["core:plugin-change-consumers"]);
    } finally {
      callMs = 0;
      await loop.stop();
    }
  }, 120_000);

  it("a round a caller waits for runs one chunk of a pass; one nobody waits for hands over to a caller within two chunks", async () => {
    await requestPass();
    callMs = 300;
    // The production limits.
    const loop = await startChangeConsumers({ adapter, registry });
    try {
      // The loop's start runs a round nobody waits for (its wake-up): up to
      // 2 s of the pass. A caller that arrives meanwhile is released within
      // the chunk under way and its own round's one chunk.
      await Bun.sleep(400);
      const t0 = Date.now();
      await loop.drain();
      expect(Date.now() - t0).toBeLessThan(2 * callMs + 1_000);
      // Quiet now: a caller's round runs one chunk of the pass.
      const before = await pass();
      expect(before.passing).toBe(true);
      await loop.drain();
      const after = await pass();
      expect(after.done - before.done).toBe(CHUNK);
    } finally {
      callMs = 0;
      await loop.stop();
    }
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 });
    expect(await pass()).toMatchObject({ passing: false });
  }, 60_000);

  it("a caller waiting for a round is released within two chunks while the tick runs the pass on (production pacing)", async () => {
    await requestPass();
    callMs = 300;
    let loop: ChangeConsumersHandle | null = null;
    try {
      // The production limits: what a Power-MCP write's end and a Stage's
      // merge wait for (#2000 review).
      loop = await startChangeConsumers({ adapter, registry });
      await loop.drain();
      const continuing = loop.continuePasses(Date.now() + 60_000);
      await Bun.sleep(400);
      const t0 = Date.now();
      // A Stage's merge, the end of a tool call: they wait for a round.
      await loop.drain();
      const waited = Date.now() - t0;
      const now = await pass();
      // The tick's round hands over before its next chunk (at most the one
      // under way), and the caller's round runs one chunk: two chunks of
      // 300 ms, plus the rounds' own reads.
      expect(waited).toBeLessThan(2 * callMs + 1_000);
      expect(now.passing).toBe(true);
      expect(now.done).toBeLessThan(now.total);
      const r = await continuing;
      expect(r.passing).toEqual([]);
      expect(r.rounds).toBeGreaterThan(1);
      expect(await pass()).toMatchObject({ passing: false });
    } finally {
      callMs = 0;
      await loop?.stop();
    }
  }, 120_000);

  it("the instance's own claim renewal never makes its pass look taken over", async () => {
    await requestPass();
    // A renewal every 5 ms, so one is always under way when a chunk stores
    // its progress (fenced on the claim, SKIP LOCKED): before, that read
    // as another instance's claim, the pass stopped as taken over, and its
    // chunk came again.
    const reports = await drainChangeConsumers({ adapter, registry }, SLUG, {
      passSliceMs: 60_000,
      claimRenewMs: 5,
    });
    expect(reports.find((r) => r.slug === SLUG)).toMatchObject({ rebuilt: true, skipped: false });
    expect(await pass()).toMatchObject({ passing: false });
  });

  it("a round under way does not hide a pass: the tick still runs it on after a wake-up during its drain", async () => {
    await requestPass();
    callMs = 200;
    const loop = await startChangeConsumers({ adapter, registry });
    try {
      await loop.drain();
      expect(loop.passesPending()).toBe(true);
      // The tick's `core:plugin-change-consumers` round, and a wake-up while
      // it runs: the loop starts the next round as soon as this one ends.
      const first = loop.drain();
      const second = loop.drain();
      await first;
      // The next round is under way now. The last round that finished still
      // says a pass has work: the tick's task is not idle.
      expect(loop.passesPending()).toBe(true);
      expect(draftFeedPassesTask({ adapter, registry }).idle?.()).toBe(false);
      await second;
    } finally {
      callMs = 0;
      await loop.stop();
    }
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 });
    expect(await pass()).toMatchObject({ passing: false });
  }, 60_000);

  it("a round that fails as a whole ends the tick's continuation: the loop's backoff decides the retry", async () => {
    await requestPass();
    callMs = 200;
    const loop = await startChangeConsumers({ adapter, registry });
    const lookup = registry.lookup.bind(registry);
    try {
      await loop.drain();
      expect(loop.passesPending()).toBe(true);
      // Every drain reads the subscribers' states first: that read fails now.
      registry.lookup = ((name: string) =>
        name === "content_feed.draft_states"
          ? { ok: false, error: { kind: "UnknownOperation", operation: name } }
          : lookup(name)) as typeof registry.lookup;
      const t0 = Date.now();
      const r = await loop.continuePasses(Date.now() + 10_000);
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(r.rounds).toBeLessThanOrEqual(1);
      expect(loop.passesPending()).toBe(false);
    } finally {
      callMs = 0;
      registry.lookup = lookup;
      await loop.stop();
    }
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 });
    expect(await pass()).toMatchObject({ passing: false });
  }, 60_000);

  it("the audit's wait and the plugin's health name the pass's progress and when it is expected to end", async () => {
    await requestPass();
    await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 0 });
    await Bun.sleep(50);
    const auditRunId = await queuedAudit();
    const [state] = (await draftAuditStates(auditRunId)).filter((s) => s.slug === SLUG);
    expect(state).toMatchObject({ state: "passing", done: CHUNK });
    expect(Date.parse(state?.expectedEndAt ?? "")).toBeGreaterThan(Date.now());
    const words = describeFeedWait(await draftAuditWait(auditRunId));
    expect(words).toContain(`${SLUG} is re-reading every draft item as it asked, ${CHUNK} of`);
    expect(words).toMatch(
      /expected to end (in about \d+(\.\d)? (min|h) \(by \d{4}-\d\d-\d\d \d\d:\d\d UTC\)|within a minute)/,
    );
    // A publish-now table's consumer of the same plugin rebuilds too: the
    // draft feed's pass is the one shown (review of #2000).
    await sqlSystem(
      (tx) => tx`
        INSERT INTO change_consumers (name, plugin_id, cursor_snapshot, rebuild_pending)
        VALUES (${`publish-now:${pluginId}`}, ${pluginId}::uuid, pg_current_snapshot(), true)`,
    );
    type Rebuild = {
      done: number;
      total: number;
      reason: string | null;
      expectedEndAt: string | null;
    } | null;
    const health = async () =>
      (
        await ok<{ plugin: { health: { consumerRebuild: Rebuild } } }>("plugins.get", {
          slug: SLUG,
        })
      ).plugin.health.consumerRebuild;
    try {
      const got = await health();
      expect(got).toMatchObject({ done: CHUNK, reason: "request" });
      expect(got?.total).toBeGreaterThanOrEqual(INSTANCES);
      expect(got?.expectedEndAt).not.toBeNull();
      await drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 });
      expect(await pass()).toMatchObject({ passing: false });
      // Only the publish-now consumer rebuilds now: no draft pass progress
      // is claimed for it.
      expect(await health()).toMatchObject({
        done: 0,
        total: 0,
        reason: null,
        expectedEndAt: null,
      });
    } finally {
      await sqlSystem(
        (tx) => tx`DELETE FROM change_consumers WHERE name = ${`publish-now:${pluginId}`}`,
      );
    }
  });
});
