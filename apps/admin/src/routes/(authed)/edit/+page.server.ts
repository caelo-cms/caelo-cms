// SPDX-License-Identifier: MPL-2.0

import {
  carryStage,
  describeError,
  type EditorOpenRead,
  editorQueryParam,
  executeBuild,
} from "@caelo-cms/admin-core";
import { loadedPlugins } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { type ExecutionContext, withoutSiteDataMarkers } from "@caelo-cms/shared";
import { error, fail, redirect } from "@sveltejs/kit";
import { groupAgentChats } from "#lib/agent-chat-groups.js";
import type { ChatMessage, ChatSession, ChatSuggestion } from "#lib/components/chat/types.js";
import {
  DEFAULT_LAYOUT,
  type OverlayLayout,
} from "#lib/components/edit/use-overlay-layout.svelte.js";
import { forDisplay, loadTranscriptPage, type StoredMessage } from "#lib/server/chat-transcript.js";
import { assertCsrfToken } from "#lib/server/csrf.js";
import type { EditPage } from "#lib/server/edit-active-page.js";
import { streamEditorParts } from "#lib/server/edit-streamed.js";
import { requirePermission, requireUser } from "#lib/server/guards.js";
import {
  BACK_TO_DRAFT_MESSAGE,
  pageIdsOf,
  publishLinkNotice,
  setPagesToDraft,
} from "#lib/server/link-notice.js";
import { opErrorMessage } from "#lib/server/op-error.js";
import { loadEditorToolbar } from "#lib/server/plugin-toolbar.js";
import { publishLiveFailure } from "#lib/server/publish-live-failure.js";
import { getQueryContext } from "#lib/server/query.js";
import { ServerTiming } from "#lib/server/server-timing.js";
import { stagedActionResult } from "#lib/server/stage-action-result.js";
import { describeStagedBuild } from "#lib/server/stage-result.js";
import { readStageSelection } from "#lib/server/stage-selection.js";
import type { Actions, PageServerLoad } from "./$types";

/**
 * issue #187 — the server-authored first assistant turn on untouched
 * installs. Three entry points, answered conversationally — the
 * operator never fills a form (CLAUDE.md §1A). Keep in sync with the
 * cold-start routing in admin-core's `formatSiteIdentityBlock`.
 */
const FIRST_RUN_WELCOME = [
  "**Welcome — let's set up your website.** I'm the AI that builds and runs this site with you: you describe, I do the work, you approve the big steps.",
  "",
  "Pick one of the options below, or just tell me in your own words:",
  "",
  "1. **You already have a website** — I'll look at it, we keep or refresh its design, and I migrate content and URLs.",
  "2. **Starting from scratch** — tell me what the site is for; I'll propose complete design directions and you pick.",
  "3. **You already have a design** — drop a mockup image or HTML into the chat and I'll build on exactly that.",
].join("\n");

/**
 * Quick-reply chips ChatPanel renders under the welcome until the
 * first user turn. Clicking SENDS the message — the entry-point
 * choice costs one click, not a typed paragraph (CLAUDE.md §1A).
 */
const FIRST_RUN_SUGGESTIONS: ChatSuggestion[] = [
  {
    kind: "start",
    label: "I already have a website",
    message: "I have an existing website that I'd like to migrate to Caelo.",
  },
  {
    kind: "start",
    label: "Start from scratch",
    message: "I'm starting from scratch — let's design a brand-new site.",
  },
  {
    kind: "start",
    label: "I already have a design",
    message: "I already have a design (mockup or HTML) that the site should be built on.",
  },
];

/**
 * #1102 — the notice for a `?chat=` Live Edit could not open: the chat was
 * archived (a discard archives too) or is not one this operator can open.
 * Names the chat that was opened instead. `queried` is that chat as
 * `editor.read_open` read it, null when it is not this operator's.
 */
function describeUnopenedChat(
  queried: { title: string; archivedAt: string | null } | null,
  openedTitle: string,
): string {
  const opened = `opened “${openedTitle}” instead`;
  if (queried?.archivedAt) {
    return `The chat “${queried.title}” was closed, so it can take no more changes; Live Edit ${opened}. Continue here, or pick or start another chat in the chat list.`;
  }
  return `The chat in this link was not found; Live Edit ${opened}. Continue here, or pick or start another chat in the chat list.`;
}

/**
 * #1201 — the caller's open chat on `pageId` (the one the per-page gate in
 * `chat.create_session` refuses a second chat for), loaded for Live Edit;
 * null when there is none or it cannot be read.
 */
async function resumeOpenPageChat(
  pageId: string,
  ctx: ExecutionContext,
): Promise<ChatSession | null> {
  const { adapter, registry } = getQueryContext();
  const active = await execute(registry, adapter, ctx, "chat.list_active_pages", {});
  if (!active.ok) return null;
  const held = (active.value as { pages: { pageId: string; chatSessionId: string }[] }).pages.find(
    (p) => p.pageId === pageId,
  );
  if (!held) return null;
  const session = await execute(registry, adapter, ctx, "chat.resolve_session", {
    chatSessionId: held.chatSessionId,
  });
  return session.ok ? (session.value as { session: ChatSession }).session : null;
}

/** The skills of the loaded plugins, for the workflow chips (#519). */
function loadedPluginSkills(): { slug: string; plugin: string }[] {
  return loadedPlugins
    .all()
    .flatMap((plugin) =>
      (plugin.definition.skills ?? []).map((skill) => ({ slug: skill.slug, plugin: plugin.slug })),
    );
}

/**
 * #1853 — Live Edit's first paint in one read-only transaction
 * (`editor.read_open`); a refusal fails the load with the op's reason
 * (CLAUDE.md §2).
 */
async function readOpen(
  ctx: ExecutionContext,
  queryPage: string | null,
  queryChat: string | null,
  resumeChat: string | null = null,
): Promise<EditorOpenRead> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, ctx, "editor.read_open", {
    // A value longer than any id names nothing: ignored, never a refusal.
    queryPage: editorQueryParam(queryPage),
    queryChat: editorQueryParam(queryChat),
    resumeChat,
    pluginSkills: loadedPluginSkills(),
    now: new Date().toISOString(),
  });
  if (!r.ok) {
    console.error("[edit] editor.read_open failed", { error: r.error });
    throw error(
      500,
      `Live Edit could not open: ${opErrorMessage(r.error, "editor.read_open failed")}.`,
    );
  }
  return r.value as EditorOpenRead;
}

/** The value of a read that may have failed: logged, and an empty list. */
function listedOrLogged<T>(
  r: { ok: true; value: T[] } | { ok: false; error: unknown },
  what: string,
  details: Record<string, unknown> = {},
): T[] {
  if (r.ok) return r.value;
  // v0.2.56 — the reason is logged, never swallowed: the auto-create below
  // would otherwise mask it.
  console.error(`[edit] chat.list_sessions (${what}) failed`, { ...details, error: r.error });
  return [];
}

/**
 * #1268 — first paint awaits only what it shows: the page, the chat and the
 * chat's newest transcript page. Everything else streams in
 * (`streamEditorParts`), so a slow read delays its own spot, not the editor.
 * The awaited steps' durations go out as `Server-Timing`.
 */
export const load: PageServerLoad = async ({ locals, url, setHeaders }) => {
  // Login lands everyone here (the chat IS the product). The rare
  // ops-only role without content.write gets the dashboard instead of
  // a 403 wall — /edit is a front door, not a fence.
  const editUser = requireUser(locals);
  if (!editUser.permissions.has("content.write")) throw redirect(303, "/");
  const { adapter, registry } = getQueryContext();
  const timing = new ServerTiming();
  const queryPage = url.searchParams.get("page");
  const queryChat = url.searchParams.get("chat");

  // #1853 — the page in main's view, the overlay preference, the
  // operator's chats (P6.7.4: page-bound and global; #1253: an agent's
  // chats apart), the chat to open, the page in that chat's view, its
  // newest transcript page, the AI mode and the first-run reads: one
  // read-only transaction (editor.read_open) instead of one per read.
  let read = await timing.time("open", () => readOpen(locals.ctx, queryPage, queryChat));
  const sessions = listedOrLogged(read.sessions, "page-bound", {
    activePageId: read.main.page?.id ?? null,
  });
  const globalSessions = listedOrLogged(read.globalSessions, "global");
  const agentSessions = listedOrLogged(read.agentSessions, "agents");
  const prefsR = read.layoutPreference;

  // No chat to resume (P6.7.4 / v0.3.23: an explicit `?chat=`, else the
  // newest unpublished chat of the page, else the newest unpublished global
  // chat — editor.read_open picks it): create a page-bound one, then read
  // again with it named.
  // #1201 — why the auto-create below was refused, when the op refused it
  // (a HandlerError carries an operator-readable reason). Turns the dead end
  // into a 409 that says what to do instead of a bare 500.
  let createRefusal: string | null = null;
  if (!read.activeChat) {
    const mainPage = read.main.page;
    const created = await timing.time("chat-create", () =>
      execute(registry, adapter, locals.ctx, "chat.create_session", {
        title: mainPage ? `Live edit · ${mainPage.slug}` : "Live edit",
        ...(mainPage ? { pageId: mainPage.id } : {}),
      }),
    );
    let resume: string | null = null;
    if (created.ok) {
      resume = (created.value as { chatSessionId: string }).chatSessionId;
    } else {
      // v0.2.56 — auto-create failed. Surfaces RLS rejections, FK
      // violations, missing columns post-migration, etc.
      console.error("[edit] chat.create_session failed", {
        activePageId: mainPage?.id ?? null,
        error: created.error,
      });
      if (created.error.kind === "HandlerError") {
        createRefusal = opErrorMessage(created.error, "the chat could not be created");
        // #1201 — the per-page gate refuses only for an open chat of this
        // operator on this page, and `chat.list_active_pages` lists exactly
        // that chat. The session lists above can miss it — another tab
        // created it in between, or newer published chats on the page
        // filled the list's 100 rows — so resume it from there instead of
        // failing.
        if (mainPage) resume = (await resumeOpenPageChat(mainPage.id, locals.ctx))?.id ?? null;
      }
    }
    if (resume !== null) {
      read = await timing.time("open-created", () =>
        readOpen(locals.ctx, queryPage, queryChat, resume),
      );
      if (!read.activeChat) {
        // v0.2.56 — the chat exists but the read-back did not find it:
        // almost always a schema-shape mismatch of the session rows.
        console.error("[edit] the chat to open was not found after its creation", {
          createdSessionId: resume,
        });
      }
    }
  }
  if (!read.activeChat && createRefusal) {
    // #1201 — a refusal is not a server fault: say why and where to go on.
    throw error(
      409,
      `Live Edit could not open a chat for this page: ${createRefusal}. Pick a chat in the chat list, or open Content → Changes to see every open chat with unstaged changes.`,
    );
  }
  const chat = read.activeChat;
  const opened = read.opened;
  if (!chat || !opened) {
    // v0.2.56 — was a silent 303 redirect to /content/chat (matching
    // the user's "clicking on live edit gets me to chat" report).
    // Replaced with a 500 that names the symptom + points the
    // operator at /settings/audit. Cloud Run stderr now has a
    // breadcrumb naming the failing op above.
    console.error("[edit] no active chat available — could not load OR create one", {
      sessionsLoaded: read.sessions.ok,
      globalSessionsLoaded: read.globalSessions.ok,
      activePageId: read.main.page?.id ?? null,
    });
    throw error(
      500,
      "Could not start a live-edit session — the chat ops returned no usable row. Check Cloud Run logs for `[edit]` stderr lines, or visit /settings/audit.",
    );
  }

  // v0.9.3 — branch-aware ctx so every downstream entity read (pages,
  // modules, translation-source lookup) includes rows the AI created on
  // this chat's branch.
  const ctxWithBranch: ExecutionContext = { ...locals.ctx, chatBranchId: chat.chatBranchId };

  // The page in the chat's view — on a fresh install the AI's new home
  // exists only on the branch. #1102 — an explicit `?chat=` that names no
  // open chat (archived, discarded, or not this operator's) is not
  // resumed; the notice says so instead of silently showing another
  // chat's branch (CLAUDE.md §2).
  const activePage: EditPage | null = opened.branch.page;
  const activePageId = activePage?.id ?? null;
  const chatNotice =
    queryChat && queryChat !== chat.id
      ? describeUnopenedChat(opened.queriedChat, chat.title)
      : null;
  const transcript = opened.transcript
    ? {
        messages: opened.transcript.messages.map((m) => forDisplay(m as StoredMessage)),
        hasMore: opened.transcript.hasMore,
      }
    : null;
  let messages: ChatMessage[] = transcript?.messages ?? [];
  let hasMoreMessages = transcript?.hasMore ?? false;

  // issue #187 — first-run welcome. On an untouched install (no pages,
  // no site identity) an empty chat is a dead end: the operator doesn't
  // know the three entry points exist. Seed ONE assistant message
  // presenting them, persisted via the normal message op so it renders,
  // survives reloads, and lands in the AI's own transcript context.
  // The `messages.length === 0` guard makes the seed idempotent per
  // chat; once identity or pages exist the branch never fires again.
  // #1460 — no AI key, no chat: a welcome that asks the operator to type
  // into it would be a dead end, and its chips would have nowhere to go.
  const chatOff = opened.aiMode === "mcp_only";
  let firstRunSuggestions: ChatSuggestion[] = [];
  let pluginSuggestions: ChatSuggestion[] = [];
  if (opened.workflowSuggestions?.ok) {
    // Only a new plugin's workflows are offered, and only until a chat
    // used the plugin (plugin-workflows.ts).
    pluginSuggestions = [...opened.workflowSuggestions.value];
    firstRunSuggestions = pluginSuggestions;
  } else if (opened.workflowSuggestions) {
    // Without the answer every new workflow would read as unused; the
    // chat opens without chips instead, and the log says why.
    console.error("[edit] workflow usage read failed", { error: opened.workflowSuggestions.error });
  }
  // No page in the chat's view at all: neither the lookup, the root nor
  // the first page of the site found one.
  if (activePage === null && !chatOff) {
    const identity = opened.identity;
    const untouched = !identity?.siteName && !identity?.sitePurpose;
    // Chips render until the FIRST user turn (also across reloads).
    // Not gated on `untouched`: an install can carry identity but zero
    // pages (wiped content, aborted migrate) — an empty chat there is
    // the same dead end (live-hit 2026-07-12). The seeded welcome
    // below KEEPS the untouched gate; its cold-start entry-point pitch
    // would be stale advice on an install with identity.
    if (!messages.some((m) => m.role === "user")) {
      firstRunSuggestions = [...pluginSuggestions, ...FIRST_RUN_SUGGESTIONS];
    }
    if (untouched && messages.length === 0) {
      const seeded = await execute(registry, adapter, locals.ctx, "chat.append_message", {
        chatSessionId: chat.id,
        role: "assistant",
        content: pluginSuggestions.length
          ? "**Welcome — what would you like to create?** Describe your goal, or choose one of the available workflows below. I'll guide you through it."
          : FIRST_RUN_WELCOME,
        // issue #303 — producer hint for the empty-content rejection.
        source: "first-run welcome seed (/edit)",
      });
      if (seeded.ok) {
        const reread = await loadTranscriptPage(locals.ctx, chat.id);
        if (reread) {
          messages = reread.messages;
          hasMoreMessages = reread.hasMore;
        }
      } else {
        console.error("[edit] first-run welcome seed failed", { error: seeded.error });
      }
    }
  }

  // Layout preference — default if unset.
  let layout: OverlayLayout = DEFAULT_LAYOUT;
  if (prefsR.ok) {
    const v = (prefsR.value as { value: unknown }).value;
    if (v && typeof v === "object") {
      layout = { ...DEFAULT_LAYOUT, ...(v as Partial<OverlayLayout>) };
    }
  }

  // The plugin places in the toolbar for the shown page, in this chat's
  // view. Streamed: plugin operations must not hold up the editor.
  const pluginToolbar = activePage
    ? loadEditorToolbar({
        permissions: editUser.permissions,
        pageId: activePage.id,
        chatBranchId: chat.chatBranchId,
        branchCtx: ctxWithBranch,
      })
    : Promise.resolve([]);

  const stream = streamEditorParts({
    ctx: locals.ctx,
    branchCtx: ctxWithBranch,
    chatSessionId: chat.id,
    activePage,
    mainCandidates: read.main.candidates,
  });

  setHeaders({ "server-timing": timing.header() });
  return {
    activePageId,
    /** #1268 — the shown page, so first paint needs no page list. */
    activePage,
    activeChat: chat,
    /** #1102 — why the `?chat=` in the URL was not opened, or null. */
    chatNotice,
    messages,
    hasMoreMessages,
    firstRunSuggestions,
    layout,
    /** P6.7.4 — chats bound to the active page (for the picker's "this page" group). */
    pageChats: sessions.map((s) => ({
      id: s.id,
      title: s.title,
      lastActiveAt: s.lastActiveAt,
      publishedAt: s.publishedAt,
    })),
    /** v0.2.14 — global chats (pageId IS NULL) for the picker's "global" group. */
    globalChats: globalSessions.map((s) => ({
      id: s.id,
      title: s.title,
      lastActiveAt: s.lastActiveAt,
      publishedAt: s.publishedAt,
    })),
    /** #1253 — external agents' chats, one group per client app. */
    agentChatGroups: groupAgentChats(
      agentSessions.map((s) => ({
        id: s.id,
        title: s.title,
        lastActiveAt: s.lastActiveAt,
        publishedAt: s.publishedAt,
        agentClient: s.agentClient ?? null,
      })),
    ).agents,
    /** The plugin places in the toolbar for the shown page (streamed). */
    pluginToolbar,
    // #1268 — streamed: each resolves to its value or why it failed.
    firstPages: stream.firstPages,
    recentPages: stream.recentPages,
    rootPage: stream.rootPage,
    modules: stream.modules,
    branchEditedModuleIds: stream.branchEditedModuleIds,
    branchChangeCount: stream.branchChangeCount,
    draftChats: stream.draftChats,
    deployState: stream.deployState,
    live: stream.live,
    pageSeo: stream.pageSeo,
  };
};

/**
 * /edit form actions. Stage (`?/stageAndDeployStaging`) builds the whole
 * site for staging; Publish live (`?/promoteToProduction`) ships that
 * staged build. Neither tells the build which pages changed (#1812): a
 * build always renders every page.
 */
export const actions: Actions = {
  /**
   * "+ New chat" creates a fresh page-bound OR global session and
   * redirects with `?chat=<id>` so the loader picks it up. An empty
   * `pageId` form value creates a global chat (pageId IS NULL); a
   * non-empty UUID binds the chat to that page so revisiting the page
   * later auto-resumes it.
   */
  newChat: async ({ request, locals, url }) => {
    requirePermission(locals, "content.write");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const pageId = String(form.get("pageId") ?? "");
    const isGlobal = pageId.length === 0;
    // Issue #620 — chats share the site draft; an experiment is explicit.
    const experiment = form.get("isolation") === "experiment";

    // v0.5.8 — per-page gate. If the page already has an open chat,
    // resume it instead of failing on the server-side reject. Keeps
    // the "+ New chat" button useful even when a stale tab created a
    // page-bound chat the user forgot about.
    if (!isGlobal) {
      const active = await execute(registry, adapter, locals.ctx, "chat.list_active_pages", {});
      if (active.ok) {
        const v = active.value as {
          pages: { pageId: string; chatSessionId: string }[];
        };
        const existing = v.pages.find((p) => p.pageId === pageId);
        if (existing) {
          const next = new URL(url);
          next.searchParams.set("chat", existing.chatSessionId);
          next.searchParams.set("page", pageId);
          throw redirect(303, `${next.pathname}${next.search}`);
        }
      }
    }

    const created = await execute(registry, adapter, locals.ctx, "chat.create_session", {
      title: experiment ? "Experiment" : isGlobal ? "Global chat" : "Page chat",
      ...(isGlobal ? {} : { pageId }),
      ...(experiment ? { isolation: "experiment" } : {}),
    });
    if (!created.ok) {
      // #1201 — a refusal names its reason and the next step; only an
      // unexpected failure stays a 500.
      return created.error.kind === "HandlerError"
        ? fail(409, { error: opErrorMessage(created.error, "Could not create chat.") })
        : fail(500, { error: "Could not create chat." });
    }
    const newId = (created.value as { chatSessionId: string }).chatSessionId;
    const next = new URL(url);
    next.searchParams.set("chat", newId);
    // Keep ?page= so the iframe still renders something even when the
    // chat itself is global (the user is editing layouts/menus while
    // looking at a representative page).
    if (!isGlobal) next.searchParams.set("page", pageId);
    throw redirect(303, `${next.pathname}${next.search}`);
  },
  /**
   * v0.9.9 — flip the active page's `status` between `draft` and
   * `published`. Drafts are LIVE-EDIT ONLY; Stage and Production
   * deploys filter to `status='published'` (see static-generator's
   * status filter). The toolbar toggle in /edit calls this so the
   * editor can ship a page (draft→published) or pull one back
   * (published→draft) without touching `pages.update` directly.
   *
   * v0.9.12 — calls the dedicated `pages.set_status` op (not
   * `pages.update`). The op does TWO writes in one tx:
   *
   *   1. UPDATE the live `pages` row so `pages.list` (and the toolbar
   *      badge) reflects the new status immediately.
   *   2. PATCH the latest branched `page_snapshots.state.status` for
   *      this page on the active chat's branch — without this,
   *      `chat.merge_to_main` UPSERTs from the stale snapshot at Stage
   *      and reverts the status back to whatever the AI's create-time
   *      snapshot had ('draft' by default).
   *
   * v0.9.11 only did (1) — the badge flipped but Stage reverted.
   * v0.9.10 only did (2) (via pages.update branched path) — Stage
   * worked but the badge stayed stale. The dedicated op covers both.
   */
  setPageStatus: async ({ request, locals }) => {
    requirePermission(locals, "content.write");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const pageId = String(form.get("pageId") ?? "");
    const status = String(form.get("status") ?? "");
    const chatBranchId = String(form.get("chatBranchId") ?? "");
    // Issue #620 — the write belongs to the active chat: on the shared draft
    // the branch alone does not say whose change it is.
    const chatSessionId = String(form.get("chatSessionId") ?? "");
    if (!pageId) return fail(400, { error: "missing pageId" });
    if (status !== "draft" && status !== "published") {
      return fail(400, { error: "status must be 'draft' or 'published'" });
    }
    const ctx: ExecutionContext = chatBranchId
      ? { ...locals.ctx, chatBranchId, ...(chatSessionId ? { chatTaskId: chatSessionId } : {}) }
      : locals.ctx;
    const r = await execute(registry, adapter, ctx, "pages.set_status", {
      pageId,
      status,
    });
    // Issue #569 — the form named a branch this operator may not see.
    if (!r.ok && r.error.kind === "BranchNotFound") return fail(404, { error: "Branch not found" });
    if (!r.ok) {
      // v0.10.4 — log full error to stderr so the Cloud Run operator can
      // see the underlying SQL/PG detail. The toast renders the stripped
      // describeError() version, which loses pgDetail.message when only
      // the bun-postgres `code` is set.
      console.error("[setPageStatus] op failed", {
        pageId,
        status,
        chatBranchId: chatBranchId || null,
        error: r.error,
      });
      return fail(500, { error: `Could not update status: ${describeError(r.error)}` });
    }
    // `ok` string is picked up by the (authed) layout's $effect to fire
    // a toast; pageId + status are returned so per-route consumers
    // could read them off `form` if needed.
    // #1240 — publishing is when a link problem starts to count: say so at
    // the click, not minutes later at the Stage. The status stands either way.
    if (status === "published") {
      const { notice, checkFailed } = await publishLinkNotice(ctx, [pageId]);
      return {
        ok: checkFailed
          ? `Page published, but its links could not be checked: ${checkFailed}`
          : "Page published.",
        pageId,
        status,
        linkNotice: notice,
      };
    }
    return { ok: "Page set to draft.", pageId, status };
  },
  /** #1240 — "Back to draft" on a link notice: the pages carrying the links. */
  setPagesToDraft: async ({ request, locals }) => {
    requirePermission(locals, "content.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const chatBranchId = String(form.get("chatBranchId") ?? "");
    const chatSessionId = String(form.get("chatSessionId") ?? "");
    const ctx: ExecutionContext = chatBranchId
      ? { ...locals.ctx, chatBranchId, ...(chatSessionId ? { chatTaskId: chatSessionId } : {}) }
      : locals.ctx;
    const failed = await setPagesToDraft(ctx, pageIdsOf(form));
    if (failed) return fail(500, { error: `Could not update status: ${failed}` });
    return { ok: BACK_TO_DRAFT_MESSAGE };
  },
  /**
   * #917 / #918 — in-place edits from the preview iframe: one or more
   * values of one placement (text, link target, image), written on the
   * active chat's branch through `page_module_content.patch_fields`
   * (snapshot, so chat Undo reverts it). `scope` answers "everywhere or
   * only here?" for shared content. The page posts here with fetch +
   * `applyAction`, so the layout's toast effect reports the outcome.
   */
  editFields: async ({ request, locals }) => {
    requirePermission(locals, "content.write");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const chatBranchId = String(form.get("chatBranchId") ?? "");
    const chatSessionId = String(form.get("chatSessionId") ?? "");
    let edits: unknown;
    try {
      edits = JSON.parse(String(form.get("edits") ?? ""));
    } catch {
      return fail(400, { error: "Not saved: the change could not be read." });
    }
    const scope = form.get("scope");
    const ctx: ExecutionContext = chatBranchId
      ? { ...locals.ctx, chatBranchId, ...(chatSessionId ? { chatTaskId: chatSessionId } : {}) }
      : locals.ctx;
    // The op's Zod schema validates the shape; a malformed post fails there.
    const r = await execute(registry, adapter, ctx, "page_module_content.patch_fields", {
      pageId: String(form.get("pageId") ?? ""),
      blockName: String(form.get("blockName") ?? ""),
      position: Number(form.get("position")),
      edits,
      ...(typeof scope === "string" && scope.length > 0 ? { scope } : {}),
    });
    if (!r.ok && r.error.kind === "BranchNotFound") return fail(404, { error: "Branch not found" });
    if (!r.ok) {
      // HandlerError messages are written for the operator; other kinds
      // (validation, lock) go through describeError.
      const message =
        r.error.kind === "HandlerError" && "message" in r.error
          ? String(r.error.message)
          : describeError(r.error);
      return fail(r.error.kind === "HandlerError" ? 409 : 400, { error: `Not saved: ${message}` });
    }
    // `savedAt` makes every save a distinct result: the layout's toast
    // effect skips a form result identical to the previous one, which would
    // swallow the confirmation of a second edit in a row.
    return { ok: "Saved.", savedAt: new Date().toISOString() };
  },
  /**
   * v0.7.0 — /edit's split-button Stage path. One click does the full
   * "show me 1:1 what production would see" loop:
   *
   *   1. chat.merge_to_main (deferConsume) — promote branch snapshots
   *      created since the last successful Stage to main live tables,
   *      WITHOUT closing the chat (no published_at stamp, no lock
   *      release) and WITHOUT consuming the branch (no last_staged_at
   *      stamp yet). Safe to call repeatedly; a retry after a failed
   *      build re-promotes the same set (nothing was consumed), and a
   *      re-Stage after new edits promotes only those edits (issue
   *      #262 — lifetime replay bumped updated_at on every entity the
   *      chat ever touched).
   *   2. deploy.trigger(staging) — full-site rebuild against the now-
   *      merged main state: the Stage gesture says "make staging match
   *      main".
   *   3. chat.finalize_stage — ONLY when the build succeeded: stamp
   *      last_staged_at (to the merge timestamp) + release locks, which
   *      is what resets the pending counter and swaps Stage for the
   *      publish-only toolbar.
   *
   * Run #8 R6 (issue #262): pre-fix, step 1 consumed the branch
   * up-front, so a FAILED staging build left the chat with no pending
   * changes, no Stage button, and no retry path — the branch was spent
   * on a build that never shipped. The generator is a subprocess on its
   * own DB connection (it can only see committed state), so the merge
   * itself cannot share a tx with the build; the consumption markers
   * are the part that must wait for build success, and now they do.
   *
   * Returns `{ staged: { previewUrl, ... } }` so the same toast/iframe-
   * reload pattern as ?/stage works unchanged.
   */
  /**
   * #553 — publish over a FAILED quality check. An explicit human decision
   * with a recorded reason; quality_audits.publish_anyway refuses anything
   * but the current staged build's failed check, records the override and
   * runs the same deploy.promote as Publish live.
   */
  publishAnyway: async ({ request, locals }) => {
    requirePermission(locals, "deploy.trigger");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    // #1574 — inside the request a carrier job holds open, so a closed tab
    // does not stop it mid-way.
    const r = await executeBuild(
      { adapter, registry },
      locals.ctx,
      "quality_audits.publish_anyway",
      {
        auditRunId: String(form.get("auditRunId") ?? ""),
        reason: String(form.get("reason") ?? ""),
      },
    );
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return { published: true, ...(r.warning ? { carrierWarning: r.warning } : {}) };
  },
  stageAndDeployStaging: async ({ request, locals }) => {
    requirePermission(locals, "deploy.trigger");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const pageId = String(form.get("pageId") ?? "");
    // The Staging menu's Draft changes list: "Stage now" on one
    // conversation, the ticked ones, or "Stage all" (stage-selection.ts).
    const selection = await readStageSelection(locals.ctx, form);
    if (!selection.ok) return fail(selection.status, { error: selection.error });

    // The whole flow — #553 classification before the merge, merge
    // (deferConsume), staging build, finalize only on build success, audit
    // enqueue — lives in admin-core's stageChatSessions, shared with
    // Content → Changes (issue #620). #1574 — it runs inside the request a
    // carrier job holds open: a closed tab does not stop it, and this
    // request waits for it as before.
    // #1881 — "Build everything again": every page, not only what the changes reach.
    const rebuildAll =
      form.get("rebuildAll") === "1"
        ? { rebuildAll: { reason: "the operator chose Build everything again" } }
        : {};
    // Epic #1872 — a Stage the admin's own child renders builds in this
    // request, and stops with the reason when it ends (a closed tab).
    const staged = await carryStage({ adapter, registry }, locals.ctx, selection.chatSessionIds, {
      ...rebuildAll,
      requestSignal: request.signal,
    });
    // A failed render task's own words reach the AI marked as site data; a
    // person reads them without the markers.
    if (!staged.ok) return fail(500, { error: withoutSiteDataMarkers(staged.error.message) });
    const described = await describeStagedBuild(locals.ctx, staged.value, pageId || null);
    return {
      staged: stagedActionResult(staged.value, described, {
        chatCount: selection.chatSessionIds.length,
        pageId,
      }),
      // #1574 — built without the build carrier (the layout's toast says so).
      ...(staged.warning ? { carrierWarning: staged.warning } : {}),
    };
  },
  /**
   * v0.9.0 — atomic staging → production promote: a Promote is a sync,
   * not a build. `deploy.promote(staging, production)` swaps
   * the production target's symlink (self-hosted) or copies the staging
   * tree (cloud) to point at the last-staged build. Atomic; production
   * gets byte-identical HTML to what the operator reviewed on staging.
   *
   * No per-kind picker — Promote operates on whatever was last Staged.
   * If the operator wants to selectively ship parts, they Stage those
   * parts first, then Promote.
   */
  promoteToProduction: async ({ request, locals }) => {
    requirePermission(locals, "deploy.trigger");
    const { adapter, registry } = getQueryContext();
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    // #1550 — the redirect changes the Publish live confirmation listed as
    // going live: exactly these go live (a change saved since waits).
    // Absent when the confirmation listed none; then the click decides.
    const listed = form.get("redirectChanges");
    let redirectChanges: { id: string; revision: number }[] | undefined;
    if (typeof listed === "string" && listed !== "") {
      try {
        redirectChanges = JSON.parse(listed) as { id: string; revision: number }[];
      } catch {
        return fail(400, {
          error: "The confirmed redirect list is not valid; open Publish live again.",
        });
      }
    }
    // The staged build the Publish live review showed: deploy.promote refuses
    // a newer one (staging rebuilt meanwhile) instead of shipping it unseen.
    const reviewed = form.get("stagedRunId");
    const stagedRunId = typeof reviewed === "string" && reviewed !== "" ? reviewed : undefined;
    // #1574 — inside the request a carrier job holds open (a closed tab does not stop it).
    const promote = await executeBuild({ adapter, registry }, locals.ctx, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      ...(redirectChanges ? { redirectChanges } : {}),
      ...(stagedRunId ? { stagedRunId } : {}),
    });
    if (!promote.ok) {
      // run #10 D6 — stderr breadcrumb: "Publish live" failures must be
      // forensically visible even when the UI feedback is missed (the
      // layout toast dedups identical consecutive results).
      console.error("[promoteToProduction] deploy.promote failed", { error: promote.error });
      // #1591 — a refusal is a 409 with its reason; a server fault a 500.
      return publishLiveFailure("Publish live", promote.error);
    }
    const v = promote.value as {
      fromRunId: string;
      toRunId: string;
      buildId: string;
      securityHeadersNote?: string;
      redirects: { wentLive: number; waiting: number; heldBack: string | null };
    };
    // #1550 — the operator learns when the listed redirect changes stayed
    // Staged because one of them moved on during the Publish live.
    const heldBack = v.redirects.heldBack
      ? `The redirect changes stayed Staged: ${v.redirects.heldBack}. The next Publish live plans them again.`
      : undefined;
    const notice = [v.securityHeadersNote, heldBack].filter((n): n is string => !!n).join(" ");
    return {
      published: {
        targetName: "production",
        fromRunId: v.fromRunId,
        toRunId: v.toRunId,
        buildId: v.buildId,
        notice: notice || undefined,
        redirects: v.redirects,
      },
      ...(promote.warning ? { carrierWarning: promote.warning } : {}),
    };
  },
};
