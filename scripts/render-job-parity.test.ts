// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the render job's three halves name the same things, on
 * every provider.
 *
 * Provisioning deploys the job and its bucket and tells the admin where
 * they are (packages/provisioning/src/render-job-setup.ts, stack-contract.ts);
 * the admin starts the job and keeps a run's objects in the bucket
 * (packages/admin-core/src/stage/pipeline/); a task of the job is a shard
 * (apps/static-generator/src/pipeline/). They share no code path at run
 * time, only names: env vars, the machine a task has, the bucket's key
 * layout. A name that differs on one side shows on a real install only, as
 * a refused write or a job that never starts, so each is pinned here.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE_BUCKET_ENV_VAR as SHARD_BUCKET_ENV } from "../apps/static-generator/src/pipeline/gcp/gcs-transport.js";
import { shardInvocation } from "../apps/static-generator/src/pipeline/shard-cli.js";
import { RENDER_KIND, RENDER_TASK_VCPU } from "../packages/admin-core/src/job-capacity/plan.js";
import {
  RENDER_JOB_ENV_VAR as ADMIN_RENDER_JOB_ENV,
  BUILD_CARRIER_VCPU,
  SHARD_MANIFEST_ENV_VAR,
} from "../packages/admin-core/src/stage/pipeline/cloud-run-shard-launcher.js";
import { installPipelineBackendFromEnv } from "../packages/admin-core/src/stage/pipeline/install-backend.js";
import { keyClass, pipelineKeys } from "../packages/admin-core/src/stage/pipeline/store.js";
import type { SupportedProvider } from "../packages/provisioning/src/adapter.js";
import {
  gcpBucketName,
  renderJobName,
  renderJobResource,
  renderServiceAccountEmail,
} from "../packages/provisioning/src/gcp-names.js";
import { isInfraContractPath } from "../packages/provisioning/src/release-contract.js";
import {
  PIPELINE_BUCKET_LIFECYCLE,
  PIPELINE_RUNS_PREFIX,
  RENDER_TASK_CPU,
  RENDER_TASK_MEMORY,
  RENDER_TASK_SCRIPT,
  renderOutputsExpression,
} from "../packages/provisioning/src/render-job-setup.js";
import { REPORTING_JOB_CATALOG } from "../packages/provisioning/src/reporting-job-catalog.js";
import {
  adminEnvContract,
  databaseUrls,
  PIPELINE_BUCKET_ENV_VAR,
  RENDER_JOB_ENV_VAR,
} from "../packages/provisioning/src/stack-contract.js";
import { adminImageJobs } from "../packages/provisioning/src/upgrade/admin-image-jobs.js";
import { upgraderAccountGrants } from "../packages/provisioning/src/upgrader-setup.js";
import { estimateGcpCost } from "../packages/provisioning/src/wizards/gcp-cost.js";

const REPO_ROOT = join(import.meta.dir, "..");
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
const BUCKET = gcpBucketName("acme", "production", "pipeline");
const JOB = renderJobResource("acme", "europe-west1", "production");

/**
 * The argument shapes a key builder takes after the run: a chunk or shard
 * number; a bundle segment and its digest; a chunk and a consumer's name.
 * A builder with another shape fails here and gets its line.
 */
const KEY_ARGUMENTS: readonly (readonly unknown[])[] = [
  [],
  [3],
  // A segment of page ids (store.ts `segmentOf`): faces and entries.
  ["3f"],
  ["site", "a".repeat(64)],
  [3, "core:references"],
  // The coordinator's spill (line-spill.ts): its kind and part.
  ["entries", 3],
];

/** Every key the pipeline makes for one run, and the prefixes it deletes whole. */
function pipelineNames(): { keys: string[]; prefixes: string[] } {
  const keys: string[] = [];
  const prefixes: string[] = [];
  for (const [name, build] of Object.entries(pipelineKeys)) {
    // A shape that does not fit may not even make a string (a number where
    // a digest goes): it is no candidate.
    const candidates = KEY_ARGUMENTS.filter((args) => args.length === build.length - 1).flatMap(
      (args) => {
        try {
          return [(build as (...a: unknown[]) => string)(RUN, ...args)];
        } catch {
          return [];
        }
      },
    );
    if (name.endsWith("Prefix")) {
      prefixes.push(...candidates);
      continue;
    }
    // The shape that fits makes a key `keyClass` knows.
    const made = candidates.filter((key) => {
      try {
        keyClass(key);
        return true;
      } catch {
        return false;
      }
    });
    if (made.length !== 1) {
      throw new Error(
        `pipelineKeys.${name} takes arguments this test does not know: add their shape to KEY_ARGUMENTS`,
      );
    }
    keys.push(made[0] as string);
  }
  return { keys, prefixes };
}

/** IAM's `extract()` as Google documents it (IAM Conditions attribute reference). */
function iamExtract(value: string, template: string): string {
  const m = /^(.*)\{[A-Za-z0-9_]+\}(.*)$/s.exec(template);
  if (!m) throw new Error(`not an extract template: ${template}`);
  const [prefix, suffix] = [m[1] as string, m[2] as string];
  const from = prefix === "" ? 0 : value.indexOf(prefix);
  if (from === -1) return "";
  const start = from + prefix.length;
  if (suffix === "") return value.slice(start);
  const end = value.indexOf(suffix, start);
  return end === -1 ? "" : value.slice(start, end);
}

/** Whether the render job's account may create `object`, by the condition on its grant. */
function jobMayCreate(object: string): boolean {
  const m =
    /^resource\.name\.startsWith\("([^"]+)"\) && resource\.name\.extract\("([^"]+)"\) != ""$/.exec(
      renderOutputsExpression(BUCKET),
    );
  if (!m) throw new Error("the test does not know the condition's shape any more");
  const name = `projects/_/buckets/${BUCKET}/objects/${object}`;
  return name.startsWith(m[1] as string) && iamExtract(name, m[2] as string) !== "";
}

describe("the pipeline's keys and the bucket's grants", () => {
  const { keys, prefixes } = pipelineNames();

  it("knows every key builder", () => {
    expect(keys.length).toBe(Object.keys(pipelineKeys).length - prefixes.length);
    expect(keys.length).toBeGreaterThanOrEqual(13);
    expect(prefixes).toEqual([
      `runs/${RUN}`,
      // Where a failed task leaves its message: under its run's out/.
      `runs/${RUN}/out/failed/`,
      `packs/${RUN}`,
      `entries/${RUN}`,
      `content/${RUN}`,
      // The record's page rows by segment: the coordinator's alone.
      `record/${RUN}`,
    ]);
    for (const key of keys) {
      expect(["run-in", "run-out", "run-own", "kept", "kept-in"]).toContain(keyClass(key));
    }
  });

  // #2053 — what the coordinator spills of a run is its own: no shard
  // may write it (the render job's grant does not reach it), and it ends
  // with the run like the rest of `runs/<run>/`.
  it("keeps the coordinator's spill out of every shard's reach", () => {
    for (const kind of ["entries", "record"] as const) {
      const key = pipelineKeys.spill(RUN, kind, 3);
      expect(key).toBe(`runs/${RUN}/own/${kind}/3.jsonl`);
      expect(keyClass(key)).toBe("run-own");
      expect(jobMayCreate(key)).toBe(false);
      expect(key.startsWith(`${pipelineKeys.runPrefix(RUN)}/`)).toBe(true);
    }
  });

  it("lets the job create exactly what a shard writes: every run-out key, no input and no kept key", () => {
    for (const key of keys) {
      expect([key, jobMayCreate(key)]).toEqual([key, keyClass(key) === "run-out"]);
    }
  });

  it("deletes by age exactly what ends with a run: every run-in, run-out and run-own key, nothing that is kept", () => {
    const aged = PIPELINE_BUCKET_LIFECYCLE.rule.flatMap((r) => r.condition.matchesPrefix);
    expect(aged).toEqual([PIPELINE_RUNS_PREFIX]);
    for (const key of keys) {
      const endsWithItsRun =
        keyClass(key) === "run-in" || keyClass(key) === "run-out" || keyClass(key) === "run-own";
      expect([key, aged.some((p) => key.startsWith(p))]).toEqual([key, endsWithItsRun]);
    }
    // And the admin's own delete of a run is inside that prefix too.
    expect(pipelineKeys.runPrefix(RUN).startsWith(PIPELINE_RUNS_PREFIX)).toBe(true);
    expect(pipelineKeys.keptPrefix(RUN).startsWith(PIPELINE_RUNS_PREFIX)).toBe(false);
    expect(pipelineKeys.contentPrefix(RUN).startsWith(PIPELINE_RUNS_PREFIX)).toBe(false);
    expect(pipelineKeys.entriesPrefix(RUN).startsWith(PIPELINE_RUNS_PREFIX)).toBe(false);
  });
});

describe("the names the admin, the job and provisioning share", () => {
  it("the admin reads the env vars provisioning sets, on both Google Cloud providers", () => {
    expect(ADMIN_RENDER_JOB_ENV).toBe(RENDER_JOB_ENV_VAR);
    expect(SHARD_BUCKET_ENV).toBe(PIPELINE_BUCKET_ENV_VAR);
    for (const provider of ["gcp", "gcp-firebase"] as const) {
      const env = Object.fromEntries(
        adminEnvContract({
          provider,
          projectId: "acme",
          env: "production",
          domain: "acme.com",
          stagingHost: "staging.acme.com",
          region: "europe-west1",
          databaseUrls: databaseUrls("db1.p-label.europe-west1.sql-psa.goog"),
          firebaseSiteId: "site",
          firebaseStagingSiteId: "stg",
          gatewayService: "gateway",
        } as Parameters<typeof adminEnvContract>[0]).flatMap((e) =>
          "value" in e && typeof e.value === "string" ? [[e.name, e.value]] : [],
        ),
      );
      expect(env[RENDER_JOB_ENV_VAR]).toBe(JOB);
      expect(env[PIPELINE_BUCKET_ENV_VAR]).toBe(BUCKET);
      // ... and builds the job backend from exactly those.
      expect(installPipelineBackendFromEnv({ ...env, CAELO_PROVIDER: provider }).kind).toBe("job");
    }
  });

  it("a task reads its manifest from the env var the launcher sets", () => {
    const manifestUrl = `gs://${BUCKET}/${pipelineKeys.manifest(RUN)}`;
    expect(
      shardInvocation([], { [SHARD_MANIFEST_ENV_VAR]: manifestUrl, CLOUD_RUN_TASK_INDEX: "2" }),
    ).toMatchObject({ manifestUrl, shard: 2 });
  });

  it("the ledger books the machine provisioning deploys, and the carrier's", () => {
    expect(RENDER_TASK_VCPU).toBe(RENDER_TASK_CPU);
    expect(RENDER_TASK_MEMORY).toBe("2Gi");
    expect(RENDER_KIND).toMatch(/^[a-z][a-z_]{0,39}$/);
    const carrier = REPORTING_JOB_CATALOG.find((e) => e.kind === "build");
    if (!carrier) throw new Error("the catalog has no build carrier");
    expect(
      Number(
        carrier.job({
          provider: "gcp",
          projectId: "acme",
          region: "europe-west1",
          env: "production",
        }).cpu,
      ),
    ).toBe(BUILD_CARRIER_VCPU);
  });

  it("the job's entry point is the admin's render task, shipped in the admin image", () => {
    expect(RENDER_TASK_SCRIPT).toBe(
      "/app/packages/admin-core/src/stage/pipeline/gcp/render-task.ts",
    );
    const source = readFileSync(join(REPO_ROOT, RENDER_TASK_SCRIPT.slice("/app/".length)), "utf8");
    expect(source).toContain('registerTransport("gs"');
    // A shard holds the coordinator's consumers, or it refuses the run.
    expect(source).toContain("installStageConsumers();");
    // The image copies the packages and the generator (the task's transport) whole.
    const dockerfile = readFileSync(join(REPO_ROOT, "apps/admin/Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --from=builder /repo/packages ./packages");
    expect(dockerfile).toContain(
      "COPY --from=builder /repo/apps/static-generator ./apps/static-generator",
    );
  });

  it("follows the admin's image, with the upgrader's right to move it, and counts as a contract file", () => {
    expect(adminImageJobs("production").map((j) => j.name)).toContain(renderJobName("production"));
    expect(upgraderAccountGrants("acme", "production").map((g) => g.account)).toContain(
      renderServiceAccountEmail("acme", "production"),
    );
    expect(isInfraContractPath("packages/provisioning/src/render-job-setup.ts")).toBe(true);
  });
});

describe("every provider says where a Stage renders", () => {
  /** What each adapter does, and where its stack says so. */
  const PROVIDERS: Record<
    SupportedProvider,
    { readonly backend: "job" | "local"; readonly stackSays: RegExp; readonly note?: RegExp }
  > = {
    gcp: { backend: "job", stackSays: /Render job and pipeline bucket — deliberately NOT here/ },
    "gcp-firebase": {
      backend: "job",
      stackSays: /Render job and pipeline bucket — deliberately NOT here/,
    },
    aws: {
      backend: "local",
      stackSays: /FIXME\(issue #749\): no render task definition/,
      note: /issue #749/,
    },
    azure: {
      backend: "local",
      stackSays: /FIXME\(issue #750\): no render Container Apps job/,
      note: /issue #750/,
    },
    "self-hosted": { backend: "local", stackSays: /no render job and no pipeline bucket here/ },
  };

  for (const [provider, expected] of Object.entries(PROVIDERS)) {
    it(provider, () => {
      const stack = readFileSync(
        join(REPO_ROOT, "packages/provisioning/stacks", provider, "index.ts"),
        "utf8",
      );
      expect(stack).toMatch(expected.stackSays);
      const backend = installPipelineBackendFromEnv({
        CAELO_PROVIDER: provider,
        [RENDER_JOB_ENV_VAR]: JOB,
        [PIPELINE_BUCKET_ENV_VAR]: BUCKET,
      });
      expect(backend.kind).toBe(expected.backend);
      if (backend.kind === "local") {
        if (expected.note) expect(backend.note).toMatch(expected.note);
        else expect(backend.note).toBeUndefined();
      }
    });
  }

  it("prices the job and its bucket on both Google Cloud providers", () => {
    for (const provider of ["gcp", "gcp-firebase"] as const) {
      const line = estimateGcpCost({
        provider,
        cloudSqlTier: "db-f1-micro",
        cloudSqlHa: false,
        adminMinInstances: 0,
        gatewayMinInstances: 0,
        wafAdaptiveProtection: false,
        region: "europe-west1",
      }).lines.find((l) => l.name === "Large Stages (Cloud Run render job + pipeline bucket)");
      expect(line?.monthlyUsd).toBe(0);
      expect(line?.notes).toContain("1 vCPU / 2 GiB");
      expect(line?.notes).toContain("1,500 pages");
    }
  });
});
