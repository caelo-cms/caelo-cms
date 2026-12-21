// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { diffLines, type LineDiff } from "./line-diff.js";

/** The new text rebuilt from a diff's hunks and the old text. */
function apply(before: string, diff: LineDiff): string {
  if (diff.kind === "same") return before;
  if (diff.kind === "too_large") throw new Error("too large");
  const old = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const out: string[] = [];
  let at = 1;
  for (const hunk of diff.hunks) {
    while (at < hunk.oldStart) out.push(old[at++ - 1] ?? "");
    for (const line of hunk.lines) {
      if (line.kind === "ctx") {
        expect(line.text).toBe(old[at - 1] ?? "");
        out.push(line.text);
        at++;
      } else if (line.kind === "del") {
        expect(line.text).toBe(old[at - 1] ?? "");
        at++;
      } else out.push(line.text);
    }
  }
  while (at <= old.length) out.push(old[at++ - 1] ?? "");
  return out.join("\n");
}

/** The length of the longest common subsequence, by the textbook table. */
function lcs(a: string[], b: string[]): number {
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      t[i]![j] =
        a[i - 1] === b[j - 1] ? t[i - 1]![j - 1]! + 1 : Math.max(t[i - 1]![j]!, t[i]![j - 1]!);
  return t[a.length]![b.length]!;
}

const lines = (n: number, prefix = "line") =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

describe("diffLines", () => {
  it("reports two equal texts as the same", () => {
    expect(diffLines("a\nb\n", "a\nb\n")).toEqual({ kind: "same" });
    expect(diffLines("a\nb", "a\nb\n")).toEqual({ kind: "same" });
  });

  it("marks one inserted line and nothing after it", () => {
    const before = lines(40).join("\n");
    const after = [...lines(40).slice(0, 10), "inserted", ...lines(40).slice(10)].join("\n");
    const diff = diffLines(before, after);
    expect(diff.kind).toBe("changed");
    if (diff.kind !== "changed") return;
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.hunks).toHaveLength(1);
    const hunk = diff.hunks[0]!;
    // Three lines of context on each side.
    expect(hunk.lines.map((l) => l.kind)).toEqual([
      "ctx",
      "ctx",
      "ctx",
      "add",
      "ctx",
      "ctx",
      "ctx",
    ]);
    expect(hunk.oldStart).toBe(8);
    expect(hunk.newStart).toBe(8);
    expect(hunk.lines[3]).toEqual({ kind: "add", text: "inserted", oldNo: null, newNo: 11 });
    expect(apply(before, diff)).toBe(after);
  });

  it("joins changes closer than two contexts into one hunk and keeps far ones apart", () => {
    const base = lines(60);
    const near = [...base];
    near[10] = "changed 11";
    near[15] = "changed 16";
    const nearDiff = diffLines(base.join("\n"), near.join("\n"));
    expect(nearDiff.kind === "changed" && nearDiff.hunks.length).toBe(1);
    const far = [...base];
    far[5] = "changed 6";
    far[50] = "changed 51";
    const farDiff = diffLines(base.join("\n"), far.join("\n"));
    expect(farDiff.kind === "changed" && farDiff.hunks.length).toBe(2);
    expect(apply(base.join("\n"), farDiff)).toBe(far.join("\n"));
  });

  it("finds a shortest edit script on random texts", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 200; round++) {
      const alphabet = ["a", "b", "c", "d"];
      const make = () =>
        Array.from(
          { length: Math.floor(random() * 14) },
          () => alphabet[Math.floor(random() * 4)]!,
        );
      const a = make();
      const b = make();
      const diff = diffLines(a.join("\n"), b.join("\n"));
      if (a.join("\n") === b.join("\n")) {
        expect(diff.kind).toBe("same");
        continue;
      }
      expect(diff.kind).toBe("changed");
      if (diff.kind !== "changed") continue;
      expect(apply(a.join("\n"), diff)).toBe(b.join("\n"));
      // Shortest: every line not in a longest common subsequence is an edit.
      const common = lcs(a, b);
      expect(diff.added).toBe(b.length - common);
      expect(diff.removed).toBe(a.length - common);
    }
  });

  it("handles an empty side", () => {
    const added = diffLines("", "x\ny\n");
    expect(added.kind === "changed" && [added.added, added.removed]).toEqual([2, 0]);
    const removed = diffLines("x\ny\n", "");
    expect(removed.kind === "changed" && [removed.added, removed.removed]).toEqual([0, 2]);
  });

  it("does not compute a diff with more edits than allowed", () => {
    const before = lines(3000, "old").join("\n");
    const after = lines(3000, "new").join("\n");
    expect(diffLines(before, after, { maxEdits: 1000 })).toEqual({
      kind: "too_large",
      maxEdits: 1000,
    });
  });
});
