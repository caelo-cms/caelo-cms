// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — where this install's Stages render, and
 * where their run objects live.
 *
 *   gcp, gcp-firebase  the pipeline bucket and the render job: a Stage that
 *                      renders enough pages runs them in 3 to 5 job tasks
 *                      (gcs-pipeline-store.ts, cloud-run-shard-launcher.ts).
 *   self-hosted, dev   a directory beside the builds and child processes of
 *                      the admin (store.ts, launcher.ts).
 *   aws, azure         the same local pair for now: their render tasks do
 *                      not exist yet (#749, #750), so a Stage renders in
 *                      the admin, and the note says so.
 *
 * A Google Cloud install whose job or bucket is not configured is refused,
 * never rendered locally instead: the admin's disk is gone with its
 * instance, and what a Stage keeps for the next one (the pages' content
 * and entries, the faces) would be gone with it (no fallbacks pre-1.0).
 * A provider this file does not know is refused too, naming the value and
 * the providers it knows: it is a misconfigured admin or a new adapter
 * that has not said where its Stages render, and a local render would hide
 * either.
 */

import { hostInfra } from "@caelo-cms/plugin-host";
import { type GcsDeps, PIPELINE_BUCKET_ENV_VAR } from "@caelo-cms/static-generator/gcs";
import { type CapacityReading, quotaBudget } from "../../job-capacity/budget.js";
import { bookRender, type RenderBooking, recordBudget } from "../../job-capacity/ledger.js";
import { readRunQuota } from "../../reporting-jobs/run-capacity.js";
import type { GoogleDeps } from "../../security/operator-access/google-iam.js";
import { cloudRunShardLauncher, RENDER_JOB_ENV_VAR } from "./cloud-run-shard-launcher.js";
import type { PipelineBackend } from "./coordinator.js";
import { gcsPipelineStore } from "./gcs-pipeline-store.js";

/** Where an install's Stages render. */
export type InstallPipelineBackend =
  /** The admin's own directory and child processes; `note` says when that is a gap. */
  | { readonly kind: "local"; readonly note?: string }
  /** The install's bucket and render job. */
  | { readonly kind: "job"; readonly backend: PipelineBackend }
  | { readonly kind: "unavailable"; readonly message: string };

/**
 * The providers without a render task yet, and the issue that tracks each
 * (its stack's FIXME). Their admin renders a Stage itself, which CLAUDE.md
 * §11.B allows: a build runs inside a request on the admin wherever no job
 * carries it.
 */
const PENDING_RENDER_JOB_ISSUE = {
  aws: "issue #749: a Fargate task per shard",
  azure: "issue #750: a Container Apps job with a task per shard",
} as const;

/** Every `CAELO_PROVIDER` this file knows; empty is a development admin. */
const KNOWN_PROVIDERS = ["self-hosted", "gcp", "gcp-firebase", "aws", "azure"] as const;

/** Test seams of {@link installPipelineBackendFromEnv}. */
export interface InstallPipelineBackendDeps {
  readonly gcs?: GcsDeps;
  readonly google?: GoogleDeps;
  readonly readBudget?: () => Promise<CapacityReading>;
  readonly book?: (runId: string, tasks: number, leaseSeconds: number) => Promise<RenderBooking>;
}

/** The backend for an admin with this environment. Pure apart from building clients. */
export function installPipelineBackendFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  deps: InstallPipelineBackendDeps = {},
): InstallPipelineBackend {
  const provider = env.CAELO_PROVIDER ?? "";
  if (provider === "" || provider === "self-hosted") return { kind: "local" };
  if (provider === "gcp" || provider === "gcp-firebase") {
    const job = env[RENDER_JOB_ENV_VAR]?.trim();
    const bucket = env[PIPELINE_BUCKET_ENV_VAR]?.trim();
    if (!job || !bucket) {
      return {
        kind: "unavailable",
        message: `the Stage pipeline is not set up on this install (${RENDER_JOB_ENV_VAR} / ${PIPELINE_BUCKET_ENV_VAR} missing on the admin) — the operator runs \`cms-provision upgrade\``,
      };
    }
    const ledger = () => {
      const infra = hostInfra();
      return { adapter: infra.adapter, registry: infra.registry };
    };
    try {
      return {
        kind: "job",
        backend: {
          store: gcsPipelineStore(bucket, deps.gcs),
          launcher: cloudRunShardLauncher(job, {
            ...(deps.google ? { google: deps.google } : {}),
            // The quota is read at every sizing, so a raised one counts
            // from the next Stage on, and recorded for the ledger's claims.
            readBudget:
              deps.readBudget ??
              (async () => {
                const reading = quotaBudget(await readRunQuota(job, deps.google));
                await recordBudget(ledger(), reading);
                return reading;
              }),
            book:
              deps.book ??
              ((runId, tasks, leaseSeconds) => bookRender(ledger(), runId, tasks, leaseSeconds)),
          }),
        },
      };
    } catch (e) {
      return { kind: "unavailable", message: e instanceof Error ? e.message : String(e) };
    }
  }
  if (provider === "aws" || provider === "azure") {
    return {
      kind: "local",
      note: `Stages render in the admin on provider "${provider}": it has no render job yet (${PENDING_RENDER_JOB_ISSUE[provider]})`,
    };
  }
  return {
    kind: "unavailable",
    message: `CAELO_PROVIDER on the admin is "${provider}", which names no provider Caelo knows (${KNOWN_PROVIDERS.join(" | ")}), so the Stage pipeline does not know where this install's Stages render. Set CAELO_PROVIDER to the install's provider; \`cms-provision upgrade\` sets the admin's environment`,
  };
}
