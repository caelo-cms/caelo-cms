// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the Stage pipeline's own build, measured without the admin
 * around it (`docs/dev/stage-pipeline.md`, "Measurements").
 *
 * Runs the coordinator (`runPipelineBuild`) in this process against the
 * database the environment names, with its shards as child processes, and
 * reports where the time went: wall, this process's CPU, the shards' CPU,
 * Postgres' CPU and throttled time (from the container's cgroup, when
 * `--pg-container` names it) and the statements with the most time
 * (`pg_stat_statements`, when `PG_SUPERUSER_URL` is set).
 *
 * `--stream-only` measures the content-read floor: the bundle read and
 * every chunk's content read, serialised and thrown away, with no shard
 * and no file.
 *
 * `--cloud <origin>` puts each store call and each file through the cloud
 * emulation (packages/admin-core/src/stage/pipeline/cloud-emulation.ts)
 * against scripts/scale-gate/fake-cloud.ts at `<origin>`, as stage-time.yml's
 * `cloud` input does: the coordinator's work as on gcp-firebase, to profile
 * (`BUN_OPTIONS=--cpu-prof-md`).
 *
 * Usage:
 *   bun scripts/scale-gate/pipeline-bench.ts --out <dir> [--shards N]
 *     [--in-process] [--stream-only] [--cloud <origin>] [--pg-container <name>]
 *     [--label <text>]
 *
 * Needs ADMIN_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL of a throwaway
 * database seeded by scripts/scale-gate/fixture.ts (plugins: none), and
 * CAELO_SCALE_GATE_THROWAWAY_DB=1.
 */

import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { localBuildPluginServicesFor, resetPluginHost } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, type TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import {
  chunkPagesOf,
  chunksOf,
  type DeployTarget,
  DiskOutput,
  encodeBundle,
  readChunkContent,
  readSiteInputs,
} from "@caelo-cms/static-generator";
import { SQL } from "bun";
import {
  cloudEmulationOf,
  emulatedCloudOutput,
  emulatedCloudStore,
  pollingLauncher,
} from "../../packages/admin-core/src/stage/pipeline/cloud-emulation.ts";
import { runPipelineBuild } from "../../packages/admin-core/src/stage/pipeline/coordinator.ts";
import {
  childProcessLauncher,
  inProcessLauncher,
} from "../../packages/admin-core/src/stage/pipeline/launcher.ts";
import { DirectoryStore } from "../../packages/admin-core/src/stage/pipeline/store.ts";

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "pipeline-bench",
};

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

/** A container's CPU counters from its cgroup (cgroup v2), in seconds. */
function cgroupCpu(container: string | undefined): { cpu: number; throttled: number } | null {
  if (!container) return null;
  const text = execFileSync("docker", ["exec", container, "cat", "/sys/fs/cgroup/cpu.stat"], {
    encoding: "utf8",
  });
  const of = (key: string): number =>
    Number(new RegExp(`^${key} (\\d+)`, "m").exec(text)?.[1] ?? 0) / 1e6;
  return { cpu: of("usage_usec"), throttled: of("throttled_usec") };
}

async function main(): Promise<void> {
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      "scripts/scale-gate/pipeline-bench.ts builds a whole site from the database it is pointed at. Point ADMIN_DATABASE_URL at a throwaway database and set CAELO_SCALE_GATE_THROWAWAY_DB=1.",
    );
  }
  const adminUrl = process.env.ADMIN_DATABASE_URL;
  const publicUrl = process.env.PUBLIC_ADMIN_DATABASE_URL;
  if (!adminUrl || !publicUrl)
    throw new Error("ADMIN_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL must be set");
  const out = resolve(arg("out") ?? "pipeline-bench");
  const label = arg("label") ?? "pipeline";
  const streamOnly = process.argv.includes("--stream-only");
  const pgContainer = arg("pg-container");
  if (arg("shards")) process.env.CAELO_PIPELINE_SHARDS = arg("shards");
  await mkdir(out, { recursive: true });
  process.env.MEDIA_ROOT_DIR ??= join(out, "media");

  resetPluginHost();
  const adapter = new DatabaseAdapter({ adminDatabaseUrl: adminUrl, publicDatabaseUrl: publicUrl });
  const su = process.env.PG_SUPERUSER_URL
    ? new SQL(process.env.PG_SUPERUSER_URL.replace(/\/[^/]*$/, "/cms_admin"), { max: 1 })
    : null;
  const inTx = <T>(holder: string, fn: (tx: TransactionRunner) => Promise<T>): Promise<T> =>
    adapter.withAdminTransaction(SYS, fn, { holder });
  // The target's row, as the system actor (the table is under row security).
  const raw = new SQL(adminUrl, { max: 1 });
  const [row] = (await raw.begin(async (tx) => {
    await tx`SELECT set_config('caelo.actor_kind', 'system', true)`;
    return tx`
      SELECT id::text AS id, name, env, out_dir, base_url, robots_default, page_url_style
      FROM deploy_targets WHERE name = 'staging'`;
  })) as {
    id: string;
    name: string;
    env: "staging";
    out_dir: string;
    base_url: string;
    robots_default: "index" | "noindex";
    page_url_style: "directory" | "no-extension";
  }[];
  await raw.end();
  if (!row) throw new Error("the database has no staging target");
  const target: DeployTarget = {
    id: row.id,
    name: row.name,
    env: row.env,
    outDir: "output/staging",
    baseUrl: row.base_url,
    robotsDefault: row.robots_default,
    pageUrlStyle: row.page_url_style,
  };
  const runId = crypto.randomUUID();
  const publishAt = new Date().toISOString();
  if (su) await su`SELECT pg_stat_statements_reset()`;
  const pgBefore = cgroupCpu(pgContainer);
  const cpuBefore = process.cpuUsage();
  const started = Date.now();
  let report: Record<string, unknown>;

  if (streamOnly) {
    // The content-read floor: every read of a cold build, into nowhere.
    const inputs = await inTx("stage_pipeline.read_site", (tx) =>
      readSiteInputs(tx, {
        runId,
        target,
        publishAt,
        plugins: localBuildPluginServicesFor(runId),
        root: out,
      }),
    );
    const siteMs = Date.now() - started;
    const bundleBytes = encodeBundle(inputs).map((s) => [s.name, s.bytes.length] as const);
    const bundleVersions = new Map(inputs.site.modules.map((m) => [m.id, m.version]));
    const chunks = chunksOf(inputs.host.pageRows, chunkPagesOf(process.env));
    let bytes = 0;
    let instances = 0;
    let placements = 0;
    for (const pages of chunks) {
      const { content } = await inTx("stage_pipeline.read_chunk", (tx) =>
        readChunkContent(tx, {
          pages,
          modules: inputs.host.moduleDefinitions,
          bundleVersions,
        }),
      );
      bytes += Buffer.byteLength(JSON.stringify(content));
      instances += Object.keys(content.instances).length;
      placements += Object.values(content.pages).reduce((n, p) => n + p.placements.length, 0);
    }
    report = {
      mode: "stream-only",
      pages: inputs.host.pageRows.length,
      chunks: chunks.length,
      siteReadMs: siteMs,
      bundleBytes: Object.fromEntries(bundleBytes),
      contentBytes: bytes,
      placements,
      nestedInstances: instances,
    };
  } else {
    const buildDir = join(out, "output/staging/builds", runId);
    const cloud = arg("cloud")
      ? cloudEmulationOf({ CAELO_BENCH_CLOUD: arg("cloud"), CAELO_SCALE_GATE_THROWAWAY_DB: "1" })
      : null;
    const store = new DirectoryStore(join(out, "output/staging/pipeline"));
    const launcher = process.argv.includes("--in-process")
      ? inProcessLauncher
      : childProcessLauncher();
    const done = await runPipelineBuild(
      {
        inTx,
        backend:
          cloud === null
            ? { store, launcher }
            : { store: emulatedCloudStore(store, cloud), launcher: pollingLauncher(launcher) },
        plugins: localBuildPluginServicesFor(runId),
      },
      {
        runId,
        target,
        root: out,
        publishAt,
        output:
          cloud === null
            ? new DiskOutput(buildDir)
            : emulatedCloudOutput(new DiskOutput(buildDir), cloud),
        mediaDelivery: "link",
        syncCurrent: false,
        retainBuilds: 0,
      },
    );
    report = {
      mode: "build",
      pages: done.pageCount,
      chunks: done.chunks,
      shards: done.shards,
      files: done.totalFiles,
      shardCpuS: Math.round(done.shardCpuMs / 100) / 10,
      shardPeakRssMb: done.shardPeakRssMb,
      renderFailures: done.renderFailureCount,
      verdicts: done.verdicts,
      phases: done.phases,
    };
    if (!process.argv.includes("--keep"))
      await rm(join(out, "output"), { recursive: true, force: true });
  }

  const wallMs = Date.now() - started;
  const cpu = process.cpuUsage(cpuBefore);
  const pgAfter = cgroupCpu(pgContainer);
  const statements = su
    ? ((await su`
        SELECT round(total_exec_time)::int AS ms, calls::int AS calls, rows::int AS rows,
               round(max_exec_time)::int AS max_ms,
               (shared_blks_read + local_blks_read)::int AS blocks_read,
               left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS statement
        FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'cms_admin')
        ORDER BY total_exec_time DESC LIMIT 14`) as Record<string, unknown>[])
    : [];
  const pages = Number(report.pages);
  const summary = {
    label,
    ...report,
    wallS: Math.round(wallMs / 100) / 10,
    msPerPage: Math.round((wallMs / pages) * 100) / 100,
    coordinatorCpuS: Math.round((cpu.user + cpu.system) / 1e5) / 10,
    coordinatorPeakRssMb: Math.round(process.resourceUsage().maxRSS / 1024 / 1024),
    postgres:
      pgBefore && pgAfter
        ? {
            cpuS: Math.round((pgAfter.cpu - pgBefore.cpu) * 10) / 10,
            throttledS: Math.round((pgAfter.throttled - pgBefore.throttled) * 10) / 10,
            cpuMsPerPage: Math.round(((pgAfter.cpu - pgBefore.cpu) * 1000 * 100) / pages) / 100,
          }
        : null,
    statements,
  };
  await writeFile(join(out, `${label}.json`), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  await su?.end();
  await adapter.close();
}

await main();
