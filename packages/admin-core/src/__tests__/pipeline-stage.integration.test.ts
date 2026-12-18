// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — real Stages on the pipeline
 * (`deploy.trigger` with `CAELO_STAGE_PIPELINE=1`, no plugin active), each
 * compared with the oracle: a build of every page by the generator from the
 * same state and the same run start, file for file and byte for byte.
 *
 * A Stage of the pipeline plans from its own record (migration 1240) and
 * renders only the pages a change reaches; the others keep their files and
 * give the site files their entries from their kept pack indexes. Where a
 * mutation reaches few pages the Stage must also have rendered few.
 *
 * The record is derived state: after the mutations, a Stage that builds
 * every page writes it anew, and what the incremental Stages maintained
 * must equal what that rebuild writes (maintained == rebuilt). A build that
 * fails leaves the record as it was.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localBuildPluginServicesFor, resetPluginHost } from "@caelo-cms/plugin-host";
import {
  BUILD_INTERNAL_FILES,
  type BuildOutput,
  type DeployTarget,
  DiskOutput,
} from "@caelo-cms/static-generator";
import { resolveGeneratorCli, runGenerator } from "../deploy/generator-subprocess.js";
import { readStagedChanges } from "../search-feed/live-versions.js";
import { runPipelineBuild } from "../stage/pipeline/coordinator.js";
import { childProcessLauncher } from "../stage/pipeline/launcher.js";
import {
  parseRecordSegment,
  type RecordRow,
  readRecordRows,
  recordSegmentText,
} from "../stage/pipeline/record-segments.js";
import { DirectoryStore, pipelineKeys, segmentOf } from "../stage/pipeline/store.js";
import {
  comparable,
  filesOf,
  ORACLE_SYS,
  ORACLE_TARGET_ID,
  OracleSite,
  type OracleStage,
  type OracleStagePlan,
} from "./fixtures/incremental-oracle.js";

const PFX = `t1872-${Date.now().toString(36)}`;
/** The oracle site's published pages. */
const PAGES = 8;

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of [
    ["CAELO_STAGE_PIPELINE", "1"],
    ["CAELO_PIPELINE_CHUNK_PAGES", "3"],
    ["CAELO_PIPELINE_SHARDS", "2"],
  ] as const) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
  site = await OracleSite.open(PFX);
  await site.seed();
}, 180_000);

afterAll(async () => {
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.sql((tx) => tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`);
  await site.close();
});

/** The oracle: the generator's build of every page from the state now, at the Stage's start. */
async function expectOracleEquals(staged: OracleStage): Promise<void> {
  const runId = crypto.randomUUID();
  const target: DeployTarget = {
    id: ORACLE_TARGET_ID,
    name: "oracle",
    env: "staging",
    outDir: "output/oracle",
    baseUrl: site.oracleBaseUrl,
    robotsDefault: "noindex",
  };
  await site.sql(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${runId}::uuid, ${ORACLE_TARGET_ID}::uuid, ${ORACLE_SYS.actorId}::uuid, 'running',
              ${staged.publishAt}::timestamptz)`,
  );
  const built = await runGenerator(site.registry, site.adapter, ORACLE_SYS, {
    cliPath: resolveGeneratorCli(),
    runId,
    target,
    repoRoot: site.root,
    publishAt: staged.publishAt,
    syncCurrent: false,
    retainBuilds: 0,
    mediaDelivery: "link",
  });
  // The oracle's run is no Stage of anything: it leaves no row behind.
  await site.sql((tx) => tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`);
  if (!built.ok) throw new Error(`the oracle build failed: ${built.message} ${built.stderr}`);
  const oracleDir = join(site.root, "output/oracle/builds", runId);
  const stageFiles = await filesOf(staged.buildDir);
  expect(stageFiles).toEqual(await filesOf(oracleDir));
  // The manifest staging is served by names the directory's files, as the
  // Stage listed them: the publisher walked nothing.
  const manifest = JSON.parse(await readFile(`${staged.buildDir}.manifest.json`, "utf8")) as {
    files: Record<string, unknown>;
  };
  expect(Object.keys(manifest.files).sort()).toEqual(
    stageFiles.filter((file) => !BUILD_INTERNAL_FILES.has(file)),
  );
  for (const file of stageFiles) {
    expect({ file, bytes: await comparable(staged.buildDir, file) }).toEqual({
      file,
      bytes: await comparable(oracleDir, file),
    });
  }
}

/** Stage after `mutate`, check the plan, and compare the Stage with the oracle. */
async function mutateAndCompare(
  mutate: () => Promise<unknown>,
  expectPlan: (plan: OracleStagePlan) => void = () => {},
): Promise<OracleStage> {
  await mutate();
  const staged = await site.stage();
  expectPlan(staged.plan);
  await expectOracleEquals(staged);
  return staged;
}

/** The entries objects in the store, as `<run>/<segment>.jsonl` and `<run>/summary.json`. */
async function entryObjects(): Promise<string[]> {
  const out: string[] = [];
  for (const run of await readdir(join(keptRoot(), "entries"))) {
    for (const file of await readdir(join(keptRoot(), "entries", run))) out.push(`${run}/${file}`);
  }
  return out.sort();
}

/** The entries objects the committed record names. */
async function entryPointers(): Promise<string[]> {
  const [state] = (await site.sql(
    (tx) =>
      tx`SELECT facts FROM stage_pipeline_state WHERE target_id = ${site.stagingTargetId}::uuid`,
  )) as { facts: { segments?: { entries?: Record<string, string>; summary?: string } } }[];
  const segments = state?.facts.segments;
  return [
    ...Object.entries(segments?.entries ?? {}).map(([segment, run]) => `${run}/${segment}.jsonl`),
    ...(segments?.summary ? [`${segments.summary}/summary.json`] : []),
  ].sort();
}

/** The faces objects in the store, as `<run>/<segment>.json`. */
async function faceObjects(): Promise<string[]> {
  const out: string[] = [];
  for (const run of await readdir(join(keptRoot(), "faces"))) {
    for (const file of await readdir(join(keptRoot(), "faces", run))) out.push(`${run}/${file}`);
  }
  return out.sort();
}

/** The faces objects the committed record names, as `<run>/<segment>.json`. */
async function facePointers(): Promise<string[]> {
  const [state] = (await site.sql(
    (tx) =>
      tx`SELECT facts FROM stage_pipeline_state WHERE target_id = ${site.stagingTargetId}::uuid`,
  )) as { facts: { segments?: { faces: Record<string, string> } } }[];
  return Object.entries(state?.facts.segments?.faces ?? {})
    .map(([segment, run]) => `${run}/${segment}.json`)
    .sort();
}

/** The pages a Stage rendered from kept content. */
const reused = (plan: OracleStagePlan): number => (plan as { reused?: number }).reused ?? 0;

/** Where the staging target's pipeline store keeps what outlives a run. */
const keptRoot = (): string => join(site.root, "output/staging/pipeline");

/** The kept content objects in the store, as `<run>/<chunk>`, sorted. */
async function contentObjects(): Promise<string[]> {
  const root = join(keptRoot(), "content");
  const out: string[] = [];
  for (const run of await readdir(root).catch(() => [])) {
    for (const file of await readdir(join(root, run)))
      out.push(`${run}/${file.replace(".json", "")}`);
  }
  return out.sort();
}

/** Per segment, the run whose object holds the committed record's page rows. */
async function recordSegments(): Promise<Record<string, string>> {
  const [state] = (await site.sql(
    (tx) =>
      tx`SELECT facts FROM stage_pipeline_state WHERE target_id = ${site.stagingTargetId}::uuid`,
  )) as { facts: { segments?: { record?: Record<string, string> } } }[];
  return state?.facts.segments?.record ?? {};
}

/** The committed record's page rows, from the segments its state names. */
async function recordRows(): Promise<Map<string, RecordRow>> {
  return readRecordRows(new DirectoryStore(keptRoot()), await recordSegments());
}

/** The record segment objects in the store, as `<run>/<segment>.jsonl`. */
async function recordObjects(): Promise<string[]> {
  const out: string[] = [];
  for (const run of await readdir(join(keptRoot(), "record")).catch(() => [])) {
    for (const file of await readdir(join(keptRoot(), "record", run))) out.push(`${run}/${file}`);
  }
  return out.sort();
}

/** The record segment objects the committed record names. */
async function recordPointers(): Promise<string[]> {
  return Object.entries(await recordSegments())
    .map(([segment, run]) => `${run}/${segment}.jsonl`)
    .sort();
}

/** The content objects the committed record's page rows name, sorted. */
async function contentPointers(): Promise<string[]> {
  const at = new Set<string>();
  for (const row of (await recordRows()).values()) {
    if (row.contentRun !== null) at.add(`${row.contentRun}/${row.contentChunk}`);
  }
  return [...at].sort();
}

/** How many pages a run rendered from content it read from Postgres itself. */
async function contentReads(runId: string): Promise<number> {
  let n = 0;
  for (const row of (await recordRows()).values()) {
    if (row.runId === runId && row.contentRun === runId) n += 1;
  }
  return n;
}

const rendered = (plan: OracleStagePlan): number => {
  expect(plan.kind).toBe("incremental");
  return plan.kind === "incremental" ? plan.rendered : -1;
};

/**
 * The record as its readers see it at the committed generation: each
 * page's digests, its read keys (its own and its group's) and its findings.
 * Which run and chunk rendered a page is left out: a rebuild renders all.
 */
async function recordOf(): Promise<unknown> {
  const rows = await recordRows();
  const out: unknown[] = [];
  for (const pageId of [...rows.keys()].sort()) {
    const p = rows.get(pageId) as RecordRow;
    const [keys] = (await site.sql(
      (tx) => tx`
        SELECT ARRAY(
                 SELECT k.key FROM stage_pipeline_keys k JOIN stage_pipeline_state s
                   ON s.target_id = k.target_id
                 WHERE k.target_id = ${site.stagingTargetId}::uuid AND k.page_id = ${pageId}::uuid
                   AND k.gen_from <= s.gen AND (k.gen_to IS NULL OR k.gen_to > s.gen)
                 UNION
                 SELECT unnest(g.keys) FROM stage_pipeline_key_groups g
                 WHERE g.target_id = ${site.stagingTargetId}::uuid AND g.hash = ${p.keyGroup}
                 ORDER BY 1
               ) AS keys,
               ARRAY(
                 SELECT f.consumer || ' ' || f.code || ' ' || coalesce(f.target_ref, '')
                 FROM stage_pipeline_findings f JOIN stage_pipeline_state s
                   ON s.target_id = f.target_id
                 WHERE f.target_id = ${site.stagingTargetId}::uuid AND f.page_id = ${pageId}::uuid
                   AND f.gen_from <= s.gen AND (f.gen_to IS NULL OR f.gen_to > s.gen)
                 ORDER BY f.n
               ) AS findings`,
    )) as { keys: string[]; findings: string[] }[];
    out.push({
      page_id: pageId,
      face_digest: p.faceDigest,
      link_digest: p.linkDigest,
      built: p.built,
      clock: p.clock,
      page_sets: p.pageSets,
      output_hash: p.outputHash,
      files_digest: p.filesDigest,
      paths_digest: p.pathsDigest,
      keys_digest: p.keysDigest,
      keys: keys?.keys ?? [],
      findings: keys?.findings ?? [],
    });
  }
  return out;
}

/**
 * Rows of the record no reader sees any more (closed at or below the
 * committed generation), and record segment objects the record does not
 * name.
 */
async function supersededRows(): Promise<number> {
  const named = new Set(await recordPointers());
  const strays = (await recordObjects()).filter((o) => !named.has(o)).length;
  const [row] = (await site.sql(
    (tx) => tx`
      SELECT (SELECT count(*) FROM stage_pipeline_keys k WHERE k.target_id = s.target_id AND k.gen_to <= s.gen)
           + (SELECT count(*) FROM stage_pipeline_findings f WHERE f.target_id = s.target_id AND f.gen_to <= s.gen)
           + (SELECT count(*) FROM stage_pipeline_run_chunks c WHERE c.target_id = s.target_id)
             AS n
      FROM stage_pipeline_state s WHERE s.target_id = ${site.stagingTargetId}::uuid`,
  )) as { n: string }[];
  return Number(row?.n ?? -1) + strays;
}

describe("#1872 — Stages on the pipeline equal a build of every page", () => {
  it("the first Stage builds every page and writes the record", async () => {
    const staged = await mutateAndCompare(async () => {});
    expect(staged.plan).toMatchObject({
      kind: "full",
      cause: "there is no record of an earlier build to keep pages from",
    });
    // The plan says how large the objects are that hold a line per page.
    const stored = (staged.plan as { storedKb?: { entries: number; faces: number } }).storedKb;
    expect(stored?.entries).toBeGreaterThan(0);
    expect(stored?.faces).toBeGreaterThan(0);
    const record = (await recordOf()) as { built: boolean; keys: string[] }[];
    expect(record.filter((r) => r.built).length).toBe(PAGES);
    // A page's own key is not stored; what it read of the site is.
    expect(record.every((r) => !r.built || r.keys.some((k) => k.startsWith("module:")))).toBeTrue();
    expect(record.some((r) => r.keys.some((k) => k.startsWith("page:")))).toBeFalse();
    // The generator's own record is not written by a pipeline Stage.
    const old = (await site.sql(
      (tx) => tx`SELECT count(*)::int AS n FROM stage_page_records
                 WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { n: number }[];
    expect(old[0]?.n).toBe(0);
  }, 240_000);

  it("a Stage without a change renders no page", async () => {
    const staged = await mutateAndCompare(async () => {});
    expect(rendered(staged.plan)).toBe(0);
    // Some of the pages it keeps are built again by the sample check.
    const plan = staged.plan.kind === "incremental" ? staged.plan : null;
    expect((plan?.kept ?? 0) + (plan?.sampled ?? 0)).toBe(PAGES);
    expect(plan?.sampled).toBeGreaterThan(0);
  }, 240_000);

  it("a Stage that samples kept pages keeps their changes for Publish live", async () => {
    // A Stage without a change reaches no page, so every page it samples
    // lies in a segment it takes by its summary: the sampled page is built
    // only to check it, and its change is the one already recorded. A
    // sample of 1 (with at most one page per template and page type beside
    // it) keeps most pages, so the Stage starts from the served build
    // whichever pages the sample picks: the case is not left to chance.
    process.env.CAELO_STAGE_SAMPLE_PAGES = "1";
    try {
      const staged = await mutateAndCompare(async () => {});
      expect(rendered(staged.plan)).toBe(0);
      const plan = staged.plan.kind === "incremental" ? staged.plan : null;
      expect(plan?.sampled).toBeGreaterThan(0);
      // More pages kept than built again: the build starts from the served one.
      expect(plan?.kept).toBeGreaterThan(plan?.sampled ?? PAGES);
      // None was ever live: a change for every page, the sampled ones too.
      const set = await site.adapter.withAdminTransaction(
        ORACLE_SYS,
        (tx) => readStagedChanges(tx, staged.runId),
        { holder: "test.staged_changes" },
      );
      expect(set?.changes).toHaveLength(PAGES);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 240_000);

  it("one page's content reaches that page only", async () => {
    const staged = await mutateAndCompare(() =>
      site.body(site.ids.team as string, "The team, in other words", null),
    );
    expect(rendered(staged.plan)).toBe(1);
    // What the Stage changes against live is kept by generation: it wrote a
    // row for the pages it rendered, not for every page of the site.
    const [wrote] = (await site.sql(
      (tx) => tx`
        SELECT count(*)::int AS n FROM stage_pipeline_changes c
        JOIN stage_pipeline_gens g ON g.target_id = c.target_id AND g.gen = c.gen_from
        WHERE g.run_id = ${staged.runId}::uuid`,
    )) as { n: number }[];
    const sampledPages = staged.plan.kind === "incremental" ? staged.plan.sampled : 0;
    expect(wrote?.n).toBeGreaterThanOrEqual(1);
    expect(wrote?.n).toBeLessThanOrEqual(1 + sampledPages);
    // And its run reads back a change for every page (none was ever live).
    const set = await site.adapter.withAdminTransaction(
      ORACLE_SYS,
      (tx) => readStagedChanges(tx, staged.runId),
      { holder: "test.staged_changes" },
    );
    expect(set?.changes).toHaveLength(PAGES);
  }, 240_000);

  it("a page's title reaches the pages that show it", async () => {
    const staged = await mutateAndCompare(() =>
      site.run("pages.update", { pageId: site.ids.n3, title: "The third news" }),
    );
    // The page itself, the overview that lists the news, and the home's latest.
    const n = rendered(staged.plan);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(n).toBeLessThan(PAGES);
    // Only the face of the retitled page moved: the Stage wrote its
    // segment's faces and kept every other segment's object.
    expect(await readdir(join(keptRoot(), "faces", staged.runId))).toEqual([
      `${segmentOf(site.ids.n3 as string)}.json`,
    ]);
    expect(await faceObjects()).toEqual(await facePointers());
    // Its entries: the segments of the pages it rendered, and the summary;
    // every other segment's object is the one the record named before.
    const wrote = await readdir(join(keptRoot(), "entries", staged.runId));
    expect(wrote).toContain("summary.json");
    expect(wrote.length).toBeLessThanOrEqual(n + 1);
    expect(await entryObjects()).toEqual(await entryPointers());
    // Its record rows: the segments of the pages it rendered (the sampled
    // ones included), nothing else.
    const sampled = staged.plan.kind === "incremental" ? staged.plan.sampled : 0;
    expect((await readdir(join(keptRoot(), "record", staged.runId))).length).toBeLessThanOrEqual(
      n + sampled,
    );
    expect(await recordObjects()).toEqual(await recordPointers());
  }, 240_000);

  it("the shared menu reaches every page", async () => {
    const staged = await mutateAndCompare(() =>
      site.run("lists.upsert_many", {
        lists: [
          site.menu([
            ["Home", site.ids.home as string],
            ["News", site.ids.news as string],
            ["About", site.ids.about as string],
          ]),
        ],
      }),
    );
    expect(rendered(staged.plan)).toBe(PAGES);
    // No page's own rows changed: every page is rendered from the content
    // the Stages before kept, and the files equal a build that read all of
    // it from Postgres (the oracle, above).
    expect(reused(staged.plan)).toBe(PAGES);
    expect(await contentReads(staged.runId)).toBe(0);
  }, 240_000);

  it("a page whose own rows changed is read again, the others are rendered from kept content", async () => {
    const staged = await mutateAndCompare(async () => {
      await site.body(site.ids.team as string, "The team, read again", null);
      await site.run("lists.upsert_many", {
        lists: [
          site.menu([
            ["Start", site.ids.home as string],
            ["News", site.ids.news as string],
            ["About", site.ids.about as string],
          ]),
        ],
      });
    });
    expect(rendered(staged.plan)).toBe(PAGES);
    expect(reused(staged.plan)).toBe(PAGES - 1);
    // The next Stage that renders every page uses the content this one read.
    const next = await mutateAndCompare(() =>
      site.run("lists.upsert_many", {
        lists: [
          site.menu([
            ["Home", site.ids.home as string],
            ["News", site.ids.news as string],
            ["About", site.ids.about as string],
          ]),
        ],
      }),
    );
    expect(reused(next.plan)).toBe(PAGES);
    // Every kept content object is named by a page row, and none is left over.
    expect(await contentObjects()).toEqual(await contentPointers());
    // The entries and faces objects the record names by segment, none other.
    expect(await entryObjects()).toEqual(await entryPointers());
    expect(await faceObjects()).toEqual(await facePointers());
    expect(await recordObjects()).toEqual(await recordPointers());
    // What the Stage left to delete in the store is deleted.
    const [state] = (await site.sql(
      (tx) =>
        tx`SELECT purge FROM stage_pipeline_state WHERE target_id = ${site.stagingTargetId}::uuid`,
    )) as { purge: string[] }[];
    expect(state?.purge).toEqual([]);
  }, 300_000);

  it("with reuse switched off the same Stage reads every page, and builds the same files", async () => {
    process.env.CAELO_PIPELINE_REUSE = "0";
    try {
      const staged = await mutateAndCompare(() =>
        site.run("lists.upsert_many", {
          lists: [
            site.menu([
              ["Home page", site.ids.home as string],
              ["News", site.ids.news as string],
              ["About", site.ids.about as string],
            ]),
          ],
        }),
      );
      expect(rendered(staged.plan)).toBe(PAGES);
      expect(reused(staged.plan)).toBe(0);
    } finally {
      delete process.env.CAELO_PIPELINE_REUSE;
    }
  }, 240_000);

  it("a kept content object that does not hold what Postgres holds stops the Stage: a bug is filed and every page is read", async () => {
    // Plant a difference in the kept content of one page: as if the planner
    // had missed a change to the page's own rows.
    const about = (await recordRows()).get(site.ids.about as string);
    const pointer = { run: about?.contentRun, chunk: about?.contentChunk };
    const file = join(
      keptRoot(),
      pipelineKeys.content(pointer?.run as string, pointer?.chunk as number),
    );
    const object = JSON.parse(await readFile(file, "utf8")) as {
      pages: Record<string, { seo: Record<string, unknown> }>;
    };
    (object.pages[site.ids.about as string] as { seo: Record<string, unknown> }).seo.title =
      "planted";
    await writeFile(file, JSON.stringify(object));
    const bugs = async (): Promise<number> =>
      (
        (await site.sql(
          (tx) =>
            tx`SELECT count(*)::int AS n FROM ai_bug_reports WHERE title LIKE '%sample check%'`,
        )) as { n: number }[]
      )[0]?.n ?? 0;
    const before = await bugs();
    process.env.CAELO_STAGE_SAMPLE_PAGES = "1000";
    try {
      const staged = await mutateAndCompare(() =>
        site.run("lists.upsert_many", {
          lists: [
            site.menu([
              ["Home", site.ids.home as string],
              ["News", site.ids.news as string],
              ["About us", site.ids.about as string],
            ]),
          ],
        }),
      );
      expect(staged.plan.kind).toBe("full");
      expect(staged.plan.kind === "full" && staged.plan.cause).toContain(
        "the sample check built 1 kept page(s) differently",
      );
      expect(reused(staged.plan)).toBe(0);
      expect(await bugs()).toBe(before + 1);
      // The kept content is what Postgres holds again.
      expect(await contentObjects()).toEqual(await contentPointers());
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 300_000);

  it("a link to a page that is unpublished is found while it renders, and Publish live will refuse it", async () => {
    const staged = await mutateAndCompare(() =>
      site.run("pages.set_status_many", { pageIds: [site.ids.team], status: "draft" }),
    );
    expect(staged.plan.kind).toBe("incremental");
    const [run] = (await site.sql(
      (tx) => tx`SELECT reference_check FROM deploy_runs WHERE id = ${staged.runId}::uuid`,
    )) as {
      reference_check: { issues: { problem: string; targetPageId: string; pageIds: string[] }[] };
    }[];
    expect(run?.reference_check.issues.map((i) => [i.problem, i.targetPageId, i.pageIds])).toEqual([
      ["unpublished-target", site.ids.team, [site.ids.about]],
    ]);

    // Published again: the finding goes with the page that is rendered again.
    const again = await mutateAndCompare(() =>
      site.run("pages.set_status_many", { pageIds: [site.ids.team], status: "published" }),
    );
    const [after] = (await site.sql(
      (tx) => tx`SELECT reference_check FROM deploy_runs WHERE id = ${again.runId}::uuid`,
    )) as { reference_check: { issues: unknown[] } }[];
    expect(after?.reference_check.issues).toEqual([]);
  }, 240_000);

  it("a new page and a deleted page reach the lists that show them", async () => {
    let created = "";
    const added = await mutateAndCompare(async () => {
      created = await site.page("n5", { parentPageId: site.ids.news });
      await site.body(created, "News 5", null);
    });
    expect(rendered(added.plan)).toBeGreaterThanOrEqual(2);
    expect(rendered(added.plan)).toBeLessThan(PAGES + 1);
    const removed = await mutateAndCompare(() => site.run("pages.delete", { pageId: created }));
    expect(removed.plan.kind === "incremental" && removed.plan.removed).toBe(1);
  }, 240_000);

  it("the sitemap in parts: a Stage of one page writes its part and keeps the served build's others", async () => {
    // Without sampled pages the build starts from the served one and folds
    // only the segments it changes; a part of one URL splits the sitemap.
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    process.env.CAELO_SITEMAP_PART_URLS = "1";
    const parts = async (stage: OracleStage): Promise<string[]> =>
      (await readdir(stage.buildDir))
        .filter((f) => /^sitemap-pages-[0-9a-f]+\.xml$/.test(f))
        .sort();
    try {
      // Across a size every part is written anew, each equal to a build of every page.
      const split = await mutateAndCompare(() =>
        site.body(site.ids.about as string, "About, in a sitemap of parts", null),
      );
      const before = await parts(split);
      expect(before.length).toBeGreaterThan(1);
      // One page: the Stage equals a build of every page.
      const one = await mutateAndCompare(() =>
        site.body(site.ids.team as string, "The team, in one part", null),
      );
      expect(rendered(one.plan)).toBe(1);
      expect(await parts(one)).toEqual(before);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
      delete process.env.CAELO_SITEMAP_PART_URLS;
    }
  }, 240_000);

  it("a page the Stage builds without a meta description is refused by the plan", async () => {
    // The target has the pipeline's record, so the Stage's start reads no
    // page's SEO row: the plan checks the pages it builds.
    const team = site.ids.team as string;
    const [before] = (await site.sql(
      (tx) => tx`SELECT meta_description FROM pages_seo WHERE page_id = ${team}::uuid`,
    )) as { meta_description: string }[];
    expect(before?.meta_description.length).toBeGreaterThan(0);
    await site.sql(
      (tx) => tx`UPDATE pages_seo SET meta_description = '' WHERE page_id = ${team}::uuid`,
    );
    await expect(site.stage()).rejects.toThrow(/meta description/i);
    // With the description back the next Stage builds the page and equals the oracle.
    const staged = await mutateAndCompare(() =>
      site.sql(
        (tx) =>
          tx`UPDATE pages_seo SET meta_description = ${before?.meta_description ?? ""}
             WHERE page_id = ${team}::uuid`,
      ),
    );
    expect(staged.plan.kind).toBe("incremental");
  }, 240_000);

  it("a Stage of few pages starts from the served build: kept files are the same files, dropped ones go, and an older directory is taken over", async () => {
    // Without sampled pages most pages are kept, so the build starts from
    // the served one (`BuildOutput.startFrom`) instead of keeping file by file.
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    /** How a Stage made its directory the served build's: by its run's phases. */
    const startedBy = async (stage: OracleStage): Promise<string[]> => {
      const [run] = (await site.sql(
        (tx) => tx`SELECT phase_timings FROM deploy_runs WHERE id = ${stage.runId}::uuid`,
      )) as { phase_timings: { phase: string }[] }[];
      return (run?.phase_timings ?? [])
        .map((p) => p.phase)
        .filter((phase) => /take-over-directory|copy-served-tree/.test(phase));
    };
    try {
      const before = await site.stage();
      // The Stage before it kept its files one by one, so nothing is known
      // about what it changed: this one copies the served tree.
      expect(await startedBy(before)).toEqual(["generator.kept-pages.copy-served-tree"]);
      const [{ current_path: homePath }] = (await site.sql(
        (tx) => tx`SELECT current_path FROM pages WHERE id = ${site.ids.home}::uuid`,
      )) as [{ current_path: string }];
      const homeFile = (stage: OracleStage): string => join(stage.buildDir, homePath, "index.html");
      // One page changes: the others' files are the served build's own.
      const edited = await mutateAndCompare(() =>
        site.body(site.ids.team as string, "The team, in a build that starts from the last", null),
      );
      expect(rendered(edited.plan)).toBe(1);
      expect((await stat(homeFile(edited))).ino).toBe((await stat(homeFile(before))).ino);
      // It copied nothing: it took the directory of the build before the
      // served one and repaired the paths the served build had changed.
      expect(await startedBy(edited)).toEqual(["generator.kept-pages.take-over-directory"]);
      // The served build keeps its own bytes of the page that changed.
      const [{ current_path: teamPath }] = (await site.sql(
        (tx) => tx`SELECT current_path FROM pages WHERE id = ${site.ids.team}::uuid`,
      )) as [{ current_path: string }];
      expect(await readFile(join(before.buildDir, teamPath, "index.html"), "utf8")).not.toContain(
        "in a build that starts from the last",
      );
      // A new page and then its deletion: its files come and go, and each
      // build equals a build of every page (the oracle compares the file list).
      let created = "";
      const added = await mutateAndCompare(async () => {
        created = await site.page("n6", { parentPageId: site.ids.news });
        await site.body(created, "News 6", null);
      });
      expect(added.plan.kind).toBe("incremental");
      // That Stage took the directory of `before` (two Stages back).
      expect(await startedBy(added)).toEqual(["generator.kept-pages.take-over-directory"]);
      expect(await stat(before.buildDir).catch(() => null)).toBeNull();
      const removed = await mutateAndCompare(() => site.run("pages.delete", { pageId: created }));
      expect(removed.plan.kind === "incremental" && removed.plan.removed).toBe(1);
      expect(await startedBy(removed)).toEqual(["generator.kept-pages.take-over-directory"]);
      expect(await stat(edited.buildDir).catch(() => null)).toBeNull();
      // The served build and the one before it are whole; no directory was added.
      expect((await stat(added.buildDir)).isDirectory()).toBe(true);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 300_000);

  it("a build that fails leaves the record as it was", async () => {
    const before = await recordOf();
    const segmentsBefore = await recordSegments();
    const segmentBytes = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const [segment, run] of Object.entries(segmentsBefore)) {
        out[segment] = await readFile(
          join(keptRoot(), pipelineKeys.recordSegment(run, segment)),
          "utf8",
        );
      }
      return out;
    };
    const bytesBefore = await segmentBytes();
    await site.body(site.ids.team as string, "The team, edited before a build that fails", null);
    const [staging] = (await site.sql(
      (tx) => tx`SELECT name, out_dir, base_url, robots_default, page_url_style
                 FROM deploy_targets WHERE id = ${site.stagingTargetId}::uuid`,
    )) as {
      name: string;
      out_dir: string;
      base_url: string;
      robots_default: "noindex";
      page_url_style: "directory";
    }[];
    const runId = crypto.randomUUID();
    const disk = new DiskOutput(join(site.root, "output/staging/builds", runId));
    // The output fails on the changed page's file: the chunk's rows are
    // written, the build is not.
    const failing: BuildOutput = {
      local: true,
      write: (f) =>
        f.relPath.includes("team") ? Promise.reject(new Error("the disk is full")) : disk.write(f),
      flush: () => disk.flush(),
      canKeepFrom: (id) => disk.canKeepFrom(id),
      keep: (path, id) => disk.keep(path, id),
    };
    const drained = await site.run<{ mark: string | null }>("stage_build.drain_changes", {
      targetId: site.stagingTargetId,
    });
    await expect(
      runPipelineBuild(
        {
          inTx: (holder, fn) => site.adapter.withAdminTransaction(ORACLE_SYS, fn, { holder }),
          backend: {
            store: new DirectoryStore(join(site.root, "output/staging/pipeline")),
            launcher: childProcessLauncher(),
          },
          plugins: localBuildPluginServicesFor(runId),
        },
        {
          runId,
          target: {
            id: site.stagingTargetId,
            name: staging?.name as string,
            env: "staging",
            outDir: staging?.out_dir as string,
            baseUrl: staging?.base_url as string,
            robotsDefault: "noindex",
            pageUrlStyle: "directory",
          },
          root: site.root,
          publishAt: new Date().toISOString(),
          output: failing,
          mediaDelivery: "link",
          syncCurrent: false,
          retainBuilds: 0,
          record: { targetId: site.stagingTargetId, force: null, keysThrough: drained.mark },
        },
      ),
    ).rejects.toThrow("the disk is full");
    // Nothing a reader sees moved: the state names the same segments,
    // which hold the same bytes, whatever the failed run wrote beside them.
    expect(await recordOf()).toEqual(before);
    expect(await recordSegments()).toEqual(segmentsBefore);
    expect(await segmentBytes()).toEqual(bytesBefore);
    // The next Stage renders the changed page, as if the failed build had not run.
    const staged = await mutateAndCompare(async () => {});
    expect(rendered(staged.plan)).toBe(1);
  }, 240_000);

  it("content nested in a placed section reaches its page, and the record stores no key for it", async () => {
    const section = await site.run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-section`,
      displayName: "Section",
      description: "A titled section listing cards.",
      html: "<section><h2>{{section_title}}</h2>{{#cards}}{{>.}}{{/cards}}</section>",
      fields: [
        { name: "section_title", kind: "text", label: "Title", default: "Section" },
        { name: "cards", kind: "module-list", label: "Cards" },
      ],
    });
    const card = await site.run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-card`,
      displayName: "Card",
      description: "One card of a section.",
      html: '<article class="card"><h3>{{card_title}}</h3></article>',
      fields: [{ name: "card_title", kind: "text", label: "Title", default: "Card" }],
    });
    const team = site.ids.team as string;
    const [{ current_path: teamPath }] = (await site.sql(
      (tx) => tx`SELECT current_path FROM pages WHERE id = ${team}::uuid`,
    )) as [{ current_path: string }];
    const teamHtml = (stage: OracleStage): Promise<string> =>
      readFile(join(stage.buildDir, teamPath, "index.html"), "utf8");
    const cardInstance = crypto.randomUUID();
    const sectionInstance = crypto.randomUUID();
    const placed = await mutateAndCompare(() =>
      site.sql(async (tx) => {
        await tx`INSERT INTO content_instances (id, module_id, "values")
                 VALUES (${cardInstance}::uuid, ${card.moduleId}::uuid,
                         ${JSON.stringify({ card_title: "First card" })}::text::jsonb)`;
        await tx`INSERT INTO content_instances (id, module_id, "values")
                 VALUES (${sectionInstance}::uuid, ${section.moduleId}::uuid,
                         ${JSON.stringify({
                           section_title: "Cards",
                           cards: [{ moduleId: card.moduleId, contentInstanceId: cardInstance }],
                         })}::text::jsonb)`;
        await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
                 VALUES (${team}::uuid, 'content', 7, ${section.moduleId}::uuid,
                         ${sectionInstance}::uuid, 'unsynced')`;
      }),
    );
    expect(rendered(placed.plan)).toBe(1);
    expect(await teamHtml(placed)).toContain("First card");
    // Neither the section nor its card has a key row: the page holds them
    // by its placements and their values.
    const stored = (await site.sql(
      (tx) => tx`
        SELECT k.key FROM stage_pipeline_keys k
        WHERE k.target_id = ${site.stagingTargetId}::uuid AND k.gen_to IS NULL
          AND k.key = ANY(${[`instance:${cardInstance}`, `instance:${sectionInstance}`]})`,
    )) as { key: string }[];
    expect(stored).toEqual([]);
    // The card changes: its page is found through the section that lists it.
    const changed = await mutateAndCompare(() =>
      site.sql(
        (tx) => tx`UPDATE content_instances
                   SET "values" = ${JSON.stringify({ card_title: "Second card" })}::text::jsonb,
                       updated_at = clock_timestamp()
                   WHERE id = ${cardInstance}::uuid`,
      ),
    );
    expect(rendered(changed.plan)).toBe(1);
    expect(await teamHtml(changed)).toContain("Second card");
  }, 300_000);

  it("what the incremental Stages maintained is what a build of every page writes, and nothing superseded is left", async () => {
    const maintained = await recordOf();
    expect(await supersededRows()).toBe(0);
    const staged = await site.stage({ rebuildAll: { reason: "the record is rebuilt" } });
    expect(staged.plan.kind).toBe("full");
    await expectOracleEquals(staged);
    expect(await recordOf()).toEqual(maintained);
    expect(await supersededRows()).toBe(0);
  }, 240_000);

  it("the rebuild operation empties the record: the next Stage builds every page", async () => {
    await site.run("stage_pipeline.rebuild", { targetId: site.stagingTargetId });
    const staged = await site.stage();
    expect(staged.plan).toMatchObject({
      kind: "full",
      cause: "there is no record of an earlier build to keep pages from",
    });
    await expectOracleEquals(staged);
    expect(await supersededRows()).toBe(0);
  }, 240_000);

  it("a record that cannot be read: a page that left meanwhile takes its finding with it (Codex review of #2055)", async () => {
    // A page whose link reaches a draft: its finding blocks Publish live.
    const draft = await site.page("r-draft", { status: "draft" });
    const linker = await site.page("r-linker");
    await site.body(linker, "A link to a draft", draft);
    const linked = await site.stage();
    const issuesOf = async (runId: string) =>
      (
        (await site.sql(
          (tx) => tx`SELECT reference_check FROM deploy_runs WHERE id = ${runId}::uuid`,
        )) as { reference_check: { issues: { targetPageId: string; pageIds: string[] }[] } }[]
      )[0]?.reference_check.issues ?? [];
    expect((await issuesOf(linked.runId)).map((i) => [i.targetPageId, i.pageIds])).toContainEqual([
      draft,
      [linker],
    ]);
    const openFindings = async (): Promise<number> =>
      (
        (await site.sql(
          (tx) => tx`SELECT count(*)::int AS n FROM stage_pipeline_findings
                     WHERE target_id = ${site.stagingTargetId}::uuid AND page_id = ${linker}::uuid
                       AND gen_to IS NULL`,
        )) as { n: number }[]
      )[0]?.n ?? -1;
    expect(await openFindings()).toBeGreaterThan(0);

    // The page goes, and a segment of the record's page rows is no longer
    // one: the Stage builds every page without the rows.
    await site.run("pages.delete", { pageId: linker });
    const [segment, run] = Object.entries(await recordSegments())[0] as [string, string];
    await writeFile(join(keptRoot(), pipelineKeys.recordSegment(run, segment)), "not a row");
    const staged = await site.stage();
    expect(staged.plan.kind === "full" && staged.plan.cause).toContain(
      "the pipeline's record cannot be read",
    );
    await expectOracleEquals(staged);
    // Its finding is closed, and the Stage's link check (what Publish live
    // refuses) does not carry it.
    expect(await openFindings()).toBe(0);
    expect((await issuesOf(staged.runId)).flatMap((i) => i.pageIds)).not.toContain(linker);
    expect(await supersededRows()).toBe(0);
    expect(await recordObjects()).toEqual(await recordPointers());
    await site.run("pages.delete", { pageId: draft });
    await site.stage();
  }, 300_000);

  it("a planted mismatch: the sample check files a bug and the same Stage builds every page", async () => {
    // The record claims a kept page built to other bytes: the planner's
    // word for it is wrong, as when it misses a read.
    const team = site.ids.team as string;
    const segment = segmentOf(team);
    const run = (await recordSegments())[segment] as string;
    const file = join(keptRoot(), pipelineKeys.recordSegment(run, segment));
    const rows = parseRecordSegment(await readFile(file, "utf8"), segment, run);
    rows.set(team, { ...(rows.get(team) as RecordRow), filesDigest: "planted" });
    await writeFile(file, recordSegmentText(rows));
    const bugs = async (): Promise<number> =>
      (
        (await site.sql(
          (tx) =>
            tx`SELECT count(*)::int AS n FROM ai_bug_reports WHERE title LIKE '%sample check%'`,
        )) as { n: number }[]
      )[0]?.n ?? 0;
    const before = await bugs();
    process.env.CAELO_STAGE_SAMPLE_PAGES = "1000";
    try {
      const staged = await site.stage();
      expect(staged.plan).toMatchObject({ kind: "full" });
      expect(staged.plan.kind === "full" && staged.plan.cause).toContain(
        "the sample check built 1 kept page(s) differently",
      );
      await expectOracleEquals(staged);
      expect(await bugs()).toBe(before + 1);
      // The record is right again: the next Stage builds every kept page
      // again and finds each as recorded.
      const next = await site.stage();
      expect(next.plan).toMatchObject({ kind: "incremental", rendered: 0, kept: 0 });
      expect(next.plan.kind === "incremental" && next.plan.sampled).toBe(PAGES);
      await expectOracleEquals(next);
      expect(await supersededRows()).toBe(0);
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  }, 300_000);
});
