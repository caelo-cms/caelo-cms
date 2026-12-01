// SPDX-License-Identifier: MPL-2.0

/**
 * `skills.loaded_in_chats` — the "used" half of Live Edit's workflow chips:
 * a new plugin's workflow is offered until a chat loaded its skill. "Loaded"
 * is what the chat-runner already persists, an assistant turn whose
 * `tool_calls` holds a `load_skill` call naming the slug.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "skills-loaded-in-chats",
};

/** Unique per run: other suites load skills in their own chats. */
const RUN = `t${Date.now().toString(36)}`;
const slug = (name: string) => `${RUN}-${name}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const sessions: string[] = [];

async function makeSession(): Promise<string> {
  const r = await execute(registry, adapter, SYSTEM, "chat.create_session", {
    title: `skills-loaded-${RUN}`,
  });
  if (!r.ok) throw new Error(`create_session: ${JSON.stringify(r.error)}`);
  const id = (r.value as { chatSessionId: string }).chatSessionId;
  sessions.push(id);
  return id;
}

/** A turn with these tool calls; an assistant turn as the chat-runner writes it by default. */
async function turn(
  chatSessionId: string,
  calls: { name: string; arguments: unknown }[],
  role: "assistant" | "user" | "tool" = "assistant",
): Promise<string> {
  const r = await execute(registry, adapter, SYSTEM, "chat.append_message", {
    chatSessionId,
    role,
    content: role === "assistant" ? "" : "a message that carries tool calls",
    toolCalls: calls.map((c, i) => ({ id: `${RUN}-${i}`, ...c })),
  });
  if (!r.ok) throw new Error(`append_message: ${JSON.stringify(r.error)}`);
  return (r.value as { messageId: string }).messageId;
}

async function backdate(messageId: string, days: number): Promise<void> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`UPDATE chat_messages SET created_at = now() - make_interval(days => ${days})
               WHERE id = ${messageId}::uuid`;
    });
  } finally {
    await sql.end();
  }
}

async function loaded(slugs: string[], since: Date): Promise<string[]> {
  const r = await execute(registry, adapter, SYSTEM, "skills.loaded_in_chats", {
    slugs,
    since: since.toISOString(),
  });
  if (!r.ok) throw new Error(`loaded_in_chats: ${JSON.stringify(r.error)}`);
  return (r.value as { loaded: string[] }).loaded;
}

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
});

afterAll(async () => {
  const sql = new SQL(ADMIN_URL as string);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      for (const id of sessions) {
        await tx`DELETE FROM chat_messages WHERE chat_session_id = ${id}::uuid`;
        await tx`DELETE FROM chat_sessions WHERE id = ${id}::uuid`;
      }
    });
  } finally {
    await sql.end();
  }
  await adapter.close();
});

describe("skills.loaded_in_chats", () => {
  it("names every slug a chat loaded, in any chat, and no other", async () => {
    const first = await makeSession();
    const second = await makeSession();
    // One call loading two skills, next to an unrelated tool call.
    await turn(first, [
      { name: "list_pages", arguments: {} },
      { name: "load_skill", arguments: { slugs: [slug("audit"), slug("authors")] } },
    ]);
    await turn(second, [{ name: "load_skill", arguments: { slugs: [slug("search")] } }]);

    expect(
      await loaded([slug("audit"), slug("authors"), slug("search"), slug("unused")], daysAgo(14)),
    ).toEqual([slug("audit"), slug("authors"), slug("search")].sort());
    expect(await loaded([slug("unused")], daysAgo(14))).toEqual([]);
  });

  it("counts only load_skill calls, not another tool that names the slug", async () => {
    const chat = await makeSession();
    await turn(chat, [{ name: "list_skills", arguments: { slugs: [slug("named-only")] } }]);
    await turn(chat, [{ name: "load_skill", arguments: { slugs: [slug("other")] } }]);
    expect(await loaded([slug("named-only")], daysAgo(14))).toEqual([]);
  });

  it("counts only assistant turns: a user or tool row carrying a load_skill call is not a load", async () => {
    const chat = await makeSession();
    await turn(chat, [{ name: "load_skill", arguments: { slugs: [slug("by-user")] } }], "user");
    await turn(chat, [{ name: "load_skill", arguments: { slugs: [slug("by-tool")] } }], "tool");
    expect(await loaded([slug("by-user"), slug("by-tool")], daysAgo(14))).toEqual([]);
  });

  it("ignores loads before `since`", async () => {
    const chat = await makeSession();
    const old = await turn(chat, [{ name: "load_skill", arguments: { slugs: [slug("before")] } }]);
    await backdate(old, 20);
    expect(await loaded([slug("before")], daysAgo(14))).toEqual([]);
    expect(await loaded([slug("before")], daysAgo(30))).toEqual([slug("before")]);
  });

  it("refuses a malformed `since` and an empty slug list", async () => {
    const bad = await execute(registry, adapter, SYSTEM, "skills.loaded_in_chats", {
      slugs: [slug("x")],
      since: "last week",
    });
    expect(bad.ok).toBe(false);
    const empty = await execute(registry, adapter, SYSTEM, "skills.loaded_in_chats", {
      slugs: [],
      since: daysAgo(1).toISOString(),
    });
    expect(empty.ok).toBe(false);
  });
});
