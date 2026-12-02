// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the review fix round of PR #1845 (part X), the draft feed's side:
 *
 *   X4  a draft subscriber whose delivery fails fails its plugin's audit
 *       check with the reason, and clears it once it delivers again;
 *   X5  the host reads nothing for a draft subscriber its own call could
 *       not read: no cms_admin grant, or `needs` of a kind it does not
 *       subscribe to;
 *   X9  a pass over the draft of a subscriber that follows chats' branches
 *       begins only once it has received the branch changes before it.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  type DraftAuditState,
  draftAuditRefusal,
  draftAuditStates,
  drainChangeConsumers,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedDraftArgs,
  definePlugin,
  type PluginContextTier1,
  type PluginDefinition,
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
  requestId: "t1845y",
};
const PFX = "t1845y-";
const AUDITED = "t1845y-audited";
const GREEDY = "t1845y-greedy";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let failing = false;
const calls: ContentFeedDraftArgs[] = [];

/** A draft subscriber to modules on every line; `extra` shapes the variants. */
function subscriber(
  slug: string,
  extra: { readonly cmsAdmin: boolean; readonly greedy?: boolean; readonly audit?: boolean },
): PluginDefinition<PluginContextTier1> {
  return definePlugin<PluginContextTier1>({
    slug,
    version: "1.0.0",
    tier: 1,
    schema: {},
    requestedCapabilities: [
      "page_output",
      "change_journal",
      ...(extra.cmsAdmin ? (["cms_admin"] as const) : []),
    ],
    contentFeed: {
      operation: "feed",
      subscriptions: [{ name: "modules", feed: "draft", items: "modules", lines: "all" }],
    },
    ...(extra.audit ? { siteAuditOperation: "site_audit" } : {}),
    operations: {
      feed: async (_ctx, args) => {
        const a = args as ContentFeedDraftArgs;
        if (slug === AUDITED) {
          calls.push(a);
          if (failing && a.modules.length > 0) throw new Error("t1845y: the handler fails");
        }
        if (extra.greedy && a.modules.length > 0 && !a.more)
          return { needs: { pages: [crypto.randomUUID()] } };
        return undefined;
      },
      site_audit: async () => ({ findings: [] }),
    },
  });
}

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

async function drain() {
  const reports = await drainChangeConsumers({ adapter, registry });
  return new Map(reports.map((r) => [r.slug, r] as const));
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    for (const slug of [AUDITED, GREEDY]) {
      const plugin = "SELECT id FROM plugins WHERE slug = $1";
      const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugin})`;
      await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`, [slug]);
      await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugin})`, [slug]);
      await tx.unsafe("DELETE FROM plugins WHERE slug = $1", [slug]);
    }
    await tx`DELETE FROM quality_audit_runs WHERE requested_by = ${SYSTEM_ACTOR_ID}::uuid AND classification->>'t1845y' = 'yes'`;
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
  });
}

let moduleId = "";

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
              '{"auditNeeded":true,"reasons":[],"skipped":[],"t1845y":"yes"}'::jsonb)
      RETURNING id::text AS id`) as { id: string }[];
    return audit?.id as string;
  });
}

const stateOf = async (auditRunId: string): Promise<DraftAuditState | undefined> =>
  (await draftAuditStates(auditRunId)).find((s) => s.slug === AUDITED);

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const m = await ok<{ moduleId: string }>("modules.create", {
    slug: `${PFX}m1`,
    displayName: "M1",
    html: "<p>{{text}}</p>",
    css: "",
    js: "",
    fields: [{ name: "text", kind: "text", label: "Text" }],
  });
  moduleId = m.moduleId;
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      { definition: subscriber(AUDITED, { cmsAdmin: true, audit: true }) },
      { definition: subscriber(GREEDY, { cmsAdmin: true, greedy: true }) },
    ],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("what the host reads for a draft subscriber (#1845 review, X5)", () => {
  // A draft subscription without the cms_admin grant is refused at load
  // already; what its receipt's operations allow is plugin-host's unit
  // test (draft-calls.test.ts).
  it("refuses needs of a kind the plugin does not subscribe to", async () => {
    const reports = await drain();
    expect(reports.get(GREEDY)?.error).toContain("which it does not subscribe to");
    expect(reports.get(AUDITED)?.error).toBeUndefined();
  });
});

describe("the audit and a failing draft feed (#1845 review, X4)", () => {
  it("waits while the feed is behind, fails the check while it fails, and clears once it delivers", async () => {
    await drain();
    await ok("modules.update", { moduleId, html: "<p>changed {{text}}</p>" });
    const behind = await queuedAudit();
    expect((await stateOf(behind))?.state).toBe("behind");
    failing = true;
    const failed = await drain();
    expect(failed.get(AUDITED)?.error).toContain("t1845y: the handler fails");
    expect(await stateOf(behind)).toMatchObject({ state: "failed" });
    expect(await draftAuditRefusal(AUDITED, behind)).toContain("its draft feed failed");
    failing = false;
    // The batch comes again (after its backoff, here at once) and is delivered.
    let reports = await drain();
    for (let i = 0; i < 5 && reports.get(AUDITED)?.skipped; i++) {
      await Bun.sleep(1100);
      reports = await drain();
    }
    expect(reports.get(AUDITED)?.error).toBeUndefined();
    expect((await stateOf(behind))?.state).toBe("ready");
    expect(await draftAuditRefusal(AUDITED, behind)).toBeNull();
  });
});

describe("a pass over the draft of a subscriber that follows branches (#1845 review, X9)", () => {
  it("hands the branch changes before it on their branch, then runs the pass", async () => {
    await drain();
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      isolation: "experiment",
      title: `${PFX}chat`,
    });
    await ok(
      "modules.update",
      { moduleId, html: "<div>on a branch {{text}}</div>" },
      { ...SYS, chatBranchId: chat.chatBranchId, chatTaskId: chat.chatSessionId },
    );
    // Its pass is asked for before that change was delivered.
    const [plugin] = (await sqlSystem(
      async (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${AUDITED}`,
    )) as { id: string }[];
    await ok("content_feed.draft_step", { kind: "request", pluginId: plugin?.id });
    calls.length = 0;
    for (let i = 0; i < 4; i++) await drain();
    const onBranch = calls.filter((c) => c.branchId === chat.chatBranchId);
    expect(onBranch.flatMap((c) => c.modules.map((m) => m.content?.html))).toContain(
      "<div>on a branch {{text}}</div>",
    );
    const firstPass = calls.findIndex((c) => c.pass !== null);
    expect(firstPass).toBeGreaterThan(calls.indexOf(onBranch[0] as ContentFeedDraftArgs));
    expect(calls.some((c) => c.pass !== null && c.final)).toBe(true);
  });
});
