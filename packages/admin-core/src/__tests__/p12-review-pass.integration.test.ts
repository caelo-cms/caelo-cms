// SPDX-License-Identifier: MPL-2.0

/**
 * P12 review-pass coverage:
 *  - email_config.get / .set ops round-trip + reject AI writes.
 *  - auth plugin's new get_auth_config + apply_auth_config ops.
 *  - forms plugin: a filled spam trap stores nothing, an empty one stores the message.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import authPlugin from "@caelo-cms/plugin-auth";
import formsPlugin from "@caelo-cms/plugin-forms";
import {
  bootstrap as bootstrapPluginHost,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { publicGrantTargets, schemaFromSpec } from "@caelo-cms/plugin-sandbox";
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
const SYSTEM_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "rev-p" };
const AI_CTX = { actorId: SYSTEM_ACTOR_ID, actorKind: "ai" as const, requestId: "rev-ai" };

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

async function wipePlugins(): Promise<void> {
  resetPluginHost();
  const adminSql = new SQL(ADMIN_URL);
  try {
    await adminSql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      for (const s of ["forms", "auth"]) {
        // v0.2.16 — clear plugin-emitted audit rows before the actor.
        await tx`DELETE FROM audit_events WHERE actor_id IN (
          SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})
        )`;
        await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s}))`;
        await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugins WHERE slug = ${s}`;
      }
      // #1829 — the forms test's module and the registered forms (private schema).
      await tx`DELETE FROM modules WHERE slug LIKE ${"rev-forms-%"}`;
      await tx.unsafe("DROP SCHEMA IF EXISTS plugin_forms CASCADE");
      // Epic #1893 — auth's tables (manifest format 2) live in cms_admin too.
      await tx.unsafe("DROP SCHEMA IF EXISTS plugin_auth CASCADE");
      // Reset email_config to its seeded default so test ordering
      // doesn't depend on previous-suite state.
      await tx`UPDATE email_config SET transport='none', from_address='', config_json='{}'::jsonb WHERE id=1`;
    });
  } finally {
    await adminSql.end();
  }
  // Both public databases: a format-2 table's outside twin is in each.
  for (const url of [PUBLIC_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]) {
    if (!url) continue;
    const pub = new SQL(url);
    try {
      for (const s of ["forms", "auth"]) {
        await pub.unsafe(`DROP SCHEMA IF EXISTS plugin_${s} CASCADE`);
      }
    } finally {
      await pub.end();
    }
  }
}

// Stale-comment fix (#387): these ops do NOT spawn Deno subprocesses —
// Tier-1 plugins run in-process and the Tier-2 Deno runtime is a stub
// (Tier2RuntimePending). The raised budget is still needed for the real
// reason: under the full `bun test --isolate` run the many parallel
// real-Postgres fixtures contend for CPU/connections and the default 30s
// per-test budget can be exceeded even though these tests finish quickly
// in isolation.
setDefaultTimeout(120_000);

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipePlugins();
  await bootstrapPluginHost({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: formsPlugin }, { definition: authPlugin }],
  });
  // Provision schemas after rows exist.
  for (const p of [formsPlugin, authPlugin]) {
    const id = await adapter.withAdminTransaction(SYSTEM_CTX, async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT id::text AS id FROM plugins WHERE slug = ${p.slug}`,
      )) as unknown as { id: string }[];
      return rows[0]?.id;
    });
    if (!id) throw new Error(`no plugin row for ${p.slug}`);
    const emitted = schemaFromSpec({
      target: LIVE_TARGET,
      tableKinds: p.tableKinds,
      pluginId: id,
      slug: p.slug,
      schema: p.schema,
      indexes: p.indexes?.schema,
    });
    await adapter.provisionPluginPublicSchema({ pluginId: id, sql: emitted.sql });
  }
});

afterAll(async () => {
  await wipePlugins();
  await adapter.close();
});

describe("email_config ops", () => {
  it("returns the seeded `none` row by default", async () => {
    const r = await execute(registry, adapter, SYSTEM_CTX, "email_config.get", {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = r.value as { config: { transport: string; fromAddress: string } };
    expect(v.config.transport).toBe("none");
    expect(v.config.fromAddress).toBe("");
  });

  it("rejects AI writes (Owner-only)", async () => {
    const r = await execute(registry, adapter, AI_CTX, "email_config.set", {
      transport: "resend",
      fromAddress: "hello@example.com",
      config: { apiKey: "re_test1234567890" },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("ActorScopeRejected");
  });

  it("system writes succeed and round-trip", async () => {
    const set = await execute(registry, adapter, SYSTEM_CTX, "email_config.set", {
      transport: "resend",
      fromAddress: "hello@example.com",
      config: { apiKey: "re_test1234567890" },
    });
    expect(set.ok).toBe(true);
    const get = await execute(registry, adapter, SYSTEM_CTX, "email_config.get", {});
    expect(get.ok).toBe(true);
    if (!get.ok) return;
    const v = get.value as {
      config: { transport: string; fromAddress: string; config: { apiKey: string } };
    };
    expect(v.config.transport).toBe("resend");
    expect(v.config.fromAddress).toBe("hello@example.com");
    expect(v.config.config.apiKey).toBe("re_test1234567890");
  });

  it("rejects resend without apiKey", async () => {
    const r = await execute(registry, adapter, SYSTEM_CTX, "email_config.set", {
      transport: "resend",
      fromAddress: "hello@example.com",
      config: {},
    });
    expect(r.ok).toBe(false);
  });
});

describe("auth plugin: get_auth_config + apply_auth_config", () => {
  it("get_auth_config returns the onActivate-seeded defaults on a fresh install", async () => {
    const r = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = r.value as { id: string | null; signupOpen: boolean; passwordMinLength: number };
    // #847 — the singleton is seeded at activation, never synthesised on read.
    expect(typeof v.id).toBe("string");
    expect(v.signupOpen).toBe(true);
    expect(v.passwordMinLength).toBe(8);
  });

  it("apply_auth_config persists and is readable via get_auth_config", async () => {
    const apply = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "apply_auth_config",
      args: { signupOpen: false, passwordMinLength: 12 },
    });
    expect(apply.ok).toBe(true);
    const get = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    expect(get.ok).toBe(true);
    if (!get.ok) return;
    const v = get.value as { signupOpen: boolean; passwordMinLength: number };
    expect(v.signupOpen).toBe(false);
    expect(v.passwordMinLength).toBe(12);
  });

  it("rejects passwords shorter than 8", async () => {
    const r = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "apply_auth_config",
      args: { signupOpen: true, passwordMinLength: 4 },
    });
    expect(r.ok).toBe(false);
  });
});

describe("auth plugin: propose/execute split (§11.A)", () => {
  it("propose_auth_config queues a row + does NOT mutate auth_config", async () => {
    // Snapshot current config.
    const before = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    if (!before.ok) throw new Error("get_auth_config pre-propose failed");
    const beforeMin = (before.value as { passwordMinLength: number }).passwordMinLength;

    // Propose a change.
    const proposal = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "propose_auth_config",
      args: { signupOpen: false, passwordMinLength: 16 },
    });
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) return;
    const v = proposal.value as { proposalId: string; status: string };
    expect(v.status).toBe("pending");

    // Live config NOT yet changed.
    const after = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    if (!after.ok) return;
    expect((after.value as { passwordMinLength: number }).passwordMinLength).toBe(beforeMin);

    // Listing surfaces the pending row.
    const list = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "list_pending_proposals",
      args: {},
    });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const proposals = (list.value as { proposals: { id: string; status: string }[] }).proposals;
    expect(proposals.find((p) => p.id === v.proposalId)?.status).toBe("pending");

    // execute_proposal applies it; live config now reflects the proposed values.
    const exec = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "execute_proposal",
      args: { proposalId: v.proposalId },
    });
    expect(exec.ok).toBe(true);
    const final = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    if (!final.ok) return;
    expect((final.value as { passwordMinLength: number }).passwordMinLength).toBe(16);
    expect((final.value as { signupOpen: boolean }).signupOpen).toBe(false);

    // Same proposal cannot be executed twice.
    const re = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "execute_proposal",
      args: { proposalId: v.proposalId },
    });
    expect(re.ok).toBe(false);
  });

  it("reject_proposal stamps reason + status='rejected'; live config unchanged", async () => {
    const before = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    if (!before.ok) return;
    const beforeMin = (before.value as { passwordMinLength: number }).passwordMinLength;

    const proposal = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "propose_auth_config",
      args: { signupOpen: true, passwordMinLength: 99 },
    });
    if (!proposal.ok) return;
    const v = proposal.value as { proposalId: string };

    const reject = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "reject_proposal",
      args: { proposalId: v.proposalId, reason: "too aggressive" },
    });
    expect(reject.ok).toBe(true);

    const after = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "auth",
      operationName: "get_auth_config",
      args: {},
    });
    if (!after.ok) return;
    expect((after.value as { passwordMinLength: number }).passwordMinLength).toBe(beforeMin);
  });
});

describe("forms plugin: the spam trap", () => {
  /** The trap field the forms runtime adds (plugin-component-kit's HONEYPOT_FIELD_NAME). */
  const HONEYPOT_FIELD_NAME = "hp_address";
  const SYS = { origin: "system" as const, actorId: "00000000-0000-0000-0000-000000000000" };

  it("a filled trap is answered like success and stores nothing; an empty one stores the message", async () => {
    // #1829 — the form is a module whose fields save_forms registers.
    const created = await execute(registry, adapter, SYSTEM_CTX, "modules.create", {
      slug: `rev-forms-${crypto.randomUUID().slice(0, 8)}`,
      displayName: "Contact form",
      html: '<form data-caelo-form="contact" data-page-id="{{page.id}}" hidden><input type="email" name="email"><button type="submit"></button></form>',
    });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const saved = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "save_forms",
      args: { moduleIds: [(created.value as { moduleId: string }).moduleId] },
    });
    expect(saved.ok).toBe(true);

    const trapped = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: {
        formSlug: "contact",
        pageId: "00000000-0000-4000-8000-000000000001",
        data: { email: "a@b.c" },
        [HONEYPOT_FIELD_NAME]: "bot-fill",
      },
    });
    expect(trapped.ok).toBe(true);
    if (!trapped.ok) return;
    expect(trapped.value).toEqual({ submissionId: "00000000-0000-0000-0000-000000000000" });

    const real = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "submit",
      args: {
        formSlug: "contact",
        pageId: "00000000-0000-4000-8000-000000000001",
        data: { email: "real@user.com" },
        [HONEYPOT_FIELD_NAME]: "",
      },
    });
    expect(real.ok).toBe(true);

    const list = await runPluginOperation({
      invocation: SYS,
      pluginSlug: "forms",
      operationName: "list_submissions",
      args: { formSlug: "contact" },
    });
    if (!list.ok) throw new Error(list.error.message);
    const rows = (list.value as { submissions: Array<{ status: string; data: object }> })
      .submissions;
    expect(rows).toEqual([
      expect.objectContaining({ status: "new", data: { email: "real@user.com" } }),
    ]);
  });
});
