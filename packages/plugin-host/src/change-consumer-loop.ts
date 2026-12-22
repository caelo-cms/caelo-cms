// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the wake-up loop of the plugins' journal consumers: since
 * #1843 the content feed's draft subscriptions (content-feed/draft.ts),
 * drained together on every journal NOTIFY, request start (a due retry)
 * and scheduler tick. Apart from the consumer operations
 * (change-consumers.ts) so the draft feed, which runs on them, is not part
 * of their module.
 */

import type { DatabaseAdapter, ListenHandle, OperationRegistry } from "@caelo-cms/query-api";
import { JOURNAL_CHANNEL } from "@caelo-cms/shared";
import {
  type DrainLimits,
  type DrainReport,
  ordinaryPassBudget,
  PASS_TICK_SLICE_MS,
  type PassBudget,
  wakePassBudget,
} from "./change-consumers.js";
import { drainDraftFeed } from "./content-feed/draft.js";
import { type LoadedPlugin, loadedPlugins } from "./dispatch.js";
import { setConsumerBackoff } from "./plugin-runtime-stats.js";

/** How long a wake-up waits for the rest of its burst before it drains. */
const WAKE_COALESCE_MS = 50;
/** How long after another instance's claim lapses the takeover retry is due. */
const TAKEOVER_SLACK_MS = 250;
/**
 * The retry of a consumer whose drain failed: due 1 s later, doubling to at
 * most 5 minutes, reset by its next drain without an error. Bounded in
 * interval, not in attempts: the consumer must deliver eventually, and
 * every failure is recorded (#1008). Per consumer (#1390), and it gates the
 * NOTIFY wake-ups too — see {@link startChangeConsumers}. A due retry runs
 * at the next request start or scheduler tick (#1361).
 */
const FAILURE_RETRY_MIN_MS = 1_000;
const FAILURE_RETRY_MAX_MS = 5 * 60_000;

/**
 * Run every active plugin's journal consumer (its draft feed) once, to the
 * end of what the journal holds (bounded per call). Safe from any instance
 * at any time: the claim lets one instance run a consumer while the others
 * skip it. The draft feed's subscribers are drained together: one read of
 * the changed items per batch for all of them.
 *
 * @param only - limit to one plugin (tests and activation)
 * @param waiting - consumers to leave out of this drain (the wake-up loop's
 *   failure backoff); they get no report
 */
export async function drainChangeConsumers(
  infra: { readonly adapter: DatabaseAdapter; readonly registry: OperationRegistry },
  only?: string,
  limits: DrainLimits = {},
  waiting?: (plugin: LoadedPlugin) => boolean,
  pass?: PassBudget,
): Promise<DrainReport[]> {
  return drainDraftFeed(infra, limits, only, waiting, pass);
}

/** What the scheduler tick's run of the passes did ({@link ChangeConsumersHandle.continuePasses}). */
export interface PassContinuation {
  /** Drain rounds it ran. */
  readonly rounds: number;
  /** The plugins whose pass had work left when it stopped (the next tick goes on). */
  readonly passing: readonly string[];
}

/** A running consumer loop; `stop` unlistens. */
export interface ChangeConsumersHandle {
  stop(): Promise<void>;
  /**
   * Run a drain now, whatever tool calls hold the wake-ups and without the
   * wake-up's coalescing delay, and wait for a round that started after
   * this call (activation, the scheduler tick, the end of a held call, a
   * Stage after its merge, tests), and for the rounds after it while a
   * consumer has more left than one round's budget. A round already
   * running when it is called does not count: it may have read the journal
   * before the caller's commit.
   *
   * @param options.coalesce - wait the wake-up's coalescing delay first, so
   *   the NOTIFY of the caller's own commit, arriving just after, joins the
   *   same round instead of starting another (a Stage after its merge, a
   *   main-line write). Without it the round starts at once (the end of a
   *   held call, whose commits' wake-ups were held, and the tick).
   */
  drain(options?: { readonly coalesce?: boolean }): Promise<void>;
  /**
   * #1361 — run a drain when a retry came due (a failed consumer's backoff
   * ended, a claim another instance held lapsed): what a request start
   * calls, since no timer fires between requests. Does not wait for it.
   *
   * @param now - milliseconds since the epoch (tests)
   * @returns whether a drain was started
   */
  resumeIfDue(now?: number): boolean;
  /** The plugins whose consumer waits out a failure backoff here. */
  backingOff(): string[];
  /**
   * #1998 — run drain rounds while a draft-feed pass has work left, until
   * `until` (ms since the epoch): the scheduler tick's request gives the
   * passes the time the tick has left, so a pass over a large site ends in
   * a bounded number of ticks instead of a slice per wake-up. Each such
   * round gives a passing subscriber up to {@link PASS_TICK_SLICE_MS} and
   * hands over before its next chunk once a write, a Stage or a tool call
   * wants the loop; a caller's round runs a chunk per passing subscriber.
   * Nothing waits for the pass: a caller of {@link drain} is released after
   * its round as before. Does nothing (no round, no statement) when the last
   * round this process finished left no pass with work: an idle tick stays
   * free.
   */
  continuePasses(until: number): Promise<PassContinuation>;
  /** #1998 — whether the last round this process finished left a pass with work. */
  passesPending(): boolean;
}

/** A consumer whose last drain failed, waiting until `notBefore` (wake-up loop). */
interface ConsumerBackoff {
  /** The loaded plugin it belongs to: a reload (a new object) starts afresh. */
  readonly plugin: LoadedPlugin;
  readonly failures: number;
  readonly notBefore: number;
}

/** This process's wake-up loop ({@link startChangeConsumers}); null until it started. */
let activeLoop: ChangeConsumersHandle | null = null;
let startingLoop: Promise<ChangeConsumersHandle> | null = null;

/**
 * #1853 — how long a tool call may hold the wake-ups ({@link withChangeConsumersHeld})
 * before they run anyway: under twenty agents' overlapping tool calls the
 * holds rarely all end at once, and the consumers must not wait for that.
 */
export const CHANGE_CONSUMER_HOLD_MAX_MS = 10_000;

/**
 * The holds of this process's wake-ups: how many are open, and the
 * wake-ups that waited for them until a drain round covers them.
 *
 * A wake-up stays due until a round that started after it has finished
 * ({@link covered}): only such a round read the journal after the commit
 * that woke the loop. Until then its due time ({@link dueAt}) is what the
 * next request start or wake-up runs it by, so no round that read too early
 * can drop it, and the end of the last open hold asks for a drain once.
 */
export class ChangeConsumerHolds {
  #open = 0;
  /** The first wake-up that waited and that no finished round covered; null: none. */
  #waitingSince: number | null = null;
  /** The last such wake-up. */
  #lastWaited: number | null = null;
  /** A drain was asked for the waiting wake-ups and has not covered them yet. */
  #asked = false;

  constructor(private readonly maxMs: number = CHANGE_CONSUMER_HOLD_MAX_MS) {}

  /** A hold starts. */
  open(): void {
    this.#open += 1;
  }

  /**
   * A hold ends.
   *
   * @returns true when it was the last one and wake-ups wait that no drain
   *   was asked for yet: the caller drains now.
   */
  close(): boolean {
    this.#open -= 1;
    if (this.#open > 0 || this.#waitingSince === null || this.#asked) return false;
    this.#asked = true;
    return true;
  }

  /**
   * A wake-up arrives at `now`. While a hold is open it waits, at most
   * `maxMs` from the first wake-up that waited.
   *
   * @returns when the waiting wake-ups are due at the latest, or null when
   *   it runs now (no hold is open, or the cap is reached)
   */
  defer(now: number): number | null {
    if (this.#open > 0) {
      this.#waitingSince ??= now;
      const due = this.#waitingSince + this.maxMs;
      if (now < due) {
        this.#lastWaited = now;
        return due;
      }
    }
    if (this.#waitingSince !== null) this.#asked = true;
    return null;
  }

  /** When the waiting wake-ups are due at the latest; null when none waits. */
  dueAt(): number | null {
    return this.#waitingSince === null ? null : this.#waitingSince + this.maxMs;
  }

  /**
   * A drain round that started at `roundStartedAt` finished: the wake-ups
   * that waited before it are covered. One that waited after it stays due,
   * and the end of the last hold asks for its drain again.
   */
  covered(roundStartedAt: number): void {
    if (this.#waitingSince === null) return;
    this.#asked = false;
    if (this.#lastWaited !== null && this.#lastWaited >= roundStartedAt) return;
    this.#waitingSince = null;
    this.#lastWaited = null;
  }
}

const holds = new ChangeConsumerHolds();

/**
 * #1853 — run one tool call with this process's change-consumer wake-ups
 * held, and drain once when the last hold ends.
 *
 * A tool that writes in many transactions (`create_variant`: 72 plugin row
 * writes) woke the consumers after every commit, and how many drain rounds
 * ran meanwhile followed the timing of commits and drains (one round is
 * about 336 statements for the shipped plugins): the same call cost 4,000
 * or 5,000 statements, and main's flow budget failed on it. Held, the
 * call's changes are drained in one burst after it, so it costs the same
 * every time, and fewer rounds run.
 *
 * Not throttling (#1253): the work is the same, only its drain waits for
 * the end of the call that caused it. No timer ends a hold (#1140, CLAUDE.md
 * §11.B): a wake-up that has waited {@link CHANGE_CONSUMER_HOLD_MAX_MS}
 * runs at the next wake-up (the call's own next commit) or the next request
 * start, whatever holds are open, and the scheduler tick drains whatever
 * holds are open; so a long call (an image) or overlapping calls never
 * stall the consumers longer. The holds are per process: what must see the
 * consumers' state at once (a Stage's audit after its merge) drains itself
 * with {@link drainChangeConsumersNow}, which ignores them.
 *
 * The drain the end of a call starts begins at once, inside the call's
 * request (no coalescing delay): `onEndDrain` gets it, so a caller whose
 * request ends with the call (an MCP tool call) waits for it before it
 * answers (§11.B: a request-billed instance has no CPU after the response).
 */
export async function withChangeConsumersHeld<T>(
  work: () => Promise<T>,
  onEndDrain?: (drained: Promise<void>) => void,
): Promise<T> {
  holds.open();
  try {
    return await work();
  } finally {
    if (holds.close() && activeLoop) {
      const drained = activeLoop.drain();
      onEndDrain?.(drained);
    }
  }
}

/**
 * #1853 — drain this process's change consumers now, whatever tool calls
 * hold the wake-ups, and wait for a round that read after the caller's
 * commits. For writes whose consumer-derived state must be current at once
 * although a held call of another agent runs on this instance: a Stage
 * after its merge (its audit reads international-site's staleness marks),
 * Publish live, a revert, an approved main-line write.
 *
 * Without a loop in this process (tests, or before the boot started it)
 * nothing here defers a wake-up, so there is nothing to catch up: the
 * other instances' loops heard the commit's NOTIFY. A failed drain is the
 * loop's to retry (its backoff), never the caller's failure.
 */
export async function drainChangeConsumersNow(): Promise<void> {
  // The caller's own commit NOTIFYs this loop too: the coalescing delay
  // lets that wake-up join this round rather than start a second one.
  await activeLoop?.drain({ coalesce: true });
}

/**
 * Start the wake-up loop: every journal NOTIFY (and every reconnect of the
 * LISTEN connection) drains the consumers. Wake-ups during a drain run one
 * more drain after it, so none is lost and none runs twice at once here; a
 * consumer that ran out of its batch budget with changes left is drained
 * again right after the round, so a burst larger than the budget is
 * delivered without waiting for another write.
 *
 * #1390 — a consumer whose drain failed waits out its own backoff before it
 * runs again, whatever wakes the loop. Before, only a quiet site waited: on
 * searchVIU production (2026-11-03) every agent write's NOTIFY re-ran the
 * consent-manager's failing batch at once — a site-sized read that hit the
 * 60 s statement timeout each time, on a database already short of CPU.
 * This is the retry backoff of a failing batch, NOT throttling of healthy
 * work (#1253: healthy work is never held back programmatically): a
 * consumer without a failure, and every other consumer next to a failing
 * one, still drains on every wake-up. (#1853 — a wake-up an AI tool call
 * holds starts its drain when the call ends, or at the cap: the hold
 * changes when a drain starts, never what it drains;
 * {@link withChangeConsumersHeld}.) The failed batch stays uncommitted
 * (at least once is unchanged) and is retried once its time has come: at
 * the next wake-up, request start ({@link ChangeConsumersHandle.resumeIfDue})
 * or scheduler tick after that (#1361: never by a timer, which a
 * request-billed instance does not run between requests), so also on a
 * quiet site. The state is per instance and shown in plugin health
 * (plugin-runtime-stats.ts, written with the runtime heartbeat).
 */
export async function startChangeConsumers(
  infra: {
    readonly adapter: DatabaseAdapter;
    readonly registry: OperationRegistry;
  },
  limits: DrainLimits = {},
): Promise<ChangeConsumersHandle> {
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  const retryMinMs = limits.failureRetryMinMs ?? FAILURE_RETRY_MIN_MS;
  const retryMaxMs = limits.failureRetryMaxMs ?? FAILURE_RETRY_MAX_MS;
  // When the earliest retry is due: the lapse of a claim another instance
  // held when this one skipped its consumer, the end of a failed consumer's
  // backoff, or the retry of a drain that threw. Only a time — the next
  // request start or tick after it runs the drain.
  let retryAt: number | null = null;
  const backoffs = new Map<string, ConsumerBackoff>();
  // A drain that threw as a whole (not one consumer's failure, which its
  // report carries) retries everything with its own backoff.
  let loopFailureRetryMs = retryMinMs;
  function scheduleRetry(inMs: number): void {
    if (stopped) return;
    const at = Date.now() + Math.max(0, inMs) + TAKEOVER_SLACK_MS;
    if (retryAt === null || at < retryAt) retryAt = at;
  }
  function clearBackoff(slug: string): void {
    if (backoffs.delete(slug)) setConsumerBackoff(slug, null);
  }
  /** Drop the backoff of a plugin that is gone or was reloaded since it failed. */
  function forgetStale(): void {
    for (const [slug, b] of backoffs) {
      if (loadedPlugins.bySlug(slug) !== b.plugin) clearBackoff(slug);
    }
  }
  function isWaiting(plugin: LoadedPlugin, now: number): boolean {
    const b = backoffs.get(plugin.slug);
    return b !== undefined && b.plugin === plugin && b.notBefore > now;
  }
  function settle(report: DrainReport): void {
    if (report.error !== undefined) {
      const plugin = loadedPlugins.bySlug(report.slug);
      if (!plugin) return;
      const prev = backoffs.get(report.slug);
      const failures = (prev?.plugin === plugin ? prev.failures : 0) + 1;
      const delay = Math.min(retryMinMs * 2 ** Math.min(failures - 1, 30), retryMaxMs);
      const notBefore = Date.now() + delay;
      backoffs.set(report.slug, { plugin, failures, notBefore });
      setConsumerBackoff(report.slug, {
        consecutiveFailures: failures,
        nextRetryAt: new Date(notBefore).toISOString(),
        lastError: report.error.slice(0, 1000),
      });
      console.warn(
        `[plugin-host] change consumer of "${report.slug}" failed ${failures}x in a row; its batch is retried in ${delay} ms (other consumers keep running)`,
      );
    } else if (!report.skipped) {
      clearBackoff(report.slug);
    }
  }
  function scheduleBackoffRetry(): void {
    if (backoffs.size === 0) return;
    const earliest = Math.min(...[...backoffs.values()].map((b) => b.notBefore));
    scheduleRetry(earliest - Date.now());
  }
  // #1853 — rounds started and finished, so a caller can wait for a round
  // that read the journal after its own commit (`drain`).
  let roundsStarted = 0;
  let roundsFinished = 0;
  let inRound = false;
  // #1998 — until when the scheduler tick runs rounds on for the passes
  // (`continuePasses`); 0 when no tick does.
  let passUntil = 0;
  // #1998 — a wake-up or a caller of `drain` asked for a round: a round of
  // the tick's continuation in progress hands over before its next chunk,
  // and the next round is not one of the continuation. Only the
  // continuation itself leaves it unset.
  let wanted = false;
  // #1998 — a caller of `drain` arrived during the round: a round nobody
  // waited for hands over before its next chunk, so the caller's round
  // comes at once.
  let callerArrived = false;
  // #1998 — the reports of the last round that finished: whether a pass has
  // work left. Kept while the next round runs (a wake-up during the tick's
  // own drain starts one at once, and the tick must still see the pass);
  // cleared when a round throws, so a failing drain is not run on.
  let lastReports: readonly DrainReport[] = [];
  let roundWaiters: { readonly after: number; readonly resolve: () => void }[] = [];
  function releaseWaiters(all = false): void {
    const ready = roundWaiters.filter((w) => all || roundsFinished >= w.after);
    roundWaiters = roundWaiters.filter((w) => !ready.includes(w));
    for (const w of ready) w.resolve();
  }
  /** Run the drain rounds; `coalesce`: wait first, so a burst of commits drains once. */
  function run(coalesce: boolean): Promise<void> {
    if (running) {
      // A round in progress may have read before the caller's commit.
      if (inRound) again = true;
      return running;
    }
    running = (async () => {
      try {
        // One drain per burst: the commits of one agent turn arrive within
        // milliseconds of each other.
        if (coalesce) await new Promise((resolve) => setTimeout(resolve, WAKE_COALESCE_MS));
        do {
          again = false;
          // This round serves every retry that is due; it schedules again
          // whatever is still waiting (a backoff, a claim held elsewhere).
          retryAt = null;
          forgetStale();
          const now = Date.now();
          roundsStarted += 1;
          inRound = true;
          // #1998 — the passes' share of the round, by who waits for it
          // (PASS_TICK_SLICE_MS explains): the tick's continuation works
          // longest, a round nobody waits for 2 s, a round a caller waits
          // for one chunk.
          const forPasses = !wanted && now < passUntil;
          const awaited = roundWaiters.some((w) => w.after <= roundsStarted);
          wanted = false;
          callerArrived = false;
          const budget: PassBudget = forPasses
            ? {
                sliceMs: PASS_TICK_SLICE_MS,
                until: passUntil,
                yieldNow: () => wanted,
                atLeastOneChunk: false,
              }
            : awaited
              ? ordinaryPassBudget(limits)
              : wakePassBudget(limits, () => callerArrived);
          // A consumer with more than one round's budget left: a caller
          // waits until its backlog is drained, not only this round.
          let backlog = false;
          try {
            const reports = await drainChangeConsumers(
              infra,
              undefined,
              limits,
              (plugin) => isWaiting(plugin, now),
              budget,
            );
            lastReports = reports;
            for (const r of reports) settle(r);
            backlog = reports.some((r) => r.more);
            if (backlog) again = true;
            // #1998 — a pass with work left runs on while the tick's
            // request lasts. Not backlog: nobody waits for it.
            if (Date.now() < passUntil && reports.some((r) => r.rebuilding)) again = true;
            const waits = reports.flatMap((r) => (r.retryInMs !== undefined ? [r.retryInMs] : []));
            if (waits.length > 0) scheduleRetry(Math.min(...waits));
            // The wake-ups the holds deferred before this round read are served.
            holds.covered(now);
          } finally {
            inRound = false;
            roundsFinished += 1;
            if (!backlog) releaseWaiters();
          }
        } while (again);
        scheduleBackoffRetry();
        loopFailureRetryMs = retryMinMs;
      } catch (thrown) {
        // #1998 — a round that threw leaves no reports: no pass reads as
        // having work, so the tick's continuation stops and the retry
        // backoff decides the next round (Codex on #2000).
        lastReports = [];
        console.error("[plugin-host] draining the change consumers failed", thrown);
        scheduleRetry(loopFailureRetryMs);
        loopFailureRetryMs = Math.min(loopFailureRetryMs * 2, retryMaxMs);
      } finally {
        running = null;
        // A round that threw ended the loop: nobody waits for one that won't run.
        releaseWaiters(true);
      }
    })();
    return running;
  }
  /** A journal NOTIFY or a due retry: held while a tool call holds the wake-ups. */
  function wake(now: number = Date.now()): Promise<void> {
    // #1853 — a tool call holds the wake-ups; its end drains (withChangeConsumersHeld),
    // and the next request start runs them once they are due (resumeIfDue).
    if (holds.defer(now) !== null) return Promise.resolve();
    wanted = true;
    return run(true);
  }
  /** Drain now, ignoring the holds, and wait for a round that starts after this call. */
  function drainNow(options: { readonly coalesce?: boolean } = {}): Promise<void> {
    if (stopped) return Promise.resolve();
    // Rounds run one after the other: the next one to start is number
    // `roundsStarted + 1`, and it has finished once that many have.
    const done = new Promise<void>((resolve) => {
      roundWaiters.push({ after: roundsStarted + 1, resolve });
    });
    wanted = true;
    callerArrived = true;
    void run(options.coalesce === true);
    return done;
  }
  /** #1998 — see {@link ChangeConsumersHandle.continuePasses}. */
  async function continuePasses(until: number): Promise<PassContinuation> {
    const passingOf = (reports: readonly DrainReport[]) =>
      reports.filter((r) => r.rebuilding).map((r) => r.slug);
    // The tick drained a round just before (`core:plugin-change-consumers`):
    // without a pass left there is nothing to run on, and nothing is read.
    if (stopped || Date.now() >= until || passingOf(lastReports).length === 0)
      return { rounds: 0, passing: passingOf(lastReports) };
    const firstRound = roundsFinished;
    passUntil = Math.max(passUntil, until);
    try {
      // The loop runs rounds on while a pass has work and `passUntil` lasts;
      // a caller of `run` that arrives meanwhile shares those rounds. A pass
      // whose claim another instance held in the last round is that
      // instance's for the moment: the next tick takes it up again (no
      // timer here, CLAUDE.md §11.B Tier 5).
      while (!stopped && Date.now() < until && passingOf(lastReports).length > 0) {
        const before = roundsFinished;
        await run(false);
        // A round that threw ended the loop; its retry is the loop's.
        if (roundsFinished === before) break;
      }
    } finally {
      if (passUntil === until) passUntil = 0;
    }
    return { rounds: roundsFinished - firstRound, passing: passingOf(lastReports) };
  }
  // The consumers' cursors are the truth: a reconnect drains from them, so
  // the gap's changes are caught up, never lost.
  const handle: ListenHandle = await infra.adapter.listen("admin", JOURNAL_CHANNEL, {
    onNotify: () => void wake(),
    onListen: () => void wake(),
    onLost: (cause) =>
      console.warn("[plugin-host] the change-journal LISTEN connection dropped", cause),
  });
  const loop: ChangeConsumersHandle = {
    async stop() {
      stopped = true;
      retryAt = null;
      if (activeLoop === loop) activeLoop = null;
      await handle.unlisten();
      await running;
      releaseWaiters(true);
      for (const slug of [...backoffs.keys()]) clearBackoff(slug);
    },
    drain: drainNow,
    resumeIfDue(now = Date.now()) {
      if (stopped) return false;
      // A retry, or a wake-up the holds deferred, that came due.
      const heldDue = holds.dueAt();
      const due = (retryAt !== null && retryAt <= now) || (heldDue !== null && heldDue <= now);
      if (!due) return false;
      void wake(now);
      return true;
    },
    backingOff: () => [...backoffs.keys()].sort(),
    continuePasses,
    passesPending: () => lastReports.some((r) => r.rebuilding),
  };
  activeLoop = loop;
  return loop;
}

/**
 * This process's wake-up loop, started if it is not running yet (the admin
 * boot, and a scheduler tick on an instance whose boot could not start it);
 * concurrent callers share one start.
 */
export function ensureChangeConsumers(infra: {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}): Promise<ChangeConsumersHandle> {
  if (activeLoop) return Promise.resolve(activeLoop);
  startingLoop ??= startChangeConsumers(infra).finally(() => {
    startingLoop = null;
  });
  return startingLoop;
}

/**
 * #1361 — at the start of an admin request: run the drain a retry asked for
 * once its time has come (see {@link ChangeConsumersHandle.resumeIfDue}).
 * In-memory, so it costs nothing when nothing is due. Does not wait for the
 * drain: the request pays nothing for it, and what is left when the request
 * ends runs on with the next request's CPU, or the next tick's.
 *
 * @returns whether a drain was started
 */
export function resumeDueChangeConsumers(now: number = Date.now()): boolean {
  return activeLoop?.resumeIfDue(now) ?? false;
}

/**
 * #1998 — whether this process's last drain round left a draft-feed pass
 * with work (the scheduler tick's `core:draft-feed-passes` is idle
 * otherwise). In-memory: costs nothing.
 */
export function draftPassesPending(): boolean {
  return activeLoop?.passesPending() ?? false;
}

/**
 * #1998 — the scheduler tick's time for the draft feed's full passes: rounds
 * run on while a pass has work left, until `until` (what the tick has left
 * after its other tasks, `core:draft-feed-passes`). Free when no pass runs.
 *
 * @returns a one-line summary for the tick, or undefined when no pass ran
 */
export async function continueDraftPassesOnTick(
  infra: { readonly adapter: DatabaseAdapter; readonly registry: OperationRegistry },
  until: number,
): Promise<string | undefined> {
  const loop = await ensureChangeConsumers(infra);
  const r = await loop.continuePasses(until);
  if (r.rounds === 0) return undefined;
  return r.passing.length > 0
    ? `${r.rounds} round(s); the pass of ${r.passing.join(", ")} goes on at the next tick`
    : `${r.rounds} round(s); no pass left`;
}

/**
 * #1361 — the scheduler tick's drain of every change consumer, waited for,
 * so a quiet site delivers what no request or NOTIFY ran: a due retry, a
 * consumer another instance's claim held, a wake-up the LISTEN missed. A
 * consumer in its failure backoff still waits it out. #1853 — it drains
 * whatever tool calls hold the wake-ups: the tick is the backstop.
 *
 * @returns a one-line summary for the tick, or undefined when all is well
 */
export async function drainChangeConsumersOnTick(infra: {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}): Promise<string | undefined> {
  const loop = await ensureChangeConsumers(infra);
  await loop.drain();
  const waiting = loop.backingOff();
  return waiting.length > 0
    ? `${waiting.length} change consumer(s) wait out a failure backoff (${waiting.join(", ")}); plugin health shows why`
    : undefined;
}
