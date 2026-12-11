// SPDX-License-Identifier: MPL-2.0

/**
 * #1959 — an import stamped by a Stage run that fails reaches its pages
 * with the next successful Stage, whether or not that Stage continues the
 * failed build.
 *
 * An import is draft state until the Stage that ships its chat stamps it
 * (CLAUDE.md §2, docs/data-imports.md); nothing journals it, so only the
 * stamp makes a Stage build the pages that show it (`stampedImportKeys`).
 * A run that stamps an import and then fails takes its stamp back
 * (`unstampImportsOfFailedRun`): the next run stamps it and plans its pages.
 * Before, the failed run kept the stamp, and a Stage that did not continue
 * it never planned the import's pages: they kept their files without it,
 * and Publish live would have shipped them so.
 *
 * Review of #1972 — only a Stage stamps. An Owner's production build
 * publishes what is staged, so it ships no import a Stage did not stamp;
 * before, it stamped them, and a Stage that ran beside it neither stamped
 * nor planned the import (the stamp named a run no Stage plans from). A
 * Stage takes over a stamp a production build made before. Publish live
 * refuses a staged build that shows an import whose pages it did not build.
 *
 * The site: the oracle site, the comments plugin, two pages showing the
 * approved comments (the plugin's comment section, a declared source keyed
 * by page). Every Stage is compared with a build of every page.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import commentsPlugin from "@caelo-cms/plugin-comments";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { SQL } from "bun";
import { runDataImport } from "../data-imports/run.js";
import { getMediaStorage } from "../media/storage.js";
import { stagingPublicAdapter } from "../public-projection.js";
import {
  ORACLE_HUMAN,
  ORACLE_SYS,
  OracleSite,
  type OracleStage,
} from "./fixtures/incremental-oracle.js";

const PFX = `t1959-${Date.now().toString(36)}`;

let site: OracleSite;

async function dropCommentsSchema(): Promise<void> {
  const dbs = [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ].map((url) => new SQL(url as string));
  try {
    for (const db of dbs) await db.unsafe(`DROP SCHEMA IF EXISTS "plugin_comments" CASCADE`);
  } finally {
    for (const db of dbs) await db.end();
  }
}

beforeAll(async () => {
  resetPluginHost();
  await dropCommentsSchema();
  site = await OracleSite.open(PFX);
  const report = await bootstrap({
    infra: {
      adapter: site.adapter,
      registry: site.registry,
      stagingAdapter: stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: ORACLE_SYS.actorId,
    testPlugins: [{ definition: commentsPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  await site.seed();
  for (const name of ["talk1", "talk2"] as const) site.ids[name] = await site.page(name);
  await site.run("modules.insert_from_plugin_template", {
    plugin: "comments",
    template: "comment-section",
    displayName: `${PFX} comment-section`,
    place: {
      target: { kind: "pages", pageIds: [site.ids.talk1, site.ids.talk2] },
      blockName: "content",
      position: "bottom",
    },
  });
  // Live before the record began, like every page of the oracle site.
  await site.sql(
    (tx) => tx`UPDATE pages SET first_published_at = now() - interval '2 days'
               WHERE id IN (${site.ids.talk1}::uuid, ${site.ids.talk2}::uuid)`,
  );
  // The first Stage: the record every later one plans from.
  await site.expectOracleEquals(await site.stage());
}, 600_000);

afterAll(async () => {
  await site?.close();
  resetPluginHost();
  await dropCommentsSchema();
});

/** The talk page's file as staging serves it. */
function talk(name: "talk1" | "talk2"): string {
  return readFileSync(
    join(site.root, "output/staging/current", `${PFX}-${name}`, "index.html"),
    "utf8",
  );
}

/** An import of one approved comment on a talk page, made outside a chat (the next run stamps it). */
async function importComment(page: "talk1" | "talk2", author: string): Promise<string> {
  const bytes = new TextEncoder().encode(
    [
      "sourceKey,parentKey,page,authorName,content,submittedAt",
      `old:${author},,/${PFX}-${page},${author},From the old site,2019-05-04T10:00:00Z`,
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
    { ctx: ORACLE_HUMAN, invocation: { origin: "owner-panel", actorId: ORACLE_HUMAN.actorId } },
    { kind: "comments", uploadIds: [uploadId], sourceLabel: "WordPress old.example.com" },
  );
  if (!r.ok) throw new Error(r.message);
  const [row] = (await site.sql(
    (tx) => tx`SELECT id::text AS id FROM data_imports
               WHERE kind = 'comments' ORDER BY created_at DESC LIMIT 1`,
  )) as { id: string }[];
  return row?.id as string;
}

/** The run that stamped the import, or null. */
async function stampOf(importId: string): Promise<string | null> {
  const [row] = (await site.sql(
    (tx) => tx`SELECT staged_run_id::text AS run FROM data_imports WHERE id = ${importId}::uuid`,
  )) as { run: string | null }[];
  return row?.run ?? null;
}

/** The newest run of the staging target and its status. */
async function lastRun(): Promise<{ id: string; status: string }> {
  const [row] = (await site.sql(
    (tx) => tx`SELECT id::text AS id, status FROM deploy_runs
               WHERE target_id = ${site.stagingTargetId}::uuid
               ORDER BY started_at DESC LIMIT 1`,
  )) as { id: string; status: string }[];
  if (!row) throw new Error("no run of the staging target");
  return row;
}

/** Whether a build of the target has not ended (a stopped run the next Stage continues). */
async function progressLeft(): Promise<boolean> {
  return (
    (
      await site.sql(
        (tx) =>
          tx`SELECT 1 FROM stage_build_progress WHERE target_id = ${site.stagingTargetId}::uuid`,
      )
    ).length > 0
  );
}

/** A Stage with `vars` set that must fail; its error. */
async function failingStage(vars: Record<string, string>): Promise<string> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await site.stage();
  } catch (e) {
    return String(e);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  throw new Error("the Stage did not fail");
}

/** The next Stage, unsampled (it builds what it plans), compared with the oracle. */
async function nextStage(): Promise<OracleStage> {
  process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
  try {
    const staged = await site.stage();
    await site.expectOracleEquals(staged);
    return staged;
  } finally {
    delete process.env.CAELO_STAGE_SAMPLE_PAGES;
  }
}

/**
 * The generator killed before its first transaction commits: the run
 * stamped the import as it began (deploy.start_trigger) and fails before it
 * records a progress row, so no Stage continues it.
 */
async function stageKilledAtItsStart(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "t1959-pause-"));
  try {
    process.env.CAELO_TEST_BUILD_PAUSE = dir;
    process.env.CAELO_TEST_BUILD_PAUSE_AT = "1";
    let settled: string | null = null;
    const staging = site.stage().then(
      () => {
        settled = "ended";
      },
      (e: unknown) => {
        settled = String(e);
      },
    );
    while (settled === null && !existsSync(join(dir, "paused"))) await Bun.sleep(20);
    if (settled !== null) throw new Error(`the Stage did not pause at its start: ${settled}`);
    process.kill(Number(readFileSync(join(dir, "paused"), "utf8")), "SIGKILL");
    await writeFile(join(dir, "resume"), "");
    await staging;
    return settled ?? "";
  } finally {
    delete process.env.CAELO_TEST_BUILD_PAUSE;
    delete process.env.CAELO_TEST_BUILD_PAUSE_AT;
    await rm(dir, { recursive: true, force: true });
  }
}

/** The run an environment's release pointer names, or null. */
async function pointerOf(environment: "live" | "staging"): Promise<string | null> {
  const [row] = (await site.sql(
    (tx) => tx`SELECT run_id::text AS run FROM projection_release_pointers
               WHERE environment = ${environment}`,
  )) as { run: string }[];
  return row?.run ?? null;
}

/** Point live at `runId`'s frozen release (null: no live release). */
async function pointLive(runId: string | null): Promise<void> {
  await site.sql((tx) =>
    runId === null
      ? tx`DELETE FROM projection_release_pointers WHERE environment = 'live'`
      : tx`INSERT INTO projection_release_pointers (environment, run_id)
           VALUES ('live', ${runId}::uuid)
           ON CONFLICT (environment) DO UPDATE SET run_id = EXCLUDED.run_id`,
  );
}

/**
 * A run of the staging target that has begun (it started now, after every
 * run before it) and built nothing; `alive` gives it a running lease, so a
 * Stage that starts meanwhile does not take it for a dead one.
 */
async function fakeStagingRun(
  opts: { readonly alive?: boolean } = {},
): Promise<{ id: string; startedAt: Date }> {
  const [row] = (await site.sql(
    (tx) => tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, lease_expires_at)
               VALUES (${site.stagingTargetId}::uuid, ${ORACLE_SYS.actorId}::uuid, 'running',
                       clock_timestamp(),
                       ${opts.alive ? new Date(Date.now() + 3_600_000) : null})
               RETURNING id::text AS id, started_at`,
  )) as { id: string; started_at: Date }[];
  if (!row) throw new Error("no run");
  return { id: row.id, startedAt: row.started_at };
}

/** A succeeded run of the production target that started a minute after `after`. */
async function fakeProductionRun(after: Date): Promise<string> {
  const [row] = (await site.sql(
    (tx) => tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
               SELECT id, ${ORACLE_SYS.actorId}::uuid, 'succeeded',
                      ${after}::timestamptz + interval '60 seconds', now()
               FROM deploy_targets WHERE env = 'production' LIMIT 1
               RETURNING id::text AS id`,
  )) as { id: string }[];
  if (!row) throw new Error("no production target");
  return row.id;
}

/** The import stamped by `run`, as its start would have stamped it. */
async function stampWith(importId: string, run: { id: string; startedAt: Date }): Promise<void> {
  await site.sql(
    (tx) => tx`UPDATE data_imports
               SET merged_at = COALESCE(merged_at, now()), staged_run_id = ${run.id}::uuid,
                   staged_since = ${run.startedAt}::timestamptz
               WHERE id = ${importId}::uuid`,
  );
}

/**
 * As if a Stage had planned from every change so far and ended while the
 * import was not stamped yet (made in a chat no Stage had shipped): the
 * import's row writes reach no later Stage, only its stamp does.
 */
async function consumeChanges(): Promise<void> {
  const { mark } = await site.run<{ mark: string | null }>("stage_build.drain_changes", {
    targetId: site.stagingTargetId,
  });
  if (mark !== null)
    await site.sql(
      (tx) => tx`DELETE FROM stage_changed_keys
                 WHERE target_id = ${site.stagingTargetId}::uuid AND last_seq <= ${mark}::bigint`,
    );
}

/** The run fails (deploy.fail_run, as its process reports it). */
async function failRun(runId: string): Promise<void> {
  await site.run(
    "deploy.fail_run",
    { runId, message: "the Stage failed", phaseTimings: [] },
    ORACLE_SYS,
  );
}

/** The Stage's quality audit passed (its latest audit run; one passed run per Stage). */
async function auditPassed(stagedRunId: string): Promise<void> {
  await site.sql(
    (tx) => tx`INSERT INTO quality_audit_runs
                 (deploy_run_id, requested_by, status, classification, finished_at)
               SELECT ${stagedRunId}::uuid, ${ORACLE_SYS.actorId}::uuid, 'passed',
                      '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now()
               WHERE NOT EXISTS (SELECT 1 FROM quality_audit_runs
                                 WHERE deploy_run_id = ${stagedRunId}::uuid AND status = 'passed')`,
  );
}

/** Publish live of a Stage whose quality audit passed. */
async function publishLive(stagedRunId: string): Promise<void> {
  await auditPassed(stagedRunId);
  await site.run(
    "deploy.promote",
    { fromTarget: "staging", toTarget: "production", repoRoot: site.root },
    ORACLE_HUMAN,
  );
}

/**
 * An Owner's production build (deploy.trigger of the production target),
 * over the last Stage, whose quality audit passed. It builds every page.
 */
async function productionBuild(): Promise<{ id: string; startedAt: Date }> {
  await auditPassed((await lastRun()).id);
  const { runId } = await site.run<{ runId: string }>(
    "deploy.trigger",
    { targetName: "production", repoRoot: site.root },
    ORACLE_HUMAN,
  );
  const [row] = (await site.sql(
    (tx) => tx`SELECT started_at FROM deploy_runs WHERE id = ${runId}::uuid`,
  )) as { started_at: Date }[];
  return { id: runId, startedAt: row?.started_at as Date };
}

/**
 * An Owner's production build paused before its first transaction commits:
 * it has begun (deploy.start_trigger committed) and builds on `resume`
 * (once; later calls return the same run). A test resumes it whatever
 * happens: the paused build holds a transaction open.
 */
async function pausedProductionBuild(): Promise<{
  resume: () => Promise<{ id: string; startedAt: Date }>;
}> {
  await auditPassed((await lastRun()).id);
  const dir = await mkdtemp(join(tmpdir(), "t1959-production-"));
  let settled: string | null = null;
  let building: Promise<{ runId: string } | Error>;
  try {
    process.env.CAELO_TEST_BUILD_PAUSE = dir;
    process.env.CAELO_TEST_BUILD_PAUSE_AT = "1";
    building = site
      .run<{ runId: string }>(
        "deploy.trigger",
        { targetName: "production", repoRoot: site.root },
        ORACLE_HUMAN,
      )
      .then(
        (r) => {
          settled = "ended";
          return r;
        },
        (e: unknown) => {
          settled = String(e);
          return e instanceof Error ? e : new Error(String(e));
        },
      );
    while (settled === null && !existsSync(join(dir, "paused"))) await Bun.sleep(20);
    if (settled !== null) throw new Error(`the production build did not pause: ${settled}`);
  } finally {
    // The paused generator read them as it started; nothing else may.
    delete process.env.CAELO_TEST_BUILD_PAUSE;
    delete process.env.CAELO_TEST_BUILD_PAUSE_AT;
  }
  let resumed: Promise<{ id: string; startedAt: Date }> | null = null;
  const resume = async (): Promise<{ id: string; startedAt: Date }> => {
    await writeFile(join(dir, "resume"), "");
    try {
      const r = await building;
      if (r instanceof Error) throw r;
      const [row] = (await site.sql(
        (tx) => tx`SELECT started_at FROM deploy_runs WHERE id = ${r.runId}::uuid`,
      )) as { started_at: Date }[];
      return { id: r.runId, startedAt: row?.started_at as Date };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { resume: () => (resumed ??= resume()) };
}

/** Where the import stands (draft | waiting-for-build | staged | live | …). */
async function stateOf(importId: string): Promise<string> {
  return (await site.run<{ state: string }>("data_imports.get", { importId }, ORACLE_HUMAN)).state;
}

/** The talk page's file as production serves it. */
function livePage(name: "talk1" | "talk2"): string {
  return readFileSync(
    join(site.root, "output/production/current", `${PFX}-${name}`, "index.html"),
    "utf8",
  );
}

describe("#1959 — an import whose stamping run failed reaches its pages with the next Stage", () => {
  it("not continued: the run that stamped it died at its start; the next Stage stamps it and builds its page", async () => {
    const importId = await importComment("talk2", "Imported Ida");
    expect(await stageKilledAtItsStart()).not.toBe("ended");
    const failed = await lastRun();
    expect(failed.status).toBe("failed");
    // It took its stamp back with its failure, and left no build to continue.
    expect(await stampOf(importId)).toBeNull();
    expect(await progressLeft()).toBe(false);
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(next.plan).toMatchObject({ kind: "incremental", rendered: 1, reasons: { keys: 1 } });
    expect(talk("talk2")).toContain("Imported Ida");
    expect(talk("talk1")).not.toContain("Imported Ida");
  }, 600_000);

  it("continued: the run that stamped it stopped after its setup; the Stage that continues the build stamps it and ships it", async () => {
    const importId = await importComment("talk1", "Imported Ivo");
    expect(
      await failingStage({ CAELO_STAGE_SAMPLE_PAGES: "0", CAELO_TEST_BUILD_STOP_AFTER: "1" }),
    ).toMatch(/0 of the \d+ pages it planned were built/);
    expect((await lastRun()).status).toBe("failed");
    expect(await stampOf(importId)).toBeNull();
    expect(await progressLeft()).toBe(true);
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(next.plan.kind).toBe("incremental");
    expect(talk("talk1")).toContain("Imported Ivo");
    // A failure reported for that run after it succeeded (its finish
    // committed, its answer lost) changes neither the run nor the stamp it
    // shipped the import with.
    await site.run(
      "deploy.fail_run",
      { runId: next.runId, message: "the finish's answer was lost", phaseTimings: [] },
      ORACLE_SYS,
    );
    expect((await lastRun()).status).toBe("succeeded");
    expect(await stampOf(importId)).toBe(next.runId);
  }, 600_000);

  it("review of #1972 — the stamp goes when no environment shows the import: a Publish live of the Stage before does not keep it", async () => {
    const importId = await importComment("talk2", "Imported Ina");
    const previous = await lastRun();
    expect(previous.status).toBe("succeeded");
    const livePointer = await pointerOf("live");
    const stage = await fakeStagingRun();
    // The Publish live of the Stage before succeeds after S2 stamped the
    // import: live serves that older Stage's release.
    const publish = await fakeProductionRun(stage.startedAt);
    await stampWith(importId, stage);
    await pointLive(previous.id);
    await failRun(stage.id);
    // Before, any succeeded run that started after the stamp kept it, and
    // #1959 came back: no Stage would have planned the page.
    expect(await stampOf(importId)).toBeNull();
    await pointLive(livePointer);
    await site.sql(
      (tx) => tx`DELETE FROM deploy_runs WHERE id IN (${stage.id}::uuid, ${publish}::uuid)`,
    );
    // A Stage then ships it as before.
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(talk("talk2")).toContain("Imported Ina");
  }, 600_000);

  it("review of #1972 — a stamp kept because live shows the import is taken over by the next Stage, which builds its page; Publish live keeps it, and the Stage after plans nothing for it", async () => {
    const importId = await importComment("talk2", "Imported Iris");
    await consumeChanges();
    const stage = await fakeStagingRun();
    // An Owner's production build starts a minute after S2 stamped the
    // import, freezes its release, succeeds: live shows the import by the stamp.
    const production = await fakeProductionRun(stage.startedAt);
    await stampWith(importId, stage);
    const staged = await pointerOf("staging");
    await site.sql(
      (tx) => tx`INSERT INTO projection_releases (run_id, reason, state)
                 SELECT ${production}::uuid, 'production-build', state
                 FROM projection_releases WHERE run_id = ${staged}::uuid`,
    );
    await pointLive(production);
    await failRun(stage.id);
    // Kept: an environment shows the import by it.
    expect(await stampOf(importId)).toBe(stage.id);
    // The next Stage does not continue S2 (it built nothing). It takes the
    // stamp over and builds the import's page; before, it planned nothing
    // and staging kept the page without the comment.
    expect(await progressLeft()).toBe(false);
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(await site.builtPages(next.runId)).toContain(site.ids.talk2 as string);
    expect(talk("talk2")).toContain("Imported Iris");
    // The Stage after plans nothing for it: it is planned once.
    const after = await nextStage();
    expect(after.plan).toMatchObject({ kind: "incremental", rendered: 0 });
    expect(await stampOf(importId)).toBe(next.runId);
    // Publish live ships it: live keeps the comment.
    await publishLive(after.runId);
    expect(livePage("talk2")).toContain("Imported Iris");
  }, 600_000);

  it("review of #1972 — overlapping Stages: S2 stages without the import S1 stamped, S1 fails; the next Stage takes the stamp over and builds its page, once", async () => {
    // The Publish live before moved every page's live date: built first.
    await nextStage();
    const importId = await importComment("talk1", "Imported Ivy");
    await consumeChanges();
    // S1 stamps the import and waits, alive (its lease runs), while S2
    // takes the turn and stages without it (S2 does not plan S1's stamps).
    const s1 = await fakeStagingRun({ alive: true });
    await stampWith(importId, s1);
    // Unsampled: the sample check would rebuild a random part of the
    // kept pages, on a site this small maybe the talk page too.
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    const s2 = await site.stage({}).finally(() => {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    });
    expect(s2.plan.kind).toBe("incremental");
    expect(await site.builtPages(s2.runId)).not.toContain(site.ids.talk1 as string);
    expect(talk("talk1")).not.toContain("Imported Ivy");
    expect(await pointerOf("staging")).toBe(s2.runId);
    await failRun(s1.id);
    // Staging's pointer names S2, which started after the stamp: kept.
    expect(await stampOf(importId)).toBe(s1.id);
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(await site.builtPages(next.runId)).toContain(site.ids.talk1 as string);
    expect(talk("talk1")).toContain("Imported Ivy");
    // The Stage after plans no key for it again. (Since the Publish live
    // before, the comment is a change of the page against live that no
    // dated row explains, so the page is a clock page until the next
    // Publish live: that is the run start's rule, not the import.)
    const after = await nextStage();
    expect(after.plan).toMatchObject({ kind: "incremental", reasons: { keys: 0 } });
    expect(await stampOf(importId)).toBe(next.runId);
  }, 600_000);

  it("review of #1972 — an Owner's production build publishes what is staged: it leaves a fresh import to the next Stage, which builds its page; Publish live ships it, and the Stage after plans nothing for it", async () => {
    const importId = await importComment("talk1", "Imported Pia");
    // A Stage of another chat planned from the import's rows while it was
    // unstamped: only the stamp makes a Stage build the page now.
    await consumeChanges();
    await productionBuild();
    // Before, the production build stamped the import and showed it on
    // live, though no Stage had staged it.
    expect(await stampOf(importId)).toBeNull();
    expect(livePage("talk1")).not.toContain("Imported Pia");
    const next = await nextStage();
    expect(talk("talk1")).toContain("Imported Pia");
    expect(await stampOf(importId)).toBe(next.runId);
    expect(await site.builtPages(next.runId)).toContain(site.ids.talk1 as string);
    // The Stage after plans no key for it again (the page may be a clock
    // page until Publish live: it differs from live, see the test above).
    const after = await nextStage();
    expect(after.plan).toMatchObject({ kind: "incremental", reasons: { keys: 0 } });
    expect(await stampOf(importId)).toBe(next.runId);
    await publishLive(after.runId);
    expect(livePage("talk1")).toContain("Imported Pia");
    expect(await stateOf(importId)).toBe("live");
  }, 600_000);

  it("review of #1972 — a Stage that starts while an Owner's production build runs stamps a fresh import and builds its page; Publish live ships it, and the Stage after plans nothing for it", async () => {
    // Every page's live date moved with the Publish live before: built first.
    await nextStage();
    const importId = await importComment("talk1", "Imported Pat");
    await consumeChanges();
    const production = await pausedProductionBuild();
    // Before, the production build stamped the import as it began, so this
    // Stage neither stamped it nor took the stamp over, and the page's live
    // record had not moved yet: it kept the page without the comment while
    // staging read the import as staged (it differed from a build of every
    // page), and its Publish live took the comment off live again.
    const staged = await nextStage().finally(() => production.resume().catch(() => undefined));
    expect(talk("talk1")).toContain("Imported Pat");
    expect(await stampOf(importId)).toBe(staged.runId);
    expect(await site.builtPages(staged.runId)).toContain(site.ids.talk1 as string);
    // The production build began before the Stage that stamped it: it
    // ships what was staged when it began, without the comment.
    const built = await production.resume();
    expect(await pointerOf("live")).toBe(built.id);
    expect(livePage("talk1")).not.toContain("Imported Pat");
    expect(await stampOf(importId)).toBe(staged.runId);
    await publishLive(staged.runId);
    expect(livePage("talk1")).toContain("Imported Pat");
    expect(await stateOf(importId)).toBe("live");
    const after = await nextStage();
    expect(after.plan).toMatchObject({ kind: "incremental", reasons: { keys: 0 } });
    expect(await stampOf(importId)).toBe(staged.runId);
  }, 600_000);

  it("review of #1972 — a stamp a production build made before production builds stopped stamping, whose page no Stage built, is taken over by the next Stage, which builds its page; Publish live ships it, and the Stage after plans nothing for it", async () => {
    // Here a production build after a Publish live changes every page's
    // entry in the live record (each page's face), so the next Stage builds
    // every page: done first, so that the production build below changes
    // none and only the stamp can bring the page in.
    await productionBuild();
    await nextStage();
    const importId = await importComment("talk2", "Imported Pam");
    await consumeChanges();
    // The stamp as such a build left it after a Stage ran beside it (the
    // test above): its run and start. Live shows the import by it (its
    // pointer names that run); no Stage built the page.
    const production = await productionBuild();
    await stampWith(importId, production);
    expect(await pointerOf("live")).toBe(production.id);
    expect(await stateOf(importId)).toBe("live");
    // The next Stage takes the stamp over and builds the page; before, it
    // planned nothing for it (the stamp named no run of its target) and
    // staging kept the page without the comment.
    const next = await nextStage();
    expect(talk("talk2")).toContain("Imported Pam");
    expect(await stampOf(importId)).toBe(next.runId);
    expect(await site.builtPages(next.runId)).toContain(site.ids.talk2 as string);
    // It keeps the stamp's time: live still shows the import by it.
    const [kept] = (await site.sql(
      (tx) => tx`SELECT staged_since FROM data_imports WHERE id = ${importId}::uuid`,
    )) as { staged_since: Date }[];
    expect(kept?.staged_since).toEqual(production.startedAt);
    expect(await stateOf(importId)).toBe("live");
    // Planned once.
    const after = await nextStage();
    expect(after.plan).toMatchObject({ kind: "incremental", reasons: { keys: 0 } });
    expect(await stampOf(importId)).toBe(next.runId);
    await publishLive(after.runId);
    expect(livePage("talk2")).toContain("Imported Pam");
  }, 600_000);

  it("review of #1972 — Publish live refuses a Stage that shows an import whose page it did not build (the Stage holding the stamp failed while it ran); the next Stage builds it and Publish live ships it", async () => {
    // Every page's live date moved with the Publish live before: built first.
    await nextStage();
    const importId = await importComment("talk2", "Imported Una");
    await consumeChanges();
    // S1 stamps the import and is still running when S3 starts, so S3
    // cannot take the stamp over and keeps the page without the comment.
    const s1 = await fakeStagingRun({ alive: true });
    await stampWith(importId, s1);
    process.env.CAELO_STAGE_SAMPLE_PAGES = "0";
    const s3 = await site.stage({}).finally(() => {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    });
    expect(await site.builtPages(s3.runId)).not.toContain(site.ids.talk2 as string);
    expect(talk("talk2")).not.toContain("Imported Una");
    // S1 fails; staging's pointer names S3, which started after the stamp:
    // kept, and staging reads the import as staged.
    await failRun(s1.id);
    expect(await stampOf(importId)).toBe(s1.id);
    expect(await stateOf(importId)).toBe("staged");
    // Publish live of S3 would ship the page without the comment while the
    // import read as live.
    const live = livePage("talk2");
    const before = await pointerOf("live");
    await expect(publishLive(s3.runId)).rejects.toThrow(/did not build the pages that show it/);
    expect(await pointerOf("live")).toBe(before);
    expect(livePage("talk2")).toBe(live);
    // The next Stage takes the stamp over and builds the page; its Publish
    // live ships the comment.
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(talk("talk2")).toContain("Imported Una");
    await publishLive(next.runId);
    expect(livePage("talk2")).toContain("Imported Una");
    expect(await stateOf(importId)).toBe("live");
  }, 600_000);
});
