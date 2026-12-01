// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — what international-site derives from changes of the
 * site is the same before and after its move onto the draft feed.
 *
 * The plugin keeps three kinds of derived state: which language versions
 * are out of date (`page_variants.translation_status`, with the
 * fingerprint a version was made from), which translations of shared
 * content are (`chrome_variants`), and the translations of lists with
 * their statuses (`list_value_translations`, `term_translations`). A
 * scripted series of edits runs on a site in two languages
 * (fixtures/bilingual-site.ts); after each the derived state is taken,
 * with ids replaced by names. The whole series is compared with
 * `international-site-staleness-parity.golden.json`, written by this file
 * while the plugin still followed the change journal with a consumer of
 * its own (`CAELO_WRITE_STALENESS_GOLDEN=1`, at 8b57591a9).
 *
 * The series covers what the consumer distinguishes: a source page's own
 * copy and title, a source that gains its first meta description while
 * the version has one of its own (not out of date), a later edit of that
 * description (out of date), shared content that many pages show, a module
 * default in the layout, a shared list's entries renamed, removed and
 * added, a language version written, a deleted source, and an edit in a
 * chat, which counts when its Stage lands it and not before.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { stageChatSessions } from "../stage/stage-chats.js";
import {
  type BilingualSite,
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
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tsp" };
const PFX = "tsp";
const GOLDEN = join(import.meta.dir, "international-site-staleness-parity.golden.json");
const WRITE = process.env.CAELO_WRITE_STALENESS_GOLDEN === "1";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let site: BilingualSite;
let pluginId = "";
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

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

async function ok<T>(op: string, input: unknown, ctx: ExecutionContext = HUMAN): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function plugin<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName} failed: ${r.error.message}`);
  return r.value as T;
}

/** Everything a change makes the plugin derive, until nothing is left to deliver. */
async function settle(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    const reports = await drainChangeConsumers({ adapter, registry });
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    if (reports.every((r) => !r.more && !r.rebuilding)) return;
  }
  throw new Error("the plugin's changes did not settle in 20 drains");
}

type Row = Record<string, unknown>;

/** The plugin's derived state, ids replaced by names, in a stable order. */
async function derived(): Promise<Record<string, string[]>> {
  const names = new Map<string, string>();
  const read = await sqlSystem(async (tx) => {
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pluginId}', true)`);
    const pages = (await tx.unsafe(
      `SELECT id::text AS id, slug FROM pages WHERE slug LIKE '${PFX}-%'`,
    )) as { id: string; slug: string }[];
    const instances = (await tx.unsafe(
      `SELECT ci.id::text AS id, m.slug || '@' || COALESCE(min(p.slug), 'shared') AS name
         FROM content_instances ci JOIN modules m ON m.id = ci.module_id
         LEFT JOIN page_modules pm ON pm.content_instance_id = ci.id
         LEFT JOIN pages p ON p.id = pm.page_id
        WHERE m.slug LIKE '${PFX}-%' GROUP BY ci.id, m.slug`,
    )) as { id: string; name: string }[];
    return {
      pages,
      instances,
      variants: (await tx.unsafe(
        `SELECT page_id::text AS page_id, locale_code, translation_status,
                CASE WHEN source_hash IS NULL THEN 'none'
                     WHEN source_hash LIKE 'backfill:%' THEN 'backfilled' ELSE 'exact' END AS hash
           FROM plugin_international_site.page_variants`,
      )) as Row[],
      chrome: (await tx.unsafe(
        `SELECT target_key, locale_code, mode, translation_status
           FROM plugin_international_site.chrome_variants`,
      )) as Row[],
      values: (await tx.unsafe(
        `SELECT locale_code, address, target, value, status, orphaned_at IS NOT NULL AS orphaned
           FROM plugin_international_site.list_value_translations`,
      )) as Row[],
      terms: (await tx.unsafe(
        `SELECT locale_code, list_id::text AS list_id, item_id::text AS item_id, name, status,
                orphaned_at IS NOT NULL AS orphaned
           FROM plugin_international_site.term_translations`,
      )) as Row[],
    };
  });
  for (const p of read.pages) names.set(p.id, `<page ${p.slug}>`);
  for (const i of read.instances) names.set(i.id, `<content ${i.name}>`);
  names.set(site.menuListId, "<list menu>");
  names.set(site.layoutId, "<layout>");
  for (const [name, id] of Object.entries(site.modules)) names.set(id, `<module ${name}>`);
  const named = (rows: readonly Row[]) =>
    rows
      .map((r) =>
        JSON.stringify(r).replace(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
          // The fixture's list entries have fixed ids; anything else unnamed is a bug here.
          (id) => names.get(id) ?? (id.startsWith("00000000-0000-4000-9000-") ? id : "<unnamed>"),
        ),
      )
      .sort();
  return {
    pageVersions: named(read.variants),
    sharedContent: named(read.chrome),
    listValues: named(read.values),
    terms: named(read.terms),
  };
}

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-tsp-"));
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
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  } as Parameters<typeof bootstrap>[0]);
  expect(r.failed).toEqual([]);
  site = await seedBilingualSite({ adminUrl: ADMIN_URL as string, adapter, registry }, PFX, 12, 4);
  await syncPluginHost(true);
  const [row] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`) as {
        id: string;
      }[],
  );
  pluginId = row?.id as string;
  await settle();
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

describe("what international-site derives from a series of edits (#1843)", () => {
  it("is what its change consumer derived before the move onto the draft feed", async () => {
    const steps: Record<string, Record<string, string[]>> = {};
    const step = async (name: string, edit: () => Promise<unknown>) => {
      await edit();
      await settle();
      steps[name] = await derived();
    };
    const pair = (n: number) => site.pairs[n] as (typeof site.pairs)[number];
    const loner = (n: number) => site.loners[n] as (typeof site.loners)[number];
    const E = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;

    await step("the site as seeded", async () => undefined);

    await step("a source page's own copy", () =>
      ok("content_instances.set_values", {
        id: pair(2).enBody,
        values: { body: "<p>Paragraph one, rewritten: our platform is now faster.</p>" },
      }),
    );

    await step("a source page's title", () =>
      ok("pages.update", { pageId: pair(3).en, title: "Product page 3, renamed" }),
    );

    // A page that has no meta description becomes the source of a version
    // that has one of its own; then the source gets its first one.
    await step("a page linked as the version of a source without a meta description", async () => {
      await ok("pages_seo.set_many", { items: [{ pageId: loner(0).id, metaDescription: "" }] });
      await ok("pages_seo.set_many", {
        items: [{ pageId: loner(1).id, metaDescription: "Eine eigene Beschreibung." }],
      });
      await plugin("link_page_variants", {
        groupPageId: loner(0).id,
        pageId: loner(1).id,
        localeCode: "de",
      });
    });
    await step("that source's first meta description", () =>
      ok("pages_seo.set_many", {
        items: [{ pageId: loner(0).id, metaDescription: "A first description of the notes." }],
      }),
    );
    await step("a later edit of that meta description", () =>
      ok("pages_seo.set_many", {
        items: [{ pageId: loner(0).id, metaDescription: "A second description of the notes." }],
      }),
    );

    await step("the shared call to action many pages show", () =>
      ok("content_instances.set_values", {
        id: site.cta.en,
        values: { title: "Talk to our team this week" },
      }),
    );

    await step("the header's tagline, a module default in the layout", () =>
      ok("modules.update", {
        moduleId: site.modules.header,
        fields: [
          { name: "tagline", kind: "text", label: "Tagline", default: "Answers for all teams" },
          {
            name: "menu",
            kind: "list",
            listType: `${PFX}-nav`,
            bind: "shared",
            list: `caelo:list/${site.menuListId}`,
            label: "Menu",
          },
        ],
      }),
    );

    await step("menu entries renamed, removed and added", () =>
      ok("lists.upsert_many", {
        lists: [
          {
            slug: `${PFX}-menu`,
            name: "Main menu",
            purpose: "Test menu",
            type: `${PFX}-nav`,
            items: [
              // Entry 1 renamed, entry 2 removed, the others kept, one added.
              ...site.pairs.slice(1, 9).flatMap((p, i) =>
                i === 1
                  ? []
                  : [
                      {
                        id: E(i + 1),
                        node: "entry",
                        values: {
                          label: i === 0 ? "Product one" : `Product ${i + 1}`,
                          link: { href: `caelo:page/${p.en}` },
                        },
                      },
                    ],
              ),
              {
                id: E(50),
                node: "entry",
                values: { label: "Pricing", link: { href: `caelo:page/${pair(10).en}` } },
              },
            ],
          },
        ],
      }),
    );

    await step("a page linked as another page's language version", () =>
      plugin("link_page_variants", {
        groupPageId: loner(2).id,
        pageId: loner(3).id,
        localeCode: "de",
      }),
    );

    await step("a source page deleted", () =>
      ok("pages.delete_many", { deletions: [{ pageId: pair(5).en }] }),
    );

    // An edit in a chat is no change of the site until its Stage lands it.
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      title: `${PFX} edit in a chat`,
    });
    await step("a source page's copy edited in a chat, not staged", () =>
      ok(
        "content_instances.set_values",
        { id: pair(6).enBody, values: { body: "<p>Rewritten in a chat.</p>" } },
        { ...HUMAN, chatBranchId: chat.chatBranchId, chatTaskId: chat.chatSessionId },
      ),
    );
    expect(steps["a source page's copy edited in a chat, not staged"]).toEqual(
      steps["a source page deleted"] as Record<string, string[]>,
    );
    await step("that chat staged", async () => {
      const staged = await stageChatSessions({ registry, adapter }, HUMAN, [chat.chatSessionId]);
      if (!staged.ok) throw new Error(JSON.stringify(staged.error));
    });

    if (WRITE) await Bun.write(GOLDEN, `${JSON.stringify(steps, null, 2)}\n`);
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as typeof steps;
    for (const name of Object.keys({ ...golden, ...steps }))
      expect({ step: name, state: steps[name] }).toEqual({ step: name, state: golden[name] });

    // The series reaches every distinction it is meant to pin.
    const versionsAt = (name: string) => (steps[name]?.pageVersions ?? []).join("\n");
    const stale = (name: string) => versionsAt(name).split("needs_update").length - 1;
    expect(stale("a source page's own copy")).toBe(stale("the site as seeded") + 1);
    expect(stale("that source's first meta description")).toBe(
      stale("a page linked as the version of a source without a meta description"),
    );
    expect(stale("a later edit of that meta description")).toBe(
      stale("that source's first meta description") + 1,
    );
    expect(stale("the shared call to action many pages show")).toBeGreaterThan(
      stale("a later edit of that meta description") + 1,
    );
    expect(stale("that chat staged")).toBe(stale("a source page deleted") + 1);
    expect(JSON.stringify(steps)).not.toContain("<unnamed>");
  }, 900_000);
});
