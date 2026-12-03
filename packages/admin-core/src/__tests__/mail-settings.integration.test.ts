// SPDX-License-Identifier: MPL-2.0

/**
 * #1337, #1896 — the Owner's mail settings:
 *
 * - The transport cannot be switched off while a plugin that needs it runs.
 * - The sending domain's DNS records, as the provider lists them (E12).
 * - The caps on the mails the admin sends are the Owner's: the AI proposes,
 *   only the Owner's approval applies them (§11.A). A proposal naming the
 *   staging cap, which counted the removed staging outbox, is refused.
 *
 * The transport is Resend with `fetch` stubbed: nothing leaves the machine.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL) {
  throw new Error("DB URLs required (ADMIN, PUBLIC_ADMIN)");
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const OWNER: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1337",
};
const SLUG = "t1337-mailer";

/** A plugin that cannot work without a mail transport. */
const mailer = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requires: ["email"],
  requestedCapabilities: ["email"],
  operations: {},
});

const domainCalls: string[] = [];

/** Resend's domains API as documented (https://resend.com/docs/api-reference/domains). */
function resendDomains(url: string, init?: RequestInit): Response {
  domainCalls.push(`${init?.method ?? "GET"} ${url.replace("https://api.resend.com", "")}`);
  if (url.endsWith("/domains?limit=100")) {
    return Response.json({
      object: "list",
      has_more: false,
      data: [
        {
          id: "dom-1",
          name: "t1337.test",
          status: "pending",
          created_at: "2026-11-01",
          region: "eu-west-1",
        },
      ],
    });
  }
  if (url.endsWith("/domains/dom-1/verify"))
    return Response.json({ object: "domain", id: "dom-1" });
  return Response.json({
    object: "domain",
    id: "dom-1",
    name: "t1337.test",
    status: "pending",
    records: [
      {
        record: "SPF",
        name: "send",
        type: "MX",
        ttl: "Auto",
        status: "verified",
        value: "feedback-smtp.eu-west-1.amazonses.com",
        priority: 10,
      },
      {
        record: "DKIM",
        name: "resend._domainkey",
        type: "TXT",
        ttl: "Auto",
        status: "pending",
        value: "p=MIGf",
      },
    ],
  });
}

/** The seeded caps (migration 0611). */
const MAIL_RECIPIENT_CAP = 5;
const LIVE_CAP = 200;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const realFetch = globalThis.fetch;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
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
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx`UPDATE email_config SET transport = 'none', config_json = '{}' WHERE id = 1`;
  });
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`UPDATE email_config SET transport = 'resend', from_address = 'noreply@t1337.test',
               config_json = '{"apiKey":"re_test_key"}' WHERE id = 1`;
  });
  const boot = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: mailer }],
  });
  expect(boot.failed).toEqual([]);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.resend.com/domains")) return resendDomains(url, init);
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await wipe();
  await adapter.close();
});

describe("the transport stays while a plugin needs it", () => {
  it("email_config.set refuses `none` while a plugin requiring mail is active, naming it", async () => {
    const r = await execute(registry, adapter, OWNER, "email_config.set", {
      transport: "none",
      fromAddress: "",
      config: {},
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const message = "message" in r.error ? String(r.error.message) : "";
      expect(message).toContain(`"${SLUG}"`);
      expect(message).toContain("Settings → Plugins");
    }
  });
});

describe("the sending domain's DNS records (E12)", () => {
  it("lists what the provider needs and asks it to verify again", async () => {
    domainCalls.length = 0;
    const r = await execute(
      registry,
      adapter,
      { ...OWNER, actorKind: "ai" },
      "email_config.sender_domain",
      { verify: true },
    );
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value).toMatchObject({
      found: true,
      domain: "t1337.test",
      status: "pending",
      verificationStarted: true,
    });
    const records = (r.value as { records: Array<{ purpose: string; status: string }> }).records;
    expect(records.map((x) => `${x.purpose}:${x.status}`)).toEqual([
      "SPF:verified",
      "DKIM:pending",
    ]);
    expect(domainCalls).toEqual([
      "GET /domains?limit=100",
      "POST /domains/dom-1/verify",
      "GET /domains/dom-1",
    ]);
  });
});

describe("the caps are the Owner's settings (#1337, §11.A)", () => {
  it("seeded with the defaults; the AI proposes, only the Owner's approval applies", async () => {
    const ai = { ...OWNER, actorKind: "ai" as const };
    let restored: Awaited<ReturnType<typeof execute>> | undefined;
    const read = await execute(registry, adapter, ai, "mail_caps.get", {});
    if (!read.ok) throw new Error(JSON.stringify(read.error));
    expect(read.value).toEqual({
      caps: { perRecipientPerDay: MAIL_RECIPIENT_CAP, livePerHour: LIVE_CAP },
    });
    // The AI cannot set them directly.
    const direct = await execute(registry, adapter, ai, "mail_caps.set", {
      perRecipientPerDay: 50,
      livePerHour: LIVE_CAP,
    });
    expect(direct.ok).toBe(false);
    const proposed = await execute(registry, adapter, ai, "owner_settings.propose_set_mail_caps", {
      perRecipientPerDay: 2,
    });
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    const { proposalId, preview } = proposed.value as {
      proposalId: string;
      preview: { changes: Record<string, unknown> };
    };
    expect(preview.changes).toEqual({ perRecipientPerDay: { from: MAIL_RECIPIENT_CAP, to: 2 } });
    // #1896 — the staging cap went with the staging outbox it counted.
    const staging = await execute(registry, adapter, ai, "owner_settings.propose_set_mail_caps", {
      stagingPerHour: 10,
    });
    expect(staging.ok).toBe(false);
    try {
      const executed = await execute(
        registry,
        adapter,
        { ...OWNER, actorKind: "system" },
        "owner_settings.execute_proposal",
        { proposalId },
      );
      if (!executed.ok) throw new Error(JSON.stringify(executed.error));
      const after = await execute(registry, adapter, ai, "mail_caps.get", {});
      if (!after.ok) throw new Error(JSON.stringify(after.error));
      expect(
        (after.value as { caps: { perRecipientPerDay: number } }).caps.perRecipientPerDay,
      ).toBe(2);
    } finally {
      // Restored for the files after this one (the caps row is preserved).
      // No throw in finally: a failed restore is reported by the check below.
      restored = await execute(registry, adapter, OWNER, "mail_caps.set", {
        perRecipientPerDay: MAIL_RECIPIENT_CAP,
        livePerHour: LIVE_CAP,
      });
    }
    expect(restored?.ok).toBe(true);
  });
});
