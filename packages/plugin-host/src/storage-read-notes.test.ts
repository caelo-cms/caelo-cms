// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — every plugin storage operation that reads rows notes
 * its table when a build's render call makes it (storage-read-notes.ts).
 * No database: the note is taken before the operation runs.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginDefinition, PluginInvocation } from "@caelo-cms/plugin-sdk";
import { OperationRegistry } from "@caelo-cms/query-api";
import { makePluginContext } from "./capabilities.js";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import { PluginRenderReads, trackInvocationReads } from "./render-reads.js";
import { registerPluginStorageOps } from "./storage-ops.js";
import { STORAGE_READ_OPS, STORAGE_WRITE_OPS, storageReadOf } from "./storage-read-notes.js";

const PLUGIN_ID = "11111111-1111-4111-8111-111111111111";

function plugin(): LoadedPlugin {
  return {
    pluginId: PLUGIN_ID,
    slug: "read-probe",
    version: "1.0.0",
    tier: 2,
    provenance: "runtime-authored",
    pluginActorId: "22222222-2222-4222-8222-222222222222",
    externalApproval: {
      artifactDigest: "d".repeat(64),
      grantIds: ["1"],
      capabilities: [],
      systemActorId: "00000000-0000-0000-0000-00000000ffff",
      cmsOperations: null,
    },
    definition: {
      slug: "read-probe",
      version: "1.0.0",
      tier: 2,
      manifestFormat: 2,
      // Epic #1893 — its own tables need no grant; visitor tables are read
      // in the admin like every other (no public read on a render).
      tables: {
        categories: {
          description: "Categories.",
          columns: { name: "string" },
          direction: { adminOnly: { draft: true } },
        },
      },
      operations: {},
    } as unknown as PluginDefinition,
  };
}

const storageOp = (name: string) =>
  name.startsWith("plugin_storage.") || name.startsWith("plugin_public_storage.");

describe("review of #1927 — plugin storage reads in a build's render calls", () => {
  it("classifies every plugin storage operation as a read or a write, and only those", () => {
    const registry = new OperationRegistry();
    registerPluginStorageOps(registry);
    const registered = registry.names().filter(storageOp).sort();
    expect(registered.length).toBeGreaterThan(0);
    for (const name of registered)
      expect({
        name,
        classified: STORAGE_READ_OPS.has(name) !== STORAGE_WRITE_OPS.has(name),
      }).toEqual({ name, classified: true });
    expect([...STORAGE_READ_OPS, ...STORAGE_WRITE_OPS].sort()).toEqual(registered);
  });

  it("names the table each read reads, a public one as public:<table>", () => {
    for (const op of STORAGE_READ_OPS)
      expect(storageReadOf(op, { table: "t" })).toBe(
        op.startsWith("plugin_public_storage.") ? "public:t" : "t",
      );
    for (const op of STORAGE_WRITE_OPS) expect(storageReadOf(op, { table: "t" })).toBeNull();
  });

  it("notes the table of every read method a render call makes, the bulk reads included", async () => {
    type Bulk = {
      readAll: (t: string) => Promise<unknown>;
      readByKeys: (t: string, c: string, v: string[]) => Promise<unknown>;
      distinct: (t: string, c: string) => Promise<unknown>;
    };
    const calls: [string, (ctx: PluginContextTier1) => Promise<unknown>, string][] = [
      [
        "list",
        (ctx) => (ctx.adminQuery as NonNullable<typeof ctx.adminQuery>).list("categories", {}),
        "categories",
      ],
      ["readAll", (ctx) => (ctx.adminQuery as unknown as Bulk).readAll("categories"), "categories"],
      [
        "readByKeys",
        (ctx) => (ctx.adminQuery as unknown as Bulk).readByKeys("categories", "id", [PLUGIN_ID]),
        "categories",
      ],
      [
        "distinct",
        (ctx) => (ctx.adminQuery as unknown as Bulk).distinct("categories", "name"),
        "categories",
      ],
    ];
    for (const [method, call, table] of calls) {
      const reads = new PluginRenderReads();
      const invocation: PluginInvocation = {
        origin: "render",
        actorId: "00000000-0000-0000-0000-00000000ffff",
      };
      trackInvocationReads(invocation, reads);
      const infra = {
        adapter: { hasAdminDatabase: true } as never,
        registry: new OperationRegistry(),
      } satisfies PluginHostInfra;
      const ctx = (await makePluginContext({
        plugin: plugin(),
        infra,
        invocation,
      })) as PluginContextTier1;
      // The call fails on this database-less fixture, after the note.
      await call(ctx).catch(() => undefined);
      expect({ method, tables: reads.toJSON()[PLUGIN_ID]?.tables ?? [] }).toEqual({
        method,
        tables: [table],
      });
    }
  });
});
