// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the build's verdict store over sorted runs (`check-verdicts.ts`):
 * merging runs keeps every key once and in order; a lookup finds a key in
 * any run; a build writes what it worked out as one run, and a compaction
 * (a full build that left half of what it read unused, or one that read too
 * many runs) replaces the runs it read with one.
 */

import { describe, expect, it } from "bun:test";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { BuildVerdicts, mergeRuns, verdictKey } from "./check-verdicts.js";

/** Sorted keys back to back. */
const runOf = (keys: readonly Buffer[]): Buffer => Buffer.concat([...keys].sort(Buffer.compare));
/** The keys of a run, hex. */
const keysOf = (run: Buffer): string[] => {
  const out: string[] = [];
  for (let at = 0; at < run.length; at += 32) out.push(run.subarray(at, at + 32).toString("hex"));
  return out;
};
/** A transaction that answers the store's one read with `rows`. */
const txWith = (rows: { id: string; keys: Buffer }[]): TransactionRunner =>
  ({ execute: async () => rows }) as unknown as TransactionRunner;
const key = (n: number): Buffer => verdictKey("rendered-end", `<p>${n}</p>`);

describe("#1875 D2 — verdict runs", () => {
  it("merges sorted runs into one sorted run, each key once", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let round = 0; round < 200; round += 1) {
      const pool = Array.from({ length: 1 + Math.floor(random() * 40) }, (_, i) =>
        key(round * 100 + i),
      );
      const runs = Array.from({ length: Math.floor(random() * 6) }, () =>
        runOf(pool.filter(() => random() < 0.4)),
      );
      const expected = [...new Set(runs.flatMap(keysOf))].sort();
      expect(keysOf(mergeRuns(runs))).toEqual(expected);
    }
  });

  it("finds a key in any run, and writes what it worked out as one run", async () => {
    const store = await BuildVerdicts.open(
      txWith([
        { id: "1", keys: runOf([key(1), key(2)]) },
        { id: "2", keys: runOf([key(3)]) },
      ]),
    );
    expect(store.knownClean("rendered-end", "<p>3</p>")).toBe(true);
    expect(store.knownClean("rendered-end", "<p>1</p>")).toBe(true);
    expect(store.knownClean("rendered-end", "<p>9</p>")).toBe(false);
    // A key held under another check's name is another key.
    expect(store.knownClean("core-value-content", "<p>1</p>")).toBe(false);
    store.clean("rendered-end", "<p>9</p>");
    store.clean("rendered-end", "<p>8</p>");
    store.clean("rendered-end", "<p>1</p>");
    const writes = store.finish(false);
    expect(writes.replaces).toEqual([]);
    expect(writes.runs.map(keysOf)).toEqual([
      [key(8), key(9)].map((k) => k.toString("hex")).sort(),
    ]);
    expect(writes.stats).toEqual({ loaded: 3, hits: 2, added: 2 });
  });

  it("a build of every page that left half of what it read unused replaces the runs with the used keys", async () => {
    const store = await BuildVerdicts.open(
      txWith([
        { id: "1", keys: runOf([key(1), key(2), key(3)]) },
        { id: "2", keys: runOf([key(1), key(4)]) },
      ]),
    );
    expect(store.knownClean("rendered-end", "<p>1</p>")).toBe(true);
    store.clean("rendered-end", "<p>5</p>");
    const writes = store.finish(true);
    expect(writes.replaces).toEqual(["1", "2"]);
    expect(writes.runs.map(keysOf)).toEqual([
      [key(1), key(5)].map((k) => k.toString("hex")).sort(),
    ]);
    // A build of part of the site cannot tell what is unused: it only adds.
    const partial = await BuildVerdicts.open(
      txWith([{ id: "1", keys: runOf([key(1), key(2), key(3)]) }]),
    );
    partial.clean("rendered-end", "<p>5</p>");
    const added = partial.finish(false);
    expect(added.replaces).toEqual([]);
    expect(added.runs.map(keysOf)).toEqual([[key(5).toString("hex")]]);
  });

  it("merges every run into one once a build read sixteen, keeping every key", async () => {
    const rows = Array.from({ length: 16 }, (_, i) => ({
      id: String(i + 1),
      keys: runOf([key(i), key(i + 1)]),
    }));
    const store = await BuildVerdicts.open(txWith(rows));
    const writes = store.finish(false);
    expect(writes.replaces).toEqual(rows.map((r) => r.id));
    expect(writes.runs.map(keysOf)).toEqual([
      Array.from({ length: 17 }, (_, i) => key(i).toString("hex")).sort(),
    ]);
  });

  it("writes nothing when nothing was worked out and nothing needs merging", async () => {
    const store = await BuildVerdicts.open(txWith([{ id: "1", keys: runOf([key(1)]) }]));
    expect(store.knownClean("rendered-end", "<p>1</p>")).toBe(true);
    const writes = store.finish(true);
    expect(writes.runs).toEqual([]);
    expect(writes.replaces).toEqual([]);
  });
});
