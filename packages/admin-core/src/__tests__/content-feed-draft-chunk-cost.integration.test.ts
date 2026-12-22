// SPDX-License-Identifier: MPL-2.0

/**
 * #1998 (review of #2000) — what one chunk of a draft-feed pass costs,
 * pinned for a subscriber shaped like the shipped ones: own rows keyed to
 * its items, details on its instances (`shownOn`, `module`), a run input,
 * and an answer that names the instances' modules in `needs` (as
 * consent-manager's does). Every host operation is one transaction; the
 * handler here reads nothing itself, so the operations counted are the
 * transactions the pass costs the database.
 *
 * Per chunk of instances: the walk with its contents and details
 * (`content_feed.draft_contents`), the own rows (`plugin_storage.read_by_keys`),
 * the `needs` round's modules (`content_feed.draft_contents`) and their own
 * rows (`plugin_storage.read_by_keys`), then the cursor with the count
 * (`content_feed.draft_step`): 5. Per chunk of modules: 3. Everything else
 * is paid once per round or per pass, and is pinned too.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  drainChangeConsumers,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedDraftArgs,
  definePlugin,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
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
  requestId: "t1998c",
};
const SLUG = "t1998-cost";
const PFX = "t1998c-";
/** Three chunks of instances: two of 500 and one that ends the kind. */
const INSTANCES = 1_200;
const CHUNK = 500;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

const subscriber = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    module_marks: {
      description: "a mark per module.",
      columns: { module_id: "uuid" },
      direction: { adminOnly: { draft: true } },
      indexes: [["module_id"]],
    },
    marks: {
      description: "a mark per instance.",
      columns: { instance_id: "uuid" },
      direction: { adminOnly: { draft: true } },
      indexes: [["instance_id"]],
    },
    settings: {
      description: "settings.",
      columns: { label: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  requestedCapabilities: ["page_output", "change_journal", "cms_admin"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "modules",
        feed: "draft",
        items: "modules",
        lines: "main",
        ownRows: [{ table: "module_marks", key: "module_id" }],
      },
      {
        name: "instances",
        feed: "draft",
        items: "sharedContent",
        lines: "main",
        details: ["shownOn", "module"],
        ownRows: [{ table: "marks", key: "instance_id" }],
      },
    ],
    runInputs: { lists: [], ownTables: ["settings"] },
  },
  operations: {
    // As consent-manager: a call of instances names their modules, which
    // come in a second call.
    feed: async (_ctx, args) => {
      const a = args as ContentFeedDraftArgs;
      if (a.more || a.final || a.sharedContent.length === 0) return undefined;
      const modules = [
        ...new Set(a.sharedContent.flatMap((i) => (i.content ? [i.content.moduleId] : []))),
      ];
      return modules.length > 0 ? { needs: { modules } } : undefined;
    },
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

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Counts the operations looked up (= run, one transaction each) while `fn` runs. */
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

async function mainCount(table: "modules" | "content_instances"): Promise<number> {
  const [r] = (await sqlSystem((tx) =>
    tx.unsafe(
      `SELECT count(*)::int AS n FROM ${table} WHERE chat_branch_id IS NULL AND deleted_at IS NULL`,
    ),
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
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("a draft-feed pass chunk's cost (#1998)", () => {
  it("is five transactions per chunk of instances and three per chunk of modules, plus a fixed rest", async () => {
    const instances = await mainCount("content_instances");
    const modules = await mainCount("modules");
    // The test sizes keep every kind's last chunk short (it ends the kind).
    expect(instances % CHUNK).not.toBe(0);
    expect(modules % CHUNK).not.toBe(0);
    const instanceChunks = Math.ceil(instances / CHUNK);
    const moduleChunks = Math.ceil(modules / CHUNK);
    const { value: reports, ops } = await counting(() =>
      drainChangeConsumers({ adapter, registry }, SLUG, { passSliceMs: 60_000 }),
    );
    expect(reports.find((r) => r.slug === SLUG)).toMatchObject({ rebuilt: true });
    const chunks = instanceChunks + moduleChunks;
    // The walk of every chunk, and the `needs` round of every chunk of instances.
    expect(ops.get("content_feed.draft_contents")).toBe(chunks + instanceChunks);
    // The own rows of every chunk, and the needed modules' own rows.
    expect(ops.get("plugin_storage.read_by_keys")).toBe(chunks + instanceChunks);
    // Per chunk the cursor with the count; once the pass's begin and its end.
    expect(ops.get("content_feed.draft_step")).toBe(chunks + 2);
    const total = [...ops.values()].reduce((sum, n) => sum + n, 0);
    // Once a pass (one round here), 11: the states, the claim, the count,
    // the begin and the finish steps, the run input and the end's own-row
    // sweep (a read per table: 3 reads), the consumer's finish, the round's
    // empty journal poll and its commit.
    const FIXED = 11;
    expect(total - (5 * instanceChunks + 3 * moduleChunks)).toBe(FIXED);
  });
});
