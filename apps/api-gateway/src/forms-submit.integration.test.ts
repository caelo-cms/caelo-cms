// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — a visitor sends a form through the gateway. The way a form gets
 * there is the AI's: a module with the form, `save_forms` registering
 * the fields it sends (private storage, draft state), a release (Stage
 * plus Publish live) publishing them to the gateway. The gateway runs the
 * declared `submit` on its own database identity, with the proof-of-work
 * the runtime solves, and holds every submission to the released fields:
 * a choice the form does not offer is refused, and a form registered after
 * the release is refused until the next one.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
  releaseManifestDigest,
  resetDispatchOnlyHost,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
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
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL) {
  throw new Error(
    "ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL and PUBLIC_DATABASE_URL are required",
  );
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "fs" };
const SYS = { origin: "system" as const, actorId: SYSTEM_ACTOR_ID };
const SLUG = "forms";
const SUBMIT = `/api/plugin/${SLUG}/submit`;
const MODULE_PREFIX = "gw-forms";
const PAGE_ID = "11111111-1111-4111-8111-111111111111";

/** A form module as the forms-setup skill teaches it, its texts left out. */
function formHtml(slug: string): string {
  return (
    `<form data-caelo-form="${slug}" data-page-id="{{page.id}}" hidden>` +
    '<input name="name" required><input type="email" name="email" required>' +
    '<select name="enquiry_type" required data-form-prefill="type"><option value=""></option>' +
    '<option value="sales"></option><option value="support"></option></select>' +
    '<textarea name="message" required></textarea><button type="submit"></button>' +
    "<p data-form-status><span data-form-sent hidden></span><span data-form-error hidden></span></p></form>"
  );
}

let adminAdapter: DatabaseAdapter;
let gatewayAdapter: DatabaseAdapter;
let adminRegistry: OperationRegistry;
let pluginId = "";
let captchaBefore: { captcha_provider: string; captcha_pow_target_prefix: string } | undefined;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>, pluginScope?: string): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginScope) await tx`SELECT set_config('caelo.plugin_id', ${pluginScope}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** The AI's two steps on the admin: write the form module, register its fields. */
async function registerForm(slug: string): Promise<void> {
  const created = await execute(adminRegistry, adminAdapter, SYSTEM_CTX, "modules.create", {
    slug: `${MODULE_PREFIX}-${slug}`,
    displayName: `Form ${slug}`,
    html: formHtml(slug),
  });
  if (!created.ok) throw new Error(`modules.create: ${JSON.stringify(created.error)}`);
  const saved = await runPluginOperation({
    invocation: SYS,
    pluginSlug: SLUG,
    operationName: "save_forms",
    args: { moduleIds: [(created.value as { moduleId: string }).moduleId] },
  });
  if (!saved.ok) throw new Error(`save_forms: ${saved.error.message}`);
}

/** A Stage plus Publish live of the main line. */
async function release(): Promise<void> {
  await releaseProjectionForTests(
    adminAdapter,
    STAGING_ADAPTER,
    new Map([[forms.slug, forms.visitorProjection ?? null]]),
    "as-loaded",
  );
  invalidateGatewaySettings();
}

let client = 0;

/** A visitor's submit from its own address, with the proof the runtime solves. */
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

async function stored(): Promise<{ form_slug: string; page_id: string; data: unknown }[]> {
  return onDb(
    PUBLIC_ADMIN_URL as string,
    async (tx) =>
      (await tx.unsafe(
        "SELECT form_slug, page_id, data FROM plugin_forms.form_submissions ORDER BY submitted_at",
      )) as { form_slug: string; page_id: string; data: unknown }[],
    pluginId,
  );
}

async function clearSubmissions(): Promise<void> {
  await onDb(
    PUBLIC_ADMIN_URL as string,
    async (tx) => {
      await tx.unsafe("DELETE FROM plugin_forms.form_submissions");
    },
    pluginId,
  );
}

const VALID = {
  formSlug: "contact-us",
  pageId: PAGE_ID,
  data: {
    name: "Ada",
    email: "ada@example.org",
    enquiry_type: "support",
    message: "My order did not arrive.",
  },
};

beforeAll(async () => {
  process.env.CAELO_TRUSTED_PROXY_HOPS = "1";
  // The Owner activates this build of the plugin and approves what it asks
  // for; a changed manifest is a new artifact (#1332).
  const manifest = manifestFromDefinition(forms);
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM modules WHERE slug LIKE ${`${MODULE_PREFIX}-%`}`;
    const [c] = (await tx`SELECT captcha_provider, captcha_pow_target_prefix
        FROM site_settings WHERE id = 1`) as NonNullable<typeof captchaBefore>[];
    captchaBefore = c;
    // One hex digit keeps the proof cheap in a test; the runtime solves the same.
    await tx`UPDATE site_settings SET captcha_provider = 'pow', captcha_pow_target_prefix = '0' WHERE id = 1`;
  });

  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  const report = await bootstrap({
    infra: { adapter: adminAdapter, registry: adminRegistry, stagingAdapter: STAGING_ADAPTER },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: forms }],
  });
  expect(report.failed).toEqual([]);
  pluginId = await onDb(ADMIN_URL as string, async (tx) => {
    await tx`UPDATE plugins SET status = 'active',
      approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
        (${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
      approved_manifest_digest = ${releaseManifestDigest(manifest)}
      WHERE slug = ${SLUG}`;
    return (
      ((await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as { id: string }[])[0]
        ?.id ?? ""
    );
  });
  await registerTestLiveOrigin(ADMIN_URL as string);
  await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
  await registerForm("contact-us");
  await release();
  // Registered on the admin after the release: the gateway must not know it yet.
  await registerForm("callback");
  resetPluginHost();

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
  const gw = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: new OperationRegistry() },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: forms }],
  });
  expect(gw.loaded.map((p) => p.slug)).toEqual([SLUG]);
  await clearSubmissions();
});

afterAll(async () => {
  await clearSubmissions();
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`UPDATE site_settings SET captcha_provider = ${captchaBefore?.captcha_provider ?? "pow"},
      captcha_pow_target_prefix = ${captchaBefore?.captcha_pow_target_prefix ?? "000fff"} WHERE id = 1`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${MODULE_PREFIX}-%`}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx.unsafe("DROP SCHEMA IF EXISTS plugin_forms CASCADE");
  });
  await release();
  resetDispatchOnlyHost();
  resetPluginHost();
  await gatewayAdapter?.close();
  await adminAdapter?.close();
});

describe("forms `submit` through the gateway (#1829)", () => {
  it("stores a message that fits the released fields, with its page", async () => {
    await clearSubmissions();
    const r = await submit(VALID);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    expect(await stored()).toEqual([
      { form_slug: "contact-us", page_id: PAGE_ID, data: VALID.data },
    ]);
  });

  it("refuses a choice the form does not offer, and a field it does not have", async () => {
    await clearSubmissions();
    for (const data of [
      { ...VALID.data, enquiry_type: "press" },
      { ...VALID.data, phone: "+49 30 1234" },
    ]) {
      const { value: r, log } = await withErrorLog(() => submit({ ...VALID, data }));
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: { kind: string } }).error.kind).toBe("Rejected");
      // P6 (#1336): no refusal names the form.
      expect(log).not.toContain("contact-us");
    }
    expect(await stored()).toEqual([]);
  });

  it("refuses a form registered after the release until the next release", async () => {
    await clearSubmissions();
    const before = await withErrorLog(() => submit({ ...VALID, formSlug: "callback" }));
    expect(before.value.status).toBe(422);
    expect(before.log).toContain("this form does not exist");
    await release();
    const after = await submit({ ...VALID, formSlug: "callback" });
    expect(after.status).toBe(200);
    expect((await stored()).map((s) => s.form_slug)).toEqual(["callback"]);
  });

  it("answers a filled spam trap like success and stores nothing", async () => {
    await clearSubmissions();
    const r = await submit({ ...VALID, hp_address: "bot" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
    expect(await stored()).toEqual([]);
  });
});
