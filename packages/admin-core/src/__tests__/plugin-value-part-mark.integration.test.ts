// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1952 — a plugin cannot stop a Stage by forging the marks it
 * cuts its pages at. A Stage with a content-feed subscriber marks each
 * page's body and layout placements with U+0000 marks (shared
 * `page-parts.ts`) and stops, as a Caelo fault, on a mark left in a file it
 * writes. A plugin's list-source value holding U+0000 is the plugin's
 * refusal (`plugin-value-refused:<plugin>.<source>.<field>:nul-character`,
 * a #1604 render failure): the Stage runs on, ships the spot raw and names
 * the plugin.
 */

import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap, resetCollectionStores, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { inProcessJobLauncher } from "../reporting-jobs/in-process.js";
import { setInProcessJobLauncher } from "../reporting-jobs/launcher.js";
import { rawSystemSql } from "./_raw-system-sql.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1952-part-mark",
};
const PFX = "t1952pm";
const SLUG = "t1952-forger";
/** A mark as a Stage writes it, but for the process token, which no plugin knows. */
const FORGED = "\u0000caelo:part:00000000-0000-0000-0000-000000000000:cut\u0000";

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

/** A list source whose label carries a forged mark, and a feed subscriber (so the Stage marks its pages). */
const forger = definePlugin({
  slug: SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["page_output", "list_sources"],
  capabilityReasons: { list_sources: "Offer test items to modules" },
  listSources: [
    {
      name: "t1952_items",
      label: "Items",
      description: "Items whose label forges a part mark.",
      node: { label: "Item", fields: [{ name: "label", label: "Label", type: "text" }] },
    },
  ],
  listSourcesOperation: "items",
  contentFeed: {
    operation: "feed",
    subscriptions: [{ name: "pages", feed: "stage", items: "pages", details: ["output"] }],
  },
  operations: {
    items: async (_ctx: unknown, args: unknown) => ({
      sources: Object.fromEntries(
        (args as { pageIds: string[] }).pageIds.map((id) => [
          id,
          {
            t1952_items: [
              { id: "a", values: { label: `Plain ${FORGED} label` } },
              { id: "b", values: { label: "Safe" } },
            ],
          },
        ]),
      ),
    }),
    feed: async () => ({}),
  },
});

async function call<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

const wipe = () =>
  rawSystemSql(async (tx) => {
    await tx.unsafe(
      `DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(
      `DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(`DELETE FROM modules WHERE slug LIKE '%${PFX}%'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(`DELETE FROM layouts WHERE slug LIKE '${PFX}-%'`);
  });

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registerAdminOps(registry);
  await wipe();
  restore.push(await pinSiteBaseUrl(ADMIN_URL, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-t1952-part-mark-"));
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
  setDeployBridge({ registry, adapter });
  setInProcessJobLauncher((kind) => inProcessJobLauncher({ adapter, registry }, kind));
  await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: forger }],
  });
}, 120_000);

afterAll(async () => {
  resetPluginHost();
  await wipe();
  for (const r of restore.reverse()) await r();
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setInProcessJobLauncher(null);
  await adapter.close();
  await rm(root, { recursive: true, force: true });
});

it("a plugin value forging a part mark is the plugin's refusal: the Stage runs on and names it", async () => {
  const { layoutId } = await call<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: "Part mark layout",
    html: '<!doctype html><html><head><title>L</title></head><body><caelo-slot name="content"></caelo-slot></body></html>',
    css: "",
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const { templateId } = await call<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "Part mark",
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId,
  });
  await call("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const { pageId } = await call<{ pageId: string }>("pages.build_page", {
    page: { slug: `${PFX}-home`, title: "Home", templateId, pageType: "home" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Items`,
        description: "Lists the forger plugin's items.",
        kind: "content",
        html: '<ul class="forged">{{#t1952_items}}<li>{{label}}</li>{{/t1952_items}}</ul>',
        fields: [],
        content: { source: "inline", values: {} },
      },
    ],
  });
  await call("pages.update", { pageId, status: "published" });
  await call("pages.set_home_page", { pageId });
  await call("pages_seo.autofill", { pageId, metaDescription: "The forger's items." });

  const staged = await call<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: root,
  });
  // The plugin's fault, named for it (a render failure Publish live refuses).
  expect(JSON.stringify(staged)).toContain(
    `plugin-value-refused:${SLUG}.t1952_items.label:nul-character`,
  );
  const all = await readdir(root, { recursive: true });
  const files = all.filter((f) => f.includes(staged.runId) && f.endsWith(".html"));
  if (files.length === 0)
    throw new Error(`no built page of ${staged.runId}: ${all.slice(0, 40).join(", ")}`);
  let page = "";
  for (const f of files) {
    const html = await readFile(join(root, f), "utf8");
    expect(html).not.toContain("\u0000");
    if (html.includes('class="forged"')) page = html;
  }
  // The refused spot ships raw; the other item renders.
  expect(page).toContain("<li>{{label}}</li><li>Safe</li>");
}, 180_000);
