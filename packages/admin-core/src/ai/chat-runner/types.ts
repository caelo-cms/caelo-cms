// SPDX-License-Identifier: MPL-2.0

/**
 * Shared types for the chat-runner modules. Extracted verbatim from the
 * pre-split `chat-runner.ts` so every sibling module imports its types from
 * here rather than from `index.ts` (avoids an import cycle through the
 * orchestrator).
 */

import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ChatSendMessageInput, ExecutionContext } from "@caelo-cms/shared";
import type { McpAgentRef } from "../../ops/chat/mcp-agent.js";

import type { AIProvider } from "../provider.js";
import type { SubagentResultCapture, ToolResult } from "../tools/dispatch.js";
import type { ToolRegistry } from "../tools/index.js";
import type { JudgeTurnCompleteness } from "./turn-completeness-judge.js";
import type { ChatTurnSerializer } from "./turn-serializer.js";

export type ClientEvent =
  | { kind: "text-delta"; text: string }
  | { kind: "tool-start"; toolCallId: string; name: string; arguments: unknown }
  /**
   * `image` (Part 2) — when an image-returning tool (screenshot_page,
   * screenshot_external_page, get_import_page_screenshot, inspect_external_page)
   * captured a screenshot, the base64 bytes ride along so ChatPanel can render
   * a live preview in the tool card. LIVE for the session only — never
   * persisted, so it's absent on a reloaded history.
   */
  | {
      kind: "tool-result";
      toolCallId: string;
      ok: boolean;
      content: string;
      image?: { base64: string; mediaType: string };
    }
  | { kind: "tool-result-cached"; toolCallId: string }
  /**
   * Slice 1 (SDK approval gate) — a gated tool call is paused awaiting the
   * Owner's decision. ChatPanel renders an inline Approve/Reject card with
   * the preview; approving POSTs the tool-approval-response and re-opens the
   * stream in resume mode. `preview` is the AI-actionable blast-radius the
   * gated tool computed for the operator.
   */
  | {
      kind: "tool-approval-request";
      approvalId: string;
      toolCallId: string;
      name: string;
      arguments: unknown;
      preview: string;
      /** #589 — what the approver must hold; the UI disables Approve without it. */
      requiredPermissions?: string[];
    }
  | { kind: "assistant-message-saved"; messageId: string }
  | { kind: "interrupted"; messageId: string | null }
  /**
   * End-of-turn accounting. `cost` is this turn's billed price;
   * `spend7dMicrocents` is the site's canonical 7-day total READ BACK from
   * `ai_calls` after this turn's row landed — the same figure the layout load
   * computes, so a spend readout can stay current without the client deriving
   * anything. Absent only when the read failed.
   */
  | {
      kind: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      cost: number;
      spend7dMicrocents?: number;
    }
  | { kind: "done" }
  | { kind: "error"; message: string }
  /**
   * v0.5.9 — non-fatal observability signal. Surfaces conditions that
   * aren't errors but the operator likely wants to see. Distinct kind
   * so ChatPanel can render warnings differently from hard errors. Code
   * field lets future warnings differentiate.
   */
  | { kind: "warning"; code: string; message: string }
  /**
   * v0.2.54 — extended-thinking text deltas; ChatPanel renders into a
   * collapsed details block above the assistant message. UI can ignore
   * these when extended thinking is off.
   */
  | { kind: "thinking-delta"; text: string }
  /**
   * v0.2.54 — fired when one thinking content_block ends. Includes the
   * full block + its cryptographic signature for completeness; the UI
   * doesn't need to do anything with it (rendering uses thinking-delta
   * accumulation), but the runner uses it to persist + round-trip.
   */
  | { kind: "thinking-stop"; thinking: string; signature: string }
  /**
   * P10.5 #1 — wraps a child chat-runner's event when emitted from
   * inside a spawn_subagent / spawn_subagents tool dispatch. The UI
   * renders one collapsible card per role so the user sees the
   * subagent's progress live instead of a 5-30s frozen wait.
   */
  | {
      kind: "subagent-event";
      batchId: string;
      role: string;
      subagentChatSessionId: string;
      inner: Exclude<ClientEvent, { kind: "subagent-event" }>;
    }
  /**
   * issue #268 — n-of-m progress for a `spawn_subagents` batch. Emitted
   * by the batch orchestrator each time a sibling subagent settles, so
   * the parent chat + the UI see "3 of 8 done · $0.41" live instead of a
   * single frozen wait until the whole fan-out returns. `finished` counts
   * every settled spec (run OR budget-aborted); `ran` counts spawns that
   * actually invoked a child turn. `batchAborted` flips true once the
   * running cost trips `batchMaxCostMicrocents` and later specs are
   * skipped rather than started.
   */
  | {
      kind: "subagent-batch-progress";
      batchId: string;
      finished: number;
      total: number;
      ran: number;
      totalCostMicrocents: number;
      lastRole: string;
      batchAborted: boolean;
    };

export interface ChatRunnerOptions {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
  readonly provider: AIProvider;
  readonly tools: ToolRegistry;
  /** AI actor identity used for tool dispatches (writes hit DB as `ai`). */
  readonly aiCtx: ExecutionContext;
  /** Human identity used for user-message persistence + the chat row. */
  readonly humanCtx: ExecutionContext;
  /** Optional cost-per-million-tokens (USD). Falls back to a P5 default. */
  readonly inputCostPerMTok?: number;
  readonly outputCostPerMTok?: number;
  readonly maxToolLoops?: number;
  /** P5.2 #2 — propagated to the provider; aborts halt the loop cleanly. */
  readonly abortSignal?: AbortSignal;
  /**
   * issue #628 — the per-chat turn serializer. Production leaves it unset
   * (one serializer per admin process); tests pass separate instances to
   * stand in for separate admin instances sharing one database.
   */
  readonly turnSerializer?: ChatTurnSerializer;
  /**
   * Issues #664 / #665 — who started this top-level turn. Set by the Live
   * Edit SSE route ("live_edit") and the caelo_chat bridge ("mcp_chat"): the
   * turn is then listed in the chat's running agents, Stop reaches it on any
   * instance, a stopped chat refuses it unless it is the operator's own
   * message, and it does not start while an external agent works in the
   * chat. Unset for subagent child turns (their spawn handler registers
   * them) and for tests that drive the runner directly.
   */
  readonly agentRunSource?: "live_edit" | "mcp_chat";
  /**
   * Issue #664 — the operator's own action started this turn (a typed
   * message, a chip they clicked, an in-chat Approve/Reject), as opposed to
   * a nudge the panel sent by itself. Only such a turn lifts the chat's
   * Stop latch; every other turn is refused while it holds.
   */
  readonly operatorInitiated?: boolean;
  /**
   * Issue #664 — the chat's Stop count read when the request arrived
   * (`readAgentStopEpoch`). A Stop between arrival and the turn's
   * registration refuses the turn — it was sent before the Stop.
   */
  readonly stopEpochAtArrival?: number;
  /**
   * caelo_chat (issue #665): the external agent driving the turn — its MCP
   * token or remote connection (#806). Its Stop block applies.
   */
  readonly agentRunMcpAgent?: McpAgentRef;
  /**
   * The running-agents row of THIS turn — set by `runChatTurn` itself after
   * registration, read by the spawn handler to parent its subagents.
   */
  readonly agentRunId?: string;
  /**
   * issue #106 (redesign) — override the narrate-then-stop completeness judge.
   * Tests inject a stub so the RECOVER layer can be driven without an AI
   * provider; production leaves it unset and the loop uses the real judge.
   */
  readonly judgeTurnCompleteness?: JudgeTurnCompleteness;
  /**
   * P10.5 — names of tools to STRIP from the tool catalogue for THIS
   * invocation. The `spawn_subagent` tool handler passes
   * `{spawn_subagent, spawn_subagents}` when invoking runChatTurn for
   * the child — that's the depth cap, expressed as plain config. The
   * runner itself doesn't branch on "is this a subagent"; it just
   * filters its catalogue.
   */
  readonly excludedToolNames?: ReadonlySet<string>;
  /**
   * issue #264 — hard tool allowlist for THIS invocation, intersected
   * with the catalogue AFTER the engaged-skill allowlist. The
   * spawn_subagent handler passes the spec's `allowedToolNames` here
   * so a parent can narrow a subagent to (say) read-only tools. Unlike
   * a skill allowlist (misconfigured data → warn + fall back), a
   * zero-match here is a caller error the spawn handler rejects before
   * the child turn starts. Absent ⇒ no narrowing.
   */
  readonly allowedToolNames?: ReadonlySet<string>;
  /**
   * issue #264 — run this turn on ANOTHER chat's preview branch
   * instead of the session's own. spawn_subagent passes the parent
   * chat's branch so the subagent's reads see the orchestrator's
   * branched work (e.g. pages the orchestrator built on the
   * parent branch) and its writes/snapshots land on the branch the
   * operator will preview, publish, and undo. Without this, a
   * write-capable subagent works on an invisible branch nobody ever
   * merges (chat_sessions.chat_branch_id is UNIQUE per session, so
   * the child cannot simply share the row-level branch id). Absent
   * for normal turns: the session's own branch is used.
   */
  readonly chatBranchIdOverride?: string;
  /**
   * P10.5 #3 — soft cost cap per turn (microcents). After each
   * provider call's `usage` event, the loop checks accumulated cost;
   * if it exceeds this cap, the loop aborts with stopReason='error'
   * and emits an error event. spawn_subagent passes its spec's
   * maxCostMicrocents through here so the cap fires BEFORE the next
   * provider call instead of post-hoc.
   */
  readonly costCapMicrocents?: number;
  /**
   * Run #10 D2 — set ONLY when this turn runs a subagent child session
   * (the spawn handler threads it through `spawnChildChatTurn`). Its
   * presence does two things: (a) the `submit_result` tool joins the
   * child's catalogue (it is excluded everywhere else), and (b) the
   * tool's handler validates payloads against `expectedShape` and
   * delivers the validated value via `submit`, replacing free-text
   * result parsing as the canonical child→parent channel.
   */
  readonly subagentResultCapture?: SubagentResultCapture;
  /**
   * v0.2.53 — Per-turn output ceiling. SSE handler reads this from
   * `getActiveProvider().maxOutputTokens` (set on `ai_providers.config`
   * at /settings/ai). Falls back to `resolveMaxOutputTokensDefault(model)`
   * (32768 for adaptive-thinking models, 16384 otherwise — run #8 R1)
   * when the operator hasn't tuned it.
   */
  readonly maxOutputTokens?: number;
  /**
   * Per-turn sampling temperature. SSE handler reads this from
   * `getActiveProvider().temperature` (currently sourced from the
   * test-only `CAELO_CHAT_TEMPERATURE` env hook in provider-resolver).
   * Undefined ⇒ provider default (Anthropic ≈ 1.0). The
   * e2e-livedit suite pins `0` for determinism; production callers
   * pass nothing and behaviour is unchanged.
   */
  readonly temperature?: number;
  /**
   * issue #412 — set to true ONLY by the interactive SSE chat route,
   * where a real operator browser consumes the event stream and can
   * service `request-screenshot`. Headless drivers (the MCP send_chat
   * bridge) leave it unset, and `spawnChildChatTurn` deliberately does
   * not forward it — subagent children always render screenshots
   * server-side instead of contending for the operator's browser.
   */
  readonly operatorBrowserAttached?: boolean;
  /**
   * Epic #1872 — where the turn's tools hand on work for after the turn
   * (turn-held-work.ts). Set by `runChatTurn` for the turn it runs.
   */
  readonly holdUntilTurnEnds?: (work: Promise<void>) => void;
}

/**
 * v0.10.17 — provider-side stop metadata forwarded by the adapter on the
 * `done` event. The empty-response detector logs these to explain why the
 * model returned empty (Anthropic stop_reason, SDK warnings, finishReason).
 */
export interface StoppingDiagnostics {
  rawFinishReason: string | null;
  warnings: unknown;
  providerMetadata: unknown;
  responseMessageId: string | null;
  responseModelId: string | null;
}

/**
 * A tool call accumulated from the provider stream. The shape the runner
 * threads from `streamProviderTurn` through persistence and `dispatchToolCall`;
 * structurally compatible with `ChatMessageInput["toolCalls"]`.
 */
export interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

/**
 * A provider-executed (server) tool call — Anthropic Tool Search. The
 * API ran it inside the request; we never dispatch it, but per the
 * tool-search docs its call + result blocks must be replayed UNCHANGED
 * on every subsequent request so discovered tools stay loaded without
 * re-searching. Persisted inside the same `tool_calls` jsonb as client
 * calls, tagged `serverExecuted: true`.
 */
export interface AccumulatedServerToolCall {
  id: string;
  name: string;
  arguments: unknown;
  /** The provider-computed result (tool_search: `[{type:'tool_reference', toolName}]`). */
  result?: unknown;
  serverExecuted: true;
}

/**
 * Slice 1 (SDK approval gate) — a gated tool call the SDK paused before
 * executing. Carries the SDK's `approvalId` (needed to append the matching
 * tool-approval-response on resume) + the call it gates, so the loop can
 * surface an in-chat Approve/Reject card and skip dispatching the paired
 * tool-call.
 */
export interface ApprovalRequest {
  approvalId: string;
  toolCallId: string;
  name: string;
  arguments: unknown;
}

/** Loop terminal states tracked across the chat-runner turn. */
export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "error"
  | "max_loops"
  | "session_gone"
  // issue #297 — the import-run cost gate paused the turn at its ceiling.
  // A clean, resumable stop (`succeeded` stays true): the operator re-arms
  // via set_migration_budget / imports.set_cost_ceiling and continues.
  | "cost_ceiling"
  // Slice 1 (SDK approval gate) — the model called a gated tool; the turn is
  // paused awaiting the Owner's in-chat Approve/Reject. Clean + resumable
  // (`succeeded` stays true): approving appends a tool-approval-response and
  // re-runs the turn.
  | "awaiting_approval"
  // Same-tool runaway guard — the model called the SAME single tool on
  // SAME_TOOL_RUNAWAY_LIMIT consecutive loop iterations without varying its
  // work, which reads as a stuck retry loop rather than progress. The turn
  // stops with a message naming the tool (see loop.ts). Distinct from
  // `max_loops` (the absolute-ceiling backstop) so the epilogue doesn't stack
  // the generic "tool-loop limit" notice on top of the runaway message.
  | "same_tool_runaway";

/**
 * Result shape of a single tool dispatch. Mirrors the subset of
 * `ToolResult` the runner consumes plus the v0.6.0 auto-recovery hints.
 */
export interface ToolDispatchResult {
  ok: boolean;
  content: string;
  image?: {
    base64: string;
    mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  };
  // v0.6.0 W3 — propagated from ToolResult.nextAction so the
  // auto-recovery branch can inspect the structured recovery hint.
  nextAction?: {
    tool: string;
    args?: Record<string, unknown>;
    reason: string;
    autoExecute?: boolean;
    retryWithArgs?: { argName: string; fromValuePath: string };
  };
  // v0.6.0 alpha.2 — structured payload propagated from
  // ToolResult.value. Consumed by the W3 retry path to
  // extract a field at nextAction.retryWithArgs.fromValuePath.
  value?: unknown;
  // #991 — propagated from ToolResult.toolReferences: deferred tools the
  // result loads (`toolReferenceMessages` in tool-dispatch.ts).
  toolReferences?: readonly string[];
  // #1091 — propagated from ToolResult.refusal: a guard refusal the
  // automatic bug capture skips.
  refusal?: true;
  // #1364 — propagated from ToolResult.retryable: kept for
  // `retry_tool_call`, so the automatic bug capture skips it.
  retryable?: true;
  // #1277 / #1275 — propagated from ToolResult: the failure's kind, its
  // error paths and the call as dispatched decide whether the call is
  // kept for `retry_tool_call` (`_retry-keep.ts`).
  failureKind?: ToolResult["failureKind"];
  errors?: ToolResult["errors"];
  call?: ToolResult["call"];
}

/**
 * The public `runChatTurn` signature, typed here so `tool-dispatch.ts` can
 * accept it as a parameter (for the spawn_subagent child-turn factory)
 * without importing `index.ts` — which would create an import cycle.
 */
export type RunChatTurnFn = (
  options: ChatRunnerOptions,
  input: ChatSendMessageInput,
) => AsyncIterable<ClientEvent>;
