// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — a runtime-installed plugin's render point under its declared
 * reads (`renderOwnRows`), end to end on a real Postgres and the real Deno
 * sandbox: staged, approved by an Owner, activated, then asked by the
 * build's head point.
 *
 * - The call receives its declared rows (`args.ownRows`) and answers from
 *   them; each page records what it read, and the plugin is not opaque.
 * - Adversarial: a read of an undeclared table and an undeclared core read,
 *   made through the broker from inside the sandbox, are refused, and the
 *   render point fails loudly, as for a shipped plugin (one plugin model).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  collectContributions,
  loadedPlugins,
  MAIN_RENDER,
  PluginRenderReads,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { readKey } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";
import { rawSystemSql } from "./_raw-system-sql.js";

let adapter: DatabaseAdapter;
let pluginsRoot = "";
const registry = new OperationRegistry();
const system = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "external-render-reads-test",
};
const SLUG = "render-probe";
const SCHEMA = "plugin_render_probe";
const PFX = "t1880er";
const page = { en: "", de: "" };

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    versions: {
      description: "Which page is in which language.",
      columns: { page_id: "uuid", lang: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"]],
    },
    settings: {
      description: "Settings by key.",
      columns: { key: "string", value: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["key"]],
    },
    notes: {
      description: "Nothing a page shows.",
      columns: { text: "string" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["head"],
  contributes: ["head"],
  renderOwnRows: {
    contributions: {
      byItem: [{ table: "versions", key: "page_id" }],
      byValue: [{ table: "settings", column: "key", equals: ["mode"] }],
    },
  },
  requestedCapabilities: ["head_contributions", "cms_admin"],
  // The undeclared core read is one the Owner allowed: only the render
  // point's declaration refuses it.
  capabilityConstraints: { cms_admin: { operations: ["modules.list"] } },
  capabilityReasons: {
    head_contributions: "Announce each page's language",
    cms_admin: "Read the site's pages",
  },
};

/** The plugin's source: its mode is a settings row, which comes with the call. */
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,
  contributionsOperation: "head",
  operations: {
    head: async (ctx, args) => {
      const mode = (args.ownRows.settings ?? []).find((r) => r.key === "mode")?.value ?? "good";
      if (mode === "table") await ctx.adminQuery.list("notes", {});
      if (mode === "core") await ctx.cms.call("modules.list", {});
      const lang = {};
      for (const r of args.ownRows.versions ?? []) lang[r.page_id] = r.lang;
      return { head: {}, sitemap: {}, lang };
    },
  }};`;

async function call(name: string, input: unknown, ctx = system as typeof system | Owner) {
  const result = await execute(registry, adapter, ctx, name, input);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.error)}`);
  return result.value;
}

type Owner = { actorId: string; actorKind: "human"; requestId: string };

async function owner(): Promise<Owner> {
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
  return { ...system, actorId: id, actorKind: "human" };
}

const cleanup = () =>
  rawSystemSql(async (tx) => {
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
  });

/** Write the probe's mode (the plugin's own row, as the plugin). */
async function setMode(mode: string): Promise<void> {
  const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
  await rawSystemSql(async (tx) => {
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pid}', true)`);
    await tx.unsafe(`DELETE FROM "${SCHEMA}".settings WHERE key = 'mode'`);
    await tx.unsafe(`INSERT INTO "${SCHEMA}".settings (key, value) VALUES ('mode', '${mode}')`);
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  registerAdminOps(registry);
  await cleanup();
  pluginsRoot = mkdtempSync(join(tmpdir(), "caelo-render-reads-test-"));
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: system.actorId,
  });
  const { templateId } = (await call("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "T1880ER",
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  })) as { templateId: string };
  for (const role of Object.keys(page) as (keyof typeof page)[]) {
    page[role] = (
      (await call("pages.create", {
        slug: `${PFX}-${role}`,
        title: role,
        templateId,
        status: "published",
      })) as { pageId: string }
    ).pageId;
  }
  const staged = (await call("plugins.stage_installation", { manifest, source })) as {
    installationId: string;
    artifactDigest: string;
  };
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
      capabilities: manifest.requestedCapabilities,
    },
    await owner(),
  );
  const loaded = await activateApprovedExternalPlugin(staged.installationId);
  if (!loaded.loaded) throw new Error(`activation failed: ${loaded.reason}`);
  const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
  await rawSystemSql(async (tx) => {
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pid}', true)`);
    await tx.unsafe(
      `INSERT INTO "${SCHEMA}".versions (page_id, lang) VALUES ('${page.en}', 'en'), ('${page.de}', 'de')`,
    );
  });
}, 180_000);

/** The probe's schema in the admin and both public databases: no later test file inherits it. */
async function dropProbeSchema(): Promise<void> {
  for (const url of [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ]) {
    const db = new SQL(url as string);
    try {
      await db.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    } finally {
      await db.end();
    }
  }
}

afterAll(async () => {
  resetPluginHost();
  await cleanup();
  await dropProbeSchema();
  await adapter.close();
  rmSync(pluginsRoot, { recursive: true, force: true });
});

const scope = (reads?: PluginRenderReads) => ({
  ...MAIN_RENDER,
  siteBaseUrl: "https://example.com",
  pageUrlStyle: "directory" as const,
  ...(reads ? { reads } : {}),
});

describe("#1880 — a sandboxed render point under its declared reads", () => {
  it("answers from the rows that came with the call; each page records what it read", async () => {
    await setMode("good");
    const reads = new PluginRenderReads();
    const out = await collectContributions([page.en, page.de], scope(reads));
    expect(out.lang.get(page.de)).toBe("de");
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const taken = reads.takePages([page.de]);
    expect((taken[page.de] ?? []).flatMap((r) => r.keys)).toEqual(
      expect.arrayContaining([
        readKey.pluginRow(pid, "versions", "page_id", page.de),
        readKey.pluginRow(pid, "settings", "key", "mode"),
      ]),
    );
    expect(reads.toJSON()[pid]).toBeUndefined();
  }, 60_000);

  it("refuses a read of an undeclared table from inside the sandbox, loudly", async () => {
    await setMode("table");
    await expect(collectContributions([page.en], scope())).rejects.toThrow(
      '"notes" is not read during the call',
    );
  }, 60_000);

  it("refuses an undeclared core read from inside the sandbox, loudly", async () => {
    await setMode("core");
    await expect(collectContributions([page.en], scope())).rejects.toThrow(
      "asks core only what renderOwnRows.contributions.core declares",
    );
  }, 60_000);
});
