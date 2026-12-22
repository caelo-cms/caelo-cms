// SPDX-License-Identifier: MPL-2.0

/**
 * Shared types for the ChatPanel surface. Imported by both
 * `lib/components/chat/ChatPanel.svelte` and the route loaders that
 * feed it (`/content/chat/[sessionId]/+page.server.ts` plus P6.7's
 * /edit overlay loader). Keeps the prop contract typed end-to-end so
 * wrappers don't reach for `as never`.
 */

export interface PinnedElement {
  moduleId: string;
  selector: string;
  label: string;
}

export interface ChatSession {
  id: string;
  title: string;
  chatBranchId: string;
  publishedAt: string | null;
  /** v0.10.8 — set by chat.merge_to_main on success; null until the
   *  chat has been Staged. Drives the toolbar's "Promote staging" vs
   *  "No pending changes" branch when branchChangeCount is 0. */
  lastStagedAt?: string | null;
  /** ISO timestamp of the last interaction; drives the history dropdown's relative time. */
  lastActiveAt?: string;
  /**
   * P6.7 — chips the human owner has locked across messages so the AI
   * sees them on every send within this session. Optional on the wire
   * because pre-P6.7 sessions have no column value yet.
   */
  pinnedElements?: PinnedElement[];
  /** P6.7.4 — page the chat is bound to (or null for cross-site chats). */
  pageId?: string | null;
  /** P6.7.4 — template the chat is bound to (or null). */
  templateId?: string | null;
  /** v0.2.54 — extended-thinking toggle state (default false). */
  extendedThinkingEnabled?: boolean;
  /** v0.2.54 — optional per-chat thinking budget; null = chat-runner default. */
  extendedThinkingBudgetTokens?: number | null;
  /**
   * Issue #1253 — set on an external agent's chat: the client app it works
   * for. Grouped per client in the chat list; never the operator's own chat.
   */
  agentClient?: string | null;
}

/**
 * A quick reply a new chat offers until its first user turn; a click sends
 * `message` as the operator's. `start`: the three entry points of a site
 * without pages. `workflow`: a newly activated plugin's workflow
 * (`lib/server/plugin-workflows.ts`).
 */
export interface ChatSuggestion {
  label: string;
  message: string;
  kind: "start" | "workflow";
}

export interface ChatModule {
  id: string;
  slug: string;
  displayName: string;
  html?: string;
}

export interface ChatMessage {
  previewSelection?: import("@caelo-cms/shared").PluginPreviewSelection;
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  /**
   * issue #29 — provenance for role='user' rows. "system" marks an
   * auto-injected status line (crawl-completion nudge, post-approval
   * continuation) the operator did not type; it renders as a muted,
   * centered status note instead of a "You:" bubble. "operator" / null /
   * undefined = the operator typed it.
   */
  origin?: "operator" | "system" | null;
  /** v0.2.46 — present on tool-role messages. Drives ToolCardRouter
   *  dispatch so tool results render as domain-specific cards instead
   *  of plain text blobs. Optional because pre-v0.2.46 chat_messages
   *  rows don't carry it (route loader can populate from tool_calls
   *  jsonb on the assistant message that produced the call). */
  toolName?: string;
  /** v0.2.46 — original tool-call arguments. The cards use selected
   *  fields (e.g. items for update_modules_many, hostname for propose_add_domain)
   *  to render richer summaries than the AI-supplied content string. */
  toolArgs?: Record<string, unknown>;
  /**
   * v0.2.54 — extended-thinking text for an assistant message.
   * Concatenation of every thinking block's text (signatures are
   * server-only). Rendered inside a collapsed details block above
   * the assistant content.
   */
  thinkingText?: string;
  /** Persisted on tool rows; pairs with an assistant turn's toolCalls
   *  entry — the reload path derives the tool NAME through it. */
  toolCallId?: string | null;
  /** Raw provider tool_calls on assistant rows ({id, name, …}[]). */
  toolCalls?: unknown;
  /** 'complete' | 'interrupted' (chat_messages.status). The transcript
   *  suppresses the bare empty prose bubble a tool-only turn would otherwise
   *  render, and shows an "interrupted" marker where a reply died. */
  status?: "complete" | "interrupted";
  /**
   * issue #190 — operator-attached images on user messages (`assetId`,
   * served from /_caelo/media), and issue #356 — images a tool produced,
   * on tool rows (`storageKey` under `chat-images/`, served by the chat's
   * own images route, #359). Exactly one of the two ids is set.
   */
  attachments?: { assetId?: string; storageKey?: string; mime: string; alt?: string }[] | null;
}
