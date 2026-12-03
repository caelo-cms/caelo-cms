// SPDX-License-Identifier: MPL-2.0

/**
 * #1729, epic #1893 — the gateway half of `email` for a runtime-installed
 * plugin (docs/dev/external-plugin-brokers.md §7.3, docs/dev/mail.md). The
 * admin stages, approves and activates an installed plugin of manifest
 * format 2 that declares core's double opt-in over a both table and the
 * confirmation mail the block names, and releases it; the gateway, with
 * its real identity (public_role, no cms_admin pool), attaches it from
 * what the admin published and serves a visitor's sign-up through
 * `handleRequest`. The block names the mail and the gateway's mail hook
 * sends it with a link signed for the plugin, the operation and the
 * environment, exactly as for a shipped plugin (one plugin model); no
 * plugin code runs on the gateway, and the plugin gets no mail handle
 * there. The plugin also holds a `cms_admin` grant: the gateway reads
 * grants without their constraints, and attaches it all the same (no
 * installed plugin's code calls core there).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  drainProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  bootstrapDispatchOnly,
  type EmailTransport,
  loadedPlugins,
  registerGatewayOperations,
  registerVisitorWriteHook,
  resetDispatchOnlyHost,
  resetPluginHost,
  unregisterVisitorWriteHook,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { createGatewayMailHook } from "./mail/sender.js";
import { invalidateRateLimitSpecCache } from "./middleware/rate-limit.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  gatewayMailLinks,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "./server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN } from "./test-support.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL || !STAGING_ADMIN_URL) {
  throw new Error("the admin, public and staging database URLs are required");
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1729-letter";
const SCHEMA = "plugin_t1729_letter";
const SITE = "https://letter.example";
const system = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1729-gw" };

/** The confirm input as an installed plugin declares it (JSON Schema, the safe subset). */
const tokenInput = {
  type: "object",
  additionalProperties: false,
  required: ["token"],
  properties: { token: { type: "string", minLength: 16, maxLength: 512 } },
};

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  schema: {},
  tables: {
    subscribers: {
      description: "Who signed up for the letter.",
      columns: {
        email: "email",
        email_hash: "hash",
        confirm_token_hash: "hash",
        confirm_expires_at: "timestamp_nullable",
        confirmed_at: "timestamp_nullable",
      },
      direction: {
        both: {
          within: "1h",
          checks: {
            email_hash: "row",
            confirm_token_hash: "row",
            confirm_expires_at: "row",
            confirmed_at: "row",
          },
        },
      },
      visitors: {
        insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
        update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at"],
      },
      retention: { live: "forever" },
      dailyCap: 1000,
      indexes: [
        { columns: ["email_hash"], unique: true, outside: true },
        { columns: ["confirm_token_hash"], outside: true },
      ],
    },
  },
  requires: ["email"],
  requestedCapabilities: ["email", "cms_admin"],
  capabilityReasons: { email: "Confirm sign-ups", cms_admin: "Read the pages it lists" },
  capabilityConstraints: {
    cms_admin: { operations: ["pages.list"] },
    email: { maxDailySends: 100 },
  },
  mails: {
    confirm_it: {
      description: "Asks the visitor who signed up to confirm the address.",
      on: { send: true },
      to: { recipient: true },
      link: { operation: "confirm", label: "Confirm", done: "Confirmed." },
      template: { subject: "Confirm your sign-up", text: ["Please confirm: {{link.url}}"] },
    },
  },
  publicOperations: [
    {
      name: "subscribe",
      kind: "write",
      captcha: "none",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["email"],
        properties: {
          email: { type: "string", maxLength: 254, format: "email" },
          hp_address: { type: "string", maxLength: 500 },
        },
      },
      reads: ["subscribers"],
      writes: ["subscribers"],
      run: {
        action: "block",
        block: "double-opt-in.subscribe",
        options: { table: "subscribers", mail: "confirm_it", hours: 48 },
      },
    },
    {
      name: "confirm",
      kind: "write",
      captcha: "none",
      inputJsonSchema: tokenInput,
      reads: ["subscribers"],
      writes: ["subscribers"],
      run: { action: "block", block: "double-opt-in.confirm", options: { table: "subscribers" } },
    },
  ],
  operations: ["noop"],
};
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,operations:{noop:async()=>null}};`;

interface Sent {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}
const sent: Sent[] = [];
const fakeTransport: EmailTransport = {
  send: async (m) => {
    sent.push({ to: m.to, subject: m.subject, text: m.text ?? "" });
    return { messageId: `t1729-${sent.length}` };
  },
};

let adminAdapter: DatabaseAdapter;
let gatewayAdapter: DatabaseAdapter;
/** No shipped plugins: the installed one is the only plugin either host runs. */
let pluginsRoot = "";
const stagingAdapter = stagingPublicAdapter(STAGING_ADMIN_URL);
const registry = new OperationRegistry();
let saved: { siteName: string | null; baseUrl: string | null; from: string | null } | null = null;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

async function call(name: string, input: unknown, ctx: Parameters<typeof execute>[2] = system) {
  const r = await execute(registry, adminAdapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value;
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  for (const url of [ADMIN_URL, PUBLIC_ADMIN_URL, STAGING_ADMIN_URL] as string[]) {
    await onDb(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`));
  }
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`UPDATE email_config SET transport = 'none', config_json = '{}' WHERE id = 1`;
  });
}

/** A visitor's POST to one of the plugin's operations on the live gateway. */
async function visitor(operation: string, body: unknown) {
  const r = await handleRequest(
    new Request(`http://localhost/api/plugin/${SLUG}/${operation}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_LIVE_ORIGIN,
        "X-Forwarded-For": "203.0.113.17, 34.120.0.1",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: r.status, body: await r.json() };
}

beforeAll(async () => {
  process.env.CAELO_TRUSTED_PROXY_HOPS = "2";
  await cleanup();
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-t1729-gw-"));
  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registerAdminOps(registry);
  saved = await onDb(ADMIN_URL as string, async (tx) => {
    const [d] = (await tx`SELECT site_name, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_name: string | null;
      site_base_url: string | null;
    }[];
    const [g] = (await tx`SELECT from_address FROM gateway_mail_config
                          WHERE environment = 'live'`) as { from_address: string | null }[];
    // `requires: ["email"]`: approval needs a transport that can deliver.
    await tx`UPDATE email_config SET transport = 'resend', from_address = 'noreply@t1729.test',
               config_json = '{"apiKey":"re_test_key"}' WHERE id = 1`;
    await tx`UPDATE site_defaults SET site_name = 'Letter Example', site_base_url = ${SITE} WHERE id = 1`;
    await tx`UPDATE gateway_mail_config SET from_address = 'noreply@letter.example',
             key_transport = 'resend', key_set_at = now() WHERE environment = 'live'`;
    return {
      siteName: d?.site_name ?? null,
      baseUrl: d?.site_base_url ?? null,
      from: g?.from_address ?? null,
    };
  });
  const boot = await bootstrap({
    infra: { adapter: adminAdapter, stagingAdapter, registry },
    pluginsRoot,
    systemActorId: SYSTEM_ACTOR_ID,
  });
  expect(boot.failed).toEqual([]);
  // --- Admin side: stage, approve as an Owner, activate. ---
  const ownerId = crypto.randomUUID();
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${ownerId}::uuid, 'human', 'owner')`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${ownerId}::uuid, ${`${ownerId}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${ownerId}::uuid, id FROM roles WHERE name = 'owner'`;
  });
  const staged = (await call("plugins.stage_installation", { manifest, source })) as {
    installationId: string;
    artifactDigest: string;
  };
  const review = (await call("plugins.list_installations", {})) as {
    installations: { id: string; currentStateDigest: string }[];
  };
  const item = review.installations.find((row) => row.id === staged.installationId);
  await call(
    "plugins.approve_installation",
    {
      installationId: staged.installationId,
      artifactDigest: staged.artifactDigest,
      expectedStateDigest: item?.currentStateDigest,
      capabilities: ["email", "cms_admin"],
    },
    { ...system, actorId: ownerId, actorKind: "human" },
  );
  const loaded = await activateApprovedExternalPlugin(staged.installationId);
  expect(loaded).toEqual({ loaded: true });
  await registerTestLiveOrigin(ADMIN_URL as string);
  await releaseProjectionForTests(adminAdapter, stagingAdapter, new Map([[SLUG, {}]]));
  // The admin process goes away; only the gateway's view remains.
  resetPluginHost();
  // --- Gateway side: its real identity, dispatch-only host, the mail hook. ---
  const urls = gatewayDatabaseUrls({
    PUBLIC_DATABASE_URL: PUBLIC_URL,
    CAELO_GATEWAY_ENVIRONMENT: "live",
  });
  gatewayAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: urls.public,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await gatewayAdapter.verifyRoles();
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  invalidateRateLimitSpecCache();
  registerVisitorWriteHook(
    "mail",
    createGatewayMailHook({
      adapter: gatewayAdapter,
      environment: "live",
      pluginOf: (slug) => loadedPlugins.bySlug(slug),
      readKey: async () => ({
        ok: true,
        key: { transport: "resend", apiKey: "re_test_0123456789" },
      }),
      transportFor: () => fakeTransport,
      blockFloorMs: 0,
    }),
  );
  const gatewayRegistry = new OperationRegistry();
  registerGatewayOperations(gatewayRegistry);
  const report = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: gatewayRegistry, mailLinks: gatewayMailLinks },
    pluginsRoot,
    systemActorId: SYSTEM_ACTOR_ID,
  });
  expect(report.failed).toEqual([]);
  expect(report.loaded.map((p) => p.slug)).toContain(SLUG);
});

afterAll(async () => {
  unregisterVisitorWriteHook("mail");
  const s = saved;
  if (s)
    await onDb(ADMIN_URL as string, async (tx) => {
      await tx`UPDATE site_defaults SET site_name = ${s.siteName}, site_base_url = ${s.baseUrl} WHERE id = 1`;
      await tx`UPDATE gateway_mail_config SET from_address = ${s.from}, key_transport = NULL,
               key_set_at = NULL WHERE environment = 'live'`;
    });
  await drainProjectionOnce(adminAdapter, stagingAdapter);
  await cleanup();
  await gatewayAdapter?.close();
  await adminAdapter?.close();
  await rm(pluginsRoot, { recursive: true, force: true });
});

describe("#1729 — a visitor's double opt-in of a runtime-installed plugin", () => {
  it("mails the declared confirmation with a signed link, and the link confirms", async () => {
    expect(loadedPlugins.bySlug(SLUG)?.provenance).toBe("runtime-authored");
    sent.length = 0;
    expect(await visitor("subscribe", { email: "Fan@Example.test" })).toEqual({
      status: 200,
      body: { ok: true, data: { awaitingConfirm: true } },
    });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([
      ["fan@example.test", "Confirm your sign-up"],
    ]);
    const link = sent[0]?.text.match(/https:\/\/letter\.example\/api\/_caelo\/mail-link\/\S+/)?.[0];
    if (!link) throw new Error(`the mail carries no link: ${sent[0]?.text}`);
    const url = new URL(link);
    expect(url.pathname).toBe(`/api/_caelo/mail-link/${SLUG}/confirm`);
    expect(await visitor("confirm", { token: url.searchParams.get("token") })).toEqual({
      status: 200,
      body: { ok: true, data: { confirmed: true } },
    });
  });

  it("books the mail in the gateway's ledger under the plugin's own id", async () => {
    const rows = await onDb(
      PUBLIC_ADMIN_URL as string,
      (tx) => tx`SELECT plugin_id::text AS plugin_id, mail, kind, outcome
                 FROM gateway_mail_deliveries WHERE mail = 'confirm_it'`,
    );
    expect(rows).toEqual([
      {
        plugin_id: loadedPlugins.bySlug(SLUG)?.pluginId,
        mail: "confirm_it",
        kind: "request",
        outcome: "sent",
      },
    ]);
  });
});
