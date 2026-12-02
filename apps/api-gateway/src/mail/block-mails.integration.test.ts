// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the mails of the core blocks reach a visitor through the
 * gateway, end to end on real Postgres, with a fake transport:
 *
 *   - a format-2 plugin with the visitor-login and double-opt-in tables,
 *     provisioned by the loader, carrying the auth and newsletter plugins'
 *     own `mails` declarations (the names the blocks use);
 *   - the admin releases it, the gateway attaches it dispatch-only with the
 *     production wiring (`handleRequest`, public_role, the mail hook);
 *   - sign-up, password reset and double opt-in each mail the visitor a
 *     link signed for this plugin, operation and environment, and the link
 *     opens the operation: a bare token is refused;
 *   - an operation whose block may name a mail answers no sooner when it
 *     named none (an unknown address, a confirmed subscriber).
 *
 * The block names the mail (`VisitorWriteEvent.blockMails`); the gateway's
 * mail hook sends exactly those, counted in its ledger.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  drainProjectionOnce,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import { authMails } from "@caelo-cms/plugin-auth/mails";
import {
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
import { newsletterMails } from "@caelo-cms/plugin-newsletter/mails";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginTables,
  type PublicOperationDef,
  runTablesOf,
  visitorAuthInputs,
  z,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { invalidateRateLimitSpecCache } from "../middleware/rate-limit.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  gatewayMailLinks,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "../server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN } from "../test-support.js";
import { createGatewayMailHook } from "./sender.js";

const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");
const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL)
  throw new Error("ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL and PUBLIC_DATABASE_URL required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1893-mail";
const SCHEMA = "plugin_t1893_mail";
const SITE = "https://mail.example";
/** A short answer floor for the blocks that may name a mail (production: 2 s). */
const FLOOR_MS = 900;

const both = (checks: Record<string, unknown>) => ({ both: { within: "1h", checks } });
const until = { until: "expires_at" } as const;

/** The tables the visitor-login and double-opt-in blocks need (PUBLIC_BLOCK_TABLE_CONTRACTS). */
const TABLES = {
  auth_config: {
    description: "Sign-up settings.",
    columns: { signup_open: "bool", password_min_length: "int" },
    direction: { publish: { when: "release", columns: ["signup_open", "password_min_length"] } },
  },
  accounts: {
    description: "Visitor accounts.",
    columns: {
      email: "email",
      email_hash: "hash",
      password_hash: "hash",
      confirmed_at: "timestamp_nullable",
      blocked: "bool",
    },
    direction: both({
      email_hash: "row",
      password_hash: "row",
      confirmed_at: "row",
      blocked: "row",
    }),
    visitors: {
      insert: ["email", "email_hash", "password_hash"],
      update: ["password_hash", "confirmed_at"],
    },
    team: { update: ["blocked"], delete: true },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }],
  },
  sessions: {
    description: "Visitor sessions.",
    columns: { account_id: "uuid", token_hash: "hash", expires_at: "timestamp" },
    direction: both({ account_id: until, token_hash: until, expires_at: until }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], delete: true },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
    ],
  },
  reset_tokens: {
    description: "Password reset links.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({ account_id: until, token_hash: until, expires_at: until, used_at: until }),
    visitors: { insert: ["account_id", "token_hash", "expires_at"], update: ["used_at"] },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [{ columns: ["token_hash"], outside: true }],
  },
  verification_tokens: {
    description: "Verification links.",
    columns: {
      account_id: "uuid",
      token_hash: "hash",
      password_hash: "hash",
      expires_at: "timestamp",
      used_at: "timestamp_nullable",
    },
    direction: both({
      account_id: until,
      token_hash: until,
      password_hash: until,
      expires_at: until,
      used_at: until,
    }),
    visitors: {
      insert: ["account_id", "token_hash", "password_hash", "expires_at"],
      update: ["used_at"],
      delete: true,
    },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [
      { columns: ["token_hash"], outside: true },
      { columns: ["account_id"], outside: true },
    ],
  },
  login_throttle: {
    description: "Failed logins per address.",
    columns: {
      email_hash: "hash",
      failures: "int",
      window_started_at: "timestamp",
      expires_at: "timestamp",
    },
    direction: both({
      email_hash: until,
      failures: until,
      window_started_at: until,
      expires_at: until,
    }),
    visitors: {
      insert: ["email_hash", "failures", "window_started_at", "expires_at"],
      update: ["failures", "window_started_at", "expires_at"],
      delete: true,
    },
    retention: { live: "30d" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], unique: true, outside: true }],
  },
  subscribers: {
    description: "Newsletter subscribers.",
    columns: {
      email: "email",
      email_hash: "hash",
      confirm_token_hash: "hash",
      confirm_expires_at: "timestamp_nullable",
      confirmed_at: "timestamp_nullable",
      unsubscribed_at: "timestamp_nullable",
    },
    direction: both({
      email_hash: "row",
      confirm_token_hash: "row",
      confirm_expires_at: "row",
      confirmed_at: "row",
      unsubscribed_at: "row",
    }),
    visitors: {
      insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
      update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at", "unsubscribed_at"],
    },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [
      { columns: ["email_hash"], unique: true, outside: true },
      { columns: ["confirm_token_hash"], outside: true },
    ],
  },
} as const satisfies PluginTables;

/** A block operation; its reads and writes are what the block reaches. */
const block = (
  name: string,
  blockName: Extract<PublicOperationDef["run"], { action: "block" }>["block"],
  input: z.ZodType,
  options?: Record<string, string | number>,
): PublicOperationDef => {
  const run = { action: "block", block: blockName, ...(options ? { options } : {}) } as const;
  const used = runTablesOf(run, TABLES);
  return {
    name,
    kind: "write",
    captcha: "none",
    input,
    reads: [...used.reads],
    writes: [...used.writes],
    run,
  };
};

/** The operations the auth and newsletter mails link to, under their names. */
const PLUGIN = definePlugin<PluginContextTier1>({
  slug: SLUG,
  tier: 1,
  version: "1.0.0",
  manifestFormat: 2,
  schema: {},
  tables: TABLES,
  requestedCapabilities: ["email"],
  requires: ["email"],
  capabilityConstraints: { email: { maxDailySends: 1000 } },
  mails: { ...authMails, ...newsletterMails },
  mailUnsubscribe: {
    operation: "unsubscribe",
    label: "Unsubscribe",
    done: "You are unsubscribed.",
  },
  publicOperations: [
    block("signup", "visitor-auth.signup", visitorAuthInputs.credentials),
    block("verify_email", "visitor-auth.verify-email", visitorAuthInputs.verify),
    block("login", "visitor-auth.login", visitorAuthInputs.credentials),
    block("request_password_reset", "visitor-auth.request-password-reset", visitorAuthInputs.email),
    block("reset_password", "visitor-auth.reset-password", visitorAuthInputs.reset),
    block(
      "subscribe",
      "double-opt-in.subscribe",
      z.object({ email: z.string().max(254) }).strict(),
      {
        table: "subscribers",
        mail: "confirm_subscription",
        hours: 48,
      },
    ),
    block("confirm", "double-opt-in.confirm", z.object({ token: z.string().min(16) }).strict(), {
      table: "subscribers",
    }),
    block("unsubscribe", "mail.unsubscribe", z.object({ token: z.string().min(16) }).strict(), {
      table: "subscribers",
      column: "unsubscribed_at",
    }),
  ],
  operations: {},
});

interface Sent {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}
const sent: Sent[] = [];
const fakeTransport: EmailTransport = {
  send: async (m) => {
    sent.push({ to: m.to, subject: m.subject, text: m.text ?? "" });
    return { messageId: `fake-${sent.length}` };
  },
};

let adminAdapter: DatabaseAdapter;
let gatewayAdapter: DatabaseAdapter;
let pluginId = "";
let saved: {
  siteName: string | null;
  baseUrl: string | null;
  from: string | null;
  transport: string | null;
} | null = null;

/** Run `fn` as the system on `url`, scoped to the plugin's rows once it is known. */
async function as<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => as(ADMIN_URL as string, fn);

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  for (const url of [ADMIN_URL, PUBLIC_ADMIN_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL])
    await as(url as string, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await as(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM plugin_collect_state WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

let clientIp = 0;

/** A visitor's POST to one of the plugin's operations, from its own client IP. */
async function call(
  operation: string,
  body: unknown,
): Promise<{ status: number; data: unknown; ms: number }> {
  clientIp++;
  const started = performance.now();
  const r = await handleRequest(
    new Request(`http://localhost/api/plugin/${SLUG}/${operation}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_LIVE_ORIGIN,
        "X-Forwarded-For": `198.51.100.${clientIp % 250}`,
      },
      body: JSON.stringify(body),
    }),
  );
  const json = (await r.json()) as { data?: unknown; error?: unknown };
  return { status: r.status, data: json.data ?? json.error, ms: performance.now() - started };
}

/** The signed token of the link in the last mail to `to`, as the confirmation page sends it. */
function linkToken(to: string, operation: string): string {
  const mail = sent.filter((m) => m.to === to).at(-1);
  if (!mail) throw new Error(`no mail to ${to}`);
  const url = mail.text.match(/https:\/\/mail\.example\/api\/_caelo\/mail-link\/\S+/)?.[0];
  if (!url) throw new Error(`the mail to ${to} carries no link: ${mail.text}`);
  const parsed = new URL(url);
  expect(parsed.pathname).toBe(`/api/_caelo/mail-link/${SLUG}/${operation}`);
  return parsed.searchParams.get("token") ?? "";
}

beforeAll(async () => {
  process.env.CAELO_TRUSTED_PROXY_HOPS = "1";
  await cleanup();
  saved = await as(ADMIN_URL as string, async (tx) => {
    const [d] = (await tx`SELECT site_name, site_base_url FROM site_defaults WHERE id = 1`) as {
      site_name: string | null;
      site_base_url: string | null;
    }[];
    const [g] = (await tx`SELECT from_address, key_transport FROM gateway_mail_config
                          WHERE environment = 'live'`) as {
      from_address: string | null;
      key_transport: string | null;
    }[];
    await tx`UPDATE site_defaults SET site_name = 'Mail Example', site_base_url = ${SITE} WHERE id = 1`;
    await tx`UPDATE gateway_mail_config SET from_address = 'noreply@mail.example',
             key_transport = 'resend', key_set_at = now() WHERE environment = 'live'`;
    return {
      siteName: d?.site_name ?? null,
      baseUrl: d?.site_base_url ?? null,
      from: g?.from_address ?? null,
      transport: g?.key_transport ?? null,
    };
  });

  // --- Admin side: the loader provisions the tables; the release publishes them. ---
  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  const adminReport = await bootstrap({
    infra: {
      adapter: adminAdapter,
      stagingAdapter: STAGING_ADAPTER,
      registry: new OperationRegistry(),
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(adminReport.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  expect(pluginId).not.toBe("");
  await admin(
    (tx) =>
      tx`INSERT INTO ${tx(SCHEMA)}.auth_config (signup_open, password_min_length) VALUES (true, 10)`,
  );
  await registerTestLiveOrigin(ADMIN_URL as string);
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER);
  resetPluginHost();

  // --- Gateway side: production wiring, the mail hook with a fake transport. ---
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
  const registry = new OperationRegistry();
  registerGatewayOperations(registry);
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
      blockFloorMs: FLOOR_MS,
    }),
  );
  const report = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry, mailLinks: gatewayMailLinks },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(report.failed).toEqual([]);
  expect(report.loaded.map((p) => p.slug)).toEqual([SLUG]);
});

afterAll(async () => {
  unregisterVisitorWriteHook("mail");
  const s = saved;
  if (s)
    await as(ADMIN_URL as string, async (tx) => {
      await tx`UPDATE site_defaults SET site_name = ${s.siteName}, site_base_url = ${s.baseUrl} WHERE id = 1`;
      await tx`UPDATE gateway_mail_config SET from_address = ${s.from}, key_transport = ${s.transport},
               key_set_at = CASE WHEN ${s.transport}::text IS NULL THEN NULL ELSE key_set_at END
               WHERE environment = 'live'`;
    });
  await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
  await cleanup();
  await gatewayAdapter?.close();
  await adminAdapter?.close();
});

const EMAIL = "Kim@Example.com";
const KIM = "kim@example.com";
const PASSWORD = "correct horse battery";

describe("sign-up and password reset mail through the gateway (#1893)", () => {
  it("signs up: the verification mail carries a signed link that verifies the address", async () => {
    const signup = await call("signup", { email: EMAIL, password: PASSWORD });
    expect(signup).toMatchObject({ status: 200, data: { awaitingVerification: true } });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[KIM, "Confirm your e-mail address"]]);
    const token = linkToken(KIM, "verify_email");
    // The link's token works only as the host signed it.
    const bare = await call("verify_email", { token: token.split(".")[0], password: PASSWORD });
    expect(bare.status).toBe(422);
    const verified = await call("verify_email", { token, password: PASSWORD });
    expect(verified).toMatchObject({ status: 200, data: { verified: true } });
    expect((await call("login", { email: EMAIL, password: PASSWORD })).status).toBe(200);
  });

  it("signs up a known address with one answer and the existing-account mail", async () => {
    sent.length = 0;
    const again = await call("signup", { email: KIM, password: "another password!" });
    expect(again).toMatchObject({ status: 200, data: { awaitingVerification: true } });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[KIM, "You already have an account"]]);
  });

  it("mails a reset link only to a known address, and the link sets the new password", async () => {
    sent.length = 0;
    const unknown = await call("request_password_reset", { email: "nobody@example.com" });
    expect(unknown).toMatchObject({ status: 200, data: { issued: true } });
    expect(sent).toEqual([]);
    const known = await call("request_password_reset", { email: EMAIL });
    expect(known).toMatchObject({ status: 200, data: { issued: true } });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[KIM, "Reset your password"]]);
    // No mail is no faster than a mail: the answer waits for the floor (#763 M5).
    expect(unknown.ms).toBeGreaterThanOrEqual(FLOOR_MS);
    expect(known.ms).toBeGreaterThanOrEqual(FLOOR_MS);
    const token = linkToken(KIM, "reset_password");
    const reset = await call("reset_password", { token, newPassword: "a brand new secret" });
    expect(reset).toMatchObject({ status: 200, data: { reset: true } });
    expect((await call("login", { email: EMAIL, password: "a brand new secret" })).status).toBe(
      200,
    );
  });
});

describe("double opt-in mail through the gateway (#1893)", () => {
  it("mails the confirmation link, and the link confirms the subscription", async () => {
    sent.length = 0;
    const subscribed = await call("subscribe", { email: "Ann@Example.com" });
    expect(subscribed).toMatchObject({ status: 200, data: { awaitingConfirm: true } });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([
      ["ann@example.com", "Confirm your newsletter subscription"],
    ]);
    const token = linkToken("ann@example.com", "confirm");
    expect(await call("confirm", { token })).toMatchObject({
      status: 200,
      data: { confirmed: true },
    });
    // A confirmed address gets the same answer, no second mail, and no
    // quicker answer that would tell it is subscribed.
    const again = await call("subscribe", { email: "ann@example.com" });
    expect(again).toMatchObject({ status: 200, data: { awaitingConfirm: true } });
    expect(again.ms).toBeGreaterThanOrEqual(FLOOR_MS);
    expect(sent).toHaveLength(1);
  });

  it("counts every mail in the gateway's ledger as a mail to a typed address", async () => {
    const rows = (await as(
      PUBLIC_ADMIN_URL as string,
      (tx) => tx`SELECT mail, kind, outcome FROM gateway_mail_deliveries
                 WHERE plugin_id = ${pluginId}::uuid ORDER BY id`,
    )) as { mail: string; kind: string; outcome: string }[];
    expect(rows).toEqual([
      { mail: "verify_email", kind: "request", outcome: "sent" },
      { mail: "signup_existing_account", kind: "request", outcome: "sent" },
      { mail: "password_reset", kind: "request", outcome: "sent" },
      { mail: "confirm_subscription", kind: "request", outcome: "sent" },
    ]);
  });
});
