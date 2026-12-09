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
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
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
] as const;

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

afterAll(async () => {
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
    // The first build makes the share images' renditions (media variants),
    // a kind the Stage does not follow page by page: the next one builds
    // every page once more, and names it.
    expect(await mutateAndCompare(async () => {})).toMatchObject({
      kind: "full",
      cause: expect.stringContaining("media file"),
    });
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

  it("a consent category reworded: the page listing the categories shows the new words", async () => {
    // Its render reads the plugin's categories through a bulk read
    // (render own-rows): the read is noted, so the change reaches the page.
    const plan = await unsampled(async () => {
      const r = await runPluginOperation({
        invocation: { origin: "owner-panel", actorId: ORACLE_SYS.actorId },
        pluginSlug: "consent-manager",
        operationName: "describe_categories",
        args: {
          categories: [{ key: "necessary", description: "Reworded: what the site needs to run." }],
        },
      });
      if (!r.ok) throw new Error(`describe_categories: ${r.error.message}`);
    });
    expect(plan.kind === "full" && plan.cause).toContain("consent-manager plugin changed data");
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
});
