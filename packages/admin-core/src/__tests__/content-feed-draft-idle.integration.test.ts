// SPDX-License-Identifier: MPL-2.0

/**
 * #1845's flow budget — a drain (every scheduler tick runs one) with every
 * draft subscriber caught up costs no statement per subscriber: it reads
 * the subscribers' states once and skips each one before claiming or
 * reading anything of it. The idle tick had grown from 248 to 358
 * statements on the claims, cursor reads, polls, commits and settings
 * reads of the two shipped draft subscribers.
 *
 * The skip must never hide work: a journaled write, a full pass asked
 * for (not journaled), a change garbage collection deleted before the
 * drain saw it, and a recorded failure each bring the subscriber back at
 * the next drain.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  type DrainReport,
  drainChangeConsumers,
  loadedPlugins,
  type PluginHostInfra,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { type ContentFeedCall, definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1845i",
};
const PFX = "t1845i-";
const SLUGS = [`${PFX}one`, `${PFX}two`, `${PFX}three`] as const;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let infra: PluginHostInfra;
/** Every statement the host sent (the adapter's statement log). */
const statements: string[] = [];
/** Per subscriber, the module ids its batch calls received and its finished passes. */
const seen = new Map<string, string[]>(SLUGS.map((s) => [s, []]));
const passes = new Map<string, number>(SLUGS.map((s) => [s, 0]));

function subscriber(slug: string) {
  return definePlugin({
    slug,
    version: "0.1.0",
    tier: 1,
    manifestFormat: 2,
    tables: {},
    requestedCapabilities: ["cms_admin", "change_journal", "page_output"],
    contentFeed: {
      operation: "feed",
      subscriptions: [{ name: "modules", feed: "draft", items: "modules", lines: "main" }],
    },
    operations: {
      feed: async (_ctx, raw) => {
        const args = raw as ContentFeedCall;
        if (args.feed !== "draft") return undefined;
        if (args.pass) {
          if (args.final) passes.set(slug, (passes.get(slug) ?? 0) + 1);
          return undefined;
        }
        seen.get(slug)?.push(...args.modules.map((m) => m.id));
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
    const plugins = `SELECT id FROM plugins WHERE slug LIKE '${PFX}%'`;
    const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugins})`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugins})`);
    await tx.unsafe(`DELETE FROM plugins WHERE slug LIKE '${PFX}%'`);
    await tx.unsafe(`DELETE FROM modules WHERE slug LIKE '${PFX}%'`);
  });
}

async function op<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** One drain of every subscriber, and the statements it sent. */
async function drain(): Promise<{ reports: Map<string, DrainReport>; sent: string[] }> {
  const from = statements.length;
  const reports = await drainChangeConsumers(infra);
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
  return {
    reports: new Map(reports.map((r) => [r.slug, r] as const)),
    sent: statements.slice(from),
  };
}

const idOf = (slug: string): string => {
  const id = loadedPlugins.bySlug(slug)?.pluginId;
  if (!id) throw new Error(`${slug} not loaded`);
  return id;
};

/**
 * Statements that serve one subscriber: the active check and consumer
 * creation of its claim, the claim, its cursor read, poll and commit, and
 * the release (each names its consumer), and reads of its settings.
 */
const perSubscriber = (sent: readonly string[]) =>
  sent.filter((s) =>
    /FROM plugins WHERE id = \$1::uuid AND status|change_consumers[\s\S]*WHERE name = |UPDATE change_consumers|INSERT INTO change_consumers|jsonb_build_object/.test(
      s,
    ),
  );

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    onStatement: (s) => statements.push(s),
  });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  infra = { adapter, registry };
  await cleanup();
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: SLUGS.map((slug) => ({ definition: subscriber(slug) })),
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  // First sight: each runs its full pass; then one drain finds nothing.
  for (let i = 0; i < 10 && SLUGS.some((s) => (passes.get(s) ?? 0) === 0); i++) await drain();
  expect(SLUGS.map((s) => passes.get(s))).toEqual([1, 1, 1]);
  await drain();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

describe("a drain with every draft subscriber caught up (#1845's flow budget)", () => {
  it("reads the states once and sends no statement per subscriber", async () => {
    const { reports, sent } = await drain();
    for (const slug of SLUGS)
      expect(reports.get(slug)).toMatchObject({ changes: 0, skipped: false, more: false });
    // One transaction: the states of every subscriber and the journal
    // check of their positions.
    expect(sent.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(perSubscriber(sent)).toEqual([]);
    // And so on, drain after drain, while nothing is journaled.
    expect((await drain()).sent.filter((s) => s === "BEGIN")).toHaveLength(1);
  });

  it("delivers a journaled write at the next drain", async () => {
    const { moduleId } = await op<{ moduleId: string }>("modules.create", {
      slug: `${PFX}written`,
      displayName: "Written",
      html: "<p>written</p>",
    });
    const { reports } = await drain();
    for (const slug of SLUGS) {
      expect(reports.get(slug)?.changes).toBeGreaterThan(0);
      expect(seen.get(slug)).toContain(moduleId);
    }
    // Caught up again: idle again.
    await drain();
    expect((await drain()).sent.filter((s) => s === "BEGIN")).toHaveLength(1);
  });

  it("runs a full pass asked for without a journaled write", async () => {
    const [asked, ...others] = SLUGS;
    const before = passes.get(asked) ?? 0;
    // Recorded in the subscriber's state row, which the journal does not cover.
    await op("content_feed.draft_step", { kind: "request", pluginId: idOf(asked) });
    for (let i = 0; i < 5 && (passes.get(asked) ?? 0) === before; i++) await drain();
    expect(passes.get(asked)).toBe(before + 1);
    for (const slug of others) expect(passes.get(slug)).toBe(1);
  });

  it("rebuilds a subscriber whose unseen change garbage collection deleted", async () => {
    await drain();
    const before = SLUGS.map((s) => passes.get(s) ?? 0);
    // A change, then collection with nothing kept: the head shows no row
    // past the idle position any more, the horizon does.
    await op("modules.create", {
      slug: `${PFX}collected`,
      displayName: "Collected",
      html: "<p>collected</p>",
    });
    await op("change_journal.collect_garbage", { retentionMs: 0, stalledConsumerMs: 0 });
    for (let i = 0; i < 5 && SLUGS.some((s, k) => (passes.get(s) ?? 0) === before[k]); i++)
      await drain();
    expect(SLUGS.map((s) => passes.get(s))).toEqual(before.map((n) => n + 1));
  });

  it("comes back for a failure recorded while it was idle", async () => {
    const [failed] = SLUGS;
    await drain();
    await op("content_feed.draft_step", {
      kind: "delivery",
      pluginId: idOf(failed),
      error: "t1845i: failed elsewhere",
    });
    const { reports, sent } = await drain();
    // Drained again (claimed, polled, committed), so its delivery clears the failure.
    expect(reports.get(failed)?.skipped).toBe(false);
    expect(perSubscriber(sent).length).toBeGreaterThan(0);
    const [state] = (await withSystemSql(
      (tx) => tx`SELECT delivery_error FROM plugin_draft_feed_states
                 WHERE plugin_id = ${idOf(failed)}::uuid`,
    )) as { delivery_error: string | null }[];
    expect(state?.delivery_error).toBeNull();
  });
});
