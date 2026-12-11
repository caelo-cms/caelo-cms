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

  it("review of #1972 — the stamp stays only while a release pointer names a run that started after it: a Publish live of the Stage before does not keep it", async () => {
    const importId = await importComment("talk2", "Imported Ina");
    const [production] = (await site.sql(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'production' LIMIT 1`,
    )) as { id: string }[];
    if (!production) throw new Error("no production target");
    // The Stage before: it succeeded and froze its release.
    const previous = await lastRun();
    expect(previous.status).toBe("succeeded");
    const pointers = (await site.sql(
      (tx) => tx`SELECT environment, run_id::text AS run FROM projection_release_pointers`,
    )) as { environment: string; run: string }[];
    expect(pointers.find((p) => p.environment === "staging")?.run).toBe(previous.id);
    const pointLive = async (runId: string | null) => {
      await site.sql((tx) =>
        runId === null
          ? tx`DELETE FROM projection_release_pointers WHERE environment = 'live'`
          : tx`INSERT INTO projection_release_pointers (environment, run_id)
               VALUES ('live', ${runId}::uuid)
               ON CONFLICT (environment) DO UPDATE SET run_id = EXCLUDED.run_id`,
      );
    };
    /**
     * Stage S2 stamps the import and still runs; a production run starts a
     * minute later and succeeds, and the live pointer then names the Stage
     * before (`previous-stage`) or that run's own frozen release
     * (`production`); then S2 fails. Returns whether the stamp stayed.
     */
    const scenario = async (live: "previous-stage" | "production"): Promise<boolean> => {
      const [stage] = (await site.sql(
        (tx) => tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at)
                   VALUES (${site.stagingTargetId}::uuid, ${ORACLE_SYS.actorId}::uuid, 'running',
                           clock_timestamp())
                   RETURNING id::text AS id, started_at`,
      )) as { id: string; started_at: Date }[];
      if (!stage) throw new Error("no run");
      const [prod] = (await site.sql(
        (tx) => tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
                   VALUES (${production.id}::uuid, ${ORACLE_SYS.actorId}::uuid, 'succeeded',
                           ${stage.started_at}::timestamptz + interval '60 seconds', now())
                   RETURNING id::text AS id`,
      )) as { id: string }[];
      if (!prod) throw new Error("no production run");
      await site.sql(
        (tx) => tx`UPDATE data_imports
                   SET merged_at = COALESCE(merged_at, now()), staged_run_id = ${stage.id}::uuid,
                       staged_since = ${stage.started_at}::timestamptz
                   WHERE id = ${importId}::uuid`,
      );
      if (live === "production") {
        // An Owner's production build froze its own release (a copy of the
        // Stage's), and live serves it: live shows the import by the stamp.
        await site.sql(
          (tx) => tx`INSERT INTO projection_releases (run_id, reason, state)
                     SELECT ${prod.id}::uuid, 'production-build', state
                     FROM projection_releases WHERE run_id = ${previous.id}::uuid`,
        );
        await pointLive(prod.id);
      } else {
        // The production run is the Publish live of the Stage before: live
        // serves that Stage's release, which started before the stamp.
        await pointLive(previous.id);
      }
      await site.run(
        "deploy.fail_run",
        { runId: stage.id, message: "the Stage failed after the Publish live", phaseTimings: [] },
        ORACLE_SYS,
      );
      const stamp = await stampOf(importId);
      await pointLive(pointers.find((p) => p.environment === "live")?.run ?? null);
      await site.sql(
        (tx) => tx`UPDATE data_imports SET staged_run_id = NULL, staged_since = NULL
                   WHERE id = ${importId}::uuid`,
      );
      await site.sql((tx) => tx`DELETE FROM projection_releases WHERE run_id = ${prod.id}::uuid`);
      await site.sql(
        (tx) => tx`DELETE FROM deploy_runs WHERE id IN (${stage.id}::uuid, ${prod.id}::uuid)`,
      );
      return stamp !== null;
    };
    // The reviewer's case: the Publish live of the Stage before succeeded
    // after S2 stamped the import, but no environment shows the import, so
    // S2's failure takes the stamp back (before, any succeeded run that
    // started after the stamp kept it, and #1959 came back).
    expect(await scenario("previous-stage")).toBe(false);
    // Live serves a release that started after the stamp: live shows the
    // import by it, so it stays.
    expect(await scenario("production")).toBe(true);
    // A Stage then ships it as before.
    const next = await nextStage();
    expect(await stampOf(importId)).toBe(next.runId);
    expect(talk("talk2")).toContain("Imported Ina");
  }, 600_000);
});
