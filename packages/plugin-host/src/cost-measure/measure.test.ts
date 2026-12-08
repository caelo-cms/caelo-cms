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
 *
 * #1845 — a production feed call's context (origin `feed`, its feed named,
 * the handles its grants give, outside handles as counted stubs); a handler
 * asking for every page again on every Stage is refused; the memory and
 * the time a measurement takes are bounded, and a full sandbox pool or the
 * time bound leaves the plugin unfinished (try again), never refused.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedArgs,
  type ContentFeedDraftArgs,
  definePlugin,
  manifestFromDefinition,
  type PluginAdminQuery,
  type PluginManifest,
} from "@caelo-cms/plugin-sdk";
import { runSandbox } from "../sandbox-runtime.js";
import { describeCost, measureFeedCost, type OperationRunner } from "./measure.js";
import { MEMORY_STORE_BYTES } from "./memory-store.js";

type Ctx = {
  adminQuery: PluginAdminQuery;
  cms: { call(op: string): Promise<unknown> };
  invocation: { origin: string; feed?: string; stageRunId?: string };
  ai?: { complete(opts: unknown): Promise<{ text: string }> };
};

/** A stage-feed plugin whose handler is `feed`. */
function feedPlugin(
  slug: string,
  feed: (ctx: Ctx, args: ContentFeedArgs) => Promise<unknown>,
  extra: readonly ("cms_admin" | "ai_provider")[] = [],
  chrome: "pages" | "items" = "pages",
) {
  return definePlugin({
    slug,
    version: "0.1.0",
    tier: 1,
    manifestFormat: 2,
    tables: {
      page_index: {
        description: "page index.",
        columns: { page_id: "text", title: "text" },
        direction: { adminOnly: { draft: true } },
        indexes: [["page_id"]],
      },
    },
    requestedCapabilities: ["page_output", ...extra],
    contentFeed: {
      operation: "feed",
      subscriptions: [
        {
          name: "pages",
          feed: "stage",
          items: "pages",
          details: ["output"],
          ownRows: [{ table: "page_index", key: "page_id" }],
          chrome,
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

  it("measures chrome changes too (review of #1952): a handler that reads its whole table on one is refused", async () => {
    const seen = { changes: 0, parts: 0 };
    const handler = async (ctx: Ctx, args: ContentFeedArgs) => {
      seen.changes += args.chromeChanges.length;
      seen.parts = Math.max(seen.parts, Object.keys(args.chrome).length);
      if (args.chromeChanges.length > 0) await ctx.adminQuery.readAll("page_index");
      else if (args.pages.length > 0)
        await ctx.adminQuery.readByKeys(
          "page_index",
          "page_id",
          args.pages.map((p) => p.pageId),
        );
      return indexRows(args);
    };
    const items = feedPlugin("cost-chrome", handler, [], "items");
    const m = await measureFeedCost(manifestFromDefinition(items), inProcess(items));
    expect(m.refusal).toContain(
      "cost-chrome: the cost per page of feed (pages) grows with the site",
    );
    // Every page of both sites came as a chrome change, each call with the
    // parts its pages name only: its pages' breadcrumbs and the footer.
    expect(seen.changes).toBe(5_050);
    expect(seen.parts).toBeLessThanOrEqual(201);
    // With whole pages (`chrome: "pages"`) a chrome change is a page change.
    const pages = feedPlugin("cost-chrome-pages", handler);
    const p = await measureFeedCost(manifestFromDefinition(pages), inProcess(pages));
    expect(p.refusal).toBeNull();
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
    const def = feedPlugin(
      "cost-core",
      async (ctx) => {
        await ctx.cms.call("pages.list");
        return undefined;
      },
      ["cms_admin"],
    );
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toContain(
      'ctx.cms.call("pages.list"): a content-feed handler reads no core content',
    );
    expect(m.refusal).toContain("needs");
  });

  it("#1845: calls the handler as production does, and counts what reaches outside instead of refusing it", async () => {
    const seen = new Set<string>();
    const def = feedPlugin(
      "cost-production",
      async (ctx, args) => {
        seen.add(
          `${ctx.invocation.origin}/${ctx.invocation.feed}/${args.runId === null ? "pass" : "stage"}`,
        );
        // A handler may use the AI it is granted (a stub answers here).
        if (args.pages.length > 0) await ctx.ai?.complete({ system: "s", messages: [] });
        return indexRows(args);
      },
      ["ai_provider"],
    );
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toBeNull();
    expect(m.unfinished).toBeNull();
    // A full pass, then an ordinary Stage, both as feed calls of the stage feed.
    expect([...seen].sort()).toEqual(["feed/stage/pass", "feed/stage/stage"]);
    // One AI call per chunk counts as a call: 50 pages in one chunk.
    expect(m.handlers[0]?.small.calls).toBe(1);
  });

  it("#1845: refuses a handler that asks for every page again on an ordinary Stage", async () => {
    const def = feedPlugin("cost-passes", async (_ctx, args) => ({
      ...indexRows(args),
      // Asked on every call: every Stage would re-read the whole site.
      requestFullPass: true as const,
    }));
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.handlers[0]?.grew?.what).toBe("full passes asked for");
    expect(m.refusal).toContain("asks for every page again (requestFullPass)");
    expect(m.refusal).toContain("keep a digest of those inputs");
    expect(describeCost(m)[1]).toContain("asks for every page again on every Stage");
  });

  it("#1845: stops a handler whose rows outgrow the memory bound, and refuses it", async () => {
    const big = "x".repeat(64 * 1024);
    const def = feedPlugin("cost-memory", async (ctx, args) => {
      // 64 KB per page: 320 MB on the large site, in the admin's memory.
      if (args.pages.length > 0)
        await ctx.adminQuery.insertMany(
          "page_index",
          args.pages.map((p) => ({ page_id: p.pageId, title: big })),
        );
      return undefined;
    });
    const m = await measureFeedCost(manifestFromDefinition(def), inProcess(def));
    expect(m.refusal).toContain(
      `passed ${MEMORY_STORE_BYTES / 1024 / 1024} MB on a generated site`,
    );
    expect(m.refusal).toContain("keep per page only what");
  });

  it("#1845: a full sandbox pool or the time bound leaves it unfinished (try again), never refused", async () => {
    const def = feedPlugin("cost-busy", async (_ctx, args) => indexRows(args));
    const busy: OperationRunner = async () => {
      throw new Error(
        "SandboxBusy: all 2 background sandbox slots stayed taken for 30 s; retry once another plugin call has finished",
      );
    };
    const m = await measureFeedCost(manifestFromDefinition(def), busy);
    expect(m.refusal).toBeNull();
    expect(m.unfinished).toContain("this is no fault of the plugin");
    expect(describeCost(m)[0]).toContain("Not measured yet");
    const slow = await measureFeedCost(manifestFromDefinition(def), inProcess(def), {
      timeMs: -1,
    });
    expect(slow.refusal).toBeNull();
    expect(slow.unfinished).toContain("took longer than");
  });

  it("#1845: runs the draft feed's needs round as production does, and refuses what production refuses", async () => {
    /** A draft plugin whose instance changes name their modules in `needs`. */
    const draftPlugin = (slug: string, answer: (args: ContentFeedDraftArgs) => unknown) =>
      definePlugin({
        slug,
        version: "0.1.0",
        tier: 1,
        manifestFormat: 2,
        tables: {
          verdicts: {
            description: "verdicts.",
            columns: { module_id: "uuid", hosts: "int" },
            direction: { adminOnly: { draft: true } },
            indexes: [["module_id"]],
          },
        },
        requestedCapabilities: ["cms_admin", "change_journal"],
        contentFeed: {
          operation: "feed",
          subscriptions: [
            {
              name: "modules",
              feed: "draft",
              items: "modules",
              lines: "all",
              ownRows: [{ table: "verdicts", key: "module_id" }],
            },
            { name: "shared_content", feed: "draft", items: "sharedContent", lines: "all" },
          ],
        },
        operations: { feed: async (_ctx, args) => answer(args as ContentFeedDraftArgs) },
      });
    const namesModules = (args: ContentFeedDraftArgs) =>
      args.sharedContent.length > 0
        ? { needs: { modules: args.sharedContent.map((i) => i.content?.moduleId ?? i.id) } }
        : undefined;

    const answered: { id: string; reason: string; hasContent: boolean }[] = [];
    const ok = draftPlugin("cost-needs", (args) => {
      for (const m of args.more?.modules ?? [])
        answered.push({ id: m.id, reason: m.reason, hasContent: m.content !== null });
      return args.more ? undefined : namesModules(args);
    });
    const m = await measureFeedCost(manifestFromDefinition(ok), inProcess(ok));
    expect(m.refusal).toBeNull();
    // The modules it named came back in `more`, with their content.
    expect(answered.length).toBeGreaterThan(0);
    expect(answered.every((a) => a.reason === "needed" && a.hasContent)).toBe(true);

    const twice = draftPlugin("cost-needs-twice", namesModules);
    // Asks again in its `more` call: refused, as the draft feed refuses it.
    const twiceAgain = draftPlugin("cost-needs-twice", (args) =>
      args.more ? { needs: { modules: args.more.modules.map((x) => x.id) } } : namesModules(args),
    );
    expect(
      (await measureFeedCost(manifestFromDefinition(twice), inProcess(twice))).refusal,
    ).toBeNull();
    expect(
      (await measureFeedCost(manifestFromDefinition(twiceAgain), inProcess(twiceAgain))).refusal,
    ).toContain("asked for more twice in one batch");

    const foreign = draftPlugin("cost-needs-lists", (args) =>
      args.sharedContent.length > 0 && !args.more
        ? { needs: { lists: ["00000000-0000-4000-8000-000000000001"] } }
        : undefined,
    );
    expect(
      (await measureFeedCost(manifestFromDefinition(foreign), inProcess(foreign))).refusal,
    ).toContain("named lists in needs, which it does not subscribe to");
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
