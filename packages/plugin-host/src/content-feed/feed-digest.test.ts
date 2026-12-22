// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what shapes a feed subscriber's view of every page: its version,
 * its feed declaration, and its settings per module, content block and
 * page type, with or without a global configuration. A changed module
 * setting changes the digest, so the plugin's full pass delivers every
 * page again.
 */

import { describe, expect, it } from "bun:test";
import type { PluginConfigReader } from "@caelo-cms/plugin-sdk";
import type { LoadedPlugin } from "../dispatch.js";
import { feedDigestOf } from "./subscribers.js";

const entityOnly = {
  definition: {
    version: "1.0.0",
    entityConfig: {
      module: { mode: { type: "enum", options: ["full", "never"], default: "full" } },
    },
  },
} as unknown as LoadedPlugin;

/** A reader whose module m1 has `mode`; it has no global configuration to read. */
const reader = (mode: string): PluginConfigReader => ({
  get: async () => {
    throw new Error("the plugin declares no global configuration");
  },
  entity: async () => ({ mode }),
  entities: async (_kind, ids) => new Map(ids.map((id) => [id, { mode }] as const)),
  configured: async () => ["m1"],
});

describe("the feed digest", () => {
  it("counts module settings of a plugin without a global configuration", async () => {
    const full = await feedDigestOf(entityOnly, reader("full"));
    const never = await feedDigestOf(entityOnly, reader("never"));
    expect(full).not.toBe(never);
    expect(await feedDigestOf(entityOnly, reader("full"))).toBe(full);
  });

  it("a plugin without any configuration is digested by its version alone", async () => {
    const bare = { definition: { version: "2.0.0" } } as unknown as LoadedPlugin;
    expect(await feedDigestOf(bare, null)).toBe(await feedDigestOf(bare, null));
    expect(await feedDigestOf(bare, null)).not.toBe(
      await feedDigestOf({ definition: { version: "2.0.1" } } as unknown as LoadedPlugin, null),
    );
  });

  it("moves with the plugin's subscriptions", async () => {
    const sub = (details: string[]) =>
      ({
        definition: {
          version: "1.0.0",
          contentFeed: {
            operation: "feed",
            subscriptions: [{ name: "pages", feed: "stage", items: "pages", details }],
          },
        },
      }) as unknown as LoadedPlugin;
    expect(await feedDigestOf(sub(["output"]), null)).not.toBe(
      await feedDigestOf(sub(["output", "settings"]), null),
    );
  });
});
