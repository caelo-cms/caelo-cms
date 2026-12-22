// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1359 — one attempt: the lease is renewed while the main works and
 * not a moment longer; a stop from the admin ends it as `stopped`; on
 * another version the job defers instead of reporting with a protocol the
 * admin may not have.
 */

import { describe, expect, it } from "bun:test";
import { reportedLighthouseReserve } from "../../quality/audit-job.js";
import { gcpAuditLauncherFromEnv } from "../../quality/gcp-audit-launcher.js";
import { parseJobOrder, runOrder } from "../job-entry.js";
import {
  createJobReporter,
  deferAttempt,
  faultWatchingReporter,
  JobStoppedError,
  ReportError,
  type ReportTransport,
} from "../job-reporter.js";
import type { JobOrder, ReportEnvelope } from "../protocol.js";
import { runJobAttempt } from "../run-job.js";

const ORDER: JobOrder = {
  version: "0.12.0",
  kind: "quality_audit",
  subjectId: "00000000-0000-4000-8000-000000001359",
  attempt: 1,
  token: "t".repeat(43),
};

function recording(answer: unknown = {}): ReportTransport & { sent: ReportEnvelope[] } {
  const sent: ReportEnvelope[] = [];
  return {
    label: "test",
    sent,
    async send(envelope) {
      sent.push(envelope);
      return { status: 200, answer: { ok: true, value: answer } };
    },
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Until `holds`, or 10 s. The heartbeat tests wait for the beats they
 * count instead of counting what fits into a fixed time: on a busy runner
 * fewer do (the v0.12.38-rc.2 release gate saw two of three). A beat that
 * never comes ends the wait at 10 s and fails the count.
 */
async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!holds() && Date.now() < deadline) await wait(5);
}

const heartbeats = (sent: readonly ReportEnvelope[]) =>
  sent.filter((e) => e.action === "heartbeat").length;

describe("runJobAttempt", () => {
  it("renews the lease while the main works, and stops renewing when it returns", async () => {
    const t = recording();
    const reporter = createJobReporter(ORDER, t);
    const outcome = await runJobAttempt(reporter, () => until(() => heartbeats(t.sent) >= 2), 15);
    expect(outcome).toBe("completed");
    const beats = heartbeats(t.sent);
    expect(beats).toBeGreaterThanOrEqual(2);
    await wait(60);
    expect(heartbeats(t.sent)).toBe(beats);
  });

  it("renews the lease while a report of the main waits for a slow answer", async () => {
    // A large source read can take the admin minutes: the heartbeat does not
    // queue behind it, so the lease of a living job never runs out meanwhile.
    const sent: ReportEnvelope[] = [];
    const t: ReportTransport = {
      label: "test",
      async send(envelope) {
        sent.push(envelope);
        // The answer comes once three beats went out while it was awaited.
        if (envelope.action === "source") {
          const sourceAt = sent.length;
          await until(() => heartbeats(sent.slice(sourceAt)) >= 3);
        }
        return { status: 200, answer: { ok: true, value: {} } };
      },
    };
    const reporter = createJobReporter(ORDER, t);
    await runJobAttempt(reporter, (r) => r.call("source", { what: "pageIndex" }), 15);
    const sourceAt = sent.findIndex((e) => e.action === "source");
    const beatsWhileWaiting = sent.slice(sourceAt + 1).filter((e) => e.action === "heartbeat");
    expect(beatsWhileWaiting.length).toBeGreaterThanOrEqual(3);
  });

  it("ends as stopped when the admin ended the attempt", async () => {
    const reporter = createJobReporter(ORDER, recording());
    const outcome = await runJobAttempt(
      reporter,
      async () => {
        throw new JobStoppedError("stale", "a newer attempt replaced this one");
      },
      1000,
    );
    expect(outcome).toBe("stopped");
  });

  it("lets any other failure through: the attempt died, the backstop restarts it", async () => {
    const t = recording();
    const reporter = createJobReporter(ORDER, t);
    await expect(
      runJobAttempt(
        reporter,
        async () => {
          throw new Error("out of memory");
        },
        5,
      ),
    ).rejects.toThrow("out of memory");
    await wait(30);
    expect(t.sent.filter((e) => e.action === "heartbeat")).toHaveLength(0);
  });
});

describe("deferAttempt and faultWatchingReporter", () => {
  it("a main that gives its attempt back ends as deferred, with the reason reported", async () => {
    const t = recording();
    const reporter = createJobReporter(ORDER, t);
    const outcome = await runJobAttempt(
      reporter,
      (r) => deferAttempt(r, "the admin did not answer in time"),
      60_000,
    );
    expect(outcome).toBe("deferred");
    const defer = t.sent.find((e) => e.action === "defer");
    expect(defer?.payload).toEqual({ reason: "the admin did not answer in time" });
  });

  it("knows the calls still in flight, and the first passing fault, also a swallowed one", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t: ReportTransport = {
      label: "test",
      async send(envelope) {
        if (envelope.action === "source") {
          await gate;
          return {
            status: 503,
            answer: { ok: false, error: { code: "unavailable", message: "starting" } },
          };
        }
        return { status: 200, answer: { ok: true, value: {} } };
      },
    };
    const watched = faultWatchingReporter(createJobReporter(ORDER, t, { retryBudgetMs: 0 }));
    // A caller that stops waiting (a check that timed out) swallows the call.
    void watched.reporter.call("source", {}).catch(() => undefined);
    await watched.reporter.call("heartbeat");
    expect(watched.inFlight()).toEqual(["source"]);
    expect(watched.fault()).toBeNull();
    release();
    await watched.settled();
    expect(watched.inFlight()).toEqual([]);
    expect(watched.fault()).toBeInstanceOf(ReportError);
  });

  it("passes the order's task slot through, so a helper's task claims as itself", () => {
    // v0.12.17: the wrapper dropped a field of the order (#1789).
    const helper = "00000000-0000-4000-8000-000000001776";
    const inner = createJobReporter({ ...ORDER, tasks: 2, helper }, recording(), {
      taskIndex: 1,
    });
    const watched = faultWatchingReporter(inner).reporter;
    expect(inner.slot).toEqual({ index: 1, count: 2, helper });
    expect(watched.slot).toEqual(inner.slot);
    // Every field the reporter carries survives the wrapper, not only these two.
    for (const key of Object.keys(inner) as (keyof typeof inner)[]) {
      if (key === "call") continue;
      expect(watched[key]).toEqual(inner[key]);
    }
  });

  it("#1776 — the GCP Lighthouse launcher books its batches through a wrapped reporter", async () => {
    const t = recording({ bookingId: "00000000-0000-4000-8000-00000000b001", tasks: 5 });
    const watched = faultWatchingReporter(createJobReporter(ORDER, t)).reporter;
    const env = {
      CAELO_PROVIDER: "gcp",
      CAELO_AUDIT_JOB: "projects/p/locations/europe-west1/jobs/caelo-production-audit",
      CAELO_AUDIT_RESULTS_BUCKET: "p-caelo-production-audit-results",
    };
    const launcher = gcpAuditLauncherFromEnv(env, reportedLighthouseReserve(watched));
    expect(launcher).not.toBeNull();
    const slot = await launcher?.reserve?.(15, 900);
    expect(slot?.tasks).toBe(5);
    await slot?.release();
    expect(t.sent.map((e) => e.action)).toEqual(["lighthouse-reserve", "lighthouse-release"]);
  });
});

describe("runOrder", () => {
  it("defers to the next attempt when the job's image lags the admin", async () => {
    const t = recording();
    let ran = false;
    const outcome = await runOrder(ORDER, t, {
      version: "0.11.9",
      main: async () => {
        ran = true;
      },
    });
    expect(outcome).toBe("deferred");
    expect(ran).toBe(false);
    expect(t.sent).toHaveLength(1);
    const deferral = t.sent[0] as ReportEnvelope;
    expect(deferral.action).toBe("defer");
    expect((deferral.payload as { reason: string }).reason).toContain("0.11.9");
  });

  it("runs the kind's main on the admin's own version", async () => {
    const t = recording();
    const outcome = await runOrder(ORDER, t, {
      version: "0.12.0",
      main: async (r) => {
        await r.call("start");
      },
    });
    expect(outcome).toBe("completed");
    expect(t.sent.map((e) => e.action)).toEqual(["start"]);
  });
});

describe("parseJobOrder", () => {
  it("#1764 — reads an order from an admin on another version without the fields it does not know, so it can defer", async () => {
    // A newer admin's order: a field this job's schema has not heard of.
    const newer = { ...ORDER, version: "0.13.0", futureField: { width: 5 } };
    const order = parseJobOrder(newer, "0.12.0");
    expect(order).toEqual({ ...ORDER, version: "0.13.0" });
    const t = recording();
    expect(await runOrder(order, t, { version: "0.12.0", main: async () => {} })).toBe("deferred");
    const deferral = t.sent[0] as ReportEnvelope;
    expect((deferral.payload as { reason: string }).reason).toContain("0.13.0");
  });

  it("refuses an unknown field from an admin on its own version: that is a malformed order", () => {
    expect(() => parseJobOrder({ ...ORDER, futureField: 1 }, ORDER.version)).toThrow();
    expect(parseJobOrder(ORDER, ORDER.version)).toEqual(ORDER);
  });
});
