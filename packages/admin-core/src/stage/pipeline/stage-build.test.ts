// SPDX-License-Identifier: MPL-2.0

/**
 * Where `deploy.trigger`'s pipeline build renders and keeps what outlives a
 * run (stage-build.ts), per install: the install's bucket and render job,
 * or the admin's own disk, and a refusal on an install whose pipeline is
 * not set up.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { fakeGcs } from "@caelo-cms/static-generator/testing/fake-gcs";
import { gcsPipelineStore } from "./gcs-pipeline-store.js";
import { inProcessLauncher } from "./launcher.js";
import {
  pipelineKeptStore,
  runStagePipeline,
  setInstallPipelineBackendForTests,
} from "./stage-build.js";
import { pipelineKeys } from "./store.js";

const target: DeployTarget = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "https://staging.example.com",
  robotsDefault: "noindex",
};
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
const NOT_SET_UP =
  "the Stage pipeline is not set up on this install (CAELO_RENDER_JOB / CAELO_PIPELINE_BUCKET missing on the admin) — the operator runs `cms-provision upgrade`";

afterEach(() => setInstallPipelineBackendForTests(null));

describe("where a pipeline Stage keeps what outlives a run", () => {
  it("is the target's directory on the admin's disk on an install without a render job", async () => {
    setInstallPipelineBackendForTests({ kind: "local" });
    const local = pipelineKeptStore("/srv/caelo", target);
    expect(await local.readUrl(pipelineKeys.manifest(RUN))).toBe(
      `file:///srv/caelo/output/staging/pipeline/runs/${RUN}/in/manifest.json`,
    );
  });

  it("is the install's bucket where the install has one: the store the build kept its indexes in", () => {
    const store = gcsPipelineStore("acme-caelo-production-pipeline", fakeGcs().deps);
    setInstallPipelineBackendForTests({
      kind: "job",
      backend: { store, launcher: inProcessLauncher },
    });
    expect(pipelineKeptStore("/srv/caelo", target)).toBe(store);
  });

  it("is refused on an install whose pipeline is not set up, never the admin's disk", () => {
    setInstallPipelineBackendForTests({ kind: "unavailable", message: NOT_SET_UP });
    expect(() => pipelineKeptStore("/srv/caelo", target)).toThrow("cms-provision upgrade");
  });
});

describe("runStagePipeline", () => {
  it("refuses a Stage on an install whose pipeline is not set up, before it reads anything", async () => {
    setInstallPipelineBackendForTests({ kind: "unavailable", message: NOT_SET_UP });
    // Neither the registry nor the adapter is touched: any use would throw.
    const untouched = new Proxy(
      {},
      {
        get: (_t, prop) => {
          throw new Error(`the refusal read ${String(prop)}`);
        },
      },
    );
    const outcome = await runStagePipeline(
      untouched as OperationRegistry,
      untouched as DatabaseAdapter,
      {
        actorId: "00000000-0000-0000-0000-00000000ffff",
        actorKind: "system",
        requestId: "t",
      } as ExecutionContext,
      {
        runId: RUN,
        target,
        repoRoot: "/srv/caelo",
        publishAt: "2026-12-14T10:00:00.000Z",
        syncCurrent: false,
        mediaDelivery: "link",
        record: { targetId: target.id, force: null, keysThrough: null },
      },
    );
    expect(outcome).toEqual({ ok: false, message: NOT_SET_UP, stderr: "", refusal: true });
  });
});
