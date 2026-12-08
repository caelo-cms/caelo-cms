// SPDX-License-Identifier: MPL-2.0

/**
 * #1201 — the /edit loader always opens a chat the operator can use for the
 * page. An archived or discarded chat of theirs and another editor's open
 * chat do not keep them out; their own open chat is resumed, also when the
 * loader's session list does not reach it — the per-page gate's refusal is
 * never the dead end it was (HTTP 500 on searchviu.com's home page).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { load } from "../../routes/(authed)/edit/+page.server.js";
import { getQueryContext } from "./query.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
if (!ADMIN_URL) throw new Error("ADMIN_DATABASE_URL required");

const TS = Date.now().toString(36);
const PFX = `e1201-${TS}-`;
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "e1201",
};

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** A human editor with their own actor row (chat_sessions.created_by FK). */
async function editor(label: string): Promise<ExecutionContext> {
  const id = crypto.randomUUID();
  await asSystem(
    (tx) =>
      tx`INSERT INTO actors (id, kind, display_name) VALUES (${id}::uuid, 'human', ${PFX + label})`,
  );
  return { actorId: id, actorKind: "human", requestId: `e1201-${label}` };
}

let templateId = "";

async function seedPage(slug: string): Promise<string> {
  const { pageId } = await op<{ pageId: string }>(SYSTEM, "pages.create", {
    slug: `${PFX}${slug}`,
    title: slug,
    templateId,
  });
  return pageId;
}

async function pageChat(ctx: ExecutionContext, pageId: string, title: string): Promise<string> {
  return (
    await op<{ chatSessionId: string }>(ctx, "chat.create_session", {
      title: `${PFX}${title}`,
      pageId,
    })
  ).chatSessionId;
}

/** Runs the real /edit loader as `ctx` for `pageId`; returns the chat it opened. */
async function openLiveEdit(ctx: ExecutionContext, pageId: string) {
  const event = {
    locals: {
      user: { permissions: new Set(["content.write", "content.read"]) },
      ctx,
    },
    url: new URL(`http://admin.test/edit?page=${pageId}`),
    setHeaders: () => {},
  } as unknown as Parameters<typeof load>[0];
  const data = (await load(event)) as Record<string, unknown> & {
    activeChat: { id: string; createdBy: string; pageId: string | null };
  };
  // #1268 — the parts that stream after first paint settle with a value
  // (and finish before the test closes the pool).
  for (const key of STREAMED) {
    const part = (await data[key]) as { ok: boolean; error?: string };
    expect({ key, ...part }).toMatchObject({ key, ok: true });
  }
  return data.activeChat;
}

/** The streamed parts of the /edit load (#1268). */
const STREAMED = [
  "firstPages",
  "recentPages",
  "rootPage",
  "modules",
  "branchEditedModuleIds",
  "branchChangeCount",
  "draftChats",
  "deployState",
  "live",
  "pageSeo",
] as const;

beforeAll(async () => {
  ({ templateId } = await op<{ templateId: string }>(SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T",
    html: '<body><caelo-slot name="content">_</caelo-slot></body>',
  }));
});

afterAll(async () => {
  await getQueryContext().adapter.close();
});

describe("#1201 — /edit opens a usable chat for the page", () => {
  it("is not blocked by the operator's archived chat on the page", async () => {
    const me = await editor("archived");
    const pageId = await seedPage("archived");
    const archived = await pageChat(me, pageId, "archived");
    await op(me, "chat.archive_session", { chatSessionId: archived });

    const chat = await openLiveEdit(me, pageId);
    expect(chat.id).not.toBe(archived);
    expect(chat.createdBy).toBe(me.actorId);
    expect(chat.pageId).toBe(pageId);
  });

  it("is not blocked by another editor's open chat on the page", async () => {
    const alice = await editor("alice");
    const bob = await editor("bob");
    const pageId = await seedPage("shared");
    const alices = await pageChat(alice, pageId, "alice");

    const chat = await openLiveEdit(bob, pageId);
    expect(chat.id).not.toBe(alices);
    expect(chat.createdBy).toBe(bob.actorId);
  });

  it("opens the ?page= page at first paint without the page list (#1268)", async () => {
    const me = await editor("first-paint");
    const pageId = await seedPage("first-paint");
    let headers: Record<string, string> = {};
    const event = {
      locals: { user: { permissions: new Set(["content.write", "content.read"]) }, ctx: me },
      url: new URL(`http://admin.test/edit?page=${pageId}`),
      setHeaders: (h: Record<string, string>) => {
        headers = h;
      },
    } as unknown as Parameters<typeof load>[0];
    const data = (await load(event)) as Record<string, unknown> & {
      activePage: { id: string } | null;
      firstPages: Promise<{ ok: boolean; value?: { pages: { id: string }[]; more: boolean } }>;
    };
    expect(data.activePage?.id).toBe(pageId);
    // #1269 — the picker streams one page of the site, never the whole list.
    expect(data.firstPages).toBeInstanceOf(Promise);
    const first = await data.firstPages;
    expect(first.ok).toBe(true);
    expect(first.value?.pages.length).toBeLessThanOrEqual(50);
    // #1853 — first paint is one composed read.
    expect(headers["server-timing"]).toMatch(/open;dur=/);
    for (const key of STREAMED) await data[key];
  });

  it("without ?page= and without a home page, opens the site's first page, never reading the list (#1269)", async () => {
    const me = await editor("no-home");
    await seedPage("no-home");
    const event = {
      locals: { user: { permissions: new Set(["content.write", "content.read"]) }, ctx: me },
      url: new URL("http://admin.test/edit"),
      setHeaders: () => {},
    } as unknown as Parameters<typeof load>[0];
    const data = (await load(event)) as Record<string, unknown> & {
      activePage: { id: string } | null;
    };
    const first = await op<{ pages: { id: string }[] }>(me, "pages.list", { limit: 1 });
    expect(data.activePage?.id).toBe(first.pages[0]?.id);
    for (const key of STREAMED) await data[key];
  });

  it("pages past the first page the chat deleted when it looks for one to open (#1269)", async () => {
    const me = await editor("deleted-first");
    // No home page in this file; the site's oldest page is deleted in the chat.
    const first = await op<{ pages: { id: string }[] }>(SYSTEM, "pages.list", { limit: 1 });
    const oldest = first.pages[0]?.id ?? (await seedPage("deleted-first-a"));
    await seedPage("deleted-first-b");
    const chat = await op<{ chatSessionId: string; chatBranchId: string }>(
      me,
      "chat.create_session",
      { title: `${PFX}deleted-first` },
    );
    const inChat: ExecutionContext = {
      ...me,
      chatBranchId: chat.chatBranchId,
      chatTaskId: chat.chatSessionId,
    };
    await op(inChat, "pages.delete", { pageId: oldest });
    const event = {
      locals: { user: { permissions: new Set(["content.write", "content.read"]) }, ctx: me },
      url: new URL(`http://admin.test/edit?chat=${chat.chatSessionId}`),
      setHeaders: () => {},
    } as unknown as Parameters<typeof load>[0];
    const data = (await load(event)) as Record<string, unknown> & {
      activeChat: { id: string };
      activePage: { id: string } | null;
    };
    expect(data.activeChat.id).toBe(chat.chatSessionId);
    expect(data.activePage).not.toBeNull();
    expect(data.activePage?.id).not.toBe(oldest);
    for (const key of STREAMED) await data[key];
  });

  it("resumes the operator's open chat on the page", async () => {
    const me = await editor("open");
    const pageId = await seedPage("open");
    const open = await pageChat(me, pageId, "open");

    expect((await openLiveEdit(me, pageId)).id).toBe(open);
  });

  it("resumes the open chat the gate refuses for even when the session list misses it", async () => {
    const me = await editor("crowded");
    const pageId = await seedPage("crowded");
    const open = await pageChat(me, pageId, "open");
    // 100 published chats on the page, all more recently active: the
    // loader's `chat.list_sessions` (100 rows) no longer reaches the open
    // one, so it tries to create a chat and the per-page gate refuses.
    await asSystem(
      (tx) => tx`
        INSERT INTO chat_sessions (title, created_by, chat_branch_id, branch_kind, page_id, published_at, last_active_at)
        SELECT ${`${PFX}published`}, ${me.actorId}::uuid, gen_random_uuid(), 'experiment', ${pageId}::uuid,
               now(), now() + (g || ' seconds')::interval
        FROM generate_series(1, 100) g`,
    );

    expect((await openLiveEdit(me, pageId)).id).toBe(open);
  });
});
