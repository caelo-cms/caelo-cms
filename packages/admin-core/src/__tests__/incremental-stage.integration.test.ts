// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B, C and E (#1878, #1879, #1881) — the oracle: an
 * incremental Stage equals a build of every page, byte for byte.
 *
 * A Stage plans from its build record and builds only the pages the changes
 * since the last Stage reach; every other page keeps its files. After each
 * mutation of the catalogue, and then after each step of a seeded random
 * sequence of mutations, a real Stage (`deploy.trigger`, generator
 * subprocess, self-hosted publisher) is compared with the oracle: a build of
 * every page from the same state and the same run start, in the same files
 * and the same record (`fixtures/incremental-oracle.ts`). Where a mutation
 * reaches few pages, the Stage must also have built few: a test that builds
 * everything would prove nothing.
 *
 * `CAELO_ORACLE_STEPS` (default 8) sets the length of the random sequence,
 * `CAELO_ORACLE_SEED` its seed; the nightly run takes a longer one.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { PRECISE_KINDS, VERDICT_CHECKS_FINGERPRINT } from "@caelo-cms/shared";
import { isSitemapPart, loadChanges, sitemapPartIn } from "@caelo-cms/static-generator";
import { clearPlannedKeys } from "../stage/build-record.js";
import {
  ORACLE_PAGE_BATCH,
  ORACLE_SYS,
  OracleSite,
  type OracleStagePlan,
} from "./fixtures/incremental-oracle.js";

const PFX = `t1881-${Date.now().toString(36)}`;
const STEPS = Number(process.env.CAELO_ORACLE_STEPS ?? "8");
const SEED = Number(process.env.CAELO_ORACLE_SEED ?? "1881");
const BATCH = ORACLE_PAGE_BATCH;

let site: OracleSite;
/**
 * The site name before this file renames it. `site_defaults` survives the
 * per-file reset (a seed-bearing table), so a test that changes it restores
 * it: a later file in the same shard renders it into every page's head.
 */
let siteNameBefore: string | null = null;

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open(PFX);
  const [defaults] = (await site.sql(
    (tx) => tx`SELECT site_name FROM site_defaults WHERE id = 1`,
  )) as { site_name: string | null }[];
  siteNameBefore = defaults?.site_name ?? null;
  await site.seed();
}, 180_000);

afterAll(async () => {
  await site.sql((tx) => tx`UPDATE site_defaults SET site_name = ${siteNameBefore} WHERE id = 1`);
  await site.close();
});

/** Stage after `mutate`, check the plan, and compare the Stage with the oracle. */
async function mutateAndCompare(
  mutate: () => Promise<unknown>,
  expectPlan: (plan: OracleStagePlan) => void = () => {},
): Promise<OracleStagePlan> {
  await mutate();
  const staged = await site.stage();
  expectPlan(staged.plan);
  await site.expectOracleEquals(staged);
  return staged.plan;
}

/**
 * A catalogue test that PRECISE_KINDS names as the proof of a kind
 * (decision A): its mutation must have written every kind it proves.
 */
/** The staging target's changed keys, with when each was first and last noted. */
async function changedKeys(): Promise<{ key: string; first: string; last: string }[]> {
  return (await site.sql(
    (tx) => tx`SELECT key, first_seq::text AS first, last_seq::text AS last
               FROM stage_changed_keys WHERE target_id = ${site.stagingTargetId}::uuid`,
  )) as { key: string; first: string; last: string }[];
}

function precise(name: string, fn: () => Promise<void>, timeout = 180_000): void {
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

const incremental = (rendered?: number) => (p: OracleStagePlan) =>
  expect(p).toMatchObject({ kind: "incremental", ...(rendered !== undefined ? { rendered } : {}) });

describe("#1881 — an incremental Stage equals a build of every page", () => {
  it("the first Stage builds every page and writes the record", async () => {
    const first = await site.stage();
    expect(first.plan).toMatchObject({ kind: "full" });
    await site.expectOracleEquals(first);
  }, 180_000);

  it("a Stage with nothing changed builds nothing", async () => {
    await mutateAndCompare(async () => {}, incremental(0));
  }, 180_000);

  precise(
    "one page's content: that page only",
    async () => {
      await mutateAndCompare(
        () => site.body(site.ids.team as string, "The team, in other words", null),
        incremental(1),
      );
    },
    180_000,
  );

  it("one page's content writes its sitemap part and the index, and keeps every other part (#1879)", async () => {
    // A part per URL or two: this small site is split as a large one is.
    process.env.CAELO_SITEMAP_PART_URLS = "1";
    try {
      const before = await site.stage();
      await site.body(site.ids.team as string, "The team, once more in other words", null);
      const after = await site.stage();
      expect(after.plan).toMatchObject({ kind: "incremental", rendered: 1 });
      // A kept file is the last Stage's file (a hard link, the same inode).
      const written = (file: string) =>
        statSync(join(after.buildDir, file)).ino !== statSync(join(before.buildDir, file)).ino;
      const parts = readdirSync(after.buildDir).filter(isSitemapPart);
      expect(parts.length).toBeGreaterThan(1);
      const index = readFileSync(join(after.buildDir, "sitemap.xml"), "utf8");
      expect(parts.filter(written)).toEqual([sitemapPartIn(index, site.ids.team as string)]);
      expect(written("sitemap.xml")).toBe(true);
      await site.expectOracleEquals(after);
    } finally {
      delete process.env.CAELO_SITEMAP_PART_URLS;
    }
  }, 180_000);

  it("a news page's content: it and the overview listing it, not the home page that shows the two latest", async () => {
    // n4 is the oldest news page: the home page shows n1 and n2. The news
    // overview lists every child, so it shows n4 (its face moved: its date).
    await mutateAndCompare(
      () => site.body(site.ids.n4 as string, "News four, edited", site.ids.n1 ?? null),
      incremental(2),
    );
  }, 180_000);

  precise(
    "a page's short title: the page, the trails that show it and its overview",
    async () => {
      await mutateAndCompare(
        () => site.run("pages.update", { pageId: site.ids.n2, shortTitle: "Second news" }),
        incremental(),
      );
    },
    180_000,
  );

  precise(
    "a page's address: every page that links to it",
    async () => {
      await mutateAndCompare(
        () => site.run("pages.update", { pageId: site.ids.n1, slug: `${PFX}-first` }),
        incremental(),
      );
    },
    180_000,
  );

  precise(
    "a new child page: the overview, the latest news and the new page",
    async () => {
      await mutateAndCompare(async () => {
        site.ids.n5 = await site.page("n5", { parentPageId: site.ids.news });
      }, incremental());
    },
    180_000,
  );

  precise(
    "the shared menu: every page with the header",
    async () => {
      await mutateAndCompare(
        () =>
          site.run("lists.upsert_many", {
            lists: [
              site.menu([
                ["Start", site.ids.home as string],
                ["About", site.ids.about as string],
              ]),
            ],
          }),
        incremental(),
      );
    },
    180_000,
  );

  precise(
    "an unpublished and a deleted page: their files go, their readers follow",
    async () => {
      await mutateAndCompare(async () => {
        await site.run("pages.update", { pageId: site.ids.n3, status: "draft" });
        await site.run("pages.delete", { pageId: site.ids.n4 });
      }, incremental());
    },
    180_000,
  );

  precise(
    "a page's meta description: that page and the pages that show it",
    async () => {
      await mutateAndCompare(
        () =>
          site.run("pages_seo.set_many", {
            items: [{ pageId: site.ids.about, metaDescription: "Who we are, in short." }],
          }),
        incremental(),
      );
    },
    180_000,
  );

  it("a page's meta description cleared: the Stage refuses, naming it, from its reach (#1882)", async () => {
    await site.run("pages_seo.set_many", {
      items: [{ pageId: site.ids.team, metaDescription: "" }],
    });
    let refusal = "";
    try {
      await site.stage();
    } catch (e) {
      refusal = e instanceof Error ? e.message : String(e);
    }
    expect(refusal).toContain("1 page(s) would go live without a meta description");
    expect(refusal).toContain(`pageId ${site.ids.team}`);
    await mutateAndCompare(
      () =>
        site.run("pages_seo.set_many", {
          items: [{ pageId: site.ids.team, metaDescription: "The team behind it." }],
        }),
      incremental(),
    );
  }, 180_000);

  precise(
    "the header module's markup: every page",
    async () => {
      await mutateAndCompare(
        () =>
          site.run("modules.update", {
            moduleId: site.headerModuleId,
            html: '<nav class="menu v2">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>',
          }),
        incremental(),
      );
    },
    180_000,
  );

  it("the home page designation: every page (the trail starts there)", async () => {
    await mutateAndCompare(
      async () => {
        site.ids.start = await site.page("start");
        await site.run("pages.set_home_page", { pageId: site.ids.start });
      },
      (p) => expect(p).toMatchObject({ kind: "full" }),
    );
    await site.run("pages.set_home_page", { pageId: site.ids.home });
  }, 180_000);

  it("Build everything again: every page, and the cause it was given", async () => {
    const staged = await site.stage({ rebuildAll: { reason: "the operator wants a clean build" } });
    expect(staged.plan).toMatchObject({
      kind: "full",
      cause: "it was asked for: the operator wants a clean build",
    });
    await site.expectOracleEquals(staged);
  }, 180_000);

  it("a planted mismatch: the sample check files a bug and the same Stage builds every page", async () => {
    // The record claims a kept page built to other bytes: the planner's
    // word for it is wrong, as when it misses a read.
    await site.sql(
      (tx) => tx`UPDATE stage_page_records SET files = jsonb_set(files, '{0,hash}', '"planted"')
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${site.ids.team}::uuid`,
    );
    const before = await site.sql(
      (tx) => tx`SELECT count(*)::int AS n FROM ai_bug_reports WHERE title LIKE '%sample check%'`,
    );
    process.env.CAELO_STAGE_SAMPLE_PAGES = "1000";
    try {
      const staged = await site.stage();
      expect(staged.plan).toMatchObject({ kind: "full" });
      expect(staged.plan.kind === "full" && staged.plan.cause).toContain(
        "the sample check built 1 kept page(s) differently",
      );
      await site.expectOracleEquals(staged);
      const after = await site.sql(
        (tx) => tx`SELECT count(*)::int AS n FROM ai_bug_reports WHERE title LIKE '%sample check%'`,
      );
      expect((after[0] as { n: number }).n).toBe((before[0] as { n: number }).n + 1);
      // The record is right again: the next Stage samples every kept page
      // and finds them as recorded. (The pages it builds are the ones that
      // never went live: they show this Stage's time.)
      const next = await site.stage();
      expect(next.plan).toMatchObject({ kind: "incremental", kept: 0 });
      expect(next.plan.kind === "incremental" && next.plan.sampled).toBeGreaterThan(0);
      await site.expectOracleEquals(next);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 300_000);

  it("a Stage built while an active plugin did not run is not kept from (review of #1927, #1008)", async () => {
    await site.stage();
    await site.sql(
      (
        tx,
      ) => tx`UPDATE deploy_runs SET plugin_problems = '[{"slug":"comments","reason":"it did not start"}]'::jsonb
                 WHERE id = (SELECT base_run_id FROM stage_build_state
                             WHERE target_id = ${site.stagingTargetId}::uuid)`,
    );
    const staged = await site.stage();
    expect(staged.plan.kind === "full" && staged.plan.cause).toContain(
      "was built while comments did not run",
    );
    await site.expectOracleEquals(staged);
  }, 300_000);

  it("an unreadable record: a cause and a bug of its own, and the same Stage builds every page (review of #1927)", async () => {
    await site.stage();
    await site.sql(
      (tx) => tx`UPDATE stage_page_records SET entries = '{"written":"by another Caelo"}'::jsonb
                 WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${site.ids.team}::uuid`,
    );
    const count = async (): Promise<number> =>
      (
        (await site.sql(
          (tx) =>
            tx`SELECT count(*)::int AS n FROM ai_bug_reports WHERE title LIKE '%could not read the build record%'`,
        )) as { n: number }[]
      )[0]?.n ?? 0;
    const before = await count();
    const staged = await site.stage();
    expect(staged.plan).toMatchObject({
      kind: "full",
      cause: `the build record of page ${site.ids.team} could not be read; a Caelo bug, filed`,
    });
    await site.expectOracleEquals(staged);
    expect(await count()).toBe(before + 1);
  }, 300_000);

  it("a change since the Stage's drain explains the pages it reaches, and only those (review of #1927)", async () => {
    await site.stage();
    const { mark } = await site.run<{ mark: string | null }>("stage_build.drain_changes", {
      targetId: site.stagingTargetId,
    });
    const ask = () =>
      site.run<{ known: boolean; reached: string[] }>("stage_build.later_changes_reach", {
        targetId: site.stagingTargetId,
        mark: mark ?? "0",
        pageIds: [site.ids.team, site.ids.about],
      });
    expect(await ask()).toEqual({ known: true, reached: [] });
    // The team page changes after the drain: its own page, and every page
    // that shows it, may have read it.
    await site.body(site.ids.team as string, "The team, changed after the drain", null);
    const { reached } = await ask();
    expect(reached).toContain(site.ids.team);
    await site.expectOracleEquals(await site.stage());
  }, 300_000);

  it("a write in the middle of a build: the later chunks see it, the next Stage builds the rest (#1883)", async () => {
    await site.stage();
    // The site's published pages that show a body of their own.
    const live = new Set(
      (
        (await site.sql(
          (tx) =>
            tx`SELECT id::text AS id FROM pages WHERE status = 'published' AND deleted_at IS NULL`,
        )) as { id: string }[]
      ).map((r) => r.id),
    );
    const named = Object.entries(site.ids).filter(
      (e): e is [string, string] => typeof e[1] === "string" && live.has(e[1]),
    );
    const pause = await mkdtemp(join(tmpdir(), "t1883-pause-"));
    process.env.CAELO_TEST_BUILD_PAUSE = pause;
    // Builds every page, in batches of BATCH; it waits after the first batch.
    const staging = site.stage({ rebuildAll: { reason: "a build to write into" } });
    try {
      while (!existsSync(join(pause, "paused"))) await Bun.sleep(25);
      // Every page's own content changes after the first batch committed
      // (a batch reads its pages' content when it starts).
      for (const [name, id] of named) await site.body(id, `Mid-build ${name}`, null);
    } finally {
      // Whatever happened above, the build goes on (it holds the Stage's lease).
      writeFileSync(join(pause, "resume"), "");
      delete process.env.CAELO_TEST_BUILD_PAUSE;
    }
    const midway = await staging;
    await rm(pause, { recursive: true, force: true });
    // Each page is built whole in one batch: the first batch's pages show
    // their old content, the later batches' the new.
    const routing = JSON.parse(
      readFileSync(join(midway.buildDir, "routing-manifest.json"), "utf8"),
    ) as { pages: { pageId: string; outputPath: string }[] };
    const fileOf = new Map(routing.pages.map((p) => [p.pageId, p.outputPath]));
    const seen = named.flatMap(([name, id]) => {
      const file = fileOf.get(id);
      if (file === undefined) return [];
      const html = readFileSync(join(midway.buildDir, file), "utf8");
      return [html.includes(`Mid-build ${name}<`) ? "new" : "old"];
    });
    expect(new Set(seen)).toEqual(new Set(["old", "new"]));
    // The changes were noted after the build's drain: the next Stage builds
    // the pages the first batch built before them, and equals a build of
    // every page.
    const next = await site.stage();
    expect(next.plan).toMatchObject({ kind: "incremental" });
    await site.expectOracleEquals(next);
  }, 300_000);

  it("a build of every page stopped after its first batch: the next Stage continues it (#1883)", async () => {
    await site.stage();
    // Builds every page in batches of BATCH and stops once the first committed
    // (its rows are written at the end of the second, review of #1883).
    process.env.CAELO_TEST_BUILD_STOP_AFTER = "4";
    let stopped: unknown;
    try {
      await site.stage({ rebuildAll: { reason: "a build that stops" } });
    } catch (e) {
      stopped = e;
    } finally {
      delete process.env.CAELO_TEST_BUILD_STOP_AFTER;
    }
    // The answer names the progress and the next step, for a person and the AI.
    const error = String(stopped);
    expect(error).toMatch(/\d+ of the \d+ pages it planned were built/);
    expect(error).toContain("the next Stage continues");
    expect(error).toContain('"tool":"stage_changes"');
    const [progress] = (await site.sql(
      (tx) => tx`SELECT run_ids::text[] AS run_ids, full_build FROM stage_build_progress
                 WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { run_ids: string[]; full_build: boolean }[];
    expect(progress?.full_build).toBe(true);
    const stoppedRun = progress?.run_ids[0] as string;
    const written = (await site.sql(
      (tx) => tx`SELECT count(*)::int AS n FROM stage_page_records
                 WHERE target_id = ${site.stagingTargetId}::uuid AND run_id = ${stoppedRun}::uuid AND built`,
    )) as { n: number }[];
    expect(written[0]?.n).toBe(BATCH);
    // The next Stage builds only what the stopped one did not, keeps the
    // batch from its files (the sample check builds some of them again and
    // finds them as recorded), and equals one build of every page.
    const next = await site.stage();
    expect(next.plan.kind).toBe("incremental");
    if (next.plan.kind === "incremental") {
      const total = next.plan.rendered + next.plan.kept + next.plan.sampled;
      // Every page the stopped build did not write is new to this one; the
      // batch it wrote is kept (one showing the Stage's time is built again).
      expect(next.plan.reasons.new).toBe(total - BATCH);
      expect(next.plan.kept + next.plan.sampled).toBeGreaterThan(0);
    }
    await site.expectOracleEquals(next);
    const left = await site.sql(
      (tx) =>
        tx`SELECT 1 FROM stage_build_progress WHERE target_id = ${site.stagingTargetId}::uuid`,
    );
    expect(left).toHaveLength(0);
  }, 300_000);

  /** Review of #1883 — a Stage that stops once `after` transactions committed; its answer. */
  async function stageThatStops(after: number, input: Record<string, unknown> = {}) {
    process.env.CAELO_TEST_BUILD_STOP_AFTER = String(after);
    try {
      await site.stage(input);
    } catch (e) {
      return String(e);
    } finally {
      delete process.env.CAELO_TEST_BUILD_STOP_AFTER;
    }
    throw new Error(`the Stage did not stop after ${after} transactions`);
  }

  async function progressRow() {
    const [row] = (await site.sql(
      (tx) => tx`SELECT run_ids::text[] AS run_ids, full_build
                 FROM stage_build_progress WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { run_ids: string[]; full_build: boolean }[];
    return row ?? null;
  }

  /** The changed-key mark each run of the unfinished build planned from, in its order. */
  async function runMarks(runIds: readonly string[]): Promise<(string | null)[]> {
    const rows = (await site.sql(
      (tx) => tx`SELECT run_id::text AS run_id, keys_through::text AS mark FROM stage_build_runs
                 WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { run_id: string; mark: string | null }[];
    const byRun = new Map(rows.map((r) => [r.run_id, r.mark]));
    return runIds.map((id) => {
      if (!byRun.has(id)) throw new Error(`run ${id} of the build has no stage_build_runs row`);
      return byRun.get(id) ?? null;
    });
  }

  /** The pages run `runId` wrote into the record, built. */
  async function builtBy(runId: string): Promise<string[]> {
    const rows = (await site.sql(
      (tx) => tx`SELECT page_id::text AS id FROM stage_page_records
                 WHERE target_id = ${site.stagingTargetId}::uuid AND run_id = ${runId}::uuid AND built`,
    )) as { id: string }[];
    return rows.map((r) => r.id);
  }

  it("stops in a row with an edit between them: the Stage that ends the build builds the edit (review of #1883)", async () => {
    await site.stage();
    await stageThatStops(4, { rebuildAll: { reason: "a build that stops" } });
    const first = await progressRow();
    const x = first?.run_ids[0] as string;
    // A page the stopped run built, changed after it.
    const editable = new Set(Object.values(site.ids));
    const edited = (await builtBy(x)).find((id) => editable.has(id));
    if (edited === undefined) throw new Error("the stopped run built none of the named pages");
    await site.body(edited, "Edited between the stops", null);
    // Two more Stages stop before they render a page: each continues the
    // build and records the mark it planned from, past the edits before it.
    await stageThatStops(1);
    await site.body(edited, "Edited again between the stops", null);
    await stageThatStops(1);
    const third = await progressRow();
    expect(third?.run_ids).toHaveLength(3);
    expect(third?.run_ids[0]).toBe(x);
    const marks = (await runMarks(third?.run_ids ?? [])).map((m) => BigInt(m ?? "0"));
    expect(marks[1] as bigint).toBeGreaterThan(marks[0] as bigint);
    expect(marks[2] as bigint).toBeGreaterThan(marks[1] as bigint);
    const last = await site.stage();
    expect(last.plan.kind).toBe("incremental");
    await site.expectOracleEquals(last);
    expect(await progressRow()).toBeNull();
    // The build's page changes are the last run's, against the build staging
    // served before it: the edited page changed, though the run that ended
    // the build found it as an earlier run of it wrote it.
    const changes = (await site.sql(
      (tx) => tx`SELECT run_id::text AS run, page_id::text AS page, change FROM stage_run_pages
                 WHERE run_id::text IN (SELECT jsonb_array_elements_text((${JSON.stringify([...(third?.run_ids ?? []), last.runId])}::text)::jsonb))`,
    )) as { run: string; page: string; change: string }[];
    expect(new Set(changes.map((c) => c.run))).toEqual(new Set([last.runId]));
    expect(changes.find((c) => c.page === edited)?.change).toBe("changed");
  }, 300_000);

  it("a change that builds every page between a stop and its continuation starts a new lineage (review of #1883)", async () => {
    await site.stage();
    await stageThatStops(4, { rebuildAll: { reason: "a build that stops" } });
    const x = (await progressRow())?.run_ids[0] as string;
    // A template's markup: a kind a Stage does not follow page by page
    // (#1960 made media precise; it was a media file here before).
    await site.run("templates.update", {
      templateId: site.templateId,
      html: '<!doctype html><html><head><title>T</title></head><body><main><caelo-slot name="content">_</caelo-slot></main></body></html>',
    });
    await stageThatStops(4);
    const reset = await progressRow();
    expect(reset?.run_ids).toHaveLength(1);
    expect(reset?.run_ids[0]).not.toBe(x);
    expect(reset?.full_build).toBe(true);
    const last = await site.stage();
    await site.expectOracleEquals(last);
  }, 300_000);

  it("#1964, #2001 — a record whose last Stage did not keep the key rows (v0.12.33 after a rollback): the next Stage rebuilds them from the arrays and plans from them", async () => {
    await site.stage();
    // As a Stage of v0.12.33 leaves the record: its build facts without the
    // mark, the arrays of what it built, and rows that no longer match
    // (here: one own row lost, one stale).
    const [kept] = (await site.sql(
      (tx) => tx`SELECT page_id::text AS page_id, key FROM stage_page_dep_own_keys
                 WHERE target_id = ${site.stagingTargetId}::uuid AND key LIKE 'page:%'
                 ORDER BY page_id, key LIMIT 1`,
    )) as { page_id: string; key: string }[];
    if (!kept) throw new Error("no own key row to take away");
    await site.sql(async (tx) => {
      await tx`UPDATE stage_build_state SET build_facts = build_facts - 'keyGroups'
               WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_page_dep_own_keys
               WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${kept.page_id}::uuid
                 AND key = ${kept.key}`;
      await tx`INSERT INTO stage_page_dep_own_keys (target_id, key, page_id)
               VALUES (${site.stagingTargetId}::uuid, 'module:00000000-0000-4000-8000-000000000000',
                       ${kept.page_id}::uuid)`;
    });
    expect((await site.keyRowsDrift()).deps).toEqual([1, 1]);
    // The Stage rebuilds the rows before it plans (and keeps them after).
    const staged = await site.stage();
    expect((await site.keyRowsDrift()).deps).toEqual([0, 0]);
    await site.expectOracleEquals(staged);
    const [facts] = (await site.sql(
      (tx) => tx`SELECT build_facts->'keyGroups' AS key_groups, build_facts->'keyRows' AS key_rows
                 FROM stage_build_state WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { key_groups: boolean; key_rows: boolean | null }[];
    expect(facts?.key_groups).toBe(true);
    // 1192's rows are not kept: v0.12.33 after a rollback must not trust them.
    expect(facts?.key_rows ?? null).toBeNull();
  }, 300_000);

  it("#2001 — the first Stage after the update from v0.12.33 (the arrays, none of the rows): a build of every page writes them chunk by chunk", async () => {
    await site.stage();
    // What the update leaves: the arrays of v0.12.33's last Stage, no row
    // of these tables, no page naming a group, the mark unset (migration
    // 1197 sets none).
    await site.sql(async (tx) => {
      for (const table of [
        "stage_page_dep_own_keys",
        "stage_page_dep_group_keys",
        "stage_page_dep_key_groups",
      ])
        await tx.unsafe(`DELETE FROM ${table} WHERE target_id = $1::uuid`, [site.stagingTargetId]);
      await tx`UPDATE stage_page_deps SET key_group = NULL
               WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`UPDATE stage_build_state SET build_facts = build_facts - 'keyGroups'
               WHERE target_id = ${site.stagingTargetId}::uuid`;
    });
    expect((await site.keyRowsDrift()).deps[0]).toBeGreaterThan(0);
    const staged = await site.stage({ rebuildAll: { reason: "a new release" } });
    expect(staged.plan.kind).toBe("full");
    expect((await site.keyRowsDrift()).deps).toEqual([0, 0]);
    // The keys the pages share are stored once: fewer rows than keys (how
    // many fewer is the fixture's; key-rows.integration.test.ts holds the
    // numbers of a big chrome).
    const [n] = (await site.sql(
      (tx) => tx`SELECT (SELECT sum(cardinality(deps))::int FROM stage_page_deps
                          WHERE target_id = ${site.stagingTargetId}::uuid) AS keys,
                        (SELECT count(*)::int FROM stage_page_dep_own_keys
                          WHERE target_id = ${site.stagingTargetId}::uuid)
                        + (SELECT count(*)::int FROM stage_page_dep_group_keys
                          WHERE target_id = ${site.stagingTargetId}::uuid) AS rows,
                        (SELECT count(*)::int FROM stage_page_dep_key_groups
                          WHERE target_id = ${site.stagingTargetId}::uuid) AS groups`,
    )) as { keys: number; rows: number; groups: number }[];
    expect(n?.groups ?? 0).toBeGreaterThan(0);
    expect(n?.rows ?? 0).toBeLessThan(n?.keys ?? 0);
    const [facts] = (await site.sql(
      (tx) => tx`SELECT build_facts->'keyGroups' AS key_groups FROM stage_build_state
                 WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { key_groups: boolean }[];
    expect(facts?.key_groups).toBe(true);
    await site.expectOracleEquals(staged);
  }, 300_000);

  it("#1964, #2001 — a deleted deploy target takes its key rows with it", async () => {
    const target = "00000000-0000-4000-8000-000000001964";
    const tables = [
      "stage_page_dep_keys",
      "stage_reference_keys",
      "stage_page_dep_own_keys",
      "stage_page_dep_group_keys",
      "stage_reference_own_keys",
      "stage_reference_group_keys",
    ];
    await site.sql(async (tx) => {
      await tx`INSERT INTO deploy_targets (id, name, env, out_dir)
               VALUES (${target}::uuid, ${`${PFX}-gone`}, 'staging', '/tmp/t1964-gone')`;
      await tx`INSERT INTO stage_page_dep_keys (target_id, key, page_id)
               VALUES (${target}::uuid, 'module:a', ${site.ids.home as string}::uuid)`;
      await tx`INSERT INTO stage_reference_keys (target_id, key, page_id)
               VALUES (${target}::uuid, 'page:a', ${site.ids.home as string}::uuid)`;
      await tx`INSERT INTO stage_page_dep_own_keys (target_id, key, page_id)
               VALUES (${target}::uuid, 'module:a', ${site.ids.home as string}::uuid)`;
      await tx`INSERT INTO stage_reference_own_keys (target_id, key, page_id)
               VALUES (${target}::uuid, 'page:a', ${site.ids.home as string}::uuid)`;
      for (const g of ["stage_page_dep", "stage_reference"]) {
        await tx.unsafe(
          `INSERT INTO ${g}_key_groups (target_id, hash, keys) VALUES ($1::uuid, repeat('a', 64), '{module:b}')`,
          [target],
        );
        await tx.unsafe(
          `INSERT INTO ${g}_group_keys (target_id, key, hash) VALUES ($1::uuid, 'module:b', repeat('a', 64))`,
          [target],
        );
      }
    });
    const left = async (): Promise<number> => {
      let n = 0;
      for (const table of [...tables, "stage_page_dep_key_groups", "stage_reference_key_groups"]) {
        const [row] = (await site.sql((tx) =>
          tx.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE target_id = $1::uuid`, [target]),
        )) as { n: number }[];
        n += row?.n ?? 0;
      }
      return n;
    };
    expect(await left()).toBe(8);
    await site.sql((tx) => tx`DELETE FROM deploy_targets WHERE id = ${target}::uuid`);
    expect(await left()).toBe(0);
    // Another target's rows stay.
    expect((await site.keyRowsDrift()).deps).toEqual([0, 0]);
  }, 60_000);

  it("rows a stopped run wrote that no progress row holds are unknown: the next Stage builds every page (second review of #1883)", async () => {
    await site.stage();
    await stageThatStops(4, { rebuildAll: { reason: "a build whose progress is lost" } });
    const x = (await progressRow())?.run_ids[0] as string;
    expect((await builtBy(x)).length).toBeGreaterThan(0);
    // A sample-mismatch retry that failed before it wrote its progress
    // leaves the stopped run's rows without one.
    await site.sql(async (tx) => {
      await tx`DELETE FROM stage_build_progress WHERE target_id = ${site.stagingTargetId}::uuid`;
    });
    const next = await site.stage();
    expect(next.plan).toMatchObject({ kind: "full" });
    if (next.plan.kind === "full") expect(next.plan.cause).toContain("no Stage continues");
    await site.expectOracleEquals(next);
    // The build of every page replaced the record: no row of the stopped run is left.
    expect(await builtBy(x)).toEqual([]);
  }, 300_000);

  it("a build of every page continued across a stopped run's rows past where it stops (third review of #1883)", async () => {
    await site.stage();
    // An incremental build that plans every page and stops late: its rows
    // reach far into the site.
    const pages = Object.values(site.ids).filter((id) => typeof id === "string");
    const live = new Set(
      (
        (await site.sql(
          (tx) =>
            tx`SELECT id::text AS id FROM pages WHERE deleted_at IS NULL AND status = 'published'`,
        )) as { id: string }[]
      ).map((r) => r.id),
    );
    for (const id of pages) if (live.has(id)) await site.body(id, "Planned by X", null);
    await stageThatStops(8);
    const x = (await progressRow())?.run_ids[0] as string;
    expect((await builtBy(x)).length).toBeGreaterThan(BATCH);
    // A setting every page shows: the next Stage builds every page anew, and
    // stops early, before it reaches what X wrote.
    await site.sql(
      (tx) => tx`UPDATE site_defaults SET site_name = ${`${PFX} renamed`} WHERE id = 1`,
    );
    await stageThatStops(4);
    const y = await progressRow();
    expect(y?.full_build).toBe(true);
    expect(y?.run_ids).toHaveLength(1);
    // The next one continues that build: X's rows are no build of it, so
    // they hold nothing up (before, they forced a new build at every Stage).
    await stageThatStops(4);
    const z = await progressRow();
    expect(z?.run_ids).toHaveLength(2);
    expect(z?.run_ids[0]).toBe(y?.run_ids[0]);
    const last = await site.stage();
    await site.expectOracleEquals(last);
  }, 300_000);

  it("a run's plugin reads only grow: a note of fewer reads that lands last keeps the earlier ones (second review of #1883)", async () => {
    const { runId } = await site.stage();
    const plugin = crypto.randomUUID();
    const note = (tables: string[], coreOps: string[]) =>
      site.run("stage_build.note_run_plugin_reads", {
        runId,
        pluginReads: { [plugin]: { slug: "p", tables, coreOps } },
      });
    await note(["a", "b"], ["pages.list"]);
    // Answered concurrently: the note taken before "b" was read lands last.
    await note(["a"], []);
    await site.run("stage_build.note_run_plugin_reads", {
      runId,
      pluginReads: { [crypto.randomUUID()]: { slug: "q", tables: ["c"], coreOps: [] } },
    });
    const [row] = (await site.sql(
      (tx) => tx`SELECT plugin_reads FROM stage_run_plugin_reads WHERE run_id = ${runId}::uuid`,
    )) as { plugin_reads: Record<string, { slug: string; tables: string[]; coreOps: string[] }> }[];
    expect(row?.plugin_reads[plugin]).toEqual({
      slug: "p",
      tables: ["a", "b"],
      coreOps: ["pages.list"],
    });
    expect(Object.keys(row?.plugin_reads ?? {})).toHaveLength(2);
    await site.sql((tx) => tx`DELETE FROM stage_run_plugin_reads WHERE run_id = ${runId}::uuid`);
  }, 300_000);

  it("the first Stage of a target that stops is continued by the next one (review of #1883)", async () => {
    await site.stage();
    // The target as before its first Stage: no record, no state.
    await site.sql(async (tx) => {
      await tx`DELETE FROM stage_page_deps WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_page_dep_keys WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_page_records WHERE target_id = ${site.stagingTargetId}::uuid`;
      await tx`DELETE FROM stage_build_state WHERE target_id = ${site.stagingTargetId}::uuid`;
    });
    await stageThatStops(4);
    expect((await progressRow())?.full_build).toBe(true);
    const next = await site.stage();
    expect(next.plan.kind).toBe("incremental");
    if (next.plan.kind === "incremental") {
      const total = next.plan.rendered + next.plan.kept + next.plan.sampled;
      expect(next.plan.reasons.new).toBe(total - BATCH);
    }
    await site.expectOracleEquals(next);
  }, 300_000);

  it("a build of every page forced by a base it cannot keep from is continued all the same (review of #1883)", async () => {
    await site.stage();
    const plant = () =>
      site.sql(
        (
          tx,
        ) => tx`UPDATE deploy_runs SET plugin_problems = '[{"slug":"comments","reason":"it did not start"}]'::jsonb
                 WHERE id = (SELECT base_run_id FROM stage_build_state
                             WHERE target_id = ${site.stagingTargetId}::uuid)`,
      );
    await plant();
    const answer = await stageThatStops(4);
    expect(answer).toMatch(/pages it planned were built/);
    // The base is still the one the plugin did not run in: the build of
    // every page does not depend on it, so the next Stage continues it.
    const next = await site.stage();
    expect(next.plan.kind).toBe("incremental");
    if (next.plan.kind === "incremental") {
      const total = next.plan.rendered + next.plan.kept + next.plan.sampled;
      expect(next.plan.reasons.new).toBe(total - BATCH);
    }
    await site.expectOracleEquals(next);
  }, 300_000);

  it("a Stop at each chunk boundary of an incremental build is continued to the same site (review of #1883)", async () => {
    await site.stage();
    const pages = Object.values(site.ids).slice(0, 6);
    for (let after = 1; after < 20; after += 1) {
      for (const id of pages) await site.body(id, `Boundary ${after}`, null);
      process.env.CAELO_TEST_BUILD_STOP_AFTER = String(after);
      let done: Awaited<ReturnType<typeof site.stage>> | null = null;
      try {
        done = await site.stage();
      } catch (e) {
        expect(String(e)).toMatch(/pages it planned were built/);
      } finally {
        delete process.env.CAELO_TEST_BUILD_STOP_AFTER;
      }
      if (done !== null) {
        // It no longer stops: every boundary was tried.
        await site.expectOracleEquals(done);
        expect(after).toBeGreaterThan(3);
        return;
      }
      await site.expectOracleEquals(await site.stage());
    }
    throw new Error("an incremental Stage of six pages stopped at 19 boundaries");
  }, 600_000);

  it("a build killed mid-transaction is continued; the killed chunk is built again (review of #1883)", async () => {
    await site.stage();
    const pause = await mkdtemp(join(tmpdir(), "t1883-kill-"));
    process.env.CAELO_TEST_BUILD_PAUSE = pause;
    // Before the end of the second batch commits: it wrote the first's rows.
    process.env.CAELO_TEST_BUILD_PAUSE_AT = "3";
    const staging = site.stage({ rebuildAll: { reason: "a build to kill" } });
    let killed: unknown = null;
    try {
      while (!existsSync(join(pause, "paused"))) await Bun.sleep(25);
      process.kill(Number(readFileSync(join(pause, "paused"), "utf8")), "SIGKILL");
      await staging.catch((e: unknown) => {
        killed = e;
      });
    } finally {
      delete process.env.CAELO_TEST_BUILD_PAUSE;
      delete process.env.CAELO_TEST_BUILD_PAUSE_AT;
      await rm(pause, { recursive: true, force: true });
    }
    expect(String(killed)).toContain("without a done event");
    const x = (await progressRow())?.run_ids[0] as string;
    // Its open transaction held the first batch's rows: none was committed.
    expect(await builtBy(x)).toEqual([]);
    const next = await site.stage();
    await site.expectOracleEquals(next);
  }, 300_000);

  it("no transaction of a build writes the record of two page batches (review of #1883)", async () => {
    const full = await site.stage({ rebuildAll: { reason: "count the transactions" } });
    const groups = (await site.sql(
      (tx) => tx`SELECT xmin::text AS tx, count(*)::int AS n FROM stage_page_records
                 WHERE target_id = ${site.stagingTargetId}::uuid AND run_id = ${full.runId}::uuid AND built
                 GROUP BY xmin`,
    )) as { tx: string; n: number }[];
    expect(groups.length).toBeGreaterThan(1);
    // CAELO_PAGE_BATCH (the oracle's): a transaction writes one batch's rows.
    for (const g of groups) expect(g.n).toBeLessThanOrEqual(BATCH);
  }, 300_000);

  it("plans from the keys of its own drain; a key the tick notes later waits (review of #1927)", async () => {
    await site.stage();
    const drain = () =>
      site.run<{ mark: string | null }>("stage_build.drain_changes", {
        targetId: site.stagingTargetId,
      });
    await site.body(site.ids.team as string, "The team, drained by the Stage", null);
    const { mark } = await drain();
    // Between the Stage's drain and its plan, a change lands and the tick
    // drains it: the build may have read the data before it.
    await site.body(
      site.ids.about as string,
      "About us, drained by the tick",
      site.ids.team ?? null,
    );
    await drain();
    const keys = await changedKeys();
    const planned = await site.adapter.withAdminTransaction(ORACLE_SYS, (tx) =>
      loadChanges(tx, site.stagingTargetId, mark),
    );
    const upTo = (k: { first: string }) => BigInt(k.first) <= BigInt(mark ?? "0");
    expect(keys.some((k) => !upTo(k))).toBe(true);
    expect(planned.keys.map((k) => k.key).sort()).toEqual(
      keys
        .filter((k) => upTo(k) && !k.key.startsWith("full:"))
        .map((k) => k.key)
        .sort(),
    );
    expect(planned.throughSeq).not.toBeNull();
    expect(BigInt(planned.throughSeq ?? "0") <= BigInt(mark ?? "0")).toBe(true);
    // The next Stage drains both and builds both pages.
    await site.expectOracleEquals(await site.stage());
  }, 180_000);

  it("a key noted again after the mark keeps its earlier change: this Stage and the next plan from it (review of #1927)", async () => {
    await site.stage();
    const drain = () =>
      site.run<{ mark: string | null }>("stage_build.drain_changes", {
        targetId: site.stagingTargetId,
      });
    await site.body(site.ids.team as string, "The team, before the Stage's drain", null);
    const { mark } = await drain();
    const before = await changedKeys();
    expect(before.length).toBeGreaterThan(0);
    // The same page changes again and the tick drains it: its keys are
    // noted again, after the mark.
    await site.body(site.ids.team as string, "The team, after the Stage's drain", null);
    await drain();
    const after = await changedKeys();
    const pageKey = `page:${site.ids.team}`;
    const noted = after.find((k) => k.key === pageKey);
    expect(noted).toBeDefined();
    expect(BigInt(noted?.first ?? "0") <= BigInt(mark ?? "0")).toBe(true);
    expect(BigInt(noted?.last ?? "0") > BigInt(mark ?? "0")).toBe(true);
    // The Stage that drained first plans from the page's earlier change …
    const planned = await site.adapter.withAdminTransaction(ORACLE_SYS, (tx) =>
      loadChanges(tx, site.stagingTargetId, mark),
    );
    expect(planned.keys.map((k) => k.key)).toContain(pageKey);
    // … with the number it was last noted under: a build whose mark is
    // below it did not see the later change (#1883).
    expect(planned.keys.find((k) => k.key === pageKey)?.last).toBe(noted?.last);
    expect(planned.throughSeq).toBe(mark);
    // … and clears only what was last noted up to its mark: the later
    // change waits for the next Stage.
    await site.adapter.withAdminTransaction(ORACLE_SYS, (tx) =>
      clearPlannedKeys(tx, site.stagingTargetId, mark ?? "0"),
    );
    expect((await changedKeys()).map((k) => k.key)).toContain(pageKey);
    const next = await site.stage();
    expect(next.plan).toMatchObject({ kind: "incremental" });
    await site.expectOracleEquals(next);
    expect((await changedKeys()).map((k) => k.key)).not.toContain(pageKey);
  }, 180_000);

  it(`a seeded random sequence of ${STEPS} mutations (seed ${SEED})`, async () => {
    let state = SEED;
    const rand = (n: number): number => {
      // mulberry32: small, seedable, the same sequence on every machine.
      state = (state + 0x6d2b79f5) | 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * n;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand(xs.length))] as T;
    let made = 0;
    const live = async (): Promise<string[]> =>
      (
        (await site.sql(
          (tx) => tx`SELECT id::text AS id FROM pages
                     WHERE slug LIKE ${`${PFX}-%`} AND deleted_at IS NULL AND chat_branch_id IS NULL
                     ORDER BY slug`,
        )) as { id: string }[]
      ).map((r) => r.id);
    const notHome = (id: string, f: () => Promise<unknown>) =>
      id === site.ids.home ? Promise.resolve() : f();
    const mutations: ((pageId: string) => Promise<unknown>)[] = [
      (id) => site.body(id, `Edited ${made}`, null),
      (id) => site.run("pages.update", { pageId: id, title: `Retitled ${made}` }),
      (id) => site.run("pages.update", { pageId: id, shortTitle: `Short ${made}` }),
      (id) =>
        notHome(id, () => site.run("pages.update", { pageId: id, slug: `${PFX}-moved-${made}` })),
      (id) =>
        notHome(id, () =>
          site.run("pages.update", { pageId: id, status: made % 2 === 0 ? "draft" : "published" }),
        ),
      (id) =>
        id === site.ids.news
          ? Promise.resolve()
          : notHome(id, () =>
              site.run("pages.move_many", { moves: [{ pageId: id, parentPageId: site.ids.news }] }),
            ),
      async () => {
        site.ids[`r${made}`] = await site.page(`r${made}`, { parentPageId: site.ids.news });
      },
      (id) =>
        site.run("lists.upsert_many", {
          lists: [
            site.menu([
              ["Home", site.ids.home as string],
              [`Pick ${made}`, id],
            ]),
          ],
        }),
    ];
    for (let step = 0; step < STEPS; step += 1) {
      made += 1;
      const mutate = pick(mutations);
      const pageId = pick(await live());
      await mutateAndCompare(() => mutate(pageId));
    }
  }, 900_000);
});

// #1875 D2 with #1927 — an incremental Stage composes only the pages it
// builds, so it cannot tell which stored check verdicts are unused: it
// only adds. A Stage that composes every page prunes what no page used.
describe("#1875 D2 — the check verdicts across incremental Stages", () => {
  it("an incremental Stage keeps the verdicts it did not ask for; a Stage of every page prunes them", async () => {
    await site.stage();
    // Keys no page of the site uses, far more than it does.
    const stale = Array.from({ length: 2000 }, (_, i) =>
      new Bun.CryptoHasher("sha256").update(`stale ${PFX} ${i}`).digest("hex"),
    );
    const run = Buffer.concat(stale.map((k) => Buffer.from(k, "hex")).sort(Buffer.compare));
    await site.sql(
      (tx) =>
        tx`INSERT INTO check_verdicts (checks, keys) VALUES (${VERDICT_CHECKS_FINGERPRINT}, decode(${run.toString("hex")}, 'hex'))`,
    );
    const staleLeft = async (): Promise<number> => {
      const rows = (await site.sql(
        (tx) => tx`SELECT encode(keys, 'hex') AS k FROM check_verdicts`,
      )) as { k: string }[];
      const held = new Set<string>();
      for (const r of rows)
        for (let at = 0; at < r.k.length; at += 64) held.add(r.k.slice(at, at + 64));
      return stale.filter((k) => held.has(k)).length;
    };
    await site.body(site.ids.team as string, "The team, with its verdicts kept", null);
    const incremental = await site.stage();
    expect(incremental.plan.kind).toBe("incremental");
    expect(await staleLeft()).toBe(stale.length);
    const full = await site.stage({ rebuildAll: { reason: "the verdicts are pruned" } });
    expect(full.plan.kind).toBe("full");
    expect(await staleLeft()).toBe(0);
  }, 300_000);
});
