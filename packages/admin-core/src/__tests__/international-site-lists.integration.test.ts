// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1107 part G (#1114) — international-site translates LISTS by
 * value address, end to end against a real Postgres, the real plugin host
 * and a scripted AI: every row of the change-handling table (plugin
 * README "Lists"), the visibility tool, answers by address, the
 * vocabulary slug rule, the Stage-audit findings, and — with the plugin
 * not running — no variants: the stored values render.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  drainChangeConsumers,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1114i",
};
const PFX = "t1114i";
const TYPE = `${PFX}-nav`;
const VOCAB_TYPE = `${PFX}-tags`;
const E = (n: number) => `00000000-0000-4000-9000-0000000114${String(n).padStart(2, "0")}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let restoreBase: (() => Promise<void>) | null = null;
let restoreLang: (() => Promise<void>) | null = null;
const ids = { list: "", vocab: "", en: "", de: "", about: "", target: "", nav: "" };
/** #1269 — the core and store reads while recording (null = not recording). */
let opReads: { name: string; input: unknown }[] | null = null;

/** Scripted translator: "DE:<source>" for every offered path (see international-site-chrome). */
type Schema = {
  properties: {
    targets: {
      items: {
        anyOf: Array<{
          properties: { target: { enum: string[] }; strings: { required: string[] } };
        }>;
      };
    };
  };
};
const scriptedProvider = {
  // #1653 — the host reserves the call on this model before it runs.
  resolve: async () => ({ provider: "anthropic", model: "scripted-model" }),
  complete: async () => {
    throw new Error("translations use generateObject");
  },
  generateObject: async (opts: {
    messages: ReadonlyArray<{ content: string }>;
    jsonSchema: Record<string, unknown>;
  }) => {
    const user = opts.messages[0]?.content ?? "";
    const source = new Map<string, string>();
    for (const section of user.split("### Target ").slice(1)) {
      const id = section.slice(0, section.indexOf(" "));
      for (const m of section.matchAll(/([^\n]+):\n```\n([\s\S]*?)\n```/g)) {
        if (m[1] && m[2] !== undefined) source.set(`${id}|${m[1]}`, m[2]);
      }
    }
    const targets = (opts.jsonSchema as Schema).properties.targets.items.anyOf.map((v) => {
      const id = v.properties.target.enum[0] ?? "";
      const strings: Record<string, string> = {};
      for (const path of v.properties.strings.required) {
        // Slugs stay slugs: a unique, url-safe answer per entry.
        const text = source.get(`${id}|${path}`) ?? "";
        strings[path] = path.endsWith("/slug") ? `de-${text}` : `DE:${text}`;
      }
      return { target: id, strings };
    });
    return { object: { targets }, inputTokens: 1, outputTokens: 1 };
  },
};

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

async function cleanup(): Promise<void> {
  resetPluginHost();
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    await tx.unsafe(
      "DELETE FROM plugin_event_cursors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    await tx.unsafe(`DELETE FROM redirects WHERE from_path LIKE '%${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM modules WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM list_snapshots WHERE list_id IN (SELECT id FROM lists WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM lists WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM list_type_snapshots WHERE list_type_id IN (SELECT id FROM list_types WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM list_types WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM deploy_runs WHERE target_id IN (SELECT id FROM deploy_targets WHERE name LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM deploy_targets WHERE name LIKE '${PFX}-%'`);
  });
}

async function sysOp<T>(name: string, args: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, args);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function op<T>(operationName: string, args: unknown = {}): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function opError(operationName: string, args: unknown): Promise<string> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (r.ok) throw new Error(`${operationName} unexpectedly succeeded`);
  return r.error.message;
}

/** The labels a page's menu shows, in order. */
async function menu(pageId: string): Promise<string[]> {
  const r = await sysOp<{ html: string }>("pages.render_preview", { pageId });
  const nav = /<nav class="t1114i"[^>]*>([\s\S]*?)<\/nav>/.exec(r.html)?.[1] ?? "";
  return [...nav.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1] ?? "");
}

/** The stored rows of one table, by address-ish key. */
async function rows(table: string): Promise<Record<string, unknown>[]> {
  return (await sqlSystem(async (tx) => {
    // The plugin's schema is FORCE RLS-scoped to the plugin's id.
    await tx`SELECT set_config('caelo.plugin_id', (SELECT id::text FROM plugins WHERE slug = 'international-site'), true)`;
    // Deleted rows stay as tombstones (branch-aware storage, #508).
    return tx.unsafe(
      `SELECT * FROM plugin_international_site.${table} WHERE caelo_deleted_at IS NULL ORDER BY created_at`,
    );
  })) as unknown as Record<string, unknown>[];
}

/**
 * What an instance woken by the change journal does (#1267): run the
 * plugin's draft feed (#1843) to the end of the journal, and a full pass a
 * change asked for to its end.
 */
async function tick(): Promise<void> {
  for (let round = 0; round < 40; round++) {
    const reports = await drainChangeConsumers({ adapter, registry });
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    if (reports.every((r) => !r.more && !r.rebuilding)) return;
  }
  throw new Error("the draft feed did not settle in 40 drains");
}

async function patch(patches: unknown[]): Promise<void> {
  await sysOp("lists.patch_items_many", { lists: [{ slug: `${PFX}-menu`, patches }] });
}

const labelAddr = (n: number) => `list/${ids.list}/item/${E(n)}/label`;

function navType(noteTranslate: boolean) {
  return {
    slug: TYPE,
    name: "Nav",
    purpose: "Test navigation",
    role: "navigation" as const,
    root: { allow: ["entry"] },
    nodes: {
      entry: {
        label: "Entry",
        fields: [
          { name: "label", label: "Label", type: "text" as const, required: true },
          {
            name: "note",
            label: "Note",
            type: "text" as const,
            ext: { "international-site": { translate: noteTranslate } },
          },
          { name: "link", label: "Link", type: "link" as const },
        ],
      },
    },
  };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const runOperation = adapter.runOperation.bind(adapter);
  adapter.runOperation = ((o, ctx, input) => {
    opReads?.push({ name: o.name, input });
    return runOperation(o, ctx, input);
  }) as typeof adapter.runOperation;
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
  restoreLang = await pinSiteLanguage(ADMIN_URL as string, "en");
  const report = await bootstrap({
    infra: { adapter, registry, aiProvider: scriptedProvider },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await op("set_locales", {
    locales: [
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: true },
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
    ],
  });

  await sysOp("list_types.upsert_many", {
    listTypes: [
      navType(false),
      {
        slug: VOCAB_TYPE,
        name: "Tags",
        purpose: "Test tags",
        role: "vocabulary",
        root: { allow: ["tag"] },
        nodes: {
          tag: {
            label: "Tag",
            fields: [
              { name: "name", label: "Name", type: "text", required: true },
              { name: "slug", label: "Slug", type: "text", required: true },
              { name: "landing_page", label: "Overview page", type: "link" },
            ],
          },
        },
      },
    ],
  });

  // Pages: pricing (with a German version), about (English only).
  await sqlSystem(async (tx) => {
    const tpl = (await tx`
      INSERT INTO templates (slug, display_name, html, layout_id)
      VALUES (${`${PFX}-tpl`}, 'T', '<body><caelo-slot name="content">_</caelo-slot></body>',
              (SELECT id FROM layouts WHERE slug = 'site-default'))
      RETURNING id::text AS id`) as unknown as { id: string }[];
    const templateId = tpl[0]?.id ?? "";
    await adoptTemplateIntoHomePageType(tx, templateId);
    await tx`INSERT INTO template_blocks (template_id, name, display_name, position)
             VALUES (${templateId}::uuid, 'content', 'Content', 0)`;
    for (const slug of ["pricing", "about"]) {
      const p = (await tx`
        INSERT INTO pages (slug, short_title, title, template_id, status, page_type_confirmed)
        VALUES (${`${PFX}-${slug}`}, ${slug}, ${slug}, ${templateId}::uuid, 'published', true)
        RETURNING id::text AS id`) as unknown as { id: string }[];
      if (slug === "pricing") ids.en = p[0]?.id ?? "";
      else ids.about = p[0]?.id ?? "";
    }
  });
  await sysOp("pages.refresh_current_path", { pageId: ids.en });
  await sysOp("pages.refresh_current_path", { pageId: ids.about });

  const lists = await sysOp<{ lists: { id: string; slug: string }[] }>("lists.upsert_many", {
    lists: [
      {
        slug: `${PFX}-menu`,
        name: "Main menu",
        purpose: "Test menu",
        type: TYPE,
        items: [
          {
            id: E(1),
            node: "entry",
            values: { label: "Pricing", note: "SKU-1", link: { href: `caelo:page/${ids.en}` } },
          },
          {
            id: E(2),
            node: "entry",
            values: { label: "About", link: { href: `caelo:page/${ids.about}` } },
          },
          {
            id: E(3),
            node: "entry",
            values: { label: "Status", link: { href: "https://status.example.org/" } },
          },
        ],
      },
      {
        slug: `${PFX}-tags`,
        name: "Tags",
        purpose: "Test tags",
        type: VOCAB_TYPE,
        items: [
          { id: E(11), node: "tag", values: { name: "News", slug: "news" } },
          { id: E(12), node: "tag", values: { name: "Tips", slug: "tips" } },
        ],
      },
    ],
  });
  ids.list = lists.lists.find((l) => l.slug === `${PFX}-menu`)?.id ?? "";
  ids.vocab = lists.lists.find((l) => l.slug === `${PFX}-tags`)?.id ?? "";

  await sqlSystem(async (tx) => {
    const fields = JSON.stringify([
      {
        name: "menu",
        kind: "list",
        listType: TYPE,
        bind: "shared",
        list: `caelo:list/${ids.list}`,
        label: "Menu",
      },
    ]);
    const mod = (await tx`
      INSERT INTO modules (slug, display_name, type, html, fields)
      VALUES (${`${PFX}-nav`}, 'Nav', ${`${PFX}-nav`},
              '<nav class="t1114i"><ul>{{#menu}}<li>{{label}}</li>{{/menu}}</ul></nav>', (${fields}::text)::jsonb)
      RETURNING id::text AS id`) as unknown as { id: string }[];
    ids.nav = mod[0]?.id ?? "";
    const ci = (await tx`
      INSERT INTO content_instances (module_id, "values") VALUES (${mod[0]?.id}::uuid, '{}'::jsonb)
      RETURNING id::text AS id`) as unknown as { id: string }[];
    await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
             VALUES (${ids.en}::uuid, 'content', 0, ${mod[0]?.id}::uuid, ${ci[0]?.id}::uuid, 'unsynced')`;
  });
  const de = await op<{ pageId: string }>("create_variant", {
    sourcePageId: ids.en,
    localeCode: "de",
    slug: `${PFX}-preise`,
  });
  ids.de = de.pageId;
  await sysOp("pages.set_status", { pageId: ids.de, status: "published" });
  await tick();
});

afterAll(async () => {
  await cleanup();
  await restoreBase?.();
  await restoreLang?.();
  await adapter.close();
});

/** The list translations as a reconcile leaves them (ids, timestamps aside). */
async function listState(): Promise<string[]> {
  const state = (row: Record<string, unknown>, key: string) =>
    JSON.stringify([key, row.locale_code, row.status, row.orphaned_at !== null]);
  return [
    ...(await rows("list_value_translations")).map((r) => state(r, String(r.address))),
    ...(await rows("term_translations")).map((r) => state(r, `${r.list_id}/${r.item_id}`)),
  ].sort();
}

/**
 * #1269, #1843 — maintained == full pass: after every tick (which
 * reconciles only what its changes name), a full pass of the draft feed,
 * which reconciles every list and instance, changes nothing.
 */
async function expectNoDrift(): Promise<void> {
  await tick();
  const maintained = await listState();
  const asked = await sqlSystem(
    async (tx) =>
      (await tx`
        UPDATE plugin_draft_feed_states SET pass_requested_at = now()
         WHERE plugin_id = (SELECT id FROM plugins WHERE slug = 'international-site')
        RETURNING 1`) as unknown[],
  );
  expect(asked).toHaveLength(1);
  await tick();
  expect(await listState()).toEqual(maintained);
}

describe("international-site lists — change handling", () => {
  afterEach(expectNoDrift);
  it("added entries are missing and hidden in German until translated; English is untouched", async () => {
    expect(await menu(ids.en)).toEqual(["Pricing", "About", "Status"]);
    expect(await menu(ids.de)).toEqual([]);
    const missing = (await rows("list_value_translations")).filter(
      (r) => r.locale_code === "de" && String(r.address).startsWith(`list/${ids.list}/`),
    );
    expect(missing.map((r) => [r.address, r.status, r.value]).sort()).toEqual(
      [1, 2, 3].map((n) => [labelAddr(n), "missing", null]).sort(),
    );
  });

  it("translate_chrome translates the list texts by address; a link without a German version hides its entry", async () => {
    await op("translate_chrome", { localeCode: "de" });
    // About links a page with no German version: hidden there, a finding.
    expect(await menu(ids.de)).toEqual(["DE:Pricing", "DE:Status"]);
    const status = await op<{ listFindings: { code: string; address: string }[] }>("intl_status");
    expect(status.listFindings).toContainEqual(
      expect.objectContaining({
        code: "list-link-variant-missing",
        address: `list/${ids.list}/item/${E(2)}`,
      }),
    );
    // The Stage audit's whole-site call files the same finding.
    const audit = await op<{ findings: { rule: string; message: string }[] }>("site_audit", {
      pages: [{ pageId: ids.de, path: "/de/x" }],
      runId: crypto.randomUUID(),
      pageUrlStyle: "directory",
    });
    expect(audit.findings.map((f) => f.rule)).toContain("list-link-target-missing");
    // The SKU note is not translated (translate: false): nothing stored for it.
    const all = await rows("list_value_translations");
    expect(all.some((r) => String(r.address).endsWith("/note"))).toBe(false);
  });

  it("the vocabulary's names and slugs are terms, translated together", async () => {
    const terms = (await rows("term_translations")).filter((r) => r.locale_code === "de");
    expect(terms.map((r) => [r.name, r.slug, r.status]).sort()).toEqual([
      ["DE:News", "de-news", "translated"],
      ["DE:Tips", "de-tips", "translated"],
    ]);
  });

  it("a slug already used by another entry in that language is refused", async () => {
    const msg = await opError("apply_translations", {
      items: [
        {
          kind: "addresses",
          localeCode: "de",
          translations: [{ address: `list/${ids.vocab}/item/${E(12)}/slug`, value: "de-news" }],
        },
      ],
    });
    expect(msg).toContain('slug "de-news" is already used');
  });

  it("source changed → needs_update; the old translation stays visible", async () => {
    await patch([{ op: "update", itemId: E(1), values: { label: "Prices" } }]);
    expect(await menu(ids.de)).toEqual(["DE:Pricing", "DE:Status"]);
    await tick();
    const row = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(1) && r.locale_code === "de",
    );
    expect(row?.status).toBe("needs_update");
    const st = await op<{
      lists: { target: string; locales: Record<string, Record<string, number>> }[];
    }>("list_translation_status", { listId: ids.list });
    expect(st.lists[0]?.locales.de).toEqual({ translated: 2, needs_update: 1, missing: 0 });
  });

  it("moved → nothing: the translation follows the entry", async () => {
    await patch([{ op: "move", itemId: E(3), position: 0 }]);
    await tick();
    expect(await menu(ids.de)).toEqual(["DE:Status", "DE:Pricing"]);
    const row = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(3) && r.locale_code === "de",
    );
    expect(row?.status).toBe("translated");
  });

  it("removed → orphaned and kept; an undo restores it", async () => {
    await patch([{ op: "remove", itemId: E(3) }]);
    await tick();
    const gone = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(3) && r.locale_code === "de",
    );
    expect(gone?.status).toBe("orphaned");
    expect(gone?.value).toBe("DE:Status");
    await patch([
      {
        op: "add",
        position: 0,
        item: {
          id: E(3),
          node: "entry",
          values: { label: "Status", link: { href: "https://status.example.org/" } },
        },
      },
    ]);
    await tick();
    const back = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(3) && r.locale_code === "de",
    );
    expect(back?.status).toBe("translated");
    expect(back?.orphaned_at).toBeNull();
    expect(await menu(ids.de)).toEqual(["DE:Status", "DE:Pricing"]);
  });

  it("an orphaned translation is garbage-collected only once the removal is live", async () => {
    await patch([{ op: "remove", itemId: E(3) }]);
    await tick();
    expect((await rows("list_value_translations")).some((r) => r.address === labelAddr(3))).toBe(
      true,
    );
    // A production build that started after the removal succeeded.
    await sqlSystem(async (tx) => {
      const t = (await tx`INSERT INTO deploy_targets (name, env, out_dir)
        VALUES (${`${PFX}-prod`}, 'production', '/tmp/t1114i') RETURNING id::text AS id`) as unknown as {
        id: string;
      }[];
      await tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
        VALUES (${t[0]?.id}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now() + interval '1 second', now() + interval '2 seconds')`;
    });
    // Any live change wakes the worker.
    await patch([{ op: "update", itemId: E(2), values: { label: "About us" } }]);
    await tick();
    expect((await rows("list_value_translations")).some((r) => r.address === labelAddr(3))).toBe(
      false,
    );
  });

  it("translate switched on → missing; off → kept but not applied", async () => {
    await sysOp("list_types.upsert_many", { listTypes: [navType(true)] });
    await tick();
    const note = (await rows("list_value_translations")).find(
      (r) => r.address === `list/${ids.list}/item/${E(1)}/note` && r.locale_code === "de",
    );
    expect(note?.status).toBe("missing");
    // The label is translatable by default; switch it off: the German page
    // shows the stored label, the translation stays stored.
    const off = navType(true);
    const labelField = off.nodes.entry.fields[0] as Record<string, unknown>;
    labelField.ext = { "international-site": { translate: false } };
    await sysOp("list_types.upsert_many", { listTypes: [off] });
    await tick();
    expect(await menu(ids.de)).toEqual(["Prices"]);
    const kept = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(1) && r.locale_code === "de",
    );
    expect(kept?.value).toBe("DE:Pricing");
    expect(kept?.status).toBe("needs_update");
    await sysOp("list_types.upsert_many", { listTypes: [navType(false)] });
  });
});

/** Whether a read input names what it reads (an id list, a page, a cap…). */
function names(input: unknown, keys: readonly string[]): boolean {
  const o = (input ?? {}) as Record<string, unknown>;
  return keys.some((k) => o[k] !== undefined);
}

const TRANSLATION_TABLES = new Set([
  "page_variants",
  "list_value_translations",
  "term_translations",
  "page_prop_translations",
]);

describe("international-site lists — #1269 the draft feed reconciles what a change names", () => {
  afterEach(expectNoDrift);

  it("a list edit reads that list's translations, not every page, instance or variant", async () => {
    opReads = [];
    try {
      await patch([{ op: "update", itemId: E(2), values: { label: "About us", note: "t1269" } }]);
      await tick();
    } finally {
      const reads = opReads;
      opReads = null;
      // The draft feed reads the changed list by id, in its one read of a
      // batch's items (#1998: `content_feed.draft_contents` composes
      // `lists.list` and the other reads in one transaction).
      expect(
        reads.some(
          (r) =>
            r.name === "content_feed.draft_contents" &&
            ((r.input as { ids?: { lists?: string[] } }).ids?.lists ?? []).length > 0,
        ),
      ).toBe(true);
      for (const r of reads) {
        if (r.name === "content_feed.draft_contents") {
          expect(names(r.input, ["ids", "walk"])).toBe(true);
        }
        if (r.name === "pages.list") expect(names(r.input, ["pageIds", "limit"])).toBe(true);
        if (r.name === "content_instances.list") {
          expect(names(r.input, ["ids", "moduleIds"])).toBe(true);
        }
        if (r.name === "pages.list_shared_content") {
          // The layouts' chrome, a run input of the draft feed (#1843).
          expect(names(r.input, ["listInstanceIds", "listPageIds", "layoutOnly"])).toBe(true);
        }
        const read = r.input as { table?: string; filter?: Record<string, unknown> };
        if (r.name === "plugin_storage.list" && TRANSLATION_TABLES.has(read.table ?? "")) {
          const { orderBy, orderDir, limit, afterId, ...filter } = read.filter ?? {};
          expect(Object.keys(filter).length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("an instance's local list: shown in German → missing; unplaced there → kept; deleted → orphaned", async () => {
    const fields = JSON.stringify([
      { name: "items", kind: "list", listType: TYPE, bind: "local", label: "Items" },
    ]);
    const values = JSON.stringify({
      items: [{ id: E(21), node: "entry", values: { label: "Local one" } }],
    });
    const ciId = await sqlSystem(async (tx) => {
      const mod = (await tx`
        INSERT INTO modules (slug, display_name, type, html, fields)
        VALUES (${`${PFX}-local`}, 'Local', ${`${PFX}-local`},
                '<ul>{{#items}}<li>{{label}}</li>{{/items}}</ul>', (${fields}::text)::jsonb)
        RETURNING id::text AS id`) as unknown as { id: string }[];
      const ci = (await tx`
        INSERT INTO content_instances (module_id, "values")
        VALUES (${mod[0]?.id}::uuid, (${values}::text)::jsonb)
        RETURNING id::text AS id`) as unknown as { id: string }[];
      for (const pageId of [ids.en, ids.de]) {
        await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
                 VALUES (${pageId}::uuid, 'content', 5, ${mod[0]?.id}::uuid, ${ci[0]?.id}::uuid, 'synced')`;
      }
      return ci[0]?.id ?? "";
    });
    const address = `instance/${ciId}/items/item/${E(21)}/label`;
    const row = async () =>
      (await rows("list_value_translations")).find(
        (r) => r.address === address && r.locale_code === "de",
      );
    await tick();
    expect((await row())?.status).toBe("missing");
    expect((await row())?.target).toBe(`instance:${ciId}`);
    await expectNoDrift();

    // Removed or restored with its module: orphaned, then back.
    await sqlSystem(
      (tx) =>
        tx`UPDATE modules SET deleted_at = now() WHERE id = (SELECT module_id FROM content_instances WHERE id = ${ciId}::uuid)`,
    );
    await tick();
    expect(await orphanedOrCollected(await row())).toBe(true);
    await expectNoDrift();
    await sqlSystem(
      (tx) =>
        tx`UPDATE modules SET deleted_at = NULL WHERE id = (SELECT module_id FROM content_instances WHERE id = ${ciId}::uuid)`,
    );
    await tick();
    expect((await row())?.status).toBe("missing");
    await expectNoDrift();

    // Off the German page: nothing to translate any more, the row is kept.
    await sqlSystem(
      (tx) =>
        tx`DELETE FROM page_modules WHERE page_id = ${ids.de}::uuid AND content_instance_id = ${ciId}::uuid`,
    );
    await tick();
    expect((await row())?.status).toBe("missing");
    await expectNoDrift();

    // Removed: its rows are orphaned.
    await sqlSystem(
      (tx) => tx`UPDATE content_instances SET deleted_at = now() WHERE id = ${ciId}::uuid`,
    );
    await tick();
    expect(await orphanedOrCollected(await row())).toBe(true);
    // The later tests render these pages: take the placement off again.
    await sqlSystem((tx) => tx`DELETE FROM page_modules WHERE content_instance_id = ${ciId}::uuid`);
  });

  it("#1843 — a list deleted while the plugin did not follow the journal is orphaned by its full pass, as normal delivery orphans it", async () => {
    const list = (slug: string) => ({
      slug,
      name: `Menu ${slug}`,
      purpose: "Test menu",
      type: TYPE,
      items: [{ id: crypto.randomUUID(), node: "entry", values: { label: `Label ${slug}` } }],
    });
    const rowsOf = async (listId: string) =>
      (await rows("list_value_translations"))
        .filter((r) => String(r.target) === `list:${listId}`)
        .map((r) => [r.locale_code, r.status, r.orphaned_at !== null]);
    const created = await sysOp<{ lists: { id: string; slug: string }[] }>("lists.upsert_many", {
      lists: [list(`${PFX}-followed`), list(`${PFX}-unfollowed`)],
    });
    await tick();
    const [followed, unfollowed] = created.lists.map((l) => l.id) as [string, string];
    const fresh = await rowsOf(followed);
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every(([, status]) => status === "missing")).toBe(true);
    expect(await rowsOf(unfollowed)).toEqual(fresh);
    // Normal delivery: the deletion arrives as a change and orphans the rows.
    await sysOp("lists.delete_many", { slugs: [`${PFX}-followed`] });
    await tick();
    const orphaned = await rowsOf(followed);
    expect(orphaned).toHaveLength(fresh.length);
    expect(orphaned.every(([, status, at]) => status === "orphaned" && at === true)).toBe(true);
    // The plugin stops following the journal (its consumer is gone, as after
    // a deactivation or a cursor behind the journal's horizon); the list is
    // deleted meanwhile; the next drain runs the full pass from first sight.
    await sqlSystem(
      (tx) => tx`
        DELETE FROM change_consumers
         WHERE name = 'feed:' || (SELECT id::text FROM plugins WHERE slug = 'international-site')`,
    );
    await sysOp("lists.delete_many", { slugs: [`${PFX}-unfollowed`] });
    await tick();
    // The pass ends where normal delivery ends: the gone list's rows are orphaned.
    expect(await rowsOf(unfollowed)).toEqual(await rowsOf(followed));
  });

  it("a language added gets its rows for every list, without a list change", async () => {
    const locales = [
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: true },
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
    ];
    await op("set_locales", {
      locales: [
        ...locales,
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    await tick();
    const fr = (await rows("list_value_translations")).find(
      (r) => r.address === labelAddr(1) && r.locale_code === "fr",
    );
    expect(fr?.status).toBe("missing");
    await expectNoDrift();
    await op("set_locales", { locales });
  });

  it("collecting orphans re-checks their targets: an entry restored since keeps its translation", async () => {
    const about = {
      id: E(2),
      node: "entry",
      values: { label: "About us", note: "t1269", link: { href: `caelo:page/${ids.about}` } },
    };
    await patch([{ op: "remove", itemId: E(2) }]);
    await tick();
    const before = await valueRow(labelAddr(2));
    expect(await orphanedOrCollected(before)).toBe(true);
    // A production build after the removal, and the entry back — but the
    // batch that restores it is not delivered yet: an unrelated batch
    // reaches the collector first.
    await sqlSystem(async (tx) => {
      const t = (await tx`INSERT INTO deploy_targets (name, env, out_dir)
        VALUES (${`${PFX}-prod2`}, 'production', '/tmp/t1114i') RETURNING id::text AS id`) as unknown as {
        id: string;
      }[];
      await tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
        VALUES (${t[0]?.id}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now() + interval '1 second', now() + interval '2 seconds')`;
    });
    await patch([{ op: "add", position: 1, item: about }]);
    // The draft feed's handler, called as an unrelated batch would call it:
    // it names the orphan's list in its needs, and collects with the list
    // as it is now.
    const run = await draftRun();
    const first = await op<{ needs?: { lists: string[]; sharedContent: string[] } }>(
      "content_feed",
      draftCall(run, {
        pages: [{ id: ids.about, reason: "changed", content: null, ownRows: {} }],
      }),
    );
    if (before) expect(first?.needs?.lists).toContain(ids.list);
    const lists = await sysOp<{
      lists: {
        id: string;
        slug: string;
        name: string;
        type: string;
        role: string;
        items: unknown[];
      }[];
    }>("lists.list", { includeItems: true });
    // As the draft feed hands a list over: every entry with its children.
    type Item = { id?: string; node: string; values?: unknown; children?: Item[] };
    const entry = (i: Item): unknown => ({
      id: i.id ?? null,
      node: i.node,
      values: i.values ?? {},
      children: (i.children ?? []).map(entry),
    });
    const found = lists.lists.find((l) => l.id === ids.list);
    const list = found ? { ...found, items: (found.items as Item[]).map(entry) } : null;
    await op(
      "content_feed",
      draftCall(run, {
        more: {
          modules: [],
          sharedContent: [],
          pages: [],
          ownRowChanges: [],
          ownRows: {},
          lists: [{ id: ids.list, reason: "needed", content: list, ownRows: {} }],
        },
      }),
    );
    if (before) {
      // It was still orphaned (not yet collected): the collector restored it.
      const after = await valueRow(labelAddr(2));
      expect(after?.status).not.toBe("orphaned");
      expect(after?.value).toBe(before.value);
    }
  });
});

/** The run inputs of a draft-feed call, read as Caelo reads them. */
async function draftRun(): Promise<Record<string, unknown>> {
  const listTypes = await sysOp<{ listTypes: unknown[] }>("list_types.list", {});
  const [live] = (await sqlSystem(
    (tx) => tx`
      SELECT max(dr.started_at) AS started FROM deploy_runs dr
        JOIN deploy_targets dt ON dt.id = dr.target_id
       WHERE dt.env = 'production' AND dr.status = 'succeeded'`,
  )) as unknown as { started: Date | null }[];
  return {
    lists: {},
    listsByRole: {},
    ownTables: { locales: await rows("locales"), settings: await rows("settings") },
    listTypes: listTypes.listTypes,
    pageTypes: [],
    layoutPlacements: [],
    pluginTexts: { sources: [], failed: [] },
    liveBuild: live?.started ? { startedAt: new Date(live.started).toISOString() } : null,
  };
}

/** A draft-feed call of the plugin's handler on main. */
function draftCall(run: Record<string, unknown>, part: Record<string, unknown>) {
  return {
    feed: "draft",
    branchId: null,
    pass: null,
    final: false,
    more: null,
    run,
    modules: [],
    sharedContent: [],
    lists: [],
    pages: [],
    ownRowChanges: [],
    ...part,
  };
}

/** A German value row by address. */
async function valueRow(address: string): Promise<Record<string, unknown> | undefined> {
  return (await rows("list_value_translations")).find(
    (r) => r.address === address && r.locale_code === "de",
  );
}

/**
 * A removed entry's row is orphaned — or already collected, when a
 * production build that started after the removal exists (other test
 * files seed production runs dated ahead).
 */
async function orphanedOrCollected(r: Record<string, unknown> | undefined): Promise<boolean> {
  if (r?.status === "orphaned") return true;
  if (r !== undefined) return false;
  const ahead = (await sqlSystem(
    (tx) => tx`SELECT EXISTS (
      SELECT 1 FROM deploy_runs dr JOIN deploy_targets dt ON dt.id = dr.target_id
      WHERE dt.env = 'production' AND dr.status = 'succeeded' AND dr.started_at > now() - interval '1 minute'
    ) AS ahead`,
  )) as unknown as { ahead: boolean }[];
  return ahead[0]?.ahead === true;
}

describe("international-site lists — tools", () => {
  it("apply_translations by address writes a dictated wording and refuses unknown addresses", async () => {
    await op("apply_translations", {
      items: [
        {
          kind: "addresses",
          localeCode: "de",
          translations: [{ address: labelAddr(1), value: "Preise" }],
        },
      ],
    });
    expect(await menu(ids.de)).toEqual(["Preise"]);
    const msg = await opError("apply_translations", {
      items: [
        {
          kind: "addresses",
          localeCode: "de",
          translations: [{ address: `list/${ids.list}/item/${E(99)}/label`, value: "x" }],
        },
      ],
    });
    expect(msg).toContain("nothing was written");
  });

  it("#1324 — one entry's external link differs per language; the source's edits reach the others", async () => {
    const entry = (id: string, href: string) => ({
      op: "add",
      position: 0,
      item: { id, node: "entry", values: { label: "Extern", link: { href } } },
    });
    await patch([
      entry(E(4), "https://status.example.org/"),
      entry(E(5), "https://docs.example.org/"),
    ]);
    const linkAddr = `list/${ids.list}/item/${E(4)}/link`;
    const hrefOf = async (pageId: string, id: string): Promise<string | undefined> => {
      const r = await sysOp<{ html: string }>("pages.render_preview", { pageId });
      return new RegExp(`data-id="${id}" data-href="([^"]*)"`).exec(r.html)?.[1];
    };
    await sysOp("modules.update", {
      moduleId: ids.nav,
      html: '<nav class="t1114i"><ul>{{#menu}}<li data-id="{{id}}" data-href="{{link}}">{{label}}</li>{{/menu}}</ul></nav>',
    });
    await op("apply_translations", {
      items: [
        {
          kind: "addresses",
          localeCode: "de",
          translations: [
            { address: linkAddr, value: "https://status.example.org/de/" },
            { address: labelAddr(4), value: "Status" },
            { address: labelAddr(5), value: "Doku" },
          ],
        },
      ],
    });
    expect(await hrefOf(ids.de, E(4))).toBe("https://status.example.org/de/");
    expect(await hrefOf(ids.en, E(4))).toBe("https://status.example.org/");

    // The list stays attached: a default-language edit of another entry
    // reaches German without anything being translated.
    await patch([
      {
        op: "update",
        itemId: E(5),
        values: { link: { href: "https://docs.example.org/v2/" } },
      },
    ]);
    expect(await hrefOf(ids.de, E(5))).toBe("https://docs.example.org/v2/");

    // An internal link and a non-address are refused with what to do instead.
    const refused = async (address: string, value: string) =>
      opError("apply_translations", {
        items: [{ kind: "addresses", localeCode: "de", translations: [{ address, value }] }],
      });
    expect(await refused(`list/${ids.list}/item/${E(2)}/link`, "https://x.example/")).toContain(
      "follows the page language by itself",
    );
    expect(await refused(linkAddr, "/x")).toContain("no external address");
    expect(await refused(linkAddr, "javascript:alert(1)")).toContain("no external address");

    // The source's own address removes the override.
    await op("apply_translations", {
      items: [
        {
          kind: "addresses",
          localeCode: "de",
          translations: [{ address: linkAddr, value: "https://status.example.org/" }],
        },
      ],
    });
    expect(await hrefOf(ids.de, E(4))).toBe("https://status.example.org/");
    expect((await rows("list_value_translations")).map((r) => r.address)).not.toContain(linkAddr);
    await patch([
      { op: "remove", itemId: E(4) },
      { op: "remove", itemId: E(5) },
    ]);
  });

  it("set_list_item_visibility hides an entry in one language and shows it again", async () => {
    await op("set_list_item_visibility", {
      items: [{ localeCode: "de", address: `list/${ids.list}/item/${E(1)}`, hidden: true }],
    });
    expect(await menu(ids.de)).toEqual([]);
    expect(await menu(ids.en)).toEqual(["Prices", "About us"]);
    await op("set_list_item_visibility", {
      items: [{ localeCode: "de", address: `list/${ids.list}/item/${E(1)}`, hidden: false }],
    });
    expect(await menu(ids.de)).toEqual(["Preise"]);
    const bad = await opError("set_list_item_visibility", {
      items: [{ localeCode: "en", address: `list/${ids.list}/item/${E(1)}`, hidden: true }],
    });
    expect(bad).toContain("default language");
  });

  it("#1819 — leaves a German version's page properties to the page's own translation", async () => {
    // A language version's properties are its own fields: translate_variant
    // writes them into the page (list-resolve-page-props.integration.test.ts).
    const tpl = (await sqlSystem(
      (tx) => tx`SELECT template_id::text AS id FROM pages WHERE id = ${ids.en}::uuid`,
    )) as unknown as { id: string }[];
    const templateId = tpl[0]?.id ?? "";
    await sysOp("page_types.upsert_many", {
      pageTypes: [
        {
          slug: `${PFX}-article`,
          name: "Article",
          purpose: "Test articles with an author line",
          collection: true,
          templates: [templateId],
          defaultTemplate: templateId,
          properties: [{ name: "author", label: "Author", type: "text" }],
          vocabularies: [],
        },
      ],
    });
    await sysOp("pages.update", {
      pageId: ids.en,
      pageType: `${PFX}-article`,
      properties: { author: "Ann" },
    });
    await sysOp("pages.update", { pageId: ids.de, pageType: `${PFX}-article` });
    await tick();
    await op("translate_chrome", { localeCode: "de" });
    expect(await rows("page_prop_translations")).toEqual([]);
    const status = await op<{ lists: { target: string }[] }>("list_translation_status");
    expect(status.lists.map((l) => l.target)).not.toContain(`page:${ids.de}`);
  });

  it("with the plugin not running there are no variants: the stored values render", async () => {
    resetPluginHost();
    expect(await menu(ids.de)).toEqual(["Prices", "About us"]);
  });
});
