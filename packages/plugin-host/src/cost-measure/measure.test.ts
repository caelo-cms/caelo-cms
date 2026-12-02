// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — the measurement before activation, on generated
 * sites of 50 and 5,000 pages:
 *
 * - a handler that reads its rows by the keys of its call passes, and its
 *   cost per page is what the approval card shows;
 * - adversarial: a handler whose cost per page grows with the site (it
 *   reads its whole table on every call) is refused with the handler, what
 *   grew and the next step; a handler asking for everything is refused; a
 *   handler that reads core content is refused with the next step;
 * - the same measurement for a runtime-installed plugin, run in the Deno
 *   sandbox (one plugin model): the growing handler is refused there too.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedArgs,
  definePlugin,
  manifestFromDefinition,
  type PluginAdminQuery,
  type PluginManifest,
} from "@caelo-cms/plugin-sdk";
import { runSandbox } from "../sandbox-runtime.js";
import { describeCost, measureFeedCost, type OperationRunner } from "./measure.js";

type Ctx = { adminQuery: PluginAdminQuery; cms: { call(op: string): Promise<unknown> } };

/** A stage-feed plugin whose handler is `feed`. */
function feedPlugin(slug: string, feed: (ctx: Ctx, args: ContentFeedArgs) => Promise<unknown>) {
  return definePlugin({
    slug,
    version: "0.1.0",
    tier: 1,
    schema: {},
    adminSchema: { page_index: { page_id: "text", title: "text" } },
    indexes: { adminSchema: { page_index: [["page_id"]] } },
    requestedCapabilities: ["cms_admin_schema", "page_output"],
    contentFeed: {
      operation: "feed",
      subscriptions: [
        {
          name: "pages",
          feed: "stage",
          items: "pages",
          details: ["output"],
          ownRows: [{ table: "page_index", key: "page_id" }],
        },
      ],
    },
    operations: { feed: (ctx, args) => feed(ctx as Ctx, args as ContentFeedArgs) },
  });
}

/** Index each page of the call: its title, keyed by its id. */
const indexRows = (args: ContentFeedArgs) => ({
  rows: {
    page_index: {
      upsert: args.pages.map((p) => ({
        key: { page_id: p.pageId },
        values: { title: p.output?.title ?? "" },
      })),
    },
  },
});

const inProcess =
  (def: ReturnType<typeof definePlugin>): OperationRunner =>
  async (op, ctx, args) =>
    (def.operations[op] as (c: unknown, a: unknown) => Promise<unknown>)(ctx, args);

describe("#1843 — the measurement before activation", () => {
  it("passes a handler that reads its rows by the keys of its call, and says what it reads per page", async () => {
    const def = feedPlugin("cost-keyed", async (ctx, args) => {
      if (args.pages.length > 0)
        await ctx.adminQuery.readByKeys(
          "page_index",
          "page_id",
          args.pages.map((p) => p.pageId),
        );
      return indexRows(args);
    });
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toBeNull();
    const [h] = m.handlers;
    expect(h?.handler).toBe("feed (pages)");
    // One read per chunk, one row per page: the same per page at both sizes.
    expect(h?.small.rows).toBe(50);
    expect(h?.large.rows).toBe(5_000);
    expect(h?.large.calls).toBeLessThanOrEqual(h?.small.calls ? 26 : 0);
    expect(describeCost(m)[0]).toContain("does not grow with the site");
  });

  it("refuses a handler whose cost per page grows with the site, naming it, what grew and the next step", async () => {
    const def = feedPlugin("cost-grows", async (ctx, args) => {
      // Fetch inside the loop: the whole table on every call.
      await ctx.adminQuery.readAll("page_index");
      return indexRows(args);
    });
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toContain(
      "cost-grows: the cost per page of feed (pages) grows with the site",
    );
    expect(m.refusal).toContain("rows read per page rose from");
    expect(m.refusal).toContain("readAll page_index");
    expect(m.refusal).toContain("read rows by the keys of the call's pages");
    expect(describeCost(m)[0]).toContain("cannot be activated");
  });

  it("refuses a handler that asks for everything", async () => {
    const def = feedPlugin("cost-everything", async (_ctx, args) =>
      args.more || args.final
        ? undefined
        : {
            needs: {
              pages: Array.from(
                { length: 201 },
                (_, i) => `00000000-0000-4000-8001-${i.toString(16).padStart(12, "0")}`,
              ),
            },
          },
    );
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toContain("asked for 201 other pages in one answer; at most 200");
  });

  it("refuses a handler that reads core content, with the next step", async () => {
    const def = feedPlugin("cost-core", async (ctx) => {
      await ctx.cms.call("pages.list");
      return undefined;
    });
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toContain(
      'ctx.cms.call("pages.list"): a content-feed handler reads no core content',
    );
    expect(m.refusal).toContain("needs");
  });

  it("measures a runtime-installed plugin in the sandbox the same way", async () => {
    const manifest = {
      ...manifestFromDefinition(feedPlugin("cost-sandboxed", async () => undefined)),
      tier: 2,
    } as PluginManifest;
    const source = `export default { slug: "cost-sandboxed", version: "0.1.0", tier: 2, operations: {
      feed: async (ctx, args) => {
        await ctx.adminQuery.readAll("page_index");
        return { rows: { page_index: { upsert: args.pages.map((p) => ({ key: { page_id: p.pageId }, values: { title: "t" } })) } } };
      },
    } };`;
    const run: OperationRunner = (operation, ctx, args) =>
      runSandbox({
        source,
        manifest,
        operation,
        args,
        context: ctx as never,
        authorize: async () => {},
        kind: "rebuild",
      });
    const m = await measureFeedCost(manifest, run);
    expect(m.refusal).toContain(
      "cost-sandboxed: the cost per page of feed (pages) grows with the site",
    );
  }, 120_000);
});
