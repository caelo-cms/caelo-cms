// SPDX-License-Identifier: MPL-2.0

/**
 * Orchestrates a single user→AI turn:
 *   1. Persist the user message + chips.
 *   2. Build messages history + system prompt (chunked for prompt-cache).
 *   3. Run the tool loop (see `loop.ts`): stream provider → persist assistant
 *      text + tool_calls → dispatch tools → repeat while `stop_reason=tool_use`.
 *   4. Record one ai_calls row aggregating usage across the loop.
 *
 * P5.2: `abortSignal` propagates to the provider stream and every yield site;
 * tool dispatch is deduped by (chat_session_id, tool_call_id) so a runner
 * re-entry can't mutate the same module twice; `composeSystemPromptChunks`
 * returns ordered chunks the Anthropic adapter caches selectively.
 *
 * This file is the orchestration entry point of the `chat-runner/` split
 * (issue #15); per-concern logic lives in the sibling modules. The pre-split
 * `../chat-runner.ts` is now a thin re-export shim onto this module.
 */

import { execute } from "@caelo-cms/query-api";
import type { ChatSendMessageInput, ExecutionContext } from "@caelo-cms/shared";
import { longPromptRateMultiplier } from "@caelo-cms/shared";
import { chatPluginInvocation } from "../plugin-invocation.js";
import type { ChatMessageInput } from "../provider.js";
import { composeSystemPromptChunks } from "../system-prompt.js";
import { attachGatedExecute, attachPluginGatedExecute } from "../tools/gated-tools.js";
import {
  type AgentRunHandle,
  queryApiAgentRunStore,
  startAgentRun,
  stoppedByOperator,
} from "./agent-runs.js";
import { buildProviderHistory, createMediaAttachmentLoader } from "./attachments.js";
import {
  resolveCompactionRecentTokens,
  resolveCompactionTargetTokens,
  resolveCompactionThresholdTokens,
  resolveProactiveCompaction,
} from "./compaction.js";
import { lastNoteSignature, noteSignature } from "./context/page.js";
import { formatNewSkillsNotice, skillAvailabilityNote } from "./context/skills.js";
import { buildSystemContextBlocks } from "./context-blocks.js";
import { buildContextSplitEstimate } from "./context-split.js";
import {
  DEFAULT_INPUT_COST_PER_M,
  DEFAULT_OUTPUT_COST_PER_M,
  finalUsdCost,
  resolveMaxOutputTokensDefault,
} from "./limits.js";
import { ABSOLUTE_LOOP_CEILING, runToolLoop } from "./loop.js";
import { resolveModelCostPerMTok } from "./model-cost.js";
import {
  claimTurnApprovals,
  loadMemory,
  loadSession,
  markInterrupted,
  persistUserMessage,
  recordAiCall,
} from "./persistence.js";
import type { UsageAccumulator } from "./streaming.js";
import { buildToolCatalogue, resolveExcludedToolNames } from "./tool-catalogue.js";
import { TurnHeldWork } from "./turn-held-work.js";
import { defaultChatTurnSerializer, queryApiChatTurnLeaseStore } from "./turn-serializer.js";
import { chatTurnSpender, TurnSpend } from "./turn-spend.js";
import type { ChatRunnerOptions, ClientEvent } from "./types.js";

export { abortLocalAgentRuns, readAgentStopEpoch } from "./agent-runs.js";
// Public surface re-exports — the `../chat-runner.ts` shim does `export *`
// from here, so these keep the pre-split import paths working.
export type { ChatRunnerOptions, ClientEvent } from "./types.js";

/**
 * Run one turn of a chat — after any earlier turn of the same chat ended,
 * on this admin instance or another (turn-serializer.ts: two turns at once
 * interleave their rows and corrupt the history for good). A turn aborted
 * while it waited does nothing; one that waited too long reports why and
 * persists nothing.
 */
export async function* runChatTurn(
  options: ChatRunnerOptions,
  input: ChatSendMessageInput,
): AsyncIterable<ClientEvent> {
  // Issue #664 / #665 — a top-level turn (Live Edit, caelo_chat) is listed
  // in the chat's running agents from the moment it arrives, and the
  // operator's Stop reaches it through the run handle on any instance.
  // Subagent child turns are registered by their spawn handler instead.
  let run: AgentRunHandle | null = null;
  if (options.agentRunSource) {
    const started = await startAgentRun({
      store: queryApiAgentRunStore(options.registry, options.adapter, options.humanCtx),
      registration: {
        chatSessionId: input.chatSessionId,
        kind: "turn",
        source: options.agentRunSource,
        label:
          options.agentRunSource === "live_edit" ? "Live Edit AI" : "External agent (caelo_chat)",
        // Only the operator's own action lifts a Stop; auto-sent nudges and
        // external callers never do.
        operatorInitiated: options.operatorInitiated === true,
        // Issue #658 — a caelo_chat call resuming its own paused turn with the
        // operator's decision (checked against chat_turn_approvals).
        ...(input.resumeDecidedApprovals === true ? { resumesDecidedApprovals: true } : {}),
        ...(options.agentRunMcpAgent ? { mcpAgent: options.agentRunMcpAgent } : {}),
        ...(options.stopEpochAtArrival !== undefined
          ? { stopEpochAtArrival: options.stopEpochAtArrival }
          : {}),
      },
    });
    if (started.kind === "refused") {
      // A stopped chat refuses quietly (an auto nudge raced the Stop);
      // everything else is an error the sender has to act on.
      yield started.reason === "stopped"
        ? { kind: "warning", code: "chat-stopped", message: started.message }
        : { kind: "error", message: started.message };
      yield { kind: "done" };
      return;
    }
    if (started.kind === "failed") {
      console.error("[chat-runner] agent run not registered");
      yield { kind: "error", message: started.message };
      yield { kind: "done" };
      return;
    }
    run = started.handle;
  }
  // Epic #1872 — work the turn's tools hand on (a Stage's levelling) runs
  // beside the rest of the turn; the turn waits for it before its `done`.
  const held = new TurnHeldWork();
  try {
    const stopSignals = [options.abortSignal, run?.signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const outerSignal = stopSignals.length > 0 ? AbortSignal.any(stopSignals) : undefined;
    const serializer = options.turnSerializer ?? defaultChatTurnSerializer;
    const acquired = await serializer.acquire({
      chatSessionId: input.chatSessionId,
      store: queryApiChatTurnLeaseStore(options.registry, options.adapter, options.humanCtx),
      ...(outerSignal ? { abortSignal: outerSignal } : {}),
    });
    if (acquired.kind === "aborted") {
      if (stoppedByOperator(run?.signal)) {
        // A turn queued behind the one the operator stopped: dropped before
        // it persisted anything.
        yield {
          kind: "warning",
          code: "turn-dropped",
          message: "Not sent: the operator stopped the AI in this chat while this message waited.",
        };
      }
      yield { kind: "done" };
      return;
    }
    if (acquired.kind !== "held") {
      // A constant line on purpose: the acquire result flows from execute(),
      // which CodeQL's clear-text-logging query flags (docs/dev/codeql.md,
      // known false-positive class). The operator sees the reason in the chat.
      console.error("[chat-runner] turn not started");
      yield { kind: "error", message: acquired.message };
      yield { kind: "done" };
      return;
    }
    const { hold } = acquired;
    try {
      // Issue #665 — an external agent may have started working in the chat
      // while this turn waited for it: then it does not run either.
      // A transition that could not be recorded stops the turn too.
      const transition = run ? await run.markRunning() : ({ kind: "running" } as const);
      if (transition.kind !== "running") {
        if (transition.kind === "failed") console.error("[chat-runner] turn not marked running");
        yield { kind: "error", message: transition.message };
        yield { kind: "done" };
        return;
      }
      if (stoppedByOperator(run?.signal)) {
        // Stopped while it waited, and the Stop surfaced only as it got the
        // chat: still dropped before it persists anything.
        yield {
          kind: "warning",
          code: "turn-dropped",
          message: "Not sent: the operator stopped the AI in this chat while this message waited.",
        };
        yield { kind: "done" };
        return;
      }
      // A turn that lost its lease (lapsed and taken over by another turn)
      // stops like an aborted one instead of writing into the other turn.
      const abortSignal = outerSignal ? AbortSignal.any([outerSignal, hold.lost]) : hold.lost;
      // The stop persists the usual interrupted marker, so the operator sees
      // where the answer ended; turn-serializer.ts logs the lease loss.
      yield* held.beforeDone(
        runSerializedChatTurn(
          {
            ...options,
            abortSignal,
            holdUntilTurnEnds: held.hold,
            ...(run ? { agentRunId: run.runId } : {}),
          },
          input,
        ),
      );
    } finally {
      await hold.release();
    }
  } finally {
    await run?.finish();
    // A turn that ended without its `done` (aborted, failed) still waits.
    await held.settled();
  }
}

async function* runSerializedChatTurn(
  options: ChatRunnerOptions,
  input: ChatSendMessageInput,
): AsyncIterable<ClientEvent> {
  const { adapter, registry, provider, tools, aiCtx, humanCtx, abortSignal } = options;
  // Cost per MTok: explicit option wins, else the ACTIVE model's ai_pricing
  // row (same source `record_ai_call` bills from), else the Opus-tier
  // DEFAULT_* as a last resort. Without this the streamed `usage.cost`
  // fell back to the Opus-4.7 constants for EVERY model — a live
  // claude-sonnet-5 turn reported ~5× its real cost
  // (run-logs/token-efficiency-analysis.md). ai_pricing stores microcents
  // per 1K tokens → USD per MTok is `microcents / 100_000`.
  const modelRates = await resolveModelCostPerMTok(registry, adapter, humanCtx, provider);
  const inputCost =
    options.inputCostPerMTok ?? modelRates?.inputCostPerMTok ?? DEFAULT_INPUT_COST_PER_M;
  const outputCost =
    options.outputCostPerMTok ?? modelRates?.outputCostPerMTok ?? DEFAULT_OUTPUT_COST_PER_M;
  // The tool-loop bound shifted from a flat 25-iteration cap to a same-tool
  // runaway guard + the live budget gate (loop.ts). A legitimate migration
  // (homepage build + retries + follow-on work) routinely runs well past 25
  // VARIED iterations, and the old flat cap paused it silently on a "reply
  // continue" prompt. Now: varied work runs freely until the model stops, the
  // budget gate trips, or the same-tool guard trips; `maxLoops` is only the
  // high absolute-ceiling backstop against a true infinite loop. Callers
  // (subagents/tests) may still override via `maxToolLoops`.
  const maxLoops = options.maxToolLoops ?? ABSOLUTE_LOOP_CEILING;
  const startedAt = Date.now();
  const aborted = (): boolean => abortSignal?.aborted === true;
  // v0.2.57 — entry breadcrumb on console.error so Bun + SvelteKit's stdout
  // path (which swallows console.info/log in production) doesn't drop it.
  console.error("[chat-runner] enter", {
    chatSessionId: input.chatSessionId,
    actorKind: aiCtx.actorKind,
    maxLoops,
    maxOutputTokens: options.maxOutputTokens,
  });

  // Run #10 D5 — per-phase timing so a pre-provider stall (run #10: 12
  // silent minutes on a fresh chat's first turn) is attributable from
  // logs alone: every phase between "enter" and the first provider
  // call gets its own duration in the `turn-phases` breadcrumb below,
  // and streaming.ts logs provider-call time-to-first-event.
  const phaseMs: Record<string, number> = {};
  let phaseStartedAt = Date.now();
  const markPhase = (name: string): void => {
    phaseMs[name] = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();
  };

  // 1. Persist the turn's opening row. A resume turn (Plan B) records the
  // Owner's in-chat approval decision(s) as tool-approval-response rows
  // instead of an operator message; the paused gated turn then resumes from
  // history. Issue #658 — claiming the decisions (inside the turn lease)
  // appends those rows in the same transaction: only the paused turn's own
  // side may resume it, and only once.
  const isResume = input.resumeApproval !== undefined || input.resumeDecidedApprovals === true;
  if (isResume) {
    const claimed = await claimTurnApprovals(registry, adapter, humanCtx, options, input);
    if (!claimed.ok) {
      yield { kind: "error", message: claimed.message };
      yield { kind: "done" };
      return;
    }
  } else {
    // A new message moves the chat past every open approval card: from now
    // on the history repair answers those calls as interrupted, so a later
    // click on them could not apply anything (issue #658).
    const superseded = await execute(registry, adapter, humanCtx, "chat.supersede_turn_approvals", {
      chatSessionId: input.chatSessionId,
    });
    if (!superseded.ok) {
      yield { kind: "error", message: "failed to close the chat's open approval cards" };
      yield { kind: "done" };
      return;
    }
    if (!(await persistUserMessage(registry, adapter, humanCtx, input))) {
      yield { kind: "error", message: "failed to persist user message" };
      yield { kind: "done" };
      return;
    }
  }
  markPhase("persistUserMessageMs");

  // 2. Load memory + history.
  const memory = await loadMemory(registry, adapter, humanCtx);
  const session = await loadSession(registry, adapter, humanCtx, input.chatSessionId);
  markPhase("loadMemoryAndSessionMs");
  if (!session) {
    yield { kind: "error", message: "failed to load session" };
    yield { kind: "done" };
    return;
  }

  // v0.9.0 — branch-aware ctx for every downstream read so the AI's
  // pages.list / layouts.list / templates.list / pages.get etc. include the
  // chat's own branched-create entities.
  // issue #264 — a subagent turn runs on its PARENT chat's branch (the
  // spawn handler sets chatBranchIdOverride) so its reads and writes
  // share the orchestrator's preview/publish/undo scope.
  const chatBranchId = options.chatBranchIdOverride ?? session.session.chatBranchId;
  const humanCtxWithBranch: ExecutionContext = {
    ...humanCtx,
    chatBranchId,
    chatTaskId: input.chatSessionId,
  };
  // AI calls all run with chatBranchId set so the snapshot lands tagged.
  // (Defined here — before the tool catalogue — so gated tools can close
  // their `propose` leg over it; the `execute_proposal` leg uses the Owner's
  // live ctx below.)
  const aiCtxWithBranch: ExecutionContext = {
    ...aiCtx,
    chatBranchId,
    chatTaskId: input.chatSessionId,
  };

  // v0.2.54 — Resolve extended-thinking config for THIS turn. Per-chat-session
  // toggle wins for the MAIN chat; budget falls back to a default under the
  // 32k max_tokens floor.
  //
  // Subagents NEVER think, regardless of the session default. The thinking
  // A/B showed subagent turns are where thinking's cost + latency concentrate
  // with no correctness upside — the 3 parallel genesis draft children each
  // reasoned ~3x deeper (18-24k output tokens/draft, 174-215s each) and
  // doubled the scenario wall-clock. The parent plans with thinking; the
  // workers execute without it. (subagentResultCapture is present iff this
  // turn is a spawned child — see isSubagentTurn below.)
  const thinkingEnabled =
    session.session.extendedThinkingEnabled && options.subagentResultCapture === undefined;
  const thinkingBudget = thinkingEnabled
    ? (session.session.extendedThinkingBudgetTokens ?? 10000)
    : null;
  console.error("[chat-runner] session", {
    chatSessionId: input.chatSessionId,
    thinkingEnabled,
    thinkingBudget,
    historyLen: session.messages.length,
    chips: input.chips.length,
  });

  // Provider message history is everything in the chat now (the user message
  // we just appended is in there too). v0.2.54 — prior thinking blocks are
  // included so Anthropic can verify signatures across tool-use boundaries.
  // issue #190 — the most recent user message's attachments are inlined
  // as image parts; older ones become text markers (see attachments.ts).
  const baseMessages: ChatMessageInput[] = await buildProviderHistory(
    session.messages,
    createMediaAttachmentLoader(registry, adapter, humanCtx),
    // issue #442 (unwedge) — a healed dangling providerExecuted tool-search
    // call means this session WAS wedged (every prior turn 400'd on the
    // poisoned replay). The heal itself is deterministic + byte-stable per
    // stored row, but it must be LOUD: one auto bug-report row per healed
    // session (deduped by the op's per-session/op dedup), never a silent
    // recovery (CLAUDE.md §2). Best-effort — a failed report write must not
    // block the now-healed turn.
    async (repair) => {
      // An APPROVED gated call whose resume turn stopped before its result
      // was recorded may have been applied: the replay now answers it with
      // an "interrupted — check the state" result instead of wedging the
      // chat, and the operator's record of it is this bug report.
      const interruptedApproved = repair.answeredInterruptedCalls.filter((c) => c.approved);
      if (interruptedApproved.length > 0) {
        await execute(registry, adapter, aiCtx, "ai_bug_reports.create", {
          chatSessionId: input.chatSessionId,
          title: "Chat history healed: an approved action's result was never recorded",
          whatHappened:
            `The turn that ran ${interruptedApproved.map((c) => c.toolName).join(", ")} ` +
            `after its approval stopped before the result was saved ` +
            `(${interruptedApproved.map((c) => c.toolCallId).join(", ")}). The replay ` +
            "answers it with an 'interrupted — check the current state' result so the chat " +
            "continues; the action may or may not have been applied.",
          expected: "An approved action's result is saved with the turn that ran it.",
          suspectedTool: interruptedApproved[0]?.toolName ?? null,
          severity: "degraded",
          kind: "defect",
          source: "auto",
        }).catch(() => undefined);
      }
      // issue #628 — a result that an interleaved turn separated from its
      // call wedged this chat until the replay moved it back. The turn
      // serializer prevents new interleavings; this records an old one.
      if (repair.relocatedToolResultIds.length > 0) {
        await execute(registry, adapter, aiCtx, "ai_bug_reports.create", {
          chatSessionId: input.chatSessionId,
          title: "Chat history healed: tool results separated by an interleaved turn",
          whatHappened:
            `${repair.relocatedToolResultIds.length} tool result(s) ` +
            `(${repair.relocatedToolResultIds.join(", ")}) were persisted after a later ` +
            "message of this chat, so the provider rejected every turn of it (tool_use " +
            "without tool_result). Two turns of the chat had run at once. The replay moves " +
            "each result back next to its call; this turn proceeds on the healed history.",
          expected: "Turns of one chat run one after another (chat turn serializer).",
          suspectedTool: null,
          severity: "degraded",
          kind: "defect",
          source: "auto",
        }).catch(() => undefined);
      }
      if (repair.strippedServerToolCallIds.length === 0) return;
      await execute(registry, adapter, aiCtx, "ai_bug_reports.create", {
        chatSessionId: input.chatSessionId,
        title: "Chat history healed: dangling provider-executed tool-search call removed",
        whatHappened:
          `The persisted history carried ${repair.strippedServerToolCallIds.length} ` +
          `provider-executed tool call(s) without a paired result ` +
          `(${repair.strippedServerToolCallIds.join(", ")}). This is the issue-#442 ` +
          "deferred-tool-search poison: every provider call replaying it was rejected " +
          "with a pairing 400, wedging the session. The replay-time repair stripped the " +
          "dangling call(s); this turn proceeds on the healed history.",
        expected:
          "Provider-executed tool calls persist with their paired results (the SDK loop " +
          "consumes deferred continuations in-turn since #442).",
        suspectedTool: "tool_search",
        severity: "degraded",
        kind: "defect",
        source: "auto",
      }).catch(() => undefined);
    },
  );
  markPhase("buildProviderHistoryMs");

  // Build all pre-catalogue system-prompt context blocks.
  const ctx = await buildSystemContextBlocks({
    registry,
    adapter,
    humanCtx,
    humanCtxWithBranch,
    aiActorId: aiCtx.actorId,
    input,
    chatStartedAt: session.session.createdAt,
  });
  markPhase("contextBlocksMs");

  // The cold-start status ("Theme: needs setup", …) and the current-page
  // context ("where am I") ride on the MESSAGE FLOW, never the system prompt
  // (operator's rule: nothing dynamic in the system prompt). Each is injected
  // as an origin=system note on the FIRST turn and again only when it CHANGED
  // since we last told the model (djb2 signature vs the last <!--marker:SIG-->
  // in the history), persisted so it stays in the append-only history and the
  // change-check survives across turns. All other live site state is fetched
  // on-demand via the list_/get_ tools.
  const injectNote = async (marker: string, seed: string, body: string): Promise<void> => {
    const sig = noteSignature(seed);
    if (lastNoteSignature(session.messages, marker) === sig) return;
    const full = `${body}\n<!--${marker}:${sig}-->`;
    await execute(registry, adapter, humanCtx, "chat.append_message", {
      chatSessionId: input.chatSessionId,
      role: "user",
      origin: "system",
      content: full,
    });
    baseMessages.push({ role: "user", content: full });
  };
  // NEVER inject a trailing note on an approval RESUME turn. The AI SDK's
  // `collectToolApprovals` only executes an approved gated tool when the LAST
  // message is the tool-approval-response (`messages.at(-1).role === "tool"`);
  // a trailing status/page-context user note would strand the gated tool_use
  // UNEXECUTED — the SDK produces no tool_result, and the next provider call
  // 400s ("tool_use without tool_result"). The notes are signature-gated, so
  // they simply re-inject on the next real user turn instead.
  if (!isResume) {
    if (ctx.statusLine && ctx.statusLine.trim().length > 0) {
      await injectNote("status", ctx.statusLine, ctx.statusLine);
    }
    if (ctx.pageContextBlock && ctx.pageContextBlock.trim().length > 0 && input.activePageId) {
      await injectNote(
        "pagectx",
        `${input.activePageId}\n${ctx.pageContextBlock}`,
        ctx.pageContextBlock,
      );
    }
    // Skills activated since this chat started are missing from the
    // pinned `# Skills` index by design; this is how the running chat
    // hears about them. Seeded on the slug set, so it fires once per
    // set of new skills rather than once per turn.
    if (ctx.newlyActivatedSkills.length > 0) {
      const slugs = ctx.newlyActivatedSkills.map((s) => s.slug).sort();
      await injectNote(
        "newskills",
        slugs.join(","),
        formatNewSkillsNotice(ctx.newlyActivatedSkills),
      );
    }
    // #1008 — active skills whose plugin failed to load on this server: the
    // pinned index keeps them, the chat hears it here. Seeded on
    // the slug set, so it fires once per set.
    // A later recovery gets one "available again" note.
    const availability = skillAvailabilityNote(
      ctx.unavailableSkills,
      lastNoteSignature(session.messages, "skillsdown"),
    );
    if (availability) await injectNote("skillsdown", availability.seed, availability.body);
  }

  // P10A skill allowlist intersection ∪ P10.5 subagent exclusion
  // ∪ issue #264 per-spawn allowlist. Run #10 D2 — `submit_result`
  // joins the exclusions unless this turn IS a subagent child (i.e.
  // subagentResultCapture is present).
  const effectiveExcluded = resolveExcludedToolNames(
    options.excludedToolNames,
    options.subagentResultCapture !== undefined,
  );
  const catalogueTools = buildToolCatalogue({
    tools,
    excluded: effectiveExcluded,
    spawnAllowed: options.allowedToolNames,
    chatSessionId: input.chatSessionId,
  });
  // Plan B (SDK approval gate) — a gated catalogue tool is SDK-executed:
  // attach its `execute`, which after the Owner's in-chat Approve chains the
  // existing per-domain `propose` (AI ctx — writes the pending row + preview +
  // audit) then `execute_proposal` (Owner live ctx — applies the real
  // mutation, exactly as the old /settings/pending Approve did). Reusing that
  // machinery keeps every domain's apply logic correct with zero
  // reimplementation. Subagent turns strip gated tools outright — a child
  // never fronts an Owner approval.
  const isSubagentTurn = options.subagentResultCapture !== undefined;
  const filteredTools = catalogueTools.flatMap((t) => {
    if (t.gated) {
      if (isSubagentTurn) return [];
      return [attachGatedExecute(t, registry, adapter, aiCtxWithBranch, humanCtx)];
    }
    // #388 — approval-declared plugin tools get the same SDK gate;
    // subagent turns strip them (a child never fronts an Owner approval).
    if (t.pluginGated) {
      if (isSubagentTurn) return [];
      return [attachPluginGatedExecute(t, chatPluginInvocation(aiCtxWithBranch, humanCtx.actorId))];
    }
    return [t];
  });

  // The system prompt is fully static now — the only passthrough is the static
  // skills index. Subagent guidance is a static chunk; the old plugin /
  // plugin-context blocks were dynamic and are dropped (the AI reaches plugin
  // state on-demand via tools).
  const systemChunks = composeSystemPromptChunks(memory, {
    skillsIndexBlock: ctx.preBlocks.skillsIndexBlock,
    installedPluginsBlock: ctx.preBlocks.installedPluginsBlock,
  });

  const usage: UsageAccumulator = {
    totalIn: 0,
    totalOut: 0,
    totalCached: 0,
    totalCacheCreation: 0,
  };

  markPhase("catalogueAndPromptMs");
  // Run #10 D5 — the pre-provider timing breadcrumb. If a first token
  // ever goes silent again, this log (plus streaming.ts's
  // provider-first-event / provider-first-event-timeout) pins WHICH
  // phase ate the time.
  console.error("[chat-runner] turn-phases", {
    chatSessionId: input.chatSessionId,
    ...phaseMs,
    totalPreProviderMs: Date.now() - startedAt,
  });

  // issue #300 part A — one context-split line per turn: where the
  // loop-0 input tokens go (system prompt / per-label context blocks /
  // per-skill bodies / tool catalogue / history), chars/4 ESTIMATE.
  // This is the yardstick every future context diet is measured with.
  console.error("[chat-runner] context-split", {
    chatSessionId: input.chatSessionId,
    ...buildContextSplitEstimate({
      systemChunks,
      providerTools: filteredTools,
      messages: baseMessages,
    }),
  });

  // #1653 — the turn's seat in the AI spend ledger (one ai_calls row,
  // reserved before each request, settled at the end).
  const turnSpend = new TurnSpend(
    { registry, adapter },
    chatTurnSpender(humanCtx.actorId, input.chatSessionId, aiCtx.parentChatSessionId),
    { provider: provider.name, model: provider.model },
    [systemChunks, filteredTools],
    { requestId: aiCtx.requestId ?? null, parentAiCallId: aiCtx.parentAiCallId ?? null },
  );

  // 3. Run the tool loop.
  const { stopReason, succeeded, lastAssistantMessageId } = yield* runToolLoop({
    spend: turnSpend,
    registry,
    adapter,
    humanCtx,
    aiCtxWithBranch,
    provider,
    tools,
    options,
    runChatTurn,
    chatSessionId: input.chatSessionId,
    chatBranchId,
    abortSignal,
    systemChunks,
    filteredTools,
    initialMessages: baseMessages,
    // issue #261 — compaction trigger; env-tunable, fires ~800K real by
    // default. Trigger, target (~200K real) and recent-tail budget (~100K
    // real) are separate so compaction fires late and drops hard.
    compactionThresholdTokens: resolveCompactionThresholdTokens(),
    compactionTargetTokens: resolveCompactionTargetTokens(),
    compactionRecentTokens: resolveCompactionRecentTokens(),
    proactiveCompaction: resolveProactiveCompaction(),
    ...(options.judgeTurnCompleteness
      ? { judgeTurnCompleteness: options.judgeTurnCompleteness }
      : {}),
    maxLoops,
    // Run #8 R1 — model-aware default: adaptive-thinking models share the
    // output budget with thinking and need >=32k headroom (see limits.ts).
    maxOutputTokens: options.maxOutputTokens ?? resolveMaxOutputTokensDefault(provider.model),
    temperature: options.temperature,
    thinkingBudget,
    usage,
    costCapMicrocents: options.costCapMicrocents,
    inputCost,
    outputCost,
    longPrompt: modelRates?.longPrompt,
  });

  if (aborted() && lastAssistantMessageId) {
    await markInterrupted(registry, adapter, humanCtx, lastAssistantMessageId);
  }

  // 4. Record one ai_calls row aggregating usage across the loop. This runs
  // BEFORE the `usage` event so the event can carry the price actually
  // billed: the op prices from the ai_pricing table, with cache reads at
  // their reduced rate and cache writes at their premium.
  const turnSucceeded = succeeded && stopReason !== "error" && !aborted();
  const settled = await turnSpend.settle(usage, Date.now() - startedAt, turnSucceeded);
  // Without a reservation (the ledger was unreachable at the turn's start)
  // the turn is recorded the way it was before the ledger. A turn refused
  // before its first request spent nothing and records nothing.
  const recordUnreserved = turnSpend.callId === null && turnSpend.unaccounted;
  const billed =
    settled ??
    (!recordUnreserved
      ? null
      : await recordAiCall(registry, adapter, humanCtx, {
          chatSessionId: input.chatSessionId,
          provider: provider.name,
          model: provider.model,
          inputTokens: usage.totalIn,
          outputTokens: usage.totalOut,
          cachedTokens: usage.totalCached,
          cacheCreationTokens: usage.totalCacheCreation ?? 0,
          largestPromptTokens: usage.largestPromptTokens ?? 0,
          // P16 — canonical price comes from the ai_pricing table inside the op.
          durationMs: Date.now() - startedAt,
          succeeded: turnSucceeded,
          // P10.5 — parent attribution flows through aiCtx for subagent turns.
          parentChatSessionId: aiCtx.parentChatSessionId,
          parentAiCallId: aiCtx.parentAiCallId,
          // P16 — request_id flows through aiCtx if hooks.server.ts threaded it.
          requestId: aiCtx.requestId ?? null,
        }));

  // `finalUsdCost` is cache-BLIND — it charges every input token at the full
  // input rate. On a turn that reads 4.7M tokens from cache that is roughly 4x
  // the real price, which is why the billed figure is preferred whenever the
  // row was written. The estimate remains the fallback for the case where the
  // insert failed, so the event still carries a number of the right magnitude.
  const usdCost =
    billed !== null
      ? billed.costMicrocents / 1e8
      : finalUsdCost(usage.totalIn, usage.totalOut, inputCost, outputCost) *
        longPromptRateMultiplier(modelRates?.longPrompt, usage.largestPromptTokens ?? 0);

  // Read the canonical 7-day total back now that this turn's row exists. One
  // SUM against ai_calls — cheaper by an order of magnitude than the
  // `invalidateAll()` the client would otherwise need (that re-runs BOTH route
  // loads, ~20 Query API calls), and it means nobody downstream has to
  // accumulate or estimate a money figure. Best-effort: a failed read just
  // omits the field and the client keeps its last value.
  // Only for a top-level turn: a subagent child drives no readout, so making
  // it pay for the aggregate would be spend with no reader.
  const spend =
    aiCtx.parentChatSessionId == null
      ? await execute(registry, adapter, humanCtx, "ai_calls.spend_window", {
          days: 7,
        }).catch(() => null)
      : null;
  const spend7dMicrocents = spend?.ok
    ? (spend.value as { costMicrocents: number }).costMicrocents
    : undefined;

  yield {
    kind: "usage",
    inputTokens: usage.totalIn,
    outputTokens: usage.totalOut,
    cachedTokens: usage.totalCached,
    cost: usdCost,
    ...(spend7dMicrocents !== undefined ? { spend7dMicrocents } : {}),
  };

  if (aborted()) {
    yield { kind: "interrupted", messageId: lastAssistantMessageId };
  }
  yield { kind: "done" };
}
