// SPDX-License-Identifier: MPL-2.0

/**
 * #847 — `submit` accepts only whole-star scores 1..5. A fractional score
 * used to pass the range check and skew every aggregate.
 *
 * #1333 / epic #1893 — a visitor only adds a vote (page, visitor id, score)
 * to the outside twin of the collect table; nothing else is visitor-written.
 */

import { describe, expect, it } from "bun:test";
import { refusePublicCall, runDeclaredPublicOperation } from "@caelo-cms/plugin-host";
import {
  indexCheckedQuery,
  type PluginContextTier1,
  type PublicOperationDef,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

const PAGE = "11111111-1111-4111-8111-111111111111";

/**
 * #1340 — a visitor call as the host makes it: the declared input schema
 * first, then the operation's declaration (core code; no plugin handler).
 */
async function asVisitor(
  def: { publicOperations?: ReadonlyArray<PublicOperationDef> },
  name: string,
  ctx: PluginContextTier1,
  args: unknown,
): Promise<unknown> {
  const op = publicOperationOf(def.publicOperations, name);
  if (!op) throw new Error(`${name} missing`);
  const checked = refusePublicCall(op, { enforced: false, proofVerified: false }, args);
  if (!checked.ok) throw new Error(`${checked.error.kind}: ${checked.error.message}`);
  return runDeclaredPublicOperation(op, ctx, checked.args, undefined, undefined, plugin.tables);
}

function harness(visitorId: string | null = null) {
  const inserted: Record<string, unknown>[] = [];
  const ctx = {
    invocation: { origin: "visitor", actorId: "v" },
    visitor: { id: visitorId },
    captcha: { requireProof: async () => true },
    // The gateway's handle on the outside twin: insert only.
    query: indexCheckedQuery(plugin, "tables", {
      list: async () => {
        throw new Error("submit must not read: votes are collected, never read outside");
      },
      update: async () => {
        throw new Error("submit must not update a vote");
      },
      delete: async () => {
        throw new Error("submit must not delete a vote");
      },
      insert: async (_t: string, row: Record<string, unknown>) => {
        inserted.push(row);
        return { id: "r1" };
      },
    }),
  } as unknown as PluginContextTier1;
  return { ctx, inserted };
}

const submit = (ctx: PluginContextTier1, args: unknown) => asVisitor(plugin, "submit", ctx, args);

describe("ratings submit", () => {
  for (const score of [4.5, 1.0001, 0, 6, Number.NaN, "5"]) {
    it(`rejects score ${String(score)}`, async () => {
      const h = harness();
      await expect(submit(h.ctx, { pageId: PAGE, score })).rejects.toThrow(
        /InvalidInput: [\s\S]*score/,
      );
      expect(h.inserted).toHaveLength(0);
    });
  }

  for (const pageId of ["", "   ", "page-1", "../x"]) {
    it(`rejects page ${JSON.stringify(pageId)}`, async () => {
      const h = harness();
      await expect(submit(h.ctx, { pageId, score: 4 })).rejects.toThrow(
        /InvalidInput: [\s\S]*pageId/,
      );
      expect(h.inserted).toHaveLength(0);
    });
  }

  it("adds a vote with the consented visitor's id, and only adds", async () => {
    const h = harness("vis-1");
    expect(await submit(h.ctx, { pageId: PAGE, score: 4 })).toEqual({ recorded: true, id: "r1" });
    expect(h.inserted).toEqual([{ page_id: PAGE, visitor_id: "vis-1", score: 4 }]);
  });

  it("adds an anonymous vote without consent", async () => {
    const h = harness(null);
    await submit(h.ctx, { pageId: PAGE, score: 2 });
    expect(h.inserted).toEqual([{ page_id: PAGE, visitor_id: null, score: 2 }]);
  });

  it("refuses anything but page and score", () => {
    const input = plugin.publicOperations?.find((o) => o.name === "submit")?.input;
    expect(input?.safeParse({ pageId: PAGE, score: 3, visitorId: "x" }).success).toBe(false);
    expect(plugin.publicOperations?.map((o) => o.name)).toEqual(["submit"]);
    expect(plugin.publicOperations?.[0]?.captcha).not.toBe("none");
  });
});
