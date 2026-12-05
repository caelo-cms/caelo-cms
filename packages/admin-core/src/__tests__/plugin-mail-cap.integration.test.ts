// SPDX-License-Identifier: MPL-2.0

/**
 * #1735 — the Owner holds one plugin to fewer declared mails a day than the
 * cap approved with it (cms_admin 1060, ops/mail/plugin-caps.ts), on a real
 * Postgres:
 *
 * - an Owner sets it (1 up to the granted cap), audited; a higher one is
 *   refused with the new-version step; the AI and a person without
 *   settings.write cannot set it;
 * - the admin's ledger refuses at the lower cap, naming the Owner's cap
 *   and the count; cleared, the granted cap binds again;
 * - a later grant below the Owner's cap binds, and the Owner's cap never
 *   lifts a grant;
 * - `get_mail_caps` shows the AI the granted, the Owner's and the binding
 *   cap with the plugin's count.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mailRecipientHash } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import type { ToolContext } from "../ai/tools/dispatch.js";
import { getMailCapsTool } from "../ai/tools/propose-owner-settings.js";
import type { PluginMailCapEntry } from "../ops/mail/plugin-caps.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL) throw new Error("DB URLs required (ADMIN, PUBLIC_ADMIN)");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1735-owner-cap",
};
const AI: ExecutionContext = { ...SYSTEM, actorKind: "ai" };

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
let ownerCtx: ExecutionContext;
let editorCtx: ExecutionContext;
/** A shipped plugin whose approved manifest allows 5 mails a day. */
let capped = "";
/** A shipped plugin that declares mails and no cap. */
let uncapped = "";
/** A shipped plugin without mails. */
let mailless = "";

async function onAdmin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

async function person(role: "owner" | "editor"): Promise<ExecutionContext> {
  const id = crypto.randomUUID();
  await adapter.withAdminTransaction(SYSTEM, async (tx) => {
    await tx.execute(
      sql`INSERT INTO actors (id,kind,display_name) VALUES (${id}::uuid,'human',${role})`,
    );
    await tx.execute(
      sql`INSERT INTO users (id,email,password_hash) VALUES (${id}::uuid,${`${id}@example.test`},'test-only')`,
    );
    await tx.execute(
      sql`INSERT INTO user_roles (user_id,role_id) SELECT ${id}::uuid,id FROM roles WHERE name=${role}`,
    );
  });
  return { ...SYSTEM, actorId: id, actorKind: "human" };
}

const setCap = (pluginId: string, dailyCap: number | null, ctx = ownerCtx) =>
  execute(registry, adapter, ctx, "plugins.set_mail_cap", { pluginId, dailyCap });

let mailNo = 0;
const reserve = (pluginId: string) =>
  execute(registry, adapter, SYSTEM, "public_mail_deliveries.reserve_declared", {
    pluginId,
    mail: "news",
    kind: "recipient",
    recipientHash: mailRecipientHash(`r${++mailNo}@example.test`),
  });

async function capsOf(slug: string, ctx = SYSTEM): Promise<PluginMailCapEntry | undefined> {
  const r = await execute(registry, adapter, ctx, "plugins.list_mail_caps", {});
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return (r.value as { plugins: PluginMailCapEntry[] }).plugins.find((p) => p.slug === slug);
}

function manifest(cap: number | null, mails = true): string {
  return JSON.stringify({
    ...(mails
      ? {
          mails: {
            news: {
              description: "One campaign mail.",
              on: { send: true },
              to: { recipient: true },
              template: { subject: "News", text: ["Hello"] },
            },
          },
        }
      : {}),
    ...(cap === null ? {} : { capabilityConstraints: { email: { maxDailySends: cap } } }),
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registerAdminOps(registry);
  ownerCtx = await person("owner");
  editorCtx = await person("editor");
  const ids = await onAdmin(async (tx) => {
    const rows = (await tx`
      INSERT INTO plugins (slug, version, tier, status, manifest_json, manifest_signature, source_code, submitted_by)
      VALUES ('t1735-capped', '1.0.0', 1, 'active', ${manifest(5)}::text::jsonb, 'test-only', NULL, ${SYSTEM.actorId}::uuid),
             ('t1735-uncapped', '1.0.0', 1, 'active', ${manifest(null)}::text::jsonb, 'test-only', NULL, ${SYSTEM.actorId}::uuid),
             ('t1735-mailless', '1.0.0', 1, 'active', ${manifest(5, false)}::text::jsonb, 'test-only', NULL, ${SYSTEM.actorId}::uuid)
      RETURNING slug, id::text AS id`) as { slug: string; id: string }[];
    return Object.fromEntries(rows.map((r) => [r.slug, r.id])) as Record<string, string>;
  });
  capped = ids["t1735-capped"] as string;
  uncapped = ids["t1735-uncapped"] as string;
  mailless = ids["t1735-mailless"] as string;
});

afterAll(async () => {
  await onAdmin(async (tx) => {
    await tx`DELETE FROM public_mail_deliveries WHERE plugin_id IN (${capped}::uuid, ${uncapped}::uuid)`;
    await tx`DELETE FROM plugins WHERE id IN (${capped}::uuid, ${uncapped}::uuid, ${mailless}::uuid)`;
  });
  await adapter.close();
});

describe("#1735 — the Owner's daily mail cap per plugin", () => {
  it("lists the plugins with mails, with the granted cap and no Owner's cap yet", async () => {
    expect(await capsOf("t1735-capped", AI)).toEqual({
      pluginId: capped,
      slug: "t1735-capped",
      tier: 1,
      grantedDailyCap: 5,
      ownerDailyCap: null,
      effectiveDailyCap: 5,
      binds: "granted",
      sentLast24h: 0,
    });
    expect(await capsOf("t1735-uncapped")).toMatchObject({
      grantedDailyCap: null,
      effectiveDailyCap: null,
      binds: null,
    });
    expect(await capsOf("t1735-mailless")).toBeUndefined();
  });

  it("an Owner sets a lower cap; it is audited", async () => {
    const r = await setCap(capped, 3);
    expect(r.ok ? r.value : r.error).toEqual({
      plugin: expect.objectContaining({
        grantedDailyCap: 5,
        ownerDailyCap: 3,
        effectiveDailyCap: 3,
        binds: "owner",
      }),
    });
    const audit = await onAdmin(
      (tx) => tx`SELECT actor_id::text AS actor, succeeded, result_summary FROM audit_events
                 WHERE operation = 'plugins.set_mail_cap' AND entity_id = ${capped}::uuid
                 ORDER BY created_at, id`,
    );
    expect(audit).toEqual([
      {
        actor: ownerCtx.actorId,
        succeeded: true,
        result_summary: "t1735-capped: Owner's daily mail cap 3 (granted 5)",
      },
    ]);
  });

  it("refuses a cap above the granted one, with the new-version step, and keeps the stored one", async () => {
    const r = await setCap(capped, 6);
    expect(r.ok).toBe(false);
    const message = r.ok ? "" : JSON.stringify(r.error);
    expect(message).toContain("6 is above the 5 mails a day approved with plugin");
    expect(message).toContain("A higher cap needs a new version of the plugin");
    expect((await capsOf("t1735-capped"))?.ownerDailyCap).toBe(3);
  });

  it("refuses the AI, a person without settings.write, and plugins with nothing to lower", async () => {
    const ai = await setCap(capped, 1, AI);
    expect(ai.ok ? "" : ai.error.kind).toBe("ActorScopeRejected");
    const editor = await setCap(capped, 1, editorCtx);
    expect(editor.ok ? "" : JSON.stringify(editor.error)).toContain(
      "permission_denied: a plugin's daily mail cap is set by someone holding settings.write",
    );
    const noCap = await setCap(uncapped, 1);
    expect(noCap.ok ? "" : JSON.stringify(noCap.error)).toContain(
      "no daily mail cap approved with its running version",
    );
    const noMails = await setCap(mailless, 1);
    expect(noMails.ok ? "" : JSON.stringify(noMails.error)).toContain("declares no mails");
    expect((await capsOf("t1735-capped"))?.ownerDailyCap).toBe(3);
  });

  it("the ledger refuses at the Owner's cap, naming it and the count", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await reserve(capped);
      expect(r.ok && "deliveryId" in r.value).toBe(true);
    }
    expect(await reserve(capped)).toEqual({
      ok: true,
      value: { refused: "plugin-cap", cap: 3, capSource: "owner", grantedCap: 5, count: 3 },
    });
    expect(await capsOf("t1735-capped")).toMatchObject({ effectiveDailyCap: 3, sentLast24h: 3 });
  });

  it("get_mail_caps shows the AI which cap binds, the count and who changes it", async () => {
    const r = await getMailCapsTool.handler(AI, {}, {
      registry,
      adapter,
    } as unknown as ToolContext);
    expect(r.ok).toBe(true);
    expect(r.content).toContain(
      "plugin t1735-capped: 3 mails a day (the Owner's cap; 5 approved with it), 3 counted in the last 24h — CAP REACHED",
    );
    expect(r.content).toContain("plugin t1735-uncapped: no daily mail cap approved");
    expect(r.content).not.toContain("t1735-mailless");
    expect(r.content).toContain("only the Owner lowers or clears it, at Settings → Plugins");
  });

  it("a later grant below the Owner's cap binds; the Owner's cap never lifts a grant", async () => {
    await onAdmin(
      (tx) =>
        tx`UPDATE plugins SET manifest_json = ${manifest(2)}::text::jsonb WHERE id = ${capped}::uuid`,
    );
    expect(await capsOf("t1735-capped")).toMatchObject({
      grantedDailyCap: 2,
      ownerDailyCap: 3,
      effectiveDailyCap: 2,
      binds: "granted",
    });
    expect(await reserve(capped)).toEqual({
      ok: true,
      value: { refused: "plugin-cap", cap: 2, capSource: "granted", count: 3 },
    });
    await onAdmin(
      (tx) =>
        tx`UPDATE plugins SET manifest_json = ${manifest(5)}::text::jsonb WHERE id = ${capped}::uuid`,
    );
  });

  it("cleared, the granted cap binds again; the clear is audited", async () => {
    const r = await setCap(capped, null);
    expect(r.ok ? r.value : r.error).toEqual({
      plugin: expect.objectContaining({
        ownerDailyCap: null,
        effectiveDailyCap: 5,
        binds: "granted",
      }),
    });
    for (let i = 0; i < 2; i++) {
      const ok = await reserve(capped);
      expect(ok.ok && "deliveryId" in ok.value).toBe(true);
    }
    expect(await reserve(capped)).toEqual({
      ok: true,
      value: { refused: "plugin-cap", cap: 5, capSource: "granted", count: 5 },
    });
    const audit = await onAdmin(
      (tx) => tx`SELECT result_summary FROM audit_events
                 WHERE operation = 'plugins.set_mail_cap' AND entity_id = ${capped}::uuid
                 ORDER BY created_at, id`,
    );
    expect(audit.map((a: { result_summary: string }) => a.result_summary)).toEqual([
      "t1735-capped: Owner's daily mail cap 3 (granted 5)",
      "t1735-capped: Owner's daily mail cap cleared (granted 5)",
    ]);
    const stored = await onAdmin(
      (tx) => tx`SELECT count(*)::int AS n FROM plugin_mail_caps WHERE plugin_id = ${capped}::uuid`,
    );
    expect(stored).toEqual([{ n: 0 }]);
  });
});
