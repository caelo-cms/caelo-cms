// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — the editor's composed reads answer what the reads they
 * replace answered on their own.
 *
 * `admin_shell.read` (the authenticated layout) and `editor.read_open`
 * (Live Edit's first paint) run a fixed chain of operations in one
 * read-only transaction. Each is compared here with the same operations
 * executed one by one, on a site with a chat on the shared draft that
 * holds pending changes (a renamed page, a page only the chat has) and a
 * second operator's chat, so the branch view and the chat pick are
 * exercised. Integration tier against a throwaway Postgres.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  activePageScope,
  branchPageScope,
  pickScopedPage,
  toEditPage,
} from "../editor/active-page.js";
import {
  EDITOR_TRANSCRIPT_PAGE,
  type EditorOpenRead,
  type EditorPartsRead,
  editorQueryParam,
  pickActiveChat,
} from "../editor/editor-reads.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const OWNER_ID = crypto.randomUUID();
const OTHER_ID = crypto.randomUUID();
const OWNER: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "t1853-er" };
const OTHER: ExecutionContext = { actorId: OTHER_ID, actorKind: "human", requestId: "t1853-er2" };
const SYS: ExecutionContext = { actorId: OWNER_ID, actorKind: "system", requestId: "t1853-sys" };
const PFX = "t1853-er-";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let homeId = "";
let aboutId = "";
let chatId = "";
let branchCtx: ExecutionContext;

async function withSql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    let out: T | undefined;
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      out = await fn(tx as unknown as SQL);
    });
    return out as T;
  } finally {
    await sql.end();
  }
}

async function seedUser(id: string): Promise<void> {
  await withSql(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${id}::uuid, 'human', 't1853')
             ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${id}::uuid, ${`${id}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${id}::uuid, id FROM roles WHERE name = 'owner'`;
  });
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** What one `editor.read_open` call answers, read with the same operations one by one. */
async function readOneByOne(
  queryPage: string | null,
  queryChat: string | null,
): Promise<
  Omit<
    EditorOpenRead,
    "opened" | "layoutPreference" | "sessions" | "globalSessions" | "agentSessions"
  > & {
    layoutPreference: unknown;
    sessions: unknown;
    globalSessions: unknown;
    agentSessions: unknown;
    opened: unknown;
  }
> {
  type P = Parameters<typeof toEditPage>[0];
  const scoped = async (ctx: ExecutionContext, scope: object | null) => {
    const candidates = scope
      ? (await op<{ pages: P[] }>(ctx, "pages.list", scope)).pages.map(toEditPage)
      : [];
    return { page: pickScopedPage(candidates, queryPage), candidates };
  };
  const main = await scoped(OWNER, activePageScope(queryPage));
  const layoutPreference = await op(OWNER, "user_preferences.get", { key: "edit_overlay_layout" });
  type S = { id: string; publishedAt: string | null; chatBranchId: string; title: string };
  const list = async (filter: object) =>
    (
      await op<{ sessions: S[] }>(OWNER, "chat.list_sessions", {
        includeArchived: false,
        ...filter,
      })
    ).sessions;
  const sessions = await list({ pageId: main.page?.id ?? null, agentChats: "exclude" });
  const globalSessions = await list({ pageId: null, agentChats: "exclude" });
  const agentSessions = await list({ agentChats: "only" });
  const activeChat = pickActiveChat(sessions, globalSessions, agentSessions, queryChat);
  const base = {
    main,
    layoutPreference: { ok: true, value: layoutPreference },
    sessions: { ok: true, value: sessions },
    globalSessions: { ok: true, value: globalSessions },
    agentSessions: { ok: true, value: agentSessions },
    activeChat,
  };
  if (!activeChat) return { ...base, opened: null } as never;
  const branch = await scoped(
    { ...OWNER, chatBranchId: activeChat.chatBranchId },
    branchPageScope(queryPage, main.candidates),
  );
  const transcript = await op(OWNER, "chat.get_session", {
    chatSessionId: activeChat.id,
    limit: EDITOR_TRANSCRIPT_PAGE,
  });
  const { mode } = await op<{ mode: string }>(OWNER, "ai_providers.get_mode", {});
  return {
    ...base,
    opened: { branch, transcript, aiMode: mode },
  } as never;
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await seedUser(OWNER_ID);
  await seedUser(OTHER_ID);
  const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T1853",
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content"></caelo-slot></body></html>',
    css: "",
  });
  homeId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `${PFX}home`,
      title: "Home",
      shortTitle: "Home",
      templateId,
    })
  ).pageId;
  await op(SYS, "pages.set_home_page", { pageId: homeId });
  aboutId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `${PFX}about`,
      title: "About",
      shortTitle: "About",
      templateId,
    })
  ).pageId;
  // The operator's chat on the shared draft, with pending changes: the
  // page renamed, and a page only the chat has.
  const s = await op<{ chatSessionId: string; chatBranchId: string }>(
    OWNER,
    "chat.create_session",
    {
      title: `${PFX}chat`,
      pageId: aboutId,
    },
  );
  chatId = s.chatSessionId;
  branchCtx = {
    actorId: OWNER_ID,
    actorKind: "ai",
    requestId: "t1853-ai",
    chatBranchId: s.chatBranchId,
    chatTaskId: s.chatSessionId,
  };
  await op(branchCtx, "pages.update", { pageId: aboutId, title: "About (draft)" });
  await op(branchCtx, "pages.create", {
    slug: `${PFX}draft-only`,
    title: "Draft only",
    shortTitle: "Draft",
    templateId,
  });
  await op(OWNER, "chat.append_message", {
    chatSessionId: chatId,
    role: "user",
    content: "Rename the about page.",
  });
  // Another operator's chat: never picked for this one.
  await op(OTHER, "chat.create_session", { title: `${PFX}other`, pageId: aboutId });
  await op(OWNER, "user_preferences.set", {
    key: "edit_overlay_layout",
    value: { chatWidth: 420 },
  });
}, 120_000);

afterAll(async () => {
  await adapter.close();
});

describe("#1853 — the editor's composed reads equal the reads they replace", () => {
  it("admin_shell.read: the AI mode and the spend window", async () => {
    const shell = await op<{ mode: string; spend: unknown }>(OWNER, "admin_shell.read", {
      spendDays: 7,
    });
    expect(shell.mode).toBe((await op<{ mode: string }>(OWNER, "ai_providers.get_mode", {})).mode);
    expect(shell.spend).toEqual(await op(OWNER, "ai_calls.spend_window", { days: 7 }));
  });

  for (const [label, page, chat] of [
    ["the page and its chat named", () => aboutId, () => chatId],
    ["the page named, the chat picked", () => aboutId, () => null],
    ["nothing named: the home page and its chat", () => null, () => null],
    ["a chat that is not the operator's", () => aboutId, () => crypto.randomUUID()],
  ] as const) {
    it(`editor.read_open: ${label}`, async () => {
      const queryPage = page();
      const queryChat = chat();
      const composed = await op<EditorOpenRead>(OWNER, "editor.read_open", {
        queryPage,
        queryChat,
        pluginSkills: [],
        now: new Date().toISOString(),
      });
      const alone = await readOneByOne(queryPage, queryChat);
      expect(composed.main).toEqual(alone.main);
      expect(composed.layoutPreference).toEqual(alone.layoutPreference as never);
      expect(composed.sessions).toEqual(alone.sessions as never);
      expect(composed.globalSessions).toEqual(alone.globalSessions as never);
      expect(composed.agentSessions).toEqual(alone.agentSessions as never);
      expect(composed.activeChat).toEqual(alone.activeChat);
      const expected = alone.opened as {
        branch: unknown;
        transcript: unknown;
        aiMode: string;
      } | null;
      if (expected === null) {
        expect(composed.opened).toBeNull();
        return;
      }
      expect(composed.opened?.branch).toEqual(expected.branch as never);
      expect(composed.opened?.transcript).toEqual(expected.transcript as never);
      expect(composed.opened?.aiMode).toBe(expected.aiMode as never);
      // The user spoke in this chat: no first-run reads.
      expect(composed.opened?.workflowSuggestions).toBeNull();
      expect(composed.opened?.queriedChat).toBeNull();
    });
  }

  it("editor.read_open shows the chat's pending rename in the branch view, main's title in main's", async () => {
    const composed = await op<EditorOpenRead>(OWNER, "editor.read_open", {
      queryPage: aboutId,
      queryChat: chatId,
      pluginSkills: [],
      now: new Date().toISOString(),
    });
    expect(composed.activeChat?.id).toBe(chatId);
    expect(composed.main.page?.title).toBe("About");
    expect(composed.opened?.branch.page?.title).toBe("About (draft)");
    expect(composed.opened?.transcript?.messages.map((m) => m.content)).toContain(
      "Rename the about page.",
    );
  });

  it("editor.read_open names a chat of the operator that is closed", async () => {
    const closed = await op<{ chatSessionId: string }>(OWNER, "chat.create_session", {
      title: `${PFX}closed`,
    });
    await op(OWNER, "chat.archive_session", { chatSessionId: closed.chatSessionId });
    const composed = await op<EditorOpenRead>(OWNER, "editor.read_open", {
      queryPage: homeId,
      queryChat: closed.chatSessionId,
      pluginSkills: [],
      now: new Date().toISOString(),
    });
    expect(composed.activeChat?.id).not.toBe(closed.chatSessionId);
    const resolved = await op<{ session: { title: string; archivedAt: string | null } }>(
      OWNER,
      "chat.resolve_session",
      { chatSessionId: closed.chatSessionId },
    );
    expect(composed.opened?.queriedChat).toEqual({
      title: resolved.session.title,
      archivedAt: resolved.session.archivedAt,
    });
    expect(composed.opened?.queriedChat?.archivedAt).not.toBeNull();
  });

  it("editor.read_parts: every streamed part equals its read on its own", async () => {
    const chatBranchId = branchCtx.chatBranchId as string;
    const ownerBranch: ExecutionContext = { ...OWNER, chatBranchId };
    const parts = await op<EditorPartsRead>(OWNER, "editor.read_parts", {
      chatSessionId: chatId,
      chatBranchId,
      pageId: aboutId,
      readMainPage: true,
    });
    const alone = async (ctx: ExecutionContext, name: string, input: unknown) =>
      execute(registry, adapter, ctx, name, input);
    const chat = { chatSessionId: chatId };
    expect(parts.changeCount).toEqual(await alone(OWNER, "chat.branch_change_count", chat));
    expect(parts.deployRuns).toEqual(
      await alone(OWNER, "deploy.list_runs", { limit: 20, buildKind: "site" }),
    );
    expect(parts.siteSeo).toEqual(await alone(OWNER, "site_defaults.get_seo", {}));
    expect(parts.deployTargets).toEqual(await alone(OWNER, "deploy.list_targets", {}));
    expect(parts.mainPage).toEqual(await alone(OWNER, "pages.list", { pageIds: [aboutId] }));
    expect(parts.pageSeo).toEqual(await alone(ownerBranch, "pages_seo.get", { pageId: aboutId }));
    // Plugins answer the share images only outside a held transaction: the
    // loader reads them on its own (`pages_seo.share_images`).
    expect("shareImages" in parts).toBe(false);
    const recent = await op<{ pages: { pageId: string }[] }>(
      ownerBranch,
      "pages.list_recently_edited",
      { limit: 8 },
    );
    const ids = recent.pages.map((p) => p.pageId);
    expect(ids.length).toBeGreaterThan(0);
    const listed = await op<{ pages: { id: string }[] }>(ownerBranch, "pages.list", {
      pageIds: ids,
    });
    const byId = new Map(listed.pages.map((p) => [p.id, p]));
    expect(parts.recentPages).toEqual({ ok: true, value: ids.flatMap((id) => byId.get(id) ?? []) });
    expect(parts.firstPages).toEqual(await alone(ownerBranch, "pages.list", { limit: 50 }));
    expect(parts.siteDefaults).toEqual(await alone(ownerBranch, "site_defaults.get", {}));
    expect(parts.modules).toEqual(await alone(ownerBranch, "modules.list", {}));
    expect(parts.editedModules).toEqual(await alone(OWNER, "chat.branch_edited_modules", chat));
    const open = await op<{ chats: unknown[]; nextCursor: string | null }>(
      OWNER,
      "chat.list_open_changes",
      { mineOnly: true },
    );
    expect(open.nextCursor).toBeNull();
    expect(parts.openChanges).toEqual({ ok: true, value: open.chats });
    // The chat's pending changes show: its rename, the page only it has.
    expect(
      (parts.changeCount as { ok: true; value: { count: number } }).value.count,
    ).toBeGreaterThan(0);
  });
});

/**
 * A statement of `table`'s readers fails while `fn` runs: the admin role
 * (its owner) gives up reading it, as a statement timeout under load would
 * fail it. The failed statement aborts the transaction it runs in.
 */
async function withUnreadable<T>(table: "ai_calls" | "skills", fn: () => Promise<T>): Promise<T> {
  const admin = new SQL(ADMIN_URL as string);
  try {
    await admin.unsafe(`REVOKE SELECT ON ${table} FROM admin_role`);
    try {
      return await fn();
    } finally {
      await admin.unsafe(`GRANT SELECT ON ${table} TO admin_role`);
    }
  } finally {
    await admin.end();
  }
}

describe("#1853 — a best-effort part never takes the composed read down", () => {
  it("admin_shell.read answers the AI mode without the badge when the spend read throws", async () => {
    const mode = (await op<{ mode: string }>(OWNER, "ai_providers.get_mode", {})).mode;
    const shell = await withUnreadable("ai_calls", () =>
      execute(registry, adapter, OWNER, "admin_shell.read", { spendDays: 7 }),
    );
    expect(shell.ok).toBe(true);
    expect(shell.ok && shell.value).toEqual({ mode, spend: null });
  });

  it("editor.read_open opens the chat without chips when the chip read throws", async () => {
    // A chat nobody spoke in yet: first paint reads the workflow chips.
    const fresh = await op<{ chatSessionId: string }>(OWNER, "chat.create_session", {
      title: `${PFX}chips`,
      pageId: homeId,
    });
    const input = {
      queryPage: homeId,
      queryChat: fresh.chatSessionId,
      pluginSkills: [],
      now: new Date().toISOString(),
    };
    const healthy = await op<EditorOpenRead>(OWNER, "editor.read_open", input);
    expect(healthy.opened?.workflowSuggestions).toEqual({ ok: true, value: [] });
    const r = await withUnreadable("skills", () =>
      execute(registry, adapter, OWNER, "editor.read_open", input),
    );
    expect(r.ok).toBe(true);
    const composed = (r.ok ? r.value : null) as EditorOpenRead;
    expect(composed.opened?.workflowSuggestions?.ok).toBe(false);
    // Everything else is read as without the failure.
    expect(composed.activeChat).toEqual(healthy.activeChat);
    expect(composed.opened?.branch).toEqual(healthy.opened?.branch as never);
    expect(composed.opened?.transcript).toEqual(healthy.opened?.transcript as never);
    expect(composed.opened?.aiMode).toBe(healthy.opened?.aiMode as never);
  });
});

describe("#1853 — a ?page= or ?chat= longer than any id", () => {
  it("is ignored, as before the composed read, not refused", async () => {
    const long = "x".repeat(201);
    expect(editorQueryParam(long)).toBeNull();
    expect(editorQueryParam(aboutId)).toBe(aboutId);
    expect(editorQueryParam(null)).toBeNull();
    const read = (queryPage: string | null, queryChat: string | null) =>
      op<EditorOpenRead>(OWNER, "editor.read_open", {
        queryPage: editorQueryParam(queryPage),
        queryChat: editorQueryParam(queryChat),
        pluginSkills: [],
        now: new Date().toISOString(),
      });
    const ignored = await read(long, long);
    const none = await read(null, null);
    expect(ignored.main).toEqual(none.main);
    expect(ignored.activeChat).toEqual(none.activeChat);
  });
});
