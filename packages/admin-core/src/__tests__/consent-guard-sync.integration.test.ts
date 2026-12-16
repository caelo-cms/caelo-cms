// SPDX-License-Identifier: MPL-2.0

/**
 * #1214 — consent-manager's embed verdicts follow every write, on the
 * writer's branch, so its render hooks can read them instead of
 * rescanning the site.
 *
 * The plugin subscribes to the content feed's draft feed (#1843, built on
 * the change journal, #1267): the host reads the journal past its cursor,
 * reads the changed modules once for every subscriber and hands them with
 * the plugin's rows, per branch, and stores the answer on that branch.
 * This suite drives the real engine — journal triggers, cursor, the feed's
 * reads and stores — with an explicit drain where an instance would be
 * woken by the journal's NOTIFY: a live edit rewrites the
 * main-line verdict, a chat-branch edit rewrites it on that branch only
 * (the draft's banner offers the new category, the live one does not), and
 * the merge carries it to main.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  drainChangeConsumers,
  type PluginHostInfra,
  resetPluginHost,
  resolveListSources,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const PFX = "t1214-";
const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1214" };
const YOUTUBE = '<iframe src="https://www.youtube.com/embed/abc"></iframe>';
const OSM = '<iframe src="https://www.openstreetmap.org/export/embed.html"></iframe>';

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let moduleId = "";

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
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
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
    const byPluginActor =
      "SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')";
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')`,
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'consent-manager'");
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
  });
  const pub = new SQL(PUBLIC_URL);
  try {
    await pub.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
  } finally {
    await pub.end();
  }
}

/** Main-line guard rows (what the deployed site's render reads). */
async function mainGuards(): Promise<{ status: string; category_key: string }[]> {
  return sqlSystem(async (tx) => {
    // The plugin's own RLS scope: its rows are invisible without it.
    await tx`SELECT set_config('caelo.plugin_id',
      (SELECT id::text FROM plugins WHERE slug = 'consent-manager'), true)`;
    return (await tx`
      SELECT status, category_key FROM plugin_consent_manager.module_guards
      WHERE module_id = ${moduleId}::uuid
        AND caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL
    `) as { status: string; category_key: string }[];
  });
}

/**
 * The banner's category keys as a render in `chatBranchId` (null = main)
 * sees them: through the host, which hands the plugin its rows for the
 * chunk on that branch (renderOwnRows).
 */
async function offered(chatBranchId: string | null): Promise<string[]> {
  const page = "00000000-0000-4000-8000-000000001214";
  const sources = await resolveListSources([page], { chatBranchId }, "directory", "skip");
  return (sources.get(page)?.consent_categories ?? []).map((c) => c.id);
}

/** What an instance woken by the journal does: run the consumers to the end. */
async function drain(): Promise<void> {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
}

async function setHtml(ctx: ExecutionContext, html: string): Promise<void> {
  const r = await execute(registry, adapter, ctx, "modules.update", { moduleId, html });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  await drain();
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  const infra: PluginHostInfra = { adapter, registry, lockPluginRow };
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: consentPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  const m = await execute(registry, adapter, SYS, "modules.create", {
    slug: `${PFX}embed`,
    displayName: "Embed",
    html: "<p>nothing external yet</p>",
    css: "",
    js: "",
    fields: [],
  });
  if (!m.ok) throw new Error(JSON.stringify(m.error));
  moduleId = (m.value as { moduleId: string }).moduleId;
  // First sight of the consumer: its rebuild judges every module once.
  await drain();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

describe("#1214 — verdicts follow the write that changed the module", () => {
  it("records a live edit's embed at once, and drops it when the embed goes", async () => {
    expect(await mainGuards()).toEqual([]);
    await setHtml(SYS, YOUTUBE);
    expect(await mainGuards()).toEqual([{ status: "gated", category_key: "marketing" }]);
    expect(await offered(null)).toEqual(["necessary", "marketing"]);

    await setHtml(SYS, "<p>nothing external again</p>");
    expect(await mainGuards()).toEqual([]);
    expect(await offered(null)).toEqual(["necessary"]);
  });

  it("keeps a chat's verdict on its branch until the merge", async () => {
    const chat = await execute(registry, adapter, SYS, "chat.create_session", {
      isolation: "experiment",
      title: `${PFX}draft`,
    });
    if (!chat.ok) throw new Error(JSON.stringify(chat.error));
    const { chatSessionId, chatBranchId } = chat.value as {
      chatSessionId: string;
      chatBranchId: string;
    };
    await setHtml({ ...SYS, chatBranchId, chatTaskId: chatSessionId }, OSM);

    // The draft's banner offers what the draft's map needs; the live one
    // does not, because the live module still reaches nothing.
    expect(await offered(chatBranchId)).toEqual(["necessary", "functional"]);
    expect(await offered(null)).toEqual(["necessary"]);
    expect(await mainGuards()).toEqual([]);

    const merged = await execute(registry, adapter, SYS, "chat.merge_to_main", { chatSessionId });
    if (!merged.ok) throw new Error(JSON.stringify(merged.error));
    await drain();
    expect(await mainGuards()).toEqual([{ status: "gated", category_key: "functional" }]);
    expect(await offered(null)).toEqual(["necessary", "functional"]);
  });

  it("maintained == rebuilt: the feed's verdicts are what a full pass derives (#1267, #1843)", async () => {
    const maintained = await mainGuards();
    // The plugin asks for its full pass (every module and instance of main
    // again); it changes nothing.
    const pluginId = await sqlSystem(async (tx) => {
      const [row] =
        (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`) as {
          id: string;
        }[];
      return row?.id as string;
    });
    const asked = await sqlSystem(
      async (tx) =>
        (await tx`UPDATE plugin_draft_feed_states SET pass_requested_at = now()
                  WHERE plugin_id = ${pluginId}::uuid RETURNING 1`) as unknown[],
    );
    expect(asked).toHaveLength(1);
    const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
    expect(reports.find((r) => r.slug === "consent-manager")).toMatchObject({ rebuilt: true });
    expect(await mainGuards()).toEqual(maintained);
  });

  it("a full pass hands over an instance deleted while the plugin did not follow, and judges its module again (Codex on #1845)", async () => {
    // A module whose embed address comes from its content.
    const m = await execute(registry, adapter, SYS, "modules.create", {
      slug: `${PFX}field-embed`,
      displayName: "Field embed",
      html: '<iframe src="{{video}}"></iframe>',
      css: "",
      js: "",
      fields: [{ name: "video", label: "Video", kind: "text" }],
    });
    if (!m.ok) throw new Error(JSON.stringify(m.error));
    const fieldModule = (m.value as { moduleId: string }).moduleId;
    await drain();
    const pluginId = await sqlSystem(async (tx) => {
      const [row] =
        (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`) as {
          id: string;
        }[];
      return row?.id as string;
    });
    const guardsOf = () =>
      sqlSystem(async (tx) => {
        await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
        return (await tx`
          SELECT status FROM plugin_consent_manager.module_guards
          WHERE module_id = ${fieldModule}::uuid
            AND caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL
        `) as { status: string }[];
      });
    expect(await guardsOf()).toEqual([]);
    // The hosts of an instance that was deleted while the plugin did not
    // follow the journal: its row is still stored, the instance is gone.
    await sqlSystem(async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      await tx`INSERT INTO plugin_consent_manager.value_hosts (module_id, instance_id, key, host)
               VALUES (${fieldModule}::uuid, ${crypto.randomUUID()}::uuid, 'video', 'www.youtube.com')`;
    });
    await sqlSystem(
      async (tx) =>
        tx`UPDATE plugin_draft_feed_states SET pass_requested_at = now()
           WHERE plugin_id = ${pluginId}::uuid`,
    );
    let report = (await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS)).find(
      (r) => r.slug === "consent-manager",
    );
    for (let i = 0; i < 10 && report?.rebuilding; i++)
      report = (await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS)).find(
        (r) => r.slug === "consent-manager",
      );
    expect(report).toMatchObject({ rebuilt: true });
    // The module reaches nothing once the gone instance's hosts are gone:
    // no verdict is left to hold the Stage audit.
    expect(await guardsOf()).toEqual([]);
  });
});
