// SPDX-License-Identifier: MPL-2.0

/**
 * Fourth review of #1883 — a stopped build converges. On a site of about
 * 2,000 pages, a change every page reads, a build that stops mid-site, a
 * second change every page reads between two of its runs, and then runs
 * that each stop after the same number of page batches: every run plans
 * strictly fewer pages than the one before, and the build ends within as
 * many runs as its pages take at that pace (and two more).
 *
 * Before, a continued build planned every reader of a key noted since the
 * FIRST run's mark: one change between two runs had every later run plan
 * every page again, and the build never ended. Each page is planned by the
 * run that last built it now (build-plan.ts).
 *
 * #1954 — the first build of a site whose pages were never published (a
 * new site's first Stage) converges too: such a page is dated with its last
 * content change, not with each run's start, so no run makes it a clock
 * page or changes its face for the pages that list it.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ORACLE_SYS, OracleSite, type OracleStage } from "./fixtures/incremental-oracle.js";

const PFX = `t1883v-${Date.now().toString(36)}`;
/** Pages besides the oracle site's own. */
const FILLER = 2000;
const BATCH = 100;
/**
 * Every run stops once six transactions committed: its setup, then page
 * batches whose rows commit one batch behind (three batches recorded).
 */
const STOP_AFTER = 6;
const PER_RUN = (STOP_AFTER - 3) * BATCH;
const VARS = {
  CAELO_PAGE_BATCH: String(BATCH),
  CAELO_STAGE_SAMPLE_PAGES: "0",
};

let site: OracleSite;

beforeAll(async () => {
  site = await OracleSite.open(PFX);
  await site.seed();
  // The filler pages: published long ago, under the oracle's template (its
  // layout's header shows the shared menu on every page).
  await site.sql(async (tx) => {
    const [pageType] = (await tx`
      SELECT page_type_id::text AS id FROM pages WHERE id = ${site.ids.about}::uuid
    `) as { id: string }[];
    await tx`
      INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                         status, current_path, first_published_at)
      SELECT ${`${PFX}-f`} || g, 'Filler ' || g, 'f' || g, ${site.templateId}::uuid,
             ${pageType?.id as string}::uuid, true, 'published', ${`/${PFX}-f`} || g,
             now() - interval '2 days'
      FROM generate_series(1, ${FILLER}) g`;
    await tx`
      INSERT INTO pages_seo (page_id, meta_description)
      SELECT id, 'About ' || title FROM pages WHERE slug LIKE ${`${PFX}-f%`}
      ON CONFLICT (page_id) DO NOTHING`;
  });
}, 300_000);

afterAll(async () => {
  await site.close();
});

/** A Stage with the test's settings: the Stage, or the pages it planned when it stopped. */
async function hop(
  stopAfter: number | null,
  input: Record<string, unknown> = {},
): Promise<OracleStage | { planned: number }> {
  const vars: Record<string, string> = {
    ...VARS,
    ...(stopAfter === null ? {} : { CAELO_TEST_BUILD_STOP_AFTER: String(stopAfter) }),
  };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await site.stage(input);
  } catch (e) {
    const stop = /(\d+) of the (\d+) pages it planned were built/.exec(String(e));
    if (stop === null) throw e;
    return { planned: Number(stop[2]) };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A change every page reads: the shared menu, which the header shows. */
async function menuChange(label: string): Promise<void> {
  await site.run(
    "lists.upsert_many",
    {
      lists: [
        site.menu([
          ["Home", site.ids.home as string],
          [label, site.ids.news as string],
        ]),
      ],
    },
    ORACLE_SYS,
  );
}

describe("fourth review of #1883 — a stopped build of a large site converges", () => {
  it(`plans strictly fewer pages at every run after a change between runs (${FILLER} pages)`, async () => {
    const first = await hop(null);
    expect("runId" in first).toBe(true);
    await menuChange("News, first");
    const stopped = await hop(STOP_AFTER);
    if (!("planned" in stopped)) throw new Error("the first run after the change did not stop");
    const all = stopped.planned;
    expect(all > FILLER).toBe(true);
    // Between two runs: every page reads it again, those the first run
    // built and those it did not.
    await menuChange("News, second");
    const planned: number[] = [];
    const bound = Math.ceil(all / PER_RUN) + 2;
    let done: OracleStage | null = null;
    for (let run = 0; run < bound && done === null; run += 1) {
      const r = await hop(STOP_AFTER);
      if ("runId" in r) done = r;
      else {
        planned.push(r.planned);
        // Nothing left to build: the run that ends the build only keeps
        // pages (more transactions than the stop allows on this site).
        if (r.planned === 0) break;
      }
    }
    console.log(`[t1883v] planned per run after the change: ${planned.join(", ")}`);
    expect(planned[0]).toBe(all);
    for (let i = 1; i < planned.length; i += 1)
      expect({ run: i, fewer: (planned[i] as number) < (planned[i - 1] as number) }).toEqual({
        run: i,
        fewer: true,
      });
    if (done === null) {
      expect({ runs: planned.length, last: planned[planned.length - 1] }).toEqual({
        runs: planned.length,
        last: 0,
      });
      const end = await hop(null);
      if (!("runId" in end)) throw new Error("the run that ends the build stopped");
      done = end;
    }
    expect(done.plan).toMatchObject({ kind: "incremental", rendered: 0 });
    await site.expectOracleEquals(done);
  }, 1_800_000);

  it(`#1954 — the first build of ${FILLER} never-published pages converges, and the Stage after it builds nothing`, async () => {
    // Pages that never went live: a new site's, before its first Publish live.
    await site.sql(
      (tx) => tx`UPDATE pages SET first_published_at = NULL WHERE slug LIKE ${`${PFX}-f%`}`,
    );
    const stopped = await hop(STOP_AFTER, {
      rebuildAll: { reason: "the first build of never-published pages" },
    });
    if (!("planned" in stopped)) throw new Error("the first run did not stop");
    const all = stopped.planned;
    expect(all > FILLER).toBe(true);
    const planned = [all];
    const bound = Math.ceil(all / PER_RUN) + 2;
    let done: OracleStage | null = null;
    for (let run = 0; run < bound && done === null; run += 1) {
      const r = await hop(STOP_AFTER);
      if ("runId" in r) done = r;
      else {
        planned.push(r.planned);
        if (r.planned === 0) break;
      }
    }
    console.log(`[t1954v] planned per run of the first build: ${planned.join(", ")}`);
    // Before #1954 every run planned every never-published page again (its
    // date was the run's start): the build never ended.
    for (let i = 1; i < planned.length; i += 1)
      expect({ run: i, fewer: (planned[i] as number) < (planned[i - 1] as number) }).toEqual({
        run: i,
        fewer: true,
      });
    if (done === null) {
      const end = await hop(null);
      if (!("runId" in end)) throw new Error("the run that ends the build stopped");
      done = end;
    }
    // Nothing changed since: no never-published page is a clock page. The
    // idle Stage keeps every page the build wrote, so its comparison with a
    // build of every page covers the build's too (one oracle build fewer).
    const idle = await hop(null);
    if (!("runId" in idle)) throw new Error("the idle Stage stopped");
    expect(idle.plan).toMatchObject({
      kind: "incremental",
      rendered: 0,
      reasons: { clock: 0, face: 0 },
    });
    await site.expectOracleEquals(idle);
    // Each shows its last content change as its first publication, which
    // Publish live will store (not the start of any run).
    const [filler] = (await site.sql(
      (tx) => tx`SELECT current_path, updated_at FROM pages WHERE slug = ${`${PFX}-f1`}`,
    )) as { current_path: string; updated_at: Date }[];
    const html = await Bun.file(`${idle.buildDir}${filler?.current_path}/index.html`).text();
    expect(html).toContain(new Date(filler?.updated_at as Date).toISOString());
  }, 1_800_000);
});
