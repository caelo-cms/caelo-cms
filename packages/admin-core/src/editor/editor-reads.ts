// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — the editor's loads as composed reads: one transaction per
 * loader level instead of one per read.
 *
 * Opening Live Edit ran about thirty operations a page, each in its own
 * transaction (BEGIN, the identity, the projection-dirty check, COMMIT:
 * four statements before any work). CLAUDE.md §11: a fixed chain of calls
 * belongs inside one operation. These operations run the chain the
 * loaders ran, with the same operations' handlers (`callWithin`, the
 * checks `execute()` makes), in one read-only transaction:
 *
 * - `admin_shell.read`: the authenticated layout's AI mode and spend badge;
 * - `editor.read_open`: Live Edit's first paint — the page in main's view,
 *   the overlay preference, the operator's chats, the chat to open, the
 *   page again in that chat's view, the chat's newest transcript page, the
 *   AI mode, the workflow chips and the site identity a first run needs.
 *
 * Writes stay with the loader: when no chat can be opened the answer says
 * so (`activeChat: null`) and the loader creates one, then reads again.
 * Each answer equals what the reads it replaces answered on their own
 * (`editor-reads.integration.test.ts`).
 */

import {
  callWithin,
  defineOperation,
  type QueryError,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext, Result } from "@caelo-cms/shared";
import { err, ok } from "@caelo-cms/shared";
import { z } from "zod";
import {
  getChatSessionOp,
  listChatSessionsOp,
  resolveChatSessionOp,
} from "../ops/chat/sessions.js";
import { listPagesOp } from "../ops/content/pages.js";
import { spendWindowOp } from "../ops/security/ai_calls.js";
import { getInstallAiModeOp } from "../ops/security/ai_providers.js";
import { getSiteDefaultsOp } from "../ops/site_defaults.js";
import { listSkillsOp } from "../ops/skills/skills.js";
import { skillsLoadedInChatsOp } from "../ops/skills/usage.js";
import { getUserPreferenceOp } from "../ops/user_preferences.js";
import {
  activePageScope,
  branchPageScope,
  type EditPage,
  pickScopedPage,
  toEditPage,
} from "./active-page.js";
import { offeredPluginWorkflows, type WorkflowSuggestion } from "./plugin-workflows.js";

/** Unwrap a composed call: an error ends the composed read with it. */
class ComposedReadError extends Error {
  constructor(readonly queryError: QueryError) {
    super("composed read failed");
  }
}

async function must<T>(call: Promise<Result<unknown, QueryError>>): Promise<T> {
  const r = await call;
  if (!r.ok) throw new ComposedReadError(r.error);
  return r.value as T;
}

/** Run `body`, answering a failed inner read with its error. */
async function composed<T>(body: () => Promise<T>): Promise<Result<T, QueryError>> {
  try {
    return ok(await body());
  } catch (e) {
    if (e instanceof ComposedReadError) return err(e.queryError);
    throw e;
  }
}

// ─── admin_shell.read ────────────────────────────────────────────────

/** The authenticated layout's reads (`(authed)/+layout.server.ts`). */
export const readAdminShellOp = defineOperation({
  name: "admin_shell.read",
  readOnly: true,
  readScope: "request",
  // Why human-only: the admin layout's own read on every authenticated page
  // load (the spend badge is a panel read, ai_calls.spend_window).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ spendDays: z.number().int().min(1).max(365) }).strict(),
  output: z.object({
    mode: z.enum(["provider", "mcp_only", "unset"]),
    /** Null when the spend read failed: the badge is best effort. */
    spend: z.object({ costMicrocents: z.number(), days: z.number() }).nullable(),
  }),
  handler: (ctx, input, tx) =>
    composed(async () => {
      const { mode } = await must<{ mode: "provider" | "mcp_only" | "unset" }>(
        callWithin(tx, getInstallAiModeOp, ctx, {}),
      );
      const spend = await callWithin(tx, spendWindowOp, ctx, { days: input.spendDays });
      return { mode, spend: spend.ok ? spend.value : null };
    }),
});

// ─── editor.read_open ────────────────────────────────────────────────

/** A chat session as `chat.list_sessions` lists it. */
export type EditorChatSession = z.infer<typeof listChatSessionsOp.output>["sessions"][number];

/** The page Live Edit opens, and the candidates the lookup read. */
export interface ResolvedEditPage {
  readonly page: EditPage | null;
  readonly candidates: EditPage[];
}

/** Pages read per step when the editor looks for the site's first page. */
const FIRST_PAGE_BATCH = 10;

/**
 * The page to open as `ctx` sees it, from a bounded lookup of the `?page=`
 * and home candidates (`scope`). When neither is found, the page composed
 * at "/" in this view (`site_defaults.get`'s `rootPageId`: a chat may have
 * renamed another page to home), else the site's first page — never the
 * whole page list (#1269).
 */
async function resolveActivePage(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  queryPage: string | null,
  scope: { pageIds?: string[]; paths?: string[] } | null,
): Promise<ResolvedEditPage> {
  const candidates = scope
    ? (await must<{ pages: EditPage[] }>(callWithin(tx, listPagesOp, ctx, scope))).pages.map(
        toEditPage,
      )
    : [];
  const page = pickScopedPage(candidates, queryPage);
  if (page) return { page, candidates };
  const defaults = await must<{ defaults: { rootPageId: string | null } | null }>(
    callWithin(tx, getSiteDefaultsOp, ctx, {}),
  );
  const rootPageId = defaults.defaults === null ? null : defaults.defaults.rootPageId;
  if (rootPageId) {
    const root = await must<{ pages: EditPage[] }>(
      callWithin(tx, listPagesOp, ctx, { pageIds: [rootPageId] }),
    );
    const found = root.pages.map(toEditPage)[0];
    if (found) return { page: found, candidates };
  }
  // `pages.list` applies its limit before the chat's pending deletes, so a
  // page can come back empty with more to follow: page on until one shows.
  let cursor: string | null = null;
  do {
    const next: { pages: EditPage[]; nextCursor: string | null } = await must(
      callWithin(tx, listPagesOp, ctx, {
        limit: FIRST_PAGE_BATCH,
        ...(cursor ? { cursor } : {}),
      }),
    );
    const found = next.pages.map(toEditPage)[0];
    if (found) return { page: found, candidates };
    cursor = next.nextCursor;
  } while (cursor !== null);
  return { page: null, candidates };
}

/**
 * The chat Live Edit opens: an explicit `?chat=` (page-bound, global or an
 * agent's), else the newest unpublished chat of the page, else the newest
 * unpublished global chat; null when none (the loader creates one).
 */
export function pickActiveChat<S extends { id: string; publishedAt: string | null }>(
  sessions: readonly S[],
  globalSessions: readonly S[],
  agentSessions: readonly S[],
  queryChat: string | null,
): S | null {
  return (
    sessions.find((s) => s.id === queryChat) ??
    globalSessions.find((s) => s.id === queryChat) ??
    // #1253 — an agent's chat opens only when named explicitly.
    agentSessions.find((s) => s.id === queryChat) ??
    sessions.find((s) => !s.publishedAt) ??
    globalSessions.find((s) => !s.publishedAt) ??
    null
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One page of a chat's transcript, as `chat.get_session` answers it. */
export type EditorTranscript = z.infer<typeof getChatSessionOp.output>;

/** What `editor.read_open` answers. */
export interface EditorOpenRead {
  /** The page in main's view; its id scopes the page's chats. */
  readonly main: ResolvedEditPage;
  /** The overlay layout preference (`user_preferences.get`), or why it failed. */
  readonly layoutPreference: Result<unknown, QueryError>;
  /** The operator's chats on the page, global chats and agents' chats, or why each failed. */
  readonly sessions: Result<EditorChatSession[], QueryError>;
  readonly globalSessions: Result<EditorChatSession[], QueryError>;
  readonly agentSessions: Result<EditorChatSession[], QueryError>;
  /** The chat to open; null when there is none and the loader must create one. */
  readonly activeChat: EditorChatSession | null;
  /** The rest needs the chat: null without one. */
  readonly opened: {
    /** The page in the chat's view. */
    readonly branch: ResolvedEditPage;
    /** The chat's newest transcript page; null when it could not be read. */
    readonly transcript: EditorTranscript | null;
    /** The `?chat=` that was not opened (archived or not this operator's), or null. */
    readonly queriedChat: { readonly title: string; readonly archivedAt: string | null } | null;
    readonly aiMode: "provider" | "mcp_only" | "unset";
    /** The workflow chips of new plugins (#519), or why they could not be read. */
    readonly workflowSuggestions: Result<WorkflowSuggestion[], QueryError> | null;
    /** The site's name and purpose, read when no page exists in the chat's view. */
    readonly identity: {
      readonly siteName: string | null;
      readonly sitePurpose: string | null;
    } | null;
  } | null;
}

/** The newest transcript page first paint shows (#1216: older pages load on demand). */
export const EDITOR_TRANSCRIPT_PAGE = 200;

/** Live Edit's first paint (`edit/+page.server.ts`), in one transaction. */
export const readEditorOpenOp = defineOperation({
  name: "editor.read_open",
  readOnly: true,
  readScope: "request",
  // Why human-only: Live Edit's own first paint; an agent reads the
  // site through its tools.
  actorScope: ["human"],
  database: "cms_admin",
  input: z
    .object({
      /** `?page=` of the URL. */
      queryPage: z.string().max(200).nullable(),
      /** `?chat=` of the URL. */
      queryChat: z.string().max(200).nullable(),
      /** Which plugin each loaded plugin skill belongs to (the running host's). */
      pluginSkills: z
        .array(z.object({ slug: z.string().min(1).max(120), plugin: z.string().min(1).max(120) }))
        .max(2000),
      /** The request's time, for which plugin workflows are still new. */
      now: z.string().datetime({ offset: true }),
    })
    .strict(),
  output: z.custom<EditorOpenRead>(),
  handler: (ctx, input, tx) =>
    composed(async (): Promise<EditorOpenRead> => {
      const main = await resolveActivePage(
        tx,
        ctx,
        input.queryPage,
        activePageScope(input.queryPage),
      );
      const layoutPreference = await callWithin(tx, getUserPreferenceOp, ctx, {
        key: "edit_overlay_layout",
      });
      const listed = async (filter: Record<string, unknown>) => {
        const r = await callWithin(tx, listChatSessionsOp, ctx, {
          includeArchived: false,
          ...filter,
        });
        return r.ok ? ok(r.value.sessions) : err(r.error);
      };
      const sessions = await listed({ pageId: main.page?.id ?? null, agentChats: "exclude" });
      const globalSessions = await listed({ pageId: null, agentChats: "exclude" });
      const agentSessions = await listed({ agentChats: "only" });
      const activeChat = pickActiveChat(
        sessions.ok ? sessions.value : [],
        globalSessions.ok ? globalSessions.value : [],
        agentSessions.ok ? agentSessions.value : [],
        input.queryChat,
      );
      const base = { main, layoutPreference, sessions, globalSessions, agentSessions, activeChat };
      if (activeChat === null) return { ...base, opened: null };

      const branchCtx: ExecutionContext = { ...ctx, chatBranchId: activeChat.chatBranchId };
      const branch = await resolveActivePage(
        tx,
        branchCtx,
        input.queryPage,
        branchPageScope(input.queryPage, main.candidates),
      );
      const transcriptR = await callWithin(tx, getChatSessionOp, ctx, {
        chatSessionId: activeChat.id,
        limit: EDITOR_TRANSCRIPT_PAGE,
      });
      const transcript = transcriptR.ok ? transcriptR.value : null;
      let queriedChat: { title: string; archivedAt: string | null } | null = null;
      if (input.queryChat && input.queryChat !== activeChat.id && UUID_RE.test(input.queryChat)) {
        const asked = await callWithin(tx, resolveChatSessionOp, ctx, {
          chatSessionId: input.queryChat,
        });
        if (asked.ok) {
          queriedChat = {
            title: asked.value.session.title,
            archivedAt: asked.value.session.archivedAt,
          };
        }
      }
      const { mode: aiMode } = await must<{ mode: "provider" | "mcp_only" | "unset" }>(
        callWithin(tx, getInstallAiModeOp, ctx, {}),
      );
      const chatOff = aiMode === "mcp_only";
      const userSpoke = (transcript?.messages ?? []).some((m) => m.role === "user");
      let workflowSuggestions: Result<WorkflowSuggestion[], QueryError> | null = null;
      if (!chatOff && !userSpoke) {
        const visible = await callWithin(tx, listSkillsOp, ctx, { status: "active" });
        if (visible.ok) {
          const pluginOf = new Map(input.pluginSkills.map((s) => [s.slug, s.plugin] as const));
          try {
            workflowSuggestions = ok(
              await offeredPluginWorkflows(
                visible.value.skills,
                pluginOf,
                new Date(input.now),
                async (slugs, since) =>
                  (
                    await must<{ loaded: string[] }>(
                      callWithin(tx, skillsLoadedInChatsOp, ctx, { slugs, since }),
                    )
                  ).loaded,
              ),
            );
          } catch (e) {
            if (!(e instanceof ComposedReadError)) throw e;
            workflowSuggestions = err(e.queryError);
          }
        }
      }
      let identity: { siteName: string | null; sitePurpose: string | null } | null = null;
      if (branch.page === null && !chatOff) {
        const defaults = await callWithin(tx, getSiteDefaultsOp, ctx, {});
        const d = defaults.ok
          ? (
              defaults.value as {
                defaults: { siteName: string | null; sitePurpose: string | null } | null;
              }
            ).defaults
          : null;
        identity = { siteName: d?.siteName ?? null, sitePurpose: d?.sitePurpose ?? null };
      }
      return {
        ...base,
        opened: { branch, transcript, queriedChat, aiMode, workflowSuggestions, identity },
      };
    }),
});
