// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1839 — each plugin call of a running Stage audit runs at most
 * once at a time, and its answer serves every later report of that call.
 *
 * The audit's job asks the admin for each plugin call (`plugin-findings`)
 * and gives each call a budget (`PLUGIN_AUDIT_CALL_TIMEOUT_MS`). A plugin
 * operation cannot be cancelled, so a call the job stopped waiting for
 * keeps running here, and the job gives the attempt back. Its next attempt
 * used to ask for every call again: the same plugin work started next to
 * the copy still running, on the database that was already too busy to
 * answer in time, and each attempt was slower than the one before
 * (searchVIU on a db-f1-micro, 2026-12-01: three attempts of one audit,
 * each deferred on `plugin-findings`, while the next Stage's build waited
 * minutes for every read).
 *
 * Now a call is known by its audit run, plugin, label, the plugin release
 * that answers it and a digest of its arguments (`quality_audit_plugin_calls`,
 * ops/quality/plugin-calls.ts):
 *
 * - On this process a report of a call that runs joins it.
 * - A claim in the database says which process runs it; a report on
 *   another admin instance hears that it runs there, and the job waits
 *   on the recorded call instead of sending its arguments again.
 * - Its answer is recorded, so a later report — the next attempt's —
 *   gets it without running the plugin again.
 * - A call that failed leaves nothing behind: asked again, it runs again.
 *
 * The claim is renewed while the call runs, so a process that died frees
 * it when its lease runs out. Answers are the audit's own: the ops that end
 * or supersede it delete them; nothing expires on a timer.
 */

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { execute } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import { ActionStop, type AdminJobDeps, REPORTING_JOB_CTX } from "../reporting-jobs/kind.js";
import { JOB_TIMING } from "../reporting-jobs/protocol.js";
import { pluginCallDigest } from "./audit-job-wire.js";

/** This admin process, as a claim names it. */
const RUNNER = `${hostname().slice(0, 100)}:${process.pid}:${randomUUID()}`;

/**
 * How long a claim holds without a renewal. A renewal is a write on a
 * database that may be slow (that is when calls run long): several may be
 * late before another process could take the call over.
 */
const PLUGIN_CALL_LEASE_SECONDS = 300;

/** How often a running call renews its claim. */
const PLUGIN_CALL_RENEW_MS = 60_000;

/**
 * Past this a running call stops renewing its claim: no attempt of the
 * audit waits that long (`maxRunSeconds`), so a call still running is
 * hung, and holding its claim would keep every later attempt busy.
 */
const MAX_RENEW_MS = JOB_TIMING.quality_audit.maxRunSeconds * 1000;

/** The longest "ask again" a busy answer names. */
const MAX_RETRY_AFTER_SECONDS = 30;

/** The calls this process runs now, by audit run, plugin and call key. */
const running = new Map<string, Promise<unknown>>();

/**
 * The call's key: its label (readable in the table), the plugin release
 * that answers it, and the digest of its arguments (`pluginCallDigest`,
 * which the job computes alike). A call with other arguments under the
 * same label is another call; so is the same call to a release approved
 * while the audit ran, whose answers (its batch list first) the old
 * release's must not stand in for.
 *
 * @param release the plugin's release identity (plugin-host `siteAuditRelease`).
 */
export function pluginCallKey(label: string, release: string, args: unknown): string {
  return pluginCallKeyOf(label, release, pluginCallDigest(args));
}

/** {@link pluginCallKey} from the digest the job sent (`plugin-findings-recorded`). */
export function pluginCallKeyOf(label: string, release: string, argsDigest: string): string {
  const releaseKey = createHash("sha256").update(release).digest("hex").slice(0, 32);
  return `${label}@${releaseKey}#${argsDigest}`;
}

/** The answer of a call another admin process runs now: ask for it again later. */
export interface RunningElsewhere {
  readonly runningElsewhere: { readonly retryAfterSeconds: number };
}

/** What a later attempt hears about one plugin call (`plugin-findings-recorded`). */
export type RecordedPluginCall =
  | { readonly state: "answered"; readonly answer: unknown }
  | { readonly state: "running"; readonly retryAfterSeconds: number }
  | { readonly state: "unknown" };

/** Seconds until a claim with `leaseSeconds` left is worth asking about again. */
function retryAfter(leaseSeconds: number): number {
  return Math.max(1, Math.min(MAX_RETRY_AFTER_SECONDS, leaseSeconds));
}

/**
 * What the admin knows of a call of a running audit: its recorded answer,
 * that a process runs it now (and when to ask again), or nothing yet. A
 * later attempt asks this before it sends the call's arguments again, and
 * while the call runs it waits on this instead of sending them.
 *
 * @throws ActionStop when the audit is no longer running.
 */
export async function recordedPluginCall(
  deps: AdminJobDeps,
  ref: { readonly auditRunId: string; readonly slug: string; readonly callKey: string },
): Promise<RecordedPluginCall> {
  const r = await op<
    | { state: "answered"; answer: unknown }
    | { state: "running"; leaseSeconds: number }
    | { state: "unknown" }
    | { state: "ended"; status: string | null }
  >(deps, "quality_audits.recorded_plugin_call", {
    auditRunId: ref.auditRunId,
    pluginSlug: ref.slug,
    callKey: ref.callKey,
  });
  switch (r.state) {
    case "ended":
      throw ended(r.status);
    case "running":
      return { state: "running", retryAfterSeconds: retryAfter(r.leaseSeconds) };
    default:
      return r;
  }
}

function ended(status: string | null): ActionStop {
  return new ActionStop(
    `the audit is ${status ?? "gone"}, not running (a newer Stage's audit covers its pages)`,
  );
}

async function op<T>(deps: AdminJobDeps, name: string, input: unknown): Promise<T> {
  const r = await execute(deps.registry, deps.adapter, REPORTING_JOB_CTX, name, input);
  if (!r.ok) throw new Error(`${name} failed: ${describeError(r.error)}`);
  return r.value as T;
}

type Claim =
  | { readonly state: "claimed" }
  | { readonly state: "answered"; readonly answer: unknown }
  | { readonly state: "running"; readonly leaseSeconds: number }
  | { readonly state: "ended"; readonly status: string | null };

/** What {@link pluginCallOnce} needs besides the call itself. */
export interface PluginCallRef {
  readonly auditRunId: string;
  readonly slug: string;
  readonly label: string;
  /** The plugin's release identity (plugin-host `siteAuditRelease`). */
  readonly release: string;
  /** The arguments as the job sent them (before the admin adds its own). */
  readonly args: unknown;
}

/** How {@link pluginCallOnce} renews a running call's claim (tests shorten it). */
export interface PluginCallOptions {
  /** Time between renewals ({@link PLUGIN_CALL_RENEW_MS}). */
  readonly renewMs?: number;
}

/**
 * Run `call` for plugin call `ref` of a running audit, unless it runs or
 * ran already: join it on this process, answer {@link RunningElsewhere}
 * when another process runs it, or return its recorded answer.
 *
 * @param call runs the plugin and returns its validated answer. Its signal
 *   aborts when the call's claim is gone (#1843: the audit ended — a newer
 *   Stage superseded it — or another process took the call over): the
 *   plugin's running SQL is cancelled then, down to the statement.
 * @throws ActionStop when the audit is no longer running.
 * @throws whatever `call` throws (nothing is recorded then).
 */
export function pluginCallOnce<T>(
  deps: AdminJobDeps,
  ref: PluginCallRef,
  call: (signal: AbortSignal) => Promise<T>,
  options: PluginCallOptions = {},
): Promise<T | RunningElsewhere> {
  const callKey = pluginCallKey(ref.label, ref.release, ref.args);
  const memo = `${ref.auditRunId}\u0000${ref.slug}\u0000${callKey}`;
  const joined = running.get(memo);
  if (joined) return joined as Promise<T | RunningElsewhere>;
  const target = {
    auditRunId: ref.auditRunId,
    pluginSlug: ref.slug,
    callKey,
    runner: RUNNER,
  };
  const work = (async (): Promise<T | RunningElsewhere> => {
    const claim = await op<Claim>(deps, "quality_audits.claim_plugin_call", {
      ...target,
      leaseSeconds: PLUGIN_CALL_LEASE_SECONDS,
    });
    switch (claim.state) {
      case "answered":
        return claim.answer as T;
      case "ended":
        throw ended(claim.status);
      case "running":
        // An answer, not a refusal: the job then waits on the recorded
        // call instead of sending the arguments again (a 429 would make
        // its reporter re-upload a batch's facts on every retry).
        return { runningElsewhere: { retryAfterSeconds: retryAfter(claim.leaseSeconds) } };
      case "claimed":
        return runClaimed(deps, target, call, options.renewMs ?? PLUGIN_CALL_RENEW_MS);
    }
  })().finally(() => running.delete(memo));
  running.set(memo, work);
  return work;
}

/**
 * Run a claimed call, renewing its claim every `renewMs` until its record
 * is written, and record how it ended. A renewal still running skips the
 * next beat: on a slow database renewals would otherwise pile up, each
 * holding a connection of the pool this ledger protects.
 */
async function runClaimed<T>(
  deps: AdminJobDeps,
  target: { auditRunId: string; pluginSlug: string; callKey: string; runner: string },
  call: (signal: AbortSignal) => Promise<T>,
  renewMs: number,
): Promise<T> {
  const started = Date.now();
  // #1843 — aborted when a renewal finds the claim gone: nobody will take
  // this answer any more, so the plugin's SQL stops instead of running on.
  const abandoned = new AbortController();
  let renewing: Promise<unknown> | null = null;
  const renewal = setInterval(() => {
    if (Date.now() - started > MAX_RENEW_MS) {
      clearInterval(renewal);
      return;
    }
    if (renewing !== null) return;
    renewing = op<{ renewed: boolean }>(deps, "quality_audits.renew_plugin_call", {
      ...target,
      leaseSeconds: PLUGIN_CALL_LEASE_SECONDS,
    })
      .then(({ renewed }) => {
        if (!renewed)
          abandoned.abort(
            new Error(
              "the audit ended (a newer Stage superseded it) or another process took the call over",
            ),
          );
      })
      .catch((e: unknown) =>
        console.error(
          `[quality-audit] could not renew the claim of ${target.pluginSlug} (${target.callKey.split("@")[0]}):`,
          e instanceof Error ? e.message : e,
        ),
      )
      .finally(() => {
        renewing = null;
      });
  }, renewMs);
  // The claim holds until its record is written, not only until the
  // plugin answered: a record queued behind a busy database past the lease
  // would let another process start the same call meanwhile.
  try {
    let answer: T;
    try {
      answer = await call(abandoned.signal);
    } catch (e) {
      await finish(deps, target, null);
      throw e;
    }
    // #1843 — an audit that ended while the plugin ran (a newer Stage
    // superseded it) needs the answer no more: its job stops here instead
    // of running the rest of the audit.
    const endedAs = await finish(deps, target, answer);
    if (endedAs !== null) throw ended(endedAs);
    return answer;
  } finally {
    clearInterval(renewal);
  }
}

/**
 * Record the answer (or drop the claim of a failed call). A record that
 * fails costs only the reuse: this report still gets its answer, and the
 * claim frees itself when its lease runs out.
 *
 * @returns the audit's status when it is no longer running, else null.
 */
async function finish(
  deps: AdminJobDeps,
  target: { auditRunId: string; pluginSlug: string; callKey: string; runner: string },
  answer: unknown,
): Promise<string | null> {
  try {
    const r = await op<{ endedAs: string | null }>(deps, "quality_audits.finish_plugin_call", {
      ...target,
      answer,
    });
    return r.endedAs;
  } catch (e) {
    console.error(
      `[quality-audit] could not record the answer of ${target.pluginSlug} (${target.callKey.split("@")[0]}):`,
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

/** How many plugin calls this process runs now (tests). */
export function runningPluginCalls(): number {
  return running.size;
}
