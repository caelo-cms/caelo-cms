// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the mail design is released content, and the admin
 * sends its own declared mails in the live release's design, against all
 * three real databases:
 *
 * - a Stage freezes the frame, the site's templates and the team
 *   recipients (a configuration leaf and a per-row lookup); staging gets
 *   them with its pointer, together with the hashes of every team address,
 *   and the live database only with Publish live;
 * - `mail_design.live` reads the live release's design, never the draft;
 * - the admin's operation hook mails the team in that design, and sends
 *   nothing for a chat's call; a campaign mail goes to its recipient and
 *   is counted in the ledger; without a transport the mail is recorded as
 *   not set up.
 *
 * The plugin host's loader provisions the fixture plugin (its format-2
 * lookup table and the host's configuration and template tables), so the
 * release reads them as it reads a real install's.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  freezeRelease,
  pointLiveRelease,
  pointStagingRelease,
} from "@caelo-cms/migrations/public-projection";
import {
  bootstrap,
  type EmailTransport,
  type LoadedPlugin,
  loadedPlugins,
  mailRecipientHash,
  type OperationSuccessEvent,
  type PluginHostInfra,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginMailDecl,
  pluginMailDecl,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { createAdminMailSender } from "../email/declared-send.js";
import {
  drainProjectionOnce,
  publishProjectionOnce,
  stagingPublicAdapter,
} from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SLUG = "t1896-rel";
const SCHEMA = "plugin_t1896_rel";
const SYSTEM_ID = "00000000-0000-0000-0000-00000000ffff";
const SYSTEM = { actorId: SYSTEM_ID, actorKind: "system" as const, requestId: "t1896-rel" };
const FRAME_V1 = '<table style="max-width:600px"><tr><td>v1 {{content}}</td></tr></table>';
const FRAME_V2 = '<table style="max-width:600px"><tr><td>v2 {{content}}</td></tr></table>';

/** The plugin declares no published tables of its own: only its mail rows are frozen. */
const DECLARATIONS = new Map([[SLUG, {}]]);

const mail = (d: unknown) => pluginMailDecl.parse(d) as PluginMailDecl;
const mails = {
  closed: mail({
    description: "Tells the team a case was closed.",
    on: { operation: "close" },
    to: { team: "notify" },
    template: { subject: "Closed", text: ["A case was closed."] },
  }),
  per_form: mail({
    description: "Tells a form's team.",
    on: { operation: "close" },
    to: { team: { table: "teams", match: { form_slug: "form_slug" }, column: "addresses" } },
    template: { subject: "Form", text: ["A form case."] },
  }),
  news: mail({
    description: "One news mail.",
    on: { send: true },
    to: { recipient: true },
    values: { body: { label: "Body", maxLength: 5000, html: true } },
    template: { subject: "News", text: ["{{values.body}}"] },
  }),
};

/** The fixture plugin: a format-2 lookup table of form teams and a team configuration leaf. */
const PLUGIN = definePlugin<PluginContextTier1>({
  slug: SLUG,
  tier: 1,
  version: "1.0.0",
  manifestFormat: 2,
  schema: {},
  tables: {
    teams: {
      description: "Who hears about each form.",
      columns: { form_slug: "string", addresses: { list: "email", max: 10 } },
      direction: { adminOnly: { draft: true } },
    },
  },
  config: {
    notify: {
      type: "emails",
      label: "Team",
      description: "Who hears about closed cases.",
      effect: "none",
      default: [],
    },
  },
  requestedCapabilities: ["email"],
  requires: ["email"],
  capabilityConstraints: { email: { maxDailySends: 100 } },
  mails,
  operations: { close: async () => ({}) },
});

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let pluginId = "";
let saved: { siteName: string | null; baseUrl: string | null; frame: string | null } | null = null;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const client = new SQL(url);
  try {
    return (await client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      // The plugin's own tables admit its rows only (row security per plugin).
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await client.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => onDb(ADMIN_URL as string, fn);
const live = <T>(fn: (tx: SQL) => Promise<T>) => onDb(PUBLIC_URL as string, fn);
const stagingDb = <T>(fn: (tx: SQL) => Promise<T>) => onDb(STAGING_URL as string, fn);

async function freeze(): Promise<string> {
  const runId = crypto.randomUUID();
  await adapter.withAdminTransaction(SYSTEM, (tx) =>
    freezeRelease(tx, {
      runId,
      reason: "stage",
      declarations: DECLARATIONS,
      completeness: "required",
    }),
  );
  return runId;
}

async function point(env: "live" | "staging", runId: string): Promise<void> {
  await adapter.withAdminTransaction(SYSTEM, (tx) =>
    env === "live" ? pointLiveRelease(tx, runId) : pointStagingRelease(tx, runId),
  );
  await drainProjectionOnce(adapter, staging);
}

async function frameIn(db: typeof live): Promise<string | null> {
  const rows = (await db((tx) => tx`SELECT frame FROM published_mail_frame`)) as {
    frame: string | null;
  }[];
  return rows[0]?.frame ?? null;
}

async function mailRowsIn(db: typeof live): Promise<string[]> {
  const rows = (await db(
    (tx) =>
      tx`SELECT table_name, row FROM published_plugin_rows
         WHERE plugin_id = ${pluginId}::uuid ORDER BY table_name, row->>'mail', row->>'key'`,
  )) as { table_name: string; row: Record<string, unknown> }[];
  return rows
    .map((r) =>
      r.table_name === "caelo_mail_templates"
        ? `template:${r.row.mail}`
        : `team:${r.row.mail}:${r.row.key}:${JSON.stringify(r.row.addresses)}`,
    )
    .sort();
}

/** Drop the fixture plugin's schema and rows. */
async function cleanup(): Promise<void> {
  resetPluginHost();
  for (const url of [PUBLIC_URL, STAGING_URL])
    await onDb(url as string, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await onDb(ADMIN_URL as string, async (tx) => {
    const ours = tx`SELECT id FROM plugins WHERE slug = ${SLUG}`;
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM public_mail_deliveries WHERE plugin_id IN (${ours})`;
    await tx`DELETE FROM plugin_runtime WHERE plugin_slug = ${SLUG}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${ours}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (${ours})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  const report = await bootstrap({
    infra: { adapter, stagingAdapter: staging, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ID,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(report.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  if (!pluginId) throw new Error("the fixture plugin did not load");
  await admin(async (tx) => {
    const [s] = (await tx`
      SELECT d.site_name, d.site_base_url, t.mail_frame
      FROM site_defaults d, themes t WHERE d.id = 1 AND t.is_active`) as {
      site_name: string | null;
      site_base_url: string | null;
      mail_frame: string | null;
    }[];
    saved = {
      siteName: s?.site_name ?? null,
      baseUrl: s?.site_base_url ?? null,
      frame: s?.mail_frame ?? null,
    };
    await tx`UPDATE site_defaults SET site_name = 'Acme', site_base_url = 'https://acme.test' WHERE id = 1`;
    await tx`UPDATE themes SET mail_frame = ${FRAME_V1} WHERE is_active`;
    await tx`INSERT INTO actors (id, kind, display_name)
             VALUES ('00000000-0000-0000-0000-0000000018d7', 'human', 't1896-editor')
             ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash)
             VALUES ('00000000-0000-0000-0000-0000000018d7', 'editor@acme.test', 'test-only')
             ON CONFLICT DO NOTHING`;
    // The site's version of a template, the team's address and a form's
    // team, on the main line (a release reads only that).
    await tx.unsafe(
      `INSERT INTO "${SCHEMA}".caelo_mail_templates (mail, template)
       VALUES ('closed', '{"subject":"Site says: closed on {{site.name}}","text":["Done."]}')`,
    );
    await tx.unsafe(
      `INSERT INTO "${SCHEMA}".caelo_config (scope, "values")
       VALUES ('release', '{"notify":["team@acme.test"]}')`,
    );
    await tx.unsafe(
      `INSERT INTO "${SCHEMA}".teams (form_slug, addresses)
       VALUES ('contact', ARRAY['sales@acme.test'])`,
    );
  });
  await publishProjectionOnce(adapter, staging, { declarations: DECLARATIONS });
});

afterAll(async () => {
  await admin(async (tx) => {
    const s = saved;
    if (s) {
      await tx`UPDATE site_defaults SET site_name = ${s.siteName}, site_base_url = ${s.baseUrl} WHERE id = 1`;
      await tx`UPDATE themes SET mail_frame = ${s.frame} WHERE is_active`;
    }
    await tx`DELETE FROM projection_release_pointers`;
    await tx`DELETE FROM users WHERE id = '00000000-0000-0000-0000-0000000018d7'::uuid`;
    await tx`DELETE FROM actors WHERE id = '00000000-0000-0000-0000-0000000018d7'::uuid`;
  });
  await cleanup();
  await adapter.close();
  await staging.close();
});

describe("the mail design follows the release (#1896)", () => {
  it("a Stage gives staging the frame, templates and team; live waits for Publish live", async () => {
    const before = await frameIn(live);
    await admin((tx) => tx`UPDATE themes SET mail_frame = ${FRAME_V2} WHERE is_active`);
    const staged = await freeze();
    await point("staging", staged);
    expect(await frameIn(stagingDb)).toBe(FRAME_V2);
    expect(await frameIn(live)).toBe(before);
    expect(await mailRowsIn(stagingDb)).toEqual([
      'team:closed:[]:["team@acme.test"]',
      `team:per_form:${JSON.stringify([["form_slug", "contact"]])}:["sales@acme.test"]`,
      "template:closed",
    ]);
    const hashes = (await stagingDb(
      (tx) => tx`SELECT recipient_hash FROM published_staging_mail_team`,
    )) as { recipient_hash: string }[];
    const set = new Set(hashes.map((h) => h.recipient_hash));
    for (const a of ["team@acme.test", "sales@acme.test", "editor@acme.test"]) {
      expect(set.has(mailRecipientHash(a))).toBe(true);
    }

    await point("live", staged);
    expect(await frameIn(live)).toBe(FRAME_V2);
    expect((await mailRowsIn(live)).length).toBe(3);
  });

  it("mail_design.live reads the live release, not the draft", async () => {
    await admin((tx) => tx`UPDATE themes SET mail_frame = ${FRAME_V1} WHERE is_active`);
    const r = await execute(registry, adapter, SYSTEM, "mail_design.live", { pluginId });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const v = r.value as { frame: string; siteName: string; origin: string; team: unknown[] };
    expect(v.frame).toBe(FRAME_V2);
    expect(v.siteName).toBe("Acme");
    expect(v.origin).toBe("https://acme.test");
    expect(v.team.length).toBe(2);
    const ai = await execute(
      registry,
      adapter,
      { actorId: SYSTEM_ID, actorKind: "ai", requestId: "t1896-ai" },
      "mail_design.live",
      { pluginId },
    );
    expect(ai.ok).toBe(false);
  });
});

describe("the admin sends declared mails (#1896)", () => {
  const sent: { to: string; subject: string; html: string; headers?: Record<string, string> }[] =
    [];
  const transport: EmailTransport = {
    send: async (m) => {
      sent.push({
        to: m.to,
        subject: m.subject,
        html: m.html,
        ...(m.headers ? { headers: { ...m.headers } } : {}),
      });
      return { messageId: `t-${sent.length}` };
    },
  };
  const plugin = () => ({ pluginId, slug: SLUG, definition: { mails } }) as unknown as LoadedPlugin;
  const event = (
    origin: "worker" | "chat",
    args: Record<string, unknown>,
  ): OperationSuccessEvent => ({
    plugin: plugin(),
    operation: "close",
    args,
    result: {},
    infra: {} as PluginHostInfra,
    systemActorId: SYSTEM_ID,
    invocation: { origin, actorId: SYSTEM_ID },
  });

  it("mails the team of an admin operation in the live design, and nothing from a chat", async () => {
    const { hook } = createAdminMailSender({ registry, adapter, transport: async () => transport });
    await hook(event("chat", { form_slug: "contact" }));
    expect(sent).toEqual([]);
    await hook(event("worker", { form_slug: "contact" }));
    expect(sent.map((s) => [s.to, s.subject]).sort()).toEqual([
      ["sales@acme.test", "Form"],
      ["team@acme.test", "Site says: closed on Acme"],
    ]);
    expect(sent[0]?.html).toContain("v2 ");
  });

  it("sends a campaign mail to its recipient and counts it; without a transport it is recorded", async () => {
    sent.length = 0;
    const { sender } = createAdminMailSender({
      registry,
      adapter,
      transport: async () => transport,
    });
    const r = await sender.send(
      plugin(),
      { origin: "approved", actorId: SYSTEM_ID },
      { mail: "news", to: "reader@example.com", values: { body: "<p>Hi</p>" } },
    );
    expect(r.sent).toBe(1);
    expect(sent[0]?.to).toBe("reader@example.com");

    // A team mail sent with the row the team inserted finds its team by that row.
    const byRow = await sender.send(
      plugin(),
      { origin: "owner-panel", actorId: SYSTEM_ID },
      { mail: "per_form", row: { form_slug: "contact" } },
    );
    expect(byRow.sent).toBe(1);
    expect(sent.at(-1)?.to).toBe("sales@acme.test");

    const none = createAdminMailSender({
      registry,
      adapter,
      transport: async () => ({ problem: "no transport: set one up at Settings → Email" }),
    });
    const skipped = await none.sender.send(
      plugin(),
      { origin: "approved", actorId: SYSTEM_ID },
      { mail: "news", to: "reader2@example.com", values: { body: "<p>Hi</p>" } },
    );
    expect(skipped.sent).toBe(0);
    const ledger = (await admin(
      (tx) =>
        tx`SELECT kind, outcome FROM public_mail_deliveries
           WHERE plugin_id = ${pluginId}::uuid AND template = 'news' ORDER BY id`,
    )) as { kind: string; outcome: string }[];
    expect(ledger).toEqual([
      { kind: "recipient", outcome: "sent" },
      { kind: "recipient", outcome: "not-set-up" },
    ]);
  });
});
