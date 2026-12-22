// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1926 — the reference check kept per page, with a plugin whose
 * data it reads (international-site: each page's language and group, and a
 * language's own chrome as link locations).
 *
 * - Two plugin values that link the same missing page keep a place each: a
 *   language's own chrome (checked on that language's pages, blocking) and
 *   a value of no language (orphaned chrome, checked apart from the pages).
 *   Their places used to be keyed by their index in differently filtered
 *   lists, so both could be `plugin:international-site:0`.
 * - A language version restored reaches the pages that found it missing:
 *   a sibling lookup reads the group, which a page change now reaches.
 * - A plugin write that moves nothing the check reads checks no page again.
 *
 * Each check equals the check of the whole site (`buildReferenceGate`).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { buildReferenceGate, checkReferences } from "../ops/content/link-integrity.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1926p",
};
const PFX = `t1926p-${Date.now().toString(36)}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let stagingTargetId = "";
const restore: (() => Promise<void>)[] = [];
const ids: Record<string, string> = {};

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

/**
 * As the superuser, with every trigger off (`session_replication_role =
 * replica`): a write no journal row records, as a change of a plugin's code
 * or of the host's merge of its answers moves what it answers.
 */
async function unjournaled(fn: (tx: Bun.SQL) => Promise<unknown>): Promise<void> {
  const user = process.env.POSTGRES_USER;
  if (!user) throw new Error("POSTGRES_USER required (see .env.example)");
  const url = new URL(ADMIN_URL as string);
  url.username = user;
  url.password = process.env.POSTGRES_PASSWORD ?? "";
  const sql = new SQL(url.toString(), { max: 1 });
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function sysOp<T>(name: string, args: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, args);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function intl<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

const menuEntry = (n: number, label: string, href: string) => ({
  id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
  node: "link",
  values: { label, link: { href } },
});

async function dropIntl(): Promise<void> {
  for (const url of [ADMIN_URL, PUBLIC_URL]) {
    const db = new SQL(url as string);
    try {
      await db.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    } finally {
      await db.end();
    }
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropIntl();
  restore.push(await pinSiteBaseUrl(ADMIN_URL, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL, "de"));
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  const [staging] = (await sqlSystem(
    (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`,
  )) as { id: string }[];
  stagingTargetId = staging?.id as string;

  const { layoutId } = await sysOp<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: `${PFX} layout`,
    html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot><caelo-slot name="footer"></caelo-slot><caelo-slot name="aside"></caelo-slot></body>',
    css: "",
    blocks: [
      { name: "header", displayName: "Header", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
      { name: "footer", displayName: "Footer", position: 2 },
      { name: "aside", displayName: "Aside", position: 3 },
    ],
  });
  ids.layout = layoutId;
  const { templateId } = await sysOp<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId,
  });
  await sysOp("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const page = async (name: string) =>
    (
      await sysOp<{ pageId: string }>("pages.create", {
        slug: `${PFX}-${name}`,
        title: name,
        templateId,
        status: "published",
      })
    ).pageId;
  ids.home = await page("start");
  ids.versioned = await page("versioned");
  ids.gone = await page("gone");
  ids.goneLater = await page("gone-later");
  const { moduleId } = await sysOp<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-menu`,
    displayName: `${PFX} menu`,
    html: '<header><nav>{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav></header>',
    css: "",
    js: "",
    fields: [
      {
        name: "menu",
        kind: "list",
        listType: "links",
        label: "Main menu",
        default: [menuEntry(1, "Start", `/${PFX}-start`)],
      },
    ],
  });
  ids.menu = moduleId;
  await sysOp("layout_modules.set", { layoutId, blockName: "header", moduleIds: [moduleId] });
  await intl("set_locales", {
    locales: [
      { code: "de", displayName: "Deutsch", urlStrategy: "none", isDefault: true },
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  ids.enHome = (
    await intl<{ pageId: string }>("create_variant", {
      sourcePageId: ids.home,
      localeCode: "en",
      slug: `${PFX}-start`,
    })
  ).pageId;
  ids.enVersioned = (
    await intl<{ pageId: string }>("create_variant", {
      sourcePageId: ids.versioned,
      localeCode: "en",
      slug: `${PFX}-versioned`,
    })
  ).pageId;
  for (const id of [ids.enHome, ids.enVersioned]) {
    await sysOp("pages.set_status", { pageId: id, status: "published" });
  }
  // The English header's own items: the page that goes, and the versioned
  // page (its English version is what an English page links).
  await intl("set_chrome_variants", {
    variants: [
      {
        targetKey: `layout:${layoutId}:header:0`,
        localeCode: "en",
        values: {
          menu: [
            menuEntry(1, "Gone", `caelo:page/${ids.gone}`),
            menuEntry(2, "Versioned", `caelo:page/${ids.versioned}`),
          ],
        },
      },
    ],
  });
  // An orphaned value of no language that links the same page: the English
  // footer's own module, whose slot the layout no longer has (checked apart
  // from the pages).
  const footer = await sysOp<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-footer`,
    displayName: `${PFX} footer`,
    html: '<footer>{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</footer>',
    css: "",
    js: "",
    fields: [{ name: "menu", kind: "list", listType: "links", label: "Footer links" }],
  });
  await sysOp("layout_modules.set", {
    layoutId,
    blockName: "footer",
    moduleIds: [footer.moduleId],
  });
  await intl("set_chrome_variants", {
    variants: [
      {
        targetKey: `layout:${layoutId}:footer:0`,
        localeCode: "en",
        moduleId: footer.moduleId,
        values: { menu: [menuEntry(1, "Gone", `caelo:page/${ids.gone}`)] },
      },
    ],
  });
  await sysOp("layout_modules.set", { layoutId, blockName: "footer", moduleIds: [] });
  // The English aside shows a module of its own; another one links a page
  // that will go (review of #1926: switching to it changes no value).
  const aside = async (name: string, html: string) =>
    (
      await sysOp<{ moduleId: string }>("modules.create", {
        slug: `${PFX}-${name}`,
        displayName: `${PFX} ${name}`,
        html,
        css: "",
        js: "",
        fields: [],
      })
    ).moduleId;
  ids.asideBase = await aside("aside", "<aside>Base</aside>");
  ids.asideOne = await aside("aside-one", "<aside>One</aside>");
  ids.asideTwo = await aside(
    "aside-two",
    `<aside><a href="caelo:page/${ids.goneLater}">Later</a></aside>`,
  );
  await sysOp("layout_modules.set", { layoutId, blockName: "aside", moduleIds: [ids.asideBase] });
  await intl("set_chrome_variants", {
    variants: [
      {
        targetKey: `layout:${layoutId}:aside:0`,
        localeCode: "en",
        moduleId: ids.asideOne,
        values: {},
      },
    ],
  });
  const [plugin] = (await sqlSystem(
    (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`,
  )) as { id: string }[];
  ids.plugin = plugin?.id as string;
}, 120_000);

afterAll(async () => {
  resetPluginHost();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM stage_reference_pages WHERE target_id = ${stagingTargetId}::uuid`;
    await tx`DELETE FROM stage_reference_own_keys WHERE target_id = ${stagingTargetId}::uuid`;
    await tx`DELETE FROM stage_reference_group_keys WHERE target_id = ${stagingTargetId}::uuid`;
    await tx`DELETE FROM stage_reference_key_groups WHERE target_id = ${stagingTargetId}::uuid`;
    await tx`DELETE FROM stage_reference_state WHERE target_id = ${stagingTargetId}::uuid`;
  });
  await dropIntl();
  for (const undo of restore.reverse()) await undo();
  await adapter.close();
});

interface Checked {
  readonly record: unknown;
  readonly everyPage: string | null;
  readonly checked: number;
}

/** Check as a Stage does after its drain, and clear the keys it planned from. */
async function check(force: string | null = null): Promise<Checked> {
  const { mark } = await sysOp<{ mark: string | null }>("stage_build.drain_changes", {
    targetId: stagingTargetId,
  });
  const runId = crypto.randomUUID();
  await sqlSystem(
    (tx) => tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               VALUES (${runId}::uuid, ${stagingTargetId}::uuid, ${SYSTEM_ACTOR_ID}::uuid,
                       'succeeded', clock_timestamp())`,
  );
  const r = await sysOp<{ everyPage: string | null; checked: number }>("links.stage_references", {
    targetId: stagingTargetId,
    runId,
    keysThrough: mark,
    force,
  });
  const [row] = (await sqlSystem(
    (tx) => tx`SELECT reference_check FROM deploy_runs WHERE id = ${runId}::uuid`,
  )) as { reference_check: unknown }[];
  if (mark !== null)
    await sqlSystem(
      (tx) => tx`DELETE FROM stage_changed_keys
                 WHERE target_id = ${stagingTargetId}::uuid AND last_seq <= ${mark}::bigint`,
    );
  return { record: row?.reference_check ?? null, everyPage: r.everyPage, checked: r.checked };
}

/** The check of every page, as the whole-site scan records it. */
async function wholeSite(): Promise<unknown> {
  return adapter.withAdminTransaction(SYS, async (tx) => {
    const gate = await buildReferenceGate(tx, "staging");
    if (!gate.ok) throw new Error(gate.message);
    return gate.audit;
  });
}

describe("review of #1926 — the kept reference check with a plugin it reads", () => {
  it("the first check checks every page, as the whole site does", async () => {
    await sqlSystem(
      (tx) => tx`DELETE FROM stage_reference_state WHERE target_id = ${stagingTargetId}::uuid`,
    );
    const first = await check();
    expect(first.everyPage).not.toBeNull();
    expect(first.record).toEqual(await wholeSite());
  }, 120_000);

  it("a value of no language and a language's own value linking one deleted page keep a place each", async () => {
    await check();
    await sysOp("pages.delete", { pageId: ids.gone });
    const c = await check();
    expect(c.record).toEqual(await wholeSite());
    // The language's own header blocks on its pages (a shared place made it
    // a value of no language, which does not block)…
    expect(JSON.stringify(c.record)).toContain("en version of");
    // …and the orphaned value is a finding of its own.
    const all = await adapter.withAdminTransaction(SYS, (tx) =>
      checkReferences(tx, { branchId: null, env: "production" }),
    );
    const gone = all.filter((i) => i.target.includes(ids.gone as string));
    expect(gone.some((i) => JSON.stringify(i.place).includes("removed shared content"))).toBe(true);
    expect(
      gone.some((i) => i.severity === "block" && JSON.stringify(i.place).includes("en version of")),
    ).toBe(true);
  }, 120_000);

  it("a language version restored: the pages that found it missing are checked again", async () => {
    await check();
    await sqlSystem(
      (tx) => tx`UPDATE pages SET deleted_at = now() WHERE id = ${ids.enVersioned}::uuid`,
    );
    const missing = await check();
    expect(missing.record).toEqual(await wholeSite());
    expect(JSON.stringify(missing.record)).toContain("variant-missing");
    await sqlSystem(
      (tx) => tx`UPDATE pages SET deleted_at = NULL WHERE id = ${ids.enVersioned}::uuid`,
    );
    const back = await check();
    expect(back.everyPage).toBeNull();
    expect(back.record).toEqual(await wholeSite());
    expect(JSON.stringify(back.record)).not.toContain("variant-missing");
  }, 120_000);

  it("a language's own module switched, with no value changed, is checked again (review of #1926)", async () => {
    await check();
    await sysOp("pages.delete", { pageId: ids.goneLater });
    await check();
    await intl("set_chrome_variants", {
      variants: [
        {
          targetKey: `layout:${ids.layout}:aside:0`,
          localeCode: "en",
          moduleId: ids.asideTwo,
          values: {},
        },
      ],
    });
    const c = await check();
    expect(c.record).toEqual(await wholeSite());
    expect(JSON.stringify(c.record)).toContain(ids.goneLater as string);
  }, 120_000);

  it("link-resolve answers that move without a write the journal records: every face is compared (final look at #1926)", async () => {
    await check();
    const [row] = (await sqlSystem(async (tx) => {
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${ids.plugin}', true)`);
      return tx`SELECT group_id::text AS group_id FROM plugin_international_site.page_variants
                WHERE page_id = ${ids.enVersioned}::uuid`;
    })) as { group_id: string }[];
    const group = row?.group_id as string;
    // The en version leaves its group, and no key records it.
    await unjournaled(
      (tx) => tx`UPDATE plugin_international_site.page_variants SET group_id = gen_random_uuid()
                 WHERE page_id = ${ids.enVersioned}::uuid`,
    );
    const moved = await check();
    expect(moved.everyPage).toBeNull();
    expect(moved.checked).toBeGreaterThan(0);
    expect(moved.record).toEqual(await wholeSite());
    expect(JSON.stringify(moved.record)).toContain("variant-missing");
    await unjournaled(
      (tx) => tx`UPDATE plugin_international_site.page_variants SET group_id = ${group}::uuid
                 WHERE page_id = ${ids.enVersioned}::uuid`,
    );
    const back = await check();
    expect(back.record).toEqual(await wholeSite());
    expect(JSON.stringify(back.record)).not.toContain("variant-missing");
  }, 120_000);

  it("a plugin write that moves nothing the check reads checks no page again", async () => {
    await check();
    await sqlSystem(async (tx) => {
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${ids.plugin}', true)`);
      await tx`UPDATE plugin_international_site.chrome_variants
               SET translation_status = 'needs_update' WHERE target_key LIKE 'layout:%'`;
    });
    const c = await check();
    expect(c.everyPage).toBeNull();
    expect(c.checked).toBe(0);
    expect(c.record).toEqual(await wholeSite());
  }, 120_000);
});
