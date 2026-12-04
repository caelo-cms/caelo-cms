// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — the oracle of `incremental-stage.integration.test.ts`
 * with a page-output observer alone (site-search, which hands no structured
 * data): what the observers are told of a page beyond its HTML is a read of
 * the page. They are told the page's terms by their vocabulary's slug, so
 * renaming the vocabulary offers the tagged page again although neither its
 * HTML nor its own row changed, and the Stage still equals a build of every
 * page (the record keeps what each page was offered).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";
import { PRECISE_KINDS } from "@caelo-cms/shared";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t1927o-${Date.now().toString(36)}`;

let site: OracleSite;

async function dropSiteSearchSchemas(): Promise<void> {
  for (const url of [process.env.ADMIN_DATABASE_URL, process.env.PUBLIC_ADMIN_DATABASE_URL]) {
    const db = new SQL(url as string);
    try {
      await db.unsafe(`DROP SCHEMA IF EXISTS "plugin_site_search" CASCADE`);
    } finally {
      await db.end();
    }
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropSiteSearchSchemas();
  site = await OracleSite.open(PFX);
  const report = await bootstrap({
    infra: {
      adapter: site.adapter,
      registry: site.registry,
      stagingAdapter: stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: [{ definition: siteSearchPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await site.seed();
  await site.run("lists.upsert_many", {
    lists: [
      {
        slug: `${PFX}-topics`,
        name: "Topics",
        purpose: "Topics pages are filed under",
        type: "tags",
        items: [{ node: "tag", values: { name: "Search", slug: "search" } }],
      },
    ],
  });
  const { list } = await site.run<{ list: { id: string; items: { id: string }[] } }>("lists.get", {
    slug: `${PFX}-topics`,
  });
  site.ids.topics = list.id;
  const { templateId } = await site.run<{ templateId: string }>("templates.create", {
    newPageType: {
      slug: `${PFX}-note`,
      name: "note",
      purpose: "Notes of the test site, filed under topics",
      collection: true,
      properties: [],
      vocabularies: [{ list: list.id, cardinality: "many" }],
    },
    slug: `${PFX}-note-tpl`,
    displayName: `${PFX} note`,
    // The template shows no term: only the observers are told the page's.
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId: site.layoutId,
  });
  await site.run("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  site.ids.note = (
    await site.run<{ pageId: string }>("pages.create", {
      slug: `${PFX}-note`,
      title: "Page note",
      shortTitle: "note",
      pageType: `${PFX}-note`,
      status: "published",
      terms: [`caelo:term/${list.id}/${list.items[0]?.id ?? ""}`],
    })
  ).pageId;
  await site.run("pages_seo.autofill_many", {
    items: [{ pageId: site.ids.note, metaDescription: "About the note." }],
  });
  // Live before the record began, like every page of the site (a page never
  // published shows the Stage's start as its first publication).
  await site.sql(
    (tx) =>
      tx`UPDATE pages SET first_published_at = now() - interval '2 days' WHERE id = ${site.ids.note}::uuid`,
  );
}, 300_000);

afterAll(async () => {
  resetPluginHost();
  await site.close();
  await dropSiteSearchSchemas();
});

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

describe("review of #1927 — what the page-output observers are told", () => {
  it("the first Stage", async () => {
    const first = await site.stage();
    expect(first.plan.kind).toBe("full");
    await site.expectOracleEquals(first);
  }, 300_000);

  precise(
    "a vocabulary's slug, which only the page-output observers are told: the tagged page is built again",
    async () => {
      // No operation renames a list; the observers name a term's vocabulary
      // by its slug all the same, so the page reads the list.
      await site.sql(
        (tx) =>
          tx`UPDATE lists SET slug = ${`${PFX}-subjects`} WHERE id = ${site.ids.topics}::uuid`,
      );
      // No sample: the note is built again because the plan says so. The
      // oracle compares what the observers were offered of each page.
      process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
      try {
        const staged = await site.stage();
        console.log(`[t1927o] plan: ${JSON.stringify(staged.plan)}`);
        expect(staged.plan).toMatchObject({ kind: "incremental", sampled: 0 });
        await site.expectOracleEquals(staged);
      } finally {
        delete process.env.CAELO_STAGE_SAMPLE_PAGES;
      }
    },
    300_000,
  );
});
