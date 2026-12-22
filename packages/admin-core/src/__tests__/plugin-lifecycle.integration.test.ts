// SPDX-License-Identifier: MPL-2.0

/**
 * #393 — lifecycle completion, end to end: disable survives a re-boot,
 * plugins.activate re-enables a release-signed plugin without restart,
 * manifest-shipped skills go live with the plugin (the Owner decision
 * sticks across boots), and the gated uninstall archives skills, moves
 * URLs back with redirects, drops the schemas, and removes the row.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  loadActivatedPlugin,
  loadedPlugins,
  pluginToolsRegistry,
  resetPluginHost,
  urlContributionsRegistry,
} from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  configurePluginUninstallFinalizer,
  executeUninstallPluginOp,
} from "../ops/plugins/uninstall.js";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";
import { ensureRoleUser } from "./fixtures/role-user.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t393",
};
// #589 — approvals run as a real Owner: the executors check the approver's
// role permissions, so the context needs a user row (see beforeAll).
const HUMAN_CTX: ExecutionContext = {
  ...SYS_CTX,
  actorId: "00000000-0000-0000-0000-0000003930e1",
  actorKind: "human",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

const localeByPage = new Map<string, string>();
const droppedSchemas: string[] = [];

const lifecyclePlugin = definePlugin({
  slug: "t393-life",
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    notes: {
      description: "notes.",
      columns: { body: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  requestedCapabilities: ["chat_runner_tools", "url_slots"],
  operations: {
    noop: async () => ({}),
    url_annotations: async (_ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      const annotations: Record<string, Record<string, unknown>> = {};
      for (const id of pageIds) annotations[id] = { locale: localeByPage.get(id) ?? "en" };
      return { annotations };
    },
  },
  tools: [
    {
      name: "t393_noop",
      description: "noop tool",
      operationName: "noop",
      inputJsonSchema: {},
    },
  ],
  skills: [
    {
      slug: "t393-skill",
      displayName: "T393 Skill",
      description: "lifecycle test skill",
      body: "Do the t393 thing.",
    },
    {
      slug: "t393-archived-skill",
      displayName: "T393 archived guide",
      description: "Individual archive survives uninstall",
      body: "An optional guide.",
    },
  ],
  urlAnnotationsOperation: "url_annotations",
  urlContributions: [
    {
      slot: "path-prefix",
      encode: (page) => {
        const locale = page.annotations.locale;
        return typeof locale === "string" && locale !== "en" ? [locale] : [];
      },
      decode: (segments) =>
        segments[0] === "de" ? { consumed: 1, annotations: { locale: "de" } } : null,
    },
  ],
});

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function bootHost(): Promise<{ loaded: unknown[]; failed: { reason: string }[] }> {
  resetPluginHost();
  return bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: lifecyclePlugin }],
  }) as Promise<{ loaded: unknown[]; failed: { reason: string }[] }>;
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  localeByPage.clear();
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_t393_life" CASCADE');
    await tx.unsafe("DELETE FROM plugin_pending_actions");
    await tx.unsafe("DELETE FROM skills WHERE slug LIKE 't393-%'");
    await tx.unsafe(
      "DELETE FROM pending_redirects WHERE from_path LIKE '/t393-%' OR from_path LIKE '/de/t393-%'",
    );
    await tx.unsafe("DELETE FROM redirects WHERE from_path LIKE '/t393-%'");
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE 't393-%')
    )`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE 't393-%')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug LIKE 't393-%'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't393-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't393-%'");
    await tx.unsafe("DELETE FROM layouts WHERE slug LIKE 't393-%'");
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await ensureRoleUser(ADMIN_URL, HUMAN_CTX.actorId, "owner");
  configurePluginUninstallFinalizer({
    dropPublicSchema: async (schemaName) => {
      droppedSchemas.push(`public:${schemaName}`);
      await adapter.dropPluginPublicSchema({ schemaName });
    },
    dropAdminSchema: async (schemaName) => {
      droppedSchemas.push(`admin:${schemaName}`);
      await adapter.dropPluginAdminSchema({ schemaName });
    },
  });
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

describe("#393 — lifecycle completion", () => {
  it("disable persists across boots; activate re-enables without restart; skills ship + Owner decision sticks", async () => {
    const first = await bootHost();
    expect(first.failed).toEqual([]);

    // The manifest skill is live with the plugin, owned by it, stamped.
    const skillRows = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(
          `SELECT status, activated_at, plugin_id::text AS plugin_id FROM skills WHERE slug = 't393-skill'`,
        )) as { status: string; activated_at: string | Date | null; plugin_id: string | null }[],
    );
    expect(skillRows[0]?.status).toBe("active");
    expect(skillRows[0]?.activated_at).not.toBeNull();
    expect(skillRows[0]?.plugin_id).not.toBeNull();

    // Editing an already-active skill must NOT re-stamp activated_at —
    // the stamp drives the new-skill notice, and a reworded body is not
    // news to a chat that already has the skill.
    const stampBefore = String(skillRows[0]?.activated_at);
    const promote = await execute(registry, adapter, HUMAN_CTX, "skills.set", {
      slug: "t393-skill",
      displayName: "T393 Skill",
      description: "lifecycle test skill",
      body: "Do the t393 thing, reworded.",
      status: "active",
    });
    if (!promote.ok) throw new Error(JSON.stringify(promote.error));
    const afterEdit = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT activated_at FROM skills WHERE slug = 't393-skill'`)) as {
          activated_at: string | Date | null;
        }[],
    );
    expect(String(afterEdit[0]?.activated_at)).toBe(stampBefore);

    const disabled = await execute(registry, adapter, HUMAN_CTX, "plugins.disable", {
      slug: "t393-life",
    });
    if (!disabled.ok) throw new Error(JSON.stringify(disabled.error));

    const second = await bootHost();
    expect(second.failed).toEqual([]);

    // Boot did NOT resurrect the plugin…
    const status = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT status FROM plugins WHERE slug = 't393-life'`)) as {
          status: string;
        }[],
    );
    expect(status[0]?.status).toBe("disabled");
    // …its tools are hidden from the live catalogue…
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(false);
    // …and the skill stayed active (boot upsert never downgrades).
    const skillAfter = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT status FROM skills WHERE slug = 't393-skill'`)) as {
          status: string;
        }[],
    );
    expect(skillAfter[0]?.status).toBe("active");

    // Re-enable without a restart. Two steps, exactly as the
    // /settings/plugins route does it: the op flips the row, then the
    // host loads the plugin. The load CANNOT run inside the op — the
    // loader opens its own transaction and takes the same row.
    const reenabled = await execute(registry, adapter, HUMAN_CTX, "plugins.activate", {
      slug: "t393-life",
    });
    if (!reenabled.ok) throw new Error(JSON.stringify(reenabled.error));
    // Flipping the row alone does not resurrect anything — the gate is
    // in the loader, so until it runs the plugin is still absent.
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(false);
    const relive = await loadActivatedPlugin("t393-life");
    expect(relive).toEqual({ loaded: true });
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(true);
    const statusAfter = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT status FROM plugins WHERE slug = 't393-life'`)) as {
          status: string;
        }[],
    );
    expect(statusAfter[0]?.status).toBe("active");
  });

  it("gated uninstall: archives skills, moves URLs back with redirects, drops schemas, removes the row", async () => {
    droppedSchemas.length = 0;
    await bootHost();

    // A page the URL plugin reshaped to /de/… .
    const templateId = await sqlSystem(async (tx) => {
      const lay = (await tx.unsafe(
        `INSERT INTO layouts (slug, display_name, html, css) VALUES ('t393-lay', 'L', '<html></html>', '') RETURNING id::text AS id`,
      )) as { id: string }[];
      const tpl = (await tx.unsafe(
        `INSERT INTO templates (slug, display_name, html, css, layout_id) VALUES ('t393-tpl', 'T', '<main></main>', '', '${lay[0]?.id}') RETURNING id::text AS id`,
      )) as { id: string }[];
      await adoptTemplateIntoHomePageType(tx, tpl[0]?.id ?? "");
      const id = tpl[0]?.id;
      if (!id) throw new Error("seed failed");
      return id;
    });
    const created = await execute(registry, adapter, SYS_CTX, "pages.create", {
      slug: "t393-page",
      title: "T",
      templateId,
    });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const pageId = (created.value as { pageId: string }).pageId;
    localeByPage.set(pageId, "de");
    const migrate = await execute(registry, adapter, SYS_CTX, "url_migrations.propose_migrate", {});
    if (!migrate.ok) throw new Error(JSON.stringify(migrate.error));
    const applied = await execute(registry, adapter, HUMAN_CTX, "url_migrations.execute_proposal", {
      proposalId: (migrate.value as { proposalId: string }).proposalId,
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));

    const archivedGuide = await execute(registry, adapter, HUMAN_CTX, "skills.archive", {
      slug: "t393-archived-skill",
    });
    expect(archivedGuide.ok).toBe(true);
    const standalone = await execute(registry, adapter, HUMAN_CTX, "skills.set", {
      slug: "t393-independent",
      displayName: "Independent guide",
      body: "This guide does not belong to a plugin.",
    });
    expect(standalone.ok).toBe(true);
    // Propose + execute the uninstall.
    const proposed = await execute(registry, adapter, SYS_CTX, "plugins.propose_uninstall", {
      slug: "t393-life",
      reason: "test teardown",
    });
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    const preview = (proposed.value as { preview: Record<string, unknown> }).preview;
    expect(preview.dataLoss).toBe(true);
    expect(preview.urlSlotsReleased).toEqual(["path-prefix"]);
    expect(preview.skillsArchived).toEqual(["t393-skill"]);

    // #585 — an execute whose transaction rolls back leaves the running
    // host and the data untouched: the plugin is still loaded, its URL
    // slot still shapes paths, and no schema was dropped.
    await expect(
      adapter.withAdminTransaction(HUMAN_CTX, async (tx) => {
        const r = await executeUninstallPluginOp.handler(
          HUMAN_CTX,
          { proposalId: (proposed.value as { proposalId: string }).proposalId },
          tx,
        );
        if (!r.ok) throw new Error(JSON.stringify(r.error));
        // Applied in the tx, but nothing has left the host yet.
        expect(loadedPlugins.bySlug("t393-life")).toBeDefined();
        throw new Error("forced rollback after the uninstall statements");
      }),
    ).rejects.toThrow("forced rollback");
    expect(loadedPlugins.bySlug("t393-life")).toBeDefined();
    expect(urlContributionsRegistry.bySlot("path-prefix")?.pluginSlug).toBe("t393-life");
    expect(droppedSchemas).toEqual([]);
    const stillInstalled = await sqlSystem(async (tx) => {
      const plugins = (await tx.unsafe(
        `SELECT COUNT(*)::int AS n FROM plugins WHERE slug = 't393-life'`,
      )) as { n: number }[];
      const schema = (await tx.unsafe(
        `SELECT COUNT(*)::int AS n FROM pg_namespace WHERE nspname = 'plugin_t393_life'`,
      )) as { n: number }[];
      return { plugins: plugins[0]?.n, schema: schema[0]?.n };
    });
    expect(stillInstalled).toEqual({ plugins: 1, schema: 1 });

    const executed = await execute(registry, adapter, HUMAN_CTX, "plugins.execute_proposal", {
      proposalId: (proposed.value as { proposalId: string }).proposalId,
    });
    if (!executed.ok) throw new Error(JSON.stringify(executed.error));
    const result = executed.value as { pagesMoved: number; redirectsCreated: number };
    expect(result.pagesMoved).toBe(1);
    expect(result.redirectsCreated).toBe(1);

    // Runtime + row + slot gone; skill archived; page moved back.
    expect(loadedPlugins.bySlug("t393-life")).toBeUndefined();
    expect(urlContributionsRegistry.bySlot("path-prefix")).toBeNull();
    const after = await sqlSystem(async (tx) => {
      const plugins = (await tx.unsafe(
        `SELECT COUNT(*)::int AS n FROM plugins WHERE slug = 't393-life'`,
      )) as { n: number }[];
      const skill = (await tx.unsafe(`SELECT status FROM skills WHERE slug = 't393-skill'`)) as {
        status: string;
      }[];
      const page = (await tx.unsafe(`SELECT current_path FROM pages WHERE id = '${pageId}'`)) as {
        current_path: string;
      }[];
      // #1550 — the 301 back is a Staged change, live with the next Publish live.
      const redirect = (await tx.unsafe(
        `SELECT to_path FROM pending_redirects WHERE from_path = '/de/t393-page' AND state = 'staged'`,
      )) as { to_path: string }[];
      const schema = (await tx.unsafe(
        `SELECT COUNT(*)::int AS n FROM pg_namespace WHERE nspname = 'plugin_t393_life'`,
      )) as { n: number }[];
      return { plugins, skill, page, redirect, schema };
    });
    expect(after.plugins[0]?.n).toBe(0);
    expect(after.skill[0]?.status).toBe("archived");
    expect(after.page[0]?.current_path).toBe("/t393-page");
    expect(after.redirect[0]?.to_path).toBe("/t393-page");
    expect(after.schema[0]?.n).toBe(0);
    expect(droppedSchemas).toEqual(["public:plugin_t393_life", "admin:plugin_t393_life"]);

    const ownership = await sqlSystem(
      async (tx) =>
        await tx.unsafe(`SELECT plugin_id, plugin_owner_slug, activated_at FROM skills
        WHERE slug IN ('t393-skill', 't393-archived-skill') ORDER BY slug`),
    );
    expect(ownership).toEqual([
      { plugin_id: null, plugin_owner_slug: "t393-life", activated_at: null },
      { plugin_id: null, plugin_owner_slug: "t393-life", activated_at: null },
    ]);
    for (const actorKind of ["human", "ai"] as const) {
      const ctx = { ...SYS_CTX, actorKind };
      for (const slug of ["t393-skill", "t393-archived-skill"]) {
        const read = await execute(registry, adapter, ctx, "skills.get", { slug });
        expect(read.ok).toBe(true);
        expect(read.value).toEqual({ skill: null, notRunningHere: null });
      }
      const listed = await execute(registry, adapter, ctx, "skills.list", { status: "any" });
      expect(listed.ok).toBe(true);
      const slugs = (listed.value as { skills: { slug: string }[] }).skills.map((s) => s.slug);
      expect(slugs).not.toContain("t393-skill");
      expect(slugs).not.toContain("t393-archived-skill");
      expect(slugs).toContain("t393-independent");
    }
  });

  it("the AI proposes an activation, cannot apply it, and the plugin runs only after the click", async () => {
    // Michael's contract: the AI notices a dormant plugin, goes through
    // ONE approval, and can use it afterwards. This pins every step of
    // that, including the two that are easy to get wrong — the AI must
    // not be able to skip the click, and flipping the row must not be
    // mistaken for the plugin actually running.
    await bootHost();
    const off = await execute(registry, adapter, HUMAN_CTX, "plugins.disable", {
      slug: "t393-life",
    });
    if (!off.ok) throw new Error(JSON.stringify(off.error));
    await bootHost(); // a disabled plugin is not loaded at all
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(false);

    // 1. The AI proposes. The preview must name what starts running —
    //    an "Approve" with nothing to read is not informed consent.
    const AI_CTX: ExecutionContext = { ...SYS_CTX, actorKind: "ai" };
    const proposed = await execute(registry, adapter, AI_CTX, "plugins.propose_activation", {
      slug: "t393-life",
      reason: "the operator asked for something this plugin provides",
    });
    if (!proposed.ok) throw new Error(JSON.stringify(proposed.error));
    const { proposalId, preview } = proposed.value as {
      proposalId: string;
      preview: Record<string, unknown>;
    };
    expect(preview.currentStatus).toBe("disabled");
    expect(preview.toolsAdded).toContain("t393_noop");

    // 2. The AI cannot apply its own proposal. This is the gate.
    const bypass = await execute(registry, adapter, AI_CTX, "plugins.execute_activation", {
      proposalId,
    });
    expect(bypass.ok).toBe(false);
    if (!bypass.ok) expect(bypass.error.kind).toBe("ActorScopeRejected");
    const stillOff = await sqlSystem(
      async (tx) =>
        (await tx.unsafe(`SELECT status FROM plugins WHERE slug = 't393-life'`)) as {
          status: string;
        }[],
    );
    expect(stillOff[0]?.status).toBe("disabled");

    // 3. The operator approves.
    const applied = await execute(registry, adapter, HUMAN_CTX, "plugins.execute_activation", {
      proposalId,
    });
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));
    expect((applied.value as { previousStatus: string }).previousStatus).toBe("disabled");

    // 4. The row is active — and that alone changes NOTHING at runtime.
    //    Conflating the two is how "activated but nothing happened"
    //    would sneak back in.
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(false);

    // 5. The post-commit load is what makes it usable.
    expect(await loadActivatedPlugin("t393-life")).toEqual({ loaded: true });
    expect(pluginToolsRegistry.list().some((t) => t.spec.name === "t393_noop")).toBe(true);

    // Re-proposing an already-active plugin is refused with a message
    // that tells the AI to just use it.
    const again = await execute(registry, adapter, AI_CTX, "plugins.propose_activation", {
      slug: "t393-life",
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.message).toContain("already active");
  });
});
