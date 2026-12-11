// SPDX-License-Identifier: MPL-2.0

/**
 * #1970 — a list-resolve call answers the units it was asked about: a call
 * about one kind of unit only addresses of that kind in its part of the
 * scope, the call about the rest no address of a kind asked apart.
 */

import { describe, expect, it } from "bun:test";
import type { ListResolveScope } from "@caelo-cms/plugin-sdk";
import { answeredOutsideCall, listResolveCalls } from "./list-resolve.js";

const PAGE = "19700000-0000-4000-8000-0000000000a1";
const OTHER = "19700000-0000-4000-8000-0000000000a2";
const CONTENT = "19700000-0000-4000-8000-0000000000c1";
const source = {
  name: "switch",
  label: "Switch",
  fields: [],
  entries: [{ id: "e1", values: {} }],
} as unknown as NonNullable<ListResolveScope["sources"]>[number];
const answer = (values: string[], hidden: string[] = []) => ({
  de: { values: Object.fromEntries(values.map((a) => [a, "x"])), hidden },
});
const scope: ListResolveScope = {
  listIds: ["list-1"],
  contentInstanceIds: [CONTENT],
  pageIds: [PAGE],
  sources: [source],
};
const plugin = (units: object) =>
  ({ definition: { renderOwnRows: { listResolve: { units } } } }) as never;

describe("#1970 — what a list-resolve call may answer", () => {
  const calls = listResolveCalls(plugin({ source: {}, page: {} }), scope);
  const main = calls.find((c) => c.unit === undefined);
  const pages = calls.find((c) => c.unit === "page");
  const sources = calls.find((c) => c.unit === "source");
  const apart = new Set(calls.flatMap((c) => (c.unit ? [c.unit] : [])));

  it("splits the scope by the kinds the declaration names", () => {
    expect(calls.map((c) => c.unit ?? "rest")).toEqual(["rest", "source", "page"]);
    expect(main?.scope).toEqual({
      listIds: ["list-1"],
      contentInstanceIds: [CONTENT],
      pageIds: [],
    });
  });

  it("lets a unit call answer its own units only, values and hidden entries alike", () => {
    if (!pages || !sources || !main) throw new Error("calls");
    expect(answeredOutsideCall(answer([`page/${PAGE}/props/a`]), pages, apart)).toBeNull();
    expect(answeredOutsideCall(answer([`page/${OTHER}/props/a`]), pages, apart)).toContain(
      "which its call about page units does not name",
    );
    expect(answeredOutsideCall(answer([], [`list/list-1/item/i/label`]), pages, apart)).toContain(
      `"list/list-1/item/i/label"`,
    );
    expect(answeredOutsideCall(answer(["source/switch/item/e1/label"]), sources, apart)).toBeNull();
    expect(
      answeredOutsideCall(answer(["source/other/item/e1/label"]), sources, apart),
    ).not.toBeNull();
    // No list address at all is none of a unit call's.
    expect(answeredOutsideCall(answer(["elsewhere"]), sources, apart)).not.toBeNull();
  });

  it("refuses a declared kind from the call about the rest even when no call of that kind was made", () => {
    // A batch whose own pages were all kept: no page call this time.
    const kept = listResolveCalls(plugin({ page: {} }), {
      listIds: ["list-1"],
      contentInstanceIds: [],
      pageIds: [],
    });
    expect(kept.map((c) => c.unit ?? "rest")).toEqual(["rest"]);
    const declared = new Set(["page"] as const);
    expect(
      answeredOutsideCall(answer([`page/${PAGE}/props/a`]), kept[0] as never, declared),
    ).toContain("page units are asked in calls of their own");
  });

  it("lets the call about the rest answer anything but the kinds asked apart", () => {
    if (!main) throw new Error("calls");
    expect(
      answeredOutsideCall(
        answer([`list/list-1/item/i/label`, `instance/${CONTENT}/f/item/i/label`]),
        main,
        apart,
      ),
    ).toBeNull();
    expect(answeredOutsideCall(answer([], [`page/${PAGE}/props/a`]), main, apart)).toContain(
      "page units are asked in calls of their own",
    );
    expect(answeredOutsideCall(answer(["source/switch/item/e1/label"]), main, apart)).toContain(
      "source units are asked in calls of their own",
    );
  });
});
