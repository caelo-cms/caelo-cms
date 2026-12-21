// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — byte-for-byte parity with the
 * generator: the same site, with no plugin active, built once by the
 * generator that reads the database itself and once by the pipeline (the
 * coordinator reads, a shard without database access renders), comes out
 * as the same files with the same bytes.
 *
 * The site is the incremental oracle's: layout chrome with a shared menu
 * and breadcrumbs, a children overview, a cut "latest" query, links between
 * pages and per-page content. The pipeline builds it in chunks of three
 * pages, so several chunks, and the pages a chunk links to in another
 * chunk, are part of what is compared.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { localBuildPluginServicesFor, resetPluginHost } from "@caelo-cms/plugin-host";
import { type DeployTarget, DiskOutput } from "@caelo-cms/static-generator";
import { resolveGeneratorCli, runGenerator } from "../deploy/generator-subprocess.js";
import { runPipelineBuild } from "../stage/pipeline/coordinator.js";
import {
  childProcessLauncher,
  inProcessLauncher,
  type ShardLauncher,
} from "../stage/pipeline/launcher.js";
import { DirectoryStore } from "../stage/pipeline/store.js";
import {
  comparable,
  filesOf,
  ORACLE_SYS,
  ORACLE_TARGET_ID,
  OracleSite,
} from "./fixtures/incremental-oracle.js";

let site: OracleSite;
let chunkPages: string | undefined;

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open("t1872-parity");
  await site.seed();
  chunkPages = process.env.CAELO_PIPELINE_CHUNK_PAGES;
  process.env.CAELO_PIPELINE_CHUNK_PAGES = "3";
}, 180_000);

afterAll(async () => {
  if (chunkPages === undefined) delete process.env.CAELO_PIPELINE_CHUNK_PAGES;
  else process.env.CAELO_PIPELINE_CHUNK_PAGES = chunkPages;
  await site.sql((tx) => tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`);
  await site.close();
});

/** Build the site with the generator and with the pipeline, and compare every file. */
async function expectParity(launcher: ShardLauncher): Promise<{ shards: number; chunks: number }> {
  const target: DeployTarget = {
    id: ORACLE_TARGET_ID,
    name: "oracle",
    env: "staging",
    outDir: "output/oracle",
    baseUrl: site.oracleBaseUrl,
    robotsDefault: "noindex",
  };
  const publishAt = new Date().toISOString();

  // The generator: its own process, its own database connections.
  const generatorRun = crypto.randomUUID();
  await site.sql(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${generatorRun}::uuid, ${ORACLE_TARGET_ID}::uuid, ${ORACLE_SYS.actorId}::uuid,
              'running', ${publishAt}::timestamptz)`,
  );
  const built = await runGenerator(site.registry, site.adapter, ORACLE_SYS, {
    cliPath: resolveGeneratorCli(),
    runId: generatorRun,
    target,
    repoRoot: site.root,
    publishAt,
    syncCurrent: false,
    retainBuilds: 0,
    mediaDelivery: "link",
  });
  if (!built.ok) throw new Error(`the generator failed: ${built.message} ${built.stderr}`);
  const generatorDir = join(site.root, "output/oracle/builds", generatorRun);

  // The pipeline: the coordinator in this process, shards without a database.
  const pipelineRun = crypto.randomUUID();
  const pipelineDir = join(site.root, "output/oracle/builds", pipelineRun);
  const done = await runPipelineBuild(
    {
      inTx: (holder, fn) => site.adapter.withAdminTransaction(ORACLE_SYS, fn, { holder }),
      backend: {
        store: new DirectoryStore(join(site.root, "output/oracle/pipeline")),
        launcher,
      },
      plugins: localBuildPluginServicesFor(pipelineRun),
    },
    {
      runId: pipelineRun,
      target,
      root: site.root,
      publishAt,
      output: new DiskOutput(pipelineDir),
      mediaDelivery: "link",
      syncCurrent: false,
      retainBuilds: 0,
    },
  );
  expect(done.pageCount).toBe(built.result.pageCount);

  const generatorFiles = await filesOf(generatorDir);
  const pipelineFiles = await filesOf(pipelineDir);
  expect(pipelineFiles).toEqual(generatorFiles);
  for (const file of generatorFiles) {
    expect({ file, bytes: await comparable(pipelineDir, file) }).toEqual({
      file,
      bytes: await comparable(generatorDir, file),
    });
  }
  // What the run reports of the build is the generator's report too.
  expect({
    securityHeaders: done.securityHeaders,
    robotsRules: done.robotsRules,
    searchFeed: done.searchFeed,
    unpublishedLinkTargets: done.unpublishedLinkTargets,
    crossVariantLinks: done.crossVariantLinks,
    truncatedLists: done.truncatedLists,
    renderFailures: done.renderFailures,
    renderFailureCount: done.renderFailureCount,
  }).toEqual({
    securityHeaders: built.result.securityHeaders,
    robotsRules: built.result.robotsRules,
    searchFeed: built.result.searchFeed,
    unpublishedLinkTargets: built.result.unpublishedLinkTargets,
    crossVariantLinks: built.result.crossVariantLinks,
    truncatedLists: built.result.truncatedLists,
    renderFailures: built.result.renderFailures,
    renderFailureCount: built.result.renderFailureCount,
  });
  return { shards: done.shards, chunks: done.chunks };
}

describe("#1872 — the pipeline builds what the generator builds", () => {
  it("with one shard in the coordinator's process: the same files, the same bytes", async () => {
    const { chunks } = await expectParity(inProcessLauncher);
    expect(chunks).toBeGreaterThan(1);
  }, 180_000);

  it("with two shards as child processes without database access: the same files, the same bytes", async () => {
    const before = process.env.CAELO_PIPELINE_SHARDS;
    process.env.CAELO_PIPELINE_SHARDS = "2";
    try {
      const { shards } = await expectParity(childProcessLauncher());
      expect(shards).toBe(2);
    } finally {
      if (before === undefined) delete process.env.CAELO_PIPELINE_SHARDS;
      else process.env.CAELO_PIPELINE_SHARDS = before;
    }
  }, 180_000);
});
