// SPDX-License-Identifier: MPL-2.0

/**
 * #1213 — the per-render-pass memo: shared within one pass, never across
 * passes, never outside a render, and a failed read is not replayed.
 */

import { describe, expect, it } from "bun:test";
import { BATCH_MEMO_KEYS, BatchMemo, batchIn, onceIn, renderMemoOf } from "./render-memo.js";

const pass = (renderId: string) => ({ invocation: { origin: "render", actorId: "s", renderId } });

describe("renderMemoOf", () => {
  it("shares one memo per pass and none outside a render pass", () => {
    const a = crypto.randomUUID();
    expect(renderMemoOf(pass(a))).toBe(renderMemoOf(pass(a)));
    expect(renderMemoOf(pass(a))).not.toBe(renderMemoOf(pass(crypto.randomUUID())));
    // No render id, or not a render: a throwaway memo per call.
    const tool = { invocation: { origin: "chat", actorId: "s", renderId: a } };
    expect(renderMemoOf(tool)).not.toBe(renderMemoOf(tool));
    const build = { invocation: { origin: "render", actorId: "s" } };
    expect(renderMemoOf(build)).not.toBe(renderMemoOf(build));
  });

  it("reads a pass value once, and again after a failed read", async () => {
    const memo = renderMemoOf(pass(crypto.randomUUID()));
    let reads = 0;
    const load = async () => {
      reads += 1;
      if (reads === 1) throw new Error("transient");
      return reads;
    };
    await expect(onceIn(memo, "x", load)).rejects.toThrow("transient");
    expect(await onceIn(memo, "x", load)).toBe(2);
    expect(await onceIn(memo, "x", load)).toBe(2);
    expect(reads).toBe(2);
  });
});

describe("renderMemoOf in a build (#1843)", () => {
  it("shares one memo across the calls of one build, and never with a preview", () => {
    const build = (buildPassId: string) => ({
      invocation: { origin: "render", actorId: "s", buildPassId },
    });
    expect(renderMemoOf(build("build-1"))).toBe(renderMemoOf(build("build-1")));
    expect(renderMemoOf(build("build-1"))).not.toBe(renderMemoOf(build("build-2")));
    // A pass of its own inside a build (a kept link-resolve read) is not the build's.
    expect(renderMemoOf(build("build-1"))).not.toBe(renderMemoOf(pass("build-1x")));
    // Only a render call belongs to a pass.
    const tool = { invocation: { origin: "chat", actorId: "s", buildPassId: "build-1" } };
    expect(renderMemoOf(tool)).not.toBe(renderMemoOf(build("build-1")));
  });
});

describe("BatchMemo", () => {
  it("loads only the keys not loaded yet, in one batch, with `absent` for unanswered keys", async () => {
    const memo = new BatchMemo<string | null>();
    const batches: string[][] = [];
    const load = async (missing: string[]) => {
      batches.push(missing);
      return new Map(missing.filter((k) => k !== "none").map((k) => [k, k.toUpperCase()]));
    };
    expect([...(await memo.getMany(["a", "b", "a"], load, null))]).toEqual([
      ["a", "A"],
      ["b", "B"],
    ]);
    expect([...(await memo.getMany(["b", "c", "none"], load, null))]).toEqual([
      ["b", "B"],
      ["c", "C"],
      ["none", null],
    ]);
    expect(batches).toEqual([
      ["a", "b"],
      ["c", "none"],
    ]);
  });

  it("rejects when a new key's batch fails while cached keys are awaited first", async () => {
    const memo = new BatchMemo<string>();
    await memo.getMany(["a", "b"], async (m) => new Map(m.map((k) => [k, k])), "");
    // Rejects at once: its eviction runs while `a` is still being awaited.
    const failing = memo.getMany(
      ["a", "b", "c"],
      () => Promise.reject(new Error("read failed")),
      "",
    );
    await expect(failing).rejects.toThrow("read failed");
  });

  it("keeps its most recent keys only: a build's memo does not grow with the site (#1843)", async () => {
    const memo = new BatchMemo<number>();
    const loads: string[][] = [];
    const load = async (missing: string[]) => {
      loads.push(missing);
      return new Map(missing.map((k) => [k, k.length]));
    };
    // A build: batch after batch of other pages, each asked twice (two
    // render points of the same batch).
    const batches = Math.ceil((BATCH_MEMO_KEYS * 3) / 200);
    for (let b = 0; b < batches; b++) {
      const keys = Array.from({ length: 200 }, (_, i) => `page-${b}-${i}`);
      await memo.getMany(keys, load, 0);
      await memo.getMany(keys, load, 0);
    }
    // One read per batch: the second point of a batch read nothing.
    expect(loads).toHaveLength(batches);
    // The first batch is forgotten by now and read again when asked.
    const first = await memo.getMany(["page-0-0"], load, 0);
    expect(first.get("page-0-0")).toBe(8);
    expect(loads).toHaveLength(batches + 1);
    // A call with more keys than the memo keeps still answers every key.
    const many = Array.from({ length: BATCH_MEMO_KEYS + 50 }, (_, i) => `wide-${i}`);
    expect((await memo.getMany(many, load, 0)).size).toBe(many.length);
  });

  it("forgets a failed batch so the next call reads again", async () => {
    const memo = batchIn<number>(renderMemoOf(pass(crypto.randomUUID())), "n");
    let calls = 0;
    const load = async (missing: string[]) => {
      calls += 1;
      if (calls === 1) throw new Error("down");
      return new Map(missing.map((k) => [k, k.length]));
    };
    await expect(memo.getMany(["aa", "b"], load, 0)).rejects.toThrow("down");
    expect([...(await memo.getMany(["aa", "b"], load, 0))]).toEqual([
      ["aa", 2],
      ["b", 1],
    ]);
    expect(calls).toBe(2);
  });
});
