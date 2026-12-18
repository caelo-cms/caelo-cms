// SPDX-License-Identifier: MPL-2.0

/**
 * Generic tool dispatcher. AI tool-call events from the provider stream
 * land here; the dispatcher validates the JSON payload against the
 * tool's Zod schema and invokes the handler with a typed input.
 *
 * One result-shape across every tool: success returns a string the LLM
 * can read back as the tool result; failure returns an error string +
 * the message hint that landed at the boundary. Errors don't throw —
 * they flow back to the model so it can correct course.
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import type {
  DatabaseAdapter,
  ErrorDetail,
  FailureKind,
  OperationRegistry,
} from "@caelo-cms/query-api";
import { execute, formatErrorPath, zodIssuesToErrorDetails } from "@caelo-cms/query-api";
import type {
  ChatSendMessageInput,
  ExecutionContext,
  ExpectedReturnShape,
} from "@caelo-cms/shared";
import { COPY_ID_EXACTLY_HINT, describeMalformedUuid } from "@caelo-cms/shared";
import type { z } from "zod";

import type { CredentialKind } from "../../ops/credential_handoffs.js";
import type { Permission } from "../../permissions.js";
import { toolNamesIn } from "../op-tool-names.js";
import type { AIProvider } from "../provider.js";
import { type DraftRead, recordDraftReads } from "./_draft-reads.js";
import { compactInputSchema } from "./compact-input-schema.js";
import { generateInputSchema } from "./generate-input-schema.js";
import { normalizeToolArgs } from "./normalize-args.js";
import { liveToolNameFor, resolveToolCall } from "./retired-tools.js";

/**
 * P10.5 — the spawn_subagent tool handler invokes the SAME runChatTurn
 * that handled the parent. Rather than coupling the tool-dispatcher to
 * the chat-runner's full signature, the parent's chat-runner instance
 * puts this factory on the ToolContext so the handler can spawn a
 * child turn without a circular import.
 */
/**
 * Run #10 D2 — the structured result channel between a subagent child
 * session and its spawn handler. When set on the child's
 * ChatRunnerOptions/ToolContext, the `submit_result` tool becomes
 * available in the child's catalogue; its handler validates the payload
 * against `expectedShape` (shared Zod schemas) and calls `submit` with
 * the VALIDATED value. The spawn handler reads the captured value
 * instead of parsing the child's trailing free text — the run #10
 * "returned empty text" / "response is not valid JSON" classes cannot
 * occur on this path.
 */
export interface SubagentResultCapture {
  readonly expectedShape: ExpectedReturnShape;
  readonly submit: (value: unknown) => void;
}

export type SpawnChildChatTurn = (input: {
  readonly chatInput: ChatSendMessageInput;
  readonly aiCtx: ExecutionContext;
  readonly humanCtx: ExecutionContext;
  readonly excludedToolNames: ReadonlySet<string>;
  /** issue #264 — per-spawn tool allowlist propagated to runChatTurn (hard filter). */
  readonly allowedToolNames?: ReadonlySet<string>;
  /**
   * issue #264 — the PARENT chat's branch id. The child turn runs its
   * reads/writes/snapshots on this branch (see
   * `ChatRunnerOptions.chatBranchIdOverride`) so subagent work shares
   * the orchestrator's preview/publish/undo scope.
   */
  readonly chatBranchIdOverride?: string;
  /** P10.5 #3 — per-spawn cost cap propagated to runChatTurn. */
  readonly costCapMicrocents?: number;
  /** Run #10 D2 — structured result channel for the child's `submit_result` tool. */
  readonly subagentResultCapture?: SubagentResultCapture;
  /**
   * issue #306 — run the child turn on THIS provider instead of the
   * parent's. Set by the spawn handler when a spec requests a non-inherit
   * model tier (tier resolved against `ai_providers.config.modelTiers`).
   * The child's `ai_calls` rows carry this provider's model, so pricing
   * (ai_pricing is keyed provider+model) and the cost dashboard's
   * per-model split are correct without further plumbing. Absent =
   * inherit = the parent's provider (pre-#306 behaviour, byte-identical).
   */
  readonly providerOverride?: AIProvider;
  readonly abortSignal?: AbortSignal;
}) => AsyncIterable<unknown>;

export interface ToolContext {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
  /** Set when the tool runs inside a chat session — propagates to
   * snapshot emission so the AI's writes land on the chat's branch. */
  readonly chatSessionId?: string;
  readonly chatBranchId?: string;
  /**
   * The provider tool-call id for THIS dispatch. Threaded so a tool that
   * emits a client event mid-turn (screenshot_page → `request-screenshot`)
   * can tag it with the id, letting ChatPanel key the captured image into
   * `toolImages` by toolCallId — no 1 MB SSE round-trip of an image the
   * client already holds.
   */
  readonly toolCallId?: string;
  /**
   * P10.5 — provider + tools + humanCtx the parent's chat-runner is
   * currently using. The spawn handler reuses them when invoking
   * runChatTurn for the child. Optional: tool dispatch from outside
   * a chat-runner (tests) leaves them undefined; spawn tools fail
   * cleanly when called outside a chat-runner context.
   */
  readonly provider?: AIProvider;
  /**
   * Issue #741 — true when this call's AI work belongs to the calling agent
   * (Power-MCP without the token's opt-in). `provider` is then a
   * `delegatedProvider` (ai/delegated-provider.ts) that refuses to generate; a tool that would
   * generate hands back a work item or an actionable error instead.
   */
  readonly aiDelegated?: boolean;
  readonly tools?: ToolRegistry;
  readonly humanCtx?: ExecutionContext;
  /** Hands off to runChatTurn; closure created by the parent's runner. */
  readonly spawnChildChatTurn?: SpawnChildChatTurn;
  /**
   * Run #10 D2 — set only inside a SUBAGENT child session (threaded
   * from the spawn handler through ChatRunnerOptions). The
   * `submit_result` tool validates its payload against
   * `expectedShape` and hands the validated value to `submit`.
   * Undefined in normal chats — submit_result then refuses with a
   * pointer back to a plain reply.
   */
  readonly subagentResultCapture?: SubagentResultCapture;
  /**
   * P10.5 #1 — async-event sink installed by the parent's chat-runner
   * around each tool dispatch. The spawn_subagent handler pushes the
   * child's events here as they arrive; the parent's generator drains
   * the queue between provider events so the user sees subagent
   * progress LIVE instead of a frozen wait. Tool handlers that don't
   * push (every other tool) just leave it untouched.
   */
  readonly pushClientEvent?: (event: unknown) => void;
  /**
   * issue #412 — true ONLY when a live operator browser consumes this
   * turn's client events (the interactive SSE chat route sets it on
   * ChatRunnerOptions; the runner threads it here). `pushClientEvent`
   * alone cannot distinguish "browser listening" from "events buffered
   * into a headless collector" (mcp.send_chat) — the runner installs the
   * sink on every dispatch. `screenshot_page` keys its backend choice on
   * THIS flag: attached browser → SSE capture; otherwise → server-side
   * Chromium render of the branch preview.
   */
  readonly operatorBrowserAttached?: boolean;
  /**
   * Epic #1872 — hand on work that needs the admin's CPU after the tool
   * answered (a Stage's levelling, deploy/slot-tail.ts): it runs beside the
   * rest of the turn, which waits for it before it ends
   * (chat-runner/turn-held-work.ts). Set by the chat-runner only.
   */
  readonly holdUntilTurnEnds?: (work: Promise<void>) => void;
  /**
   * This turn's tool catalogue as the provider sends it: every tool name,
   * and the ones it defers behind its tool search (`AIProvider.
   * deferredToolNames`). Set by the chat-runner only — surfaces that list
   * every tool with its schema (Power-MCP) leave it undefined. load_skill
   * loads a skill's deferred tools from it (`ToolResult.toolReferences`)
   * and names the ones this chat does not have.
   */
  readonly turnTools?: {
    readonly names: ReadonlySet<string>;
    readonly deferred: ReadonlySet<string>;
  };
  /**
   * Issue #664 — the running turn's stop signal (the operator's Stop, a
   * lost turn lease, a closed request). A tool that runs long work of its
   * own (spawn_subagent's child turns) ties that work to it, so Stop ends
   * the children too. Short transactional tools finish atomically.
   */
  readonly abortSignal?: AbortSignal;
  /**
   * Issue #664 — the running-agents row of the turn dispatching this tool;
   * spawn_subagent parents its subagent rows to it.
   */
  readonly agentRunId?: string;
  /**
   * v0.3.1 — browser-mediated screenshot tool needs to wait for the
   * operator's browser to capture + upload the image. When set, the
   * tool can register itself with this orchestrator: it generates a
   * requestId, the orchestrator returns a Promise that resolves when
   * the SSE upload endpoint receives the image, and yields the
   * `request-screenshot` SSE event so ChatPanel can perform the
   * capture. Undefined when the tool is invoked outside an SSE chat
   * (background workers, MCP, tests).
   */
  readonly requestScreenshot?: (req: {
    pageId: string;
    chatBranchId?: string;
    viewport?: "desktop" | "tablet" | "mobile";
    timeoutMs?: number;
  }) => Promise<{ base64: string; mediaType: "image/png" | "image/jpeg" }>;
}

export interface ToolResult {
  readonly ok: boolean;
  readonly content: string;
  /**
   * Issue #658 — the proposal a gated tool queued, for tools whose content
   * is NOT the canonical "Queued proposal <uuid>:" shape (skill and
   * site-memory proposals keep their own wording and Owner pages). The
   * Power-MCP records the external agent's hand-off from it.
   */
  readonly queuedProposalId?: string;
  /**
   * v0.3.0 — optional image attached to the result. When set, the
   * chat-runner builds a follow-up multimodal user message
   * (containing this image + a small "tool returned image" hint
   * text) on the NEXT provider call, so the AI can reason over the
   * image alongside the textual result. Used by `screenshot_page`.
   */
  readonly image?: {
    base64: string;
    mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  };
  /**
   * v0.6.0 W3 — structured recovery hint propagated from
   * `QueryError.HandlerError.nextAction`. When set with
   * `autoExecute: true` AND the chat-runner recognises the suggested
   * tool as read-only (catalogue prefix `list_*`, suffix `*.get`),
   * the runner dispatches the recovery tool BEFORE yielding the
   * failed tool-result to the AI and concatenates the recovery
   * output into `content` so the AI sees the failure + the data it
   * would have asked for on its next turn in one round-trip.
   *
   * v0.6.0 alpha.2 — when `retryWithArgs` is also set AND the
   * recovery returns a structured `value`, the chat-runner extracts
   * the named field from `value` and re-dispatches the ORIGINAL
   * tool with the argument injected. The AI never sees the failure
   * (one round-trip vs. two). Bounded to one retry per call.
   *
   * Tool handlers populate this by reading
   * `result.error.nextAction` from the failed QueryError and
   * copying the fields verbatim via `forwardNextAction(error)`.
   */
  readonly nextAction?: {
    readonly tool: string;
    readonly args?: Record<string, unknown>;
    readonly reason: string;
    readonly autoExecute?: boolean;
    /**
     * v0.6.0 alpha.2 — declarative arg-rewriter for the original-call
     * retry. After the recovery succeeds, the chat-runner extracts
     * `recovery.value` at `fromValuePath` (dot-separated, supports
     * numeric indices like "layouts.0.id") and sets it as `argName`
     * on the original tool's args, then re-dispatches once.
     */
    readonly retryWithArgs?: {
      readonly argName: string;
      readonly fromValuePath: string;
    };
  };
  /**
   * v0.6.0 alpha.2 — optional structured payload alongside the prose
   * `content`. Consumed by the chat-runner's W3 retry path: when the
   * recovery returns this, the runner extracts a field via
   * `nextAction.retryWithArgs.fromValuePath` and rewrites the
   * original args. Tools that don't expect to be on a recovery path
   * leave this undefined; list_* / *.get tools should populate it.
   */
  readonly value?: unknown;
  /**
   * #991 — deferred tools this result loads into the conversation. The
   * chat-runner sends them as `tool_reference` blocks inside the tool
   * result (the SDK's custom content part), and the provider expands each
   * into its full definition from the next step on — the same mechanism
   * the provider's own tool search uses, without the extra search pass.
   * Only names in `ToolContext.turnTools.deferred`: any other reference
   * fails the request. Set by `load_skill` for the tools a skill uses.
   */
  readonly toolReferences?: readonly string[];
  /**
   * #1091 — the call failed because the tool refused it as designed: an
   * operation guard said no (`HandlerError.refusal` — still placed, still
   * referenced, type not allowed) and `content` names the fix. The
   * chat-runner does not file these as bugs (`tool-failure-capture.ts`
   * decides, from this and the fields below). Deliberately NOT set for
   * arguments the tool's schema rejects: a malformed call can be our
   * defect (schema drift, encoding damage, a misleading description —
   * CLAUDE.md §4), so those stay captured.
   */
  readonly refusal?: true;
  /**
   * #1364 — the failure is kept for `retry_tool_call` (`_retry-keep.ts`):
   * an input error the AI fixes with a patch, and its content says how.
   * Not filed as a bug while it can still be patched — the call that ends
   * the attempt (a retry failing beyond a patch, or a resend) is.
   */
  readonly retryable?: true;
  /**
   * #1277 — what kind of failure this is (only on `ok: false`): a
   * `QueryError` kind, `InvalidArguments` (the tool's schema refused the
   * call), `UnknownTool`, or `internal` (a defect no change to the call
   * fixes). Absent on a failure the tool did not classify. #1275 keys on
   * it to decide whether a failed call is kept for a patch.
   */
  readonly failureKind?: FailureKind;
  /**
   * #1277 — every input problem, each with its absolute path into THIS
   * tool's arguments (Zod `issue.path` form, e.g. `["modules", 3, "html"]`).
   * `content` renders the same entries with `formatErrorPath`.
   */
  readonly errors?: readonly ErrorDetail[];
  /**
   * #1275 — the call as dispatch ran it: the live tool name (a retired
   * name resolved) and the NORMALIZED arguments (encoding damage repaired,
   * before defaults). Set by {@link ToolRegistry.dispatch} on every failure
   * that reached a tool; the chat-runner and the Power-MCP keep it for
   * `retry_tool_call` when the failure is fixable (`_retry-keep.ts`).
   */
  readonly call?: { readonly name: string; readonly args: unknown };
}

/**
 * JSON Schema object handed to the AI provider for a tool's arguments.
 *
 * issue #251 (WS5) — this is now DERIVED from the tool's Zod `schema` at
 * registration (see `generateInputSchema`), so the provider-facing schema
 * and the dispatch-time validation schema are one source of truth and can
 * no longer drift. A tool may still ship a hand-written `inputSchema` when
 * the generated shape isn't what the provider needs.
 *
 * 2026-07 — tool definitions are STATIC by design. The v0.6.0
 * `describe(state)` / v0.12.3 `describeSchema(state)` hooks embedded live
 * site state (layout slugs, the focused page's block names) into the
 * per-turn tool definitions — and tools are part of Anthropic's
 * prompt-cache prefix, so every page switch or structural write busted
 * the whole cached prefix. Live state now reaches the model ONLY through
 * the volatile context blocks (after the cache breakpoints), the read
 * tools, and structured errors that name the valid choices.
 */
export type ToolInputSchema = Record<string, unknown>;

/**
 * Plan B (CLAUDE.md §11.A) — how a gated tool applies once approved: the
 * chat-runner's SDK `execute` runs `proposeOp` as the AI, then `executeOp` as
 * the approving human. `executeOp` declares the permission its approver must
 * hold (#589, `requiresApproverPermission`); a refused approval leaves the
 * proposal pending at `pendingQueuePath` for someone who holds it.
 */
export interface GatedToolSpec {
  readonly proposeOp: string;
  readonly executeOp: string;
  /** The `/settings/...` queue where a pending proposal can be approved. */
  readonly pendingQueuePath: string;
  /**
   * A step that must run AFTER the apply transaction commits.
   * `load-activated-plugin` puts a just-approved plugin into the
   * running host; it cannot run inside the op because the loader
   * opens its own transaction and takes the same plugins row.
   * `sync-operator-access` updates the cloud identity gate (Google IAP)
   * for the user an approved users.* proposal touched (every user after
   * a role deletion) — a cloud call that must neither hold nor undo the
   * apply transaction. #1550 `redirects-go-live-now` puts the rules an
   * approved proposal saved live when it asked for `goLive: "now"` (Go
   * live now reads the live build's files and pushes to the hosting:
   * provider I/O, never inside the apply).
   */
  readonly afterApply?: "load-activated-plugin" | "sync-operator-access" | "redirects-go-live-now";
  /**
   * #971 — the apply creates a credential (a user's password, a bearer
   * token). Its executor returns a credential handoff instead of the
   * secret; the approver collects it in the admin. Declared so the
   * description tells the AI it never sees it, and so the catalogue test
   * can hold every executor that returns a handoff to this declaration.
   */
  readonly producesCredential?: CredentialKind;
  /**
   * #1420 — an op that takes the tool's input and returns `{ preview }`: what
   * the approval card shows instead of the call's arguments, for a decision
   * the arguments do not explain. Written by the server, not by the AI.
   */
  readonly approvalPreviewOp?: string;
  /**
   * Epic #1751 — the writes a call proposes, for the plugins' write hints
   * (`writeHintsKinds`): they see them before the Owner decides, and what
   * they answer is added to the approval card under their slug, below the
   * server's own preview. Empty for arguments that propose none of them.
   */
  readonly pluginWrites?: (args: unknown) => readonly PluginWrite[];
}

export interface ToolDefinitionWithHandler<I> {
  readonly name: string;
  /** The tool's description — static; see the 2026-07 note above. */
  readonly description: string;
  /**
   * #741 — the handler can spend the install's AI (a provider call of its
   * own, moduleize, image generation). Declared so the Power-MCP applies a
   * token's cost cap to exactly these tools and tells the agent the AI part
   * comes back to it on an AI-delegated call. A tool that spends without
   * declaring it is a bug the cap cannot see.
   */
  readonly usesInstallAi?: true;
  /**
   * v0.6.0 W5 — SDK-6-inspired approval gate. When set and returns
   * `true` for the parsed args, the dispatcher emits a structured
   * approval-required ToolResult instead of running the handler. The
   * chat-runner surfaces this to the operator (via the existing
   * ProposeCard render path) and the AI sees a "TWO-STEP — Owner must
   * click Approve" result.
   *
   * This complements caelo's existing propose/execute pattern rather
   * than replacing it. Use needsApproval for NEW tools where:
   *   - the action is hard-to-revert (CLAUDE.md §11.A criteria), AND
   *   - the propose/execute split adds more friction than the gate is
   *     worth (no audit-history value, no preview-without-execute
   *     value).
   * Existing propose/* tools stay as-is — their `*_pending_actions`
   * tables carry preview metadata + cross-chat audit history that a
   * pure predicate-gate can't replicate.
   *
   * The predicate is sync OR async. It FAILS CLOSED (#588): a predicate
   * that throws, rejects or returns anything but `false` queues the call
   * for approval and logs loudly — a broken gate must cost a click, never
   * let a hard-to-revert action through unapproved.
   */
  readonly needsApproval?: (
    input: I,
    ctx: ExecutionContext,
    /** For predicates whose verdict depends on stored state (e.g. how
     *  many URLs a page move would touch): read through the Query API. */
    toolCtx: ToolContext,
  ) => boolean | Promise<boolean>;
  /**
   * #589 — the permission(s) the human approving a `needsApproval` call
   * must hold (all of them). Required whenever `needsApproval` is set (the
   * CI guard enforces it); the /settings/tool-approvals Approve action
   * refuses an approver without them. Use the permission the equivalent
   * panel action requires.
   */
  readonly approverPermissions?: readonly [Permission, ...Permission[]];
  /**
   * v0.6.0 W5 — when needsApproval returns true, this builder produces
   * the "blast-radius" preview shown to the operator alongside the
   * approve/reject buttons. Falls back to `{ tool, args }` when
   * absent. Use to surface the affected entity count, the diff, the
   * downstream URLs that change, etc. — same shape as
   * `*_pending_actions.preview` in the existing propose tables.
   */
  readonly buildApprovalPreview?: (
    input: I,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Plan B (SDK approval gate, CLAUDE.md §11.A) — marks this tool
   * SDK-executed + human-approval-gated. The chat-runner ships it to the
   * provider with `approvalMode` + an `execute` closure, so the SDK PAUSES on
   * a `tool-approval-request` before running it. The registry handler is NOT
   * used for gated tools (the SDK owns the execute once approved).
   */
  readonly approvalMode?: "user-approval";
  /**
   * The propose/execute ops the gated `execute` chains after approval: it
   * runs `proposeOp` (writes the pending row + computes the preview + records
   * audit) then `executeOp` (applies the real mutation, Owner scope). Reusing
   * the existing per-domain propose/execute machinery keeps the apply logic
   * (incl. multi-op fan-outs like layout html+blocks) correct — the SDK gate
   * just sits in front of it. Set by `makeProposeTool`.
   */
  readonly gated?: GatedToolSpec;
  readonly schema: z.ZodType<I>;
  /**
   * JSON Schema for the provider. OPTIONAL as of issue #251 (WS5) — when
   * omitted, `ToolRegistry.register` derives it from `schema` via
   * `generateInputSchema` (Zod v4 `z.toJSONSchema`), which is the preferred
   * path: one source of truth, no drift. Supply an explicit value only when
   * the generated shape isn't what the provider needs (rare). Once
   * registered, the stored tool always carries a resolved `inputSchema`
   * (see `RegisteredTool`), so dispatch/catalogue read it unconditionally.
   * Generated or hand-written, it is passed through `compactInputSchema`
   * at registration, so the stored schema is the compact model-facing one.
   */
  readonly inputSchema?: ToolInputSchema;
  readonly handler: (ctx: ExecutionContext, input: I, toolCtx: ToolContext) => Promise<ToolResult>;
  /**
   * Issue #1260 — for a READ tool: the draft entities a successful call
   * showed the AI in full (from the input and the result's `value`). The
   * dispatcher records them as seen by the caller's chat, which is what
   * clears a draft conflict naming this tool (`locks.ts` draftRereadHint).
   * Only declare what the result really shows: a recorded read lets the
   * next write of the entity overwrite another chat's change.
   */
  readonly draftReads?: (input: I, value: unknown, ctx: ExecutionContext) => readonly DraftRead[];
}

/**
 * A tool after registration: `inputSchema` is guaranteed present (resolved
 * from the hand-written value or generated from `schema`). Everything
 * downstream of `register` — dispatch, `catalogue`, `formatToolArgError` —
 * reads it unconditionally, so it operates on this narrowed shape.
 */
type RegisteredTool = Omit<ToolDefinitionWithHandler<unknown>, "inputSchema"> & {
  readonly inputSchema: ToolInputSchema;
};

/**
 * issue #106 (step-13 round-4) — build an AI-actionable argument-rejection
 * message instead of dumping raw Zod issues.
 *
 * When the provider emits a tool call the Zod `schema` rejects, the AI's only
 * recovery path is the error string we hand back. A raw `JSON.stringify(issues)`
 * dump ("unrecognized_keys [...]") tells the model *what* failed but not *what
 * shape to emit instead*, so it has to guess — exactly the round-trip CLAUDE.md
 * §11 ("failure surfaces are AI-actionable") and §1A (don't punt) tell us to
 * close. We translate the common Zod codes to plain instructions AND append the
 * tool's expected argument shape (required + optional property names) derived
 * from its static JSON `inputSchema`, so the model can re-emit a valid call in
 * one turn without a human round-trip.
 *
 * The static `inputSchema` is authoritative for the *key set* even when a tool
 * uses a per-turn `describeSchema` (those only narrow value enums, never the
 * allowed keys), so a key-level error like `unrecognized_keys` is always
 * described correctly here.
 */

/**
 * issue #106 (step-13 round-6, opt 5) — describe the allowed forms of a
 * polymorphic (`oneOf`/`anyOf`) argument from its JSON schema, so an
 * `invalid_union` rejection can say "expected \"top\" | \"bottom\", or an
 * integer 0..1000" instead of the bare "Invalid input" Zod emits for a union.
 * Returns null when the schema isn't a recognizable union (caller falls back
 * to the raw message).
 */
/**
 * #1185 — the JSON Schema of the argument at a Zod issue path, nested
 * ones included (`modules.0.moduleId`): array indices step into `items`,
 * keys into `properties` (of the schema or of one of its union branches),
 * `$ref`s into the root `$defs`. Null when the path leaves the schema.
 */
function schemaAtPath(root: ToolInputSchema, path: readonly PropertyKey[]): unknown {
  const defs = (root.$defs ?? {}) as Record<string, unknown>;
  const deref = (node: unknown): unknown => {
    const ref = (node as { $ref?: unknown } | null)?.$ref;
    if (typeof ref === "string" && ref.startsWith("#/$defs/")) return defs[ref.slice(8)];
    return node;
  };
  let cur: unknown = root;
  for (const key of path) {
    cur = deref(cur);
    if (!cur || typeof cur !== "object") return null;
    const node = cur as {
      items?: unknown;
      properties?: Record<string, unknown>;
      oneOf?: unknown[];
      anyOf?: unknown[];
    };
    if (typeof key === "number") {
      cur = node.items ?? null;
      continue;
    }
    const k = String(key);
    const branches = [node, ...(node.oneOf ?? []), ...(node.anyOf ?? [])].map(deref);
    cur =
      branches
        .map((b) => (b as { properties?: Record<string, unknown> } | null)?.properties?.[k])
        .find((p) => p !== undefined) ?? null;
  }
  return deref(cur);
}

function describeAllowedForms(propSchema: unknown): string | null {
  if (!propSchema || typeof propSchema !== "object") return null;
  const branches =
    (propSchema as { oneOf?: unknown[] }).oneOf ?? (propSchema as { anyOf?: unknown[] }).anyOf;
  if (!Array.isArray(branches) || branches.length === 0) return null;
  const parts: string[] = [];
  for (const b of branches) {
    if (!b || typeof b !== "object") continue;
    const branch = b as {
      enum?: unknown[];
      type?: string;
      format?: string;
      minimum?: number;
      maximum?: number;
      required?: unknown[];
    };
    if (Array.isArray(branch.enum)) {
      parts.push(branch.enum.map((v) => JSON.stringify(v)).join(" | "));
    } else if (branch.type === "string" && typeof branch.format === "string") {
      parts.push(`a ${branch.format} string`);
    } else if (branch.type === "object" && Array.isArray(branch.required)) {
      parts.push(`an object {${branch.required.map((k) => `"${String(k)}": …`).join(", ")}}`);
    } else if (branch.type === "integer" || branch.type === "number") {
      const lo = typeof branch.minimum === "number" ? branch.minimum : null;
      const hi = typeof branch.maximum === "number" ? branch.maximum : null;
      parts.push(
        lo !== null && hi !== null ? `an ${branch.type} ${lo}..${hi}` : `a ${branch.type}`,
      );
    } else if (typeof branch.type === "string") {
      parts.push(`a ${branch.type}`);
    }
  }
  return parts.length > 0 ? parts.join(", or ") : null;
}

/**
 * Keys that signal "I want to nest / repeat sub-content" — the classic wrong
 * reach on a module-authoring tool. When the model wants a header that contains
 * a nav, or a footer with repeating columns, it tends to invent one of these
 * keys instead of using the module's `fields` array (CLAUDE.md §1A: repeating
 * content is a list field, never a bespoke `children` argument). The dispatcher
 * rejects the unknown key; without naming the real mechanism the model just
 * re-sends the same key and burns the loop. Matched case-insensitively.
 */
const NESTING_INTENT_KEYS = new Set([
  "children",
  "child",
  "submodules",
  "sub_modules",
  "childmodules",
  "child_modules",
  "modules",
  "module",
  "modulelist",
  "module_list",
  "items",
  "nav",
  "navitems",
  "nav_items",
  "navigation",
  "navlinks",
  "nav_links",
  "links",
  "linklist",
  "link_list",
  "menu",
  "menuitems",
  "menu_items",
  "list",
  "rows",
  "cards",
  "columns",
]);

/**
 * When the model passed a nesting-intent key (e.g. `children`) to a
 * module-authoring tool (one whose schema exposes a `fields` array), return the
 * concrete mechanism it should use instead — so it switches to a `fields` entry
 * on the FIRST retry rather than re-sending the rejected key. Returns null when
 * no unrecognized key signals nesting intent, or the tool has no `fields`
 * property (the hint would be irrelevant / misleading).
 */
function nestingIntentHint(
  issues: readonly z.ZodIssue[],
  inputSchema: ToolInputSchema,
): string | null {
  const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
  if (!("fields" in props)) return null;
  const flagged: string[] = [];
  for (const issue of issues) {
    if (issue.code !== "unrecognized_keys") continue;
    for (const key of issue.keys) {
      if (NESTING_INTENT_KEYS.has(key.toLowerCase())) flagged.push(key);
    }
  }
  if (flagged.length === 0) return null;
  const keyList = flagged.map((k) => `\`${k}\``).join(", ");
  return (
    `You passed ${keyList} to nest repeating or sub-content — this tool has no such argument. ` +
    `Nesting is expressed as an entry in the \`fields\` array, NOT a top-level key:\n` +
    `- a list of links this module owns → one local \`list\` field with its entries as \`default\`, e.g. ` +
    `\`{name:"links",kind:"list",listType:"links",label:"Links",default:[{node:"link",values:{label:"Home",link:{href:"/"}}}]}\` (each internal \`href\` must be the path of a page that exists), ` +
    `rendered in the HTML with \`{{#links}}<a href="{{link}}">{{label}}</a>{{/links}}\`;\n` +
    // closed #1175 — the hint used to show a local entries default next to
    // "site navigation is a shared list: bind:shared"; following both
    // produced the "a shared default is caelo:list/<id>" error.
    `- site navigation (a menu every page shows) → a SHARED list: create it with \`upsert_lists_many\`, then \`{name:"nav",kind:"list",listType:"menu",label:"Navigation",bind:"shared",list:"caelo:list/<id>"}\` — entries live in the list, never in \`default\`;\n` +
    `- a list of plain strings (tags, bullets) → one \`list\` field with \`listType:"texts"\` and a \`default\` of entries, rendered with \`{{#name}}…{{text}}…{{/name}}\`;\n` +
    `- repeating rich sub-modules (cards with image + title + body) → one \`module-list\` field ` +
    `(note: \`module\`/\`module-list\` need a content_instance to fill them, so they do NOT render on layout/template chrome — use a \`list\` field there).\n` +
    `Move the nesting into a \`fields\` entry and drop ${keyList}.`
  );
}

/**
 * Above this, the full JSON Schema is dropped in favour of the per-property
 * summary alone. A schema this large belongs to a tool the model almost
 * certainly has loaded (the big authoring tools are in the preloaded core);
 * pasting it into a failure would cost more than it repairs.
 */
const FULL_SCHEMA_MAX_CHARS = 6000;

/**
 * A JSON Schema node's type as one phrase. An array names its entries'
 * type too (#1321: `remove` read as a bare "array", and the model sent one
 * path where a list of paths was expected); a nested array reads
 * "array of array of (string | integer)".
 */
function describeSchemaType(raw: unknown, depth = 0): string {
  const def = (raw ?? {}) as { type?: unknown; items?: unknown };
  // A nullable field's type is a list (`["integer", "null"]`) after the
  // model-facing compaction.
  const type =
    typeof def.type === "string"
      ? def.type
      : Array.isArray(def.type)
        ? def.type.join(" | ")
        : "any";
  if (type !== "array" || depth >= 2 || def.items === undefined || Array.isArray(def.items)) {
    return type;
  }
  const inner = describeSchemaType(def.items, depth + 1);
  if (inner === "any") return type;
  const union = inner.includes(" | ") && !inner.startsWith("array of ");
  return `array of ${union ? `(${inner})` : inner}`;
}

/** One line per argument: name, type, required, and the schema's own blurb. */
function describeProperties(inputSchema: ToolInputSchema): string[] {
  const props = (inputSchema.properties ?? {}) as Record<string, unknown>;
  const required = new Set(
    Array.isArray(inputSchema.required) ? (inputSchema.required as string[]) : [],
  );
  return Object.entries(props).map(([key, raw]) => {
    const def = (raw ?? {}) as { description?: unknown; enum?: unknown };
    // A nullable field's enum carries `null` after the compaction.
    const type = describeSchemaType(raw);
    const enums = Array.isArray(def.enum) ? ` (one of: ${def.enum.map(String).join(" | ")})` : "";
    const blurb =
      typeof def.description === "string" && def.description.length > 0
        ? ` — ${def.description.slice(0, 160)}`
        : "";
    return `- \`${key}\` (${type}${required.has(key) ? ", required" : ", optional"})${enums}${blurb}`;
  });
}

/**
 * A DEFERRED tool (Anthropic tool search, `deferLoading: true`) is advertised
 * to the model by NAME only — its schema is not in context until the model
 * loads it. Called from the name alone, the arguments arrive empty, and naming
 * the required keys cannot repair that: the model still does not know the shape
 * of a nested argument, only that it is required. A live migrate chat looped on
 * exactly this, emitting `offer_choices` with `{}` twice in a row.
 *
 * So when the call carried nothing, hand back the actual JSON Schema. The tool
 * result rides the SAME turn's history, so the definition is available for the
 * retry without a tool-search round-trip — and without materialising the tool
 * in the catalogue, which would rewrite the cached tool prefix for the rest of
 * the turn.
 *
 * It states the situation and supplies the schema; it does not tell the model
 * what to do next. Deciding that is the model's job, and a directive here would
 * be one more instruction competing with the ones that matter.
 */
function schemaRecoveryBlock(inputSchema: ToolInputSchema, calledEmpty: boolean): string {
  if (!calledEmpty) return "";
  const json = JSON.stringify(inputSchema, null, 2);
  if (json.length > FULL_SCHEMA_MAX_CHARS) return "";
  return (
    "This call carried NO arguments, which happens when the tool's definition " +
    "was never loaded into context. Here it is:\n" +
    `\`\`\`json\n${json}\n\`\`\`\n`
  );
}

/** The value at a Zod issue path inside the raw tool arguments. */
function valueAtPath(args: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = args;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

function formatToolArgError(
  name: string,
  issues: readonly z.ZodIssue[],
  inputSchema: ToolInputSchema,
  args?: unknown,
): string {
  const lines = issues.slice(0, MAX_ARG_ISSUES_SHOWN).map((issue) => {
    const path = formatErrorPath(
      issue.path.filter((s): s is string | number => typeof s !== "symbol"),
    );
    switch (issue.code) {
      case "unrecognized_keys": {
        // #1151 — say WHERE: a key nested in `page` or `modules[i]` is not a
        // top-level argument, and the property list below is top-level only.
        const keys = issue.keys.map((k) => `\`${k}\``).join(", ");
        const them = issue.keys.length > 1 ? "those keys" : "that key";
        return issue.path.length === 0
          ? `Unrecognized argument(s): ${keys} — this tool does not accept ${them}.`
          : `\`${path}\`: unrecognized key(s) ${keys} — \`${path}\` does not accept ${them}.`;
      }
      case "invalid_type":
        return `\`${path}\`: expected ${issue.expected} (${issue.message}).`;
      case "invalid_union": {
        // Zod emits a bare "Invalid input" for a failed union; surface the
        // allowed forms from the arg's JSON schema so the model can re-emit.
        // #1185 — resolved along the whole path, so a nested argument
        // (`modules.0.moduleId`) names its forms too.
        const forms = describeAllowedForms(schemaAtPath(inputSchema, issue.path));
        const last = issue.path[issue.path.length - 1];
        const value = valueAtPath(args, issue.path);
        const mint =
          last === "moduleId" && (value === null || value === "")
            ? " To mint a new module instead, omit `moduleId` and pass the module itself (displayName, html, fields …)."
            : "";
        return forms
          ? `\`${path}\`: invalid value — expected ${forms}.${mint}`
          : `\`${path}\`: ${issue.message} (did not match any allowed form for this argument).${mint}`;
      }
      case "invalid_format": {
        // #1089 — a bare "Invalid UUID" does not say which character is off,
        // so the model re-sent the same reconstructed id.
        const problem =
          issue.format === "uuid" ? describeMalformedUuid(valueAtPath(args, issue.path)) : null;
        return problem
          ? `\`${path}\`: ${problem}. ${COPY_ID_EXACTLY_HINT}`
          : `\`${path}\`: ${issue.message}`;
      }
      default:
        return `\`${path}\`: ${issue.message}`;
    }
  });

  // The argument STRUCTURE, not just the key names. A bare "required: `question`,
  // `options`" leaves the model guessing at every nested shape, which is how a
  // rejected call gets re-sent almost unchanged.
  const propertyLines = describeProperties(inputSchema);
  const shape = propertyLines.length
    ? `Arguments for \`${name}\`:\n${propertyLines.join("\n")}`
    : `\`${name}\` takes no arguments.`;

  // `{}` (or nothing at all) is the signature of a tool called without its
  // definition in context — see schemaRecoveryBlock.
  const calledEmpty =
    args === undefined ||
    args === null ||
    (typeof args === "object" && Object.keys(args as object).length === 0);

  // When an unrecognized key signals nesting intent (e.g. `children`), name the
  // real mechanism (a `fields` list entry) so the model switches approach on
  // the first retry instead of re-sending the rejected key until the loop cap.
  const nesting = nestingIntentHint(issues, inputSchema);

  const more =
    issues.length > MAX_ARG_ISSUES_SHOWN ? [`+${issues.length - MAX_ARG_ISSUES_SHOWN} more`] : [];
  return (
    `invalid arguments for ${name}:\n` +
    [...lines, ...more].map((l) => `- ${l}`).join("\n") +
    `\n${shape}\n` +
    schemaRecoveryBlock(inputSchema, calledEmpty) +
    (nesting ? `${nesting}\n` : "") +
    "Change only the values listed above (remove unrecognized keys); everything else in the call is fine. Do not ask the operator."
  );
}

/** Schema issues rendered as text per call; `errors[]` carries every one. */
const MAX_ARG_ISSUES_SHOWN = 20;

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();
  /**
   * Sources of tools that come and go at runtime (data import kinds follow
   * their plugin, docs/data-imports.md). Read on every lookup, so a tool is
   * absent the moment its source drops it.
   */
  readonly #sources: Array<() => readonly ToolDefinitionWithHandler<unknown>[]> = [];
  readonly #compiled = new WeakMap<ToolDefinitionWithHandler<unknown>, RegisteredTool>();

  register<I>(tool: ToolDefinitionWithHandler<I>): void {
    this.#tools.set(tool.name, this.#compile(tool as ToolDefinitionWithHandler<unknown>));
  }

  /**
   * Add a source of runtime tools. A source must return the same object for
   * an unchanged tool (memoise it), so its compiled schema is reused and the
   * catalogue stays byte-identical across turns. A runtime tool never
   * replaces a registered one of the same name.
   */
  provide(source: () => readonly ToolDefinitionWithHandler<unknown>[]): void {
    this.#sources.push(source);
  }

  // issue #251 (WS5) — resolve the provider-facing inputSchema once: use
  // the hand-written value when present, otherwise derive it from the Zod
  // `schema`. This makes the Zod schema the single source of truth for the
  // common case while leaving an escape hatch. Both then go through the
  // model-facing compaction (flattened unions, no Zod artifacts): a wider,
  // smaller schema for the provider, while the Zod parse at dispatch keeps
  // validating exactly as strictly.
  #compile(tool: ToolDefinitionWithHandler<unknown>): RegisteredTool {
    const done = this.#compiled.get(tool);
    if (done) return done;
    const inputSchema = compactInputSchema(tool.inputSchema ?? generateInputSchema(tool.schema));
    const registered: RegisteredTool = { ...tool, inputSchema };
    this.#compiled.set(tool, registered);
    return registered;
  }

  /** Registered tools, then the runtime tools the sources hold now. */
  #all(): Map<string, RegisteredTool> {
    if (this.#sources.length === 0) return this.#tools;
    const all = new Map(this.#tools);
    for (const source of this.#sources)
      for (const tool of source()) if (!all.has(tool.name)) all.set(tool.name, this.#compile(tool));
    return all;
  }

  /**
   * The registered tool for `name`. A retired name (retired-tools.ts)
   * resolves to the tool that replaced it, so metadata reads (approver
   * permissions, `needsApproval`, `usesInstallAi`) for an old-name call see
   * the tool that will actually run. Retired names never appear in
   * {@link list} or {@link catalogue}.
   */
  get(name: string): RegisteredTool | undefined {
    const tools = this.#all();
    const exact = tools.get(name);
    if (exact) return exact;
    const live = liveToolNameFor(name);
    if (live === name) return undefined;
    console.warn(`[tool.alias-used] ${name} -> ${live} (lookup)`);
    return tools.get(live);
  }

  /**
   * All registered tools, with their resolved `inputSchema`. Read-only view
   * for callers that need to iterate the catalogue's definitions (e.g. the
   * schema-generation contract test) rather than the provider-shaped
   * projection `catalogue` returns.
   */
  list(): readonly RegisteredTool[] {
    return [...this.#all().values()];
  }

  /**
   * Provider-shaped tool catalogue for `GenerateInput.tools`. STATIC by
   * design (2026-07): byte-identical across turns so the Anthropic
   * tools-prefix cache survives page switches and structural writes.
   */
  catalogue(): {
    name: string;
    description: string;
    inputSchema: ToolInputSchema;
    approvalMode?: "user-approval";
    gated?: GatedToolSpec;
  }[] {
    return [...this.#all().values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      // Plan B — carry the gate markers so the chat-runner can attach the
      // SDK `execute` (propose+execute_proposal). Static per tool, so the
      // catalogue stays byte-identical across turns (cache-safe).
      ...(t.approvalMode ? { approvalMode: t.approvalMode } : {}),
      ...(t.gated ? { gated: t.gated } : {}),
    }));
  }

  async dispatch(
    requestedName: string,
    rawArgs: unknown,
    ctx: ExecutionContext,
    toolCtx: ToolContext,
  ): Promise<ToolResult> {
    // Retired names and renamed bulk keys (retired-tools.ts) resolve to the
    // live tool and its current argument shape, logged, before anything
    // else — so every caller (chat, Power-MCP, subagents, approval
    // re-dispatch) gets the same answer for an old-name call.
    const tools = this.#all();
    const resolved = resolveToolCall(requestedName, rawArgs, (n) => tools.has(n), "dispatch");
    const tool = resolved ? tools.get(resolved.name) : undefined;
    if (!resolved || !tool) {
      return { ok: false, content: `unknown tool: ${requestedName}`, failureKind: "UnknownTool" };
    }
    const name = resolved.name;
    // issue #251 (WS5) — repair provider-side encoding damage
    // (stringified scalars/objects, findings F11/F12/F17) BEFORE the
    // strict Zod parse. Guided by the declared inputSchema; never
    // invents values. Coercions are logged as #245 telemetry: the
    // repair is the seatbelt, the emitter is still the bug to find.
    const normalized = normalizeToolArgs(resolved.args, tool.inputSchema);
    if (normalized.coercedPaths.length > 0) {
      console.warn(
        `[tool.args-coerced] ${name}: repaired ${normalized.coercedPaths.join(", ")} (issue #245 telemetry)`,
      );
    }
    const parsed = tool.schema.safeParse(normalized.args);
    if (!parsed.success) {
      // issue #106 — hand back an AI-actionable shape (named problem + the
      // tool's expected argument set) so the model self-corrects in one turn
      // rather than guessing or punting to the operator. See formatToolArgError.
      return {
        ok: false,
        content: formatToolArgError(name, parsed.error.issues, tool.inputSchema, normalized.args),
        failureKind: "InvalidArguments",
        errors: zodIssuesToErrorDetails(parsed.error.issues),
        call: { name, args: normalized.args },
      };
    }
    // v0.6.0 W5 — approval gate. When the tool declares
    // `needsApproval(input, ctx) === true`, the dispatcher persists a
    // pending row to `tool_approval_actions` (via the `tool_approvals.queue`
    // op) and returns the canonical "Queued proposal <uuid>:" string
    // so ChatPanel's existing ProposeCard renderer parses + renders
    // the inline Approve / Reject buttons. The Approve action at
    // /settings/tool-approvals/pending atomically claims the row and
    // dispatches the tool with the persisted args.
    //
    // The gate applies to AI actors only. The approve action re-dispatches
    // the SAME tool with the Owner's (human) context — that dispatch IS the
    // approved execution, so gating it again would just queue a fresh
    // proposal for the click that was already given (an unconditional
    // predicate like set_migration_budget's would loop forever).
    if (tool.needsApproval && ctx.actorKind === "ai") {
      // #588 — fail closed. Only an explicit `false` lets the call run
      // unapproved; a throw, a rejection or a non-boolean verdict means
      // the gate cannot vouch for the call, so it asks for the click.
      let gated = true;
      try {
        const verdict: unknown = await tool.needsApproval(parsed.data, ctx, toolCtx);
        if (typeof verdict !== "boolean") {
          console.error(
            `[tool.needsApproval] ${name} returned a non-boolean (${typeof verdict}) — requiring approval`,
          );
        }
        gated = verdict !== false;
      } catch (err) {
        console.error(`[tool.needsApproval] ${name} threw — requiring approval (fail closed)`, err);
        gated = true;
      }
      if (gated) {
        let preview: Record<string, unknown> = {
          tool: name,
          args: parsed.data as Record<string, unknown>,
        };
        if (tool.buildApprovalPreview) {
          try {
            preview = await tool.buildApprovalPreview(parsed.data, ctx, toolCtx);
          } catch (err) {
            console.error(`[tool.buildApprovalPreview] ${name} threw — using default preview`, err);
          }
        }
        // Out-of-chat dispatches (tests, plugin-host calls) lack a
        // real adapter + registry. The persistence path requires both,
        // so we emit a deliberately NON-canonical content string
        // (no "Queued proposal <uuid>:" prefix) so ProposeCard's
        // regex `/^Queued proposal ([0-9a-f-]{36}):/` skips it and
        // never renders an Approve button that would 400 on click.
        // Production callers always have adapter + registry set by the
        // chat-runner, so this fallback only affects tests + plugin-
        // host calls; plugin-host doesn't render through ProposeCard
        // anyway, so the "no-button" outcome is fine.
        const hasContext = toolCtx.adapter !== undefined && toolCtx.registry !== undefined;
        if (!hasContext) {
          const previewSummary = JSON.stringify(preview).slice(0, 400);
          return {
            ok: true,
            content:
              `[needs-approval, non-persisted] ${name} would queue for Owner approval ` +
              `(${previewSummary}). Out-of-chat dispatch — no Approve UI available.`,
          };
        }
        // Persist via the Query API so the Approve button has
        // something to look up.
        try {
          const queueRes = await execute(
            toolCtx.registry,
            toolCtx.adapter,
            ctx,
            "tool_approvals.queue",
            {
              toolName: name,
              args: parsed.data as Record<string, unknown>,
              preview,
              ...(toolCtx.chatSessionId ? { chatSessionId: toolCtx.chatSessionId } : {}),
            },
          );
          if (queueRes.ok) {
            const proposalId = (queueRes.value as { proposalId: string }).proposalId;
            const previewSummary = JSON.stringify(preview).slice(0, 400);
            // Canonical "Queued proposal <uuid>: <summary>." shape so
            // ProposeCard's PROPOSAL_CONTENT_PATTERN regex matches +
            // renders the inline Approve / Reject card.
            return {
              ok: true,
              content:
                `Queued proposal ${proposalId}: ${name} — needs Owner approval (${previewSummary}). ` +
                `Approve it on the proposal card in this chat (queue: /settings/tool-approvals/pending).`,
            };
          }
          // Queue insert failed — emit a non-canonical fallback so the
          // operator sees the failure rather than silently letting the
          // gated action through.
          console.error("[tool.needsApproval] tool_approvals.queue failed", {
            tool: name,
            error: queueRes.error,
          });
          return {
            ok: false,
            content: `tool ${name} needs approval but the proposal could not be queued; refusing to run. Try again later.`,
          };
        } catch (err) {
          console.error("[tool.needsApproval] queue call threw", { tool: name, err });
          return {
            ok: false,
            content: `tool ${name} needs approval and the queue path errored; refusing to run.`,
          };
        }
      }
    }
    const readStartedAt = new Date().toISOString();
    const result = await tool.handler(ctx, parsed.data, toolCtx);
    if (result.ok && tool.draftReads) {
      const note = await recordDraftReads(
        ctx,
        toolCtx,
        tool.draftReads(parsed.data, result.value, ctx),
        readStartedAt,
      );
      return note === null ? result : { ...result, content: result.content + note };
    }
    if (result.ok) return result;
    // #1264 — the one place every tool's failure passes: op names a hint
    // carries become the tools the AI can call. Successful results stay
    // untouched (they may quote site content verbatim).
    return {
      ...result,
      content: toolNamesIn(result.content),
      ...(result.nextAction
        ? { nextAction: { ...result.nextAction, reason: toolNamesIn(result.nextAction.reason) } }
        : {}),
      call: { name, args: normalized.args },
    };
  }
}
