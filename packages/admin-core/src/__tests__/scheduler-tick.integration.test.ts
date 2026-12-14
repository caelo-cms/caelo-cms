// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1140 — the scheduler tick against a real Postgres: the due-table
 * ops (migration 0550) and `runSchedulerTick`.
 *
 *   - a new task is due at once; after a run it is due again after its
 *     cadence (minus the slack), not earlier;
 *   - concurrent ticks run a task once (the claim);
 *   - a failing task is recorded and does not stop the tick;
 *   - a cron task's next due time is its next occurrence;
 *   - the budget defers the rest to the next tick, unclaimed;
 *   - a run that outlives its lease keeps the lease (no second run);
 *   - finishing a task another tick took over is refused;
 *   - only the system actor reaches the due-table.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import {
  DUE_READ_MAX_KEYS,
  SCHEDULED_TASK_KEY,
  SCHEDULED_TASK_KEY_SQL,
} from "../ops/scheduled_tasks.js";
import { pluginBatchTaskKey } from "../plugin-batches/triggers.js";
import { registerAdminOps } from "../register.js";
import type { ScheduledTask } from "../scheduler/task.js";
import { TASK_DUE_SLACK_SECONDS } from "../scheduler/task.js";
import { runSchedulerTick } from "../scheduler/tick.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const PFX = "core:t1140-";
const SYSTEM = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system" as const,
  requestId: "t1140",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

async function asSystem<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return await fn(tx as unknown as SQL);
    });
  } finally {
    await sql.end();
  }
}

interface Row {
  task_key: string;
  due_in_s: number;
  lease_holder: string | null;
  last_outcome: string | null;
  last_error: string | null;
}

async function row(key: string): Promise<Row | undefined> {
  const rows = (await asSystem(
    (tx) => tx`
      SELECT task_key, extract(epoch FROM next_due_at - now())::float AS due_in_s,
             lease_holder, last_outcome, last_error
      FROM scheduled_tasks WHERE task_key = ${key}`,
  )) as Row[];
  return rows[0];
}

function counting(
  key: string,
  cadence: ScheduledTask["cadence"],
  body: () => Promise<string | undefined> = async () => undefined,
  leaseSeconds = 60,
): ScheduledTask & { runs: () => number } {
  let runs = 0;
  return {
    key,
    cadence,
    leaseSeconds,
    run: async () => {
      runs += 1;
      return body();
    },
    runs: () => runs,
  };
}

const tick = (
  tasks: ScheduledTask[],
  holder = "test/1",
  extra: { budgetMs?: number; dueLookaheadMs?: number } = {},
) => runSchedulerTick({ adapter, registry, tasks, holder, log: () => undefined, ...extra });

beforeAll(() => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
});

beforeEach(async () => {
  await asSystem((tx) => tx`DELETE FROM scheduled_tasks WHERE task_key LIKE ${`${PFX}%`}`);
});

afterAll(async () => {
  await asSystem((tx) => tx`DELETE FROM scheduled_tasks WHERE task_key LIKE ${`${PFX}%`}`);
  await adapter.close();
});

describe("runSchedulerTick (#1140)", () => {
  it("runs a new task at once, then not again before its cadence", async () => {
    const hourly = counting(`${PFX}hourly`, { everySeconds: 3600 }, async () => "swept 3");
    const first = await tick([hourly]);
    expect(first.ran).toEqual([
      expect.objectContaining({ key: hourly.key, outcome: "ok", detail: "swept 3" }),
    ]);
    const r = await row(hourly.key);
    expect(r?.last_outcome).toBe("ok");
    expect(r?.lease_holder).toBeNull();
    // Due again after the cadence minus the slack, counted from the start.
    expect(r?.due_in_s).toBeGreaterThan(3600 - TASK_DUE_SLACK_SECONDS - 5);
    expect(r?.due_in_s).toBeLessThanOrEqual(3600 - TASK_DUE_SLACK_SECONDS);

    const second = await tick([hourly]);
    expect(second.ran).toEqual([]);
    expect(second.notDue).toBe(1);
    expect(hourly.runs()).toBe(1);
  });

  it("a tick with nothing due asks the due-table once, not once per task (#1853)", async () => {
    // Thirty hourly tasks, run once so none is due on the next tick.
    const tasks = Array.from({ length: 30 }, (_, i) =>
      counting(`${PFX}idle-${i}`, { everySeconds: 3600 }),
    );
    expect((await tick(tasks)).ran).toHaveLength(30);

    const statements: string[] = [];
    const counted = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      onStatement: (statement) => statements.push(statement),
    });
    try {
      const idle = await runSchedulerTick({
        adapter: counted,
        registry,
        tasks,
        holder: "test/idle",
        log: () => undefined,
      });
      expect(idle.ran).toEqual([]);
      expect(idle.notDue).toBe(30);
    } finally {
      await counted.close();
    }
    // One statement names the due-table, whatever the number of tasks.
    expect(statements.filter((s) => s.includes("scheduled_tasks"))).toHaveLength(1);
    expect(tasks.every((t) => t.runs() === 1)).toBe(true);

    // A task the table has never seen is due at once, through the same read.
    const fresh = counting(`${PFX}idle-fresh`, { everySeconds: 3600 });
    const next = await tick([...tasks, fresh]);
    expect(next.ran.map((r) => r.key)).toEqual([fresh.key]);
    expect(next.notDue).toBe(30);
  });

  // No manifest limit bounds the number of plugin workers, and one due-read
  // takes at most DUE_READ_MAX_KEYS keys: more tasks than that must be
  // asked for in further reads, not fail the whole tick.
  it("asks for more tasks than one due-read takes in batches (#1853)", async () => {
    const tasks = Array.from({ length: 5 }, (_, i) =>
      counting(`${PFX}batch-${i}`, { everySeconds: 3600 }),
    );
    const statements: string[] = [];
    const counted = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      onStatement: (statement) => statements.push(statement),
    });
    try {
      const report = await runSchedulerTick({
        adapter: counted,
        registry,
        tasks,
        holder: "test/batch",
        log: () => undefined,
        dueReadBatch: 2,
      });
      expect(report.ran.map((r) => [r.key, r.outcome])).toEqual(tasks.map((t) => [t.key, "ok"]));
    } finally {
      await counted.close();
    }
    // Three reads of two, two and one key: every task was asked for once.
    expect(statements.filter((s) => s.includes("WITH given AS"))).toHaveLength(3);
    expect(tasks.every((t) => t.runs() === 1)).toBe(true);
    // The op itself refuses a longer list, so the batches are what keep
    // the tick going.
    const tooMany = await execute(registry, adapter, SYSTEM, "scheduled_tasks.due", {
      taskKeys: Array.from({ length: DUE_READ_MAX_KEYS + 1 }, (_, i) => `${PFX}x-${i}`),
      withinSeconds: 0,
    });
    expect(tooMany.ok).toBe(false);
  });

  // The due-read is a filter only. Deciding at the tick's start what is
  // due put a task off to the next tick when a slow task ran ahead of it
  // (a 5-minute task behind a minute of SMTP timeouts ran every 10).
  it("claims a task that turns due while a slow task ahead of it runs (#1853)", async () => {
    const slow = counting(`${PFX}slow`, { everySeconds: 0 }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      return undefined;
    });
    const behind = counting(`${PFX}behind`, { everySeconds: 3600 });
    expect((await tick([slow, behind])).ran).toHaveLength(2);
    const dueIn = (seconds: number) =>
      asSystem(
        (tx) => tx`
          UPDATE scheduled_tasks SET next_due_at = now() + make_interval(secs => ${seconds})
           WHERE task_key = ${behind.key}`,
      );

    // Due in one second, inside the read's lookahead: listed, then claimed
    // once the slow task is done and it is due.
    await dueIn(1);
    const within = await tick([slow, behind]);
    expect(within.ran.map((r) => r.key)).toEqual([slow.key, behind.key]);

    // Due in two seconds with a lookahead of one: not listed at the start,
    // but the tick reads again after the slow task and claims it then.
    await dueIn(2);
    const reread = await tick([slow, behind], "test/1", { dueLookaheadMs: 1000 });
    expect(reread.ran.map((r) => r.key)).toEqual([slow.key, behind.key]);
    expect(behind.runs()).toBe(3);

    // Due in an hour: skipped, and nobody claims it.
    await dueIn(3600);
    const later = await tick([slow, behind]);
    expect(later.ran.map((r) => r.key)).toEqual([slow.key]);
    expect(later.notDue).toBe(1);
  }, 30_000);

  // 0550's CHECK refuses [:cntrl:] in a worker's name, which under a UTF-8
  // locale is more than the ASCII controls. The due-read writes every
  // unseen key in one statement, so one refused key failed that statement
  // and with it every task of every tick.
  it("a key the due-table refuses is reported and stops no other task (#1853)", async () => {
    const good = counting(`${PFX}good`, { everySeconds: 0 });
    // A tab: every locale's [:cntrl:] holds it.
    const refusedKey = "plugin:t1140/drain\tsends";
    const refused = counting(refusedKey, { everySeconds: 0 });
    const lines: string[] = [];
    const report = await runSchedulerTick({
      adapter,
      registry,
      tasks: [refused, good],
      holder: "test/refused",
      log: (line) => lines.push(line),
    });
    expect(good.runs()).toBe(1);
    expect(refused.runs()).toBe(0);
    expect(report.ran.map((r) => [r.key, r.outcome])).toEqual([
      [refusedKey, "failed"],
      [good.key, "ok"],
    ]);
    expect(lines.join("\n")).toContain("the due-table refuses this key");
    expect(await row(refusedKey)).toBeUndefined();

    // The rule in code refuses what any locale's [:cntrl:] can hold, so
    // such a worker is left out (and logged) before it reaches the tick:
    // a C1 control, a line separator, a zero-width joiner.
    for (const name of ["a\u0085b", "a\u2028b", "a\u200db", "a\tb", "a/b"]) {
      expect(SCHEDULED_TASK_KEY.test(`plugin:t1140/${name}`)).toBe(false);
    }
    expect(SCHEDULED_TASK_KEY.test("plugin:t1140/drain sends ü")).toBe(true);
    // What the database makes of them depends on its locale. Whatever it
    // refuses, the rule in code refuses too, so a key that passes in code
    // is one the table takes.
    const asked = ["plugin:t1140/drain sends ü", "plugin:t1140/a\u0085b", "plugin:t1140/a\u2028b"];
    const answer = await execute(registry, adapter, SYSTEM, "scheduled_tasks.due", {
      taskKeys: asked,
      withinSeconds: 0,
    });
    if (!answer.ok) throw new Error(JSON.stringify(answer.error));
    const value = answer.value as { due: string[]; refused: string[] };
    expect(value.due).toContain("plugin:t1140/drain sends ü");
    expect([...value.due, ...value.refused].sort()).toEqual([...asked].sort());
    for (const key of value.refused) expect(SCHEDULED_TASK_KEY.test(key)).toBe(false);
    console.log(
      `[scheduler-tick test] this database's [:cntrl:] refuses ${value.refused.length} of the two non-ASCII names`,
    );
    await asSystem((tx) => tx`DELETE FROM scheduled_tasks WHERE task_key LIKE 'plugin:t1140/%'`);
  });

  // A zero-width space is a format character (Cf): the code's rule refuses
  // it, while the table's [:cntrl:] under a glibc locale lets it through.
  // The due-read judges by the table's rule, so such a key was listed as
  // due, its claim (the code's rule) was refused, and the throw ended the
  // tick: every task after it was skipped, on every tick.
  it("a key only the code's rule refuses is reported and stops no other task (#1853)", async () => {
    const before = counting(`${PFX}zw-before`, { everySeconds: 0 });
    const zeroWidthKey = "plugin:t1140/drain​sends";
    const zeroWidth = counting(zeroWidthKey, { everySeconds: 0 });
    const after = counting(`${PFX}zw-after`, { everySeconds: 0 });
    const lines: string[] = [];
    const report = await runSchedulerTick({
      adapter,
      registry,
      tasks: [before, zeroWidth, after],
      holder: "test/zero-width",
      log: (line) => lines.push(line),
    });
    expect(report.ran.map((r) => [r.key, r.outcome])).toEqual([
      [zeroWidthKey, "failed"],
      [before.key, "ok"],
      [after.key, "ok"],
    ]);
    expect(zeroWidth.runs()).toBe(0);
    expect(lines.join("\n")).toContain("the due-table refuses this key");
    // Never asked for, so never written; and its claim would be refused.
    expect(await row(zeroWidthKey)).toBeUndefined();
    const claim = await execute(registry, adapter, SYSTEM, "scheduled_tasks.claim", {
      taskKey: zeroWidthKey,
      holder: "test/zero-width",
      leaseSeconds: 60,
    });
    expect(claim.ok).toBe(false);
  });

  // No single task's bookkeeping may stop the tick: a claim or a finish
  // that fails for one task is that task's failed run.
  it("a failed claim or finish of one task is its failed run, and the tick goes on (#1853)", async () => {
    // The claim refuses a lease under 10 s.
    const badLease = counting(`${PFX}bad-lease`, { everySeconds: 0 }, async () => undefined, 5);
    // Another tick takes the lease over while this one runs: the finish
    // is refused.
    const stolen = counting(`${PFX}stolen`, { everySeconds: 0 }, async () => {
      await asSystem(
        (tx) =>
          tx`UPDATE scheduled_tasks SET lease_holder = 'test/other' WHERE task_key = ${`${PFX}stolen`}`,
      );
      return "done";
    });
    const last = counting(`${PFX}last`, { everySeconds: 0 });
    const report = await tick([badLease, stolen, last], "test/bookkeeping");
    expect(report.ran.map((r) => [r.key, r.outcome])).toEqual([
      [badLease.key, "failed"],
      [stolen.key, "failed"],
      [last.key, "ok"],
    ]);
    expect(report.ran[0]?.detail).toContain("its claim failed, so it did not run");
    expect(badLease.runs()).toBe(0);
    expect(report.ran[1]?.detail).toContain("ran (ok), but its outcome was not recorded");
    expect(stolen.runs()).toBe(1);
    expect(last.runs()).toBe(1);
  });

  it("#1998 — a task that says it is idle is neither claimed nor run: an idle tick pays nothing for it", async () => {
    let idle = true;
    const sometimes = { ...counting(`${PFX}sometimes`, { everySeconds: 0 }), idle: () => idle };
    const quiet = await tick([sometimes]);
    expect(quiet.ran).toEqual([]);
    expect(quiet.notDue).toBe(1);
    expect(sometimes.runs()).toBe(0);
    const r = await row(sometimes.key);
    expect(r?.lease_holder ?? null).toBeNull();
    expect(r?.last_outcome ?? null).toBeNull();
    idle = false;
    expect((await tick([sometimes])).ran.map((x) => x.key)).toEqual([sometimes.key]);
    expect(sometimes.runs()).toBe(1);
  });

  it("#1998 — a run is told when the tick's budget ends (or its lease, if sooner)", async () => {
    const deadlines: number[] = [];
    const told = (key: string, leaseSeconds: number): ScheduledTask => ({
      key,
      cadence: { everySeconds: 0 },
      leaseSeconds,
      run: async ({ deadline }) => {
        deadlines.push(deadline);
        return undefined;
      },
    });
    const before = Date.now();
    await tick([told(`${PFX}told-budget`, 600), told(`${PFX}told-lease`, 10)], "test/1", {
      budgetMs: 120_000,
    });
    expect(deadlines).toHaveLength(2);
    const [budgetEnd = 0, leaseEnd = 0] = deadlines;
    // The tick's budget, counted from its start.
    expect(budgetEnd).toBeGreaterThanOrEqual(before + 120_000);
    expect(budgetEnd).toBeLessThanOrEqual(Date.now() + 120_000);
    // A lease shorter than what the budget has left ends the run first.
    expect(leaseEnd).toBeLessThanOrEqual(Date.now() + 10_000);
  });

  it("an every-tick task runs on every tick", async () => {
    const each = counting(`${PFX}each`, { everySeconds: 0 });
    await tick([each]);
    await tick([each]);
    expect(each.runs()).toBe(2);
  });

  it("concurrent ticks run a task once", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = counting(`${PFX}slow`, { everySeconds: 600 }, async () => {
      await gate;
      return undefined;
    });
    const a = tick([slow], "instance-a/1");
    // Let the first tick claim and start it.
    await Bun.sleep(200);
    const b = await tick([slow], "instance-b/1");
    expect(b.ran).toEqual([]);
    expect(b.notDue).toBe(1);
    release();
    expect((await a).ran.map((r) => r.outcome)).toEqual(["ok"]);
    expect(slow.runs()).toBe(1);
  });

  it("a failing task is recorded and the tick goes on", async () => {
    const broken = counting(`${PFX}broken`, { everySeconds: 3600 }, async () => {
      throw new Error("the provider said no");
    });
    const fine = counting(`${PFX}fine`, { everySeconds: 3600 });
    const report = await tick([broken, fine]);
    expect(report.ran.map((r) => [r.key, r.outcome])).toEqual([
      [broken.key, "failed"],
      [fine.key, "ok"],
    ]);
    const r = await row(broken.key);
    expect(r?.last_outcome).toBe("failed");
    expect(r?.last_error).toBe("the provider said no");
    // Retried at its next due time, not on the next tick.
    expect(r?.due_in_s).toBeGreaterThan(3000);
  });

  it("a cron task is due at its next occurrence", async () => {
    const next = new Date(Date.now() + 42 * 60 * 1000);
    const cron = counting(`${PFX}cron`, { nextAfter: () => next });
    await tick([cron]);
    const r = await row(cron.key);
    expect(Math.abs((r?.due_in_s ?? 0) - 42 * 60)).toBeLessThan(5);
  });

  it("the budget defers the remaining tasks, unclaimed", async () => {
    const first = counting(`${PFX}budget-1`, { everySeconds: 0 }, async () => {
      await Bun.sleep(30);
      return undefined;
    });
    const later = counting(`${PFX}budget-2`, { everySeconds: 0 });
    const report = await tick([first, later], "test/1", { budgetMs: 10 });
    expect(report.ran.map((r) => r.key)).toEqual([first.key]);
    expect(report.deferred).toEqual([later.key]);
    expect(later.runs()).toBe(0);
    // Never claimed: the tick's due read wrote its row (#1853), but no
    // lease and no run, and it is still due. The next tick runs it.
    const deferred = await row(later.key);
    expect(deferred?.lease_holder).toBeNull();
    expect(deferred?.last_outcome).toBeNull();
    expect(deferred?.due_in_s).toBeLessThanOrEqual(0);
    expect((await tick([later])).ran.map((r) => r.key)).toEqual([later.key]);
  });

  it("a run that outlives its lease keeps the lease, so no other tick starts it again", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // The shortest lease the claim takes; the tick stops waiting after it.
    const stuck = counting(
      `${PFX}stuck`,
      { everySeconds: 0 },
      async () => {
        await gate;
        return undefined;
      },
      10,
    );
    try {
      const report = await tick([stuck], "test/stuck");
      expect(report.ran.map((r) => r.outcome)).toEqual(["timed_out"]);
      // Not finished: the lease stands until it expires.
      expect((await row(stuck.key))?.lease_holder).toBe("test/stuck");
    } finally {
      release();
    }
  }, 20_000);

  it("finishing a task another tick took over is refused", async () => {
    const key = `${PFX}taken`;
    const claim = await execute(registry, adapter, SYSTEM, "scheduled_tasks.claim", {
      taskKey: key,
      holder: "old/1",
      leaseSeconds: 10,
    });
    expect(claim.ok && (claim.value as { claimed: boolean }).claimed).toBe(true);
    // The lease expired and another tick took it.
    await asSystem(
      (tx) =>
        tx`UPDATE scheduled_tasks SET lease_until = now() - interval '1 second' WHERE task_key = ${key}`,
    );
    const retaken = await execute(registry, adapter, SYSTEM, "scheduled_tasks.claim", {
      taskKey: key,
      holder: "new/1",
      leaseSeconds: 10,
    });
    expect(retaken.ok && (retaken.value as { claimed: boolean }).claimed).toBe(true);
    const late = await execute(registry, adapter, SYSTEM, "scheduled_tasks.finish", {
      taskKey: key,
      holder: "old/1",
      outcome: "ok",
      error: null,
      durationMs: 5,
      afterSeconds: 60,
      at: null,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(JSON.stringify(late.error)).toContain("no longer leased by old/1");
    expect((await row(key))?.lease_holder).toBe("new/1");
  });

  it("refuses a finish with both or neither next-due field", async () => {
    const base = {
      taskKey: `${PFX}shape`,
      holder: "h/1",
      outcome: "ok",
      error: null,
      durationMs: 1,
    };
    for (const next of [
      { afterSeconds: null, at: null },
      { afterSeconds: 5, at: new Date().toISOString() },
    ]) {
      const r = await execute(registry, adapter, SYSTEM, "scheduled_tasks.finish", {
        ...base,
        ...next,
      });
      expect(r.ok).toBe(false);
    }
  });

  it("refuses keys that are not core:, plugin: or plugin-batch: keys", async () => {
    const r = await execute(registry, adapter, SYSTEM, "scheduled_tasks.claim", {
      taskKey: "anything",
      holder: "h/1",
      leaseSeconds: 10,
    });
    expect(r.ok).toBe(false);
  });

  // Migration 1020: before it, the table's CHECK refused every scheduled
  // batch key, so no scheduled plugin batch ever ran.
  it("runs a scheduled plugin batch's task under its plugin-batch: key", async () => {
    const key = pluginBatchTaskKey("t1140-batch", "learn");
    try {
      const t = counting(key, { everySeconds: 3600 });
      await tick([t]);
      expect(t.runs()).toBe(1);
      expect((await row(key))?.last_outcome).toBe("ok");
    } finally {
      await asSystem((tx) => tx`DELETE FROM scheduled_tasks WHERE task_key = ${key}`);
    }
  });

  // The due-read filters keys with this rule in SQL; it must be the
  // table's CHECK, or a key one accepts fails the other's statement.
  it("SCHEDULED_TASK_KEY_SQL is the table's CHECK, letter for letter", async () => {
    const rows = (await asSystem(
      (tx) => tx`
        SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'scheduled_tasks'::regclass AND conname = 'scheduled_tasks_task_key_check'`,
    )) as { def: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.def).toBe(`CHECK ((task_key ~ '${SCHEDULED_TASK_KEY_SQL}'::text))`);
  });

  it("only the system actor runs the due-table ops", async () => {
    for (const actorKind of ["human", "ai"] as const) {
      const r = await execute(
        registry,
        adapter,
        { ...SYSTEM, actorKind },
        "scheduled_tasks.claim",
        { taskKey: `${PFX}scope`, holder: "h/1", leaseSeconds: 10 },
      );
      expect(r.ok).toBe(false);
    }
  });

  it("RLS hides the due-table from every session but the system's", async () => {
    await tick([counting(`${PFX}rls`, { everySeconds: 3600 })]);
    const sql = new SQL(ADMIN_URL as string);
    try {
      const seen = (await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'human'");
        return await tx`SELECT task_key FROM scheduled_tasks WHERE task_key = ${`${PFX}rls`}`;
      })) as unknown[];
      expect(seen).toHaveLength(0);
    } finally {
      await sql.end();
    }
  });
});
