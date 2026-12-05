// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — a shipped plugin's release that waits for the Owner
 * (#1420) shows on its approval card what its content-feed handlers cost
 * per page on generated sites of 50 and 5,000 pages: the preview the AI's
 * card shows, and the proposal's preview.
 *
 * #1845 — the measurement is the one CI took of exactly this release, which
 * its package carries (`feed-cost.json`). Nothing of the waiting release
 * runs in the admin to show it (activation is a hard state, CLAUDE.md §2);
 * a package whose file measured another release says it is not measured.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  measureShippedRelease,
  resetPluginHost,
  SHIPPED_FEED_COST_FILE,
} from "@caelo-cms/plugin-host";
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
  manifestFormat: 2,
  tables: {
    page_index: {
      description: "page index.",
      columns: { page_id: "text", title: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"]],
    },
  },
  requestedCapabilities: ["page_output"],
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
      ran.feed += 1;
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
/** The release's package directory: it carries the measurement CI took. */
let packageDir = "";
/** How often the plugin's feed handler ran in this process. */
const ran = { feed: 0 };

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
    testPlugins: [{ definition: plugin, sourcePath: packageDir }],
  });

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  // What CI writes into the package (shipped-feed-cost.test.ts).
  packageDir = await mkdtemp(join(tmpdir(), "caelo-t1843-cost-"));
  const measured = await measureShippedRelease(plugin as never);
  await writeFile(join(packageDir, SHIPPED_FEED_COST_FILE), JSON.stringify(measured));
  ran.feed = 0;
});

afterAll(async () => {
  await cleanup();
  await rm(packageDir, { recursive: true, force: true });
  await adapter.close();
});

describe("#1843 — the approval card shows the measured cost per page", () => {
  it("puts the cost per page its package carries on the card, running nothing of the waiting release", async () => {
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
    // The card read the release's measurement: its handler never ran here.
    expect(ran.feed).toBe(0);
  }, 60_000);

  it("says a release is not measured when its package measured another release", async () => {
    // The file of an older release (another declarations digest) beside this one.
    const measured = await measureShippedRelease(plugin as never);
    await writeFile(
      join(packageDir, SHIPPED_FEED_COST_FILE),
      JSON.stringify({ ...measured, version: "0.2.0", declarationsDigest: "a".repeat(64) }),
    );
    ran.feed = 0;
    resetPluginHost();
    expect((await boot()).loaded.map((l) => l.slug)).toEqual([]);
    const listed = await execute(registry, adapter, OWNER, "plugins.list_approvals", {});
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const release = (
      listed.value as { releases: { slug: string; manifestDigest: string }[] }
    ).releases.find((r) => r.slug === SLUG);
    if (!release) throw new Error("the release does not wait");
    const preview = await execute(
      registry,
      adapter,
      { ...OWNER, actorKind: "ai" },
      "plugins.preview_approve_release",
      { slug: SLUG, manifestDigest: release.manifestDigest },
    );
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    const text = (preview.value as { preview: string }).preview;
    expect(text).toContain("Not measured: its feed-cost.json measured another release");
    expect(text).toContain("bug_report");
    expect(ran.feed).toBe(0);
  }, 60_000);
});
