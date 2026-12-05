// SPDX-License-Identifier: MPL-2.0

/**
 * The Stage flow, for one chat or a selection of chats (issue #620 Part C —
 * the Open changes overview's "Stage all" / "Stage selected"; /edit's Stage
 * button is the one-chat case).
 *
 *   1. quality_audits.classify_stage per unit — BEFORE any merge: once the
 *      live rows hold the branch state, "did this module's code change"
 *      can no longer be told (#553). It returns the exact snapshot headers
 *      it classified.
 *   2. chat.merge_draft_to_main / chat.merge_to_main (deferConsume) per
 *      unit — merges EXACTLY the classified headers, so a change committed
 *      in between never reaches the build unaudited. When a classified
 *      header was undone or staged meanwhile the merge refuses ("Conflict:
 *      …") and that unit is classified and merged again.
 *   3. deploy.trigger(staging) ONCE — a full-site rebuild of the merged
 *      main state (one build for the whole selection, not one per chat).
 *      It queues the build's quality audit — one audit, with the chats'
 *      classifications combined — in the transaction that records the
 *      build as succeeded (#1319), so a staged build always has one.
 *   4. chat.finalize_draft_stage / chat.finalize_stage per unit — only
 *      after the build succeeded: marks exactly the merged headers staged
 *      and releases locks. A failed build consumes nothing, so every chat
 *      stays pending and Stage stays retryable (run #8 R6).
 *
 * A merge that fails midway leaves the chats merged before it in main but
 * unconsumed; a retry re-merges them (merge is idempotent) and then the
 * rest. Nothing reaches production here — Publish live is a separate,
 * human step behind the #553 quality gate.
 */

import { drainChangeConsumersNow } from "@caelo-cms/plugin-host";
import type { DatabaseAdapter, OperationRegistry, QueryError } from "@caelo-cms/query-api";
import { execute } from "@caelo-cms/query-api";
import { type ExecutionContext, PhaseTimer, type PhaseTiming } from "@caelo-cms/shared";
import { describeError } from "../ai/tools/_describe-error.js";
import type { DraftPagesSummary } from "../deploy/draft-pages.js";
import type { DeployPluginProblem } from "../deploy/plugin-problems.js";
import type { RenderReport } from "../deploy/render-failures.js";
import type { TruncatedListReport } from "../deploy/truncated-lists.js";
import type { UnpublishedLinkTarget } from "../deploy/unpublished-links.js";
import type { AffectedChat } from "../draft.js";
import type { LinkNotice } from "../links/link-notice.js";
import { STAGE_CHANGED_PREFIX } from "../ops/chat/publish.js";
import type { StagedBy } from "../quality/chat-feedback.js";
import type { BuildPlanSummary } from "./build-record.js";
import { mergeWithReferencesLeftToBuild } from "./references-checked-by-build.js";
import { buildWithStagePhases } from "./stage-phases-of-build.js";

/** Registry + adapter the flow executes ops through. */
export interface StageFlowDeps {
  readonly registry: OperationRegistry;
  readonly adapter: DatabaseAdapter;
}

/** How often a unit is classified again when its changes moved on mid-Stage. */
const MAX_STAGE_ATTEMPTS = 3;

/** `quality_audits.classify_stage` output, carried to the build's audit. */
export interface ChatStageClassification {
  readonly classification: {
    readonly auditNeeded: boolean;
    readonly reasons: readonly { rule: string; entityId: string | null; label: string }[];
    readonly skipped: readonly string[];
  };
  readonly touchedPageIds: readonly string[];
}

/** What one Stage did, per chat and for the shared build. */
export interface StagedChats {
  readonly runId: string;
  readonly targetName: string;
  readonly buildId: string;
  readonly pageCount: number;
  readonly fileCount: number;
  /** Provider-supplied preview URL (Firebase); absent elsewhere. */
  readonly previewUrl?: string;
  readonly mergedEntityCount: number;
  /** #724 — the reference check's warnings over what this build rendered. */
  readonly linkWarnings: readonly string[];
  /**
   * #1240 — links on published pages to pages without a version in that
   * language: staging renders them, Publish live refuses this Stage.
   */
  readonly linkNotice: LinkNotice | null;
  /**
   * #1604 — the content the build could not render: staging shows those
   * spots as the editor preview does, and Publish live refuses this Stage
   * until they are repaired. Null when it rendered everything.
   */
  readonly renderReport: RenderReport | null;
  /**
   * One entry per merge: the shared draft's selected chats together, each
   * isolated chat on its own.
   */
  readonly chats: readonly {
    readonly chatSessionIds: readonly string[];
    readonly entityCount: number;
  }[];
  /** Other chats whose draft changes rode along because they share an entity (issue #620). */
  readonly alsoIncludes: readonly AffectedChat[];
  /** #678 — main's draft pages, which the build does NOT contain. */
  readonly draftPages: DraftPagesSummary;
  /** #724 — links in the build to pages it does NOT contain (a Stage warning). */
  readonly unpublishedLinks: readonly UnpublishedLinkTarget[];
  /** #1257 — page lists cut at the query cap (a Stage warning). */
  readonly truncatedLists: readonly TruncatedListReport[];
  /**
   * #1008 — active plugins that were not running when the build ran: the
   * staging site lacks their output and Publish live refuses this Stage.
   */
  readonly pluginProblems: readonly DeployPluginProblem[];
  /**
   * Epic #1872 (#1881) — how the Stage was built: the pages its changes
   * reached (the rest kept from the last Stage), or why it built every page.
   */
  readonly buildPlan: BuildPlanSummary | null;
}

/** One merge of a Stage: the shared draft's chats, or one isolated chat. */
interface Unit {
  readonly draft: boolean;
  readonly chatSessionIds: readonly string[];
}

/** A Stage failure, with the step that failed and an operator-facing message. */
export interface StageFailure {
  readonly step: "select" | "classify" | "merge" | "deploy" | "finalize";
  readonly chatSessionId: string | null;
  readonly message: string;
  /** What the AI reads instead, when `message` leaves out its next step. */
  readonly aiMessage?: string;
  readonly error: QueryError;
}

/**
 * Combine per-chat classifications into the one the build's audit uses:
 * audited when any chat needs it, reasons and skips concatenated, touched
 * pages unioned (first-seen order, so each chat's own pages lead).
 */
export function combineStageClassifications(
  parts: readonly ChatStageClassification[],
): ChatStageClassification {
  const pages: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    for (const id of p.touchedPageIds) {
      if (!seen.has(id)) {
        seen.add(id);
        pages.push(id);
      }
    }
  }
  return {
    classification: {
      auditNeeded: parts.some((p) => p.classification.auditNeeded),
      reasons: parts.flatMap((p) => p.classification.reasons),
      skipped: [...new Set(parts.flatMap((p) => p.classification.skipped))],
    },
    touchedPageIds: pages,
  };
}

/**
 * The selection a Stage builds: every chat must be an open chat of the
 * caller, sorted into the shared draft's and the isolated ones. The Stage
 * flow's first step, and the check a carried Stage makes before it orders
 * its build (build-carrier/carry.ts), so a wrong chat is told at once.
 */
export async function selectStageChats(
  deps: StageFlowDeps,
  ctx: ExecutionContext,
  chatSessionIds: readonly string[],
): Promise<
  { ok: true; draftIds: string[]; isolatedIds: string[] } | { ok: false; error: StageFailure }
> {
  const draftIds: string[] = [];
  const isolatedIds: string[] = [];
  for (const chatSessionId of new Set(chatSessionIds)) {
    const r = await execute(deps.registry, deps.adapter, ctx, "chat.resolve_session", {
      chatSessionId,
    });
    const session = r.ok
      ? (
          r.value as {
            session: { publishedAt: string | null; archivedAt: string | null; branchKind: string };
          }
        ).session
      : null;
    if (!r.ok || !session || session.publishedAt !== null || session.archivedAt !== null) {
      return {
        ok: false,
        error: {
          step: "select",
          chatSessionId,
          message: `Chat ${chatSessionId} is not one of your open chats — only your own open chats can be staged; nothing was staged.`,
          error: r.ok
            ? { kind: "HandlerError", operation: "chat.resolve_session", message: "chat is closed" }
            : r.error,
        },
      };
    }
    (session.branchKind === "draft" ? draftIds : isolatedIds).push(chatSessionId);
  }
  return { ok: true, draftIds, isolatedIds };
}

/**
 * Stage the given chats together: verify, classify, merge each, build
 * staging once, finalize each, queue one audit. Every chat must be an open
 * chat of the caller; the selection is checked before anything merges.
 *
 * @returns the shared build plus per-chat merge counts, or the first failure.
 */
export async function stageChatSessions(
  deps: StageFlowDeps,
  ctx: ExecutionContext,
  chatSessionIds: readonly string[],
  options: {
    /**
     * Who started this Stage (#685; default: the operator). Anything but
     * "operator" is an AI's stage_changes (run with the operator's
     * context): the audit's fix request tells the AI who staged.
     */
    readonly stagedBy?: StagedBy;
    /**
     * #1211 — the id the build's deploy run gets, so a caller that stops
     * waiting before the build ends can still name it ("still running,
     * run X"). Default: deploy.trigger mints one.
     */
    readonly deployRunId?: string;
    /**
     * #1204 — the caller stopped the Stage (the operator's Stop). Checked
     * before the build; during the build it kills the generator, and the
     * run ends failed with every lease released, so the chat can Stage
     * again at once. Nothing merged is finalized: the chats stay pending.
     */
    readonly abortSignal?: AbortSignal;
    /**
     * #1881 — "Build everything again", with the reason a person or the AI
     * gave: every page is built and the build record written anew.
     */
    readonly rebuildAll?: { readonly reason: string };
  } = {},
): Promise<{ ok: true; value: StagedChats } | { ok: false; error: StageFailure }> {
  const { adapter, registry } = deps;
  // #1873 — CPU and memory per step: the merge's cost is mostly the
  // admin's own work, not the database's.
  const timer = new PhaseTimer(undefined, { memory: "boundaries" });
  const stagedBy = options.stagedBy ?? "operator";
  const ids = [...new Set(chatSessionIds)];
  if (ids.length === 0) {
    throw new Error("stageChatSessions: no chat selected — the caller must pass at least one");
  }

  // Verify the whole selection BEFORE any merge: a refusal halfway would
  // leave the chats merged before it in main but unconsumed.
  const selected = await selectStageChats(deps, ctx, ids);
  if (!selected.ok) return selected;
  const { draftIds, isolatedIds } = selected;
  timer.lap("select");
  // Issue #620 — the shared draft's chats are one unit (one selective
  // merge of exactly their changes); every isolated chat is its own unit.
  const units: Unit[] = [
    ...(draftIds.length > 0 ? [{ draft: true as const, chatSessionIds: draftIds }] : []),
    ...isolatedIds.map((id) => ({ draft: false as const, chatSessionIds: [id] })),
  ];

  type Classified = ChatStageClassification & { readonly headerIds: readonly string[] };
  const classify = async (
    unit: Unit,
  ): Promise<{ ok: true; value: Classified } | { ok: false; error: StageFailure }> => {
    const r = await execute(
      registry,
      adapter,
      ctx,
      "quality_audits.classify_stage",
      unit.draft
        ? { chatSessionIds: unit.chatSessionIds }
        : { chatSessionId: unit.chatSessionIds[0] },
    );
    if (!r.ok) {
      return {
        ok: false,
        error: {
          step: "classify",
          chatSessionId: unit.chatSessionIds[0] ?? null,
          message: `Could not check which quality audits this Stage needs — nothing was staged, try again: ${describeError(r.error)}`,
          error: r.error,
        },
      };
    }
    return { ok: true, value: r.value as Classified };
  };

  const classified: { unit: Unit; chatSessionId: string; value: Classified }[] = [];
  for (const unit of units) {
    const c = await classify(unit);
    if (!c.ok) return c;
    classified.push({ unit, chatSessionId: unit.chatSessionIds[0] ?? "", value: c.value });
  }
  timer.lap("classify");

  const merged: {
    unit: Unit;
    entityCount: number;
    mergedAt: string;
    mergedHeaderIds: string[];
    alsoIncludes: AffectedChat[];
  }[] = [];
  for (const entry of classified) {
    const { unit } = entry;
    let attempt = 1;
    for (;;) {
      // #1873 — deploy.trigger below checks the merged state's references.
      const r = await mergeWithReferencesLeftToBuild(() =>
        unit.draft
          ? execute(registry, adapter, ctx, "chat.merge_draft_to_main", {
              chatSessionIds: unit.chatSessionIds,
              deferConsume: true,
              headerIds: entry.value.headerIds,
            })
          : execute(registry, adapter, ctx, "chat.merge_to_main", {
              chatSessionId: unit.chatSessionIds[0],
              deferConsume: true,
              headerIds: entry.value.headerIds,
            }),
      );
      if (
        !r.ok &&
        r.error.kind === "HandlerError" &&
        r.error.message.startsWith(STAGE_CHANGED_PREFIX) &&
        attempt < MAX_STAGE_ATTEMPTS
      ) {
        // The unit's pending changes moved on between classification and
        // merge: classify the current set and merge exactly that.
        attempt += 1;
        const again = await classify(unit);
        if (!again.ok) return again;
        entry.value = again.value;
        continue;
      }
      if (!r.ok) {
        // issue #262 — stderr breadcrumb: the UI shows describeError()'s
        // stripped text; the full structured error only survives here.
        console.error("[stage] merge failed", {
          chatSessionIds: unit.chatSessionIds,
          error: r.error,
        });
        return {
          ok: false,
          error: {
            step: "merge",
            chatSessionId: unit.chatSessionIds[0] ?? null,
            message: `Merge to main failed: ${describeError(r.error)}`,
            error: r.error,
          },
        };
      }
      const v = r.value as {
        entityCount: number;
        mergedAt: string;
        mergedHeaderIds: string[];
        alsoIncludes?: AffectedChat[];
      };
      merged.push({ unit, ...v, alsoIncludes: v.alsoIncludes ?? [] });
      break;
    }
  }

  // A unit classified again because its changes moved on mid-Stage counts here.
  timer.lap("merge");
  // #1853 — the merge's changes are on the main line now: drain the change
  // consumers before the build, whatever tool calls hold their wake-ups on
  // this instance (the holds are per process, ai/consumer-hold.ts), so the
  // build and its audit read what the main-line consumers derive from
  // them (international-site's staleness marks: `chrome-translation-stale`).
  if (merged.some((m) => m.entityCount > 0)) {
    await drainChangeConsumersNow();
    timer.lap("consumers");
  }
  if (options.abortSignal?.aborted) {
    return {
      ok: false,
      error: {
        step: "deploy",
        chatSessionId: null,
        message:
          "The Stage was stopped before its build started; nothing was built and every chat keeps its changes pending. Stage again when ready.",
        error: { kind: "HandlerError", operation: "deploy.trigger", message: "stopped" },
      },
    };
  }
  // The audit's findings go to one chat: the first selected chat whose
  // changes need an audit (else the first chat) — its fix-round counter
  // (#553 2-round cap) is the one this build advances.
  const feedbackChat =
    classified.find((c) => c.value.classification.auditNeeded)?.chatSessionId ??
    classified[0]?.chatSessionId ??
    null;
  // #1211 — deploy.trigger holds no transaction while it builds; the
  // signal reaches its generator. #1873 — the run records the whole Stage,
  // its merge included (out of band: no caller can set them, #1875).
  const deployed = await buildWithStagePhases(timer.phases(), () =>
    execute(
      registry,
      adapter,
      ctx,
      "deploy.trigger",
      {
        targetName: "staging",
        ...(options.deployRunId ? { runId: options.deployRunId } : {}),
        ...(options.rebuildAll ? { rebuildAll: options.rebuildAll } : {}),
        qualityAudit:
          feedbackChat === null
            ? { chatSessionId: null, branch: null }
            : {
                chatSessionId: feedbackChat,
                branch: combineStageClassifications(classified.map((c) => c.value)),
                stagedBy,
              },
      },
      options.abortSignal ? { signal: options.abortSignal } : {},
    ),
  );
  if (deployed.ok) {
    // The run's list starts with this Stage's own steps (buildWithStagePhases above).
    const phases = (deployed.value as { phases: PhaseTiming[] }).phases;
    timer.include(
      "deploy",
      phases.filter((p) => !p.phase.startsWith("stage.")),
    );
  }
  timer.lap("deploy");
  if (!deployed.ok) {
    // issue #262 — run #7's "silent no-op": keep this breadcrumb so a Stage
    // failure is ALWAYS visible in stderr. finalize is deliberately NOT
    // called — every chat stays pending and Stage stays retryable.
    console.error("[stage] deploy.trigger failed", { chatSessionIds: ids, error: deployed.error });
    // #1240 — a refusal that names its next step for the AI keeps that step
    // out of what the operator reads.
    const { error } = deployed;
    const separated = error.kind === "HandlerError" && error.nextAction !== undefined;
    return {
      ok: false,
      error: {
        step: "deploy",
        chatSessionId: null,
        message: `Staging build failed: ${separated ? error.message : describeError(error)}`,
        ...(separated ? { aiMessage: describeError(error) } : {}),
        error,
      },
    };
  }

  for (const m of merged) {
    const r = m.unit.draft
      ? await execute(registry, adapter, ctx, "chat.finalize_draft_stage", {
          chatSessionIds: m.unit.chatSessionIds,
          stagedAt: m.mergedAt,
          headerIds: m.mergedHeaderIds,
        })
      : await execute(registry, adapter, ctx, "chat.finalize_stage", {
          chatSessionId: m.unit.chatSessionIds[0],
          stagedAt: m.mergedAt,
          headerIds: m.mergedHeaderIds,
        });
    if (!r.ok) {
      // The build shipped but the consumption markers didn't land; the
      // pending counters still show the changes. Retrying is safe (merge
      // is idempotent), so say that instead of claiming success.
      console.error("[stage] finalize failed", {
        chatSessionIds: m.unit.chatSessionIds,
        error: r.error,
      });
      return {
        ok: false,
        error: {
          step: "finalize",
          chatSessionId: m.unit.chatSessionIds[0] ?? null,
          message: `Staging deployed but the stage could not be finalized — stage again: ${describeError(r.error)}`,
          error: r.error,
        },
      };
    }
  }
  timer.lap("finalize");

  const summary = deployed.value as {
    runId: string;
    targetName: string;
    buildId: string;
    pageCount: number;
    fileCount: number;
    previewUrl?: string;
    draftPages: DraftPagesSummary;
    unpublishedLinkTargets: UnpublishedLinkTarget[];
    linkWarnings: string[];
    linkNotice: LinkNotice | null;
    truncatedLists: TruncatedListReport[];
    renderReport: RenderReport | null;
    pluginProblems: DeployPluginProblem[];
    buildPlan: BuildPlanSummary | null;
  };
  // The whole wait behind the Stage button, step by step; the deploy.*
  // breakdown is also stored on the run (deploy_runs.phase_timings).
  console.info(
    `[stage] staged ${summary.pageCount} pages in ${timer.totalMs()} ms`,
    JSON.stringify({
      runId: summary.runId,
      chats: ids.length,
      pageCount: summary.pageCount,
      fileCount: summary.fileCount,
      totalMs: timer.totalMs(),
      phases: timer.phases(),
    }),
  );

  return {
    ok: true,
    value: {
      runId: summary.runId,
      targetName: summary.targetName,
      buildId: summary.buildId,
      pageCount: summary.pageCount,
      fileCount: summary.fileCount,
      ...(summary.previewUrl ? { previewUrl: summary.previewUrl } : {}),
      mergedEntityCount: merged.reduce((n, m) => n + m.entityCount, 0),
      linkWarnings: summary.linkWarnings,
      linkNotice: summary.linkNotice,
      renderReport: summary.renderReport,
      chats: merged.map((m) => ({
        chatSessionIds: m.unit.chatSessionIds,
        entityCount: m.entityCount,
      })),
      alsoIncludes: merged.flatMap((m) => m.alsoIncludes),
      draftPages: summary.draftPages,
      unpublishedLinks: summary.unpublishedLinkTargets,
      truncatedLists: summary.truncatedLists,
      pluginProblems: summary.pluginProblems,
      buildPlan: summary.buildPlan,
    },
  };
}
