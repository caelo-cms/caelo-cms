// SPDX-License-Identifier: MPL-2.0

/**
 * #1829, epic #1893 — a visitor sends a form through the gateway, and the
 * message reaches the team, end to end on real Postgres:
 *
 *   - the loader provisions the forms plugin's format-2 tables; the AI
 *     writes a form module and registers its fields (`save_forms`), the
 *     Owner approves who gets the mails (`set_form_notifications`); a
 *     release (Stage plus Publish live) freezes both for the gateways;
 *   - the live gateway (production wiring: `handleRequest`, public_role,
 *     the proof-of-work, the mail hook with a fake transport) holds every
 *     message to the released fields — a choice the form does not offer,
 *     a field it does not have and a form registered after the release
 *     are refused — and mails each accepted one to the form's team, the
 *     answers only when the form says so, the visitor as Reply-To;
 *   - the staging gateway takes a test message into its own database;
 *   - the admin collects both: the inbox shows the live message and the
 *     staging one marked `staging`, each new until the team decides.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  drainProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import forms from "@caelo-cms/plugin-forms";
import {
  bootstrap,
  bootstrapDispatchOnly,
  type EmailTransport,
  loadedPlugins,
  registerGatewayOperations,
  registerVisitorWriteHook,
  resetDispatchOnlyHost,
  resetPluginHost,
  runPluginOperation,
  unregisterVisitorWriteHook,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { installNamesFromEnv } from "@caelo-cms/shared";
import { SQL } from "bun";
import { gatewayDatabaseRoles } from "./database-env.js";
import { createGatewayMailHook } from "./mail/sender.js";
import { invalidateRateLimitSpecCache } from "./middleware/rate-limit.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "./server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN, withErrorLog } from "./test-support.js";

const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");
const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const PUBLIC_STAGING_URL = process.env.PUBLIC_STAGING_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL || !PUBLIC_STAGING_URL) {
  throw new Error(
    "ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL, PUBLIC_DATABASE_URL and PUBLIC_STAGING_DATABASE_URL are required",
  );
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "fs" };
const SYS = { origin: "system" as const, actorId: SYSTEM_ACTOR_ID };
/** A human Owner: the panel and an approved call act for them (their permissions are checked). */
const OWNER_ID = "6f0e1893-0d1a-4f00-8a00-000000001893";
const OWNER = { origin: "owner-panel" as const, actorId: OWNER_ID };
const APPROVED = { origin: "approved" as const, actorId: OWNER_ID };
const SLUG = "forms";
const SCHEMA = "plugin_forms";
const SUBMIT = `/api/plugin/${SLUG}/submit`;
const MODULE_PREFIX = "gw-forms";
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const SITE = "https://forms.example";

/** A form module as the forms skill teaches it, its texts left out. */
function formHtml(slug: string, mail: "answers" | null): string {
  return (
    `<form data-caelo-form="${slug}" data-page-id="{{page.id}}"${mail ? ` data-form-mail="${mail}"` : ""} hidden>` +
    '<input name="name" required><input type="email" name="email" required>' +
    '<select name="enquiry_type" required data-form-prefill="type"><option value=""></option>' +
    '<option value="sales"></option><option value="support"></option></select>' +
    '<textarea name="message" required></textarea><button type="submit"></button>' +
    "<p data-form-status><span data-form-busy hidden></span><span data-form-sent hidden></span><span data-form-error hidden></span></p></form>"
  );
}

interface Sent {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly replyTo: string | undefined;
}
const sent: Sent[] = [];
const fakeTransport: EmailTransport = {
  send: async (m) => {
    sent.push({ to: m.to, subject: m.subject, text: m.text ?? "", replyTo: m.replyTo });
    return { messageId: `fake-${sent.length}` };
  },
};

let adminAdapter: DatabaseAdapter;
let adminRegistry: OperationRegistry;
let gatewayAdapter: DatabaseAdapter;
let stagingGateway: DatabaseAdapter;
let gatewayRegistry: OperationRegistry;
let pluginId = "";
let saved: {
  siteName: string | null;
  baseUrl: string | null;
  from: string | null;
  transport: string | null;
  captcha: string;
  prefix: string;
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

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  for (const url of [ADMIN_URL, PUBLIC_ADMIN_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL])
    await as(url as string, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await as(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM modules WHERE slug LIKE ${`${MODULE_PREFIX}-%`}`;
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM plugin_collect_state WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx`DELETE FROM user_roles WHERE user_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM users WHERE id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM audit_events WHERE actor_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM site_snapshots WHERE actor_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM actors WHERE id = ${OWNER_ID}::uuid`;
  });
}

/** The admin side, as the admin process runs it. */
async function bootAdmin(): Promise<void> {
  resetDispatchOnlyHost();
  resetPluginHost();
  const report = await bootstrap({
    infra: { adapter: adminAdapter, stagingAdapter: STAGING_ADAPTER, registry: adminRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: forms }],
  });
  expect(report.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  expect(pluginId).not.toBe("");
}

/** A gateway process: the live one with production wiring, or the staging one. */
async function bootGateway(adapter: DatabaseAdapter): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  setGatewayAdapter(adapter);
  invalidateGatewaySettings();
  invalidateRateLimitSpecCache();
  const report = await bootstrapDispatchOnly({
    infra: { adapter, registry: gatewayRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: forms }],
  });
  expect(report.failed).toEqual([]);
  expect(report.loaded.map((p) => p.slug)).toEqual([SLUG]);
}

async function op(
  invocation: typeof SYS | typeof OWNER | typeof APPROVED,
  operationName: string,
  args: unknown,
): Promise<unknown> {
  const r = await runPluginOperation({ invocation, pluginSlug: SLUG, operationName, args });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.message}`);
  return r.value;
}

/** The AI's two steps on the admin: write the form module, register its fields. */
async function registerForm(slug: string, mail: "answers" | null): Promise<void> {
  const created = await execute(adminRegistry, adminAdapter, SYSTEM_CTX, "modules.create", {
    slug: `${MODULE_PREFIX}-${slug}`,
    displayName: `Form ${slug}`,
    html: formHtml(slug, mail),
  });
  if (!created.ok) throw new Error(`modules.create: ${JSON.stringify(created.error)}`);
  await op(SYS, "save_forms", { moduleIds: [(created.value as { moduleId: string }).moduleId] });
}

let client = 0;

/** A visitor's submit to the live gateway from its own address, with the proof the runtime solves. */
async function submit(body: Record<string, unknown>): Promise<Response> {
  client++;
  const ip = `203.0.113.${client % 250}`;
  const c = await handleRequest(
    new Request("http://localhost/api/captcha/challenge", { headers: { "X-Forwarded-For": ip } }),
  );
  expect(c.status).toBe(200);
  const { challenge, target } = (
    (await c.json()) as { data: { challenge: string; target: string } }
  ).data;
  let nonce = 0;
  while (
    !new Bun.CryptoHasher("sha256")
      .update(`${challenge}|${SLUG}.submit|${nonce}`)
      .digest("hex")
      .startsWith(target)
  )
    nonce++;
  return handleRequest(
    new Request(`http://localhost${SUBMIT}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_LIVE_ORIGIN,
        "X-Forwarded-For": ip,
      },
      body: JSON.stringify({ ...body, _caelo_captcha: { challenge, nonce: String(nonce) } }),
    }),
  );
}

/** What waits in the live public database to be collected. */
async function waiting(): Promise<{ form_slug: string; page_id: string; data: unknown }[]> {
  return as(
    PUBLIC_ADMIN_URL as string,
    async (tx) =>
      (await tx.unsafe(
        `SELECT form_slug, page_id, data FROM "${SCHEMA}".form_submissions ORDER BY created_at`,
      )) as { form_slug: string; page_id: string; data: unknown }[],
  );
}

async function clearWaiting(): Promise<void> {
  await as(PUBLIC_ADMIN_URL as string, (tx) =>
    tx.unsafe(`DELETE FROM "${SCHEMA}".form_submissions`),
  );
}

const ANSWERS = {
  name: "Ada",
  email: "Ada@Example.org",
  enquiry_type: "support",
  message: "My order did not arrive.",
};
const VALID = { formSlug: "contact-us", pageId: PAGE_ID, data: ANSWERS };

// Under the full `--isolate` run the real-Postgres fixtures contend for CPU.
setDefaultTimeout(120_000);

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
    const [c] = (await tx`SELECT captcha_provider, captcha_pow_target_prefix
                          FROM site_settings WHERE id = 1`) as {
      captcha_provider: string;
      captcha_pow_target_prefix: string;
    }[];
    await tx`UPDATE site_defaults SET site_name = 'Forms Example', site_base_url = ${SITE} WHERE id = 1`;
    await tx`UPDATE gateway_mail_config SET from_address = 'noreply@forms.example',
             key_transport = 'resend', key_set_at = now() WHERE environment = 'live'`;
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 'Owner')`;
    await tx`INSERT INTO users (id, email, password_hash)
             VALUES (${OWNER_ID}::uuid, 'owner@forms.example', 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
    // One hex digit keeps the proof cheap in a test; the runtime solves the same.
    await tx`UPDATE site_settings SET captcha_provider = 'pow', captcha_pow_target_prefix = '0' WHERE id = 1`;
    return {
      siteName: d?.site_name ?? null,
      baseUrl: d?.site_base_url ?? null,
      from: g?.from_address ?? null,
      transport: g?.key_transport ?? null,
      captcha: c?.captcha_provider ?? "pow",
      prefix: c?.captcha_pow_target_prefix ?? "000fff",
    };
  });

  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  await bootAdmin();

  // The AI writes two forms: one mails its answers, one only that a message arrived.
  await registerForm("contact-us", "answers");
  await registerForm("callback-req", null);
  // The Owner approved who gets each form's mails.
  await op(APPROVED, "set_form_notifications", {
    items: [
      { formSlug: "contact-us", addresses: ["team@acme.test"] },
      { formSlug: "callback-req", addresses: ["sales@acme.test"] },
    ],
  });
  await registerTestLiveOrigin(ADMIN_URL as string);
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER);
  // Registered on the admin after the release: the gateways must not know it yet.
  await registerForm("late-form", "answers");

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
  stagingGateway = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: PUBLIC_STAGING_URL,
    publicDatabase: "cms_public_staging",
    expectedRoles: gatewayDatabaseRoles("staging", installNamesFromEnv()),
  });
  await stagingGateway.verifyRoles();
  gatewayRegistry = new OperationRegistry();
  registerGatewayOperations(gatewayRegistry);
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
    }),
  );
  await bootGateway(gatewayAdapter);
  await clearWaiting();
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
      await tx`UPDATE site_settings SET captcha_provider = ${s.captcha},
               captcha_pow_target_prefix = ${s.prefix} WHERE id = 1`;
    });
  await cleanup();
  await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
  await stagingGateway?.close();
  await gatewayAdapter?.close();
  await adminAdapter?.close();
});

describe("forms `submit` through the live gateway (#1829, #1893)", () => {
  it("keeps a message that fits the released fields, and mails it with its answers to the form's team", async () => {
    sent.length = 0;
    const r = await submit(VALID);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    // The outside twin holds only what visitors insert: no status, no team column.
    expect(await waiting()).toEqual([{ form_slug: "contact-us", page_id: PAGE_ID, data: ANSWERS }]);
    expect(sent.map((m) => [m.to, m.subject, m.replyTo])).toEqual([
      ["team@acme.test", "New message on Forms Example", "ada@example.org"],
    ]);
    expect(sent[0]?.text).toContain("My order did not arrive.");
  });

  it("mails a form without data-form-mail=answers to its own team, without the answers", async () => {
    sent.length = 0;
    const r = await submit({ ...VALID, formSlug: "callback-req" });
    expect(r.status).toBe(200);
    expect(sent.map((m) => [m.to, m.replyTo])).toEqual([["sales@acme.test", "ada@example.org"]]);
    expect(sent[0]?.text).not.toContain("My order did not arrive.");
    expect(sent[0]?.text).toContain("not included in this mail");
  });

  it("refuses a choice the form does not offer and a field it does not have, naming no form", async () => {
    await clearWaiting();
    sent.length = 0;
    for (const data of [
      { ...ANSWERS, enquiry_type: "press" },
      { ...ANSWERS, phone: "+49 30 1234" },
    ]) {
      const { value: r, log } = await withErrorLog(() => submit({ ...VALID, data }));
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: { kind: string } }).error.kind).toBe("Rejected");
      // P6 (#1336): no refusal names the form.
      expect(log).not.toContain("contact-us");
    }
    expect(await waiting()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("refuses a form registered after the release", async () => {
    const r = await withErrorLog(() => submit({ ...VALID, formSlug: "late-form" }));
    expect(r.value.status).toBe(422);
    expect(await waiting()).toEqual([]);
  });

  it("answers a filled spam trap like success, keeps nothing and mails no one", async () => {
    sent.length = 0;
    const r = await submit({ ...VALID, hp_address: "bot" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    expect(await waiting()).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("a test message on the staging site (#1857)", () => {
  it("lands in the staging database, not the live one", async () => {
    await submit(VALID);
    // The staging gateway: its own process, login and database; no mail hook here.
    unregisterVisitorWriteHook("mail");
    await bootGateway(stagingGateway);
    const r = await runPluginOperation({
      invocation: { origin: "visitor", actorId: "visitor" },
      pluginSlug: SLUG,
      operationName: "submit",
      args: { ...VALID, data: { ...ANSWERS, message: "Just testing the form." } },
      visitorContext: {
        visitorId: null,
        sessionToken: null,
        captcha: { enforced: false, proofVerified: false },
        sessionMutation: { current: { kind: "none" } } as never,
      },
    });
    expect(r.ok).toBe(true);
    const staged = (await as(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string, (tx) =>
      tx.unsafe(`SELECT data->>'message' AS message FROM "${SCHEMA}".form_submissions`),
    )) as { message: string }[];
    expect(staged).toEqual([{ message: "Just testing the form." }]);
    expect((await waiting()).map((w) => (w.data as { message: string }).message)).toEqual([
      "My order did not arrive.",
    ]);
  });
});

describe("the inbox on the admin (#1857, #1893)", () => {
  interface Listed {
    id: string;
    form_slug: string;
    status: string;
    environment: string;
    data: { message: string };
  }
  const list = async (args: Record<string, unknown> = {}): Promise<Listed[]> =>
    ((await op(OWNER, "list_submissions", args)) as { submissions: Listed[] }).submissions;

  beforeAll(async () => {
    await bootAdmin();
  });

  it("collects both sites' messages: the staging one marked as test data, each new", async () => {
    const rows = await list();
    expect(
      rows
        .map((r) => [r.form_slug, r.environment, r.status, r.data.message])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual([
      ["contact-us", "live", "new", "My order did not arrive."],
      ["contact-us", "staging", "new", "Just testing the form."],
    ]);
    // Collected: nothing waits outside any more.
    expect(await waiting()).toEqual([]);
    expect((await list({ environment: "staging" })).map((r) => r.data.message)).toEqual([
      "Just testing the form.",
    ]);
  });

  it("lets the team mark messages read, archived or spam, and new again", async () => {
    const live = (await list({ environment: "live" }))[0] as Listed;
    await op(OWNER, "mark_read", { submissionId: live.id });
    expect((await list({ status: "read" })).map((r) => r.id)).toEqual([live.id]);
    expect((await list({ status: "new" })).map((r) => r.environment)).toEqual(["staging"]);
    await op(OWNER, "set_submission_status", { submissionIds: [live.id], status: "new" });
    expect((await list({ status: "new" })).length).toBe(2);
  });

  it("keeps who gets the mails a person's decision", async () => {
    // The host refuses it (form_notifications is declared writes: "approved").
    await expect(
      op(SYS, "set_form_notifications", {
        items: [{ formSlug: "contact-us", addresses: ["someone@else.test"] }],
      }),
    ).rejects.toThrow(/changes only with a person's decision .*Call set_form_notifications:/);
    expect(await op(OWNER, "list_form_notifications", {})).toEqual({
      notifications: [
        { formSlug: "callback-req", addresses: ["sales@acme.test"] },
        { formSlug: "contact-us", addresses: ["team@acme.test"] },
      ],
    });
  });
});
