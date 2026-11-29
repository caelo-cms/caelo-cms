// SPDX-License-Identifier: MPL-2.0

/**
 * #1818 — the joins a render can make between the attributes of one start
 * tag, read on the tags alone (template-contexts.ts feeds them from the
 * template; plugin-value-adjacent-sections.test.ts covers that end to end).
 */

import { describe, expect, it } from "bun:test";
import {
  END_ATTRIBUTE_NAME,
  END_FRESH,
  END_SLASH,
  END_TAG_NAME,
  END_UNKNOWN,
  failingJoins,
  type JoinTag,
  START_BARE_NAME,
  START_EQUALS,
  START_FRESH,
  START_GREATER_THAN,
  START_NAME,
} from "./template-attribute-joins.js";

/** Whether every join of `tags` holds; `foreign`: on an SVG or MathML element. */
const attributeJoinsHold = (tags: readonly Omit<JoinTag, "start" | "end">[], foreign = false) =>
  failingJoins(at(tags), { foreign }).length === 0;

/** Give each tag an offset of its own: tag k at `[10k, 10k + 5)`. */
const at = (tags: readonly Omit<JoinTag, "start" | "end">[]): JoinTag[] =>
  tags.map((t, k) => ({ ...t, start: 10 * k, end: 10 * k + 5 }));

const open = (
  partner: number,
  endsBefore: number | null,
  startsAfter: number | null,
): Omit<JoinTag, "start" | "end"> => ({
  kind: "open",
  inverted: false,
  partner,
  endsBefore,
  startsAfter,
});
const close = (
  partner: number,
  endsBefore: number | null,
  startsAfter: number | null,
): Omit<JoinTag, "start" | "end"> => ({
  kind: "close",
  inverted: false,
  partner,
  endsBefore,
  startsAfter,
});

/**
 * `<input{{#r}} a{{/r}}{{#p}}<block p>{{/p}}<after>` — r's open ends the
 * tag name, its block ends with a name, and the close of r touches the
 * open of p.
 */
const pair = (blockP: number, after: number): Omit<JoinTag, "start" | "end">[] => [
  open(1, END_TAG_NAME, START_FRESH),
  close(0, END_ATTRIBUTE_NAME, null),
  open(3, null, blockP),
  close(2, END_FRESH, after),
];

describe("failingJoins (#1818)", () => {
  it("holds when every text after the shared place starts fresh", () => {
    expect(attributeJoinsHold(pair(START_FRESH, START_FRESH))).toBe(true);
  });

  it("fails when a skipped first section lets the tag name run into the second block", () => {
    expect(attributeJoinsHold(pair(START_NAME, START_FRESH))).toBe(false);
    expect(attributeJoinsHold(pair(START_BARE_NAME, START_FRESH))).toBe(false);
  });

  it("fails when both skipped sections let the tag name run into what follows", () => {
    expect(attributeJoinsHold(pair(START_FRESH, START_NAME))).toBe(false);
  });

  it("lets a name without a value meet another, and nothing meet an `=`", () => {
    // `<input {{#r}}checked{{/r}}{{#p}}disabled{{/p}}>`: a join is one more valueless attribute.
    const bare = [
      open(1, END_FRESH, START_BARE_NAME),
      close(0, END_ATTRIBUTE_NAME, null),
      open(3, null, START_BARE_NAME),
      close(2, END_ATTRIBUTE_NAME, START_FRESH),
    ];
    expect(attributeJoinsHold(bare)).toBe(true);
    const named = bare.map((t, k) => (k === 2 ? { ...t, startsAfter: START_NAME } : t));
    expect(attributeJoinsHold(named)).toBe(false);
    const equals = bare.map((t, k) => (k === 3 ? { ...t, startsAfter: START_EQUALS } : t));
    expect(attributeJoinsHold(equals)).toBe(false);
  });

  it("does not count a repeat for an inverted section", () => {
    // `{{^r}}b="1" a{{/r}}`: the block ends with a name and starts with one.
    const once = (inverted: boolean): Omit<JoinTag, "start" | "end">[] => [
      { ...open(1, END_FRESH, START_NAME), inverted },
      { ...close(0, END_ATTRIBUTE_NAME, START_FRESH), inverted },
    ];
    expect(attributeJoinsHold(once(true))).toBe(true);
    expect(attributeJoinsHold(once(false))).toBe(false);
  });

  it("fails on what it cannot read: a value tag beside a run, a partner elsewhere, a partial", () => {
    expect(
      attributeJoinsHold([open(1, END_UNKNOWN, START_FRESH), close(0, END_FRESH, START_FRESH)]),
    ).toBe(false);
    expect(attributeJoinsHold([open(-1, END_FRESH, START_FRESH)])).toBe(false);
    expect(
      attributeJoinsHold([
        {
          kind: "other",
          inverted: false,
          partner: -1,
          endsBefore: END_FRESH,
          startsAfter: START_FRESH,
        },
      ]),
    ).toBe(false);
  });

  it("lets a `/` meet the tag's `>` only on an HTML element, where it closes nothing (#1818 review)", () => {
    // `<foreignObject/{{#r}} a{{/r}}>`: empty, `/>` closes the SVG element.
    const slash = [open(1, END_SLASH, START_FRESH), close(0, END_FRESH, START_GREATER_THAN)];
    expect(attributeJoinsHold(slash, false)).toBe(true);
    // Refused from the `>`, which starts after the close tag: its values stay.
    expect(failingJoins(at(slash), { foreign: true })).toEqual([
      { index: 0, from: 15 },
      { index: 1, from: 15 },
    ]);
    // `<path{{#a}} d="1"{{/a}}>`: no `/` before the `>`.
    const quote = [open(1, END_FRESH, START_FRESH), close(0, END_FRESH, START_GREATER_THAN)];
    expect(attributeJoinsHold(quote, true)).toBe(true);
    // After the tag name the `>` may follow.
    const name = [open(1, END_TAG_NAME, START_FRESH), close(0, END_FRESH, START_GREATER_THAN)];
    expect(attributeJoinsHold(name, true)).toBe(true);
  });
});
