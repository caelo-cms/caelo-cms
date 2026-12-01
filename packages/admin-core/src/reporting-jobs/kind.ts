// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1359 — what the admin knows about one kind of reporting job: what
 * it does with each report, where the job runs, and how it finds work that
 * has no job and gives up work whose last attempt died. Each kind's file
 * declares one (the quality audit: quality/audit-job-kind.ts);
 * `reporting-jobs/kinds.ts` lists them. The timings both sides share are in
 * protocol.ts (`JOB_TIMING`).
 */

import type { PluginCapability } from "@caelo-cms/plugin-sdk";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import type { z } from "zod";
import type { CapacityClass } from "../job-capacity/plan.js";
import type { ReportingJobKind } from "./protocol.js";

/** The admin process's handles, as every report handler gets them. */
export interface AdminJobDeps {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/** The system actor every report runs as (no person, no AI). */
export const REPORTING_JOB_CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "reporting-job",
};

/** What a report handler answers, and whether the work is over with it. */
export interface ActionResult {
  /** The JSON value the job gets back. */
  readonly value: unknown;
  /**
   * Set when this report ends the work: the job's row is finished and no
   * later report is admitted. `completed` — the result is recorded;
   * `stopped` — there is nothing (left) to do (superseded, deleted).
   */
  readonly done?: { readonly outcome: "completed" | "stopped"; readonly note?: string };
  /**
   * #1776 — the report changed what the work wants or holds (it named its
   * pieces, a helper ended): the admin runs the capacity ledger's admission
   * after answering, so helpers join or a waiting job starts now, not at
   * the next tick. A `done` always does.
   */
  readonly readmit?: true;
}

/**
 * A report the admin cannot act on for a reason that sending it again
 * would not change (a plugin that is not active, an answer the plugin got
 * wrong): the job gets a 422 with the message and does not retry it.
 */
export class ActionRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionRefusal";
  }
}

/**
 * #1839 — the admin is doing what the report asks already, elsewhere (the
 * same plugin call on another admin instance): the job gets a 429 and
 * sends the report again after `retryAfterSeconds`, within its retry budget.
 */
export class ActionBusy extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = "ActionBusy";
  }
}

/**
 * #1839 — the work the report belongs to has ended (a newer Stage
 * superseded the audit): the admin finishes the job's row and answers 409,
 * so the job stops at this report instead of doing more work nobody reads.
 */
export class ActionStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionStop";
  }
}

/** What a report handler knows about the request it answers. */
export interface ActionRequest {
  /**
   * Aborts when the job's request ended before the answer (the job died,
   * or its connection dropped). Absent for a job inside the admin's process.
   */
  readonly signal?: AbortSignal;
  /**
   * #1776 — the helper booking whose token the report carries; null for
   * the attempt's own token. Set by the admission, never by the payload.
   */
  readonly helperId: string | null;
  /** The attempt the report belongs to (admitted with its token). */
  readonly attempt: number;
}

/** One action a job of this kind may report. */
export interface ReportingAction<I = unknown> {
  /** The input's schema, checked before `handle` runs (a job's data is untrusted). */
  readonly input: z.ZodType<I>;
  /**
   * The action holds its request while the admin works (the build carrier's
   * `run`, #1574): it is answered as a stream that keeps the request busy
   * until the answer (protocol.ts `KEEPALIVE_SECONDS`).
   */
  readonly long?: boolean;
  handle(
    deps: AdminJobDeps,
    subjectId: string,
    input: I,
    request: ActionRequest,
  ): Promise<ActionResult>;
}

/**
 * #1776 — what one piece of work of a kind books in the capacity ledger
 * (job-capacity/plan.ts).
 */
export interface KindCapacity {
  readonly cls: CapacityClass;
  readonly vcpuPerTask: number;
  /** Its tasks claim pieces, and helpers may join up to `maxTasks`. */
  readonly elastic: boolean;
  readonly maxTasks: number;
  /** A quality check: keep its Lighthouse share free from its start to its end. */
  readonly auditReserve: boolean;
  /**
   * The machine it runs on, where a kind has several (a plugin batch's
   * declared size); absent: the kind's one job.
   */
  readonly size?: "S" | "M" | "L";
}

/** The capacity of work that runs one task of `vcpu` and waits for nobody. */
export function immediateCapacity(vcpu: number, auditReserve = false): KindCapacity {
  return { cls: "immediate", vcpuPerTask: vcpu, elastic: false, maxTasks: 1, auditReserve };
}

/** Everything the admin needs to run one kind of reporting job. */
export interface ReportingJobKindDef {
  readonly kind: ReportingJobKind;
  /** How messages name the work ("quality audit"). */
  readonly label: string;
  /**
   * Google Cloud: the admin env vars naming the kind's Cloud Run job
   * (`projects/<p>/locations/<r>/jobs/<j>`) and the service account its
   * reports must pass IAP as.
   */
  readonly gcp: {
    readonly jobEnvVar: string;
    readonly serviceAccountEnvVar: string;
    /**
     * #1776 — the jobs of its larger machines, for a kind whose work names a
     * size (`KindCapacity.size`): the same account, more CPU and memory.
     */
    readonly sizedJobEnvVars?: Readonly<Record<"M" | "L", string>>;
  };
  /** What `aws` / `azure` lack for it, for the refusal (#749, #750). */
  readonly pendingIssue: Readonly<Record<"aws" | "azure", string>>;
  /**
   * Inside the admin's process (self-hosted, development): `in-line` runs
   * one attempt of the kind at a time (in-line.ts says why), `at-once`
   * starts each attempt when it is launched.
   */
  readonly inProcess: "in-line" | "at-once";
  /**
   * What the backstop does with work that has no job ({@link listUnstarted}):
   * `start` it late, or `give-up` — work a person asked for and waits on (a
   * build) is never started minutes after the request that asked for it.
   */
  readonly unstarted: "start" | "give-up";
  /**
   * #1646 — the plugin capability whose work this kind does: the launcher
   * starts it only while an active plugin holds that grant (a kind no
   * plugin uses is never started; its work is given up with the reason).
   * Core kinds (audit, import, build) name none.
   */
  readonly capability?: PluginCapability;
  /**
   * #1776 — what a piece of work books before it starts. A kind whose work
   * waits for nobody (`immediate`) never waits; the others may.
   */
  capacity(deps: AdminJobDeps, subjectId: string): Promise<KindCapacity>;
  /** The kind's own actions (the shared ones: protocol.ts FOUNDATION_ACTIONS). */
  // biome-ignore lint/suspicious/noExplicitAny: each action narrows its own input with its schema.
  readonly actions: Readonly<Record<string, ReportingAction<any>>>;
  /**
   * Work that should run and has no job: queued and never started (the
   * start was lost), or started by a release before reporting jobs.
   */
  listUnstarted(deps: AdminJobDeps, limit: number): Promise<readonly string[]>;
  /**
   * Record the work as failed: its last attempt died, or it cannot run on
   * this install. Idempotent; work that already ended stays as it is.
   */
  giveUp(deps: AdminJobDeps, subjectId: string, message: string): Promise<void>;
}
