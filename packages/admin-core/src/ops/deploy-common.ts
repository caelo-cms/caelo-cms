// SPDX-License-Identifier: MPL-2.0

/**
 * Pieces the deploy ops share (deploy.ts: list / promote / rollback;
 * deploy-trigger.ts: Stage and every other build). Internal to admin-core.
 */

import { resolve } from "node:path";
import type { TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext, PhaseTimer } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { resolveOutputRoot } from "../deploy/output-root.js";
import { noteIncidentSignal } from "../incident/capture.js";

/**
 * The directory a target's builds are named under. v0.2.78 — on Cloud Run
 * (gcp / gcp-firebase / aws / azure) the row's out_dir resolves to a
 * read-only path, so builds are named under `/tmp/caelo-builds/<env>`;
 * self-hosted keeps the row's out_dir. #1877 — an uploading publisher's
 * build streams every file, its description included, into the provider,
 * so nothing is written there at all (the directory is never created; on
 * Cloud Run the disk is memory).
 */
export function effectiveOutDir(provider: string | undefined, env: string, outDir: string): string {
  const isCloud =
    provider === "gcp" || provider === "gcp-firebase" || provider === "aws" || provider === "azure";
  return isCloud ? `/tmp/caelo-builds/${env}` : outDir;
}

export const targetRow = z.object({
  id: z.string(),
  name: z.string(),
  env: z.enum(["dev", "staging", "production"]),
  outDir: z.string(),
  baseUrl: z.string(),
  robotsDefault: z.enum(["index", "noindex"]),
  isDefault: z.boolean(),
  // v0.2.85 — per-target page emission style. 'directory' (default)
  // emits <slug>/index.html; 'no-extension' emits bare <slug> with
  // Content-Type: text/html for clean URLs without bucket-website
  // redirect gymnastics.
  pageUrlStyle: z.enum(["directory", "no-extension"]),
});

/** A `deploy_targets` row as the deploy ops select it. */
export interface TargetDbRow {
  id: string;
  name: string;
  env: "dev" | "staging" | "production";
  out_dir: string;
  base_url: string;
  robots_default: "index" | "noindex";
  is_default: boolean;
  page_url_style: "directory" | "no-extension";
}

/** The columns every deploy op selects for a {@link TargetDbRow}. */
export const TARGET_COLUMNS = sql`id::text AS id, name, env, out_dir, base_url, robots_default, is_default, page_url_style`;

export function rowToTarget(r: TargetDbRow): z.infer<typeof targetRow> {
  return {
    id: r.id,
    name: r.name,
    env: r.env,
    outDir: r.out_dir,
    baseUrl: r.base_url,
    robotsDefault: r.robots_default,
    isDefault: r.is_default,
    pageUrlStyle: r.page_url_style ?? "directory",
  };
}

/**
 * The database clock now, as a run's `started_at`. Read before the run's
 * PhaseTimer starts, so `finished_at - started_at` always covers the
 * timed steps — the row itself is inserted only after preparation, and
 * the column default would start the run there (#1003).
 */
export async function runStartedAt(tx: TransactionRunner): Promise<string> {
  const rows = (await tx.execute(sql`SELECT clock_timestamp()::text AS at`)) as unknown as {
    at: string;
  }[];
  const at = rows[0]?.at;
  if (!at) throw new Error("clock_timestamp() returned no row");
  return at;
}

/**
 * One log line per finished run with its step timings (Cloud Logging /
 * docker logs). A failed run that was not a refusal is also evidence for an
 * open incident report (#1595: the capture keeps it only while the database
 * is in trouble).
 */
export function logRunTimings(
  kind: "stage" | "build" | "publish-live",
  runId: string,
  timer: PhaseTimer,
  extra: {
    status: "succeeded" | "failed";
    pageCount?: number;
    fileCount?: number;
    /** #1271 — the generator subprocess's peak resident memory over the build. */
    generatorPeakRssMb?: number;
  },
  failure?: { readonly message: string; readonly refusal: boolean },
): void {
  console.info(
    `[deploy] ${kind} ${extra.status} in ${timer.totalMs()} ms`,
    JSON.stringify({ runId, ...extra, totalMs: timer.totalMs(), phases: timer.phases() }),
  );
  if (extra.status === "failed" && failure !== undefined && !failure.refusal) {
    noteIncidentSignal({
      kind: "build_failed",
      build: {
        kind,
        runId,
        totalMs: timer.totalMs(),
        message: failure.message,
        phases: timer.phases(),
      },
    });
  }
}

/**
 * #1591 — what a release run put live, in the words an approval's result
 * uses: the build, the target, the run, and for production that visitors get
 * it now. An approved Publish live, publish anyway or rollback acts on the
 * live site, so its result must never read as a change waiting on the draft
 * (the proposal records it as `preview.appliedEffect`, which reaches the
 * external agent that asked for it through mcp_approval_handoffs).
 *
 * @param how - "published" for a Publish live (with what it was published
 *   over, e.g. "over the failed quality check"), "rolled back" for a rollback.
 */
export async function describeReleasedRun(
  tx: TransactionRunner,
  runId: string | null,
  how: { readonly kind: "published"; readonly over?: string } | { readonly kind: "rolled back" },
): Promise<string> {
  const rows =
    runId === null
      ? []
      : ((await tx.execute(sql`
          SELECT r.build_id, t.name AS target_name, t.env
          FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
          WHERE r.id = ${runId}::uuid
        `)) as unknown as { build_id: string | null; target_name: string; env: string }[]);
  const row = rows[0];
  if (!row?.build_id) {
    // CLAUDE.md §2 — say what is missing instead of guessing a build.
    return `It was applied, but its run ${runId ?? "(none)"} records no build: Settings → Deployments shows what each target serves.`;
  }
  const live = row.env === "production";
  if (how.kind === "rolled back") {
    return `Rolled ${row.target_name} back to build ${row.build_id} (run ${runId})${live ? ": the live site serves that build now." : "."}`;
  }
  const over = how.over ? ` ${how.over}` : "";
  return `Published build ${row.build_id} to ${row.target_name}${over} (run ${runId})${live ? ": it is live on the site now." : "."}`;
}

/**
 * #1154 — the one path to live: a production build or publish runs only for
 * a human (an Owner-initiated production build, a Publish live, or an
 * approved proposal applied as its approver). There is no automatic
 * redeploy; a `system` caller asking for production is a code path that
 * must not exist, so it is refused before anything is built.
 *
 * @returns the refusal for a non-human production request, or null.
 */
export function productionNeedsHuman(
  ctx: ExecutionContext,
  targetEnv: string,
  operation: "deploy.trigger" | "deploy.promote",
): { kind: "HandlerError"; operation: string; message: string; refusal: true } | null {
  if (targetEnv !== "production" || ctx.actorKind === "human") return null;
  return {
    kind: "HandlerError",
    operation,
    message:
      "production is built only by a human Publish live (or an Owner-initiated production build) — nothing publishes automatically. Stage the change and let the Owner click Publish live.",
    // #1591 — a deliberate guard with its next step, not a defect (#1091).
    refusal: true,
  };
}

/**
 * Absolute path of a run's build archive (`<outDir>/builds/<runId>`) as
 * deploy.trigger wrote it on THIS process — the #553 audit serves it when
 * the provider has no reachable staging origin.
 */
export function localBuildArchiveDir(args: {
  provider: string | undefined;
  env: string;
  outDir: string;
  runId: string;
}): string {
  return resolve(
    resolveOutputRoot(),
    effectiveOutDir(args.provider, args.env, args.outDir),
    "builds",
    args.runId,
  );
}
