// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1839 — the plugin calls of one audit attempt go through a lane:
 * a call its check stopped waiting for keeps its place until the admin
 * answers it (the admin keeps running it), so a timed-out call no longer
 * frees room for more plugin work on a database that is already too slow;
 * a call whose check gave up before it got a place is never sent; and the
 * lane names the calls that raced, so the attempt's deferral says which
 * plugin call ran past its budget.
 */

import { describe, expect, it } from "bun:test";
import type { JobReporter } from "../../reporting-jobs/job-reporter.js";
import { pluginCallLane } from "../audit-job.js";
import { pluginCallDigest } from "../audit-job-wire.js";
import { collectPluginFindings, type PluginAuditAnswer } from "../checks/plugin-findings.js";

interface Sent {
  readonly slug: string;
  readonly label: string;
  readonly answer: (value: PluginAuditAnswer) => void;
}

/**
 * A reporter whose `plugin-findings` reports wait until the test answers
 * them; on a later attempt `recorded` answers `plugin-findings-recorded`.
 */
type Recorded =
  | { state: "answered"; answer: PluginAuditAnswer }
  | { state: "running"; retryAfterSeconds: number }
  | { state: "unknown" };

function heldReporter(
  attempt = 1,
  recorded: (label: string) => Recorded = () => ({ state: "unknown" }),
): { reporter: JobReporter; sent: Sent[]; asked: string[] } {
  const sent: Sent[] = [];
  const asked: string[] = [];
  const reporter: JobReporter = {
    kind: "quality_audit",
    subjectId: "00000000-0000-4000-8000-000000001839",
    attempt,
    stopped: false,
    call<T>(action: string, payload?: unknown): Promise<T> {
      if (action === "plugin-findings-recorded") {
        const { label, digest } = payload as { label: string; digest: string };
        expect(digest).toMatch(/^[0-9a-f]{64}$/);
        asked.push(label);
        return Promise.resolve(recorded(label) as T);
      }
      if (action !== "plugin-findings") throw new Error(`unexpected report ${action}`);
      const { slug, label } = payload as { slug: string; label: string };
      return new Promise<T>((resolve) => {
        sent.push({ slug, label, answer: (v) => resolve(v as T) });
      });
    },
  };
  return { reporter, sent, asked };
}

const PAGES = [{ pageId: "00000000-0000-4000-8000-00000000a001", path: "/a" }];
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("the plugin call lane of an audit attempt (#1839)", () => {
  it("a call its check gave up on keeps its place until the admin answers it", async () => {
    const { reporter, sent } = heldReporter();
    const lane = pluginCallLane(reporter, { limit: 1 });
    const first = new AbortController();
    const a = lane.call("slow", "pages", { pages: PAGES }, first.signal);
    await tick();
    expect(sent.map((s) => s.label)).toEqual(["pages"]);
    // The check stops waiting: the call raced, and the admin still runs it.
    first.abort();
    expect(lane.abandoned()).toEqual(["slow: pages"]);
    const second = new AbortController();
    const b = lane.call("next", "pages", { pages: PAGES }, second.signal);
    await tick();
    // Not sent while the abandoned call holds the only place.
    expect(sent.map((s) => s.slug)).toEqual(["slow"]);
    sent[0]?.answer({ findings: [] });
    await a;
    await tick();
    expect(sent.map((s) => s.slug)).toEqual(["slow", "next"]);
    sent[1]?.answer({ findings: [] });
    expect(await b).toEqual({ findings: [] });
    expect(lane.inFlight()).toEqual([]);
    // Answered late, it raced all the same.
    expect(lane.abandoned()).toEqual(["slow: pages"]);
  });

  it("a call whose check gave up before it got a place is never sent", async () => {
    const { reporter, sent } = heldReporter();
    const lane = pluginCallLane(reporter, { limit: 1 });
    const held = lane.call("a", "pages", { pages: PAGES }, new AbortController().signal);
    const gaveUp = new AbortController();
    const queued = lane.call("b", "pages", { pages: PAGES }, gaveUp.signal);
    gaveUp.abort();
    await expect(queued).rejects.toThrow("stopped waiting before the call was sent");
    sent[0]?.answer({ findings: [] });
    await held;
    await tick();
    expect(sent.map((s) => s.slug)).toEqual(["a"]);
    // Never sent: nothing of it runs in the admin, nothing raced.
    expect(lane.abandoned()).toEqual([]);
    // Its place went to nobody: the next call is sent at once.
    const next = lane.call("c", "pages", { pages: PAGES }, new AbortController().signal);
    await tick();
    expect(sent.map((s) => s.slug)).toEqual(["a", "c"]);
    sent[1]?.answer({ findings: [] });
    await next;
  });

  it("a call answered in time is not counted as raced", async () => {
    const { reporter, sent } = heldReporter();
    const lane = pluginCallLane(reporter);
    const found = collectPluginFindings(
      (args, label, signal) => lane.call("quick", label, args, signal),
      "quick",
      PAGES,
      async () => [],
      { callTimeoutMs: 1000 },
    );
    await tick();
    sent[0]?.answer({ findings: [{ rule: "r", severity: "info", message: "m" }] });
    expect(await found).toHaveLength(1);
    expect(lane.abandoned()).toEqual([]);
    expect(lane.inFlight()).toEqual([]);
  });

  it("the budget of a plugin call names it among the raced calls", async () => {
    const { reporter, sent } = heldReporter();
    const lane = pluginCallLane(reporter);
    await expect(
      collectPluginFindings(
        (args, label, signal) => lane.call("slow", label, args, signal),
        "slow",
        PAGES,
        async () => [],
        { callTimeoutMs: 20 },
      ),
    ).rejects.toThrow('plugin "slow" (pages) did not finish within 20 ms');
    expect(lane.abandoned()).toEqual(["slow: pages"]);
    expect(lane.inFlight()).toEqual(["slow: pages"]);
    sent[0]?.answer({ findings: [] });
    await tick();
    expect(lane.inFlight()).toEqual([]);
  });

  it("a later attempt asks for the recorded answer first and sends the call only without one", async () => {
    const { reporter, sent, asked } = heldReporter(2, (label) =>
      label === "pages"
        ? {
            state: "answered",
            answer: { findings: [], factBatches: [[PAGES[0]?.pageId as string]] },
          }
        : { state: "unknown" },
    );
    const lane = pluginCallLane(reporter);
    const found = collectPluginFindings(
      (args, label, signal) => lane.call("intl", label, args, signal),
      "intl",
      PAGES,
      async (ids) => ids.map((pageId) => ({ pageId }) as never),
      { callTimeoutMs: 1000 },
    );
    await tick();
    // The first call's answer was recorded: only its batch is sent.
    expect(asked).toEqual(["pages", "facts batch 1"]);
    expect(sent.map((s) => s.label)).toEqual(["facts batch 1"]);
    sent[0]?.answer({ findings: [{ rule: "r", severity: "warning", message: "m" }] });
    expect(await found).toHaveLength(1);
  });

  it("the same arguments give the same digest whatever their key order", () => {
    const a = { pages: PAGES, facts: [{ pageId: "p", path: "/a", texts: [] }], batchPages: "own" };
    const b = { batchPages: "own", facts: [{ texts: [], path: "/a", pageId: "p" }], pages: PAGES };
    expect(pluginCallDigest(a)).toBe(pluginCallDigest(b));
    expect(pluginCallDigest(a)).not.toBe(pluginCallDigest({ ...a, pages: [] }));
  });

  it("a call another admin instance runs is waited on through its record, never sent again (#1839 F3)", async () => {
    // The full call hears "runs elsewhere"; the record says running once, then answered.
    const states: Recorded[] = [
      { state: "running", retryAfterSeconds: 2 },
      { state: "answered", answer: { findings: [{ rule: "r", severity: "info", message: "m" }] } },
    ];
    const { reporter, sent, asked } = heldReporter(1, () => states.shift() ?? { state: "unknown" });
    const waits: number[] = [];
    const lane = pluginCallLane(reporter, {
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    const answer = lane.call("intl", "pages", { pages: PAGES }, new AbortController().signal);
    await tick();
    expect(sent.map((s) => s.label)).toEqual(["pages"]);
    const first = sent[0];
    if (!first) throw new Error("the call was not sent");
    (first.answer as (v: unknown) => void)({ runningElsewhere: { retryAfterSeconds: 3 } });
    expect(await answer).toEqual({ findings: [{ rule: "r", severity: "info", message: "m" }] });
    // One send with its arguments, then only the record, waiting as told.
    expect(sent).toHaveLength(1);
    expect(asked).toEqual(["pages", "pages"]);
    expect(waits).toEqual([3000, 2000]);
  });

  it("a check that gives up while the call runs elsewhere stops waiting and counts as raced", async () => {
    const { reporter } = heldReporter(2, () => ({ state: "running", retryAfterSeconds: 30 }));
    const lane = pluginCallLane(reporter);
    const gaveUp = new AbortController();
    const answer = lane.call("intl", "pages", { pages: PAGES }, gaveUp.signal);
    await tick();
    gaveUp.abort();
    await expect(answer).rejects.toThrow("runs elsewhere; the check stopped waiting");
    expect(lane.abandoned()).toEqual(["intl: pages"]);
    expect(lane.inFlight()).toEqual([]);
  });
});
