// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the admin's operation hooks: the registry refuses a second
 * owner of a name, and the runner records a failed hook under the plugin
 * with the hook's own words and never throws.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import {
  type OperationSuccessEvent,
  operationHookNames,
  registerOperationHook,
  runOperationHooks,
  unregisterOperationHook,
} from "./operation-hooks.js";

const ACTOR = "00000000-0000-4000-8000-000000000001";

/** An adapter that records each statement's parameters and answers one error row. */
function fakeInfra() {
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
  } as unknown as PluginHostInfra;
  return { infra, params };
}

function event(infra: PluginHostInfra): OperationSuccessEvent {
  const plugin = {
    pluginId: "22222222-2222-4333-8444-555555555555",
    slug: "comments",
    definition: {},
  } as unknown as LoadedPlugin;
  return {
    plugin,
    operation: "moderate",
    args: {},
    result: {},
    infra,
    systemActorId: ACTOR,
    invocation: { origin: "owner-panel", actorId: ACTOR },
  };
}

/** A hook that does nothing, registered under one name twice. */
const quiet = async (): Promise<void> => {};

afterEach(() => {
  for (const name of operationHookNames()) unregisterOperationHook(name);
});

describe("operation hook registry", () => {
  it("registers the same function twice without complaint", () => {
    registerOperationHook("mail", quiet);
    registerOperationHook("mail", quiet);
    expect(operationHookNames()).toEqual(["mail"]);
  });

  it("refuses another function under a taken name", () => {
    registerOperationHook("mail", quiet);
    expect(() => registerOperationHook("mail", async () => {})).toThrow(
      'operation hook "mail" is registered already',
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
