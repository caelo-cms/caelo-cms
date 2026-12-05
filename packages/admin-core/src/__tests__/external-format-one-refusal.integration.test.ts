// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — manifest format 1 is gone: a plugin declares its
 * tables once in `tables` (manifest format 2, docs/plugin-tables.md).
 *
 * - Staging a format-1 package is refused with one issue: rebuild it
 *   against the current plugin SDK.
 * - A runtime-installed plugin an older release approved as format 1
 *   (its registry row rewritten by SQL, as such an install holds it)
 *   stops at its next load, loudly: the load error is recorded as the
 *   plugin's (class `plugin`, no bug-intake report), its status stays the
 *   Owner's (#1008), and nothing of it runs.
 * - So does one approved before #1843 that still declares the removed
 *   `changeConsumer`, `pageOutputObserver` and `auditFindingsOperation`:
 *   it is of format 1, and no part of it runs without the rest.
 * - A format-1 update an older release staged (inserted by SQL: staged
 *   artifacts are immutable) is listed with the installation reviews
 *   (Settings → Plugins → Installations reads them) and refused with the
 *   rebuild when the Owner approves it, never a failure. The page itself is tested in
 *   apps/admin (`installations/format-one-refusal.integration.test.ts`).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  loadActivatedPlugin,
  loadedPlugins,
  resetPluginHost,
  storedManifestOf,
} from "@caelo-cms/plugin-host";
import { externalArtifactDigest } from "@caelo-cms/plugin-sandbox";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";
import { externalPluginFlow, FLOW_SYSTEM } from "./_external-plugin-flow.js";

let adapter: DatabaseAdapter;
let pluginsRoot: string;
const registry = new OperationRegistry();
const SLUG = "format-one-probe";
const flow = externalPluginFlow({
  adapter: () => adapter,
  registry,
  prefix: "t1895f1",
  schemas: [],
});

const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    notes: {
      description: "Notes the author keeps.",
      columns: { body: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  operations: ["ping"],
  requestedCapabilities: [] as string[],
};
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,
  operations:{ ping: async () => "pong" },
};`;

/** The same package as manifest format 1 declared its storage. */
const { manifestFormat: _f, tables: _t, ...rest } = manifest;
const formatOne = { ...rest, schema: {}, adminSchema: { notes: { body: "text" } } };

const REBUILD = "manifest format 1: rebuild this plugin against the current @caelo-cms/plugin-sdk";

/** The same package as a release before #1843 approved it, with the fields #1843 removed. */
const beforeFeed = {
  ...formatOne,
  changeConsumer: {
    operationName: "ping",
    rebuildOperationName: "ping",
    kinds: ["page"],
    ownTables: ["notes"],
    lines: "main",
  },
  auditFindingsOperation: "ping",
  pageOutputObserver: { operation: "ping" },
};

/** The plugin row's status and the load errors recorded for it. */
async function statusAndErrors() {
  return (await sqlSystem(
    (tx) =>
      tx`SELECT p.status, e.phase, e.error_class, e.message
           FROM plugins p JOIN plugin_errors e ON e.plugin_slug = p.slug
          WHERE p.slug = ${SLUG}`,
  )) as unknown as { status: string; phase: string; error_class: string; message: string }[];
}

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("DB URLs required");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  registerAdminOps(registry);
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-format-one-test-"));
  await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot,
    systemActorId: FLOW_SYSTEM.actorId,
  });
  // Generous: installing runs the sandbox, and a loaded machine slows it.
}, 180_000);
afterAll(async () => {
  resetPluginHost();
  await rm(pluginsRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("#1895 — a manifest of format 1 is refused with the rebuild", () => {
  it("staging refuses it with one issue naming the rebuild", async () => {
    const staged = await execute(registry, adapter, FLOW_SYSTEM, "plugins.stage_installation", {
      manifest: formatOne,
      source,
    });
    expect(staged.ok).toBe(false);
    const text = JSON.stringify(staged);
    expect(text).toContain(REBUILD);
    // One issue: the removed fields are not listed one by one.
    expect(text).not.toContain("adminSchema was removed");
  }, 60_000);

  it("an installed plugin approved as format 1 stops loudly at its next load", async () => {
    await flow.install(manifest, source);
    expect(loadedPlugins.bySlug(SLUG)).toBeDefined();
    // What an older release approved: the same plugin, declared in format 1.
    await sqlSystem(
      (tx) =>
        tx`UPDATE plugins SET manifest_json = (${JSON.stringify(formatOne)}::text)::jsonb
            WHERE slug = ${SLUG}`,
    );

    const reloaded = await loadActivatedPlugin(SLUG);
    expect(reloaded.loaded).toBe(false);
    expect(reloaded.reason).toContain(REBUILD);
    expect(loadedPlugins.bySlug(SLUG)).toBeUndefined();

    const [row] = await statusAndErrors();
    // Recorded for the Owner, never switched off by the host (#1008).
    expect(row?.status).toBe("active");
    expect(row?.phase).toBe("verify");
    // The artifact's state, not a Caelo defect: no bug-intake report.
    expect(row?.error_class).toBe("plugin");
    expect(row?.message).toContain(REBUILD);
    expect(row?.message).toContain("submit_plugin");
  }, 120_000);

  it("one approved before #1843 with its removed fields stops the same way, never running without them", async () => {
    // Runs after the test above: the plugin is installed, active, not loaded.
    await sqlSystem(async (tx) => {
      await tx`DELETE FROM plugin_errors WHERE plugin_slug = ${SLUG}`;
      await tx`UPDATE plugins SET manifest_json = (${JSON.stringify(beforeFeed)}::text)::jsonb
                WHERE slug = ${SLUG}`;
    });

    const reloaded = await loadActivatedPlugin(SLUG);
    expect(reloaded.loaded).toBe(false);
    expect(reloaded.reason).toContain(REBUILD);
    expect(loadedPlugins.bySlug(SLUG)).toBeUndefined();

    const rows = await statusAndErrors();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row?.status).toBe("active");
    expect(row?.phase).toBe("verify");
    expect(row?.error_class).toBe("plugin");
    expect(row?.message).toContain(REBUILD);
    expect(row?.message).toContain("submit_plugin");
    // One issue, the rebuild: the removed fields are not listed one by one.
    for (const field of ["changeConsumer", "pageOutputObserver", "auditFindingsOperation"])
      expect(row?.message).not.toContain(field);
  }, 120_000);

  it("the reviews list such an artifact as refused with the rebuild, and approving one is refused", async () => {
    // A format-1 update an older release staged and nobody approved yet.
    const nextSource = source.replace('version:"1.0.0"', 'version:"1.0.1"');
    const old = { ...formatOne, version: "1.0.1" };
    const [staged] = (await sqlSystem(async (tx) => {
      await tx`SELECT set_config('caelo.actor_id', ${FLOW_SYSTEM.actorId}, true)`;
      return tx`INSERT INTO plugin_installation_versions
                  (plugin_id, artifact_digest, manifest_json, source_code, origin, submitted_by)
                SELECT id, ${externalArtifactDigest(old, nextSource)},
                       (${JSON.stringify(old)}::text)::jsonb, ${nextSource}, 'external-package',
                       ${FLOW_SYSTEM.actorId}::uuid
                  FROM plugins WHERE slug = ${SLUG}
                RETURNING id::text AS id`;
    })) as unknown as { id: string }[];
    if (!staged) throw new Error("the format-1 update was not staged");

    const listed = (await flow.call("plugins.list_installations", {})) as {
      installations: {
        id: string;
        slug: string;
        status: string;
        artifactDigest: string;
        currentStateDigest: string;
        manifest: unknown;
      }[];
    };
    const pending = listed.installations.find((i) => i.id === staged.id);
    if (!pending) throw new Error("the staged update is not listed");
    expect(pending.status).toBe("pending");
    const stored = storedManifestOf(pending.manifest);
    expect(stored.ok).toBe(false);
    if (!stored.ok) {
      expect(stored.refusal).toContain("built for an earlier Caelo");
      expect(stored.refusal).toContain(REBUILD);
      expect(stored.refusal).toContain("submit_plugin");
    }

    const again = await execute(
      registry,
      adapter,
      await flow.owner(),
      "plugins.approve_installation",
      {
        installationId: pending.id,
        artifactDigest: pending.artifactDigest,
        expectedStateDigest: pending.currentStateDigest,
        capabilities: [],
      },
    );
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.kind).toBe("HandlerError");
      expect(JSON.stringify(again.error)).toContain(REBUILD);
    }
  }, 60_000);
});
