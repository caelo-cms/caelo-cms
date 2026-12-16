// SPDX-License-Identifier: MPL-2.0

/**
 * Where an install's Stages render (install-backend.ts): the bucket and the
 * render job on Google Cloud, the admin's own directory and children
 * elsewhere, and a refusal instead of a local render when a Google Cloud
 * install lacks its job or bucket.
 */

import { describe, expect, it } from "bun:test";
import { fakeGcs } from "@caelo-cms/static-generator/testing/fake-gcs";
import { installPipelineBackendFromEnv } from "./install-backend.js";
import { pipelineKeys } from "./store.js";

const JOB = "projects/acme/locations/europe-west1/jobs/caelo-production-render";
const BUCKET = "acme-caelo-production-pipeline";
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";

describe("installPipelineBackendFromEnv", () => {
  it("renders locally on self-hosted and in development, with nothing to note", () => {
    expect(installPipelineBackendFromEnv({})).toEqual({ kind: "local" });
    expect(installPipelineBackendFromEnv({ CAELO_PROVIDER: "self-hosted" })).toEqual({
      kind: "local",
    });
  });

  for (const provider of ["gcp", "gcp-firebase"]) {
    it(`uses the pipeline bucket and the render job on ${provider}`, async () => {
      const gcs = fakeGcs();
      const budgetReads: number[] = [];
      const r = installPipelineBackendFromEnv(
        { CAELO_PROVIDER: provider, CAELO_RENDER_JOB: JOB, CAELO_PIPELINE_BUCKET: BUCKET },
        {
          gcs: gcs.deps,
          readBudget: async () => {
            budgetReads.push(1);
            return {
              source: "quota",
              budgetVcpu: 14,
              quotaVcpu: 20,
              reserveVcpu: 6,
              projectId: "acme",
              region: "europe-west1",
            };
          },
        },
      );
      if (r.kind !== "job") throw new Error(`expected the job backend, got ${r.kind}`);
      expect(await r.backend.store.readUrl(pipelineKeys.manifest(RUN))).toBe(
        `gs://${BUCKET}/runs/${RUN}/in/manifest.json`,
      );
      expect(await r.backend.launcher.shardsFor(50_000)).toBe(5);
      expect(await r.backend.launcher.shardsFor(200)).toBe(0);
      expect(budgetReads).toHaveLength(1);
    });
  }

  it("refuses a Google Cloud install without its job or bucket, and names the step", () => {
    for (const env of [
      { CAELO_PROVIDER: "gcp" },
      { CAELO_PROVIDER: "gcp", CAELO_RENDER_JOB: JOB },
      { CAELO_PROVIDER: "gcp-firebase", CAELO_PIPELINE_BUCKET: BUCKET },
      { CAELO_PROVIDER: "gcp", CAELO_RENDER_JOB: " ", CAELO_PIPELINE_BUCKET: BUCKET },
    ]) {
      const r = installPipelineBackendFromEnv(env);
      expect(r.kind).toBe("unavailable");
      if (r.kind === "unavailable") {
        expect(r.message).toContain("CAELO_RENDER_JOB / CAELO_PIPELINE_BUCKET missing");
        expect(r.message).toContain("cms-provision upgrade");
      }
    }
  });

  it("refuses a job or bucket name that is none", () => {
    const r = installPipelineBackendFromEnv({
      CAELO_PROVIDER: "gcp",
      CAELO_RENDER_JOB: "caelo-production-render",
      CAELO_PIPELINE_BUCKET: BUCKET,
    });
    expect(r).toEqual({
      kind: "unavailable",
      message: "CAELO_RENDER_JOB is not a Cloud Run job name: caelo-production-render",
    });
  });

  it("renders in the admin on AWS and Azure and says which issue tracks their render task", () => {
    const aws = installPipelineBackendFromEnv({ CAELO_PROVIDER: "aws" });
    expect(aws).toEqual({
      kind: "local",
      note: 'Stages render in the admin on provider "aws": it has no render job yet (issue #749: a Fargate task per shard)',
    });
    const azure = installPipelineBackendFromEnv({ CAELO_PROVIDER: "azure" });
    expect(azure.kind === "local" && azure.note).toContain("issue #750");
  });

  it("refuses a provider it does not know, naming the value and the known ones, instead of rendering in the admin", () => {
    for (const provider of ["gcp-cloudrun", "GCP", "hetzner"]) {
      const r = installPipelineBackendFromEnv({
        CAELO_PROVIDER: provider,
        CAELO_RENDER_JOB: JOB,
        CAELO_PIPELINE_BUCKET: BUCKET,
      });
      expect(r.kind).toBe("unavailable");
      if (r.kind === "unavailable") {
        expect(r.message).toContain(`CAELO_PROVIDER on the admin is "${provider}"`);
        expect(r.message).toContain("self-hosted | gcp | gcp-firebase | aws | azure");
        expect(r.message).toContain("cms-provision upgrade");
      }
    }
  });
});
