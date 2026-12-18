// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { TurnHeldWork } from "./turn-held-work.js";

describe("epic #1872 — work a tool hands on to the end of its turn", () => {
  it("is waited for, also work handed on while the turn waits, and a failure ends nothing", async () => {
    const held = new TurnHeldWork();
    const done: string[] = [];
    held.hold(
      Bun.sleep(10).then(() => {
        done.push("first");
        held.hold(Bun.sleep(5).then(() => void done.push("handed on while waiting")));
      }),
    );
    held.hold(Promise.reject(new Error("the levelling failed")));
    await held.settled();
    expect(done).toEqual(["first", "handed on while waiting"]);
    // Nothing left: settling again returns at once.
    await held.settled();
  });

  it("holds the turn's done back until the work is settled, and passes every other event at once", async () => {
    const held = new TurnHeldWork();
    let released!: () => void;
    let levelled = false;
    const seen: string[] = [];
    async function* turn() {
      yield { kind: "tool-result" };
      held.hold(
        new Promise<void>((resolve) => {
          released = resolve;
        }).then(() => {
          levelled = true;
        }),
      );
      yield { kind: "text-delta" };
      yield { kind: "done" };
    }
    const reading = (async () => {
      for await (const ev of held.beforeDone(turn())) seen.push(`${ev.kind}${levelled ? "+" : ""}`);
    })();
    await Bun.sleep(5);
    // The AI's events came through; the done waits for the work.
    expect(seen).toEqual(["tool-result", "text-delta"]);
    released();
    await reading;
    expect(seen).toEqual(["tool-result", "text-delta", "done+"]);
  });
});
