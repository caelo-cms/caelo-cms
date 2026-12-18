// SPDX-License-Identifier: MPL-2.0

/**
 * `deploy.trigger` — Stage, and every other build of a target (an Owner's
 * production build, a dev build). Trigger-only AI surface
 * (CMS_REQUIREMENTS §3.1): the AI may request a non-production build; the
 * generator is a separate subprocess the AI cannot reach.
 *
 * #1211 — the trigger holds NO database transaction while the generator
 * and the provider upload run. It is a step-wise op
 * (`defineStepwiseOperation`): every database step is a short op of its
 * own, committed on its own:
 *
 *   deploy.start_trigger   the gates (SEO, plugins, quality, AI scope), the
 *                          run row committed as `running` with its lease
 *   themes.ensure_favicon_rendition
 *   (generator)            no transaction; progress via deploy.update_progress
 *   deploy.acquire_staging_publication  (a Stage: before the upload opens,
 *                          #1330 — the upload fills the staging slot staging
 *                          does not serve, and no other Stage may fill it too)
 *   deploy.acquire_staging_slot  (a Stage on gcp, #1877: the lease of the
 *                          slot it fills, so no Publish live copies out of
 *                          it meanwhile; staging-slot-pin.ts)
 *   (publisher upload)     no transaction
 *   deploy.finish_trigger  record the origin + the run, release the lease;
 *                          a production build releases the Staged redirect
 *                          changes it serves (#1550) and marks the live
 *                          redirects behind; a staging build writes the
 *                          quality audit row deploy.start_trigger planned
 *                          (#1319) in this same transaction, so no
 *                          succeeded Stage is ever left without its audit
 *   redirects.sync_provider production only: push the live redirects
 *                          (provider I/O, after the run is recorded; a
 *                          failure is retried). Staging is pushed nothing:
 *                          the staging gateway serves the staging view
 *                          itself (#1330, #1550)
 *   deploy.fail_run        on every failure or abort: record it, release
 *
 * A heartbeat (deploy.renew_run_lease) keeps the run's lease — and the
 * staging-publication lease while it holds it — alive. When the caller
 * aborts (the operator's Stop) the generator is killed, nothing more is
 * published, and the run ends failed with every lease released, so the
 * chat can Stage again at once (#1204). A process that dies mid-run stops
 * renewing; its leases lapse and the next run marks it failed.
 *
 * Before #1211 one transaction held a pooled connection for the whole
 * Stage while its own progress writes took more from the same pool: on
 * production a 34 s Stage took 852 s and the chat stayed locked (#1204).
 */

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  freezeRelease,
  pointLiveRelease,
  pointStagingRelease,
  ReleaseFreezeError,
} from "@caelo-cms/migrations/public-projection";
import { forgetFeedStageRun, PluginRenderReads } from "@caelo-cms/plugin-host";
import {
  defineOperation,
  defineStepwiseOperation,
  execute,
  OperationAbortError,
  type OperationSteps,
  type QueryError,
} from "@caelo-cms/query-api";
import {
  buildSearchFeedSchema,
  CAELO_VERSION,
  type ExecutionContext,
  err,
  nextStagingSlot,
  ok,
  PhaseTimer,
  type PhaseTiming,
  phaseTimingSchema,
  type Result,
  robotsRulesSchema,
  siteHeaderSetSchema,
} from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { describeError } from "../ai/tools/_describe-error.js";
import { afterFailedStage, afterStageBuild } from "../collections/stage.js";
import { stampImportsForRun } from "../data-imports/release.js";
import {
  buildDirOf,
  cloudBuildRefusal,
  mediaDeliveryFor,
  mirrorsIntoCurrent,
  removeUploadedBuild,
  retainedBuildsFor,
} from "../deploy/build-cleanup.js";
import type { GracefulStopKind } from "../deploy/build-stop.js";
import { DeferredBuildUpload } from "../deploy/deferred-upload.js";
import {
  DEPLOY_RUN_HEARTBEAT_MS,
  DEPLOY_RUN_LEASE_TTL_MS,
  type DeployRunBeat,
  DeployRunHeartbeat,
} from "../deploy/deploy-run-lock.js";
import { draftPagesSummary, mainDraftPages } from "../deploy/draft-pages.js";
import {
  abortMessage,
  resolveGeneratorCli,
  runGenerator,
  systemContextOf,
} from "../deploy/generator-subprocess.js";
import {
  describeMissingMetaDescriptions,
  pagesMissingMetaDescription,
} from "../deploy/missing-seo.js";
import { resolveOutputRoot } from "../deploy/output-root.js";
import {
  activePluginProblems,
  deployPluginProblem,
  describePluginProblems,
  reconcilePluginsForBuild,
} from "../deploy/plugin-problems.js";
import { markRedirectsBehind } from "../deploy/redirect-sync.js";
import {
  describeRenderFailures,
  type RenderFault,
  renderReportSchema,
  stagedRenderReport,
} from "../deploy/render-failures.js";
import { startSlotTail } from "../deploy/slot-tail.js";
import { liveSiteOrigin, readStagingHost, stagingGateSecret } from "../deploy/staging-domain.js";
import {
  releaseStagingPublication,
  STAGING_PUBLICATION_WAIT_MS,
} from "../deploy/staging-publication-lock.js";
import { acquireStagingSlotPin, releaseStagingSlotPin } from "../deploy/staging-slot-pin.js";
import {
  type BuildUpload,
  loadStaticPublisher,
  type StaticPublisher,
} from "../deploy/static-publisher.js";
import { truncatedListSchema } from "../deploy/truncated-lists.js";
import { unpublishedLinkTargetSchema } from "../deploy/unpublished-links.js";
import {
  STAGING_GATEWAY_URL_ENV,
  verifyStagedBuildServed,
  verifyStagingGatewayServes,
} from "../deploy/verify-staged-serve.js";
import {
  type LinkNotice,
  linkNoticeSchema,
  linksTheCheckMissed,
  withBuiltLinks,
} from "../links/link-notice.js";
import { enqueueStageBatches } from "../plugin-batches/triggers.js";
import { loadedReleaseProjections } from "../public-projection.js";
import { startQualityAuditJob } from "../quality/start-audit-job.js";
import { loadStagedChanges } from "../redirects/model.js";
import {
  releaseRedirectChanges,
  takeOverRedirectsOnFirstPublishedPages,
} from "../redirects/release.js";
import { applyLiveChanges, recordStagedChanges } from "../search-feed/live-versions.js";
import { queueSearchNotifications } from "../search-feed/notifications.js";
import { sendSearchNotificationsAfterPublish } from "../search-feed/notify.js";
import { jsonbParam } from "../sql-helpers.js";
import {
  applyBuildRecord,
  buildRecordSummarySchema,
  hasBuildRecord,
} from "../stage/build-record.js";
import type { RecordedReads } from "../stage/later-changes.js";
import { hasPipelineRecord } from "../stage/pipeline/record.js";
import {
  collectPipelineRecord,
  commitPipelineRecord,
  pipelineRecordSummarySchema,
} from "../stage/pipeline/record-commit.js";
import {
  pipelineKeptStore,
  runStagePipeline,
  type StagePipelineOutcome,
  stageBuildsOnPipeline,
} from "../stage/pipeline/stage-build.js";
import { stagePhasesOfThisBuild } from "../stage/stage-phases-of-build.js";
import { deployRunStartedAt, stampFirstPublished } from "./content/first-published.js";
import { buildReferenceGate } from "./content/link-integrity.js";

import {
  effectiveOutDir,
  logRunTimings,
  productionNeedsHuman,
  rowToTarget,
  runStartedAt,
  TARGET_COLUMNS,
  type TargetDbRow,
  targetRow,
} from "./deploy-common.js";
import { acquireLeaseStep } from "./deploy-lease-steps.js";
import { beginRunInTx } from "./deploy-run-lifecycle.js";
import { digestUndigestedMedia } from "./media_digests.js";
import {
  insertPlannedAudit,
  plannedAuditSchema,
  planStagingAudit,
  type StagingAuditRequest,
  stagingAuditRequestSchema,
} from "./quality/lifecycle.js";
import {
  checkProductionBuildGate,
  type ProductionOverride,
  recordProductionOverride,
} from "./quality/production-gate.js";
import { computeRenderFingerprint } from "./quality/render-fingerprint.js";
import type { RedirectReleasePlan } from "./redirects_release.js";
import { setStagingOrigin } from "./staging_access.js";

// #1812 — strict: a build always renders every page, so an input that
// names pages or lists to build (the removed `changedPageIds`,
// `changedListIds`, `changedListTypeIds`) is refused, never ignored.
const triggerInput = z.strictObject({
  targetName: z.string().optional(),
  repoRoot: z.string().optional(),
  /**
   * #553 — a human's explicit decision to build PRODUCTION although the
   * staged build's quality check failed (no result). Recorded on the
   * audit run; ignored for anything but a failed check.
   */
  publishAnyway: z
    .object({ reason: z.string().trim().min(3).max(500) })
    .strict()
    .optional(),
  /**
   * #1211 — the id the run gets, minted by a caller that must name the run
   * before the build is done (stage_changes answers "still running, run X"
   * when the build outlasts its wait). Default: a fresh id.
   */
  runId: z.string().uuid().optional(),
  /**
   * #1319 — the Stage this staging build's quality audit belongs to (the
   * chat, its pre-merge classification, who staged it, or the pages a
   * Stage outside a chat staged on purpose). Omitted = a staging build
   * outside a chat with no particular pages (Ops → Deploy,
   * deploy_staging). Every staging build is audited; the audit row is
   * written in the transaction that records the build as succeeded.
   * Only for staging targets.
   */
  qualityAudit: stagingAuditRequestSchema.optional(),
  /**
   * Epic #1872 (#1881) — "Build everything again": a Stage normally builds
   * only the pages its changes reach and keeps every other page's files;
   * this builds every page and writes the build record anew, for the
   * reason a person or the AI gives. Only for staging targets.
   */
  rebuildAll: z
    .object({ reason: z.string().trim().min(3).max(500) })
    .strict()
    .optional(),
});

/** The audit request a staging build without an explicit one records. */
const OUTSIDE_CHAT_AUDIT: StagingAuditRequest = {
  chatSessionId: null,
  branch: null,
  pageIds: [],
  stagedBy: null,
};

const triggerOutput = z.object({
  runId: z.string(),
  targetName: z.string(),
  pageCount: z.number().int(),
  fileCount: z.number().int(),
  durationMs: z.number().int(),
  /** Where the run spent its time, step by step (also in deploy_runs.phase_timings). */
  phases: z.array(phaseTimingSchema),
  buildId: z.string(),
  /**
   * Where the staged build can be looked at. #650 — on a provider whose
   * staging has its own protected host, that host
   * (`https://staging.<domain>/`); otherwise the provider's preview URL
   * when it has one, undefined where the form action builds the URL.
   */
  previewUrl: z.string().optional(),
  /**
   * #678 — main's draft pages, which this build does NOT contain (only
   * status='published' pages are built). Reported so a "successful"
   * build never hides missing pages.
   */
  draftPages: draftPagesSummary,
  /**
   * #724 — pages this build links to that it does not contain (drafts).
   * A Stage warning; Publish live blocks on them (rollout F).
   */
  unpublishedLinkTargets: z.array(unpublishedLinkTargetSchema),
  /** #724 — the reference check's warnings over what this build rendered. */
  linkWarnings: z.array(z.string()),
  /**
   * #1240 — links on published pages to pages without a version in that
   * language. A Stage warning; recorded on the run, and Publish live
   * refuses this build.
   */
  linkNotice: linkNoticeSchema.nullable(),
  /**
   * #1257 — page lists cut at the query cap: more pages match than they
   * show. A Stage warning; paginating the list fixes it.
   */
  truncatedLists: z.array(truncatedListSchema),
  /**
   * #1604 — the content a Stage's build could not render: staging shows
   * those spots as the editor preview does, the run records them, and
   * Publish live refuses this build until they are repaired. Null for a
   * build that rendered everything (every other build stops instead).
   */
  renderReport: renderReportSchema.nullable(),
  /**
   * #1008 — active plugins that were not running when this build ran,
   * so it lacks their output. A Stage warning; such a Stage is never
   * published, and a production build refuses instead.
   */
  pluginProblems: z.array(deployPluginProblem),
  /**
   * #1550 — a production build whose Staged redirect changes could not be
   * planned: they stay Staged for the next Publish live, and this says why.
   */
  redirectsNote: z.string().optional(),
  /**
   * Epic #1872 (#1881) — how a Stage was planned: the pages its changes
   * reached (built) and the pages it kept, or why it built every page.
   * Null for every build that is no Stage.
   */
  buildPlan: buildRecordSummarySchema.shape.plan.nullable(),
});

/** What deploy.start_trigger hands the rest of the run. */
const startPlan = z.object({
  runId: z.string(),
  target: targetRow,
  /** The run's first-publication instant (its committed started_at). */
  publishAt: z.string(),
  /**
   * #1330 — a staging build's origin, the live site's
   * (`site_defaults.site_base_url`): every build renders the live host, and
   * the staging gateway rewrites it to the staging host while it streams.
   * Recorded as the run's `site_url`. Null for other targets.
   */
  buildOrigin: z.string().nullable(),
  pluginProblems: z.array(deployPluginProblem),
  /** #1240 — what the reference check said before this build started. */
  linkWarnings: z.array(z.string()),
  linkNotice: linkNoticeSchema.nullable(),
  /** #553 — the publish-anyway decision a production build carries. */
  override: z.object({ auditRunId: z.string(), reason: z.string() }).nullable(),
  /**
   * #1550 — a production build: the Staged redirect changes at the click
   * (the build's confirmation), by id and revision. The ones whose target
   * the new build serves go live with it; one saved since waits.
   */
  redirectChanges: z.array(z.object({ id: z.string(), revision: z.number().int() })),
  /**
   * #1873 — this op's own steps after the run's started_at (the checks
   * before the build, recording the run, freezing the release), as
   * `start.<step>` plus their sum as `start`.
   */
  phases: z.array(phaseTimingSchema),
});
type StartPlan = z.infer<typeof startPlan>;

/**
 * #1873 — the steps of `deploy.start_trigger` as the run records them: each
 * as `start.<step>`, then the whole as the top-level `start`, which lies
 * inside the run's started_at…finished_at like every top-level step.
 */
function startPhases(timer: PhaseTimer): PhaseTiming[] {
  const steps = timer.phases();
  const total: PhaseTiming = { phase: "start", ms: timer.totalMs() };
  const peaks = steps.flatMap((p) => (p.peakRssMb === undefined ? [] : [p.peakRssMb]));
  if (peaks.length > 0) total.peakRssMb = Math.max(...peaks);
  if (steps.some((p) => p.cpuMs !== undefined)) {
    total.cpuMs = steps.reduce((n, p) => n + (p.cpuMs ?? 0), 0);
  }
  return [...steps.map((p) => ({ ...p, phase: `start.${p.phase}` })), total];
}

/** Record a run that a gate refused before it started (Ops and the bell show it). */
async function recordBlockedRun(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  ctx: ExecutionContext,
  args: { targetId: string; startedAt: string; message: string; pluginProblems?: unknown },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at, error_message,
                             plugin_problems)
    VALUES (${args.targetId}::uuid, ${ctx.actorId}::uuid, 'failed', ${args.startedAt}::timestamptz,
            clock_timestamp(), ${args.message},
            ${args.pluginProblems === undefined ? sql`NULL` : jsonbParam(args.pluginProblems)})
  `);
}

export const startTriggerOp = defineOperation({
  name: "deploy.start_trigger",
  // Why site-wide: the build it starts reads the whole site.
  readScope: "site",
  // The first step of deploy.trigger, run under the trigger's own context:
  // its gates decide on the caller (an AI may not build production, a
  // production build passes the quality gate as the human who asked).
  // Every actor deploy.trigger admits reaches it; no AI tool wraps it.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: triggerInput.omit({ runId: true }).extend({
    runId: z.string().uuid(),
    leaseTtlMs: z.number().int().min(1_000).max(3_600_000),
  }),
  output: startPlan,
  handler: async (ctx, input, tx) => {
    const startedAt = await runStartedAt(tx);
    // #1873 — the checks before the build are part of every Stage's wait:
    // timed from the run's started_at, recorded with the run.
    const timer = new PhaseTimer(undefined, { memory: "boundaries" });
    const targetRows = (await tx.execute(
      input.targetName
        ? sql`SELECT ${TARGET_COLUMNS} FROM deploy_targets WHERE name = ${input.targetName} LIMIT 1`
        : sql`SELECT ${TARGET_COLUMNS} FROM deploy_targets WHERE is_default LIMIT 1`,
    )) as unknown as TargetDbRow[];
    const target = targetRows[0];
    if (!target) {
      return err({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message: input.targetName
          ? `target not found: ${input.targetName}`
          : "no default target configured",
      });
    }
    if (input.rebuildAll !== undefined && target.env !== "staging") {
      return err({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message: `target "${target.name}" is a ${target.env} target — only a Stage keeps pages from its last build, so rebuildAll applies to the staging target only (every other build builds every page). Drop it.`,
      });
    }
    if (input.qualityAudit !== undefined && target.env !== "staging") {
      return err({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message: `target "${target.name}" is a ${target.env} target — only staging builds are quality-audited, so qualityAudit applies to staging builds only. Drop it, or build the staging target.`,
      });
    }
    // #1877 — the builds a cloud install got wrong are refused: a gcp dev
    // build and a cloud production build (cloudBuildRefusal).
    const cloudRefusal = cloudBuildRefusal(process.env.CAELO_PROVIDER, target);
    if (cloudRefusal !== null) {
      return err({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message: cloudRefusal,
        refusal: true,
      });
    }
    // Production reaches visitors, so it ships only through the §11.A
    // gate (deploy.propose_promote → Owner Approve), never through a
    // direct AI trigger. Dev/staging rebuilds stay AI-callable — staging
    // is noindex and exists precisely to be rebuilt and inspected.
    if (ctx.actorKind === "ai" && target.env === "production") {
      return err({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message:
          `target "${target.name}" is a production target — the AI cannot deploy it directly. ` +
          "Rebuild staging with deploy_staging, then call propose_deploy_promote (fromTarget = the staging target) so the Owner approves the go-live.",
      });
    }
    // #1154 — nothing reaches production without a human: a production
    // build is an Owner-initiated build or a human Publish live, never a
    // background job.
    const automatic = productionNeedsHuman(ctx, target.env, "deploy.trigger");
    if (automatic) return err(automatic);

    // CLAUDE.md §2 SEO fill-once — no page is built for staging or
    // production without a meta description (deploy/missing-seo.ts). Before
    // the quality gate: a publish-anyway override is about a failed
    // Lighthouse run, never about missing SEO. Recorded as a failed run so
    // Ops and the bell show it. Dev builds stay unchecked — they are local
    // previews, never served to visitors. #1882 — a Stage of a target with a
    // build record checks the pages it builds, in the generator once it
    // planned (its refusal below): a page it keeps had a description when a
    // Stage last built it. Epic #1872 — the pipeline's record counts as
    // one: its plan checks by reach too, and without this every Stage of the
    // pipeline read every page's SEO row here (0.2 s at 50,000 pages).
    if (
      target.env === "production" ||
      (target.env === "staging" &&
        !(await hasBuildRecord(tx, target.id)) &&
        !(await hasPipelineRecord(tx, target.id)))
    ) {
      const missingSeo = describeMissingMetaDescriptions(await pagesMissingMetaDescription(tx));
      if (missingSeo) {
        await recordBlockedRun(tx, ctx, {
          targetId: target.id,
          startedAt,
          message: `Blocked, missing SEO: ${missingSeo}`,
        });
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: missingSeo,
          refusal: true,
        });
      }
    }
    timer.lap("seo");
    // #1240 — every build, whatever it merged: a page published in the panel
    // leaves a Stage nothing to merge, and a rebuild merges nothing at all, so
    // the merge's gate alone let them reach the generator's render gate.
    // #1604 — a production build refuses a link to something deleted here;
    // a Stage reports it (its build records it, Publish live refuses it).
    // #1926 — a Stage checks its links after its drain, from the records of
    // the pages a change reached (`links.stage_references`); only an Owner's
    // production build reads every page here.
    let linkWarnings: string[] = [];
    let linkNotice: LinkNotice | null = null;
    if (target.env === "production") {
      const links = await buildReferenceGate(tx, target.env);
      if (!links.ok) {
        await recordBlockedRun(tx, ctx, {
          targetId: target.id,
          startedAt,
          message: `Blocked, links: ${links.message}`,
        });
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: links.message,
          refusal: true,
        });
      }
      linkWarnings = links.warnings;
      linkNotice = links.notice;
    }
    timer.lap("references");
    // #1008 — a site built without an active plugin lacks what it adds. A
    // Stage records and reports it; production refuses (no override: the
    // fix is to get the plugin running, not to ship without it).
    const pluginProblems =
      target.env === "staging" || target.env === "production" ? await activePluginProblems(tx) : [];
    timer.lap("plugins");
    if (target.env === "production" && pluginProblems.length > 0) {
      const message = describePluginProblems(pluginProblems);
      await recordBlockedRun(tx, ctx, {
        targetId: target.id,
        startedAt,
        message: `Blocked, plugins not running: ${message}`,
        pluginProblems,
      });
      return err({ kind: "HandlerError", operation: "deploy.trigger", message, refusal: true });
    }
    // #553 — a production build publishes what is staged, so it passes the
    // same quality gate as Publish live (production-gate.ts). A refusal is
    // recorded as a failed run, so Ops and the notification bell show it.
    let override: ProductionOverride | null = null;
    if (target.env === "production") {
      const gate = await checkProductionBuildGate(tx, ctx, input.publishAnyway);
      if (!gate.ok) {
        await recordBlockedRun(tx, ctx, {
          targetId: target.id,
          startedAt,
          message: `Blocked by the quality gate: ${gate.message}`,
        });
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: gate.message,
          refusal: true,
        });
      }
      override = gate.override;
    }
    timer.lap("quality-gate");

    // #1330 — a staging build renders the live host like every build (one
    // build, copied live by Publish live, #1003); the staging gateway
    // rewrites it to the staging host while it serves the build.
    const buildOrigin = target.env === "staging" ? await liveSiteOrigin(tx) : null;

    // #1319 — a staging build's audit is planned now, before anything is
    // built: once the build is visible on staging, writing its audit row
    // must not be able to fail. What the plan needs is checked first.
    const auditRequest =
      target.env === "staging" ? (input.qualityAudit ?? OUTSIDE_CHAT_AUDIT) : null;
    if (auditRequest?.chatSessionId) {
      const chat = (await tx.execute(sql`
        SELECT 1 AS found FROM chat_sessions WHERE id = ${auditRequest.chatSessionId}::uuid
      `)) as unknown as { found: number }[];
      if (chat.length === 0) {
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: `chat ${auditRequest.chatSessionId} does not exist, so this Stage's quality check has no chat to report to — nothing was built. Stage from an open chat (or without qualityAudit, outside a chat).`,
        });
      }
    }

    // #553 — a staging build records main's render fingerprint as it
    // starts, so a later direct production build can tell whether main
    // still renders what this Stage's quality check saw (taken before the
    // generator runs: a change landing mid-build counts as unchecked).
    const fingerprint = target.env === "staging" ? await computeRenderFingerprint(tx) : null;
    timer.lap("fingerprint");

    // The run row commits with this transaction, as `running` with its
    // lease: the deployments page shows it and its progress lands.
    await beginRunInTx(tx, {
      runId: input.runId,
      targetId: target.id,
      actorId: ctx.actorId,
      startedAt,
      renderFingerprint: fingerprint,
      // #834 — the Caelo version rendering this build: Publish live's
      // parity guard names an upgrade between Stage and Publish live.
      caeloVersion: CAELO_VERSION,
      // #1008 — which active plugins did not run for this build; Publish
      // live refuses a Stage that has any (null: a dev build, not checked).
      pluginProblems: target.env === "dev" ? null : pluginProblems,
      buildKind: "site",
      baseRunId: null,
      leaseTtlMs: input.leaseTtlMs,
    });
    if (auditRequest !== null) {
      const planned = await planStagingAudit(tx, { deployRunId: input.runId, ...auditRequest });
      // #1594 — the audit reports the links of what this build renders: the
      // Stage's link check records them (`links.stage_references`).
      await tx.execute(sql`
        UPDATE deploy_runs SET planned_audit = ${jsonbParam(planned)}
        WHERE id = ${input.runId}::uuid
      `);
    }
    timer.lap("record-run");
    // #1329 — the projection's release sections (the plugin registry and
    // each plugin's published rows) are frozen with the build, as the
    // build reads the site: a Stage shows exactly this state on staging and
    // Publish live releases exactly it; an Owner's production build
    // releases it at once.
    if (target.env === "staging" || target.env === "production") {
      // Data imports: a Stage ships every import merged so far (and every
      // undo), stamped with its run in this transaction. A production build
      // publishes what is staged (#553): it shows the imports Stages
      // stamped and stamps none (data-imports/release.ts).
      if (target.env === "staging") await stampImportsForRun(tx, input.runId);
      try {
        await freezeRelease(tx, {
          runId: input.runId,
          reason: target.env === "staging" ? "stage" : "production-build",
          declarations: loadedReleaseProjections(),
          // A plugin not running here is recorded with the run (#1008) and
          // Publish live refuses the Stage; staging shows it unpublished.
          completeness: "as-loaded",
        });
      } catch (e) {
        if (!(e instanceof ReleaseFreezeError)) throw e;
        throw new OperationAbortError({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: e.message,
        });
      }
    }
    const publishAt = await deployRunStartedAt(tx, input.runId);
    const redirectChanges =
      target.env === "production"
        ? (await loadStagedChanges(tx)).map((c) => ({ id: c.id, revision: c.revision }))
        : [];
    timer.lap("release");
    return ok({
      runId: input.runId,
      target: rowToTarget(target),
      publishAt,
      buildOrigin,
      pluginProblems,
      linkWarnings,
      linkNotice,
      override,
      redirectChanges,
      phases: startPhases(timer),
    });
  },
});

/**
 * Epic #1872 — how many earlier Stages' recorded locations a Stage hands
 * the publisher to retire ({@link StaticPublisher.retireStagedBuilds}): the
 * ones before the Stage staging serves, so a failure is tried again by the
 * next Stages.
 */
export const RETIRED_STAGES_LOOKBACK = 5;

export const supersededStagedLocationsOp = defineOperation({
  name: "deploy.superseded_staged_locations",
  readScope: "request",
  // Why human-only: a step of deploy.trigger after a Stage is recorded,
  // which runs it under the system actor; it reads a few run rows and
  // decides nothing. The agent Stages through stage_changes.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  output: z.object({
    /** The newest succeeded Stage's location but `runId`'s: the one staging serves, kept. */
    keep: z.string().nullable(),
    /** The ones before it, newest first, at most {@link RETIRED_STAGES_LOOKBACK}. */
    locations: z.array(z.string()),
  }),
  handler: async (_ctx, input, tx) => {
    // deploy_runs_target_idx (target_id, started_at DESC): the few newest
    // runs of the target, never the whole history.
    const rows = (await tx.execute(sql`
      SELECT publish_summary->>'location' AS location
      FROM deploy_runs
      WHERE target_id = ${input.targetId}::uuid
        AND status = 'succeeded'
        AND id <> ${input.runId}::uuid
        AND publish_summary->>'location' IS NOT NULL
      ORDER BY started_at DESC
      LIMIT ${RETIRED_STAGES_LOOKBACK + 1}
    `)) as unknown as { location: string }[];
    const [keep, ...locations] = rows.map((r) => r.location);
    return ok({ keep: keep ?? null, locations });
  },
});

export const finishTriggerOp = defineOperation({
  name: "deploy.finish_trigger",
  // Why site-wide: recording a build records the whole site's build output.
  readScope: "site",
  // The last step of deploy.trigger, run under the trigger's own context
  // (the publish-anyway decision is recorded as the human who made it).
  // Every actor deploy.trigger admits reaches it; no AI tool wraps it.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      runId: z.string().uuid(),
      targetId: z.string().uuid(),
      env: z.enum(["dev", "staging", "production"]),
      pageCount: z.number().int(),
      fileCount: z.number().int(),
      publishSummary: z.record(z.string(), z.unknown()),
      /** #1330 — a Stage's build origin (it held the staging-publication lease); null otherwise. */
      buildOrigin: z.string().nullable(),
      /**
       * #1877 — whether the Stage took the lease of the staging slot it
       * filled (staging-slot-pin.ts: on gcp, where Publish live copies out
       * of the slots). Recorded only while it still holds it.
       */
      slotPinned: z.boolean().default(false),
      /** #1330 — where a Stage's complete build lies in staging storage; null otherwise. */
      stagingLocation: z.string().nullable(),
      override: z.object({ auditRunId: z.string(), reason: z.string() }).nullable(),
      phaseTimings: z.array(phaseTimingSchema),
      /** #1319 — what the audit log records as the Stage's audit request. */
      qualityAudit: stagingAuditRequestSchema.nullable(),
      /** #1454 — the headers of this build's pages (`security_headers.get` reads them). */
      securityHeaders: siteHeaderSetSchema,
      /**
       * #1706 — the robots.txt rules this build was made with: the Publish
       * live and the rollback that ship it write the live robots.txt from them.
       */
      robotsRules: robotsRulesSchema,
      /** #1240 — the language links this build rendered; null: none. */
      linkNotice: linkNoticeSchema.nullable(),
      /** #1604 — the content a Stage's build could not render; null: none. */
      renderReport: renderReportSchema.nullable(),
      /**
       * #1550 — a production build: the Staged redirect changes the new
       * build serves (redirects.release_plan's `goingLive`); empty otherwise.
       */
      redirectChanges: z
        .array(z.object({ id: z.string().uuid(), revision: z.number().int().min(1) }).strict())
        .max(20_000)
        .default([]),
      /** The live table that plan was made against (redirects.release_plan's `liveFingerprint`). */
      redirectLiveFingerprint: z.string().nullable().default(null),
      /**
       * What the build changes live per page, its feed and IndexNow key
       * (docs/dev/search-engine-feed.md): a Stage keeps it for its Publish
       * live, a production build makes it the live record.
       */
      searchFeed: buildSearchFeedSchema,
      /**
       * #1878 — a Stage's build record (how it was planned) and what the
       * plugins' per-page calls read: applied with the Stage. Null for
       * every other build.
       */
      record: buildRecordSummarySchema.nullable().default(null),
      /**
       * Epic #1872 — a Stage the pipeline built: the generation of its own
       * record the build wrote, committed with the Stage
       * (docs/dev/stage-pipeline.md). Null for every other build.
       */
      pipelineRecord: pipelineRecordSummarySchema.nullable().default(null),
      pluginReads: z
        .record(
          z.string(),
          z.object({
            slug: z.string(),
            tables: z.array(z.string()),
            coreOps: z.array(z.string()),
          }),
        )
        .default({}),
      /**
       * Epic #1872 — the staging slot this Stage did NOT fill, which it
       * brings level with its build once recorded (levelIdleSlot): its
       * lease is taken in this transaction, as the publication lease goes,
       * so no next Stage can start filling it in between. Null: no levelling
       * (a publisher without slots, a build that is no Stage).
       */
      levelSlot: z
        .object({ slot: z.enum(["a", "b"]), ttlMs: z.number().int().min(1_000).max(3_600_000) })
        .nullable()
        .default(null),
    })
    .strict(),
  output: z.object({
    /**
     * Epic #1872 — whether this run holds the lease of `levelSlot` now and
     * levels it; false when a Publish live holds it (that slot then stays
     * one Stage behind, and the next Stage copies what it needs).
     */
    levelling: z.boolean(),
    draftPages: draftPagesSummary,
    /** #1330 — `https://<staging host>/` for a Stage while a host is set; null otherwise. */
    stagingUrl: z.string().nullable(),
    /** #1550 — how many redirect changes a production build put live. */
    redirectsApplied: z.number().int(),
    /** Why none went live although some were listed (they stay Staged). */
    redirectsHeldBack: z.string().nullable(),
    /** #1359 — the Stage's audit when it was queued (its job starts next); null otherwise. */
    queuedAuditRunId: z.string().nullable(),
  }),
  handler: async (ctx, input, tx) => {
    // Refusals throw OperationAbortError: nothing of this step may commit,
    // the caller records the failure (deploy.fail_run).
    const refuse = (message: string): never => {
      throw new OperationAbortError({
        kind: "HandlerError",
        operation: "deploy.trigger",
        message,
      });
    };
    const running = (await tx.execute(sql`
      SELECT planned_audit FROM deploy_runs
      WHERE id = ${input.runId}::uuid AND status = 'running'
      FOR UPDATE
    `)) as unknown as { planned_audit: unknown }[];
    const runRow = running[0];
    if (!runRow) {
      refuse(
        `build ${input.runId} was marked failed while it ran (its heartbeat stopped for longer than the lease); nothing it built is recorded. Stage again.`,
      );
    }
    // deploy.start_trigger planned every staging build's audit; a staging
    // run without one is a bug in this op, never a state to accept.
    const planned =
      input.env === "staging" ? plannedAuditSchema.safeParse(runRow?.planned_audit) : null;
    if (planned && !planned.success) {
      refuse(
        `staging build ${input.runId} has no planned quality check (deploy_runs.planned_audit: ${planned.error.message}), so it is not recorded as staged. Stage again.`,
      );
    }
    let levelling = false;
    if (input.env === "staging") {
      // Released first: this transaction keeps the row locked until it
      // commits, so the redirect sync below sees it free and no other
      // publish gets in between.
      const held = await releaseStagingPublication(tx, input.runId);
      if (held !== true) {
        refuse(
          `staging build ${input.runId} lost its place in the staging publish order (its lease lapsed), so another Stage may have changed what staging serves. Staging keeps serving that; Stage again.`,
        );
      }
      // #1877 — a Stage that pinned its slot (gcp) must still hold it, as
      // it must the publication lease above; one on a publisher that pins
      // no slot holds none (null).
      const pinned = await releaseStagingSlotPin(tx, input.runId);
      if (input.slotPinned ? pinned !== true : pinned !== null) {
        refuse(
          input.slotPinned
            ? `staging build ${input.runId} lost its staging slot (its lease lapsed), so a Publish live may have copied from the slot while it was filled. Staging keeps serving what it served; Stage again.`
            : `staging build ${input.runId} held a staging slot lease it never took. A Caelo bug; report it with bug_report, then Stage again.`,
        );
      }
      const servedLocation =
        input.stagingLocation ??
        refuse(
          `staging build ${input.runId} was published without a staging location, so the staging gateway would not find it. A Caelo bug; report it with bug_report, then Stage again.`,
        );
      // #1330 — the build staging serves from now on: the drain after this
      // commit points the staging gateway at its complete slot.
      await setStagingOrigin(tx, { servedLocation, runId: input.runId });
      // Epic #1872 — the other slot's lease, for the levelling that follows
      // this commit: taken before any next Stage can take the publication
      // lease released above (this transaction holds its row until it commits).
      if (input.levelSlot !== null) {
        const pin = await acquireStagingSlotPin(tx, {
          runId: input.runId,
          ttlMs: input.levelSlot.ttlMs,
          slot: input.levelSlot.slot,
        });
        levelling = pin.acquired;
      }
    }
    // The publish-anyway decision is recorded only now that the build it
    // allowed is live; a failed build leaves the quality gate closed.
    if (input.override) {
      await recordProductionOverride(tx, ctx, input.override, "deploy.trigger");
    }
    // Epic #1107 — a production build is a Publish live: pages it ships
    // for the first time get their first_published_at.
    // #1517 — and take their URLs over from redirect rules there.
    // #1550 — and the redirect changes it ships go live with it, before
    // the run is stamped finished (a rollback to this run keeps them).
    let redirectsApplied = 0;
    let redirectsHeldBack: string | null = null;
    if (input.env === "production") {
      // All of the plan, or none when a listed change or the live table
      // moved on since it was made.
      if (input.redirectChanges.length > 0) {
        const released =
          input.redirectLiveFingerprint === null
            ? ({ released: false, reason: "they were listed without a plan" } as const)
            : await releaseRedirectChanges(
                tx,
                ctx.actorId,
                input.redirectChanges,
                { kind: "release", runId: input.runId },
                { states: ["staged"], liveFingerprint: input.redirectLiveFingerprint },
              );
        if (released.released) redirectsApplied = released.applied.length;
        else redirectsHeldBack = released.reason;
      }
      await takeOverRedirectsOnFirstPublishedPages(
        ctx,
        tx,
        input.runId,
        await stampFirstPublished(tx, input.runId, {
          from: "build",
          changes: input.searchFeed.changes,
        }),
      );
    }
    // #1329 — the environment now serves the projection state this run
    // froze (deploy.start_trigger); the drain after this commit publishes
    // it. Staging moves with every Stage; live only with an Owner's
    // production build, which is a human's release like Publish live.
    if (input.env === "staging") await pointStagingRelease(tx, input.runId);
    if (input.env === "production") {
      await pointLiveRelease(tx, input.runId);
      await tx.execute(sql`
        UPDATE deploy_runs SET projection_run_id = ${input.runId}::uuid WHERE id = ${input.runId}::uuid
      `);
    }
    // docs/dev/search-engine-feed.md — a Stage keeps what its build changes
    // for the Publish live that ships it; a production build makes it the
    // live record and queues its WebSub ping and IndexNow submission (sent
    // after this commit, deploy.trigger).
    if (input.env === "staging") {
      // A Stage the pipeline built keeps its changes by generation, with
      // its record (below); the generator's Stage writes its set whole.
      if (input.pipelineRecord === null) {
        await recordStagedChanges(tx, {
          runId: input.runId,
          targetId: input.targetId,
          feed: input.searchFeed,
        });
      }
      // #1878 — the record now describes what staging serves.
      if (input.record !== null) {
        await applyBuildRecord(tx, {
          runId: input.runId,
          summary: input.record,
          pluginReads: input.pluginReads,
        });
      }
      // Epic #1872 — the pipeline's record: the generation the build wrote
      // is the record from this commit on.
      if (input.pipelineRecord !== null) {
        await commitPipelineRecord(tx, input.runId, input.pipelineRecord, input.searchFeed);
      }
    }
    if (input.env === "production") {
      const { announced } = await applyLiveChanges(tx, {
        runId: input.runId,
        feed: input.searchFeed,
        shippedAt: await deployRunStartedAt(tx, input.runId),
      });
      await queueSearchNotifications(tx, { runId: input.runId, announced });
    }
    await tx.execute(sql`
      UPDATE deploy_runs
      SET status = 'succeeded', finished_at = clock_timestamp(),
          phase_timings = ${jsonbParam(input.phaseTimings)},
          page_count = ${input.pageCount},
          file_count = ${input.fileCount},
          build_id = ${input.runId},
          publish_summary = ${jsonbParam(input.publishSummary)},
          site_url = ${input.buildOrigin},
          security_headers = ${jsonbParam(input.securityHeaders)},
          robots_rules = ${jsonbParam(input.robotsRules)},
          link_notice = ${input.linkNotice === null ? sql`NULL` : jsonbParam(input.linkNotice)},
          render_report = ${input.renderReport === null ? sql`NULL` : jsonbParam(input.renderReport)},
          lease_expires_at = NULL, planned_audit = NULL
      WHERE id = ${input.runId}::uuid
    `);
    // #1319 — the audit row commits with the build: before, the Stage
    // queued it in a separate call after this commit, and a lost call (pool
    // exhaustion, an admin timeout, a process that died between the two)
    // left a succeeded Stage with no audit and Publish live blocked with
    // nothing to retry. The row was decided before the build
    // (deploy.start_trigger), so this is a plain insert of checked values.
    let queuedAuditRunId: string | null = null;
    if (planned?.success) {
      const queued = await insertPlannedAudit(tx, ctx, {
        deployRunId: input.runId,
        planned: planned.data,
        input: { deployRunId: input.runId, ...(input.qualityAudit ?? {}) },
      });
      if (!queued.ok) refuse(describeError(queued.error));
      else if (queued.value.status === "queued") queuedAuditRunId = queued.value.auditRunId;
    }
    // #1157 — a production build read the live redirects when it started;
    // the provider must serve them as they are now (this build's changes
    // included). The target is behind until then — pushed after this
    // commit (deploy.trigger), so no provider I/O runs inside this
    // transaction (#1211). #1550 — a Stage needs no push: the staging
    // gateway serves the staging view itself.
    if (input.env === "production") await markRedirectsBehind(tx, [input.targetId]);
    const host = input.env === "staging" ? await readStagingHost(tx) : null;
    return ok({
      levelling,
      draftPages: await mainDraftPages(tx),
      stagingUrl: host ? `https://${host}/` : null,
      redirectsApplied,
      redirectsHeldBack,
      queuedAuditRunId,
    });
  },
});

type TriggerOutput = z.infer<typeof triggerOutput>;

/**
 * #1240 — the reference check and the build disagreed about a link. Filed
 * into the bug intake (#901), because the check exists so that this cannot
 * happen; a failure to file must not change the build's own outcome.
 */
async function reportGateDisagreement(
  steps: OperationSteps,
  sys: ExecutionContext,
  whatHappened: string,
): Promise<void> {
  await reportRenderFault(
    steps,
    sys,
    {
      title: "The link check and the build disagreed about a link",
      expected:
        "The reference check before a build reports every link the build cannot render, in the same language view.",
    },
    whatHappened,
  );
}

/**
 * A build that stopped on a Caelo bug (#1240: a link the check before it
 * should have refused; #1604: a render without its context), filed into
 * the bug intake (#901). A failure to file must not change the build's
 * own outcome.
 */
async function reportRenderFault(
  steps: OperationSteps,
  sys: ExecutionContext,
  fault: RenderFault,
  whatHappened: string,
): Promise<void> {
  const r = await execute(steps.registry, steps.adapter, sys, "ai_bug_reports.create", {
    title: fault.title,
    whatHappened: whatHappened.slice(0, 4000),
    expected: fault.expected,
    suspectedTool: "deploy.trigger",
    severity: "degraded",
    kind: "defect",
    source: "auto",
  });
  if (!r.ok) console.error("[deploy] could not file the render fault", { error: r.error });
}

/**
 * Review of #1927 — the sampled pages a change since the Stage's drain may
 * explain (`stage_build.later_changes_reach`): the build read that change,
 * the plan did not know it. Unknown (the drain was busy or failed, or the
 * Stage had no mark) counts as every page: the Stage files no bug it cannot
 * stand behind.
 */
async function explainedByLaterChanges(
  steps: OperationSteps,
  sys: ExecutionContext,
  targetId: string,
  mark: string | null,
  pageIds: readonly string[],
  reads?: readonly RecordedReads[],
): Promise<ReadonlySet<string>> {
  if (mark === null) return new Set(pageIds);
  const r = await execute(steps.registry, steps.adapter, sys, "stage_build.later_changes_reach", {
    targetId,
    mark,
    pageIds: [...new Set(pageIds)],
    ...(reads ? { reads } : {}),
  });
  if (!r.ok) return new Set(pageIds);
  const v = r.value as { known: boolean; reached: string[] };
  return v.known ? new Set(v.reached) : new Set(pageIds);
}

/** How often a Stage tries to drain its change consumer while another instance holds it. */
const DRAIN_ATTEMPTS = 20;
const DRAIN_RETRY_MS = 500;

/**
 * #1878 — drain the target's Stage consumer before the build plans. Returns
 * null when everything that changed is in the changed keys, else why the
 * Stage builds every page instead (the consumer stayed busy, or its drain
 * failed): a plan from an incomplete change record could keep a page that
 * changed.
 */
async function drainForStage(
  steps: OperationSteps,
  sys: ExecutionContext,
  targetId: string,
): Promise<{ readonly force: string | null; readonly mark: string | null }> {
  for (let attempt = 0; attempt < DRAIN_ATTEMPTS; attempt += 1) {
    const r = await execute(steps.registry, steps.adapter, sys, "stage_build.drain_changes", {
      targetId,
    });
    if (!r.ok) {
      console.error("[deploy] the Stage's change record could not be read", {
        targetId,
        error: describeError(r.error),
      });
      return {
        force: `the record of what changed since the last Stage could not be read (${describeError(r.error)})`,
        mark: null,
      };
    }
    const v = r.value as { status: "drained" | "busy" | "more"; mark: string | null };
    if (v.status === "drained") return { force: null, mark: v.mark };
    if (v.status === "busy") await new Promise((done) => setTimeout(done, DRAIN_RETRY_MS));
  }
  return {
    force:
      "the record of what changed since the last Stage was still being read by another instance",
    mark: null,
  };
}

/**
 * Epic #1872 — hand the publisher the recorded locations of the Stages
 * before the one staging serves on `runId`'s target to retire
 * ({@link StaticPublisher.retireStagedBuilds}): Firebase deletes their
 * Hosting versions. Run at the START of the next Stage, beside its build,
 * not after a Stage is recorded: on the 0.12.38-rc.1 cloud test it took 3
 * to 4.6 s at the end of every one-page Stage. The admin has CPU only while
 * a request runs (CLAUDE.md §11.B Tier 5), so it runs inside a build's
 * request either way; the next Stage's start already holds one, holds the
 * staging publication lease (no two retire at once), and costs nothing
 * while nobody stages, which a scheduler task would (a listing on every
 * tick). An unreleased version is served nowhere, and Hosting keeps a
 * deleted version's hashes reusable, so a version waiting one Stage longer
 * costs nothing. Never fails the Stage: what is not retired now, the next
 * Stages try again ({@link RETIRED_STAGES_LOOKBACK} of them look back).
 */
async function retireSupersededStages(
  deps: Pick<OperationSteps, "adapter" | "registry">,
  sys: ExecutionContext,
  publisher: StaticPublisher,
  args: { readonly runId: string; readonly targetId: string },
): Promise<void> {
  if (!publisher.retireStagedBuilds) return;
  const listed = await execute(
    deps.registry,
    deps.adapter,
    sys,
    "deploy.superseded_staged_locations",
    { runId: args.runId, targetId: args.targetId },
  );
  if (!listed.ok) {
    console.error("[deploy] the earlier Stages to retire could not be read; the next Stage tries", {
      runId: args.runId,
      error: describeError(listed.error),
    });
    return;
  }
  const { keep, locations } = listed.value as { keep: string | null; locations: string[] };
  // No Stage succeeded yet, or none before the one staging serves.
  if (keep === null || locations.length === 0) return;
  try {
    const done = await publisher.retireStagedBuilds({ keepLocation: keep, locations });
    if (done.failed.length > 0) {
      console.error("[deploy] some earlier Stages were not retired; the next Stage tries again", {
        runId: args.runId,
        failed: done.failed,
      });
    }
  } catch (e) {
    console.error("[deploy] earlier Stages were not retired; the next Stage tries again", {
      runId: args.runId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** The staging slot that is not `slot`. */
function otherStagingSlot(slot: "a" | "b"): "a" | "b" {
  return slot === "a" ? "b" : "a";
}

/**
 * Epic #1872 — bring the staging slot this Stage did not fill level with
 * the build it just recorded (StaticPublisher.levelStagingSlot), holding
 * that slot's lease (taken by deploy.finish_trigger, renewed between
 * copies, given up at the end). The slot used to stay one Stage behind, so
 * the next Stage copied every file the Stage before it changed: 54.6 s for
 * one page after a Stage that rebuilt every page (0.12.38-rc.1 cloud test).
 * Now this Stage's tail does those copies once, and the next Stage finds
 * its slot identical but for its own changes. A next Stage that starts
 * meanwhile waits for the slot and says so in its status. Never fails the
 * Stage, which is recorded already: a levelling cut off leaves the slot
 * without a manifest, and the next Stage copies what it needs, as before.
 */
function levelIdleSlot(
  deps: Pick<OperationSteps, "adapter" | "registry">,
  sys: ExecutionContext,
  publisher: StaticPublisher,
  args: {
    readonly runId: string;
    readonly slot: "a" | "b";
    readonly ttlMs: number;
    readonly servedLocation: string;
  },
): () => Promise<void> {
  return async () => {
    const started = Date.now();
    try {
      const summary = await publisher.levelStagingSlot?.({
        servedLocation: args.servedLocation,
        // Review of #2054 — renewed only while still held unexpired: a
        // lease that lapsed is never taken back (another run may have
        // filled the slot meanwhile), and the levelling stops.
        renew: async () => {
          const r = await execute(deps.registry, deps.adapter, sys, "deploy.renew_staging_slot", {
            runId: args.runId,
            ttlMs: args.ttlMs,
            slot: args.slot,
          });
          const state = r.ok ? (r.value as { state: string }).state : null;
          if (state !== "renewed") {
            throw new Error(
              `the lease of staging slot ${args.slot} was not this levelling's any more (${r.ok ? state : describeError(r.error)})`,
            );
          }
        },
      });
      console.info(
        `[deploy] ${args.runId}: staging slot ${args.slot} is level with this Stage in ${Date.now() - started} ms`,
        summary ?? {},
      );
    } catch (e) {
      console.error(
        `[deploy] ${args.runId}: staging slot ${args.slot} was not levelled; the next Stage copies what it needs`,
        { error: e instanceof Error ? e.message : String(e), ms: Date.now() - started },
      );
    } finally {
      const released = await execute(
        deps.registry,
        deps.adapter,
        sys,
        "deploy.release_staging_slot",
        {
          runId: args.runId,
          slot: args.slot,
        },
      );
      if (!released.ok) {
        console.error(
          `[deploy] ${args.runId}: staging slot ${args.slot}'s lease was not given up (it lapses)`,
          {
            error: describeError(released.error),
          },
        );
      }
    }
  };
}

/**
 * Review of #1883 — what a stopped build answers. Only a Stage the request
 * limit stopped asks to be staged again: an operator's Stop was a person's
 * decision, and a production build continues nothing (it builds every page
 * again when a person runs it).
 */
function stoppedAnswer(
  env: string,
  kind: GracefulStopKind,
  message: string,
): { readonly message: string; readonly nextAction?: { tool: string; reason: string } } {
  if (env !== "staging")
    return {
      message: `${message}. Nothing was published: a production build that stops leaves the live site as it is, and the next one builds every page again.`,
    };
  if (kind === "operator")
    return {
      message: `${message}. Stopped by the operator; what it built is kept, and the next Stage continues from it.`,
    };
  return {
    message: `${message}. It reached the longest a build may run here; what it built is kept, and the next Stage continues from it.`,
    nextAction: {
      tool: "stage_changes",
      reason:
        "Stage again: the next Stage continues this build from the pages it built, it does not start over.",
    },
  };
}

/** The body of deploy.trigger (see the module comment). */
async function runTrigger(
  ctx: ExecutionContext,
  input: z.infer<typeof triggerInput>,
  steps: OperationSteps,
): Promise<Result<TriggerOutput, QueryError>> {
  const { registry, adapter } = steps;
  const runId = input.runId ?? randomUUID();
  const ttlMs = DEPLOY_RUN_LEASE_TTL_MS;
  // #1008 — the plugin gate decides on what runs here; reconciled first,
  // outside any transaction (plugin-problems.ts).
  const unreconciled = await reconcilePluginsForBuild();
  if (unreconciled !== null) {
    return err({ kind: "HandlerError", operation: "deploy.trigger", message: unreconciled });
  }
  const started = await execute(registry, adapter, ctx, "deploy.start_trigger", {
    ...input,
    runId,
    leaseTtlMs: ttlMs,
  });
  if (!started.ok) return err(started.error);
  // Started after the run's started_at was read (in deploy.start_trigger),
  // so `finished_at - started_at` always covers the timed steps (#1003).
  // #1271 — each step also records the admin's peak RSS while it ran.
  const timer = PhaseTimer.withMemory();
  const plan = started.value as StartPlan;
  // #1873 — the whole Stage per step: what ran before the run (the merge,
  // as `stage.*`), then deploy.start_trigger's checks (`start`, inside the
  // run's span), then the build's own steps.
  timer.record([
    // They ran before the run started, so they lie outside its
    // `started_at`…`finished_at`; carried out of band, never an input.
    ...stagePhasesOfThisBuild().map((p) => ({ ...p, phase: `stage.${p.phase}` })),
    ...plan.phases,
  ]);
  const sys = systemContextOf(ctx);
  const runKind = plan.target.env === "staging" ? "stage" : "build";
  const provider = process.env.CAELO_PROVIDER;
  const repoRoot = resolveOutputRoot(input.repoRoot);
  const target: DeployTarget = {
    ...plan.target,
    // v0.2.78 — on Cloud Run the row's out_dir resolves to a read-only
    // path; builds go to /tmp/caelo-builds/<env> and are uploaded at once.
    outDir: effectiveOutDir(provider, plan.target.env, plan.target.outDir),
  };
  // Where the generator writes this run's build (generate.ts).
  const buildDir = buildDirOf(repoRoot, target.outDir, runId);

  const heartbeat = new DeployRunHeartbeat(async (): Promise<DeployRunBeat> => {
    const r = await execute(registry, adapter, sys, "deploy.renew_run_lease", { runId, ttlMs });
    if (!r.ok) throw new Error(describeError(r.error));
    return r.value as DeployRunBeat;
  }, DEPLOY_RUN_HEARTBEAT_MS);
  const stop = steps.signal ? AbortSignal.any([steps.signal, heartbeat.lost]) : heartbeat.lost;
  let publisher: StaticPublisher | null = null;
  /** #1271 — the provider upload the generator streams the build into. */
  let upload: BuildUpload | null = null;

  /** Record the failure (releasing every lease) and answer with `reply`. */
  /**
   * Epic #1872 — the retirement of earlier Stages' provider leftovers,
   * started beside this Stage's build (retireSupersededStages); awaited
   * before the request answers, whatever the outcome.
   */
  let retiring: Promise<void> | null = null;

  const fail = async (
    stored: string,
    reply: string = stored,
    refusal = false,
    /** Review of #1883 — a clean stop: its content-feed deliveries wait for the Stage that continues it. */
    opts: { readonly stopped?: boolean } = {},
  ): Promise<Result<TriggerOutput, QueryError>> => {
    // Never fails (it logs): waited for so it does not outlive the request.
    await retiring;
    // A given-up upload serves nothing (no-op once publishStaging finished
    // it). #1877 — given up BEFORE the run records its failure, which
    // releases the staging publication lease: abort waits for the slot
    // writes still in flight, and the next Stage refills the same slot.
    await upload?.abort();
    const r = await execute(registry, adapter, sys, "deploy.fail_run", {
      runId,
      message: stored,
      phaseTimings: timer.phases(),
    });
    // Unrecorded, the run's lease lapses and the next run marks it failed.
    if (!r.ok) console.error("[deploy] could not record the failed run", { runId, error: r.error });
    // #1647 — a failed Stage delivered no page output: its pages go again next time.
    if (plan.target.env === "staging")
      await afterFailedStage({ adapter, registry }, sys, runId, { stopped: opts.stopped === true });
    logRunTimings(runKind, runId, timer, { status: "failed" }, { message: stored, refusal });
    return err({
      kind: "HandlerError",
      operation: "deploy.trigger",
      message: reply,
      ...(refusal ? { refusal: true as const } : {}),
    });
  };

  try {
    // #1330 — a Stage changes which build staging serves: it takes the
    // staging publish slot before its upload opens, because the upload
    // fills the staging slot staging does NOT serve, and two Stages filling
    // the same slot at once would mix their files. The served location is
    // read with the lease held; nobody changes it until this run releases it.
    let servedStagingLocation: string | null = null;
    /** #1878 — why a Stage builds every page although nobody asked (null: it plans). */
    let recordForce: string | null = null;
    /** Review of #1927 — the Stage plans from changed keys up to its own drain. */
    let keysThrough: string | null = null;
    /** #1877 — the Stage holds the lease of the slot it fills (gcp). */
    let slotPinned = false;
    /** #1926 — a Stage's link check, after its drain (null: the start's, an Owner's production build). */
    let stageLinks: { readonly warnings: string[]; readonly notice: LinkNotice | null } | null =
      null;
    /**
     * Epic #1872 — this Stage builds on the pipeline (no plugin is active):
     * its link check is made while it renders, not before it.
     */
    let onPipeline = false;
    if (plan.target.env === "staging") {
      const slot = await acquireLeaseStep<{
        acquired: boolean;
        heldByRunId: string | null;
        servedLocation: string | null;
      }>(steps, sys, {
        op: "deploy.acquire_staging_publication",
        runId,
        ttlMs,
        stop,
        waitMs: STAGING_PUBLICATION_WAIT_MS,
        what: "staging publish slot",
        busyMessage: (heldBy) =>
          `${heldBy ? `another Stage (build ${heldBy})` : "another Stage"} kept publishing the staging site for ${Math.round(STAGING_PUBLICATION_WAIT_MS / 60_000)} minutes, so this build was not started. Stage again once it finished (Settings → Deployments shows it).`,
      });
      timer.lap("lock-wait");
      if (!slot.ok) return await fail(slot.message);
      heartbeat.expectPublication(true);
      servedStagingLocation = slot.value.servedLocation;
      // #1878 — with the staging publication held, everything that changed
      // up to now goes into the Stage's changed keys before the build plans.
      ({ force: recordForce, mark: keysThrough } = await drainForStage(steps, sys, plan.target.id));
      timer.lap("record-drain");
      onPipeline = await stageBuildsOnPipeline(adapter, sys, plan.target);
    }
    if (plan.target.env === "staging" && !onPipeline) {
      // #1926 — the links of the main line the build renders, from the
      // records of the pages a change reached; Publish live refuses what the
      // run records under its policy.
      const links = await execute(registry, adapter, sys, "links.stage_references", {
        targetId: plan.target.id,
        runId,
        keysThrough,
        force: input.rebuildAll ? `it was asked for: ${input.rebuildAll.reason}` : recordForce,
      });
      timer.lap("references");
      if (!links.ok)
        return await fail(
          `Blocked, links: ${describeError(links.error)}`,
          describeError(links.error),
          true,
        );
      const checked = links.value as { warnings: string[]; notice: LinkNotice | null };
      stageLinks = { warnings: checked.warnings, notice: checked.notice };
    }
    // The active theme's raster favicon ships as its 64 px rendition
    // (ops/media_favicon.ts). One bound before that rule has none: create
    // it from the stored original now, so an upgraded install needs no
    // manual step. A failure (original missing / undecodable) fails the
    // build loudly.
    const fav = await execute(registry, adapter, ctx, "themes.ensure_favicon_rendition", {});
    if (!fav.ok) {
      timer.lap("prepare");
      const message =
        fav.error.kind === "HandlerError" ? fav.error.message : JSON.stringify(fav.error);
      return await fail(`Blocked, favicon: ${message}`, message);
    }
    // #1271 — the build names media by their stored digests and never
    // reads them. Rows still without digests (written before migration
    // 0452, or by the previous release during an upgrade) get them now,
    // the same way the favicon rendition is made above.
    const digested = await digestUndigestedMedia(registry, adapter, sys);
    if (digested !== null) {
      timer.lap("prepare");
      return await fail(`Blocked, media digests: ${digested}`, digested);
    }
    // Loaded before the build: the publisher decides whether the build is
    // mirrored into `current/` (#1003 — only a serving layer that reads it
    // needs the copy) and whether builds stay on disk (#1211).
    try {
      publisher = await loadStaticPublisher(provider);
    } catch (e) {
      timer.lap("prepare");
      return await fail(`publish failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Epic #1872 — earlier Stages' leftovers go beside this build, under the
    // staging publication lease it holds (retireSupersededStages says why).
    if (plan.target.env === "staging" && publisher.retireStagedBuilds) {
      retiring = retireSupersededStages({ adapter, registry }, sys, publisher, {
        runId,
        targetId: plan.target.id,
      });
    }
    // #1877 — where a Publish live copies out of the staging slots (gcp) or
    // reads from them (gcp-firebase, epic #1872),
    // the Stage pins the slot it fills: it waits only for a Publish live
    // copying that very slot, never for one copying the slot staging serves.
    if (publisher.promoteReadsStagingSlot && plan.target.env === "staging") {
      const fills = nextStagingSlot(servedStagingLocation);
      timer.lap("prepare");
      /** Epic #1872 — why it waits, as its status said it (null: a Publish live, as before). */
      let waitedFor: string | null = null;
      const pin = await acquireLeaseStep(steps, sys, {
        op: "deploy.acquire_staging_slot",
        runId,
        ttlMs,
        stop,
        slot: fills,
        waitMs: STAGING_PUBLICATION_WAIT_MS,
        what: `staging slot ${fills}`,
        busyMessage: (heldBy) =>
          waitedFor !== null && heldBy !== null && waitedFor.includes(heldBy)
            ? `${waitedFor.replace(/; this Stage starts.*$/, "")} for ${Math.round(STAGING_PUBLICATION_WAIT_MS / 60_000)} minutes, so this build was not started. Stage again (Settings → Deployments shows that Stage).`
            : `${heldBy ? `a Publish live (run ${heldBy})` : "a Publish live"} kept copying the staged build out of staging slot ${fills}, which this Stage would refill, for ${Math.round(STAGING_PUBLICATION_WAIT_MS / 60_000)} minutes, so this build was not started. Stage again once it finished (Settings → Deployments shows it).`,
        // Epic #1872 — the slot this Stage fills may be held by the Stage
        // before, still levelling it (levelIdleSlot): the status says so.
        onWait: async (heldBy) => {
          const noted = await execute(registry, adapter, sys, "deploy.note_stage_wait", {
            runId,
            heldByRunId: heldBy,
            slot: fills,
          });
          if (noted.ok)
            waitedFor = (noted.value as { waitingFor: string | null }).waitingFor ?? waitedFor;
        },
      });
      timer.lap("slot-wait");
      if (!pin.ok) return await fail(pin.message);
      heartbeat.expectSlotPin(true);
      slotPinned = true;
    }
    // #1271 — an uploading publisher takes the build file by file while it
    // is written, so it never lands on this container's disk (memory on
    // Cloud Run). Epic #1872 — a pipeline Stage opens it beside the site's
    // read and its plan (deferred-upload.ts): the plan is the first to need
    // it. The open starts here, after the staging leases, as before.
    if (publisher.openBuildUpload && onPipeline) {
      upload = new DeferredBuildUpload(
        publisher.openBuildUpload({ runId, target, servedStagingLocation }).catch((e: unknown) => {
          throw new Error(`publish failed: ${e instanceof Error ? e.message : String(e)}`);
        }),
      );
    } else {
      try {
        upload = publisher.openBuildUpload
          ? await publisher.openBuildUpload({ runId, target, servedStagingLocation })
          : null;
      } catch (e) {
        timer.lap("prepare");
        return await fail(`publish failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    timer.lap("prepare");

    // #1878 — a Stage plans from its build record and writes it anew.
    let pluginReads = new PluginRenderReads();
    const builder = publisher;
    const generate = (force: string | null): Promise<StagePipelineOutcome> =>
      onPipeline
        ? runStagePipeline(registry, adapter, ctx, {
            runId,
            target,
            repoRoot,
            publishAt: plan.publishAt,
            syncCurrent: mirrorsIntoCurrent(builder, target),
            retainBuilds: retainedBuildsFor(builder),
            mediaDelivery: mediaDeliveryFor(builder),
            ...(upload ? { upload } : {}),
            signal: stop,
            record: { targetId: plan.target.id, force, keysThrough },
          })
        : generateWithSubprocess(force);
    const generateWithSubprocess = (force: string | null) =>
      runGenerator(registry, adapter, ctx, {
        cliPath: resolveGeneratorCli(),
        runId,
        target,
        repoRoot,
        publishAt: plan.publishAt,
        syncCurrent: mirrorsIntoCurrent(builder, target),
        retainBuilds: retainedBuildsFor(builder),
        mediaDelivery: mediaDeliveryFor(builder),
        ...(upload ? { upload } : {}),
        signal: stop,
        killSignal: heartbeat.lost,
        ...(plan.target.env === "staging"
          ? { record: { targetId: plan.target.id, force, pluginReads, keysThrough } }
          : {}),
      });
    let subprocess = await generate(
      input.rebuildAll ? `it was asked for: ${input.rebuildAll.reason}` : recordForce,
    );
    // #1881 — the sample check found kept pages that do not build as their
    // record says: the planner missed a read. Filed as a Caelo bug, and the
    // same Stage builds every page (the build stopped before it kept a file).
    // Review of #1927 — a record this Caelo cannot read takes the same path
    // under a cause of its own.
    if (!subprocess.ok && (subprocess.sampleMismatch || subprocess.recordUnreadable)) {
      const mismatch = subprocess.sampleMismatch ?? [];
      const unreadable = subprocess.recordUnreadable ?? null;
      timer.lap("generator");
      let cause: string;
      if (unreadable !== null) {
        cause = `the build record of page ${unreadable.pageId} could not be read; a Caelo bug, filed`;
        await reportRenderFault(
          steps,
          sys,
          {
            title: "A Stage could not read the build record it planned from",
            expected:
              "A kept page's record entries are what this Caelo writes: the site key names the release and its render code, so a record another Caelo wrote is never kept from.",
          },
          subprocess.message,
        );
      } else {
        // Review of #1927 — a change that landed while the Stage built (a
        // chat merged in the meantime) also makes a kept page differ: the
        // build read it, the record did not. A bug is filed only for the
        // pages none of whose own reads changed since the Stage's drain.
        const explained = await explainedByLaterChanges(
          steps,
          sys,
          plan.target.id,
          keysThrough,
          mismatch.map((m) => m.pageId),
          // The pipeline hands over what each sampled page read.
          "sampleReads" in subprocess ? subprocess.sampleReads : undefined,
        );
        const missed = mismatch.filter((m) => !explained.has(m.pageId));
        if (missed.length > 0)
          await reportRenderFault(
            steps,
            sys,
            {
              title: "A Stage's sample check found kept pages that differ from the build record",
              expected:
                "A page the Stage planner keeps builds to exactly the files and site-file entries its build record holds.",
            },
            `${subprocess.message}\n${missed.map((m) => `${m.path} (page ${m.pageId}): ${m.differs.join(", ")}`).join("\n")}${
              missed.length < mismatch.length
                ? `\n(${mismatch.length - missed.length} more differed after a change since the Stage's drain reached them)`
                : ""
            }`,
          );
        cause =
          missed.length === 0
            ? `a change landed while the Stage built, and ${mismatch.length} kept page(s) built differently from the build record`
            : `the sample check built ${missed.length} kept page(s) differently from the build record (${missed
                .slice(0, 3)
                .map((m) => m.path || m.pageId)
                .join(", ")}); a Caelo bug, filed`;
      }
      await upload?.abort();
      upload = null;
      await afterFailedStage({ adapter, registry }, sys, runId);
      forgetFeedStageRun(runId);
      const discarded = await execute(registry, adapter, sys, "stage_build.discard_run", { runId });
      if (!discarded.ok)
        return await fail(`the build record could not be reset: ${describeError(discarded.error)}`);
      await rm(resolve(repoRoot, target.outDir, "builds", runId), { recursive: true, force: true });
      try {
        upload = publisher.openBuildUpload
          ? await publisher.openBuildUpload({ runId, target, servedStagingLocation })
          : null;
      } catch (e) {
        return await fail(`publish failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      pluginReads = new PluginRenderReads();
      subprocess = await generate(cause);
    }
    if (subprocess.ok) timer.include("generator", subprocess.result.phases);
    timer.lap("generator");
    if (!subprocess.ok && subprocess.missingSeo) {
      // #1882 — the Stage's SEO fill-once gate, by reach: as the start gate words it.
      const missingSeo = describeMissingMetaDescriptions(subprocess.missingSeo) as string;
      return await fail(`Blocked, missing SEO: ${missingSeo}`, missingSeo, true);
    }
    if (!subprocess.ok) {
      // #1240 — a render failure carries its structure: it reaches a person
      // in their words, and a link among them is a Caelo fault.
      if (subprocess.renderFailures && subprocess.renderFailures.length > 0) {
        const text = describeRenderFailures(subprocess.renderFailures);
        if (text.caeloFault) await reportRenderFault(steps, sys, text.caeloFault, text.ai);
        await fail(subprocess.message, text.operator);
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: text.operator,
          // #1718 — the tool the failures need, not always the link check.
          nextAction: text.nextAction,
        });
      }
      // #1883 — stopped between two chunks (its request's limit, or a
      // Stop): what it built is kept, and the next Stage continues it.
      if (subprocess.stopped) {
        const answer = stoppedAnswer(plan.target.env, subprocess.stopped.kind, subprocess.message);
        await fail(answer.message, answer.message, false, { stopped: true });
        return err({
          kind: "HandlerError",
          operation: "deploy.trigger",
          message: answer.message,
          ...(answer.nextAction ? { nextAction: answer.nextAction } : {}),
        });
      }
      const tail = subprocess.stderr ? `\n${subprocess.stderr.slice(-500)}` : "";
      // v0.2.77 — the stderr tail rides in the error so the operator's
      // toast carries the real reason, not just "exited 1".
      const stderrTail = subprocess.stderr ? ` — ${subprocess.stderr.slice(-300).trim()}` : "";
      return await fail(
        subprocess.message + tail,
        `generator failed: ${subprocess.message}${stderrTail}`,
        subprocess.refusal === true,
      );
    }
    const built = subprocess.result;
    // Epic #1872 — the pipeline checked the links while it rendered: its
    // warnings are the Stage's, and its run holds the check for the audit.
    if (onPipeline) stageLinks = { warnings: [...(subprocess.linkWarnings ?? [])], notice: null };
    const pipelineRecord = subprocess.pipelineRecord ?? null;
    // #1240 — the build is the truth about its own files: Publish live
    // refuses what it rendered, and a link the check missed is a Caelo bug.
    // #1604 — a Stage's build reports the content it could not render
    // instead of stopping; the run records it and Publish live refuses it.
    const renderReport =
      plan.target.env === "staging"
        ? stagedRenderReport(built.renderFailures, built.renderFailureCount)
        : null;
    const checkedNotice = stageLinks ? stageLinks.notice : plan.linkNotice;
    const missedLinks = linksTheCheckMissed(checkedNotice, built.crossVariantLinks);
    const linkNotice = withBuiltLinks(checkedNotice, missedLinks);
    if (missedLinks.length > 0) {
      await reportGateDisagreement(
        steps,
        sys,
        `The staging build rendered links the reference check did not report: ${JSON.stringify(missedLinks.slice(0, 10))}`,
      );
    }
    // #1211 — a build the generator mirrored into `current/` (self-hosted
    // production, or staging without a staging gateway) is served already:
    // the generator could not be stopped while it mirrored. A stop from here
    // on cannot unpublish it, so the run is recorded instead of reported as
    // "nothing was published".
    const servedByGenerator = mirrorsIntoCurrent(publisher, target);

    if (stop.aborted && !servedByGenerator) return await fail(abortMessage(stop));

    // v0.2.78 — hand off to the per-provider StaticPublisher. Self-hosted
    // is a no-op (the generator already synced into current/); cloud
    // uploads to the staging bucket / preview channel.
    let publishSummary: Record<string, unknown>;
    try {
      const opened = upload instanceof DeferredBuildUpload ? await upload.opened() : upload;
      const { phases: publishPhases, ...summary } = await publisher.publishStaging({
        buildDir: built.buildDir,
        runId,
        target,
        servedStagingLocation,
        ...(opened ? { upload: opened } : {}),
        ...(subprocess.files ? { files: subprocess.files } : {}),
      });
      publishSummary = summary as Record<string, unknown>;
      timer.include("publish", publishPhases ?? []);
      timer.lap("publish");
    } catch (e) {
      timer.lap("publish");
      const message = `publish failed: ${e instanceof Error ? e.message : String(e)}`;
      return await fail(message);
    }

    // Migration run #9 R10 (issue #262) — a self-hosted staging deploy only
    // counts as succeeded when the staging serving layer actually serves
    // THIS build (verified through the operator's Preview URL). Cloud
    // publishers surface their own previewUrl; test harnesses without a
    // serving layer opt out via CAELO_SKIP_STAGING_SERVE_CHECK.
    const isSelfHosted = !provider || provider === "self-hosted";
    if (
      isSelfHosted &&
      plan.target.env === "staging" &&
      process.env.CAELO_SKIP_STAGING_SERVE_CHECK !== "1"
    ) {
      const stagingBaseUrl = process.env.CAELO_STAGING_BASE_URL ?? "http://localhost:8081";
      const gatewayUrl = process.env[STAGING_GATEWAY_URL_ENV];
      const location = publishSummary.stagingLocation;
      // #1330 — an install asks its staging gateway (through the gate, with a
      // per-run check token); a development checkout its local staging port.
      const check =
        gatewayUrl && typeof location === "string"
          ? await verifyStagingGatewayServes({
              gatewayUrl,
              location,
              runId,
              gateSecret: stagingGateSecret(),
            })
          : await verifyStagedBuildServed({ stagingBaseUrl, runId });
      timer.lap("verify-served");
      if (!check.served) {
        const outputRoot = resolve(repoRoot, target.outDir);
        return await fail(
          `staging build verification failed: ${check.reason}. ` +
            `This build was written to ${outputRoot} — if the serving layer (e.g. the dev-compose caddy-staging container) mounts a different directory, ` +
            "set CAELO_OUTPUT_ROOT to the directory the serving layer mounts (dev compose: <checkout>/apps/admin) and re-run the Stage.",
        );
      }
    }

    // The last point a stop is honoured: from here on the run is recorded.
    if (stop.aborted && !servedByGenerator) return await fail(abortMessage(stop));

    // #1550 — a production build ships the Staged redirect changes of its
    // click whose target it serves; production serves its files now. A
    // plan that cannot be made leaves them Staged (the build is live
    // already): the next Publish live takes them.
    let redirectChanges: { id: string; revision: number }[] = [];
    let redirectFingerprint: string | null = null;
    let redirectNote: string | null = null;
    if (plan.target.env === "production" && plan.redirectChanges.length > 0) {
      const planned = await execute(registry, adapter, sys, "redirects.release_plan", {
        changes: plan.redirectChanges,
        against: "live",
        // The target this build went live on: another production target
        // serves other files.
        productionTarget: plan.target.name,
        ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
      });
      if (!planned.ok) {
        redirectNote = `The Staged redirect changes stay Staged: ${describeError(planned.error)}`;
      } else {
        const p = planned.value as RedirectReleasePlan;
        if (p.problem !== null)
          redirectNote = `The Staged redirect changes stay Staged: ${p.problem}`;
        redirectChanges = p.goingLive.map((c) => ({ id: c.id, revision: c.revision }));
        redirectFingerprint = p.liveFingerprint;
      }
      if (redirectNote !== null)
        console.error("[deploy] production build", { runId, redirectNote });
    }

    // #1843 / #1648 — the content feed's deliveries count now, and the run's
    // collections get their releases (the index job builds the changed ones).
    // Inside the build lease, before finish_trigger releases it: the next
    // Stage's build compares against the observations this one commits, so
    // it must not start before they are recorded. And before the audit: a
    // plugin's audit rule reads this Stage's index state.
    if (plan.target.env === "staging") {
      const note = await afterStageBuild(
        { adapter, registry },
        sys,
        runId,
        built.pageOutput?.failed ?? [],
        (built.pageOutput?.waiting ?? []).map((w) => w.pluginId),
      );
      if (note !== null) console.error("[deploy] Stage collections", { runId, note });
    }

    timer.lap("finish");
    // Epic #1872 — the slot this Stage did not fill is levelled with its
    // build once it is recorded (levelIdleSlot), on a publisher whose
    // Stages fill slots.
    const levelSlot =
      slotPinned && publisher.levelStagingSlot && plan.target.env === "staging"
        ? { slot: otherStagingSlot(nextStagingSlot(servedStagingLocation)), ttlMs }
        : null;
    const finished = await execute(registry, adapter, ctx, "deploy.finish_trigger", {
      runId,
      targetId: plan.target.id,
      env: plan.target.env,
      levelSlot,
      pageCount: built.pageCount,
      fileCount: built.fileCount,
      publishSummary,
      buildOrigin: plan.buildOrigin,
      slotPinned,
      stagingLocation:
        typeof publishSummary.stagingLocation === "string" ? publishSummary.stagingLocation : null,
      override: plan.override,
      phaseTimings: timer.phases(),
      qualityAudit:
        plan.target.env === "staging" ? (input.qualityAudit ?? OUTSIDE_CHAT_AUDIT) : null,
      securityHeaders: built.securityHeaders,
      robotsRules: built.robotsRules,
      linkNotice,
      renderReport,
      redirectChanges,
      redirectLiveFingerprint: redirectFingerprint,
      searchFeed: built.searchFeed,
      record: built.record,
      pipelineRecord,
      pluginReads: pluginReads.toJSON(),
    });
    if (!finished.ok) return await fail(describeError(finished.error));
    // Epic #1872 — what the committed generation superseded is collected
    // now, off the Stage's path; a collection cut short is finished by the
    // next Stage before it writes.
    if (pipelineRecord !== null) {
      await collectPipelineRecord(
        {
          inTx: (holder, fn) => adapter.withAdminTransaction(sys, fn, { holder }),
          store: pipelineKeptStore(repoRoot, target),
        },
        runId,
        pipelineRecord,
      ).catch((e: unknown) => {
        console.error("[deploy] the pipeline's superseded record rows were not all collected", {
          runId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }
    // Epic #1872 — what earlier Stages left with the provider that nothing
    // reads any more (Firebase: their Hosting versions) was retired beside
    // this build since its start; the request waits for that here, so it
    // never runs on after the answer (no CPU then).
    if (retiring !== null) {
      await retiring;
      timer.lap("retire-staged");
    }
    // Epic #1872 — the other staging slot is brought level with this build,
    // so the next Stage carries nothing over (levelIdleSlot). In a build
    // carrier's request it runs after the order's outcome is recorded (the
    // person waiting is answered first); elsewhere this request waits.
    if (
      levelSlot !== null &&
      (finished.value as { levelling: boolean }).levelling &&
      typeof publishSummary.stagingLocation === "string"
    ) {
      // The run is recorded: its heartbeat has nothing left to keep, and a
      // beat now would read the finished run as lost. The tail renews the
      // one lease it holds itself.
      await heartbeat.stop();
      const inline = startSlotTail(
        runId,
        levelIdleSlot({ adapter, registry }, sys, publisher, {
          runId,
          slot: levelSlot.slot,
          ttlMs,
          servedLocation: publishSummary.stagingLocation,
        }),
      );
      if (inline !== null) {
        await inline;
        timer.lap("level-slot");
      }
    }
    const heldBack = (finished.value as { redirectsHeldBack: string | null }).redirectsHeldBack;
    if (heldBack !== null) {
      redirectNote ??= `The Staged redirect changes stay Staged: ${heldBack}; the next Publish live plans them again.`;
    }
    // #1646 — plugins' `stage` batches run on what this Stage published.
    if (plan.target.env === "staging") await enqueueStageBatches({ adapter, registry }, runId);
    // #1359 — the audit row committed with the run; start its job now,
    // inside this request, instead of waiting for the next tick.
    const queuedAuditRunId = (finished.value as { queuedAuditRunId: string | null })
      .queuedAuditRunId;
    if (queuedAuditRunId) await startQualityAuditJob({ adapter, registry }, queuedAuditRunId);
    // The run is recorded; now put the live redirects on the build
    // production serves, in a transaction of its own. A failure is recorded
    // and retried by the redirect-sync worker (the target stays behind).
    // #1550 — staging needs no push: its gateway serves the staging view.
    if (plan.target.env === "production") {
      const synced = await execute(registry, adapter, sys, "redirects.sync_provider", {
        trigger: "build",
        targetIds: [plan.target.id],
        ...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
      });
      if (!synced.ok) {
        console.error("[deploy] redirects not synced after the build; retried automatically", {
          runId,
          error: describeError(synced.error),
        });
      }
      // The build is live: tell the WebSub hub and IndexNow, inside this
      // request (docs/dev/search-engine-feed.md); the tick retries.
      await sendSearchNotificationsAfterPublish({ adapter, registry, runId });
    }
    logRunTimings(runKind, runId, timer, {
      status: "succeeded",
      pageCount: built.pageCount,
      fileCount: built.fileCount,
      generatorPeakRssMb: built.peakRssMb,
    });

    // #650 / #1330 — staging is shown by its own host, behind the gate.
    const previewUrl = (finished.value as { stagingUrl: string | null }).stagingUrl ?? undefined;
    return ok({
      runId,
      targetName: plan.target.name,
      pageCount: built.pageCount,
      fileCount: built.fileCount,
      durationMs: built.durationMs,
      phases: timer.phases(),
      buildId: runId,
      ...(previewUrl ? { previewUrl } : {}),
      draftPages: (finished.value as { draftPages: z.infer<typeof draftPagesSummary> }).draftPages,
      unpublishedLinkTargets: built.unpublishedLinkTargets,
      linkWarnings: stageLinks ? stageLinks.warnings : plan.linkWarnings,
      linkNotice,
      truncatedLists: built.truncatedLists,
      renderReport,
      pluginProblems: plan.pluginProblems,
      ...(redirectNote !== null ? { redirectsNote: redirectNote } : {}),
      buildPlan: built.record?.plan ?? pipelineRecord?.plan ?? null,
    });
  } catch (e) {
    // A throw past the steps above is a bug; the run still ends failed and
    // releases its leases instead of waiting for them to lapse.
    timer.lap("failed-step");
    return await fail(
      `the build stopped on an unexpected error: ${e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    // #1843 review (X8) — the content feed's state of this Stage, whatever
    // ended it: a build that failed or was stopped never reached its end.
    if (plan.target.env === "staging") forgetFeedStageRun(runId);
    await heartbeat.stop();
    timer.close();
    // #1211 — uploaded or failed: an uploading publisher keeps no build in
    // the container's /tmp (memory on Cloud Run). The parity fingerprint
    // above was taken first.
    if (publisher) await removeUploadedBuild(publisher, buildDir);
  }
}

export const triggerDeployOp = defineStepwiseOperation({
  name: "deploy.trigger",
  // Why site-wide: a build reads every page, module, list and asset of the site.
  readScope: "site",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: triggerInput,
  output: triggerOutput,
  stepwise: runTrigger,
});
