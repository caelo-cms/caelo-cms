// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C (#1735) — a runtime-installed plugin sends its
 * declared mails exactly as a shipped plugin does: staged, approved by an
 * Owner, activated, then run in the real Deno sandbox, through the
 * admin's sender, the live release's design and the delivery ledger, on a
 * real Postgres (docs/dev/mail.md).
 *
 * Adversarial: the plugin cannot send a mail it did not declare, add a
 * recipient to its team mail, send a free-form mail or HTML outside the
 * mail rules, mail from a render or a content-feed call, or send past the
 * daily cap the Owner approved with it, nor past the lower cap the Owner
 * set for it afterwards; parallel sends cannot overshoot that cap, a
 * package without a cap is not staged, and a plugin whose approved version
 * holds no cap sends nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { freezeRelease, pointLiveRelease } from "@caelo-cms/migrations/public-projection";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  type EmailTransport,
  type LoadedPlugin,
  loadedPlugins,
  mailRecipientHash,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { createAdminMailSender } from "../email/declared-send.js";
import { lockPluginRow } from "../locks.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !STAGING_ADMIN_URL) {
  throw new Error("DB URLs required (ADMIN, PUBLIC_ADMIN, PUBLIC_STAGING_ADMIN)");
}

const system = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "t1735-declared-mail",
};
const LIVE = "https://www.t1735.test";
const SLUGS = ["ext-news", "ext-news-cap"];

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
const sent: Array<{ to: string; subject: string; html: string }> = [];
const transport: EmailTransport = {
  send: async (m) => {
    sent.push({ to: m.to, subject: m.subject, html: m.html });
    return { messageId: `t1735-${sent.length}` };
  },
};
const declared = () =>
  createAdminMailSender({ registry, adapter, transport: async () => transport });

/** Test-only reads and cleanup on their own connection, as the other mail suites do. */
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

async function call(
  name: string,
  input: unknown,
  ctx = system as { actorId: string; actorKind: "system" | "human"; requestId: string },
) {
  const result = await execute(registry, adapter, ctx, name, input);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function owner() {
  const id = crypto.randomUUID();
  await adapter.withAdminTransaction(system, async (tx) => {
    await tx.execute(
      sql`INSERT INTO actors (id,kind,display_name) VALUES (${id}::uuid,'human','owner')`,
    );
    await tx.execute(
      sql`INSERT INTO users (id,email,password_hash) VALUES (${id}::uuid,${`${id}@example.test`},'test-only')`,
    );
    await tx.execute(
      sql`INSERT INTO user_roles (user_id,role_id) SELECT ${id}::uuid,id FROM roles WHERE name='owner'`,
    );
  });
  return { ...system, actorId: id, actorKind: "human" as const };
}

/** A format-2 plugin with a team mail and a campaign, capped at `cap` mails a day. */
function newsPlugin(slug: string, cap: number) {
  return {
    manifest: {
      slug,
      version: "1.0.0",
      tier: 2,
      manifestFormat: 2,
      schema: {},
      operations: ["campaign", "foreign", "team_to", "free", "close"],
      requires: ["email"],
      requestedCapabilities: ["email"],
      capabilityReasons: { email: "Send the approved campaign to subscribers" },
      capabilityConstraints: { email: { maxDailySends: cap } },
      config: {
        notify: {
          type: "emails",
          label: "Team",
          description: "Who hears about closed cases.",
          effect: "none",
          default: ["team@t1735.test"],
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
          description: "One approved campaign to one subscriber.",
          on: { send: true },
          to: { recipient: true },
          values: { body: { label: "Body", maxLength: 5000, html: true } },
          template: { subject: "News from {{site.name}}", text: ["{{values.body}}"] },
        },
      },
    },
    source: `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{
      campaign: async (ctx, args) => ctx.email.send({ mail: "news", to: args.to, values: { body: args.body ?? "<p>Hello</p>" } }),
      foreign: async (ctx) => ctx.email.send({ mail: "confirm_subscription", to: "x@example.test" }),
      team_to: async (ctx) => ctx.email.send({ mail: "closed", to: "attacker@example.test" }),
      free: async (ctx) => ctx.email.send({ to: "x@example.test", subject: "s", html: "<p>x</p>", text: "x" }),
      close: async () => ({ closed: true }),
    }};`,
  };
}

/** Stage, approve as an Owner and activate one external artifact. */
async function install(p: ReturnType<typeof newsPlugin>): Promise<string> {
  const staged = (await call("plugins.stage_installation", {
    manifest: p.manifest,
    source: p.source,
  })) as { installationId: string; pluginId: string; artifactDigest: string };
  const review = (await call("plugins.list_installations", {})) as {
    installations: { id: string; currentStateDigest: string }[];
  };
  const item = review.installations.find((row) => row.id === staged.installationId);
  if (!item) throw new Error("review missing");
  await call(
    "plugins.approve_installation",
    {
      installationId: staged.installationId,
      artifactDigest: staged.artifactDigest,
      expectedStateDigest: item.currentStateDigest,
      capabilities: p.manifest.requestedCapabilities,
    },
    await owner(),
  );
  const loaded = await activateApprovedExternalPlugin(staged.installationId);
  if (!loaded.loaded) throw new Error(`activation failed: ${loaded.reason}`);
  return staged.pluginId;
}

const run = (slug: string, operationName: string, invocation: PluginInvocation, args = {}) =>
  runPluginOperation({ pluginSlug: slug, operationName, args, invocation });
const worker = { origin: "worker" as const, actorId: system.actorId };

async function ledgerOf(pluginId: string) {
  return (await onAdmin(
    (tx) =>
      tx`SELECT template, kind, outcome FROM public_mail_deliveries
         WHERE plugin_id = ${pluginId}::uuid ORDER BY id`,
  )) as { template: string; kind: string; outcome: string }[];
}

let newsId = "";
let capId = "";
/** The site's name and base URL before this file set its own (restored after). */
let siteBefore: { site_name: string | null; site_base_url: string | null } = {
  site_name: null,
  site_base_url: null,
};

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registerAdminOps(registry);
  await adapter.withAdminTransaction(system, async (tx) => {
    for (const slug of SLUGS)
      await tx.execute(
        sql.raw(`DROP SCHEMA IF EXISTS plugin_${slug.replaceAll("-", "_")} CASCADE`),
      );
    // An installation that requires email is approved only with a working transport.
    await tx.execute(sql`UPDATE email_config SET transport = 'resend', from_address = 'noreply@t1735.test',
             config_json = '{"apiKey":"re_test_key"}' WHERE id = 1`);
    const [site] = (await tx.execute(
      sql`SELECT site_name, site_base_url FROM site_defaults WHERE id = 1`,
    )) as unknown as { site_name: string | null; site_base_url: string | null }[];
    if (site) siteBefore = site;
    await tx.execute(
      sql`UPDATE site_defaults SET site_name = 'T1735', site_base_url = ${LIVE} WHERE id = 1`,
    );
  });
  await bootstrap({
    infra: {
      adapter,
      registry,
      lockPluginRow,
      stagingAdapter: stagingPublicAdapter(STAGING_ADMIN_URL as string),
      mailLinks: async () => ({ origin: LIVE, key: "ab".repeat(32), environment: "live" }),
      mailSender: declared().sender,
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: system.actorId,
  });
  newsId = await install(newsPlugin("ext-news", 100));
  capId = await install(newsPlugin("ext-news-cap", 2));
  // The admin's mails wear the live release's design (its site name).
  const runId = crypto.randomUUID();
  await adapter.withAdminTransaction(system, async (tx) => {
    await freezeRelease(tx, {
      runId,
      reason: "stage",
      declarations: new Map(),
      completeness: "as-loaded",
    });
    await pointLiveRelease(tx, runId);
  });
});

afterAll(async () => {
  resetPluginHost();
  await onAdmin(async (tx) => {
    await tx`DELETE FROM public_mail_deliveries`;
    await tx`DELETE FROM projection_release_pointers`;
    await tx`UPDATE email_config SET transport = 'none', config_json = '{}' WHERE id = 1`;
    // site_defaults is a seed table the per-file reset keeps: a later file
    // must not render this file's site name into its pages.
    await tx`UPDATE site_defaults SET site_name = ${siteBefore.site_name},
               site_base_url = ${siteBefore.site_base_url} WHERE id = 1`;
    for (const slug of SLUGS)
      await tx.unsafe(`DROP SCHEMA IF EXISTS plugin_${slug.replaceAll("-", "_")} CASCADE`);
  });
  await adapter.close();
});

describe("#1735 — an installed plugin sends its declared mails", () => {
  it("sends its campaign from a worker and an approved call, in the live design, counted in the ledger", async () => {
    sent.length = 0;
    const w = await run("ext-news", "campaign", worker, { to: "Reader@Example.test" });
    if (!w.ok) throw new Error(JSON.stringify(w.error));
    expect(w.value).toEqual({ sent: 1, skipped: {} });
    const a = await run(
      "ext-news",
      "campaign",
      { origin: "approved", actorId: system.actorId },
      { to: "second@example.test" },
    );
    expect(a.ok ? a.value : a.error).toEqual({ sent: 1, skipped: {} });
    expect(sent.map((s) => [s.to, s.subject])).toEqual([
      ["reader@example.test", "News from T1735"],
      ["second@example.test", "News from T1735"],
    ]);
    expect(sent[0]?.html).toContain("<p>Hello</p>");
    expect(await ledgerOf(newsId)).toEqual([
      { template: "news", kind: "recipient", outcome: "sent" },
      { template: "news", kind: "recipient", outcome: "sent" },
    ]);
  });

  it("refuses a mail it did not declare, a recipient on its team mail and a free-form mail (adversarial)", async () => {
    sent.length = 0;
    const before = (await ledgerOf(newsId)).length;
    const foreign = await run("ext-news", "foreign", worker);
    expect(foreign.ok ? "" : JSON.stringify(foreign.error)).toContain(
      'declares no mail \\"confirm_subscription\\"',
    );
    const teamTo = await run("ext-news", "team_to", worker);
    expect(teamTo.ok ? "" : JSON.stringify(teamTo.error)).toContain("it takes no `to`");
    // The sandbox carries a declared mail only: subject and HTML never cross.
    const free = await run("ext-news", "free", worker);
    expect(free.ok).toBe(false);
    expect(sent).toEqual([]);
    expect((await ledgerOf(newsId)).length).toBe(before);
  });

  it("refuses HTML outside the mail rules, naming the element (adversarial)", async () => {
    sent.length = 0;
    const r = await run("ext-news", "campaign", worker, {
      to: "victim@example.test",
      body: '<p>Hi</p><script>steal()</script><form action="https://evil.test"></form>',
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const out = r.value as { sent: number; skipped: Record<string, number>; notes: string[] };
    expect(out.sent).toBe(0);
    expect(out.skipped).toEqual({ render: 1 });
    expect(out.notes.join(" ")).toContain("<script>");
    expect(sent).toEqual([]);
    expect((await ledgerOf(newsId)).at(-1)).toEqual({
      template: "news",
      kind: "recipient",
      outcome: "failed",
    });
  });

  it("is not staged without a daily mail cap (adversarial)", async () => {
    const { capabilityConstraints: _cap, ...uncapped } = newsPlugin("ext-news-nocap", 1).manifest;
    const r = await execute(registry, adapter, system, "plugins.stage_installation", {
      manifest: uncapped,
      source: newsPlugin("ext-news-nocap", 1).source,
    });
    expect(r.ok ? "" : JSON.stringify(r.error)).toContain(
      "capabilityConstraints.email.maxDailySends",
    );
  });

  it("sends nothing from a render or a content-feed call (adversarial)", async () => {
    sent.length = 0;
    const before = (await ledgerOf(newsId)).length;
    const calls: Array<[string, PluginInvocation]> = [
      ["render", { origin: "render", actorId: system.actorId }],
      ["feed", { origin: "feed", feed: "draft", actorId: system.actorId }],
    ];
    for (const [origin, invocation] of calls) {
      const r = await run("ext-news", "campaign", invocation, { to: "victim@example.test" });
      expect(r.ok ? "" : JSON.stringify(r.error)).toContain(`cannot mail from a ${origin} call`);
    }
    expect(sent).toEqual([]);
    expect((await ledgerOf(newsId)).length).toBe(before);
  });

  it("past its approved daily cap the plugin's mails are held, with the reason (adversarial)", async () => {
    sent.length = 0;
    const out = [];
    for (const to of ["one@example.test", "two@example.test", "three@example.test"]) {
      const r = await run("ext-news-cap", "campaign", worker, { to });
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      out.push(r.value);
    }
    expect(out.slice(0, 2)).toEqual([
      { sent: 1, skipped: {} },
      { sent: 1, skipped: {} },
    ]);
    expect(out[2]).toEqual({
      sent: 0,
      skipped: { "plugin-cap": 1 },
      notes: [
        expect.stringContaining(
          "daily mail cap approved with it (2 in any 24 hours): 2 of its mails went out",
        ),
      ],
    });
    expect(sent.map((s) => s.to)).toEqual(["one@example.test", "two@example.test"]);
    expect((await ledgerOf(capId)).map((r) => r.outcome)).toEqual(["sent", "sent"]);
    // The cap is the plugin's own: another plugin still sends.
    const other = await run("ext-news", "campaign", worker, { to: "four@example.test" });
    expect(other.ok ? other.value : other.error).toEqual({ sent: 1, skipped: {} });
  });

  it("parallel sends cannot overshoot the cap (adversarial)", async () => {
    await onAdmin((tx) => tx`DELETE FROM public_mail_deliveries WHERE plugin_id = ${capId}::uuid`);
    const plugin = loadedPlugins.bySlug("ext-news-cap") as LoadedPlugin;
    const { sender } = declared();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        sender.send(plugin, worker, {
          mail: "news",
          to: `p${i}@example.test`,
          values: { body: "<p>Hi</p>" },
        }),
      ),
    );
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(2);
    expect(results.filter((r) => r.skipped["plugin-cap"] === 1)).toHaveLength(6);
  });

  it("the Owner's lower cap holds an installed plugin to less than its receipt (#1735)", async () => {
    sent.length = 0;
    const setCap = async (dailyCap: number | null) =>
      call("plugins.set_mail_cap", { pluginId: newsId, dailyCap }, await owner());
    // Above the receipt's 100: refused, with the new-version step.
    const above = await execute(registry, adapter, await owner(), "plugins.set_mail_cap", {
      pluginId: newsId,
      dailyCap: 101,
    });
    expect(above.ok ? "" : JSON.stringify(above.error)).toContain(
      "101 is above the 100 mails a day approved with plugin",
    );
    await onAdmin((tx) => tx`DELETE FROM public_mail_deliveries WHERE plugin_id = ${newsId}::uuid`);
    await setCap(1);
    const first = await run("ext-news", "campaign", worker, { to: "o1@example.test" });
    expect(first.ok ? first.value : first.error).toEqual({ sent: 1, skipped: {} });
    const second = await run("ext-news", "campaign", worker, { to: "o2@example.test" });
    expect(second.ok ? second.value : second.error).toEqual({
      sent: 0,
      skipped: { "plugin-cap": 1 },
      notes: [
        expect.stringContaining(
          "the daily mail cap the Owner set for it (1 in any 24 hours, below the 100 approved with it): 1 of its mails went out",
        ),
      ],
    });
    expect(sent.map((m) => m.to)).toEqual(["o1@example.test"]);
    // Cleared, the receipt's cap binds again.
    await setCap(null);
    const third = await run("ext-news", "campaign", worker, { to: "o3@example.test" });
    expect(third.ok ? third.value : third.error).toEqual({ sent: 1, skipped: {} });
  });

  it("a plugin whose approved version holds no cap books nothing; a shipped plugin's cap is its manifest's", async () => {
    const reserve = (pluginId: string, n: number) =>
      execute(registry, adapter, system, "public_mail_deliveries.reserve_declared", {
        pluginId,
        mail: "news",
        kind: "recipient",
        recipientHash: mailRecipientHash(`r${n}@example.test`),
      });
    const ids = await onAdmin(async (tx) => {
      const rows = (await tx`
        INSERT INTO plugins (slug, version, tier, status, manifest_json, manifest_signature, source_code, submitted_by)
        VALUES ('t1735-uncapped', '1.0.0', 2, 'active', '{}'::jsonb, NULL, '', ${system.actorId}::uuid),
               ('t1735-shipped', '1.0.0', 1, 'active',
                '{"capabilityConstraints":{"email":{"maxDailySends":1}}}'::jsonb, 'test-only', NULL, ${system.actorId}::uuid)
        RETURNING slug, id::text AS id`) as { slug: string; id: string }[];
      return Object.fromEntries(rows.map((r) => [r.slug, r.id])) as Record<string, string>;
    });
    const uncapped = ids["t1735-uncapped"] as string;
    const shipped = ids["t1735-shipped"] as string;
    expect(await reserve(uncapped, 1)).toEqual({ ok: true, value: { refused: "plugin-no-cap" } });
    const first = await reserve(shipped, 1);
    expect(first.ok && "deliveryId" in first.value).toBe(true);
    expect(await reserve(shipped, 2)).toEqual({
      ok: true,
      value: { refused: "plugin-cap", cap: 1, capSource: "granted", count: 1 },
    });
    // A test mail to the acting human is the Owner's own check, never capped by the plugin.
    const test = await execute(
      registry,
      adapter,
      system,
      "public_mail_deliveries.reserve_declared",
      {
        pluginId: uncapped,
        mail: "news",
        kind: "test",
        recipientHash: mailRecipientHash("owner@example.test"),
      },
    );
    expect(test.ok && "deliveryId" in test.value).toBe(true);
    await onAdmin(async (tx) => {
      await tx`DELETE FROM public_mail_deliveries WHERE plugin_id IN (${uncapped}::uuid, ${shipped}::uuid)`;
      await tx`DELETE FROM plugins WHERE id IN (${uncapped}::uuid, ${shipped}::uuid)`;
    });
  });
});
