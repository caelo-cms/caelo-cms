// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — a shipped plugin's release that waits for the Owner
 * (#1420) shows on its approval card what its content-feed handlers cost
 * per page, measured on generated sites of 50 and 5,000 pages before it
 * runs: the preview the AI's card shows, and the proposal's preview.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { type ContentFeedArgs, definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const OWNER: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1843-cost",
};
const SLUG = "t1843-costed";

const plugin = definePlugin({
  slug: SLUG,
  version: "0.3.0",
  tier: 1,
  schema: {},
  adminSchema: { page_index: { page_id: "text", title: "text" } },
  indexes: { adminSchema: { page_index: [["page_id"]] } },
  requestedCapabilities: ["cms_admin_schema", "page_output"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "pages",
        feed: "stage",
        items: "pages",
        details: ["output"],
        ownRows: [{ table: "page_index", key: "page_id" }],
      },
    ],
  },
  operations: {
    feed: async (_ctx, raw) => {
      const args = raw as ContentFeedArgs;
      return {
        rows: {
          page_index: {
            upsert: args.pages.map((p) => ({
              key: { page_id: p.pageId },
              values: { title: p.output?.title ?? "" },
            })),
          },
        },
      };
    },
  },
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

async function asSystem<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  await asSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_t1843_costed" CASCADE');
    await tx.unsafe(
      `DELETE FROM audit_events WHERE entity_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug = '${SLUG}'`);
  });
}

const boot = () =>
  bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: plugin }],
  });

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

describe("#1843 — the approval card shows the measured cost per page", () => {
  it("measures a waiting shipped release and puts its cost per page on the card", async () => {
    expect((await boot()).loaded.map((l) => l.slug)).toEqual([SLUG]);
    resetPluginHost();
    // An upgrade: the approved manifest is an older one, so the release waits.
    await asSystem(
      (tx) =>
        tx`UPDATE plugins SET approved_manifest_digest = ${"0".repeat(64)},
                              approved_manifest_json = manifest_json || '{"operations":["old"]}'::jsonb
           WHERE slug = ${SLUG}`,
    );
    expect((await boot()).loaded.map((l) => l.slug)).toEqual([]);
    const listed = await execute(registry, adapter, OWNER, "plugins.list_approvals", {});
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const release = (
      listed.value as { releases: { slug: string; manifestDigest: string }[] }
    ).releases.find((r) => r.slug === SLUG);
    if (!release) throw new Error("the release does not wait");
    const input = { slug: SLUG, manifestDigest: release.manifestDigest };
    const ai: ExecutionContext = { ...OWNER, actorKind: "ai" };
    const preview = await execute(registry, adapter, ai, "plugins.preview_approve_release", input);
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    const text = (preview.value as { preview: string }).preview;
    expect(text).toContain(
      "Measured before activation: what it reads per page does not grow with the site.",
    );
    expect(text).toContain(
      "feed (pages): 0.00 of its own rows read per page on a site of 50 pages",
    );
    const proposed = await execute(registry, adapter, ai, "plugins.propose_approve_release", input);
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    expect(
      (proposed.value as { preview: { costPerPage: string[] } }).preview.costPerPage[0],
    ).toContain("does not grow with the site");
  }, 60_000);
});
