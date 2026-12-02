// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the admin's operation hooks: the registry refuses a second
 * owner of a name, the runner records a failed hook under the plugin with
 * the hook's own words and never throws, and the baked-data hook names what
 * did not happen.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { PluginBakedData } from "@caelo-cms/plugin-sdk";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { markBakedPagesStale } from "./baked-data-operation-hook.js";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import {
  type OperationSuccessEvent,
  operationHookNames,
  registerOperationHook,
  runOperationHooks,
  unregisterOperationHook,
} from "./operation-hooks.js";

const PAGE = "11111111-2222-4333-8444-555555555555";
const ACTOR = "00000000-0000-4000-8000-000000000001";

/** An adapter that records each statement's parameters and answers one error row. */
function fakeInfra(registered: readonly string[] = []) {
  const params: unknown[][] = [];
  const dialect = new PgDialect();
  const infra = {
    adapter: {
      holdsTransaction: () => false,
      withAdminTransaction: async (
        _ctx: unknown,
        fn: (tx: { execute: (q: SQL) => Promise<unknown> }) => Promise<unknown>,
      ) =>
        fn({
          execute: async (q: SQL) => {
            params.push(dialect.sqlToQuery(q).params);
            return [{ id: "e-1", occurrences: 1, reported: false, claimed: false }];
          },
        }),
    },
    registry: {
      has: (name: string) => registered.includes(name),
      // A name it holds still resolves to no definition: the Query API's
      // refusal then shows that the hook asked it.
      lookup: (name: string) => ({
        ok: false,
        error: { kind: "OperationNotFound", operation: name },
      }),
    },
  } as unknown as PluginHostInfra;
  return { infra, params };
}

function event(
  infra: PluginHostInfra,
  bakedData?: PluginBakedData,
  result: unknown = { pageId: PAGE },
): OperationSuccessEvent {
  const plugin = {
    pluginId: "22222222-2222-4333-8444-555555555555",
    slug: "comments",
    definition: { bakedData },
  } as unknown as LoadedPlugin;
  return {
    plugin,
    operation: "moderate",
    args: {},
    result,
    infra,
    systemActorId: ACTOR,
    invocation: { origin: "owner-panel", actorId: ACTOR },
  };
}

const BAKED: PluginBakedData = {
  description: "Approved comments.",
  triggers: [{ operation: "moderate", pageIds: { from: "result", key: "pageId" } }],
};

afterEach(() => {
  for (const name of operationHookNames()) unregisterOperationHook(name);
});

describe("operation hook registry", () => {
  it("registers the same function twice without complaint", () => {
    registerOperationHook("bake", markBakedPagesStale);
    registerOperationHook("bake", markBakedPagesStale);
    expect(operationHookNames()).toEqual(["bake"]);
  });

  it("refuses another function under a taken name", () => {
    registerOperationHook("bake", markBakedPagesStale);
    expect(() => registerOperationHook("bake", async () => {})).toThrow(
      'operation hook "bake" is registered already',
    );
  });
});

describe("runOperationHooks", () => {
  it("runs every hook in order and records a failure under the plugin", async () => {
    const order: string[] = [];
    registerOperationHook("a", async () => {
      order.push("a");
      throw new Error("pages not queued: try again");
    });
    registerOperationHook("b", async () => {
      order.push("b");
    });
    const { infra, params } = fakeInfra();
    const failures = await runOperationHooks(event(infra));
    expect(order).toEqual(["a", "b"]);
    expect(failures.map((f) => f.hook)).toEqual(["a"]);
    const recorded = params.flat();
    expect(recorded).toContain("comments");
    expect(recorded).toContain("operation");
    expect(recorded).toContain("pages not queued: try again");
  });

  it("does not throw when the failure cannot be recorded either", async () => {
    registerOperationHook("a", async () => {
      throw new Error("first");
    });
    const infra = {
      adapter: {
        holdsTransaction: () => false,
        withAdminTransaction: async () => {
          throw new Error("database gone");
        },
      },
    } as unknown as PluginHostInfra;
    expect((await runOperationHooks(event(infra))).map((f) => f.hook)).toEqual(["a"]);
  });
});

describe("the baked-data hook", () => {
  it("does nothing for an operation that names no page", async () => {
    const { infra } = fakeInfra();
    await markBakedPagesStale(event(infra));
    await markBakedPagesStale(event(infra, BAKED, { pageId: "not-a-page" }));
  });

  it("says the pages wait for the next Stage when the admin has no mark op", async () => {
    const { infra } = fakeInfra();
    await expect(markBakedPagesStale(event(infra, BAKED))).rejects.toThrow(
      '"moderate" succeeded, but its pages were not queued for a plugin-data build: the admin registers no plugin_data.mark_pages operation. They get the new data with the next Stage and Publish live.',
    );
  });

  it("reaches the mark op through the Query API when one is registered", async () => {
    const { infra } = fakeInfra(["plugin_data.mark_pages"]);
    await expect(markBakedPagesStale(event(infra, BAKED))).rejects.toThrow(
      'not queued for a plugin-data build: {"kind":"OperationNotFound"',
    );
  });
});
