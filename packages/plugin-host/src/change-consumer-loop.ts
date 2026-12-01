// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the wake-up loop of the plugins' journal consumers: every
 * declared change consumer (change-consumers.ts) and, since #1843, the
 * content feed's draft feed (content-feed/draft.ts), drained together on
 * every journal NOTIFY, request start (a due retry) and scheduler tick.
 * Apart from the consumer operations so the draft feed, which runs on
 * them, is not part of their module.
 */

import type { DatabaseAdapter, ListenHandle, OperationRegistry } from "@caelo-cms/query-api";
import { JOURNAL_CHANNEL } from "@caelo-cms/shared";
import { type DrainLimits, type DrainReport, drainOne } from "./change-consumers.js";
import { drainDraftFeed } from "./content-feed/draft.js";
import { isPluginDisabled, type LoadedPlugin, loadedPlugins } from "./dispatch.js";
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
 * Run every active plugin's change consumer once, to the end of what the
 * journal holds (bounded per call). Safe from any instance at any time: the
 * claim lets one instance run a consumer while the others skip it.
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
): Promise<DrainReport[]> {
  const reports: DrainReport[] = [];
  for (const plugin of loadedPlugins.all()) {
    if (!plugin.definition.changeConsumer || isPluginDisabled(plugin.slug)) continue;
    if (only !== undefined && plugin.slug !== only) continue;
    if (waiting?.(plugin)) continue;
    reports.push(await drainOne(infra.adapter, infra.registry, plugin, limits));
  }
  // #1843 — the draft feed's subscribers, drained together: one read of the
  // changed items per batch for all of them (content-feed/draft.ts).
  reports.push(...(await drainDraftFeed(infra, limits, only, waiting)));
  return reports;
}

/** A running consumer loop; `stop` unlistens. */
export interface ChangeConsumersHandle {
  stop(): Promise<void>;
  /** Run a drain now and wait for it (activation, the scheduler tick, tests). */
  drain(): Promise<void>;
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
 * one, still drains on every wake-up. The failed batch stays uncommitted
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
  function wake(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        // One drain per burst: the commits of one agent turn arrive within
        // milliseconds of each other.
        await new Promise((resolve) => setTimeout(resolve, WAKE_COALESCE_MS));
        do {
          again = false;
          // This round serves every retry that is due; it schedules again
          // whatever is still waiting (a backoff, a claim held elsewhere).
          retryAt = null;
          forgetStale();
          const now = Date.now();
          const reports = await drainChangeConsumers(infra, undefined, limits, (plugin) =>
            isWaiting(plugin, now),
          );
          for (const r of reports) settle(r);
          if (reports.some((r) => r.more)) again = true;
          const waits = reports.flatMap((r) => (r.retryInMs !== undefined ? [r.retryInMs] : []));
          if (waits.length > 0) scheduleRetry(Math.min(...waits));
        } while (again);
        scheduleBackoffRetry();
        loopFailureRetryMs = retryMinMs;
      } catch (thrown) {
        console.error("[plugin-host] draining the change consumers failed", thrown);
        scheduleRetry(loopFailureRetryMs);
        loopFailureRetryMs = Math.min(loopFailureRetryMs * 2, retryMaxMs);
      } finally {
        running = null;
      }
    })();
    return running;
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
      for (const slug of [...backoffs.keys()]) clearBackoff(slug);
    },
    drain: wake,
    resumeIfDue(now = Date.now()) {
      if (stopped || retryAt === null || retryAt > now) return false;
      void wake();
      return true;
    },
    backingOff: () => [...backoffs.keys()].sort(),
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
 * #1361 — the scheduler tick's drain of every change consumer, waited for,
 * so a quiet site delivers what no request or NOTIFY ran: a due retry, a
 * consumer another instance's claim held, a wake-up the LISTEN missed. A
 * consumer in its failure backoff still waits it out.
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
