// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the comments plugin's `new_comment` mail, end to end
 * on the gateway: the plugin's declared `submit` runs for a visitor, the
 * after-write hook the gateway registers sends the plugin's declared mail
 * to the team addresses its `notify` setting released, and the delivery
 * ledger records it, as the gateway's own login on the real cms_public.
 * The transport is a fake; everything else is the gateway's and the
 * plugin's own code.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import commentsPlugin from "@caelo-cms/plugin-comments";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import {
  registerVisitorWriteHook,
  runDeclaredPublicOperation,
  unregisterVisitorWriteHook,
} from "@caelo-cms/plugin-host";
import {
  type EmailTransport,
  type LoadedPlugin,
  mailRecipientHash,
} from "@caelo-cms/plugin-host/gateway";
import { type PluginContextTier1, publicOperationOf } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { GATEWAY_DATABASE_ROLES } from "../database-env.js";
import { createGatewayMailHook } from "./sender.js";

const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!PUBLIC_URL || !PUBLIC_ADMIN_URL) {
  throw new Error("PUBLIC_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL are required");
}

const PLUGIN_ID = crypto.randomUUID();
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const TEAM = ["moderators@acme.test", "editor@acme.test"];
const plugin = {
  pluginId: PLUGIN_ID,
  slug: "comments",
  definition: commentsPlugin,
} as unknown as LoadedPlugin;

interface Sent {
  to: string;
  subject: string;
  text: string;
}
let sent: Sent[] = [];
let inserts = 0;
let adapter: DatabaseAdapter;
let environment: "live" | "staging" = "live";

const fakeTransport: EmailTransport = {
  send: async (m) => {
    sent.push({ to: m.to, subject: m.subject, text: m.text ?? "" });
    return { messageId: `fake-${sent.length}` };
  },
};

async function publisher<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** What the admin's Publish live releases for the plugin's `notify` setting. */
async function releaseTeam(addresses: readonly string[]): Promise<void> {
  await publisher(async (tx) => {
    await tx`DELETE FROM published_plugin_rows WHERE plugin_id = ${PLUGIN_ID}::uuid`;
    await tx`INSERT INTO published_plugin_rows (plugin_id, table_name, row_id, row) VALUES
      (${PLUGIN_ID}::uuid, 'caelo_mail_team', ${crypto.randomUUID()}::uuid,
       ${JSON.stringify({ kind: "team", mail: "new_comment", key: "[]", addresses })}::text::jsonb)`;
  });
}

/** A visitor's comment, as the gateway runs `submit`: the declared insert, then the after-write hooks. */
async function submit(body: Record<string, unknown>): Promise<unknown> {
  const op = publicOperationOf(commentsPlugin.publicOperations, "submit");
  if (!op) throw new Error("submit missing");
  const ctx = {
    invocation: { origin: "visitor", actorId: "visitor" },
    // The outside twin of the collect table (its rows are not what this test reads).
    query: {
      insert: async () => {
        inserts += 1;
        return { id: crypto.randomUUID() };
      },
    },
  } as unknown as PluginContextTier1;
  return runDeclaredPublicOperation(
    op,
    ctx,
    body,
    PLUGIN_ID,
    { pluginId: PLUGIN_ID, pluginSlug: "comments" },
    commentsPlugin.tables,
  );
}

async function ledger(): Promise<{ mail: string; kind: string; outcome: string }[]> {
  return publisher(
    (tx) => tx`SELECT mail, kind, outcome FROM gateway_mail_deliveries
               WHERE plugin_id = ${PLUGIN_ID}::uuid ORDER BY id`,
  );
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: PUBLIC_URL,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await adapter.verifyRoles();
  await publisher(async (tx) => {
    await tx`
      INSERT INTO published_gateway_settings (id, cookie_secret, max_body_bytes, captcha_provider,
        captcha_pow_target_prefix, mail_link_key, mail_from, mail_per_recipient_per_day,
        mail_site_per_hour, mail_team_per_hour, mail_site_url)
      VALUES (1, ${"c".repeat(64)}, 65536, 'pow', '000fff', ${"ab".repeat(32)}, '"Acme" <noreply@acme.test>',
        100, 1000, 1000, 'https://acme.test')
      ON CONFLICT (id) DO UPDATE SET mail_link_key = EXCLUDED.mail_link_key,
        mail_from = EXCLUDED.mail_from,
        mail_per_recipient_per_day = EXCLUDED.mail_per_recipient_per_day,
        mail_site_per_hour = EXCLUDED.mail_site_per_hour,
        mail_team_per_hour = EXCLUDED.mail_team_per_hour,
        mail_site_url = EXCLUDED.mail_site_url`;
    await tx`DELETE FROM published_mail_frame`;
    await tx`INSERT INTO published_mail_frame (id, frame, site_name, logo_path)
             VALUES (1, NULL, 'Acme', '/_caelo/media/logo')`;
    await tx`DELETE FROM published_staging_mail_team`;
    await tx`INSERT INTO published_staging_mail_team (recipient_hash) VALUES (${mailRecipientHash(TEAM[0] as string)})`;
  });
  const hook = (env: "live" | "staging") =>
    createGatewayMailHook({
      adapter,
      environment: env,
      pluginOf: (slug) => (slug === "comments" ? plugin : undefined),
      readKey: async () => ({
        ok: true,
        key: { transport: "resend", apiKey: "re_test_0123456789" },
      }),
      transportFor: () => fakeTransport,
    });
  const live = hook("live");
  const staging = hook("staging");
  registerVisitorWriteHook("t1893-comments-mail", (event) =>
    environment === "live" ? live(event) : staging(event),
  );
});

beforeEach(() => {
  sent = [];
  inserts = 0;
  environment = "live";
});

afterAll(async () => {
  unregisterVisitorWriteHook("t1893-comments-mail");
  await publisher(async (tx) => {
    await tx`DELETE FROM published_plugin_rows WHERE plugin_id = ${PLUGIN_ID}::uuid`;
    await tx`DELETE FROM gateway_mail_deliveries WHERE plugin_id = ${PLUGIN_ID}::uuid`;
  });
  await adapter.close();
});

describe("comments: the new_comment mail (epic #1893)", () => {
  it("tells the team addresses about a comment waiting for moderation, with its text", async () => {
    await releaseTeam(TEAM);
    const answer = await submit({
      pageId: PAGE_ID,
      authorName: "Ann",
      content: "Is this still true?",
    });
    expect(answer).toMatchObject({ status: "pending" });
    expect(inserts).toBe(1);
    expect(sent.map((m) => m.to)).toEqual(TEAM);
    expect(sent[0]?.subject).toBe("A new comment waits for moderation on Acme");
    expect(sent[0]?.text).toContain("Is this still true?");
    expect(sent[0]?.text).toContain("once the team approves it");
    expect((await ledger()).map((r) => [r.mail, r.kind, r.outcome])).toEqual([
      ["new_comment", "team", "sent"],
    ]);
  });

  it("sends nothing for a bot's comment the honeypot caught: nothing was written", async () => {
    await releaseTeam(TEAM);
    await submit({
      pageId: PAGE_ID,
      authorName: "Bot",
      content: "buy now",
      [HONEYPOT_FIELD_NAME]: "filled",
    });
    expect(inserts).toBe(0);
    expect(sent).toEqual([]);
  });

  it("sends nothing while the notify setting holds no address", async () => {
    await releaseTeam([]);
    await submit({ pageId: PAGE_ID, authorName: "Ann", content: "Hello" });
    expect(inserts).toBe(1);
    expect(sent).toEqual([]);
  });

  it("on staging mails only the site's own team, marked", async () => {
    await releaseTeam(TEAM);
    environment = "staging";
    await submit({ pageId: PAGE_ID, authorName: "Tess", content: "A test comment" });
    expect(sent.map((m) => m.to)).toEqual([TEAM[0]]);
    expect(sent[0]?.subject).toBe("[Staging] A new comment waits for moderation on Acme");
  });
});
