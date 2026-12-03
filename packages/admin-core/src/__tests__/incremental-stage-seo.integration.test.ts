// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — the oracle of `incremental-stage.integration.test.ts`
 * with the seo plugin alone: what a page's structured data is handed of
 * other pages is a read of the page. An article names its author's page in
 * its JSON-LD (the author's name is that page's short title) without its
 * HTML showing it; renaming the author builds the article again, and the
 * Stage still equals a build of every page.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import seoPlugin from "@caelo-cms/plugin-seo";
import { PRECISE_KINDS } from "@caelo-cms/shared";
import { SQL } from "bun";
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t1927s-${Date.now().toString(36)}`;

let site: OracleSite;

async function dropSeoSchemas(): Promise<void> {
  for (const url of [process.env.ADMIN_DATABASE_URL, process.env.PUBLIC_ADMIN_DATABASE_URL]) {
    const db = new SQL(url as string);
    try {
      await db.unsafe(`DROP SCHEMA IF EXISTS "plugin_seo" CASCADE`);
    } finally {
      await db.end();
    }
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropSeoSchemas();
  site = await OracleSite.open(PFX);
  const report = await bootstrap({
    infra: { adapter: site.adapter, registry: site.registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: [{ definition: seoPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await site.seed();
  const { templateId } = await site.run<{ templateId: string }>("templates.create", {
    newPageType: {
      slug: `${PFX}-story`,
      name: "story",
      purpose: "Story pages of the test site",
      collection: true,
      properties: [{ name: "by", label: "By", type: "page", multiple: true }],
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
      properties: { by: [`caelo:page/${site.ids.team}`] },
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
        { pageType: `${PFX}-story`, schemaType: "Article", roles: { authors: "prop:by" } },
      ],
    },
  });
  if (!mapped.ok) throw new Error(`set_schema_mappings_many: ${mapped.error.message}`);
}, 300_000);

afterAll(async () => {
  resetPluginHost();
  await site.close();
  await dropSeoSchemas();
});

/** The story's JSON-LD as the last Stage serves it. */
function storyGraph(): string {
  const html = readFileSync(
    join(site.root, "output/staging/current", `${PFX}-story`, "index.html"),
    "utf8",
  );
  return /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
}

/** A test PRECISE_KINDS names as a proof (see incremental-stage.integration.test.ts). */
function precise(name: string, fn: () => Promise<void>, timeout = 300_000): void {
  it(
    name,
    async () => {
      const mark = await site.journalMark();
      await fn();
      const proves = Object.entries(PRECISE_KINDS)
        .filter(([, tests]) => tests?.includes(name))
        .map(([kind]) => kind);
      expect(await site.kindsSince(mark)).toEqual(expect.arrayContaining(proves));
    },
    timeout,
  );
}

describe("review of #1927 — structured data's reads of other pages", () => {
  it("the first Stage", async () => {
    const first = await site.stage();
    expect(first.plan.kind).toBe("full");
    await site.expectOracleEquals(first);
    expect(storyGraph()).toContain('"name":"team"');
  }, 300_000);

  precise(
    "the author's short title, which the article's HTML does not show: the article is built again",
    async () => {
      await site.run("pages.update", { pageId: site.ids.team, shortTitle: "the team" });
      // No sample: the story is built again because the plan says so.
      process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
      try {
        const staged = await site.stage();
        console.log(`[t1927s] plan: ${JSON.stringify(staged.plan)}`);
        expect(staged.plan).toMatchObject({ kind: "incremental", sampled: 0 });
        await site.expectOracleEquals(staged);
      } finally {
        delete process.env.CAELO_STAGE_SAMPLE_PAGES;
      }
      expect(storyGraph()).toContain('"name":"the team"');
    },
    300_000,
  );
});
