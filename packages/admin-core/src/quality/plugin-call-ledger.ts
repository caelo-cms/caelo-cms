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
 * Now a call is known by its audit run, plugin, label and a digest of its
 * arguments (`quality_audit_plugin_calls`, ops/quality/plugin-calls.ts):
 *
 * - On this process a report of a call that runs joins it.
 * - A claim in the database says which process runs it; a report on
 *   another admin instance hears "busy" (429) and the job asks again.
 * - Its answer is recorded, so a later report — the next attempt's —
 *   gets it without running the plugin again.
 * - A call that failed leaves nothing behind: asked again, it runs again.
 *
 * The claim is renewed while the call runs, so a process that died frees
 * it when its lease runs out. Answers are the audit's own: the ops that end
 * or supersede it delete them; nothing expires on a timer.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { execute } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import {
  ActionBusy,
  ActionStop,
  type AdminJobDeps,
  REPORTING_JOB_CTX,
} from "../reporting-jobs/kind.js";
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
 * The call's key: its label (readable in the table) and the digest of its
 * arguments (`pluginCallDigest`, which the job computes alike), so a call
 * with other arguments under the same label is another call, never an
 * answer that belongs to someone else.
 */
export function pluginCallKey(label: string, args: unknown): string {
  return `${label}#${pluginCallDigest(args)}`;
}

/**
 * The answer recorded for a call of a running audit, or null when it has
 * none (never asked, running, or failed): a later attempt asks this before
 * it sends the call's arguments again.
 *
 * @throws ActionStop when the audit is no longer running.
 */
export async function recordedPluginCall(
  deps: AdminJobDeps,
  ref: { readonly auditRunId: string; readonly slug: string; readonly callKey: string },
): Promise<{ readonly answer: unknown } | null> {
  const r = await op<
    | { state: "answered"; answer: unknown }
    | { state: "unknown" }
    | { state: "ended"; status: string | null }
  >(deps, "quality_audits.recorded_plugin_call", {
    auditRunId: ref.auditRunId,
    pluginSlug: ref.slug,
    callKey: ref.callKey,
  });
  if (r.state === "ended") throw ended(r.status);
  return r.state === "answered" ? { answer: r.answer } : null;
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
  /** The arguments as the job sent them (before the admin adds its own). */
  readonly args: unknown;
}

/**
 * Run `call` for plugin call `ref` of a running audit, unless it runs or
 * ran already: join it on this process, answer busy when another process
 * runs it, or return its recorded answer.
 *
 * @param call runs the plugin and returns its validated answer.
 * @throws ActionBusy when another admin process runs the call now.
 * @throws ActionStop when the audit is no longer running.
 * @throws whatever `call` throws (nothing is recorded then).
 */
export function pluginCallOnce<T>(
  deps: AdminJobDeps,
  ref: PluginCallRef,
  call: () => Promise<T>,
): Promise<T> {
  const callKey = pluginCallKey(ref.label, ref.args);
  const memo = `${ref.auditRunId}\u0000${ref.slug}\u0000${callKey}`;
  const joined = running.get(memo);
  if (joined) return joined as Promise<T>;
  const target = {
    auditRunId: ref.auditRunId,
    pluginSlug: ref.slug,
    callKey,
    runner: RUNNER,
  };
  const work = (async (): Promise<T> => {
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
        throw new ActionBusy(
          `plugin "${ref.slug}" (${ref.label}) runs on another admin instance for this audit; ask again`,
          Math.max(1, Math.min(MAX_RETRY_AFTER_SECONDS, claim.leaseSeconds)),
        );
      case "claimed":
        return runClaimed(deps, target, call);
    }
  })().finally(() => running.delete(memo));
  running.set(memo, work);
  return work;
}

/** Run a claimed call, renewing its claim, and record how it ended. */
async function runClaimed<T>(
  deps: AdminJobDeps,
  target: { auditRunId: string; pluginSlug: string; callKey: string; runner: string },
  call: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  const renewal = setInterval(() => {
    if (Date.now() - started > MAX_RENEW_MS) {
      clearInterval(renewal);
      return;
    }
    op(deps, "quality_audits.renew_plugin_call", {
      ...target,
      leaseSeconds: PLUGIN_CALL_LEASE_SECONDS,
    }).catch((e: unknown) =>
      console.error(
        `[quality-audit] could not renew the claim of ${target.pluginSlug} (${target.callKey.split("#")[0]}):`,
        e instanceof Error ? e.message : e,
      ),
    );
  }, PLUGIN_CALL_RENEW_MS);
  // The claim holds until its record is written, not only until the
  // plugin answered: a record queued behind a busy database past the lease
  // would let another process start the same call meanwhile.
  try {
    let answer: T;
    try {
      answer = await call();
    } catch (e) {
      await finish(deps, target, null);
      throw e;
    }
    await finish(deps, target, answer);
    return answer;
  } finally {
    clearInterval(renewal);
  }
}

/**
 * Record the answer (or drop the claim of a failed call). A record that
 * fails costs only the reuse: this report still gets its answer, and the
 * claim frees itself when its lease runs out.
 */
async function finish(
  deps: AdminJobDeps,
  target: { auditRunId: string; pluginSlug: string; callKey: string; runner: string },
  answer: unknown,
): Promise<void> {
  await op(deps, "quality_audits.finish_plugin_call", { ...target, answer }).catch((e: unknown) =>
    console.error(
      `[quality-audit] could not record the answer of ${target.pluginSlug} (${target.callKey.split("#")[0]}):`,
      e instanceof Error ? e.message : e,
    ),
  );
}

/** How many plugin calls this process runs now (tests). */
export function runningPluginCalls(): number {
  return running.size;
}
