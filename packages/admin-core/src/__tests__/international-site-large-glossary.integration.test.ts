// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — a glossary of 20,000 terms does not stop the plugin.
 *
 * The glossary is a run input of international-site's content-feed
 * handler: read once per run and handed to every call. A run's inputs
 * share 256 KB, which holds about 1,300 glossary rows (measured below), so
 * a glossary an editorial team keeps for years would have failed every
 * run. It has its own allowance instead (`runInputs.ownTables:
 * [{ table: "glossary", maxBytes }]`), and the handler looks a page's
 * words up in an index of the terms instead of trying every term on every
 * page.
 *
 * Here, on real Postgres with a real Stage: 20,000 terms, of which the
 * site's German pages break one. The full pass finishes, the finding is
 * there, and the glossary was read once for the whole run.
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
  runContentFeedPasses,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { type ContentFeedArgs, FEED_RUN_INPUT_BYTES } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import {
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
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tlg" };
const PFX = "tlg";
const TERMS = 20_000;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};
const feedCalls: ContentFeedArgs[] = [];
let glossaryReads = 0;

/** international-site with its feed calls kept. */
const watched = {
  ...intlPlugin,
  operations: {
    ...intlPlugin.operations,
    content_feed: async (ctx: unknown, args: unknown) => {
      feedCalls.push(args as ContentFeedArgs);
      return (intlPlugin.operations.content_feed as (c: unknown, a: unknown) => unknown)(ctx, args);
    },
  },
} as typeof intlPlugin;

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

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-tlg-"));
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
  const runOperation = adapter.runOperation.bind(adapter);
  adapter.runOperation = ((o, ctx, input) => {
    if (o.name === "plugin_storage.read_all" && (input as { table?: string }).table === "glossary")
      glossaryReads++;
    return runOperation(o, ctx, input);
  }) as typeof adapter.runOperation;
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: watched }],
  } as Parameters<typeof bootstrap>[0]);
  expect(r.failed).toEqual([]);
  await seedBilingualSite({ adminUrl: ADMIN_URL as string, adapter, registry }, PFX, 6, 1);
  // 20,000 terms no page uses, beside the fixture's two (the German chrome
  // breaks "team").
  await sqlSystem(async (tx) => {
    const [plugin] = (await tx`SELECT id::text AS id FROM plugins
                               WHERE slug = 'international-site'`) as { id: string }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
    await tx.unsafe(
      `INSERT INTO plugin_international_site.glossary (term, locale_code, translation, context)
       SELECT 'glossary term ' || i, 'de', 'Glossarbegriff ' || i, NULL
       FROM generate_series(1, ${TERMS}) i`,
    );
  });
  await syncPluginHost(true);
  const reports = await drainChangeConsumers({ adapter, registry });
  for (const report of reports) if (report.error) throw new Error(report.error);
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

describe("international-site with a glossary of 20,000 terms (#1843)", () => {
  it("the full pass finishes, finds the broken term, and reads the glossary once", async () => {
    const staged = await execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "staging",
      repoRoot: root,
    });
    expect(staged.ok).toBe(true);
    glossaryReads = 0;
    feedCalls.length = 0;
    const started = performance.now();
    const slice = await runContentFeedPasses({ deadline: Date.now() + 300_000 });
    const ms = performance.now() - started;
    expect(slice.failed).toEqual({});
    expect(slice.finished).toContain("international-site");

    const glossary = feedCalls[0]?.run.ownTables.glossary ?? [];
    expect(glossary).toHaveLength(TERMS + 2);
    const bytes = Buffer.byteLength(JSON.stringify(glossary));
    const perRow = bytes / glossary.length;
    // What the limit the run's inputs share would have held.
    console.log(
      `[large glossary] ${glossary.length} terms take ${bytes} bytes (${Math.round(perRow)} per term): ${FEED_RUN_INPUT_BYTES} bytes hold ${Math.floor(FEED_RUN_INPUT_BYTES / perRow)} terms; the pass over 13 pages took ${Math.round(ms)} ms in ${feedCalls.length} calls`,
    );
    expect(bytes).toBeGreaterThan(10 * FEED_RUN_INPUT_BYTES);
    // Once for the run, however many calls it made.
    expect(glossaryReads).toBe(1);
    expect(feedCalls.length).toBeGreaterThan(1);

    const found = (await sqlSystem(
      async (tx) => tx`
        SELECT f.findings FROM plugin_feed_findings f JOIN plugins p ON p.id = f.plugin_id
        WHERE p.slug = 'international-site'`,
    )) as { findings: { rule: string; message: string }[] }[];
    const glossaryFindings = found.flatMap((r) =>
      r.findings.filter((f) => f.rule === "glossary-violation"),
    );
    // Every German page shows the header's "team" where the glossary says "Mannschaft".
    expect(glossaryFindings).toHaveLength(6);
    expect(glossaryFindings[0]?.message).toContain('"team" where the glossary says "Mannschaft"');
  }, 600_000);
});
