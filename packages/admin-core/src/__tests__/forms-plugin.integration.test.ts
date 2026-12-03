// SPDX-License-Identifier: MPL-2.0

/**
 * #1829, epic #1893 — the forms plugin on the admin, against real
 * Postgres, through the real loader:
 *
 *   - the legacy step moves a format-1 install: the registered forms stay
 *     in the admin (`forms` gains `mail_answers`), and the old public
 *     inbox's messages move into the admin as the live site's, with their
 *     date and the status the team set, before the inbox is altered in place;
 *   - `save_forms` reads a form module through the plugin's `modules.list`
 *     grant and stores its fields and mail setting in the `forms` table;
 *     a change of the module replaces them on the next save;
 *   - another plugin with a table of the same name sees none of it;
 *   - who gets the mails (`form_notifications`, declared `writes:
 *     "approved"`) changes only in an approved call or on the admin page:
 *     the host refuses a chat, a worker and the plugin's own system call,
 *     with the gated tool and the page as the next step.
 *
 * The visitor's way in (gateway, release, mails, the staging site) is
 * `apps/api-gateway/src/forms-submit.integration.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap as bootstrapPluginHost,
  loadedPlugins,
  releaseManifestDigest,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { publicGrantTargets, schemaFromSpec } from "@caelo-cms/plugin-sandbox";
import {
  definePlugin,
  manifestFromDefinition,
  type PluginContextTier1,
  type PluginInvocation,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "forms" };
const SYS = { origin: "system" as const, actorId: SYSTEM_ACTOR_ID };
/** A human Owner: the panel acts for them (their permissions are checked). */
const OWNER_ID = "6f0e1893-0d1a-4f00-8a00-000000001829";
const OWNER = { origin: "owner-panel" as const, actorId: OWNER_ID };
const SLUG = "forms";
const OTHER = "test-p12-other";
const SCHEMA = "plugin_forms";
const FORM_SLUG = "test-p12-contact";
const MODULE_PREFIX = "test-p12-forms";
const PAGE_ID = "00000000-0000-4000-8000-000000000001";
const OLD_ID = "5d1f0c3a-8b2e-4c7d-9a61-182900000001";
const FORM_HTML =
  `<form data-caelo-form="${FORM_SLUG}" data-page-id="{{page.id}}" data-form-mail="answers" hidden>` +
  '<input name="x"><input type="email" name="email">' +
  '<select name="topic"><option value="">-</option><option value="sales">-</option></select>' +
  '<textarea name="message"></textarea><button type="submit"></button>' +
  "<p data-form-status><span data-form-sent hidden></span><span data-form-error hidden></span></p></form>";

const STAGING_ADAPTER = stagingPublicAdapter(STAGING_URL);
let adapter: DatabaseAdapter;
let registry: OperationRegistry;

async function as<T>(url: string, fn: (tx: SQL) => Promise<T>, pluginId?: string): Promise<T> {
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

async function wipe(): Promise<void> {
  resetPluginHost();
  const slugs = [SLUG, OTHER];
  await as(ADMIN_URL as string, async (tx) => {
    await tx`DELETE FROM plugin_collect_state WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ${tx(slugs)}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ${tx(slugs)}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name IN (${SCHEMA}, 'plugin_test_p12_other')`;
    await tx`DELETE FROM plugins WHERE slug IN ${tx(slugs)}`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${MODULE_PREFIX}%`}`;
    await tx`DELETE FROM user_roles WHERE user_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM users WHERE id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM audit_events WHERE actor_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM actors WHERE id = ${OWNER_ID}::uuid`;
  });
  for (const url of [ADMIN_URL, PUBLIC_URL, STAGING_URL])
    await as(url as string, async (tx) => {
      await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_test_p12_other" CASCADE`);
    });
}

async function boot(...definitions: { slug: string }[]): Promise<void> {
  resetPluginHost();
  const report = await bootstrapPluginHost({
    infra: { adapter, stagingAdapter: STAGING_ADAPTER, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: definitions.map((definition) => ({ definition: definition as never })),
  });
  expect(report.failed).toEqual([]);
}

async function op(
  invocation: PluginInvocation,
  operationName: string,
  args: unknown,
  pluginSlug = SLUG,
): Promise<unknown> {
  const r = await runPluginOperation({ invocation, pluginSlug, operationName, args });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.message}`);
  return r.value;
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
  await op(SYS, "save_forms", { moduleIds: [moduleId] });
  return moduleId;
}

/**
 * The forms plugin as format 1 declared its storage (2.1.0): the
 * registered forms in private storage, the inbox a public table the
 * gateway inserted into. Only what the legacy step reads is declared.
 */
const FORMAT_ONE = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "2.1.0",
  tier: 1,
  requestedCapabilities: ["cms_admin_schema"],
  capabilityReasons: { cms_admin_schema: "Keeps each form's fields as draft data." },
  schema: {
    form_submissions: {
      id: "uuid",
      form_slug: "string",
      page_id: "string",
      data: "jsonb",
      status: "enum:new,read,archived,spam",
      submitted_at: "timestamp",
    },
  },
  adminSchema: {
    forms: {
      slug: "string",
      schema_json: "jsonb",
      module_id: "string",
      updated_at: "timestamp",
      created_at: "timestamp",
    },
  },
  indexes: {
    schema: { form_submissions: [["submitted_at"]] },
    adminSchema: { forms: [["slug"]] },
  },
  tableKinds: { form_submissions: "inbox" },
  visitorProjection: { forms: ["slug", "schema_json"] },
  operations: {},
});

/** What a format-1 install held: one registered form, one message in the live inbox. */
async function seedFormatOne(): Promise<void> {
  await boot(FORMAT_ONE);
  const pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  const emitted = schemaFromSpec({
    target: publicGrantTargets(DEFAULT_INSTALL_NAMES.roles).live,
    tableKinds: { form_submissions: "inbox" },
    pluginId,
    slug: SLUG,
    schema: FORMAT_ONE.schema,
    indexes: FORMAT_ONE.indexes?.schema,
  });
  await adapter.provisionPluginPublicSchema({ pluginId, sql: emitted.sql });
  const fields = [{ name: "message", label: "message", type: "textarea", required: true }];
  await as(
    ADMIN_URL as string,
    (tx) =>
      tx.unsafe(
        `INSERT INTO "${SCHEMA}".forms (slug, schema_json, module_id, updated_at, created_at)
         VALUES ('${FORM_SLUG}', '${JSON.stringify({ fields })}'::jsonb, '5d1f0c3a-8b2e-4c7d-9a61-182900000002', now(), now())`,
      ),
    pluginId,
  );
  await as(
    PUBLIC_URL as string,
    (tx) =>
      tx.unsafe(
        `INSERT INTO "${SCHEMA}".form_submissions (id, form_slug, page_id, data, status, submitted_at)
         VALUES ('${OLD_ID}', '${FORM_SLUG}', '${PAGE_ID}', '{"message":"From the old inbox."}'::jsonb,
                 'read', '2026-10-01T12:00:00Z')`,
      ),
    pluginId,
  );
  resetPluginHost();
}

/**
 * The Owner approves what the new version asks for (it adds `email` for
 * the team's mails): a changed manifest is a new artifact (#1332).
 */
async function approveFormatTwo(): Promise<void> {
  const manifest = manifestFromDefinition(formsPlugin);
  await as(ADMIN_URL as string, async (tx) => {
    await tx`UPDATE plugins SET status = 'active',
      approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
        (${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
      approved_manifest_digest = ${releaseManifestDigest(manifest)}
      WHERE slug = ${SLUG}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  // modules.create / modules.list: the form module and the plugin's read of it.
  registerAdminOps(registry);
  await wipe();
  await as(ADMIN_URL as string, async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 'Owner')`;
    await tx`INSERT INTO users (id, email, password_hash)
             VALUES (${OWNER_ID}::uuid, 'owner@forms.test', 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
  });
});

afterAll(async () => {
  await wipe();
  await adapter.close();
  await STAGING_ADAPTER.close();
});

// Under the full `bun test --isolate` run the many real-Postgres fixtures
// contend for CPU and connections; these finish quickly alone.
setDefaultTimeout(120_000);

describe("forms on the admin (#1829, epic #1893)", () => {
  it("moves a format-1 install: the forms stay registered, the old inbox moves in as the live site's, with its date and status", async () => {
    await seedFormatOne();
    // The new version waits for the Owner's approval; nothing of it runs before.
    await boot(formsPlugin);
    expect(loadedPlugins.bySlug(SLUG)).toBeUndefined();
    await approveFormatTwo();
    await boot(formsPlugin);
    const listed = (await op(OWNER, "list_forms", {})) as {
      forms: { slug: string; mail: string; fields: string[] }[];
    };
    expect(listed.forms).toEqual([
      expect.objectContaining({
        slug: FORM_SLUG,
        // Saved before forms had a mail setting: the answers stay in Caelo.
        mail: "notice",
        fields: ["message (textarea, required)"],
      }),
    ]);
    // The message sent on 1 October and marked read stays so.
    const inbox = (await op(OWNER, "list_submissions", {})) as {
      submissions: {
        id: string;
        form_slug: string;
        page_id: string;
        environment: string;
        data: unknown;
        status: string;
        created_at: string;
      }[];
    };
    expect(
      inbox.submissions.map((s) => [
        s.id,
        s.form_slug,
        s.page_id,
        s.environment,
        s.data,
        s.status,
        new Date(s.created_at).toISOString(),
      ]),
    ).toEqual([
      [
        OLD_ID,
        FORM_SLUG,
        PAGE_ID,
        "live",
        { message: "From the old inbox." },
        "read",
        "2026-10-01T12:00:00.000Z",
      ],
    ]);
    // Nothing waits outside any more, and a second load moves nothing twice.
    const left = await as(PUBLIC_URL as string, (tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM "${SCHEMA}".form_submissions`),
    );
    expect(left).toEqual([{ n: 0 }]);
    await boot(formsPlugin);
    const again = (await op(OWNER, "list_submissions", {})) as { submissions: unknown[] };
    expect(again.submissions).toHaveLength(1);
  });

  it("save_forms stores the module's fields and mail setting, and a later save replaces them", async () => {
    const moduleId = await registerForm();
    const listed = (await op(SYS, "list_forms", {})) as {
      forms: { slug: string; moduleId: string; mail: string; fields: string[] }[];
    };
    expect(listed.forms).toEqual([
      expect.objectContaining({
        slug: FORM_SLUG,
        moduleId,
        mail: "answers",
        fields: ["x (text)", "email (email)", "topic (select: sales)", "message (textarea)"],
      }),
    ]);
    const changed = await execute(registry, adapter, SYSTEM_CTX, "modules.update", {
      moduleId,
      html: FORM_HTML.replace(' data-form-mail="answers"', "").replace(
        '<input name="x">',
        '<input type="tel" name="phone" required>',
      ),
    });
    if (!changed.ok) throw new Error(JSON.stringify(changed.error));
    expect(await op(SYS, "save_forms", { moduleIds: [moduleId] })).toMatchObject({
      saved: [{ slug: FORM_SLUG, created: false, mail: "notice" }],
    });
    const after = (await op(SYS, "list_forms", {})) as { forms: { fields: string[] }[] };
    expect(after.forms[0]?.fields[0]).toBe("phone (tel, required)");
  });

  it("another plugin with a table of the same name sees none of it", async () => {
    const tables: PluginTables = {
      form_submissions: {
        description: "Same name, another plugin.",
        columns: { form_slug: "string", data: "jsonb" },
        direction: { adminOnly: { draft: false } },
        team: { insert: ["form_slug", "data"] },
        indexes: [["form_slug"]],
      },
    };
    const other = definePlugin<PluginContextTier1>({
      slug: OTHER,
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      schema: {},
      tables,
      operations: {
        peek: async (ctx) =>
          (ctx.adminQuery as NonNullable<typeof ctx.adminQuery>).list("form_submissions", {
            limit: 100,
          }),
      },
    });
    await boot(formsPlugin, other);
    expect(
      ((await op(OWNER, "list_submissions", {})) as { submissions: unknown[] }).submissions,
    ).toHaveLength(1);
    expect(await op(SYS, "peek", {}, OTHER)).toEqual([]);
  });

  it("who gets the mails changes only in an approved call or on the admin page: the host refuses the rest", async () => {
    const set = { items: [{ formSlug: FORM_SLUG, addresses: ["team@forms.test"] }] };
    const notifications = async () =>
      ((await op(OWNER, "list_form_notifications", {})) as { notifications: unknown[] })
        .notifications;
    // forms itself checks no origin (epic #1893): `form_notifications` is
    // declared writes: "approved", and the host's storage handle refuses.
    for (const origin of ["chat", "worker", "system"] as const) {
      const r = await runPluginOperation({
        // A chat acts for the Owner, who holds the tool's settings.write;
        // the refusal comes before anything reads the chat's branch.
        invocation:
          origin === "chat"
            ? {
                origin,
                actorId: OWNER_ID,
                operatorActorId: OWNER_ID,
                chatBranchId: crypto.randomUUID(),
              }
            : { origin, actorId: SYSTEM_ACTOR_ID },
        pluginSlug: SLUG,
        operationName: "set_form_notifications",
        args: set,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.message).toContain(
          `"form_notifications" of plugin "forms" changes only with a person's decision`,
        );
        // The next step: the gated tool, and the panel by its title and address.
        expect(r.error.message).toContain("Call set_form_notifications:");
        expect(r.error.message).toContain('"Form submissions" (/plugins/forms/submissions)');
        expect(r.error.message).toEndWith("Nothing was changed.");
      }
    }
    expect(await notifications()).toEqual([]);

    await op({ origin: "approved", actorId: OWNER_ID }, "set_form_notifications", set);
    expect(await notifications()).toEqual([
      { formSlug: FORM_SLUG, addresses: ["team@forms.test"] },
    ]);
    await op(OWNER, "set_form_notifications_panel", {
      formSlug: FORM_SLUG,
      addresses: "desk@forms.test, team@forms.test",
    });
    expect(await notifications()).toEqual([
      { formSlug: FORM_SLUG, addresses: ["desk@forms.test", "team@forms.test"] },
    ]);
    // A worker cannot stop them either; the Owner's row action can.
    const stop = await runPluginOperation({
      invocation: { origin: "worker", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: SLUG,
      operationName: "clear_form_notifications",
      args: { formSlug: FORM_SLUG },
    });
    expect(stop.ok).toBe(false);
    await op(OWNER, "clear_form_notifications", { formSlug: FORM_SLUG });
    expect(await notifications()).toEqual([]);
  });
});
