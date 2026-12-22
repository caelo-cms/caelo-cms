// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 5) — the journal consumer machinery under the content feed's
 * draft subscriptions, end to end against real Postgres. Since the declared
 * `changeConsumer` was removed, a plugin's draft feed (`feed:<plugin id>`)
 * is the only journal consumer a plugin has, so what the change-consumer
 * suites pinned for it (#1267, #1361, #1390) is pinned here on it:
 *
 * - a burst larger than one drain's budget is delivered without another write;
 * - the claim is kept through a handler call longer than the claim, and a
 *   holder whose claim lapsed and was taken over commits nothing;
 * - #1361: a drain that stalled past its claim stores its batch when nobody
 *   took the consumer over, stores nothing (and records no failure) when
 *   another instance did; a plugin the database switched off gets no run
 *   and no new consumer; a holder that died is taken over at the next
 *   request start; a failed drain is retried at the first request start
 *   after its backoff; the scheduler tick starts the loop and names a
 *   consumer that backs off;
 * - the journal's NOTIFY wakes the loop;
 * - #1390: a failing subscriber waits out its backoff against NOTIFY
 *   wake-ups while its neighbour keeps receiving, and the backoff doubles.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  CHANGE_CONSUMER_HOLD_MAX_MS,
  draftConsumerName,
  drainChangeConsumers,
  drainChangeConsumersNow,
  drainChangeConsumersOnTick,
  ensureChangeConsumers,
  loadedPlugins,
  type PluginHostInfra,
  resetPluginHost,
  resumeDueChangeConsumers,
  startChangeConsumers,
  withChangeConsumersHeld,
} from "@caelo-cms/plugin-host";
import { type ContentFeedCall, definePlugin } from "@caelo-cms/plugin-sdk";
import {
  claimConsumer,
  commitChanges,
  DatabaseAdapter,
  execute,
  finishConsumerRebuild,
  OperationRegistry,
  pollChanges,
  releaseConsumer,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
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
  requestId: "t1843c",
};
const PFX = "t1843c-";
const LISTENER = "t1843c-listener";
const NEIGHBOUR = "t1843c-neighbour";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let infra: PluginHostInfra;

/** What each subscriber received (module ids of batch calls), its full passes and failures. */
const seen = { [LISTENER]: new Set<string>(), [NEIGHBOUR]: new Set<string>() };
const passes = { [LISTENER]: 0, [NEIGHBOUR]: 0 };
/** Batch calls each subscriber received (#1853: one drain per held call). */
const batchCalls = { [LISTENER]: 0, [NEIGHBOUR]: 0 };
/** Times the listener's handler threw (#1390). */
const failedAt: number[] = [];
let failNext = false;
let failing = false;
/** Runs inside the listener's next batch call (a slow handler). */
let duringCall: (() => Promise<void>) | null = null;

function subscriber(slug: typeof LISTENER | typeof NEIGHBOUR) {
  return definePlugin({
    slug,
    version: "0.1.0",
    tier: 1,
    manifestFormat: 2,
    tables: {},
    requestedCapabilities: ["cms_admin", "change_journal", "page_output"],
    contentFeed: {
      operation: "feed",
      subscriptions: [{ name: "modules", feed: "draft", items: "modules", lines: "all" }],
    },
    operations: {
      feed: async (_ctx, raw) => {
        const args = raw as ContentFeedCall;
        if (args.feed !== "draft") return undefined;
        if (args.pass) {
          if (args.final) passes[slug] += 1;
          return undefined;
        }
        if (slug === LISTENER) {
          if (failing || failNext) {
            failNext = false;
            failedAt.push(Date.now());
            throw new Error("canceling statement due to statement timeout");
          }
          const hook = duringCall;
          duringCall = null;
          if (hook) await hook();
        }
        batchCalls[slug] += 1;
        for (const m of args.modules) seen[slug].add(m.id);
        return undefined;
      },
    },
  });
}

async function withSystemSql<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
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

async function cleanup(): Promise<void> {
  resetPluginHost();
  await withSystemSql(async (tx) => {
    const actors = `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE '${PFX}%')`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`);
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE '${PFX}%')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug LIKE '${PFX}%'`);
  });
}

async function op<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

let moduleCounter = 0;
async function writeModule(): Promise<string> {
  moduleCounter += 1;
  return (
    await op<{ moduleId: string }>("modules.create", {
      slug: `${PFX}m-${moduleCounter}`,
      displayName: `Module ${moduleCounter}`,
      html: `<p>module ${moduleCounter}</p>`,
    })
  ).moduleId;
}

function consumerName(slug: string): string {
  const id = loadedPlugins.bySlug(slug)?.pluginId;
  if (!id) throw new Error(`${slug} not loaded`);
  return draftConsumerName(id);
}

async function drain(only = LISTENER): Promise<void> {
  for (const r of await drainChangeConsumers(infra, only, WHOLE_PASS))
    if (r.error) throw new Error(`${r.slug}: ${r.error}`);
}

async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(25);
  }
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  infra = { adapter, registry };
  await cleanup();
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: subscriber(LISTENER) }, { definition: subscriber(NEIGHBOUR) }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  // First sight: both run their full pass.
  for (const r of await drainChangeConsumers(infra, undefined, WHOLE_PASS))
    if (r.error) throw new Error(r.error);
  expect(passes).toEqual({ [LISTENER]: 1, [NEIGHBOUR]: 1 });
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

describe("the draft feed's journal consumer (#1843, the machinery of #1267 / #1361)", () => {
  it("drains a burst larger than its batch budget without waiting for another write", async () => {
    await drain();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await writeModule());
    // A budget of one 2-row batch per drain: one wake-up still delivers all
    // of it, because a consumer with changes left is drained again.
    const loop = await startChangeConsumers(infra, { batchSize: 2, maxBatches: 1 });
    try {
      await loop.drain();
      // #1853 — drain() returns only once the backlog is delivered, not
      // after its first round (a Stage, the tick and an MCP call wait on it).
      for (const id of ids) expect(seen[LISTENER].has(id)).toBe(true);
    } finally {
      await loop.stop();
    }
    const budgeted = await drainChangeConsumers(infra, LISTENER, { batchSize: 2, maxBatches: 1 });
    expect(budgeted[0]?.more).toBe(false);
  });

  it("keeps its claim through a call longer than the claim, and a lapsed claim commits nothing", async () => {
    await drain();
    const name = consumerName(LISTENER);
    await writeModule();
    let stolen: boolean | null = null;
    duringCall = async () => {
      // Longer than the 1 s claim: the drain renews it meanwhile.
      await Bun.sleep(2_200);
      stolen = await adapter.withAdminTransaction(SYS, (tx) =>
        claimConsumer(tx, name, "another-instance", 1_000),
      );
    };
    const reports = await drainChangeConsumers(infra, LISTENER, { claimMs: 1_000 });
    expect(stolen).toBe(false);
    expect(reports[0]?.error).toBeUndefined();

    // The fence: a holder whose claim lapsed and was taken over commits
    // nothing and cannot finish a full pass.
    const fenced = await writeModule();
    const batch = await adapter.withAdminTransaction(SYS, async (tx) => {
      expect(await claimConsumer(tx, name, "instance-a", 1_000)).toBe(true);
      return pollChanges(tx, name, { filter: { kinds: ["module"] }, limit: 100 });
    });
    await Bun.sleep(1_100);
    await adapter.withAdminTransaction(SYS, async (tx) => {
      expect(await claimConsumer(tx, name, "instance-b", 1_000)).toBe(true);
    });
    await expect(
      adapter.withAdminTransaction(SYS, (tx) =>
        commitChanges(tx, name, batch.token, { holder: "instance-a" }),
      ),
    ).rejects.toThrow(/claim lapsed/);
    await expect(
      adapter.withAdminTransaction(SYS, (tx) =>
        finishConsumerRebuild(tx, name, { holder: "instance-a" }),
      ),
    ).rejects.toThrow(/claim lapsed or was taken over/);
    await adapter.withAdminTransaction(SYS, (tx) => releaseConsumer(tx, name, "instance-b"));
    // Nothing was lost: the batch arrives on the next drain.
    await drain();
    expect(seen[LISTENER].has(fenced)).toBe(true);
  }, 30_000);

  it("#1361: a drain that stalled past its claim stores its batch when nobody took the consumer over", async () => {
    await drain();
    const m = await writeModule();
    // The request that ran the drain ended: on request-billed CPU no renewal
    // ran (none here), and the 1 s claim lapsed meanwhile.
    duringCall = () => Bun.sleep(1_300);
    const reports = await drainChangeConsumers(infra, LISTENER, {
      claimMs: 1_000,
      claimRenewMs: 60_000,
    });
    expect(reports[0]?.error).toBeUndefined();
    expect(reports[0]?.skipped).toBe(false);
    expect(seen[LISTENER].has(m)).toBe(true);
    // Stored: not delivered again, and nothing recorded against the plugin.
    seen[LISTENER].delete(m);
    await drain();
    expect(seen[LISTENER].has(m)).toBe(false);
    const recorded = await withSystemSql(
      (tx) =>
        tx`SELECT message FROM plugin_errors WHERE plugin_slug = ${LISTENER} AND message LIKE '%claim%'`,
    );
    expect(recorded).toEqual([]);
  }, 30_000);

  it("#1361: a stalled drain stores nothing once another instance took the consumer over, and records no failure", async () => {
    await drain();
    const name = consumerName(LISTENER);
    const m = await writeModule();
    duringCall = async () => {
      await Bun.sleep(1_100);
      // Another instance takes the lapsed consumer over and works on it.
      await adapter.withAdminTransaction(SYS, (tx) =>
        claimConsumer(tx, name, "another-instance", 30_000),
      );
    };
    const reports = await drainChangeConsumers(infra, LISTENER, {
      claimMs: 1_000,
      claimRenewMs: 60_000,
    });
    expect(reports[0]?.error).toBeUndefined();
    // Not stored here: once the other instance gives it back, it arrives again.
    await adapter.withAdminTransaction(SYS, (tx) => releaseConsumer(tx, name, "another-instance"));
    seen[LISTENER].delete(m);
    await drain();
    expect(seen[LISTENER].has(m)).toBe(true);
  }, 30_000);

  it("#1361: runs no consumer of a plugin the database has switched off, and creates none", async () => {
    await drain();
    const id = loadedPlugins.bySlug(LISTENER)?.pluginId as string;
    const name = draftConsumerName(id);
    // The Owner switched the plugin off through another instance, which
    // dropped its consumer; this instance still has the plugin loaded.
    await withSystemSql(async (tx) => {
      await tx`UPDATE plugins SET status = 'disabled' WHERE id = ${id}::uuid`;
      await tx`DELETE FROM change_consumers WHERE name = ${name}`;
    });
    try {
      const m = await writeModule();
      const reports = await drainChangeConsumers(infra, LISTENER);
      expect(reports[0]?.skipped).toBe(true);
      expect(seen[LISTENER].has(m)).toBe(false);
      expect(
        await withSystemSql((tx) => tx`SELECT 1 FROM change_consumers WHERE name = ${name}`),
      ).toEqual([]);
    } finally {
      await withSystemSql((tx) => tx`UPDATE plugins SET status = 'active' WHERE id = ${id}::uuid`);
    }
    // Active again, its consumer is new: the full pass runs.
    const before = passes[LISTENER];
    await drain();
    expect(passes[LISTENER]).toBe(before + 1);
  });

  it("takes over from a holder that died mid-batch at the next request start, without any new write", async () => {
    await drain();
    const name = consumerName(LISTENER);
    const m = await writeModule();
    // Another instance claimed the consumer, polled the batch and died: its
    // claim lapses in a second and nothing will notify about that.
    await adapter.withAdminTransaction(SYS, async (tx) => {
      expect(await claimConsumer(tx, name, "dead-instance", 1_000)).toBe(true);
      await pollChanges(tx, name, { filter: { kinds: ["module"] }, limit: 100 });
    });
    const loop = await startChangeConsumers(infra);
    try {
      await loop.drain();
      expect(seen[LISTENER].has(m)).toBe(false);
      // No timer: an instance without requests has no CPU for one.
      expect(resumeDueChangeConsumers()).toBe(false);
      await Bun.sleep(1_500);
      expect(seen[LISTENER].has(m)).toBe(false);
      // The next request start finds the takeover retry due and drains.
      expect(resumeDueChangeConsumers()).toBe(true);
      await until(() => seen[LISTENER].has(m));
    } finally {
      await loop.stop();
    }
  }, 20_000);

  it("retries a failed drain once its backoff ended, at the next request start, without any new write", async () => {
    await drain();
    const loop = await startChangeConsumers(infra);
    try {
      await loop.drain();
      failNext = true;
      const m = await writeModule();
      // The NOTIFY's drain failed and backs off 1 s.
      await until(() => loop.backingOff().includes(LISTENER));
      expect(loop.resumeIfDue()).toBe(false);
      await Bun.sleep(1_500);
      expect(seen[LISTENER].has(m)).toBe(false);
      expect(loop.resumeIfDue()).toBe(true);
      await until(() => seen[LISTENER].has(m));
      await until(() => loop.backingOff().length === 0);
    } finally {
      await loop.stop();
    }
  }, 30_000);

  it("the scheduler tick starts the loop where it is not running, drains, and names a consumer that backs off", async () => {
    await drain();
    // A change no wake-up delivered here: no loop runs.
    const m = await writeModule();
    expect(seen[LISTENER].has(m)).toBe(false);
    try {
      expect(await drainChangeConsumersOnTick(infra)).toBeUndefined();
      expect(seen[LISTENER].has(m)).toBe(true);
      const loop = await ensureChangeConsumers(infra);
      failNext = true;
      await writeModule();
      await until(() => loop.backingOff().includes(LISTENER));
      expect(await drainChangeConsumersOnTick(infra)).toContain(LISTENER);
    } finally {
      await (await ensureChangeConsumers(infra)).stop();
    }
  }, 30_000);

  /** A tool call that holds the wake-ups until `release` (withChangeConsumersHeld). */
  function holdOpen(): { release: () => void; ended: Promise<void> } {
    let release = () => {};
    const ended = withChangeConsumersHeld(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    return { release: () => release(), ended };
  }

  it("#1853: a wake-up a hold deferred stays due through a round that read before it, and runs at the request start after its due time", async () => {
    await drain();
    const loop = await startChangeConsumers(infra);
    const call = holdOpen();
    try {
      await loop.drain();
      // A round reads the first change; during its call the held call
      // commits a second one, whose wake-up the hold defers.
      let second = "";
      duringCall = async () => {
        second = await writeModule();
        await Bun.sleep(300);
      };
      const first = await writeModule();
      await loop.drain();
      expect(seen[LISTENER].has(first)).toBe(true);
      expect(second).not.toBe("");
      // That round read before the second commit: it is not delivered, and
      // it stays due although the round ended.
      expect(seen[LISTENER].has(second)).toBe(false);
      expect(loop.resumeIfDue(Date.now())).toBe(false);
      expect(loop.resumeIfDue(Date.now() + CHANGE_CONSUMER_HOLD_MAX_MS + 1)).toBe(true);
      await until(() => seen[LISTENER].has(second));
    } finally {
      duringCall = null;
      call.release();
      await call.ended;
      await loop.stop();
    }
  }, 30_000);

  it("#1853: a drain after a main-line write, and the tick, run whatever holds are open", async () => {
    await drain();
    const loop = await startChangeConsumers(infra);
    const call = holdOpen();
    try {
      await loop.drain();
      const staged = await writeModule();
      // The held call keeps the NOTIFY's wake-up waiting.
      await Bun.sleep(300);
      expect(seen[LISTENER].has(staged)).toBe(false);
      // A Stage after its merge drains anyway, and waits for it.
      await drainChangeConsumersNow();
      expect(seen[LISTENER].has(staged)).toBe(true);
      const ticked = await writeModule();
      await Bun.sleep(300);
      expect(seen[LISTENER].has(ticked)).toBe(false);
      expect(await drainChangeConsumersOnTick(infra)).toBeUndefined();
      expect(seen[LISTENER].has(ticked)).toBe(true);
    } finally {
      call.release();
      await call.ended;
      await loop.stop();
    }
  }, 30_000);

  it("#1853: the end of the last held call drains its changes once, at once", async () => {
    await drain();
    const loop = await startChangeConsumers(infra);
    try {
      await loop.drain();
      const before = batchCalls[LISTENER];
      let drained: Promise<void> | null = null;
      let written = "";
      await withChangeConsumersHeld(
        async () => {
          written = await writeModule();
          await writeModule();
          await Bun.sleep(200);
          expect(seen[LISTENER].has(written)).toBe(false);
        },
        (d) => {
          drained = d;
        },
      );
      expect(drained).not.toBeNull();
      await drained;
      expect(seen[LISTENER].has(written)).toBe(true);
      // Both writes in one batch call: one drain after the call.
      expect(batchCalls[LISTENER] - before).toBe(1);
    } finally {
      await loop.stop();
    }
  }, 30_000);

  it("is woken by the journal's NOTIFY", async () => {
    const loop = await startChangeConsumers(infra);
    try {
      await loop.drain();
      const m = await writeModule();
      await until(() => seen[LISTENER].has(m));
    } finally {
      await loop.stop();
    }
  });
});

describe("#1390 — a failing subscriber backs off against NOTIFY wake-ups", () => {
  const BACKOFF_MS = 4_000;

  it("is not re-run by writes before its backoff ends, is retried after, and leaves its neighbour alone", async () => {
    await drainChangeConsumers(infra);
    const loop = await startChangeConsumers(infra, {
      failureRetryMinMs: BACKOFF_MS,
      failureRetryMaxMs: BACKOFF_MS * 4,
    });
    try {
      await loop.drain();
      failedAt.length = 0;
      failing = true;
      const first = await writeModule();
      await until(() => failedAt.length === 1);
      const at = failedAt[0] ?? 0;
      await until(() => seen[NEIGHBOUR].has(first));
      // A stream of writes inside the backoff: each NOTIFY wakes the loop;
      // the neighbour receives every one, the failing subscriber none.
      const during: string[] = [];
      while (Date.now() - at < BACKOFF_MS - 1_500) {
        const id = await writeModule();
        during.push(id);
        await until(() => seen[NEIGHBOUR].has(id));
        expect(loop.resumeIfDue()).toBe(false);
        await Bun.sleep(150);
      }
      expect(during.length).toBeGreaterThanOrEqual(3);
      expect(failedAt.length).toBe(1);
      // The cause goes away; the first request start after the backoff
      // retries the batch, which was never committed.
      failing = false;
      await until(() => {
        loop.resumeIfDue();
        return [first, ...during].every((id) => seen[LISTENER].has(id));
      }, BACKOFF_MS * 3);
      expect(failedAt.length).toBe(1);
      // Success reset the backoff: the next write reaches it at once.
      const after = await writeModule();
      const writtenAt = Date.now();
      await until(() => seen[LISTENER].has(after), 3_000);
      expect(Date.now() - writtenAt).toBeLessThan(BACKOFF_MS);
    } finally {
      failing = false;
      await loop.stop();
    }
  }, 60_000);

  it("doubles the backoff on consecutive failures", async () => {
    failedAt.length = 0;
    const loop = await startChangeConsumers(infra, {
      failureRetryMinMs: 1_000,
      failureRetryMaxMs: 60_000,
    });
    try {
      await loop.drain();
      failing = true;
      await writeModule();
      const deadline = Date.now() + 10_000;
      while (failedAt.length < 3) {
        if (Date.now() > deadline) throw new Error("timed out waiting for three failures");
        await Bun.sleep(50);
        loop.resumeIfDue();
      }
      const [a, b, c] = failedAt;
      // 1 s after the first failure, then 2 s.
      expect((b ?? 0) - (a ?? 0)).toBeGreaterThanOrEqual(900);
      expect((c ?? 0) - (b ?? 0)).toBeGreaterThanOrEqual(1_900);
    } finally {
      failing = false;
      await loop.stop();
    }
  }, 30_000);
});
