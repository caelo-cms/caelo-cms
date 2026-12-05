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

describe("second review of #1883 — a build the feed serves, in several Stages", () => {
  /** Stage with `vars` set; returns the Stage, or null when it stopped between two chunks. */
  async function stageWith(vars: Record<string, string>) {
    Object.assign(process.env, vars);
    try {
      return await site.stage();
    } catch (e) {
      expect(String(e)).toMatch(/pages it planned were built/);
      return null;
    } finally {
      for (const k of Object.keys(vars)) delete process.env[k];
    }
  }
  const STOPS = { CAELO_TEST_BUILD_STOP_AFTER: "4", CAELO_STAGE_SAMPLE_PAGES: "0" };
  const pages = () =>
    ["about", "team", "n1", "n2", "n3", "n4", "note"].map((n) => site.ids[n] as string);

  it("ends: what a stopped run delivered is the next run's before the observers say which kept pages they need", async () => {
    await site.stage();
    // Every page's output changes: each run hands the observer pages the
    // last Stage that ended did not.
    for (const id of pages()) await site.body(id, "Delivered in hops", null);
    /** The pages the build's last run planned (its progress row). */
    const planned = async () =>
      (
        (await site.sql(
          (tx) => tx`SELECT count(*)::int AS n FROM stage_build_progress_pages
                     WHERE target_id = ${site.stagingTargetId}::uuid`,
        )) as { n: number }[]
      )[0]?.n ?? 0;
    // Three runs that stop after their first batch: each plans only what
    // the runs before it did not build. Before, the observers were asked
    // before the takeover (and the backstop dropped what a stopped run
    // delivered): every run planned the pages built before it again.
    const left: number[] = [];
    for (let hop = 0; hop < 3; hop += 1) {
      expect(await stageWith(STOPS)).toBeNull();
      left.push(await planned());
    }
    console.log(`[t1927o] planned per run: ${left.join(", ")}`);
    expect(left[1]).toBeLessThan(left[0] as number);
    expect(left[2]).toBeLessThan(left[1] as number);
    const done = await stageWith({ CAELO_STAGE_SAMPLE_PAGES: "0" });
    expect(done).not.toBeNull();
    if (done === null) return;
    console.log(`[t1927o] plan: ${JSON.stringify(done.plan)}`);
    expect(done.plan).toMatchObject({ kind: "incremental" });
    if (done.plan.kind === "incremental") {
      expect(done.plan.reasons.observers).toBe(0);
      expect(done.plan.rendered).toBeLessThanOrEqual(left[2] as number);
    }
    await site.expectOracleEquals(done);
  }, 600_000);

  it("a placement count that goes A, B, A between runs builds again what a run built under B", async () => {
    await site.stage();
    // The about page's body module, shown on the team page too: its count
    // goes from one to two, which the observers are told of both pages.
    const [{ module_id: moduleId } = { module_id: "" }] = (await site.sql(
      (tx) => tx`SELECT pm.module_id::text AS module_id FROM page_modules pm
                 WHERE pm.page_id = ${site.ids.about}::uuid AND pm.block_name = 'content'
                 ORDER BY pm.position LIMIT 1`,
    )) as { module_id: string }[];
    await site.run("pages.place_module", {
      target: { kind: "pages", pageIds: [site.ids.team] },
      blockName: "content",
      position: "bottom",
      module: { moduleId },
    });
    // More pages than one batch, so the run stops after the first (about
    // sorts first: it is built under the count of two).
    for (const n of ["n1", "n2", "n3", "n4"])
      await site.body(site.ids[n] as string, "Built under B", null);
    expect(await stageWith(STOPS)).toBeNull();
    // Back to one: the team page's content without the about module.
    await site.body(site.ids.team as string, "The team again", null);
    const done = await stageWith({ CAELO_STAGE_SAMPLE_PAGES: "0" });
    expect(done).not.toBeNull();
    if (done === null) return;
    console.log(`[t1927o] plan: ${JSON.stringify(done.plan)}`);
    await site.expectOracleEquals(done);
  }, 600_000);
});
