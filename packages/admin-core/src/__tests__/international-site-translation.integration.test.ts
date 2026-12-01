// SPDX-License-Identifier: MPL-2.0

/**
 * #397 — the context-aware translation flow end-to-end against a real
 * Postgres with a SCRIPTED AIProvider (fixture-driven per CLAUDE.md §6:
 * the prompt the plugin builds and the apply path are asserted; only
 * the model itself is substituted).
 *
 * Covers: full-mode translation of a fresh variant (values + title
 * applied, status flipped), glossary/style-guide injection into the
 * prompt, structural-lock refusal of a drifting response, the
 * staleness worker consuming the domain-event outbox, and the bulk
 * pass's pause-on-overage contract.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  drainChangeConsumers,
  loadedPlugins,
  pluginWorkerScheduler,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, ok, segmentMarkup } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t397",
};

/**
 * The admin registry, with one fault switch: while `failing` names an
 * operation, every call of it throws — a stand-in for the statement
 * timeout that ended international-site's activation on a large site
 * (#1287).
 */
class FaultInjectingRegistry extends OperationRegistry {
  failing: string | null = null;
  /** Runs before every call of `before.op` — a concurrent writer's change. */
  before: { readonly op: string; readonly run: () => Promise<void> } | null = null;

  override lookup(name: string): ReturnType<OperationRegistry["lookup"]> {
    const found = super.lookup(name);
    if (!found.ok) return found;
    if (name === this.failing) {
      return ok({
        ...found.value,
        handler: async () => {
          throw new Error(`injected failure of ${name}`);
        },
      });
    }
    const before = this.before;
    if (before && name === before.op) {
      const handler = found.value.handler;
      return ok({
        ...found.value,
        handler: async (...args: Parameters<typeof handler>) => {
          await before.run();
          return handler(...args);
        },
      });
    }
    return found;
  }
}

let adapter: DatabaseAdapter;
let registry: FaultInjectingRegistry;

/** Scripted provider: each queued responder answers ONE structured
 *  (`generateObject`) call — the page translation's install-side path
 *  (CLAUDE.md §12); prompts + the schema sent are recorded for fixture
 *  assertions. The text path is not used by page translation. */
const aiCalls: Array<{
  system: string;
  user: string;
  purpose?: string;
  jsonSchema: { properties: Record<string, unknown>; required: string[] };
}> = [];
const aiScript: Array<() => unknown> = [];
const scriptedProvider = {
  // #1653 — the host reserves the call on this model before it runs.
  resolve: async () => ({ provider: "anthropic", model: "scripted-model" }),
  complete: async () => {
    throw new Error("scripted provider: page translation must use generateObject");
  },
  generateObject: async (opts: {
    system: string;
    messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
    jsonSchema: Record<string, unknown>;
    purpose?: string;
  }) => {
    aiCalls.push({
      system: opts.system,
      user: opts.messages[0]?.content ?? "",
      jsonSchema: opts.jsonSchema as { properties: Record<string, unknown>; required: string[] },
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
    });
    const next = aiScript.shift();
    if (!next) throw new Error("scripted provider: no responder queued");
    return {
      object: next(),
      inputTokens: 10,
      outputTokens: 10,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      provider: "anthropic",
      model: "scripted-model",
    };
  },
};

/** One slot's translated fields in the contract's `[{field, value}]` shape. */
/**
 * One slot's translated fields in the contract's `[{field, value}]` shape.
 * #1819 / #1821 review — a value with markup is answered by its texts
 * (`body_html#t1`, …): the model never sees or returns markup, and the
 * page keeps the source's.
 */
const fields = (values: Record<string, string>) =>
  Object.entries(values).flatMap(([field, value]) =>
    value.includes("<")
      ? segmentMarkup(value).segments.map((s) => ({ field: `${field}#${s.id}`, value: s.text }))
      : [{ field, value }],
  );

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

/** Plugin-schema rows are RLS-scoped to `caelo.plugin_id` (FORCE'd for
 *  owners too) — test-side verification reads impersonate the plugin. */
async function sqlAsPlugin<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const row = (await tx.unsafe(
        "SELECT id::text AS id FROM plugins WHERE slug = 'international-site'",
      )) as { id: string }[];
      const pluginId = row[0]?.id;
      if (!pluginId) throw new Error("plugin row missing");
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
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
      "DELETE FROM redirects WHERE from_path LIKE '/t397-%' OR from_path LIKE '/de/t397-%'",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't397-%'");
    await tx.unsafe(
      "DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE 't397-%')",
    );
    await tx.unsafe("DELETE FROM modules WHERE slug LIKE 't397-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't397-%'");
    await tx.unsafe("DELETE FROM layouts WHERE slug LIKE 't397-%'");
  });
}

/**
 * Load the plugin with its workers paused: the tests drive the worker
 * operations themselves, so no cron tick may run one in between steps.
 */
async function bootPlugin(): Promise<void> {
  const report = await bootstrap({
    infra: { adapter, registry, aiProvider: scriptedProvider },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  pluginWorkerScheduler.pausePlugin("international-site");
}

/** Run the source-hash backfill worker until it reports done (#1287). */
async function runBackfill(): Promise<number> {
  let filled = 0;
  for (let step = 0; step < 100; step += 1) {
    const r = await op<{ status: string; filled: number }>("backfill_source_hashes", {
      _trigger: "worker",
    });
    filled += r.filled;
    if (r.status === "finished" || r.status === "done") return filled;
    if (r.status === "waiting") throw new Error("backfill waits on a non-continuous cursor");
  }
  throw new Error("backfill did not finish in 100 steps");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new FaultInjectingRegistry();
  registerAdminOps(registry);
  await cleanup();
  await bootPlugin();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

async function op<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

/** Seed a page whose single placement carries translatable values. */
async function seedSourcePage(tag = ""): Promise<string> {
  const templateId = await sqlSystem(async (tx) => {
    const lay = (await tx.unsafe(
      `INSERT INTO layouts (slug, display_name, html, css) VALUES ('t397${tag}-lay', 'L', '<html></html>', '') RETURNING id::text AS id`,
    )) as { id: string }[];
    const tpl = (await tx.unsafe(
      `INSERT INTO templates (slug, display_name, html, css, layout_id) VALUES ('t397${tag}-tpl', 'T', '<main></main>', '', '${lay[0]?.id}') RETURNING id::text AS id`,
    )) as { id: string }[];
    await adoptTemplateIntoHomePageType(tx, tpl[0]?.id ?? "");
    const id = tpl[0]?.id;
    if (!id) throw new Error("seed failed");
    return id;
  });
  const created = await execute(registry, adapter, SYS_CTX, "pages.create", {
    slug: `t397${tag}-pricing`,
    title: "Pricing",
    templateId,
  });
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  const pageId = (created.value as { pageId: string }).pageId;
  await sqlSystem(async (tx) => {
    const mod = (await tx.unsafe(
      `INSERT INTO modules (slug, display_name, type, kind, html)
       VALUES ('t397${tag}-hero', 'Hero', 't397${tag}-hero', 'hero', '<h1>{{headline}}</h1><div>{{body_html}}</div>')
       RETURNING id::text AS id`,
    )) as { id: string }[];
    const ci = (await tx.unsafe(
      `INSERT INTO content_instances (module_id, slug, display_name, "values")
       VALUES ('${mod[0]?.id}', 't397${tag}-hero-src', 'Hero src', '{"headline": "Welcome", "body_html": "<p>Hello <b>world</b></p>"}')
       RETURNING id::text AS id`,
    )) as { id: string }[];
    await tx.unsafe(
      `INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
       VALUES ('${pageId}', 'main', 0, '${mod[0]?.id}', '${ci[0]?.id}', 'unsynced')`,
    );
  });
  return pageId;
}

describe("#397 — context-aware translation", () => {
  it("translates a fresh variant in full mode, honours glossary + style guide, marks staleness from the outbox, and pauses on cap overage", async () => {
    const sourceId = await seedSourcePage();
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    await op("set_glossary_term", {
      term: "world",
      localeCode: "de",
      translation: "Welt",
      context: "greeting",
    });
    await op("set_style_guide", { localeCode: "de", body: "Use informal du." });
    await op("set_neutral_terms", { add: ["Hello", "Zeppelin"] });

    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-preise",
    });

    // --- Structural-lock refusal: a response inventing a slot never lands.
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        { slot: "s0", values: fields({ headline: "Willkommen" }) },
        // An id that was never offered — the module slug is what a
        // live run actually returned here. (The real decoder is held to
        // the schema's slot enum; the lock is the defense in depth.)
        { slot: "t397-hero", values: fields({ headline: "X" }) },
      ],
    }));
    const refused = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "translate_variant",
      args: { variantPageId: variant.pageId },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.message).toContain("structural lock");

    // --- Full-mode translation.
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Tarife",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
      ],
    }));
    const result = await op<{ mode: string; slotsApplied: number; titleApplied: boolean }>(
      "translate_variant",
      { variantPageId: variant.pageId },
    );
    expect(result.mode).toBe("full");
    expect(result.slotsApplied).toBe(1);
    expect(result.titleApplied).toBe(true);

    // Prompt fixture: whole page, glossary, style guide, structural lock.
    const prompt = aiCalls.at(-1);
    expect(prompt?.system).toContain("STRUCTURAL LOCK");
    expect(prompt?.system).toContain('"world" → "Welt" (greeting)');
    expect(prompt?.system).toContain("Use informal du.");
    // #1449 — a neutral term the page uses stays as it is; the rest of the
    // list stays out of the prompt.
    expect(prompt?.system).toContain('"Hello" → "Hello" (language-neutral');
    expect(prompt?.system).not.toContain("Zeppelin");
    expect(prompt?.user).toContain("Title: Pricing");
    expect(prompt?.user).toContain("Short title: Pricing");
    // #1819 — the field's texts, each where it sits; never its markup.
    expect(prompt?.user).toContain("(text in p > b)\nbody_html#t2:\n```\nworld\n```");
    expect(prompt?.user).not.toContain("<b>");
    // The source has no meta description, so the request neither asks
    // for one nor lets the model return one — the live failures were the
    // model answering an invented description, or "" for "none".
    expect(Object.keys(prompt?.jsonSchema.properties ?? {})).toEqual([
      "title",
      "shortTitle",
      "slots",
    ]);
    expect(prompt?.system).not.toMatch(/meta ?description/i);
    expect(prompt?.user).not.toMatch(/meta ?description/i);
    // #593 — declared as a translation call, so the host can route it to
    // the Owner's translation model; the call is billed to the plugin on
    // the model it actually ran on.
    expect(prompt?.purpose).toBe("translation");
    const billed = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT c.model FROM ai_calls c JOIN plugins p ON p.id = c.plugin_id
           WHERE p.slug = 'international-site' ORDER BY c.created_at DESC LIMIT 1`,
        )) as { model: string }[],
    );
    expect(billed[0]?.model).toBe("scripted-model");

    // Applied to the VARIANT's instance only; source untouched; status flipped.
    const applied = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT p.title, p.short_title, ci."values"->>'headline' AS headline, ci."values"->>'body_html' AS body
           FROM pages p
           JOIN page_modules pm ON pm.page_id = p.id
           JOIN content_instances ci ON ci.id = pm.content_instance_id
           WHERE p.id = '${variant.pageId}'`,
        )) as { title: string; short_title: string; headline: string; body: string }[],
    );
    expect(applied[0]).toEqual({
      title: "Preise",
      // #1142 — the breadcrumb label is translated with the page.
      short_title: "Tarife",
      headline: "Willkommen",
      body: "<p>Hallo <b>Welt</b></p>",
    });
    const source = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT ci."values"->>'headline' AS headline
           FROM page_modules pm JOIN content_instances ci ON ci.id = pm.content_instance_id
           WHERE pm.page_id = '${sourceId}'`,
        )) as { headline: string }[],
    );
    expect(source[0]?.headline).toBe("Welcome");
    const statusRow = await sqlAsPlugin(
      async (tx) =>
        (await tx.unsafe(
          `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
        )) as { translation_status: string }[],
    );
    expect(statusRow[0]?.translation_status).toBe("up_to_date");

    // --- Staleness (#1267: from the change journal): drain what the
    // translation wrote, then a live SOURCE edit marks the sibling
    // needs_update (the variant's own translate writes were skipped — its
    // row is not 'source').
    const drain = async () => {
      const reports = await drainChangeConsumers({ adapter, registry });
      for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    };
    await drain();
    const upd = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: sourceId,
      title: "Pricing v2",
    });
    if (!upd.ok) throw new Error(JSON.stringify(upd.error));
    await drain();
    const stale = await sqlAsPlugin(
      async (tx) =>
        (await tx.unsafe(
          `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
        )) as { translation_status: string }[],
    );
    expect(stale[0]?.translation_status).toBe("needs_update");

    // #1267 — a live edit of the source's content instance (no page row
    // changes) reaches the consumer as a content_instance change; it
    // resolves the pages the instance renders on and flags the sibling.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET translation_status = 'up_to_date' WHERE page_id = '${variant.pageId}'`,
      );
    });
    await drain();
    const [ci] = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT pm.content_instance_id::text AS id FROM page_modules pm WHERE pm.page_id = '${sourceId}' LIMIT 1`,
        )) as { id: string }[],
    );
    const ciEdit = await execute(registry, adapter, SYS_CTX, "content_instances.set_values", {
      id: ci?.id ?? "",
      values: { headline: "Welcome back", body_html: "<p>Hello <b>World</b></p>" },
    });
    if (!ciEdit.ok) throw new Error(JSON.stringify(ciEdit.error));
    await drain();
    const staleAgain = await sqlAsPlugin(
      async (tx) =>
        (await tx.unsafe(
          `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
        )) as { translation_status: string }[],
    );
    expect(staleAgain[0]?.translation_status).toBe("needs_update");

    // --- Bulk pass in UPDATE mode (variant already differs from source).
    aiScript.push(() => ({
      title: "Preise v2",
      shortTitle: "Preise v2",
      slots: [{ slot: "s0", values: fields({ headline: "Willkommen v2" }) }],
    }));
    const bulk = await op<{ translated: number; paused: boolean; remaining: number }>(
      "translate_all_stale",
      {},
    );
    expect(bulk).toMatchObject({ translated: 1, paused: false, remaining: 0 });
    expect(aiCalls.at(-1)?.system).toContain("do NOT include unchanged slots");
    expect(aiCalls.at(-1)?.user).toContain(
      "## Existing translation (preserve unchanged slots verbatim)",
    );
    // Update mode merges: body_html (omitted by the model) survives.
    const merged = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT ci."values"->>'headline' AS headline, ci."values"->>'body_html' AS body
           FROM page_modules pm JOIN content_instances ci ON ci.id = pm.content_instance_id
           WHERE pm.page_id = '${variant.pageId}'`,
        )) as { headline: string; body: string }[],
    );
    expect(merged[0]).toEqual({ headline: "Willkommen v2", body: "<p>Hallo <b>Welt</b></p>" });

    // --- Pause-on-overage: the cap error stops the pass cleanly.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET translation_status = 'needs_update' WHERE page_id = '${variant.pageId}'`,
      );
    });
    aiScript.push(() => {
      throw new Error(
        "PluginAiCapExceeded: plugin 'international-site' has spent $1.00 of $1.00 cap in the last 24h.",
      );
    });
    const paused = await op<{
      translated: number;
      paused: boolean;
      remaining: number;
      nextStep?: string;
    }>("translate_all_stale", {});
    expect(paused.paused).toBe(true);
    expect(paused.translated).toBe(0);
    expect(paused.remaining).toBe(1);
    expect(paused.nextStep).toContain("propose_set_plugin_ai_cost_cap");
  }, 60_000);

  it("#1267 — an idle consumer reads on past the retention window, and a rebuild flags exactly the changed sources", async () => {
    const sourceId = await seedSourcePage("-idle");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-idle-preise",
    });
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
      ],
    }));
    await op("translate_variant", { variantPageId: variant.pageId });
    const statusOf = async () =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
            )) as { translation_status: string }[],
        )
      )[0]?.translation_status;
    const drain = async () => {
      const reports = await drainChangeConsumers({ adapter, registry });
      for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
      return reports.find((r) => r.slug === "international-site");
    };
    const gc = async (input: { retentionMs: number; stalledConsumerMs?: number }) => {
      const r = await execute(registry, adapter, SYS_CTX, "change_journal.collect_garbage", input);
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    };
    // A change to a page that is no source (the variant's own title).
    const editVariant = async (title: string) => {
      const r = await execute(registry, adapter, SYS_CTX, "pages.update", {
        pageId: variant.pageId,
        title,
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    };
    await drain();
    // The first run's rebuild compares fingerprints: the fresh translation stays.
    expect(await statusOf()).toBe("up_to_date");

    // A quiet weekend: a change the consumer has not read yet, then GC with
    // the whole journal past the retention window. The live consumer's
    // cursor holds it back, so it reads on instead of rebuilding.
    await editVariant("Preise!");
    await gc({ retentionMs: 0 });
    const idle = await drain();
    expect(idle?.rebuilt).toBe(false);
    expect(idle?.changes).toBeGreaterThan(0);
    expect(await statusOf()).toBe("up_to_date");

    // Stalled past the window: GC passes the cursor and the rebuild runs. The
    // source did not change, so nothing is flagged.
    await editVariant("Preise!!");
    await gc({ retentionMs: 0, stalledConsumerMs: 0 });
    const rebuilt = await drain();
    expect(rebuilt?.rebuilt).toBe(true);
    expect(await statusOf()).toBe("up_to_date");

    // A source edit the consumer never saw (GC took its journal row): the
    // rebuild finds the source's fingerprint changed and flags the variant.
    const upd = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: sourceId,
      title: "Pricing (new)",
    });
    if (!upd.ok) throw new Error(JSON.stringify(upd.error));
    await gc({ retentionMs: 0, stalledConsumerMs: 0 });
    const lost = await drain();
    expect(lost?.rebuilt).toBe(true);
    expect(await statusOf()).toBe("needs_update");
  }, 60_000);

  it("#1267 — a source's first meta description, filled after the translation, flags nothing while the variant has its own; a later edit does", async () => {
    const sourceId = await seedSourcePage("-seofill");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-seofill-preise",
    });
    // The source has no meta description yet: the translation carries none.
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
      ],
    }));
    await op("translate_variant", { variantPageId: variant.pageId });
    const statusOf = async () =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
            )) as { translation_status: string }[],
        )
      )[0]?.translation_status;
    const drain = async () => {
      const reports = await drainChangeConsumers({ adapter, registry });
      for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
      return reports.find((r) => r.slug === "international-site");
    };
    const setMeta = async (pageId: string, metaDescription: string) => {
      const r = await execute(registry, adapter, SYS_CTX, "pages_seo.set", {
        pageId,
        metaDescription,
      });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
    };
    await drain();
    expect(await statusOf()).toBe("up_to_date");

    // What the first Stage's SEO autofill does (the real-AI scenario): both
    // pages get a meta description, each in its own language.
    await setMeta(sourceId, "Fair prices for every team.");
    await setMeta(variant.pageId, "Faire Preise für jedes Team.");
    await drain();
    expect(await statusOf()).toBe("up_to_date");
    // The rebuild decides the same way (it compares the adopted fingerprint).
    const gc = await execute(registry, adapter, SYS_CTX, "change_journal.collect_garbage", {
      retentionMs: 0,
      stalledConsumerMs: 0,
    });
    if (!gc.ok) throw new Error(JSON.stringify(gc.error));
    await setMeta(variant.pageId, "Faire Preise für jedes Team!");
    expect((await drain())?.rebuilt).toBe(true);
    expect(await statusOf()).toBe("up_to_date");

    // Editing the source's meta description now is a change to translate.
    await setMeta(sourceId, "Fair prices for every team, billed monthly.");
    await drain();
    expect(await statusOf()).toBe("needs_update");
  }, 60_000);

  it("#1267 — the backfill gives pre-release translations their source's fingerprint, so a rebuild after the upgrade flags nothing", async () => {
    const sourceId = await seedSourcePage("-bf");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const otherSourceId = await seedSourcePage("-bf2");
    const de = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-bf-preise",
    });
    // A second group's variant, the one a release before #1267 left stale.
    const fr = await op<{ pageId: string }>("create_variant", {
      sourcePageId: otherSourceId,
      localeCode: "de",
      slug: "t397-bf2-preise",
    });
    const variantRows = () =>
      sqlAsPlugin(
        async (tx) =>
          (await tx.unsafe(
            `SELECT page_id::text AS page_id, translation_status, source_hash
               FROM plugin_international_site.page_variants
              WHERE page_id IN ('${de.pageId}', '${fr.pageId}')`,
          )) as { page_id: string; translation_status: string; source_hash: string | null }[],
      );
    const rowOf = async (pageId: string) => (await variantRows()).find((r) => r.page_id === pageId);
    const drain = async () => {
      const reports = await drainChangeConsumers({ adapter, registry });
      for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
      return reports.find((r) => r.slug === "international-site");
    };
    await drain();
    // The state a release before #1267 leaves: one up-to-date variant and
    // one stale, neither with a fingerprint, and the backfill not run yet.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET source_hash = NULL,
                translation_status = CASE WHEN page_id = '${fr.pageId}' THEN 'needs_update' ELSE 'up_to_date' END
          WHERE page_id IN ('${de.pageId}', '${fr.pageId}')`,
      );
      await tx.unsafe(
        "DELETE FROM plugin_international_site.settings WHERE key = 'source_hash_backfill'",
      );
    });
    await drain();

    // The first boot of the new release loads the plugin; its worker then
    // runs the backfill (#1287: never inside the activation).
    resetPluginHost();
    await bootPlugin();
    expect((await rowOf(de.pageId))?.source_hash).toBeNull();
    expect(await runBackfill()).toBeGreaterThanOrEqual(1);
    expect((await rowOf(de.pageId))?.source_hash).toMatch(/^backfill:sha256:/);
    // Already flagged: it stays as it is.
    expect(await rowOf(fr.pageId)).toMatchObject({
      translation_status: "needs_update",
      source_hash: null,
    });

    // A rebuild on the unchanged site flags nothing.
    const edit = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: de.pageId,
      title: "Preise (Titel)",
    });
    if (!edit.ok) throw new Error(JSON.stringify(edit.error));
    const gc = await execute(registry, adapter, SYS_CTX, "change_journal.collect_garbage", {
      retentionMs: 0,
      stalledConsumerMs: 0,
    });
    if (!gc.ok) throw new Error(JSON.stringify(gc.error));
    const rebuilt = await drain();
    expect(rebuilt?.rebuilt).toBe(true);
    expect((await rowOf(de.pageId))?.translation_status).toBe("up_to_date");

    // A source change after the backfill flags it, as before #1267.
    const upd = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: sourceId,
      title: "Pricing (bf)",
    });
    if (!upd.ok) throw new Error(JSON.stringify(upd.error));
    await drain();
    expect((await rowOf(de.pageId))?.translation_status).toBe("needs_update");
  }, 60_000);

  it("#1267 — a deleted source page leaves its translations as they are and never stops the consumer", async () => {
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const goneId = await seedSourcePage("-gone");
    const liveId = await seedSourcePage("-live");
    const gone = await op<{ pageId: string }>("create_variant", {
      sourcePageId: goneId,
      localeCode: "de",
      slug: "t397-gone-preise",
    });
    const live = await op<{ pageId: string }>("create_variant", {
      sourcePageId: liveId,
      localeCode: "de",
      slug: "t397-live-preise",
    });
    for (const v of [gone, live]) {
      aiScript.push(() => ({
        title: "Preise",
        shortTitle: "Preise",
        slots: [
          {
            slot: "s0",
            values: fields({ headline: "Hallo", body_html: "<p>Hallo <b>Welt</b></p>" }),
          },
        ],
      }));
      await op("translate_variant", { variantPageId: v.pageId });
    }
    const statusOf = async (pageId: string) =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${pageId}'`,
            )) as { translation_status: string }[],
        )
      )[0]?.translation_status;
    const drain = async () => {
      const reports = await drainChangeConsumers({ adapter, registry });
      return reports.find((r) => r.slug === "international-site");
    };
    expect((await drain())?.error).toBeUndefined();

    // One batch: a source page deleted (a soft delete keeps the linkage) and
    // another source edited.
    const del = await execute(registry, adapter, SYS_CTX, "pages.delete", { pageId: goneId });
    if (!del.ok) throw new Error(JSON.stringify(del.error));
    const upd = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: liveId,
      title: "Pricing (live)",
    });
    if (!upd.ok) throw new Error(JSON.stringify(upd.error));
    const tick = await drain();
    expect(tick?.error).toBeUndefined();
    expect(await statusOf(gone.pageId)).toBe("up_to_date");
    expect(await statusOf(live.pageId)).toBe("needs_update");

    // The rebuild passes over it too.
    const edit = await execute(registry, adapter, SYS_CTX, "pages.update", {
      pageId: gone.pageId,
      title: "Preise (gone)",
    });
    if (!edit.ok) throw new Error(JSON.stringify(edit.error));
    const gc = await execute(registry, adapter, SYS_CTX, "change_journal.collect_garbage", {
      retentionMs: 0,
      stalledConsumerMs: 0,
    });
    if (!gc.ok) throw new Error(JSON.stringify(gc.error));
    const rebuilt = await drain();
    expect(rebuilt?.error).toBeUndefined();
    expect(rebuilt?.rebuilt).toBe(true);
    expect(await statusOf(gone.pageId)).toBe("up_to_date");
  }, 60_000);

  it("#1267 — outbox work outstanding at the upgrade is reconciled before the cursor and the backfill baseline", async () => {
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const editedId = await seedSourcePage("-ob1");
    const seenId = await seedSourcePage("-ob2");
    const edited = await op<{ pageId: string }>("create_variant", {
      sourcePageId: editedId,
      localeCode: "de",
      slug: "t397-ob1-preise",
    });
    const seen = await op<{ pageId: string }>("create_variant", {
      sourcePageId: seenId,
      localeCode: "de",
      slug: "t397-ob2-preise",
    });
    const rowOf = async (pageId: string) =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT translation_status, source_hash FROM plugin_international_site.page_variants WHERE page_id = '${pageId}'`,
            )) as { translation_status: string; source_hash: string | null }[],
        )
      )[0];
    await drainChangeConsumers({ adapter, registry });
    // What a release before #1267 leaves: both translations up to date, no
    // hashes, the backfill not run — and in the old outbox, an edit of one
    // source the plugin already consumed and an edit of the other it had
    // not yet polled.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants
            SET source_hash = NULL, translation_status = 'up_to_date'
          WHERE page_id IN ('${edited.pageId}', '${seen.pageId}')`,
      );
      await tx.unsafe(
        "DELETE FROM plugin_international_site.settings WHERE key = 'source_hash_backfill'",
      );
    });
    await sqlSystem(async (tx) => {
      const [p] = (await tx.unsafe(
        "SELECT id::text AS id FROM plugins WHERE slug = 'international-site'",
      )) as { id: string }[];
      const [consumed] = (await tx.unsafe(
        `INSERT INTO domain_events (kind, entity_id, payload) VALUES ('page.updated', '${seenId}', '{}') RETURNING id`,
      )) as { id: string }[];
      await tx.unsafe(
        `INSERT INTO plugin_event_cursors (plugin_id, cursor_id) VALUES ('${p?.id}', ${consumed?.id})
         ON CONFLICT (plugin_id) DO UPDATE SET cursor_id = EXCLUDED.cursor_id`,
      );
      await tx.unsafe(
        `INSERT INTO domain_events (kind, entity_id, payload) VALUES ('page.updated', '${editedId}', '{}')`,
      );
      // 0430's reconciliation step, as the upgrade runs it.
      const [r] = (await tx.unsafe("SELECT caelo_intl_reconcile_retired_outbox() AS n")) as {
        n: number;
      }[];
      expect(r?.n).toBe(1);
    });
    expect((await rowOf(edited.pageId))?.translation_status).toBe("needs_update");
    expect((await rowOf(seen.pageId))?.translation_status).toBe("up_to_date");

    // The backfill then adopts only what is still up to date.
    resetPluginHost();
    await bootPlugin();
    await runBackfill();
    expect(await rowOf(edited.pageId)).toEqual({
      translation_status: "needs_update",
      source_hash: null,
    });
    expect((await rowOf(seen.pageId))?.source_hash).toMatch(/^backfill:sha256:/);
  }, 60_000);

  it("#1287 — a failing backfill step leaves the plugin loaded, is recorded, and is retried", async () => {
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const sourceId = await seedSourcePage("-bff");
    const de = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-bff-preise",
    });
    await drainChangeConsumers({ adapter, registry });
    const hashOf = async () =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT source_hash FROM plugin_international_site.page_variants WHERE page_id = '${de.pageId}'`,
            )) as { source_hash: string | null }[],
        )
      )[0]?.source_hash;
    // A translation from before the journal, the backfill not run yet.
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET source_hash = NULL, translation_status = 'up_to_date'
          WHERE page_id = '${de.pageId}'`,
      );
      await tx.unsafe(
        "DELETE FROM plugin_international_site.settings WHERE key IN ('source_hash_backfill', 'source_hash_backfill_progress')",
      );
    });
    // Loading never runs the backfill, so the timeout that broke the
    // activation cannot stop the plugin from loading.
    resetPluginHost();
    registry.failing = "page_module_content.list_for_pages";
    try {
      await bootPlugin();
      expect(loadedPlugins.bySlug("international-site")).toBeDefined();
      const tick = await runPluginOperation({
        invocation: { origin: "worker", actorId: "00000000-0000-0000-0000-000000000000" },
        pluginSlug: "international-site",
        operationName: "backfill_source_hashes",
        args: { _trigger: "worker", workerName: "source-hash-backfill" },
      });
      expect(tick.ok).toBe(false);
    } finally {
      registry.failing = null;
    }
    expect(loadedPlugins.bySlug("international-site")).toBeDefined();
    const recorded = (await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT phase, message FROM plugin_errors
            WHERE plugin_slug = 'international-site' AND phase = 'worker'
              AND message LIKE '%backfill_source_hashes%'`,
        )) as { phase: string; message: string }[],
    )) as { phase: string; message: string }[];
    expect(recorded.length).toBeGreaterThan(0);
    expect(await hashOf()).toBeNull();

    // The next tick, with the fault gone, finishes it.
    await runBackfill();
    expect(await hashOf()).toMatch(/^backfill:sha256:/);
  }, 60_000);

  it("#1287 — a variant flagged while the backfill reads its source keeps no baseline", async () => {
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const sourceId = await seedSourcePage("-bfr");
    const de = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-bfr-preise",
    });
    await drainChangeConsumers({ adapter, registry });
    const rowOf = async () =>
      (
        await sqlAsPlugin(
          async (tx) =>
            (await tx.unsafe(
              `SELECT translation_status, source_hash FROM plugin_international_site.page_variants WHERE page_id = '${de.pageId}'`,
            )) as { translation_status: string; source_hash: string | null }[],
        )
      )[0];
    const flag = `UPDATE plugin_international_site.page_variants SET translation_status = 'needs_update'
                   WHERE page_id = '${de.pageId}'`;
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(
        `UPDATE plugin_international_site.page_variants SET source_hash = NULL, translation_status = 'up_to_date'
          WHERE page_id = '${de.pageId}'`,
      );
      await tx.unsafe(
        "DELETE FROM plugin_international_site.settings WHERE key IN ('source_hash_backfill', 'source_hash_backfill_progress')",
      );
    });
    // A consumer tick flags the variant while the step reads its source.
    registry.before = {
      op: "page_module_content.list_for_pages",
      run: async () => {
        await sqlAsPlugin(async (tx) => tx.unsafe(flag));
      },
    };
    try {
      await runBackfill();
    } finally {
      registry.before = null;
    }
    expect(await rowOf()).toEqual({ translation_status: "needs_update", source_hash: null });
  }, 60_000);

  it("#1287 — the backfill pages past one batch, tick by tick", async () => {
    // 150 old translations (more than one 100-variant batch), each a copy
    // of an existing page whose group has no source to compare with.
    const sourceId = await seedSourcePage("-bfp");
    await sqlSystem(async (tx) => {
      await tx.unsafe(`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status)
        SELECT 't397-bfp-' || i, 'Page ' || i, 'Page ' || i, p.template_id, p.page_type_id, true,
               '/t397-bfp-' || i, 'draft'
          FROM pages p, generate_series(1, 150) i
         WHERE p.id = '${sourceId}'`);
    });
    await sqlAsPlugin(async (tx) => {
      await tx.unsafe(`
        INSERT INTO plugin_international_site.page_variants
               (group_id, page_id, locale_code, translation_status, source_hash, created_at)
        SELECT gen_random_uuid(), p.id, 'de', 'up_to_date', NULL, now()
          FROM pages p WHERE p.slug LIKE 't397-bfp-%'`);
      await tx.unsafe(
        "DELETE FROM plugin_international_site.settings WHERE key IN ('source_hash_backfill', 'source_hash_backfill_progress')",
      );
    });
    const first = await op<{ status: string }>("backfill_source_hashes", { _trigger: "worker" });
    expect(first.status).toBe("progress");
    // The second tick reads on from where the first stopped and finishes.
    await runBackfill();
    // Store deletes are soft: the progress row is gone for every reader.
    const done = await sqlAsPlugin(
      async (tx) =>
        (await tx.unsafe(
          `SELECT key FROM plugin_international_site.settings
            WHERE key LIKE 'source_hash_backfill%' AND caelo_deleted_at IS NULL`,
        )) as { key: string }[],
    );
    expect(done.map((d) => d.key)).toEqual(["source_hash_backfill"]);
  }, 60_000);

  it("#591 — fills a new variant's meta description; a live variant's SEO is never overwritten, only flagged stale", async () => {
    const sourceId = await seedSourcePage("-seo");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const sourceSeo = await execute(registry, adapter, SYS_CTX, "pages_seo.set", {
      pageId: sourceId,
      metaDescription: "Fair prices for every team.",
    });
    if (!sourceSeo.ok) throw new Error(JSON.stringify(sourceSeo.error));
    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-seo-preise",
    });
    const seoOf = async (pageId: string) => {
      const r = await execute(registry, adapter, SYS_CTX, "pages_seo.get", { pageId });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      return (
        r.value as {
          seo: { metaDescription: string; autofilledAt: string | null; optimizedAt: string | null };
        }
      ).seo;
    };
    const translation = (meta: string) => () => ({
      title: "Preise",
      shortTitle: "Preise",
      metaDescription: meta,
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
      ],
    });

    // --- First translation of a new variant: the German description lands.
    aiScript.push(translation("Faire Preise für jedes Team."));
    const first = await op<{ seo: string }>("translate_variant", {
      variantPageId: variant.pageId,
    });
    expect(first.seo).toBe("filled");
    // The source has one, so the contract requires a translated one.
    expect(aiCalls.at(-1)?.jsonSchema.required).toContain("metaDescription");
    expect(aiCalls.at(-1)?.user).toContain(
      "Meta description:\n```\nFair prices for every team.\n```",
    );
    const filled = await seoOf(variant.pageId);
    expect(filled?.metaDescription).toBe("Faire Preise für jedes Team.");
    expect(filled?.autofilledAt).not.toBeNull();
    // The source's own description is untouched.
    expect((await seoOf(sourceId))?.metaDescription).toBe("Fair prices for every team.");

    // --- The variant goes live and its SEO is explicitly optimized.
    const pub = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
      pageId: variant.pageId,
      status: "published",
    });
    if (!pub.ok) throw new Error(JSON.stringify(pub.error));
    const optimized = await execute(registry, adapter, SYS_CTX, "pages_seo.optimize", {
      pageId: variant.pageId,
      metaDescription: "Faire Preise – für Teams jeder Größe.",
    });
    if (!optimized.ok) throw new Error(JSON.stringify(optimized.error));

    // --- Re-translation of the live variant: kept, flagged stale, next step told.
    aiScript.push(translation("Ganz neue Beschreibung."));
    const again = await op<{ seo: string; nextStep?: string }>("translate_variant", {
      variantPageId: variant.pageId,
      mode: "full",
    });
    expect(again.seo).toBe("marked_stale");
    expect(again.nextStep).toContain("bulk_optimize_seo");
    const kept = await seoOf(variant.pageId);
    expect(kept?.metaDescription).toBe("Faire Preise – für Teams jeder Größe.");
    expect(kept?.optimizedAt).toBeNull();
    const staleList = await execute(registry, adapter, SYS_CTX, "pages_seo.list_stale", {
      limit: 200,
    });
    if (!staleList.ok) throw new Error(JSON.stringify(staleList.error));
    expect(
      (staleList.value as { pages: { pageId: string }[] }).pages.some(
        (p) => p.pageId === variant.pageId,
      ),
    ).toBe(true);

    // --- Back in draft (never live with this text): a re-translation fills again.
    const draft = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
      pageId: variant.pageId,
      status: "draft",
    });
    if (!draft.ok) throw new Error(JSON.stringify(draft.error));
    aiScript.push(translation("Entwurfsbeschreibung."));
    const redraft = await op<{ seo: string }>("translate_variant", {
      variantPageId: variant.pageId,
      mode: "full",
    });
    expect(redraft.seo).toBe("filled");
    expect((await seoOf(variant.pageId))?.metaDescription).toBe("Entwurfsbeschreibung.");
  }, 60_000);

  it("#644 — a misnamed argument is refused with the right field name, never reaches SQL, and the correct call translates", async () => {
    const sourceId = await seedSourcePage("-644");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const variant = await op<{ pageId: string; nextStep: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-644-preise",
    });
    // The create result names the follow-up call with its exact argument.
    expect(variant.nextStep).toContain(`translate_variant({ variantPageId: "${variant.pageId}" })`);

    const owner = crypto.randomUUID();
    await sqlSystem(async (tx) => {
      await tx.unsafe(
        `INSERT INTO actors (id, kind, display_name) VALUES ('${owner}', 'human', 'owner')`,
      );
      await tx.unsafe(
        `INSERT INTO users (id, email, password_hash) VALUES ('${owner}', '${owner}@t644.test', 'test-only')`,
      );
      await tx.unsafe(
        `INSERT INTO user_roles (user_id, role_id) SELECT '${owner}', id FROM roles WHERE name = 'owner'`,
      );
    });
    const asToolCall = (args: unknown) =>
      runPluginOperation({
        invocation: { origin: "approved", actorId: owner },
        pluginSlug: "international-site",
        operationName: "translate_variant",
        args,
      });

    // The live run's call: the id under the create result's `pageId` key.
    // The tool's own schema refuses it before the handler runs.
    const callsBefore = aiCalls.length;
    const misnamed = await asToolCall({ pageId: variant.pageId });
    expect(misnamed.ok).toBe(false);
    if (!misnamed.ok) {
      expect(misnamed.error.message).toContain("InvalidToolInput");
      expect(misnamed.error.message).toContain("variantPageId (required)");
      expect(misnamed.error.message).not.toContain("Failed query");
    }
    expect(aiCalls.length).toBe(callsBefore);

    // Below the tool boundary, the operation validates its own input (#741)
    // and refuses the misnamed key naming the right field — the value is
    // never bound as an empty SQL fragment.
    const unbound = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      operationName: "translate_variant",
      args: { pageId: variant.pageId },
    });
    expect(unbound.ok).toBe(false);
    if (!unbound.ok) {
      expect(unbound.error.message).toContain("variantPageId");
      expect(unbound.error.message).not.toContain("Failed query");
    }

    // The correctly named call translates the variant.
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
      ],
    }));
    const translated = await asToolCall({ variantPageId: variant.pageId });
    if (!translated.ok) throw new Error(translated.error.message);
    expect((translated.value as { slotsApplied: number }).slotsApplied).toBe(1);
  }, 60_000);

  it("a new variant gets its own nested content, and translation reaches default texts and nested modules", async () => {
    const sourceId = await seedSourcePage("-nested");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    // A form whose button label renders from the field default (what the
    // module extractor makes of literal markup), and a card list whose
    // cards are nested modules.
    const ids = await sqlSystem(async (tx) => {
      const form = (await tx.unsafe(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-nested-form', 'Form', 't397-nested-form', 'content',
                 '<form><h2>{{heading}}</h2><button>{{submit_label}}</button></form>',
                 '[{"name":"heading","kind":"text"},{"name":"submit_label","kind":"text","default":"Request a demo"}]'::jsonb)
         RETURNING id::text AS id`,
      )) as { id: string }[];
      const card = (await tx.unsafe(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-nested-card', 'Card', 't397-nested-card', 'content', '<h3>{{card_title}}</h3>',
                 '[{"name":"card_title","kind":"text"}]'::jsonb)
         RETURNING id::text AS id`,
      )) as { id: string }[];
      const cards = (await tx.unsafe(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-nested-cards', 'Cards', 't397-nested-cards', 'content', '<div>{{#cards}}{{/cards}}</div>',
                 '[{"name":"cards","kind":"module-list"}]'::jsonb)
         RETURNING id::text AS id`,
      )) as { id: string }[];
      const formCi = (await tx.unsafe(
        `INSERT INTO content_instances (module_id, "values") VALUES ('${form[0]?.id}', '{"heading":"Try it"}')
         RETURNING id::text AS id`,
      )) as { id: string }[];
      const cardCi = (await tx.unsafe(
        `INSERT INTO content_instances (module_id, "values") VALUES ('${card[0]?.id}', '{"card_title":"Fast setup"}')
         RETURNING id::text AS id`,
      )) as { id: string }[];
      const cardsCi = (await tx.unsafe(
        `INSERT INTO content_instances (module_id, "values")
         VALUES ('${cards[0]?.id}', '{"cards":[{"moduleId":"${card[0]?.id}","contentInstanceId":"${cardCi[0]?.id}"}]}')
         RETURNING id::text AS id`,
      )) as { id: string }[];
      await tx.unsafe(
        `INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode) VALUES
           ('${sourceId}', 'main', 1, '${form[0]?.id}', '${formCi[0]?.id}', 'unsynced'),
           ('${sourceId}', 'main', 2, '${cards[0]?.id}', '${cardsCi[0]?.id}', 'unsynced')`,
      );
      return { sourceCard: cardCi[0]?.id as string };
    });

    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-nested-preise",
    });
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
        { slot: "s1", values: fields({ heading: "Jetzt testen", submit_label: "Demo anfragen" }) },
        { slot: "s2", values: [] },
        { slot: "s3", values: fields({ card_title: "Schnell eingerichtet" }) },
      ],
    }));
    const result = await op<{ slotsApplied: number; sharedNested?: string[] }>(
      "translate_variant",
      { variantPageId: variant.pageId },
    );
    expect(result.sharedNested).toBeUndefined();
    // The default text and the nested card were offered to the translator.
    const prompt = aiCalls.at(-1);
    expect(prompt?.user).toContain("Request a demo");
    expect(prompt?.user).toContain("nested at cards[0]");
    expect(prompt?.user).toContain("Fast setup");

    const values = async (pageId: string) =>
      sqlSystem(
        async (tx) =>
          (await tx.unsafe(
            `SELECT pm.position, ci.id::text AS id, ci."values" AS values FROM page_modules pm
             JOIN content_instances ci ON ci.id = pm.content_instance_id
             WHERE pm.page_id = '${pageId}' ORDER BY pm.position`,
          )) as { position: number; id: string; values: Record<string, unknown> }[],
      );
    const v = await values(variant.pageId);
    expect(v[1]?.values).toEqual({ heading: "Jetzt testen", submit_label: "Demo anfragen" });
    const nestedRef = (v[2]?.values.cards as { contentInstanceId: string }[] | undefined)?.[0];
    // The variant's card is its own copy, translated; the source's is untouched.
    expect(nestedRef?.contentInstanceId).not.toBe(ids.sourceCard);
    const cards = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT id::text AS id, "values" AS values FROM content_instances
           WHERE id IN ('${nestedRef?.contentInstanceId}', '${ids.sourceCard}')`,
        )) as { id: string; values: Record<string, unknown> }[],
    );
    const byId = new Map(cards.map((c) => [c.id, c.values]));
    expect(byId.get(nestedRef?.contentInstanceId ?? "")).toEqual({
      card_title: "Schnell eingerichtet",
    });
    expect(byId.get(ids.sourceCard)).toEqual({ card_title: "Fast setup" });
    const s = await values(sourceId);
    expect(s[1]?.values).toEqual({ heading: "Try it" });
  }, 60_000);
  it("#1309 — a translation never writes content the source page renders: shared nested content is forked to the variant first, at every depth", async () => {
    const sourceId = await seedSourcePage("-shared");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    // A tile grid (a root holding nothing but references) whose tiles hold
    // cards — two levels of nested content — and a second grid of cards.
    const ids = await sqlSystem(async (tx) => {
      const one = async (q: string) => ((await tx.unsafe(q)) as { id: string }[])[0]?.id as string;
      const card = await one(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-shared-card', 'Card', 't397-shared-card', 'content', '<h3>{{card_title}}</h3>',
                 '[{"name":"card_title","kind":"text"}]'::jsonb) RETURNING id::text AS id`,
      );
      const tile = await one(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-shared-tile', 'Tile', 't397-shared-tile', 'content',
                 '<div><h2>{{tile_title}}</h2>{{#items}}{{/items}}</div>',
                 '[{"name":"tile_title","kind":"text"},{"name":"items","kind":"module-list"}]'::jsonb)
         RETURNING id::text AS id`,
      );
      const grid = await one(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-shared-grid', 'Grid', 't397-shared-grid', 'content', '<div>{{#items}}{{/items}}</div>',
                 '[{"name":"items","kind":"module-list"}]'::jsonb) RETURNING id::text AS id`,
      );
      const leaf = await one(
        `INSERT INTO content_instances (module_id, "values") VALUES ('${card}', '{"card_title":"Fast setup"}') RETURNING id::text AS id`,
      );
      const tileCi = await one(
        `INSERT INTO content_instances (module_id, "values")
         VALUES ('${tile}', '{"tile_title":"Features","items":[{"moduleId":"${card}","contentInstanceId":"${leaf}"}]}')
         RETURNING id::text AS id`,
      );
      const gridCi = await one(
        `INSERT INTO content_instances (module_id, "values")
         VALUES ('${grid}', '{"items":[{"moduleId":"${tile}","contentInstanceId":"${tileCi}"}]}') RETURNING id::text AS id`,
      );
      const card2 = await one(
        `INSERT INTO content_instances (module_id, "values") VALUES ('${card}', '{"card_title":"Open source"}') RETURNING id::text AS id`,
      );
      const grid2Ci = await one(
        `INSERT INTO content_instances (module_id, "values")
         VALUES ('${grid}', '{"items":[{"moduleId":"${card}","contentInstanceId":"${card2}"}]}') RETURNING id::text AS id`,
      );
      await tx.unsafe(
        `INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode) VALUES
           ('${sourceId}', 'main', 1, '${grid}', '${gridCi}', 'unsynced'),
           ('${sourceId}', 'main', 2, '${grid}', '${grid2Ci}', 'synced')`,
      );
      return { tile, leaf, tileCi, card2, grid2Ci };
    });

    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-shared-preise",
    });
    // The report's shapes: the first grid is the variant's own row but
    // still lists the source's tile (a copy made before nested content was
    // deep-copied); the second is bound to the source's very instance.
    await sqlSystem(async (tx) => {
      await tx.unsafe(
        `UPDATE content_instances SET "values" = jsonb_build_object('items', jsonb_build_array(
            jsonb_build_object('moduleId', '${ids.tile}', 'contentInstanceId', '${ids.tileCi}')))
          WHERE id = (SELECT content_instance_id FROM page_modules
                       WHERE page_id = '${variant.pageId}' AND block_name = 'main' AND position = 1)`,
      );
      await tx.unsafe(
        `UPDATE page_modules SET content_instance_id = '${ids.grid2Ci}', sync_mode = 'synced'
          WHERE page_id = '${variant.pageId}' AND block_name = 'main' AND position = 2`,
      );
    });

    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
        { slot: "s1", values: [] },
        { slot: "s2", values: fields({ tile_title: "Funktionen" }) },
        { slot: "s3", values: fields({ card_title: "Schnell eingerichtet" }) },
        { slot: "s4", values: [] },
        { slot: "s5", values: fields({ card_title: "Quelloffen" }) },
      ],
    }));
    await op("translate_variant", { variantPageId: variant.pageId });
    const prompt = aiCalls.at(-1);
    expect(prompt?.user).toContain("nested at items[0]>items[0]");

    // The source page renders exactly what it did.
    const stored = async (id: string) =>
      sqlSystem(async (tx) => {
        const rows = (await tx.unsafe(
          `SELECT "values" AS values FROM content_instances WHERE id = '${id}'`,
        )) as { values: Record<string, unknown> }[];
        return rows[0]?.values;
      });
    expect(await stored(ids.leaf)).toEqual({ card_title: "Fast setup" });
    expect((await stored(ids.tileCi))?.tile_title).toBe("Features");
    expect(await stored(ids.card2)).toEqual({ card_title: "Open source" });

    // The variant renders its own translated copies, at every depth.
    const listed = await execute(registry, adapter, SYS_CTX, "page_module_content.list_for_page", {
      pageId: variant.pageId,
    });
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    const placements = (
      listed.value as {
        placements: {
          position: number;
          contentInstanceId: string;
          nested: {
            path: string;
            contentInstanceId: string;
            values: Record<string, unknown>;
            exclusive: boolean;
          }[];
        }[];
      }
    ).placements;
    const nested = placements.flatMap((p) => p.nested.map((n) => ({ position: p.position, ...n })));
    expect(nested.map((n) => [n.position, n.path, n.exclusive])).toEqual([
      [1, "items[0]", true],
      [1, "items[0]>items[0]", true],
      [2, "items[0]", true],
    ]);
    expect(nested.map((n) => n.values.tile_title ?? n.values.card_title)).toEqual([
      "Funktionen",
      "Schnell eingerichtet",
      "Quelloffen",
    ]);
    expect(placements.find((p) => p.position === 2)?.contentInstanceId).not.toBe(ids.grid2Ci);
    const rows = await sqlAsPlugin(
      async (tx) =>
        (await tx.unsafe(
          `SELECT translation_status FROM plugin_international_site.page_variants WHERE page_id = '${variant.pageId}'`,
        )) as { translation_status: string }[],
    );
    expect(rows[0]?.translation_status).toBe("up_to_date");
  }, 60_000);

  it("#1309 — a variant whose sections are in another order gets each text in its own section", async () => {
    const sourceId = await seedSourcePage("-order");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    await sqlSystem(async (tx) => {
      const faq = (await tx.unsafe(
        `INSERT INTO modules (slug, display_name, type, kind, html, fields)
         VALUES ('t397-order-faq', 'FAQ', 't397-order-faq', 'content', '<dl><dt>{{question}}</dt></dl>',
                 '[{"name":"question","kind":"text"}]'::jsonb) RETURNING id::text AS id`,
      )) as { id: string }[];
      const ci = (await tx.unsafe(
        `INSERT INTO content_instances (module_id, "values") VALUES ('${faq[0]?.id}', '{"question":"Why?"}')
         RETURNING id::text AS id`,
      )) as { id: string }[];
      await tx.unsafe(
        `INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
         VALUES ('${sourceId}', 'main', 1, '${faq[0]?.id}', '${ci[0]?.id}', 'unsynced')`,
      );
    });
    const variant = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t397-order-preise",
    });
    // The variant shows the FAQ first, the hero second.
    await sqlSystem(async (tx) => {
      const where = `page_id = '${variant.pageId}' AND block_name = 'main'`;
      await tx.unsafe(`UPDATE page_modules SET position = 9 WHERE ${where} AND position = 0`);
      await tx.unsafe(`UPDATE page_modules SET position = 0 WHERE ${where} AND position = 1`);
      await tx.unsafe(`UPDATE page_modules SET position = 1 WHERE ${where} AND position = 9`);
    });
    aiScript.push(() => ({
      title: "Preise",
      shortTitle: "Preise",
      slots: [
        {
          slot: "s0",
          values: fields({ headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" }),
        },
        { slot: "s1", values: fields({ question: "Warum?" }) },
      ],
    }));
    const result = await op<{ slotsApplied: number }>("translate_variant", {
      variantPageId: variant.pageId,
    });
    expect(result.slotsApplied).toBe(2);
    const v = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT pm.position, ci."values" AS values FROM page_modules pm
             JOIN content_instances ci ON ci.id = pm.content_instance_id
            WHERE pm.page_id = '${variant.pageId}' ORDER BY pm.position`,
        )) as { position: number; values: Record<string, unknown> }[],
    );
    expect(v.map((r) => r.values)).toEqual([
      { question: "Warum?" },
      { headline: "Willkommen", body_html: "<p>Hallo <b>Welt</b></p>" },
    ]);
  }, 60_000);
});
