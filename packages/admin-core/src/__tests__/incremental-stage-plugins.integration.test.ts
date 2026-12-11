// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1878, #1881) — the oracle of `incremental-stage.integration.test.ts`
 * with every shipped plugin active and a second language: an incremental
 * Stage equals a build of every page, byte for byte and record for record,
 * whatever the plugins add to pages (head entries, language links,
 * structured data, sitemap entries, consent, observers).
 *
 * A plugin whose page output read data that changed builds every page
 * (until it says which pages its data reaches, #1880); the plan names it.
 * A plugin's declared page data (epic #1893) is followed row by row: a
 * changed row reaches the pages that show it, by its key. The test logs
 * each plan, so its reach on a two-language site is visible.
 *
 * #1880 — each render-read kind's proof (`preciseRead`, named in
 * `PRECISE_RENDER_READS`) changes a table read that way, builds exactly the
 * pages the kind claims, and is checked against a negative control: with the
 * kind's mapping switched off the same change reaches no page and the Stage
 * no longer equals a build of every page.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap,
  loadedPlugins,
  renderReadKindsByTable,
  resetPluginHost,
  runPluginOperation,
  setListUnitReadsOffForTest,
  setRenderReadMappingOffForTest,
  setUnseenColumnsOffForTest,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { CATCH_ALL, pluginTableKey, type RenderReadKind, readKey } from "@caelo-cms/shared";
import { SQL } from "bun";
import { runDataImport } from "../data-imports/run.js";
import { getMediaStorage } from "../media/storage.js";
import { stagingPublicAdapter } from "../public-projection.js";
import {
  ORACLE_HUMAN,
  ORACLE_SYS,
  OracleSite,
  type OracleStagePlan,
} from "./fixtures/incremental-oracle.js";
import {
  RENDER_PROBE_SLUG,
  RENDER_PROBE_SOURCE,
  renderProbePlugin,
} from "./fixtures/render-probe-plugin.js";

const PFX = `t1881p-${Date.now().toString(36)}`;
const PLUGINS = [
  intlPlugin,
  consentPlugin,
  authPlugin,
  commentsPlugin,
  formsPlugin,
  newsletterPlugin,
  ratingsPlugin,
  seoPlugin,
  siteSearchPlugin,
  siteAssistantPlugin,
  renderProbePlugin,
] as const;

/** #1880 — the probe's pages (three show its source, one does not) and its groups. */
const probe = { pages: [] as string[], quiet: "", group: "", otherGroup: "", joined: "" };
/** #1880 — the German header's two candidate modules, and the content with a local list. */
const chrome = { a: "", b: "" };
const local = { instance: "", item: "" };

let site: OracleSite;

async function dropPluginSchemas(): Promise<void> {
  // Epic #1893 — a plugin's tables live in the admin and in both public
  // databases (the outside twins of live and staging).
  const dbs = [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ].map((url) => new SQL(url as string));
  try {
    for (const p of PLUGINS) {
      const schema = `plugin_${p.slug.replaceAll("-", "_")}`;
      for (const db of dbs) await db.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  } finally {
    for (const db of dbs) await db.end();
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropPluginSchemas();
  site = await OracleSite.open(PFX);
  const report = await bootstrap({
    infra: {
      adapter: site.adapter,
      registry: site.registry,
      stagingAdapter: stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: PLUGINS.map((definition) => ({ definition })),
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  const locales = await runPluginOperation({
    invocation: { origin: "system", actorId: ORACLE_SYS.actorId },
    pluginSlug: "international-site",
    operationName: "set_locales",
    args: {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      ],
    },
  });
  if (!locales.ok) throw new Error(`set_locales: ${locales.error.message}`);
  await site.seed();
  // The German version of the about page, in its language group.
  site.ids.ueber = await site.page("ueber");
  await site.body(site.ids.ueber, "Über uns", site.ids.team ?? null);
  const plugin = (
    (await site.sql(
      (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`,
    )) as { id: string }[]
  )[0]?.id as string;
  await site.sql(async (tx) => {
    // Live before the record began, like every page of the site.
    await tx`UPDATE pages SET first_published_at = now() - interval '2 days' WHERE id = ${site.ids.ueber}::uuid`;
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin}', true)`);
    await tx`
      INSERT INTO plugin_international_site.page_variants
        (group_id, page_id, locale_code, translation_status, created_at)
      VALUES (gen_random_uuid(), ${site.ids.about}::uuid, 'en', 'source', now())`;
    await tx`
      INSERT INTO plugin_international_site.page_variants
        (group_id, page_id, locale_code, translation_status, created_at)
      SELECT group_id, ${site.ids.ueber}::uuid, 'de', 'up_to_date', now()
      FROM plugin_international_site.page_variants WHERE page_id = ${site.ids.about}::uuid`;
  });
  // Review of #1927 — a story whose JSON-LD names a library image its HTML
  // does not show (the seo plugin maps the poster property to `image`).
  const poster = await site.media("poster");
  const { templateId } = await site.run<{ templateId: string }>("templates.create", {
    newPageType: {
      slug: `${PFX}-story`,
      name: "story",
      purpose: "Story pages of the test site",
      collection: true,
      properties: [{ name: "poster", label: "Poster", type: "media" }],
      vocabularies: [],
    },
    slug: `${PFX}-story-tpl`,
    displayName: `${PFX} story`,
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId: site.layoutId,
  });
  await site.run("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  site.ids.story = (
    await site.run<{ pageId: string }>("pages.create", {
      slug: `${PFX}-story`,
      title: "Page story",
      shortTitle: "story",
      pageType: `${PFX}-story`,
      status: "published",
      properties: { poster: `caelo:media/${poster}` },
    })
  ).pageId;
  await site.run("pages_seo.autofill_many", {
    items: [{ pageId: site.ids.story, metaDescription: "About the story." }],
  });
  await site.sql(
    (tx) =>
      tx`UPDATE pages SET first_published_at = now() - interval '2 days' WHERE id = ${site.ids.story}::uuid`,
  );
  const mapped = await runPluginOperation({
    invocation: { origin: "system", actorId: ORACLE_SYS.actorId },
    pluginSlug: "seo",
    operationName: "set_schema_mappings_many",
    args: {
      mappings: [
        { pageType: `${PFX}-story`, schemaType: "Article", roles: { image: "prop:poster" } },
      ],
    },
  });
  if (!mapped.ok) throw new Error(`set_schema_mappings_many: ${mapped.error.message}`);
  // Epic #1893 — two pages showing plugin page data, placed as the AI
  // places it (copies of the plugins' module templates): the approved
  // comments (keyed by page, a region) and the popular search queries
  // (keyed by site, shown while the switch is on). The two language
  // versions show the language switcher (keyed by language group).
  for (const name of ["talk1", "talk2"] as const) site.ids[name] = await site.page(name);
  const talks = [site.ids.talk1 as string, site.ids.talk2 as string];
  for (const [plugin, template, pageIds] of [
    ["comments", "comment-section", talks],
    ["site-search", "search-results", talks],
    ["international-site", "language-switcher", [site.ids.about as string, site.ids.ueber]],
  ] as const) {
    await site.run("modules.insert_from_plugin_template", {
      plugin,
      template,
      displayName: `${PFX} ${template}`,
      place: {
        target: { kind: "pages", pageIds: [...pageIds] },
        blockName: "content",
        position: "bottom",
      },
    });
  }
  // Review of #1927 — a privacy page listing the consent categories with
  // their descriptions (consent-manager's list source, whose rows the host
  // reads for it in bulk, #1845).
  site.ids.privacy = await site.page("privacy");
  await site.run("pages.build_page", {
    page: { pageId: site.ids.privacy },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} consent categories`,
        description: "The consent categories with what each one allows.",
        kind: "content",
        html: "<dl>{{#consent_categories}}<dt>{{label}}</dt><dd>{{description}}</dd>{{/consent_categories}}</dl>",
        fields: [],
        content: { source: "inline", values: {} },
      },
    ],
  });
  const proposed = await site.run<{ proposalId: string }>(
    "plugin_config.propose_update",
    {
      pluginSlug: "site-search",
      patch: { popular_suggestions: true },
      reason: "Offer what visitors ask often.",
    },
    ORACLE_HUMAN,
  );
  await site.run("plugin_config.execute_proposal", { proposalId: proposed.proposalId });
  await seedRenderProbe();
  site.ids.popular = await site.sql(async (tx) => {
    // Live before the record began, like every page of the site.
    await tx`UPDATE pages SET first_published_at = now() - interval '2 days'
             WHERE id IN (${site.ids.talk1}::uuid, ${site.ids.talk2}::uuid, ${site.ids.privacy}::uuid)`;
    const [plugin] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'site-search'`) as {
      id: string;
    }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
    // A query the learner proposed; a person approves it below.
    const [row] = (await tx`
      INSERT INTO plugin_site_search.popular_queries
        (text, lang, key, status, searches, days, reason, decided_by)
      VALUES ('opening hours', 'en', 'en:opening hours', 'pending', 40, 9, '', '')
      RETURNING id::text AS id`) as { id: string }[];
    return row?.id as string;
  });
}, 300_000);

/** The plugin id of `slug`. */
function pluginIdOf(slug: string): string {
  return loadedPlugins.bySlug(slug)?.pluginId as string;
}

/** Write rows of a plugin's tables as the plugin (row security), on main. */
async function asPlugin<T>(slug: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  return site.sql(async (tx) => {
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pluginIdOf(slug)}', true)`);
    return fn(tx);
  });
}

/**
 * #1880 — the probe's pages and rows (fixtures/render-probe-plugin.ts), the
 * German header's two modules and a content with a local list on the about
 * page and its German version.
 */
async function seedRenderProbe(): Promise<void> {
  for (const n of [1, 2, 3]) {
    const pageId = await site.page(`probe${n}`);
    await site.run("pages.build_page", {
      page: { pageId },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} probe ${n}`,
          description: "What the render probe read for the page.",
          kind: "content",
          html: `<ul>{{#${RENDER_PROBE_SOURCE}}}<li>{{text}}</li>{{/${RENDER_PROBE_SOURCE}}}</ul>`,
          fields: [],
          content: { source: "inline", values: {} },
        },
      ],
    });
    probe.pages.push(pageId);
  }
  probe.quiet = await site.page("probe-quiet");
  await site.body(probe.quiet, "No probe here", null);
  probe.group = crypto.randomUUID();
  probe.otherGroup = crypto.randomUUID();
  const [p1, p2, p3] = probe.pages as [string, string, string];
  await asPlugin(RENDER_PROBE_SLUG, async (tx) => {
    await tx`UPDATE pages SET first_published_at = now() - interval '2 days'
             WHERE id IN (${p1}::uuid, ${p2}::uuid, ${p3}::uuid, ${probe.quiet}::uuid)`;
    for (const [pageId, code] of [
      [p1, "a"],
      [p2, "b"],
      [p3, "a"],
      [probe.quiet, "b"],
    ] as const)
      await tx`INSERT INTO plugin_render_probe.mine (page_id, text, label_code)
               VALUES (${pageId}::uuid, ${`own ${pageId.slice(0, 4)}`}, ${code})`;
    for (const [pageId, group] of [
      [p1, probe.group],
      [p2, probe.group],
      [p3, probe.otherGroup],
    ] as const)
      await tx`INSERT INTO plugin_render_probe.grouped (page_id, group_id, text)
               VALUES (${pageId}::uuid, ${group}::uuid, ${`member ${pageId.slice(0, 4)}`})`;
    await tx`INSERT INTO plugin_render_probe.labels (code, text) VALUES ('a', 'Label A'), ('b', 'Label B')`;
    await tx`INSERT INTO plugin_render_probe.fixed (key, text) VALUES ('banner', 'Banner'), ('other', 'Not read')`;
    await tx`INSERT INTO plugin_render_probe.prefixed (key, text) VALUES ('tip:1', 'Tip one'), ('note:1', 'Not a tip')`;
    await tx`INSERT INTO plugin_render_probe.whole (text) VALUES ('Every page')`;
  });
  for (const [k, text] of [
    ["a", "Kopf A"],
    ["b", "Kopf B"],
  ] as const) {
    const { moduleId } = await site.run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-kopf-${k}`,
      displayName: `${PFX} Kopf ${k}`,
      description: "A German header.",
      kind: "chrome",
      html: `<p class="kopf">${text}</p>`,
      fields: [],
    });
    chrome[k] = moduleId;
  }
  // A content whose local list both language versions of the about page show.
  local.item = crypto.randomUUID();
  const fields = JSON.stringify([
    { name: "links", kind: "list", listType: "links", bind: "local", label: "Links" },
  ]);
  const values = JSON.stringify({
    links: [
      {
        id: local.item,
        node: "link",
        // A page with a German version: the entry shows in German until hidden.
        values: { label: "Local entry", link: { href: `caelo:page/${site.ids.about}` } },
      },
    ],
  });
  local.instance = await site.sql(async (tx) => {
    const [mod] = (await tx`
      INSERT INTO modules (slug, display_name, type, html, fields)
      VALUES (${`${PFX}-local`}, ${`${PFX} local`}, ${`${PFX}-local`},
              '<ul class="local">{{#links}}<li>{{label}}</li>{{/links}}</ul>', (${fields}::text)::jsonb)
      RETURNING id::text AS id`) as { id: string }[];
    const [ci] = (await tx`
      INSERT INTO content_instances (module_id, "values")
      VALUES (${mod?.id}::uuid, (${values}::text)::jsonb)
      RETURNING id::text AS id`) as { id: string }[];
    for (const pageId of [site.ids.about, site.ids.ueber])
      await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
               VALUES (${pageId}::uuid, 'content', 5, ${mod?.id}::uuid, ${ci?.id}::uuid, 'synced')`;
    return ci?.id as string;
  });
}

afterAll(async () => {
  setRenderReadMappingOffForTest(null);
  resetPluginHost();
  await site.close();
  await dropPluginSchemas();
});

/** A talk page as the last Stage serves it. */
function talk(name: "talk1" | "talk2"): string {
  return readFileSync(
    join(site.root, "output/staging/current", `${PFX}-${name}`, "index.html"),
    "utf8",
  );
}

/** {@link mutateAndCompare} without the sample check: what is built is what the plan says. */
async function unsampled(mutate: () => Promise<unknown>): Promise<OracleStagePlan> {
  process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
  try {
    return await mutateAndCompare(mutate);
  } finally {
    delete process.env.CAELO_STAGE_SAMPLE_PAGES;
  }
}

/** The plugin tables written since `mark`, by physical name. */
async function writtenTables(mark: string): Promise<string[]> {
  const rows = (await site.sql(
    (tx) => tx`
      SELECT DISTINCT table_name FROM entity_changes
      WHERE created_at > ${mark}::timestamptz AND chat_branch_id IS NULL
        AND kind = 'plugin_storage'
      ORDER BY 1`,
  )) as { table_name: string }[];
  return rows.map((r) => r.table_name);
}

/** One render-read kind's proof (see {@link preciseRead}). */
interface Proof {
  /** The plugin tables the change writes (`plugin_<slug>.<table>`), each read the proven way. */
  readonly tables: readonly string[];
  /** The change; each round changes what the pages show again. */
  readonly mutate: (round: 1 | 2 | 3) => Promise<unknown>;
  /** The pages the kind claims the change reaches, read before it. */
  readonly reach: () => Promise<string[]>;
}

/**
 * #1880 — a render-read kind's proof (`PRECISE_RENDER_READS` names it):
 *
 * 1. the change writes exactly `tables`, each read the proven way;
 * 2. its Stage builds exactly the pages the kind claims (`reach`), with no
 *    sample, and equals a build of every page;
 * 3. the negative control: the same kind of change again, with the kind's
 *    mapping switched off (`setRenderReadMappingOffForTest`), builds none of
 *    those pages and no longer equals a build of every page. So the proof
 *    reaches its pages by this kind and no other.
 *
 * A third change, with the mapping back, builds the same pages again and so
 * puts the site and its record right (the next proof's Stage is compared
 * with a build of every page).
 */
function preciseRead(name: string, kind: RenderReadKind, proof: Proof, timeout = 600_000): void {
  it(
    name,
    async () => {
      const kinds = renderReadKindsByTable();
      for (const t of proof.tables)
        expect({ t, read: kinds.get(t)?.includes(kind) }).toEqual({ t, read: true });
      const reach = (await proof.reach()).sort();
      expect(reach.length).toBeGreaterThan(0);
      process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
      try {
        const mark = await site.journalMark();
        await proof.mutate(1);
        expect(await writtenTables(mark)).toEqual([...proof.tables].sort());
        const staged = await site.stage();
        console.log(`[t1881p] ${kind}: ${JSON.stringify(staged.plan)}`);
        expect(staged.plan.kind).toBe("incremental");
        expect(await site.builtPages(staged.runId)).toEqual(reach);
        await site.expectOracleEquals(staged);
        setRenderReadMappingOffForTest(kind);
        try {
          await proof.mutate(2);
          const blind = await site.stage();
          const built = await site.builtPages(blind.runId);
          expect({ kind, reached: reach.filter((p) => built.includes(p)) }).toEqual({
            kind,
            reached: [],
          });
          expect({ kind, differs: await site.oracleDiffers(blind) }).toEqual({
            kind,
            differs: true,
          });
        } finally {
          setRenderReadMappingOffForTest(null);
        }
        await proof.mutate(3);
        const healed = await site.stage();
        expect(await site.builtPages(healed.runId)).toEqual(reach);
      } finally {
        delete process.env.CAELO_STAGE_SAMPLE_PAGES;
      }
    },
    timeout,
  );
}

/** Run a plugin operation as the Owner panel would; throws on refusal. */
async function plugin(slug: string, operationName: string, args: unknown): Promise<unknown> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: ORACLE_SYS.actorId },
    pluginSlug: slug,
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${slug}.${operationName}: ${r.error.message}`);
  return r.value;
}

/** Stage after `mutate` and compare the Stage with the oracle; returns the plan. */
async function mutateAndCompare(mutate: () => Promise<unknown>): Promise<OracleStagePlan> {
  await mutate();
  const staged = await site.stage();
  console.log(`[t1881p] plan: ${JSON.stringify(staged.plan)}`);
  await site.expectOracleEquals(staged);
  return staged.plan;
}

describe("#1881 — with every shipped plugin and two languages, an incremental Stage equals a build of every page", () => {
  it("the first Stage", async () => {
    const plan = await mutateAndCompare(async () => {});
    expect(plan.kind).toBe("full");
    // The first build makes the share images' renditions (media variants):
    // since #1960 the next one builds only the pages that show those images.
    expect(await mutateAndCompare(async () => {})).toMatchObject({ kind: "incremental" });
  }, 300_000);

  it("nothing changed: nothing is built", async () => {
    // No sample: every page is kept, the story too, whose JSON-LD image
    // only its entries name (review of #1927).
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    try {
      expect(await mutateAndCompare(async () => {})).toMatchObject({
        kind: "incremental",
        rendered: 0,
      });
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
    const story = readFileSync(
      join(site.root, "output/staging/current", `${PFX}-story`, "index.html"),
      "utf8",
    );
    const graph =
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(story)?.[1] ?? "";
    const image = /\/(_assets\/[^"]+)"/.exec(graph)?.[1];
    expect(image).toBeDefined();
    // The kept story's image is part of the build (the oracle also
    // compared the file lists).
    expect(existsSync(join(site.root, "output/staging/current", image as string))).toBe(true);
  }, 300_000);

  // #1880 — one proof per render-read kind (PRECISE_RENDER_READS), each on
  // a table read that way, each with its negative control.
  const PROBE = "plugin_render_probe";
  const INTL = "plugin_international_site";
  const probed = (sqlText: (tx: SQL) => Promise<unknown>) => asPlugin(RENDER_PROBE_SLUG, sqlText);

  preciseRead("a page's own row: that page only", "page", {
    tables: [`${PROBE}.mine`],
    mutate: (round) =>
      probed(
        (tx) => tx`UPDATE plugin_render_probe.mine SET text = ${`own, edit ${round}`}
                   WHERE page_id = ${probe.pages[0]}::uuid`,
      ),
    reach: async () => {
      const key = readKey.pluginRow(
        pluginIdOf(RENDER_PROBE_SLUG),
        "mine",
        "page_id",
        probe.pages[0] as string,
      );
      expect(await site.recording(key)).toEqual([probe.pages[0]]);
      return [probe.pages[0] as string];
    },
  });

  preciseRead("a row joins a page group: the group's pages only", "group", {
    tables: [`${PROBE}.grouped`],
    // A row of a page no page shows: only its group reaches pages.
    mutate: (round) =>
      probed((tx) =>
        round === 1
          ? tx`INSERT INTO plugin_render_probe.grouped (page_id, group_id, text)
               VALUES (gen_random_uuid(), ${probe.group}::uuid, 'joined')`
          : tx`UPDATE plugin_render_probe.grouped SET text = ${`joined, edit ${round}`}
               WHERE text LIKE 'joined%'`,
      ),
    reach: async () => {
      const group = [probe.pages[0], probe.pages[1]].sort() as string[];
      const key = readKey.pluginRow(
        pluginIdOf(RENDER_PROBE_SLUG),
        "grouped",
        "group_id",
        probe.group,
      );
      expect(await site.recording(key)).toEqual(group);
      return group;
    },
  });

  const showsProbe = async (key: string) => {
    expect(await site.recording(key)).toEqual([...probe.pages].sort());
    return [...probe.pages].sort();
  };
  preciseRead("a row of a fixed key: the pages that read it", "value", {
    tables: [`${PROBE}.fixed`],
    mutate: (round) =>
      probed(
        (tx) =>
          tx`UPDATE plugin_render_probe.fixed SET text = ${`Banner, edit ${round}`} WHERE key = 'banner'`,
      ),
    reach: () =>
      showsProbe(readKey.pluginRow(pluginIdOf(RENDER_PROBE_SLUG), "fixed", "key", "banner")),
  });

  preciseRead("a row of a key prefix: the pages that read the prefix", "prefix", {
    tables: [`${PROBE}.prefixed`],
    mutate: (round) =>
      probed(
        (tx) =>
          tx`UPDATE plugin_render_probe.prefixed SET text = ${`Tip one, edit ${round}`} WHERE key = 'tip:1'`,
      ),
    reach: () =>
      showsProbe(readKey.pluginRowPrefix(pluginIdOf(RENDER_PROBE_SLUG), "prefixed", "key", "tip:")),
  });

  preciseRead("a row of a table read whole: the pages that read the table", "table", {
    tables: [`${PROBE}.whole`],
    mutate: (round) =>
      probed(
        (tx) => tx`UPDATE plugin_render_probe.whole SET text = ${`Every page, edit ${round}`}`,
      ),
    reach: () => showsProbe(pluginTableKey(pluginIdOf(RENDER_PROBE_SLUG), "whole")),
  });

  preciseRead("a language's own header: that language's pages", "language", {
    tables: [`${INTL}.chrome_variants`],
    mutate: (round) =>
      plugin("international-site", "set_chrome_variants", {
        variants: [
          {
            targetKey: `layout:${site.layoutId}:header:0`,
            localeCode: "de",
            moduleId: round === 2 ? chrome.b : chrome.a,
          },
        ],
      }),
    reach: async () => {
      // Every page of the language, and only those: the German version.
      const key = readKey.pluginRow(
        pluginIdOf("international-site"),
        "chrome_variants",
        "locale_code",
        "de",
      );
      expect(await site.recording(key)).toEqual([site.ids.ueber]);
      return [site.ids.ueber as string];
    },
  });

  preciseRead(
    "a content's local list entry translated into German: the pages that show the content",
    "address",
    {
      tables: [`${INTL}.list_value_translations`],
      mutate: (round) =>
        asPlugin("international-site", (tx) =>
          round === 1
            ? tx`INSERT INTO plugin_international_site.list_value_translations
                   (locale_code, address, target, value, source_hash, status)
                 VALUES ('de', ${`instance/${local.instance}/links/item/${local.item}/label`},
                         ${`instance:${local.instance}`}, 'Lokaler Eintrag', '', 'translated')`
            : tx`UPDATE plugin_international_site.list_value_translations SET value = ${`Eintrag ${round}`}
                 WHERE address = ${`instance/${local.instance}/links/item/${local.item}/label`}`,
        ),
      reach: async () => {
        // The German version: the default language asks no overlay.
        const pages = [site.ids.ueber as string];
        const key = readKey.pluginRowUnit(
          pluginIdOf("international-site"),
          "list_value_translations",
          "address",
          `instance/${local.instance}`,
        );
        expect(await site.recording(key)).toEqual(pages);
        return pages;
      },
    },
  );

  it("a column no point reads: no page is built, and no point sees it", async () => {
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    try {
      const mark = await site.journalMark();
      await asPlugin(
        RENDER_PROBE_SLUG,
        (tx) =>
          tx`UPDATE plugin_render_probe.mine SET secret = 'changed' WHERE page_id = ${probe.pages[0]}::uuid`,
      );
      expect(await writtenTables(mark)).toEqual(["plugin_render_probe.mine"]);
      const staged = await site.stage();
      expect(staged.plan).toMatchObject({ kind: "incremental", rendered: 0 });
      await site.expectOracleEquals(staged);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
    const html = readFileSync(
      join(site.root, "output/staging/current", `${PFX}-probe1`, "index.html"),
      "utf8",
    );
    expect(html).toContain("columns: created_at,id,label_code,page_id,text");
    expect(html).not.toContain("secret");
  }, 300_000);

  // Review of #1880 — a translation's status (or fingerprint) is no column
  // a render point sees nor one the language switcher reads: the draft
  // feed marking a version needs_update (draft-feed.ts) builds no page.
  // The about page and its German version show the switcher, so each
  // records the other's address, which reads page_variants by group and
  // is recorded as the whole table (render-own-rows.ts addressKeyTemplate):
  // its table key, which every change names, is what the rule holds back.
  it("a translation's status only: no page is built, though the switcher's pages read the table", async () => {
    const intl = pluginIdOf("international-site");
    expect(await site.recording(pluginTableKey(intl, "page_variants"))).toEqual(
      expect.arrayContaining([site.ids.about, site.ids.ueber]),
    );
    const status = (value: string) =>
      asPlugin(
        "international-site",
        (tx) =>
          tx`UPDATE plugin_international_site.page_variants
             SET translation_status = ${value} WHERE page_id = ${site.ids.ueber}::uuid`,
      );
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    try {
      const mark = await site.journalMark();
      await status("needs_update");
      expect(await writtenTables(mark)).toEqual(["plugin_international_site.page_variants"]);
      const staged = await site.stage();
      expect(staged.plan).toMatchObject({ kind: "incremental", rendered: 0 });
      expect(await site.builtPages(staged.runId)).toEqual([]);
      await site.expectOracleEquals(staged);
      // The negative control: with the rule off (as before it), the same
      // kind of update builds the pages that show the switcher.
      setUnseenColumnsOffForTest(true);
      try {
        await status("up_to_date");
        const blind = await site.stage();
        expect(await site.builtPages(blind.runId)).toEqual(
          expect.arrayContaining([site.ids.about, site.ids.ueber]),
        );
      } finally {
        setUnseenColumnsOffForTest(false);
      }
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 300_000);

  // Epic #1893 — a declared source's changed row reaches the pages that
  // show it, by its key; the pages the change does not reach keep their
  // files, and their regions stay with the run (the oracle compares them).
  it("a comment approved between Stages: only its page is built again", async () => {
    const plan = await unsampled(async () => {
      const r = await runPluginOperation({
        invocation: { origin: "owner-panel", actorId: ORACLE_SYS.actorId },
        pluginSlug: "comments",
        operationName: "post_team",
        args: { page: site.ids.talk1, authorName: "Approved Ada", content: "Hello" },
      });
      if (!r.ok) throw new Error(`post_team: ${r.error.message}`);
    });
    expect(plan).toMatchObject({ kind: "incremental", rendered: 1, reasons: { keys: 1 } });
    expect(talk("talk1")).toContain("Approved Ada");
  }, 300_000);

  it("an imported comment: the Stage that stamps it builds its page, and only it", async () => {
    const plan = await unsampled(async () => {
      const bytes = new TextEncoder().encode(
        [
          "sourceKey,parentKey,page,authorName,content,submittedAt",
          `old:1,,/${PFX}-talk2,Imported Ivo,From the old site,2019-05-04T10:00:00Z`,
        ].join("\n"),
      );
      const key = `data-uploads/${PFX}/${crypto.randomUUID()}`;
      await getMediaStorage().put(key, bytes, "application/octet-stream");
      const { uploadId } = await site.run<{ uploadId: string }>(
        "data_uploads.record",
        {
          filename: "comments.csv",
          format: "csv",
          byteSize: bytes.byteLength,
          sha256: "0".repeat(64),
          storageKey: key,
        },
        ORACLE_HUMAN,
      );
      const r = await runDataImport(
        { registry: site.registry, adapter: site.adapter, storage: getMediaStorage },
        {
          ctx: ORACLE_HUMAN,
          invocation: { origin: "owner-panel", actorId: ORACLE_HUMAN.actorId },
        },
        { kind: "comments", uploadIds: [uploadId], sourceLabel: "WordPress old.example.com" },
      );
      if (!r.ok) throw new Error(r.message);
    });
    expect(plan).toMatchObject({ kind: "incremental", rendered: 1, reasons: { keys: 1 } });
    expect(talk("talk2")).toContain("Imported Ivo");
  }, 300_000);

  // Fourth review of #1883 — over runs that stop: a page a stopped run
  // recorded keeps the regions that run stored (the oracle compares them;
  // they were lost when a build stored its regions only at its end), and
  // an import a run stamped as it began, then stopped at its setup, reaches
  // its page in the run that continues it (no later run stamps it again;
  // here its rows' own journal keys reach the page too, the planner's unit
  // test holds the stamp's keys per run).
  it("a Stage that stops after a comment, then one that stamps an import and stops: the Stage that continues them equals the oracle", async () => {
    /** A Stage that stops once `after` transactions committed; how far it got. */
    const stopped = async (after: number): Promise<string> => {
      process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
      process.env.CAELO_TEST_BUILD_STOP_AFTER = String(after);
      try {
        await site.stage();
      } catch (e) {
        return String(e);
      } finally {
        delete process.env.CAELO_STAGE_SAMPLE_PAGES;
        delete process.env.CAELO_TEST_BUILD_STOP_AFTER;
      }
      throw new Error(`the Stage did not stop after ${after} transactions`);
    };
    const posted = await runPluginOperation({
      invocation: { origin: "owner-panel", actorId: ORACLE_SYS.actorId },
      pluginSlug: "comments",
      operationName: "post_team",
      args: { page: site.ids.talk1, authorName: "Approved Abe", content: "Hi" },
    });
    if (!posted.ok) throw new Error(`post_team: ${posted.error.message}`);
    // Runs that each record one batch (its rows commit with the chunk
    // after it), until one recorded the page: its regions are that run's.
    const recordedByChain = async (): Promise<boolean> =>
      (
        await site.sql(
          (tx) => tx`SELECT 1 FROM stage_page_records r
                     JOIN stage_build_progress p ON p.target_id = r.target_id
                     WHERE r.target_id = ${site.stagingTargetId}::uuid
                       AND r.page_id = ${site.ids.talk1}::uuid AND r.run_id = ANY(p.run_ids)`,
        )
      ).length > 0;
    for (let run = 0; !(await recordedByChain()); run += 1) {
      if (run === 6) throw new Error("no stopped run recorded the commented page");
      expect(await stopped(4)).toMatch(/pages it planned were built/);
    }
    const bytes = new TextEncoder().encode(
      [
        "sourceKey,parentKey,page,authorName,content,submittedAt",
        `old:2,,/${PFX}-talk2,Imported Ines,From the old site,2019-05-05T10:00:00Z`,
      ].join("\n"),
    );
    const key = `data-uploads/${PFX}/${crypto.randomUUID()}`;
    await getMediaStorage().put(key, bytes, "application/octet-stream");
    const { uploadId } = await site.run<{ uploadId: string }>(
      "data_uploads.record",
      {
        filename: "comments.csv",
        format: "csv",
        byteSize: bytes.byteLength,
        sha256: "0".repeat(64),
        storageKey: key,
      },
      ORACLE_HUMAN,
    );
    const imported = await runDataImport(
      { registry: site.registry, adapter: site.adapter, storage: getMediaStorage },
      {
        ctx: ORACLE_HUMAN,
        invocation: { origin: "owner-panel", actorId: ORACLE_HUMAN.actorId },
      },
      { kind: "comments", uploadIds: [uploadId], sourceLabel: "WordPress old.example.com" },
    );
    if (!imported.ok) throw new Error(imported.message);
    // The run stamps the import as it begins, and stops before any page.
    expect(await stopped(1)).toMatch(/0 of the \d+ pages it planned were built/);
    const plan = await unsampled(async () => {});
    expect(plan).toMatchObject({ kind: "incremental" });
    expect(talk("talk1")).toContain("Approved Abe");
    expect(talk("talk2")).toContain("Imported Ines");
  }, 300_000);

  it("a popular query approved: the pages that show the popular queries are built again", async () => {
    const plan = await unsampled(async () => {
      const r = await runPluginOperation({
        invocation: { origin: "owner-panel", actorId: ORACLE_SYS.actorId },
        pluginSlug: "site-search",
        operationName: "decide_popular",
        args: { id: site.ids.popular, decision: "approved" },
      });
      if (!r.ok) throw new Error(`decide_popular: ${r.error.message}`);
    });
    expect(plan).toMatchObject({ kind: "incremental", rendered: 2 });
    for (const name of ["talk1", "talk2"] as const) expect(talk(name)).toContain("opening hours");
  }, 300_000);

  it("a consent category reworded: the page listing the categories", async () => {
    // Its list source reads the categories whole (renderOwnRows): only the
    // page that shows the source is built again.
    const plan = await unsampled(() =>
      plugin("consent-manager", "describe_categories", {
        categories: [{ key: "necessary", description: "Reworded: what the site needs to run." }],
      }),
    );
    expect(plan).toMatchObject({ kind: "incremental", rendered: 1 });
    expect(
      readFileSync(
        join(site.root, "output/staging/current", `${PFX}-privacy`, "index.html"),
        "utf8",
      ),
    ).toContain("Reworded: what the site needs to run.");
  }, 300_000);

  it("one page's content", async () => {
    await mutateAndCompare(() => site.body(site.ids.team as string, "The team, again", null));
  }, 300_000);

  it("the translated page's title", async () => {
    await mutateAndCompare(() =>
      site.run("pages.update", { pageId: site.ids.about, title: "About the company" }),
    );
  }, 300_000);

  it("a new page", async () => {
    await mutateAndCompare(async () => {
      site.ids.n9 = await site.page("n9", { parentPageId: site.ids.news });
    });
  }, 300_000);

  it("the shared menu", async () => {
    await mutateAndCompare(() =>
      site.run("lists.upsert_many", {
        lists: [site.menu([["Start", site.ids.home as string]])],
      }),
    );
  }, 300_000);

  it("a German version's text: the version and the pages that show it, not the site", async () => {
    // A translation edit: the German page's copy and title, and its
    // translation's state (a column no render point reads).
    const plan = await mutateAndCompare(async () => {
      await site.body(site.ids.ueber as string, "Über die Firma", site.ids.team ?? null);
      await site.run("pages.update", { pageId: site.ids.ueber, title: "Über die Firma" });
      await site.sql(async (tx) => {
        const [p] =
          (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`) as {
            id: string;
          }[];
        await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${p?.id}', true)`);
        await tx`UPDATE plugin_international_site.page_variants
                 SET translation_status = 'up_to_date' WHERE page_id = ${site.ids.ueber}::uuid`;
      });
    });
    expect(plan.kind).toBe("incremental");
    // The pages the plan keeps: the sample check rebuilds a random part of
    // them (`sampled`), which may be all of them on a site this small.
    if (plan.kind === "incremental") expect(plan.kept + plan.sampled).toBeGreaterThan(0);
  }, 300_000);

  it("a page joins a language group: its group's versions and the pages that show them", async () => {
    // The team page gets a German version: a new page first (its own
    // Stage), then it joins the team page's group.
    site.ids.teamDe = await site.page("team-de");
    await site.sql(
      (tx) =>
        tx`UPDATE pages SET first_published_at = now() - interval '2 days' WHERE id = ${site.ids.teamDe}::uuid`,
    );
    await mutateAndCompare(async () => {});
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "link_page_variants", {
        groupPageId: site.ids.team,
        pageId: site.ids.teamDe,
        localeCode: "de",
      }),
    );
    expect(plan.kind).toBe("incremental");
    // Kept or sampled: the plan did not build the site (see above).
    if (plan.kind === "incremental") expect(plan.kept + plan.sampled).toBeGreaterThan(0);
  }, 300_000);

  it("the German header made the language's own: the German pages only", async () => {
    const plan = await unsampled(() =>
      plugin("international-site", "set_chrome_variants", {
        variants: [{ targetKey: `layout:${site.layoutId}:header:0`, localeCode: "de" }],
      }),
    );
    // The two German versions (the about page's and the team page's). The
    // pages that show the never-published news page are not built since
    // #1954: its date no longer moves with every Stage's start. No English
    // page reads the German chrome.
    expect(plan).toMatchObject({ kind: "incremental", rendered: 2 });
  }, 300_000);

  it("a language's share image: the pages that ask for one", async () => {
    // The image first: a new media file, and its renditions at the next
    // Stage, are kinds a Stage does not follow page by page yet.
    const image = await site.media("share-de");
    await mutateAndCompare(async () => {});
    await mutateAndCompare(async () => {});
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "set_locale_share_image", { localeCode: "de", mediaId: image }),
    );
    expect(plan.kind).toBe("incremental");
  }, 300_000);

  it("review of #1972 — a language's share image made a reference image fails its pages; made a library image again, those pages show it (negative control: without the media keys they keep the failure)", async () => {
    const image = await site.media("share-de-refused");
    const visibility = (v: "library" | "reference") =>
      site.run("media.set_visibility", { assetId: image, visibility: v }, ORACLE_HUMAN);
    /** The pages whose record holds the image's refusal. */
    const refusing = async (): Promise<string[]> =>
      (
        (await site.sql(
          (tx) => tx`SELECT page_id::text AS id FROM stage_page_records
                     WHERE target_id = ${site.stagingTargetId}::uuid
                       AND entries::text LIKE '%share-images.image:media-reference%'
                     ORDER BY 1`,
        )) as { id: string }[]
      ).map((r) => r.id);
    // The image as the German default, its renditions made.
    await mutateAndCompare(() =>
      plugin("international-site", "set_locale_share_image", { localeCode: "de", mediaId: image }),
    );
    await mutateAndCompare(async () => {});
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    try {
      await visibility("reference");
      await site.expectOracleEquals(await site.stage());
      const failing = await refusing();
      expect(failing.length).toBeGreaterThan(0);
      // The refused image is read by the pages it was refused on.
      for (const pageId of failing)
        expect(await site.recording(readKey.media(image))).toContain(pageId);
      await visibility("library");
      const healed = await site.stage();
      expect(healed.plan.kind).toBe("incremental");
      const built = await site.builtPages(healed.runId);
      expect({ unbuilt: failing.filter((p) => !built.includes(p)) }).toEqual({ unbuilt: [] });
      await site.expectOracleEquals(healed);
      expect(await refusing()).toEqual([]);
      // The negative control: the same round trip, the media keys taken
      // from the Stage that lifts the refusal.
      await visibility("reference");
      await site.expectOracleEquals(await site.stage());
      expect(await refusing()).toEqual(failing);
      await visibility("library");
      await site.run("stage_build.drain_changes", { targetId: site.stagingTargetId });
      const taken = (await site.sql(
        (tx) => tx`DELETE FROM stage_changed_keys
                   WHERE target_id = ${site.stagingTargetId}::uuid AND key LIKE 'media:%'
                   RETURNING key`,
      )) as { key: string }[];
      expect(taken.length).toBeGreaterThan(0);
      const blind = await site.stage();
      const blindBuilt = await site.builtPages(blind.runId);
      expect({ reached: failing.filter((p) => blindBuilt.includes(p)) }).toEqual({ reached: [] });
      expect(await refusing()).toEqual(failing);
      expect(await site.oracleDiffers(blind)).toBe(true);
      await site.expectOracleEquals(
        await site.stage({ rebuildAll: { reason: "after a media negative control" } }),
      );
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 600_000);

  it("review of #1972 — the German header's own image made a reference image fails the German pages; made a library image again, they read exactly that image (negative control: without each page's media key they keep the failure)", async () => {
    const image = await site.media("header-de-logo");
    const target = `layout:${site.layoutId}:header:0`;
    const { moduleId } = await site.run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-header-de-logo`,
      displayName: `${PFX} German header with a logo`,
      description: "The German header: the logo.",
      kind: "chrome",
      html: '<div class="logo-de"><img src="{{logo}}" alt="Logo"></div>',
      fields: [{ name: "logo", kind: "image", label: "Logo" }],
    });
    const saved = (
      (await asPlugin(
        "international-site",
        (tx) =>
          tx`SELECT values FROM plugin_international_site.chrome_variants
           WHERE target_key = ${target} AND locale_code = 'de'`,
      )) as { values: Record<string, unknown> }[]
    )[0]?.values;
    if (!saved) throw new Error("the German header is not the language's own");
    const visibility = (v: "library" | "reference") =>
      site.run("media.set_visibility", { assetId: image, visibility: v }, ORACLE_HUMAN);
    /** The pages whose record holds the German header's refused image. */
    const refusing = async (): Promise<string[]> =>
      (
        (await site.sql(
          (tx) => tx`SELECT page_id::text AS id FROM stage_page_records
                     WHERE target_id = ${site.stagingTargetId}::uuid
                       AND entries::text LIKE ${`%content-variants.layout:header:0/logo:media-reference@${image}%`}
                     ORDER BY 1`,
        )) as { id: string }[]
      ).map((r) => r.id);
    // The German header swapped for the logo module, its renditions made.
    await mutateAndCompare(() =>
      plugin("international-site", "set_chrome_variants", {
        variants: [
          {
            targetKey: target,
            localeCode: "de",
            moduleId,
            values: { logo: `caelo:media/${image}` },
          },
        ],
      }),
    );
    await mutateAndCompare(async () => {});
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    try {
      await visibility("reference");
      await site.expectOracleEquals(await site.stage());
      const failing = await refusing();
      expect(failing.length).toBeGreaterThan(0);
      // Each reads that image, by its id: no other media key.
      for (const pageId of failing) {
        expect(await site.recording(readKey.media(image))).toContain(pageId);
        expect(await site.recording("media:*")).not.toContain(pageId);
      }
      await visibility("library");
      const healed = await site.stage();
      expect(healed.plan.kind).toBe("incremental");
      expect({ built: await site.builtPages(healed.runId) }).toEqual({ built: failing });
      await site.expectOracleEquals(healed);
      expect(await refusing()).toEqual([]);
      // The negative control: the same round trip with only those pages'
      // key of that image taken from their record.
      await visibility("reference");
      await site.expectOracleEquals(await site.stage());
      expect(await refusing()).toEqual(failing);
      await site.sql(async (tx) => {
        await tx`UPDATE stage_page_deps SET deps = array_remove(deps, ${readKey.media(image)})
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ANY(${failing}::uuid[])`;
        await tx`DELETE FROM stage_page_dep_keys
                 WHERE target_id = ${site.stagingTargetId}::uuid AND key = ${readKey.media(image)}
                   AND page_id = ANY(${failing}::uuid[])`;
      });
      expect((await site.keyRowsDrift()).deps).toEqual([0, 0]);
      await visibility("library");
      const blind = await site.stage();
      const blindBuilt = await site.builtPages(blind.runId);
      expect({ reached: failing.filter((p) => blindBuilt.includes(p)) }).toEqual({ reached: [] });
      expect(await refusing()).toEqual(failing);
      expect(await site.oracleDiffers(blind)).toBe(true);
      await site.expectOracleEquals(
        await site.stage({
          rebuildAll: { reason: "after a content-variant image negative control" },
        }),
      );
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
    // The German header as it was, for the tests after this one.
    await mutateAndCompare(() =>
      plugin("international-site", "set_chrome_variants", {
        variants: [{ targetKey: target, localeCode: "de", values: saved }],
      }),
    );
  }, 600_000);

  it("the default language gets its prefix: every page that reads the setting", async () => {
    // The URL shape of the default language (`prefix_default_locale`): the
    // addresses move with the Owner's URL migration; every page's
    // annotations read the setting.
    // The share image's renditions, made by the last Stage, first.
    await mutateAndCompare(async () => {});
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "set_locales", {
        locales: [
          { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: true },
          { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
        ],
        prefixDefaultLocale: true,
      }),
    );
    expect(plan.kind).toBe("incremental");
  }, 300_000);

  it("a language renamed: every page", async () => {
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "set_locales", {
        locales: [
          { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: true },
          { code: "de", displayName: "German", urlStrategy: "subdirectory", isDefault: false },
        ],
      }),
    );
    expect(plan.kind).toBe("incremental");
  }, 300_000);

  it("a menu entry hidden in German: the pages that show the menu", async () => {
    const [list] = (await site.sql(
      (tx) => tx`SELECT items FROM lists WHERE id = ${site.menuListId}::uuid`,
    )) as { items: { id: string }[] }[];
    const item = list?.items[0]?.id as string;
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "set_list_item_visibility", {
        items: [
          { localeCode: "de", address: `list/${site.menuListId}/item/${item}`, hidden: true },
        ],
      }),
    );
    expect(plan.kind).toBe("incremental");
  }, 300_000);

  it("a German version leaves its group: every page that read the groups", async () => {
    const plan = await mutateAndCompare(() =>
      plugin("international-site", "unlink_page_variants", { pageId: site.ids.teamDe }),
    );
    expect(plan.kind).toBe("incremental");
  }, 300_000);

  // #1970 — a German page that shows the language switcher overlays a
  // plugin source (`overlayUnit:source/language_links`). Its overlay reads
  // the source's translations and the languages only (international-site's
  // `units.source`, which Caelo enforces: it asks the sources in a
  // list-resolve call of their own, held to those reads), not every page's
  // own rows (`placements:*`) or link face (`targets:*`). So another page's
  // title reaches it not at all, another page's address only when its
  // switcher links that page (`target:<page>`, the switcher's own record).
  it("another page's title or address: a German page with the switcher follows only the pages it links", async () => {
    /** A page and its German version, both showing the switcher; the version the shared menu too. */
    const pair = async (en: string, de: string): Promise<void> => {
      site.ids[en] = await site.page(en);
      site.ids[de] = await site.page(de);
      await site.sql(
        (tx) =>
          tx`UPDATE pages SET first_published_at = now() - interval '2 days'
             WHERE id IN (${site.ids[en]}::uuid, ${site.ids[de]}::uuid)`,
      );
      await plugin("international-site", "link_page_variants", {
        groupPageId: site.ids[en],
        pageId: site.ids[de],
        localeCode: "de",
      });
      // As on a site whose header shows the menu (the German header here is
      // the language's own since an earlier test): the version's batch
      // asks list resolve for German.
      await site.run("pages.build_page", {
        page: { pageId: site.ids[de] },
        modules: [
          {
            blockName: "content",
            displayName: `${PFX} ${de} menu`,
            description: "The main menu, in the page.",
            kind: "content",
            html: '<nav class="menu">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav>',
            fields: [
              {
                name: "menu",
                kind: "list",
                label: "Menu",
                listType: "links",
                bind: "shared",
                list: `caelo:list/${site.menuListId}`,
              },
            ],
            content: { source: "inline", values: {} },
          },
        ],
      });
      await site.run("modules.insert_from_plugin_template", {
        plugin: "international-site",
        template: "language-switcher",
        displayName: `${PFX} ${en} switcher`,
        place: {
          target: { kind: "pages", pageIds: [site.ids[en], site.ids[de]] },
          blockName: "content",
          position: "bottom",
        },
      });
    };
    await pair("contact", "kontakt");
    await pair("help", "hilfe");
    await mutateAndCompare(async () => {});
    const contact = site.ids.contact as string;
    const kontakt = site.ids.kontakt as string;
    const hilfe = site.ids.hilfe as string;
    expect(await site.recording(readKey.overlayUnit("source/language_links"))).toEqual(
      expect.arrayContaining([kontakt, hilfe]),
    );
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    let round = 0;
    const staged = async (change: () => Promise<unknown>) => {
      await change();
      const run = await site.stage();
      return { run, built: await site.builtPages(run.runId) };
    };
    const retitle = () =>
      staged(() =>
        site.run("pages.update", { pageId: site.ids.story, title: `Page story ${++round}` }),
      );
    const move = () =>
      staged(() =>
        site.run("pages.update", { pageId: contact, slug: `${PFX}-contact-${++round}` }),
      );
    try {
      // A title is a page's own row (`placements:*`), not its link face.
      const titled = await retitle();
      expect(titled.run.plan.kind).toBe("incremental");
      expect(titled.built).toContain(site.ids.story);
      expect(titled.built).not.toContain(kontakt);
      expect(titled.built).not.toContain(hilfe);
      await site.expectOracleEquals(titled.run);
      // An address is a link face (`targets:*`, `target:<page>`): the
      // switchers that link the page follow it, and no other.
      const moved = await move();
      expect(moved.built).toEqual(expect.arrayContaining([contact, kontakt]));
      expect(moved.built).not.toContain(hilfe);
      await site.expectOracleEquals(moved.run);
      // The negative control: with every unit taking everything list
      // resolve declares again (as before #1970), the version that links
      // neither page takes both catch-alls and follows both changes. A
      // page's record is written when it is built: built once with the
      // reads off first.
      setListUnitReadsOffForTest(true);
      try {
        await staged(() => site.run("pages.update", { pageId: hilfe, title: "Hilfe 1" }));
        expect(await site.recording(CATCH_ALL.targets)).toContain(hilfe);
        expect(await site.recording(CATCH_ALL.placements)).toContain(hilfe);
        expect((await retitle()).built).toContain(hilfe);
        expect((await move()).built).toContain(hilfe);
      } finally {
        setListUnitReadsOffForTest(false);
      }
      // Its record without the catch-alls again, as a build of every page holds it.
      const back = await staged(() =>
        site.run("pages.update", { pageId: hilfe, title: "Hilfe 2" }),
      );
      await site.expectOracleEquals(back.run);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 900_000);
});
