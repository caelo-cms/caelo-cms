// SPDX-License-Identifier: MPL-2.0

/**
 * The shard launcher of a Google Cloud install (cloud-run-shard-launcher.ts)
 * against a fake Cloud Run API and a fake capacity ledger: how many shards a
 * Stage gets, the ONE execution it starts, the wait inside the build's
 * request, what a failed task says, the abort, and the ledger booking.
 */

import { describe, expect, it } from "bun:test";
import type { CapacityReading } from "../../job-capacity/budget.js";
import type { RenderBooking } from "../../job-capacity/ledger.js";
import type { GoogleDeps } from "../../security/operator-access/google-iam.js";
import {
  cloudRunShardLauncher,
  executionEnded,
  MAX_RENDER_SHARDS,
  MIN_RENDER_SHARDS,
  RENDER_JOB_FROM_PAGES,
  type RenderTask,
  renderShardsFor,
  shardEnds,
  taskSucceeded,
} from "./cloud-run-shard-launcher.js";

const JOB = "projects/acme/locations/europe-west1/jobs/caelo-production-render";
const EXECUTION = `${JOB}/executions/caelo-production-render-x7k2p`;
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
const MANIFEST = `gs://acme-caelo-production-pipeline/runs/${RUN}/in/manifest.json`;

const budget = (budgetVcpu: number | null): CapacityReading => ({
  source: "quota",
  budgetVcpu,
  quotaVcpu: budgetVcpu === null ? null : budgetVcpu + 6,
  reserveVcpu: 6,
  projectId: "acme",
  region: "europe-west1",
});

interface Execution {
  taskCount?: number;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  completionTime?: string;
}

/**
 * A fake Cloud Run, clock and ledger. `states` are the execution's
 * successive answers (the last one repeats); a cancel switches to
 * `afterCancel`. Sleeping advances the clock.
 */
function setup(
  opts: {
    states?: (Execution | "error")[];
    afterCancel?: Execution;
    tasks?: RenderTask[] | "error";
    runFails?: string;
    bookFails?: string;
    budgetVcpu?: number | null | "error";
    onPoll?: (poll: number) => void;
    /** How long Cloud Run takes to answer the start: the clock moves on meanwhile. */
    runTakesMs?: number;
  } = {},
) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const events: string[] = [];
  let clock = 1_000_000;
  let polls = 0;
  let cancelled = false;
  const states = opts.states ?? [{ taskCount: 5, succeededCount: 5, completionTime: "t" }];
  const google: GoogleDeps = {
    accessToken: async () => "token",
    metadata: async () => "",
    fetch: (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method, url, body });
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status });
      if (url.endsWith(":run")) {
        events.push("run");
        clock += opts.runTakesMs ?? 0;
        return opts.runFails
          ? json({ error: { message: opts.runFails } }, 404)
          : json({ metadata: { name: EXECUTION } });
      }
      if (url.endsWith(":cancel")) {
        events.push("cancel");
        cancelled = true;
        return json({});
      }
      if (url.includes("/tasks")) {
        events.push("tasks");
        return opts.tasks === "error"
          ? json({ error: { message: "boom" } }, 500)
          : json({ tasks: opts.tasks ?? [] });
      }
      polls += 1;
      opts.onPoll?.(polls);
      if (cancelled && opts.afterCancel) return json(opts.afterCancel);
      const state = states[Math.min(polls - 1, states.length - 1)];
      return state === "error" ? json({ error: { message: "unavailable" } }, 503) : json(state);
    }) as typeof fetch,
  };
  const booking = { renewed: 0, released: 0, execution: null as string | null };
  const booked: { runId: string; tasks: number; leaseSeconds: number }[] = [];
  const budgetReads = { n: 0 };
  const launcher = cloudRunShardLauncher(JOB, {
    google,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    readBudget: async () => {
      budgetReads.n += 1;
      if (opts.budgetVcpu === "error") throw new Error("could not read the Cloud Run CPU quota");
      return budget(opts.budgetVcpu === undefined ? 14 : opts.budgetVcpu);
    },
    book: async (runId, tasks, leaseSeconds) => {
      if (opts.bookFails) throw new Error(opts.bookFails);
      events.push("book");
      booked.push({ runId, tasks, leaseSeconds });
      const b: RenderBooking = {
        recordExecution: async (name) => {
          booking.execution = name;
        },
        renew: async () => {
          booking.renewed += 1;
        },
        release: async () => {
          events.push("release");
          booking.released += 1;
        },
      };
      return b;
    },
  });
  return {
    launcher,
    calls,
    events,
    booking,
    booked,
    budgetReads,
    polls: () => polls,
    elapsedMs: () => clock - 1_000_000,
  };
}

const start = (launcher: ReturnType<typeof setup>["launcher"], shards = 5, signal?: AbortSignal) =>
  launcher.start({
    runId: RUN,
    manifestUrl: MANIFEST,
    shards,
    signal: signal ?? new AbortController().signal,
  });

const task = (index: number, extra: Partial<RenderTask> = {}): RenderTask => ({
  name: `${EXECUTION}/tasks/caelo-production-render-x7k2p-task${index}`,
  ...(index === 0 ? {} : { index }),
  completionTime: "2026-12-14T10:00:00Z",
  logUri: `https://console.cloud.google.com/logs/viewer?task=${index}`,
  ...extra,
});

describe("how many shards a Stage gets", () => {
  it("renders small Stages in the admin, without asking for the quota", async () => {
    const s = setup();
    expect(await s.launcher.shardsFor(0)).toBe(0);
    expect(await s.launcher.shardsFor(RENDER_JOB_FROM_PAGES - 1)).toBe(0);
    expect(s.budgetReads.n).toBe(0);
  });

  it("gives a new project's 14 vCPU five shards, and reads the quota at every sizing", async () => {
    const s = setup({ budgetVcpu: 14 });
    expect(await s.launcher.shardsFor(50_000)).toBe(5);
    expect(await s.launcher.shardsFor(RENDER_JOB_FROM_PAGES)).toBe(5);
    expect(s.budgetReads.n).toBe(2);
  });

  it("sizes by the budget beside the build's carrier, between three and five, else none", () => {
    const table = [null, 20, 14, 6, 5, 4, 3, 1, 0].map((b) => [b, renderShardsFor(50_000, b)]);
    expect(table).toEqual([
      [null, 5],
      [20, 5],
      [14, 5],
      [6, 5],
      [5, 4],
      [4, 3],
      // Two tasks are not worth a job's start: the admin renders.
      [3, 0],
      [1, 0],
      [0, 0],
    ]);
    expect([MIN_RENDER_SHARDS, MAX_RENDER_SHARDS]).toEqual([3, 5]);
  });

  it("never plans more shards than the Stage has chunks of 200 pages", () => {
    // Not reachable above the page threshold today; the rule holds if the
    // threshold moves.
    expect(renderShardsFor(1500, null)).toBe(5);
    expect(Math.ceil(1500 / 200)).toBeGreaterThanOrEqual(MAX_RENDER_SHARDS);
  });

  it("fails the sizing when the quota cannot be read, with the reader's message", async () => {
    const s = setup({ budgetVcpu: "error" });
    await expect(s.launcher.shardsFor(50_000)).rejects.toThrow(
      "could not read the Cloud Run CPU quota",
    );
  });
});

describe("what a render task's output counts for", () => {
  it("adds no check verdict: a cloud shard runs where the admin cannot see, so its clean verdicts are not stored", () => {
    expect(setup().launcher.addsVerdicts).toBeUndefined();
  });
});

describe("starting the shards", () => {
  it("books the tasks, then starts ONE execution with a task per shard and the manifest as its only override", async () => {
    const s = setup();
    const run = await start(s.launcher, 5);
    expect(s.events.slice(0, 2)).toEqual(["book", "run"]);
    expect(s.booked).toEqual([{ runId: RUN, tasks: 5, leaseSeconds: 180 }]);
    const runs = s.calls.filter((c) => c.url.endsWith(":run"));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual({
      method: "POST",
      url: `https://run.googleapis.com/v2/${JOB}:run`,
      body: {
        overrides: {
          taskCount: 5,
          containerOverrides: [{ env: [{ name: "CAELO_SHARD_MANIFEST", value: MANIFEST }] }],
        },
      },
    });
    expect(s.booking.execution).toBe(EXECUTION);
    // No chunk events: the coordinator polls the store.
    expect(run.onChunk).toBeUndefined();
    await run.ended;
  });

  it("names where a failed task leaves its message, as a second override, when the coordinator gives one", async () => {
    const s = setup();
    const notes = `gs://acme-caelo-production-pipeline/runs/${RUN}/out/failed/`;
    const run = await s.launcher.start({
      runId: RUN,
      manifestUrl: MANIFEST,
      shards: 3,
      failureNotesUrl: notes,
      signal: new AbortController().signal,
    });
    const body = s.calls.find((c) => c.url.endsWith(":run"))?.body as {
      overrides: { containerOverrides: { env: { name: string; value: string }[] }[] };
    };
    expect(body.overrides.containerOverrides).toEqual([
      {
        env: [
          { name: "CAELO_SHARD_MANIFEST", value: MANIFEST },
          { name: "CAELO_SHARD_FAILURE_NOTES", value: notes },
        ],
      },
    ]);
    await run.ended;
  });

  it("names when it started the shards, taken before Cloud Run is asked: no task's output is older", async () => {
    // A task can create its first object before Cloud Run's answer arrives;
    // the coordinator refuses an output created before startedAt.
    const s = setup({ runTakesMs: 4_000 });
    const before = 1_000_000;
    const run = await start(s.launcher, 5);
    expect(run.startedAt).toEqual(new Date(before));
    await run.ended;
    // A run stopped before it started names a time too.
    const stopped = new AbortController();
    stopped.abort();
    const never = await start(setup().launcher, 5, stopped.signal);
    expect(never.startedAt).toBeInstanceOf(Date);
  });

  it("answers every shard ok when all tasks succeeded, without listing them, and gives the CPU back", async () => {
    const s = setup({ states: [{ taskCount: 4, succeededCount: 4, completionTime: "t" }] });
    const ended = await (await start(s.launcher, 4)).ended;
    expect(ended).toEqual([0, 1, 2, 3].map((shard) => ({ shard, ok: true })));
    expect(s.events).toEqual(["book", "run", "release"]);
    expect(s.booking.released).toBe(1);
  });

  it("waits for the execution, asking Cloud Run every second and renewing the booking every minute", async () => {
    const running = { taskCount: 5, succeededCount: 2 };
    const s = setup({
      states: [...Array.from({ length: 200 }, () => running), { ...running, succeededCount: 5 }],
    });
    const ended = await (await start(s.launcher)).ended;
    expect(ended.every((e) => e.ok)).toBe(true);
    expect(s.polls()).toBe(201);
    expect(s.elapsedMs()).toBe(200_000);
    expect(s.booking.renewed).toBe(3);
    expect(s.calls.some((c) => c.url.endsWith(":cancel"))).toBe(false);
  });

  it("keeps waiting through a passing failure of the state read", async () => {
    const s = setup({
      states: [{ taskCount: 5 }, "error", "error", { taskCount: 5, succeededCount: 5 }],
    });
    const ended = await (await start(s.launcher)).ended;
    expect(ended.every((e) => e.ok)).toBe(true);
  });

  it("gives up when the state cannot be read for two minutes, and says the tasks may still run", async () => {
    const s = setup({ states: ["error"] });
    const ended = await (await start(s.launcher, 3)).ended;
    expect(ended).toHaveLength(3);
    expect(ended.every((e) => !e.ok)).toBe(true);
    expect(ended[0]?.message).toContain("could not be read for 120 s");
    expect(ended[0]?.message).toContain("its tasks may still run");
    expect(s.booking.released).toBe(1);
  });

  it("releases the booking and names the job and the next step when the execution does not start", async () => {
    const s = setup({ runFails: "Job caelo-production-render was not found" });
    await expect(start(s.launcher)).rejects.toThrow(
      /could not start the Stage's render tasks \(Cloud Run job caelo-production-render\): .*was not found.*cms-provision upgrade/s,
    );
    expect(s.events).toEqual(["book", "run", "release"]);
  });

  it("starts nothing when the CPU cannot be booked", async () => {
    const s = setup({ bookFails: "job_capacity.book_render failed: connection refused" });
    await expect(start(s.launcher)).rejects.toThrow(
      "could not book CPU for the Stage's render tasks",
    );
    expect(s.calls).toHaveLength(0);
  });

  it("refuses a job name that is none", () => {
    expect(() =>
      cloudRunShardLauncher("caelo-production-render", {
        readBudget: async () => budget(14),
        book: async () => {
          throw new Error("unused");
        },
      }),
    ).toThrow("CAELO_RENDER_JOB is not a Cloud Run job name");
  });
});

describe("a failed task", () => {
  it("names the shard, where it ran and the next step; the other shards are ok", async () => {
    const s = setup({
      states: [{ taskCount: 3, succeededCount: 2, failedCount: 1, completionTime: "t" }],
      tasks: [
        task(0),
        task(1, { lastAttemptResult: { exitCode: 1, status: { code: 2, message: "exit 1" } } }),
        task(2, { conditions: [{ type: "Completed", state: "CONDITION_SUCCEEDED" }] }),
      ],
    });
    const ended = await (await start(s.launcher, 3)).ended;
    expect(ended.map((e) => e.ok)).toEqual([true, false, true]);
    const message = ended[1]?.message ?? "";
    expect(message).toContain("shard 1 failed in task caelo-production-render-x7k2p-task1");
    expect(message).toContain("execution caelo-production-render-x7k2p");
    expect(message).toContain("Cloud Run job caelo-production-render");
    expect(message).toContain("log: https://console.cloud.google.com/logs/viewer?task=1");
    expect(message).toContain("exit 1: a chunk failed, and its result in the run names the cause");
    expect(s.booking.released).toBe(1);
  });

  it("tells a shard that could not start from one that died", () => {
    const ends = shardEnds({
      job: JOB,
      execution: EXECUTION,
      shards: 3,
      stopped: false,
      tasks: [
        task(0, { lastAttemptResult: { exitCode: 2 } }),
        task(1, {
          lastAttemptResult: { status: { code: 9, message: "Memory limit of 2048 MiB exceeded" } },
          conditions: [{ type: "Completed", state: "CONDITION_FAILED" }],
        }),
        // Shard 2 never got a task.
      ],
    });
    expect(ends[0]?.message).toContain("exit 2: it could not start");
    expect(ends[0]?.message).toContain("cms-provision upgrade");
    expect(ends[1]?.message).toContain("Memory limit of 2048 MiB exceeded");
    expect(ends[1]?.message).toContain("Stage again");
    expect(ends[2]?.message).toContain("shard 2 has no task");
    expect(ends[2]?.message).toContain("Job capacity");
  });

  it("reads Cloud Run's JSON, which leaves out zeroes: task 0 has no index, exit 0 no exit code", () => {
    expect(taskSucceeded({ name: "t", completionTime: "t" })).toBe(true);
    expect(taskSucceeded({ name: "t", completionTime: "t", lastAttemptResult: {} })).toBe(true);
    expect(taskSucceeded({ name: "t" })).toBe(false);
    expect(
      taskSucceeded({ name: "t", completionTime: "t", lastAttemptResult: { exitCode: 1 } }),
    ).toBe(false);
    expect(
      taskSucceeded({ name: "t", completionTime: "t", lastAttemptResult: { termSignal: 9 } }),
    ).toBe(false);
    // The condition decides when a task carries one (a retried task that
    // succeeded keeps its last attempt's zero exit).
    expect(
      taskSucceeded({
        name: "t",
        lastAttemptResult: { exitCode: 1 },
        conditions: [{ type: "Completed", state: "CONDITION_SUCCEEDED" }],
      }),
    ).toBe(true);
    const ends = shardEnds({
      job: JOB,
      execution: EXECUTION,
      shards: 2,
      stopped: false,
      tasks: [task(0), task(1)],
    });
    expect(ends).toEqual([
      { shard: 0, ok: true },
      { shard: 1, ok: true },
    ]);
  });

  it("still answers when the tasks cannot be listed", async () => {
    const s = setup({
      states: [{ taskCount: 3, succeededCount: 1, failedCount: 2, completionTime: "t" }],
      tasks: "error",
    });
    const ended = await (await start(s.launcher, 3)).ended;
    expect(ended.every((e) => !e.ok)).toBe(true);
    expect(ended[0]?.message).toContain("ended with 2 failed and 0 cancelled of 3 tasks");
  });

  it("knows when an execution has ended", () => {
    expect(executionEnded({ taskCount: 5, succeededCount: 3 })).toBe(false);
    expect(executionEnded({})).toBe(false);
    expect(
      executionEnded({ taskCount: 5, succeededCount: 3, failedCount: 1, cancelledCount: 1 }),
    ).toBe(true);
    expect(executionEnded({ completionTime: "t" })).toBe(true);
  });
});

describe("stopping a run", () => {
  it("cancels the execution at once, waits for its end and says the shards were stopped", async () => {
    const abort = new AbortController();
    const s = setup({
      states: [{ taskCount: 3, succeededCount: 1 }],
      afterCancel: { taskCount: 3, succeededCount: 1, cancelledCount: 2, completionTime: "t" },
      tasks: [
        task(0),
        { name: `${EXECUTION}/tasks/t1`, index: 1 },
        { name: `${EXECUTION}/tasks/t2`, index: 2 },
      ],
      onPoll: (poll) => {
        if (poll === 3) abort.abort();
      },
    });
    const ended = await (await start(s.launcher, 3, abort.signal)).ended;
    expect(s.calls.filter((c) => c.url.endsWith(":cancel"))).toEqual([
      { method: "POST", url: `https://run.googleapis.com/v2/${EXECUTION}:cancel`, body: {} },
    ]);
    // The shard that had finished stays ok; the others were stopped.
    expect(ended.map((e) => e.ok)).toEqual([true, false, false]);
    expect(ended[1]?.message).toContain("shard 1 was stopped with its run");
    expect(s.events.at(-1)).toBe("release");
  });

  it("stops waiting for a cancelled execution after half a minute", async () => {
    const abort = new AbortController();
    const s = setup({
      // Cloud Run keeps reporting it as running.
      states: [{ taskCount: 3 }],
      tasks: [],
      onPoll: (poll) => {
        if (poll === 1) abort.abort();
      },
    });
    const ended = await (await start(s.launcher, 3, abort.signal)).ended;
    expect(ended.every((e) => !e.ok)).toBe(true);
    expect(ended[0]?.message).toContain("was stopped with its run");
    expect(s.elapsedMs()).toBeGreaterThanOrEqual(30_000);
    expect(s.elapsedMs()).toBeLessThanOrEqual(31_000);
    expect(s.booking.released).toBe(1);
  });

  it("starts nothing for a run that was stopped already", async () => {
    const abort = new AbortController();
    abort.abort();
    const s = setup();
    const ended = await (await start(s.launcher, 3, abort.signal)).ended;
    expect(ended.map((e) => e.message)).toEqual(
      Array.from({ length: 3 }, () => "the run was stopped before its render tasks started"),
    );
    expect(s.calls).toHaveLength(0);
    expect(s.booked).toHaveLength(0);
  });

  it("never rejects `ended`, whatever Cloud Run answers", async () => {
    const abort = new AbortController();
    const s = setup({
      states: ["error"],
      tasks: "error",
      onPoll: (poll) => {
        if (poll === 2) abort.abort();
      },
    });
    const ended = await (await start(s.launcher, 2, abort.signal)).ended;
    expect(ended).toHaveLength(2);
    expect(ended.every((e) => !e.ok && typeof e.message === "string")).toBe(true);
  });
});
