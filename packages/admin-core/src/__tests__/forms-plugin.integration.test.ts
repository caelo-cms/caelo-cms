// SPDX-License-Identifier: MPL-2.0

/**
 * P12 PR2.2 / #1829 — the forms plugin against real Postgres, admin side.
 *
 * Validates:
 *   - A form module's fields are registered with `save_forms` (a module
 *     written through `modules.create`, read back through the plugin's
 *     `modules.list` grant, stored with `upsert` in private storage under
 *     the real index check), and `submit` holds data to them.
 *   - Admin lists submissions; mark_read / archive / set_submission_status
 *     flip status.
 *   - Cross-plugin RLS: a second plugin sharing schema shape can't read forms data.
 *
 * The visitor's way in, through the gateway and the released projection,
 * is `apps/api-gateway/src/forms-submit.integration.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap as bootstrapPluginHost,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { publicGrantTargets, schemaFromSpec } from "@caelo-cms/plugin-sandbox";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { registerAdminOps } from "../register.js";

const LIVE_TARGET = publicGrantTargets(DEFAULT_INSTALL_NAMES.roles).live;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "forms" };
const SYS = { origin: "system" as const, actorId: "00000000-0000-0000-0000-000000000000" };
const FORM_SLUG = "test-p12-contact";
const MODULE_PREFIX = "test-p12-forms";
const PAGE_ID = "00000000-0000-4000-8000-000000000001";
/** #1332 / #1829 — a form module the submissions below fit (each field optional). */
const FORM_HTML =
  `<form data-caelo-form="${FORM_SLUG}" data-page-id="{{page.id}}" hidden>` +
  '<input name="x"><input name="n"><input name="secret"><input type="email" name="email">' +
  '<select name="topic"><option value="">-</option><option value="sales">-</option></select>' +
  '<textarea name="message"></textarea><button type="submit"></button>' +
  "<p data-form-status><span data-form-sent hidden></span><span data-form-error hidden></span></p></form>";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

async function wipe(): Promise<void> {
  resetPluginHost();
  const adminSql = new SQL(ADMIN_URL);
  try {
    await adminSql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      // v0.2.16 — clear plugin-emitted audit rows before the actor.
      await tx`DELETE FROM audit_events WHERE actor_id IN (
        SELECT id FROM actors WHERE plugin_id IN (
          SELECT id FROM plugins WHERE slug IN ('forms', 'test-p12-other')
        )
      )`;
      await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ('forms', 'test-p12-other')))`;
      await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ('forms', 'test-p12-other'))`;
      await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ('forms', 'test-p12-other'))`;
      await tx`DELETE FROM plugins WHERE slug IN ('forms', 'test-p12-other')`;
      await tx`DELETE FROM modules WHERE slug LIKE ${`${MODULE_PREFIX}%`}`;
      // The registered forms live in the plugin's private schema.
      await tx.unsafe("DROP SCHEMA IF EXISTS plugin_forms CASCADE");
    });
  } finally {
    await adminSql.end();
  }
  const pub = new SQL(PUBLIC_URL);
  try {
    await pub.unsafe(`DROP SCHEMA IF EXISTS plugin_forms CASCADE`);
    await pub.unsafe(`DROP SCHEMA IF EXISTS plugin_test_p12_other CASCADE`);
  } finally {
    await pub.end();
  }
}

async function provisionSchemaFor(
  slug: string,
  schema: Record<string, Record<string, string>>,
  indexes?: Parameters<typeof schemaFromSpec>[0]["indexes"],
): Promise<void> {
  const id = await adapter.withAdminTransaction(
    { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "p" },
    async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT id::text AS id FROM plugins WHERE slug = ${slug}`,
      )) as unknown as { id: string }[];
      return rows[0]?.id;
    },
  );
  if (!id) throw new Error(`provisionSchemaFor: no plugin row for ${slug}`);
  const emitted = schemaFromSpec({
    target: LIVE_TARGET,
    tableKinds: Object.fromEntries(Object.keys(schema).map((t) => [t, "visitor-state" as const])),
    pluginId: id,
    slug,
    schema,
    indexes,
  });
  await adapter.provisionPluginPublicSchema({ pluginId: id, sql: emitted.sql });
}

/** What the mail transport was handed (#1525). */
const mails: { to: string; subject: string; html: string; replyTo?: string }[] = [];

async function bootstrapForms(): Promise<void> {
  mails.length = 0;
  await bootstrapPluginHost({
    infra: {
      adapter,
      registry,
      emailTransport: {
        send: async ({ to, subject, html, replyTo }) => {
          mails.push({ to, subject, html, ...(replyTo ? { replyTo } : {}) });
          return { messageId: `test-${mails.length}` };
        },
      },
    },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: formsPlugin }],
  });
  await provisionSchemaFor("forms", formsPlugin.schema, formsPlugin.indexes?.schema);
}

/** The AI's two steps: write the form module, then register its fields. */
async function registerForm(html = FORM_HTML): Promise<string> {
  const created = await execute(registry, adapter, SYSTEM_CTX, "modules.create", {
    slug: `${MODULE_PREFIX}-${crypto.randomUUID().slice(0, 8)}`,
    displayName: "Contact form",
    html,
  });
  if (!created.ok) throw new Error(`modules.create: ${JSON.stringify(created.error)}`);
  const moduleId = (created.value as { moduleId: string }).moduleId;
  const saved = await runPluginOperation({
    invocation: SYS,
    pluginSlug: "forms",
    operationName: "save_forms",
    args: { moduleIds: [moduleId] },
  });
  if (!saved.ok) throw new Error(`save_forms: ${saved.error.message}`);
  return moduleId;
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  // modules.create / modules.list: the form module and the plugin's read of it.
  registerAdminOps(registry);
});

afterEach(async () => {
  await wipe();
});

afterAll(async () => {
  await adapter.close();
});

// Stale-comment fix (#387): these ops do NOT spawn Deno subprocesses —
// Tier-1 plugins run in-process and the Tier-2 Deno runtime is a stub
// (Tier2RuntimePending). The raised budget is still needed for the real
// reason: under the full `bun test --isolate` run the many parallel
// real-Postgres fixtures contend for CPU/connections and the default 30s
// per-test budget can be exceeded even though these tests finish quickly
// in isolation.
setDefaultTimeout(120_000);

describe("Forms plugin (P12 PR2, #1829)", () => {
  it("save_forms registers the module's fields; submit holds data to them; list_submissions shows it", async () => {
    await bootstrapForms();
    const moduleId = await registerForm();

    const listed = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "list_forms",
      args: {},
    });
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.value).toMatchObject({
      forms: [
        {
          slug: FORM_SLUG,
          moduleId,
          fields: [
            "x (text)",
            "n (text)",
            "secret (text)",
            "email (email)",
            "topic (select: sales)",
            "message (textarea)",
          ],
        },
      ],
    });

    const ok = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: {
        formSlug: FORM_SLUG,
        pageId: PAGE_ID,
        data: { email: "alice@example.com", message: "hello!", topic: "sales" },
      },
    });
    expect(ok.ok).toBe(true);
    // A choice the form does not offer is refused, as on the gateway.
    const offMenu = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { topic: "press" } },
    });
    expect(offMenu.ok).toBe(false);

    const list = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: { formSlug: FORM_SLUG },
    });
    if (!list.ok) throw new Error(list.error.message);
    const submissions = (
      list.value as {
        submissions: Array<{ form_slug: string; status: string; page_id: string; data: object }>;
      }
    ).submissions;
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      form_slug: FORM_SLUG,
      status: "new",
      page_id: PAGE_ID,
      data: { email: "alice@example.com", message: "hello!", topic: "sales" },
    });
    // Nothing identifies the visitor on a submission (no column, no value).
    expect(submissions[0]).not.toHaveProperty("visitor_id");
  });

  it("save_forms after a change of the module replaces the registered fields", async () => {
    await bootstrapForms();
    const moduleId = await registerForm();
    const changed = await execute(registry, adapter, SYSTEM_CTX, "modules.update", {
      moduleId,
      html: FORM_HTML.replace('<input name="secret">', '<input type="tel" name="phone" required>'),
    });
    if (!changed.ok) throw new Error(JSON.stringify(changed.error));
    const saved = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "save_forms",
      args: { moduleIds: [moduleId] },
    });
    if (!saved.ok) throw new Error(saved.error.message);
    expect(saved.value).toMatchObject({ saved: [{ slug: FORM_SLUG, created: false }] });
    const refused = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { secret: "x" } },
    });
    expect(refused.ok).toBe(false);
  });

  it("submit refuses an unregistered form slug, naming no slug", async () => {
    await bootstrapForms();
    const r = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: "no-such-form", pageId: PAGE_ID, data: { x: "1" } },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toContain("this form does not exist");
    expect(r.error.message).not.toContain("no-such-form");
  });

  it("mark_read + archive flip status correctly", async () => {
    await bootstrapForms();
    await registerForm();
    const sub = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { x: 1 } },
    });
    if (!sub.ok) throw new Error("submit failed");
    const id = (sub.value as { submissionId: string }).submissionId;

    const r1 = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "mark_read",
      args: { submissionId: id },
    });
    expect(r1.ok).toBe(true);
    const after1 = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: {},
    });
    if (!after1.ok) return;
    expect(
      (after1.value as { submissions: Array<{ status: string }> }).submissions[0]?.status,
    ).toBe("read");

    const r2 = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "archive",
      args: { submissionId: id },
    });
    expect(r2.ok).toBe(true);
    const after2 = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: { status: "archived" },
    });
    if (!after2.ok) return;
    expect(
      (after2.value as { submissions: Array<{ status: string }> }).submissions[0]?.status,
    ).toBe("archived");
  });

  it("set_submission_status (the AI tool's op) changes many rows and validates input", async () => {
    await bootstrapForms();
    const sys = { origin: "system" as const, actorId: "00000000-0000-0000-0000-000000000000" };
    await registerForm();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const sub = await runPluginOperation({
        invocation: sys,
        pluginSlug: "forms",
        operationName: "submit",
        args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { n } },
      });
      if (!sub.ok) throw new Error("submit failed");
      ids.push((sub.value as { submissionId: string }).submissionId);
    }
    const r = await runPluginOperation({
      invocation: sys,
      pluginSlug: "forms",
      operationName: "set_submission_status",
      args: { submissionIds: ids, status: "archived" },
    });
    expect(r.ok).toBe(true);
    const archived = await runPluginOperation({
      invocation: sys,
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: { status: "archived" },
    });
    if (!archived.ok) throw new Error("list failed");
    expect((archived.value as { submissions: unknown[] }).submissions).toHaveLength(2);

    const bad = await runPluginOperation({
      invocation: sys,
      pluginSlug: "forms",
      operationName: "set_submission_status",
      args: { submissionIds: ids, status: "deleted" },
    });
    expect(bad.ok).toBe(false);

    // One unknown id refuses the whole batch: nothing moves to `read`.
    const partial = await runPluginOperation({
      invocation: sys,
      pluginSlug: "forms",
      operationName: "set_submission_status",
      args: { submissionIds: [...ids, crypto.randomUUID()], status: "read" },
    });
    expect(partial.ok).toBe(false);
    const read = await runPluginOperation({
      invocation: sys,
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: { status: "read" },
    });
    if (!read.ok) throw new Error("list failed");
    expect((read.value as { submissions: unknown[] }).submissions).toHaveLength(0);
  });

  it("mails each new message to the form's addresses, with Reply-To, from the worker (#1525)", async () => {
    await bootstrapForms();
    await registerForm();
    // The Owner sets the address: a confirmation mail goes out first.
    const set = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "set_notifications",
      args: { formSlug: FORM_SLUG, to: "Sales@Example.com" },
    });
    if (!set.ok) throw new Error(set.error.message);
    expect(mails.map((m) => m.to)).toEqual(["sales@example.com"]);
    expect(mails[0]?.subject).toContain("You will receive the messages");

    const worker = { origin: "worker" as const, actorId: SYSTEM_ACTOR_ID };
    const tick = async () => {
      const r = await runPluginOperation({
        invocation: worker,
        pluginSlug: "forms",
        operationName: "_notify",
        args: {},
      });
      if (!r.ok) throw new Error(r.error.message);
      return r.value as Record<string, unknown>;
    };
    // The first run only sets the cursor: nothing from before is mailed.
    const before = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { message: "old" } },
    });
    expect(before.ok).toBe(true);
    expect(await tick()).toMatchObject({ started: true });
    expect(mails).toHaveLength(1);

    const sent = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: {
        formSlug: FORM_SLUG,
        pageId: PAGE_ID,
        data: { email: "ada@example.org", message: "<b>Hi</b> there", topic: "sales" },
      },
    });
    expect(sent.ok).toBe(true);
    expect(await tick()).toMatchObject({ mailed: 1 });
    const mail = mails[1];
    expect(mail).toMatchObject({ to: "sales@example.com", replyTo: "ada@example.org" });
    expect(mail?.subject).toBe(`New message from the form "${FORM_SLUG}" on your website`);
    expect(mail?.html).toContain("&lt;b&gt;Hi&lt;/b&gt; there");
    expect(mail?.html).not.toContain("old");
    // Nothing new: nothing mailed again.
    expect(await tick()).toMatchObject({ mailed: 0 });
    expect(mails).toHaveLength(2);
  });

  it("cross-plugin isolation: another plugin can't read forms data", async () => {
    const otherPlugin = definePlugin({
      slug: "test-p12-other",
      version: "1.0.0",
      tier: 1,
      schema: {
        // Same shape, different schema — RLS should still isolate.
        form_submissions: {
          id: "uuid",
          form_slug: "string",
          page_id: "string",
          locale: "string",
          data: "jsonb",
          status: "enum:new,read,archived,spam",
          submitted_at: "timestamp",
        },
      },
      tableKinds: { form_submissions: "visitor-state" },
      operations: {
        peek: async (ctx) => ctx.query.list("form_submissions", { limit: 100 }),
      },
    });
    await bootstrapPluginHost({
      infra: { adapter, registry },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: [{ definition: formsPlugin }, { definition: otherPlugin }],
    });
    await provisionSchemaFor("forms", formsPlugin.schema, formsPlugin.indexes?.schema);
    await provisionSchemaFor("test-p12-other", otherPlugin.schema);

    // Forms plugin: create + submit one row.
    await registerForm();
    await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "forms",
      operationName: "submit",
      args: { formSlug: FORM_SLUG, pageId: PAGE_ID, data: { secret: "value" } },
    });

    // Other plugin reading its own form_submissions table sees nothing.
    const peek = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "test-p12-other",
      operationName: "peek",
      args: {},
    });
    expect(peek.ok).toBe(true);
    if (!peek.ok) return;
    expect((peek.value as unknown[]).length).toBe(0);
  });
});
