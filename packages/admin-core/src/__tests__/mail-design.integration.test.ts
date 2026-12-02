// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the mail design ops against Postgres, with a loaded
 * plugin that declares mails:
 *
 * - `mail_design.get` lists each mail with when, to whom and the
 *   placeholders it may use;
 * - `mail_design.set_frame` refuses a frame without `{{content}}`, saves a
 *   valid one on the active theme and records it in the theme's history;
 * - `mail_design.set_templates_many` checks every item before it writes,
 *   keeps a chat's version on the chat's branch, and resets;
 * - `mail_design.preview` renders the mail in the frame;
 * - `mail_design.send_test` mails the acting human, marked [Test], and
 *   books it in the admin's ledger.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, type EmailTransport, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setAdminMailTransportFactoryForTests } from "../ops/mail/design.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SLUG = "t1896-design";
const SCHEMA = "plugin_t1896_design";
const PFX = "t1896-design-";
const HUMAN_ID = "00000000-0000-0000-0000-0000000018d6";
const HUMAN: ExecutionContext = { actorId: HUMAN_ID, actorKind: "human", requestId: "t1896" };
const SYSTEM_ID = "00000000-0000-0000-0000-00000000ffff";
const FRAME =
  '<table style="width:100%;max-width:600px"><tr><td>{{site.name}}</td></tr><tr><td>{{content}}</td></tr></table>';

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const sent: { to: string; subject: string }[] = [];
let saved: { siteName: string | null; baseUrl: string | null; frame: string | null } | null = null;

const plugin = definePlugin({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  schema: {},
  requires: ["email"],
  requestedCapabilities: ["email"],
  capabilityConstraints: { email: { maxDailySends: 100 } },
  config: {
    notify: {
      type: "emails",
      label: "Team",
      description: "Who hears about closed cases.",
      effect: "none",
      default: ["team@acme.test"],
    },
  },
  mails: {
    closed: {
      description: "Tells the team a case was closed.",
      on: { operation: "close" },
      to: { team: "notify" },
      template: { subject: "Closed on {{site.name}}", text: ["A case was closed."] },
    },
    news: {
      description: "One news mail to a subscriber.",
      on: { send: true },
      to: { recipient: true },
      values: { body: { label: "Body", maxLength: 5000, html: true } },
      template: { subject: "News from {{site.name}}", text: ["{{values.body}}"] },
    },
  },
  operations: { close: async () => ({ closed: true }) },
});

async function asSystem<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  resetPluginHost();
  await asSystem(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    const byPluginActor = `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`;
    await tx.unsafe(`DELETE FROM plugin_row_snapshots WHERE schema_name = '${SCHEMA}'`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${byPluginActor})`);
    await tx.unsafe(
      `DELETE FROM public_mail_deliveries WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug = '${SLUG}'`);
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
  });
}

function ok<T>(r: { ok: boolean }): T {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return (r as unknown as { value: T }).value;
}

function message(r: { ok: boolean }): string {
  return r.ok ? "" : String((r as unknown as { error: { message?: string } }).error.message ?? "");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  await asSystem(async (tx) => {
    const [s] = (await tx`
      SELECT d.site_name, d.site_base_url, t.mail_frame
      FROM site_defaults d, themes t WHERE d.id = 1 AND t.is_active`) as {
      site_name: string | null;
      site_base_url: string | null;
      mail_frame: string | null;
    }[];
    saved = {
      siteName: s?.site_name ?? null,
      baseUrl: s?.site_base_url ?? null,
      frame: s?.mail_frame ?? null,
    };
    await tx`UPDATE site_defaults SET site_name = 'Acme', site_base_url = 'https://acme.test' WHERE id = 1`;
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${HUMAN_ID}::uuid, 'human', 't1896') ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${HUMAN_ID}::uuid, 'owner@acme.test', 'test-only') ON CONFLICT DO NOTHING`;
    await tx.unsafe(
      `UPDATE email_config SET transport = 'resend', config_json = '{"apiKey":"re_test"}' WHERE id = 1`,
    );
  });
  const transport: EmailTransport = {
    send: async (m) => {
      sent.push({ to: m.to, subject: m.subject });
      return { messageId: `t-${sent.length}` };
    },
  };
  setAdminMailTransportFactoryForTests(async () => ({ ok: true, transport }));
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ID,
    testPlugins: [{ definition: plugin }],
  });
  expect(report.failed).toEqual([]);
});

afterAll(async () => {
  setAdminMailTransportFactoryForTests(null);
  await wipe();
  await asSystem(async (tx) => {
    const s = saved;
    if (s) {
      await tx`UPDATE site_defaults SET site_name = ${s.siteName}, site_base_url = ${s.baseUrl} WHERE id = 1`;
      await tx`UPDATE themes SET mail_frame = ${s.frame} WHERE is_active`;
    }
    await tx`DELETE FROM users WHERE id = ${HUMAN_ID}::uuid`;
    await tx.unsafe(`UPDATE email_config SET transport = 'none', config_json = '{}' WHERE id = 1`);
  });
  await adapter.close();
});

interface Design {
  frame: string | null;
  plugins: {
    slug: string;
    mails: {
      name: string;
      recipient: string;
      placeholders: string[];
      siteTemplate: { subject: string } | null;
    }[];
  }[];
}

describe("mail design (#1896)", () => {
  it("lists each mail with its recipient and the placeholders it may use", async () => {
    const d = ok<Design>(
      await execute(registry, adapter, HUMAN, "mail_design.get", { plugin: SLUG }),
    );
    const mails = d.plugins[0]?.mails ?? [];
    expect(mails.map((m) => [m.name, m.recipient])).toEqual([
      ["closed", "team"],
      ["news", "recipient"],
    ]);
    expect(mails[1]?.placeholders).toContain("values.body");
    expect(mails[0]?.placeholders).not.toContain("visitor_input");
  });

  it("refuses a frame without {{content}} and keeps a valid one with its history", async () => {
    const bad = await execute(registry, adapter, HUMAN, "mail_design.set_frame", {
      html: "<p>{{site.name}}</p>",
    });
    expect(message(bad)).toContain("exactly one {{content}}");
    ok(await execute(registry, adapter, HUMAN, "mail_design.set_frame", { html: FRAME }));
    const d = ok<Design>(await execute(registry, adapter, HUMAN, "mail_design.get", {}));
    expect(d.frame).toBe(FRAME);
    const history = await asSystem(
      (tx) =>
        tx`SELECT state->>'mailFrame' AS frame FROM theme_snapshots
           ORDER BY created_at DESC LIMIT 1`,
    );
    expect((history as { frame: string }[])[0]?.frame).toBe(FRAME);
  });

  it("checks every template before writing, keeps a chat's version on its branch, and resets", async () => {
    const refused = await execute(registry, adapter, HUMAN, "mail_design.set_templates_many", {
      items: [
        { plugin: SLUG, mail: "closed", subject: "Fine", text: ["ok"] },
        { plugin: SLUG, mail: "closed", subject: "Bad", text: ["{{row.secret}}"] },
      ],
    });
    expect(message(refused)).toContain("nothing was saved");

    const chat = ok<{ chatSessionId: string; chatBranchId: string }>(
      await execute(registry, adapter, HUMAN, "chat.create_session", {
        isolation: "experiment",
        title: `${PFX}a`,
      }),
    );
    const ai: ExecutionContext = {
      actorId: HUMAN_ID,
      actorKind: "ai",
      requestId: "t1896-ai",
      chatBranchId: chat.chatBranchId,
      chatTaskId: chat.chatSessionId,
    };
    ok(
      await execute(registry, adapter, ai, "mail_design.set_templates_many", {
        items: [
          { plugin: SLUG, mail: "closed", subject: "Done: {{site.name}}", text: ["Closed."] },
        ],
      }),
    );
    const onBranch = ok<Design>(await execute(registry, adapter, ai, "mail_design.get", {}));
    const onMain = ok<Design>(await execute(registry, adapter, HUMAN, "mail_design.get", {}));
    const closed = (d: Design) => d.plugins[0]?.mails.find((m) => m.name === "closed");
    expect(closed(onBranch)?.siteTemplate?.subject).toBe("Done: {{site.name}}");
    expect(closed(onMain)?.siteTemplate).toBeNull();

    ok(
      await execute(registry, adapter, ai, "mail_design.set_templates_many", {
        items: [{ plugin: SLUG, mail: "closed", reset: true }],
      }),
    );
    const reset = ok<Design>(await execute(registry, adapter, ai, "mail_design.get", {}));
    expect(closed(reset)?.siteTemplate).toBeNull();
  });

  it("previews a mail in the frame with sample data", async () => {
    const p = ok<{ subject: string; html: string; text: string; findings: string[] }>(
      await execute(registry, adapter, HUMAN, "mail_design.preview", {
        plugin: SLUG,
        mail: "news",
        values: { "values.body": "<p>Hello <b>all</b></p>" },
      }),
    );
    expect(p.findings).toEqual([]);
    expect(p.subject).toBe("News from Acme");
    expect(p.html).toContain("max-width:600px");
    expect(p.html).toContain("<b>all</b>");
    expect(p.text).toContain("Hello all");
  });

  it("sends a test mail to the acting human only, marked [Test], and books it", async () => {
    const r = ok<{ sentTo: string; subject: string }>(
      await execute(registry, adapter, HUMAN, "mail_design.send_test", {
        plugin: SLUG,
        mail: "closed",
      }),
    );
    expect(r.sentTo).toBe("owner@acme.test");
    expect(sent.at(-1)?.to).toBe("owner@acme.test");
    expect(sent.at(-1)?.subject.startsWith("[Test]")).toBe(true);
    const booked = await asSystem(
      (tx) =>
        tx`SELECT kind, outcome FROM public_mail_deliveries
           WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${SLUG}) ORDER BY id DESC LIMIT 1`,
    );
    expect(booked).toEqual([{ kind: "test", outcome: "sent" }]);

    // The AI sends to the person whose chat it works in, never to itself.
    const chat = ok<{ chatSessionId: string; chatBranchId: string }>(
      await execute(registry, adapter, HUMAN, "chat.create_session", {
        isolation: "experiment",
        title: `${PFX}b`,
      }),
    );
    const viaAi = ok<{ sentTo: string }>(
      await execute(
        registry,
        adapter,
        {
          actorId: "00000000-0000-0000-0000-000000000a1a",
          actorKind: "ai",
          requestId: "t1896-ai-test",
          chatBranchId: chat.chatBranchId,
          chatTaskId: chat.chatSessionId,
        },
        "mail_design.send_test",
        { plugin: SLUG, mail: "news" },
      ),
    );
    expect(viaAi.sentTo).toBe("owner@acme.test");

    const system = await execute(
      registry,
      adapter,
      { actorId: SYSTEM_ID, actorKind: "system", requestId: "t1896-sys" },
      "mail_design.send_test",
      { plugin: SLUG, mail: "closed" },
    );
    expect(message(system)).toContain("goes to the person acting");
  });
});
