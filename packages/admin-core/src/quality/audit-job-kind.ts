// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1359 — the admin's side of the quality audit's job: what it
 * answers to each report (quality/audit-job-wire.ts names them), how the
 * backstop finds an audit without a job, and how it records one whose job
 * kept dying. The job's side is quality/audit-job.ts.
 *
 * Every answer is read through the Query API as the system actor, the
 * same reads the audit made when it ran in the admin (the check sources,
 * plugin-host's audit hook); every outcome is recorded by
 * `quality_audits.record_result`, the same op as before. The job adds a
 * transport, not a second write path.
 */

import {
  draftAuditRefusal,
  feedAuditContributors,
  feedFindingsForAudit,
  pluginSiteAuditCall,
  siteAuditRelease,
} from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { z } from "zod";
import { describeError } from "../ai/tools/_describe-error.js";
import { resolveOutputRoot } from "../deploy/output-root.js";
import { AUDIT_RUNNER_VCPU } from "../job-capacity/plan.js";
import { effectiveOutDir, type targetRow } from "../ops/deploy-common.js";
import { auditOutcomeSchema } from "../ops/quality/record-result.js";
import {
  ActionRefusal,
  type AdminJobDeps,
  immediateCapacity,
  REPORTING_JOB_CTX,
  type ReportingJobKindDef,
} from "../reporting-jobs/kind.js";
import { RecordSegmentError, readRecordRows } from "../stage/pipeline/record-segments.js";
import { pipelineKeptStore } from "../stage/pipeline/stage-build.js";
import { type PipelineStore, pipelineKeys } from "../stage/pipeline/store.js";
import {
  type AuditSourceRequest,
  type AuditStart,
  auditFactsPartsReadSchema,
  auditFactsReadSchema,
  auditFactsWriteSchema,
  auditFeedFindingsSchema,
  auditPluginCallSchema,
  auditPluginRecordedSchema,
  auditSourceRequestSchema,
  auditStoredFactsSchema,
  pageIndexToWire,
  STORED_FACTS_ANSWER_CHARS,
  type WireStoredFacts,
} from "./audit-job-wire.js";
import type { ClaimedAuditRun } from "./audit-run.js";
import {
  linkSourcesFromOps,
  recordedLinkCheckFromOps,
  referenceSourcesOf,
} from "./checks/links-sources.js";
import { moduleContractAnswer } from "./checks/plugin-module-contract-source.js";
import { MAX_FINDINGS_PER_CALL } from "./checks/runner.js";
import { structureSourcesFromOps } from "./checks/structure-sources.js";
import { holdForFeed } from "./feed-hold.js";
import { pluginCallKeyOf, pluginCallOnce, recordedPluginCall } from "./plugin-call-ledger.js";
import { STAGE_FACTS_CONSUMER } from "./stage-facts/chunk-facts.js";

/** Kept facts objects the admin reads from the pipeline's store at once for one report. */
const STORED_FACTS_READS_AT_ONCE = 8;

/** The admin env var naming the audit's Cloud Run job (Google Cloud). */
/**
 * Epic #1872 — the claimed run with where the audited Stage kept its facts:
 * per check page the chunk it was last rendered in (an index into
 * `factsPacks`) and the hash of its file, from the record's page rows the
 * claim names by segment (`recordSegments`). They are read here, after the
 * claim's transaction, from the store that keeps them. An object that is
 * gone (a newer Stage committed and collected it meanwhile) leaves the
 * run as a run without stored facts: the audit reads every page, as it
 * does for a Stage the record no longer describes.
 */
async function withStoredFacts(
  run: ClaimedAuditRun,
  storeOf: () => Promise<PipelineStore>,
): Promise<ClaimedAuditRun> {
  const { recordSegments, ...claimed } = run;
  if (recordSegments === undefined) return claimed;
  let rows: Awaited<ReturnType<typeof readRecordRows>>;
  try {
    rows = await readRecordRows(await storeOf(), recordSegments);
  } catch (e) {
    if (e instanceof RecordSegmentError) return claimed;
    throw e;
  }
  const packs: { runId: string; chunk: number }[] = [];
  const packAt = new Map<string, number>();
  const pageOf = (pageId: string): { outputHash: string | null; pack: number | null } => {
    const row = rows.get(pageId);
    if (row === undefined || !row.built || row.chunk === null) {
      return { outputHash: null, pack: null };
    }
    const key = `${row.runId}/${row.chunk}`;
    let at = packAt.get(key);
    if (at === undefined) {
      at = packs.length;
      packs.push({ runId: row.runId, chunk: row.chunk });
      packAt.set(key, at);
    }
    return { outputHash: row.outputHash, pack: at };
  };
  const checkPages = claimed.checkPages.map((p) => ({ ...p, ...pageOf(p.pageId) }));
  return { ...claimed, checkPages, factsPacks: packs };
}

export const AUDIT_RUNNER_JOB_ENV_VAR = "CAELO_AUDIT_RUNNER_JOB";

/** The admin env var naming the service account the audit's reports pass IAP as. */
export const AUDIT_RUNNER_SERVICE_ACCOUNT_ENV_VAR = "CAELO_AUDIT_RUNNER_SERVICE_ACCOUNT";

async function op<T>(deps: AdminJobDeps, name: string, input: unknown): Promise<T> {
  const r = await execute(deps.registry, deps.adapter, REPORTING_JOB_CTX, name, input);
  if (!r.ok) throw new Error(`${name} failed: ${describeError(r.error)}`);
  return r.value as T;
}

type ClaimState = "claimed" | "resumed" | "superseded" | "settled" | "missing";

const STOP_REASONS: Readonly<Record<Exclude<ClaimState, "claimed" | "resumed">, string>> = {
  superseded: "a newer Stage replaced its build; that Stage's audit covers its pages",
  settled: "the audit has ended already",
  missing: "the audit was deleted (its Stage's build run was)",
};

/**
 * Answer one `source` read of the audit `auditRunId` with the same op
 * reads the in-admin audit made; the stored-link issues come from the
 * check its build recorded (#1594).
 */
async function readSource(
  deps: AdminJobDeps,
  auditRunId: string,
  request: AuditSourceRequest,
): Promise<unknown> {
  const { registry, adapter } = deps;
  const structure = structureSourcesFromOps(registry, adapter, REPORTING_JOB_CTX);
  const recorded = recordedLinkCheckFromOps(registry, adapter, REPORTING_JOB_CTX, auditRunId);
  const links = linkSourcesFromOps(registry, adapter, REPORTING_JOB_CTX, recorded);
  switch (request.name) {
    case "modules":
      return structure.modules();
    case "layouts":
      return structure.layouts();
    case "pageIndex":
      return pageIndexToWire(await structure.pageIndex());
    case "redirects":
      return links.redirects();
    case "siteUrls":
      return links.siteUrls();
    case "reportedDraftLinks":
      return links.reportedDraftLinks();
    case "neverLivePageIds":
      return [...(await links.neverLivePageIds(request.pageIds))];
    case "referenceIssues":
      return referenceSourcesOf(recorded).issues(request.limit);
    case "moduleContract":
      return moduleContractAnswer(registry, adapter, REPORTING_JOB_CTX);
  }
}

/** Whether plugin `slug` is active and declares a whole-site audit call. */
function siteAuditContributor(slug: string): boolean {
  return feedAuditContributors().some((c) => c.slug === slug && c.siteAudit);
}

/** The deploy run an audit run audits, remembered per audit (several plugins ask for it). */
const auditedRuns = new Map<string, string>();

async function auditedDeployRun(deps: AdminJobDeps, auditRunId: string): Promise<string> {
  const known = auditedRuns.get(auditRunId);
  if (known) return known;
  const r = await op<{ run: { deployRunId: string } | null }>(deps, "quality_audits.get", {
    auditRunId,
  });
  if (!r.run) throw new ActionRefusal(`there is no audit run ${auditRunId}`);
  auditedRuns.set(auditRunId, r.run.deployRunId);
  while (auditedRuns.size > 100) auditedRuns.delete(auditedRuns.keys().next().value as string);
  return r.run.deployRunId;
}

export const qualityAuditJobKind: ReportingJobKindDef = {
  kind: "quality_audit",
  label: "quality audit",
  gcp: {
    jobEnvVar: AUDIT_RUNNER_JOB_ENV_VAR,
    serviceAccountEnvVar: AUDIT_RUNNER_SERVICE_ACCOUNT_ENV_VAR,
  },
  pendingIssue: {
    aws: "issue #749: an ECS task per audit",
    azure: "issue #750: a Container Apps job per audit",
  },
  // One audit at a time in-process: two would share the CPU their Lighthouse runs measure.
  inProcess: "in-line",
  unstarted: "start",
  // The editor waits for the check: its runner never waits for CPU, and its
  // Lighthouse share stays free from its start to its end (#1776).
  capacity: async () => immediateCapacity(AUDIT_RUNNER_VCPU, true),
  actions: {
    // #1776 — a Lighthouse batch books its width out of the check's share.
    "lighthouse-reserve": {
      input: z
        .object({
          wanted: z.number().int().min(1).max(64),
          leaseSeconds: z.number().int().min(60).max(7200),
        })
        .strict(),
      async handle(deps, subjectId, input, request) {
        const value = await op<{ bookingId: string; tasks: number }>(
          deps,
          "job_capacity.reserve_lighthouse",
          { subjectId, attempt: request.attempt, ...input },
        );
        return { value };
      },
    },
    "lighthouse-release": {
      input: z.object({ bookingId: z.string().uuid() }).strict(),
      async handle(deps, subjectId, input) {
        await op(deps, "job_capacity.release", {
          bookingId: input.bookingId,
          kind: "quality_audit",
          subjectId,
        });
        return { value: {} };
      },
    },
    start: {
      input: z.object({}).strict(),
      async handle(deps, subjectId) {
        const claimed = await op<{ state: ClaimState; run: ClaimedAuditRun | null }>(
          deps,
          "quality_audits.claim",
          { auditRunId: subjectId },
        );
        if (claimed.state === "claimed" || claimed.state === "resumed") {
          if (!claimed.run) throw new Error(`quality_audits.claim ${claimed.state} without a run`);
          const value: AuditStart = {
            kind: "run",
            run: await withStoredFacts(claimed.run, async () => {
              const { target } = await op<{ target: z.infer<typeof targetRow> }>(
                deps,
                "quality_audits.stored_facts_target",
                { auditRunId: subjectId },
              );
              return pipelineKeptStore(resolveOutputRoot(), {
                ...target,
                outDir: effectiveOutDir(process.env.CAELO_PROVIDER, target.env, target.outDir),
              });
            }),
            // Read per audit: activating or archiving a plugin changes what
            // the next Stage's audit runs without a restart (CLAUDE.md §2).
            feedContributors: feedAuditContributors(),
          };
          return { value };
        }
        const reason = STOP_REASONS[claimed.state];
        const value: AuditStart = { kind: "stop", reason };
        return { value, done: { outcome: "stopped", note: reason } };
      },
    },
    source: {
      input: auditSourceRequestSchema,
      async handle(deps, subjectId, input: AuditSourceRequest) {
        return { value: await readSource(deps, subjectId, input) };
      },
    },
    // #1885 — the facts the job keeps of the staged pages.
    "facts-read": {
      input: auditFactsReadSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditFactsReadSchema>) {
        const r = await op<{ facts: unknown[] }>(deps, "quality_audits.read_page_facts", {
          auditRunId: subjectId,
          pages: input.pages,
        });
        return { value: r.facts };
      },
    },
    "facts-parts-read": {
      input: auditFactsPartsReadSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditFactsPartsReadSchema>) {
        const r = await op<{ parts: unknown[] }>(deps, "quality_audits.read_fact_parts", {
          auditRunId: subjectId,
          digests: input.digests,
        });
        return { value: r.parts };
      },
    },
    "facts-write": {
      input: auditFactsWriteSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditFactsWriteSchema>) {
        return {
          value: await op(deps, "quality_audits.write_page_facts", {
            auditRunId: subjectId,
            pages: input.pages,
            parts: input.parts,
          }),
        };
      },
    },
    // Epic #1872 — the facts a pipeline Stage took while it rendered: one
    // kept object per chunk, handed over as kept (the admin reads none of
    // them). The job names a chunk by its run and number, both of which
    // only shape the key (a UUID and an integer), inside the store of the
    // target its own audit audits.
    "stored-facts": {
      input: auditStoredFactsSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditStoredFactsSchema>) {
        const { target } = await op<{ target: z.infer<typeof targetRow> }>(
          deps,
          "quality_audits.stored_facts_target",
          { auditRunId: subjectId },
        );
        const store = pipelineKeptStore(resolveOutputRoot(), {
          ...target,
          outDir: effectiveOutDir(process.env.CAELO_PROVIDER, target.env, target.outDir),
        });
        const value: WireStoredFacts[] = [];
        let chars = 0;
        // A few objects at a time: on a bucket each is a round trip, and a
        // site of 50,000 pages keeps a few hundred of them.
        for (let at = 0; at < input.packs.length; at += STORED_FACTS_READS_AT_ONCE) {
          const group = input.packs.slice(at, at + STORED_FACTS_READS_AT_ONCE);
          const read = await Promise.all(
            group.map((pack) =>
              store.get(pipelineKeys.consumerKept(pack.runId, pack.chunk, STAGE_FACTS_CONSUMER)),
            ),
          );
          for (const [i, pack] of group.entries()) {
            const bytes = read[i] ?? null;
            const facts = bytes === null ? null : Buffer.from(bytes).toString("base64");
            // At least one answer; the job asks for what is left again.
            if (value.length > 0 && chars + (facts?.length ?? 0) > STORED_FACTS_ANSWER_CHARS) {
              return { value };
            }
            value.push({ runId: pack.runId, chunk: pack.chunk, facts });
            chars += facts?.length ?? 0;
          }
        }
        return { value };
      },
    },
    // #1843 — a plugin's one whole-site call (`siteAuditOperation`). Its
    // page checks are never called: they come from its feed findings.
    "plugin-findings": {
      input: auditPluginCallSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditPluginCallSchema>) {
        if (!siteAuditContributor(input.slug)) {
          throw new ActionRefusal(
            `plugin "${input.slug}" no longer declares a whole-site audit call (it was deactivated or replaced while the audit ran)`,
          );
        }
        // #1843 review (X4) — the call reads state the plugin's draft feed
        // derives: it runs only once that feed took in this Stage's
        // changes, and fails the check when the feed failed.
        const draft = await draftAuditRefusal(input.slug, subjectId);
        if (draft !== null) throw new ActionRefusal(draft);
        // #1839 — at most once at a time per audit, and its answer for
        // every later report of the same call (the next attempt's after the
        // job stopped waiting for this one): quality/plugin-call-ledger.ts.
        const value = await pluginCallOnce(
          deps,
          {
            auditRunId: subjectId,
            slug: input.slug,
            label: input.label,
            release: siteAuditRelease(input.slug),
            args: input.args,
          },
          async (signal) => {
            try {
              // #1651 — the plugin learns which Stage it audits (a search
              // plugin runs its test queries against that Stage's index).
              const runId = await auditedDeployRun(deps, subjectId);
              return await pluginSiteAuditCall(input.slug, { ...input.args, runId }, signal);
            } catch (e) {
              // The plugin's own failure or a malformed answer: asking
              // again changes nothing, so its check fails with it.
              throw new ActionRefusal(e instanceof Error ? e.message : String(e));
            }
          },
        );
        return { value };
      },
    },
    // #1843 — a content-feed plugin's page findings: read, never called.
    "feed-findings": {
      input: auditFeedFindingsSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditFeedFindingsSchema>) {
        const runId = await auditedDeployRun(deps, subjectId);
        return { value: await feedFindingsForAudit(input.slug, runId, MAX_FINDINGS_PER_CALL) };
      },
    },
    // #1839 — a later attempt asks for a call's recorded answer before it
    // sends the call with its arguments again.
    "plugin-findings-recorded": {
      input: auditPluginRecordedSchema,
      async handle(deps, subjectId, input: z.infer<typeof auditPluginRecordedSchema>) {
        if (!siteAuditContributor(input.slug)) {
          throw new ActionRefusal(
            `plugin "${input.slug}" no longer contributes audit findings (it was deactivated while the audit ran)`,
          );
        }
        // The job sends the digest of the arguments; the admin adds the
        // release that answers now (pluginCallKey).
        const callKey = pluginCallKeyOf(input.label, siteAuditRelease(input.slug), input.digest);
        return {
          value: await recordedPluginCall(deps, {
            auditRunId: subjectId,
            slug: input.slug,
            callKey,
          }),
        };
      },
    },
    result: {
      input: z.object({ baseUrl: z.string().nullable(), outcome: auditOutcomeSchema }).strict(),
      async handle(deps, subjectId, input) {
        const r = await execute(
          deps.registry,
          deps.adapter,
          REPORTING_JOB_CTX,
          "quality_audits.record_result",
          { auditRunId: subjectId, baseUrl: input.baseUrl, outcome: input.outcome },
        );
        if (r.ok) {
          const recorded = r.value as { status: string; problemCount: number };
          return {
            value: recorded,
            done: { outcome: recorded.status === "discarded" ? "stopped" : "completed" },
          };
        }
        // The job sends a result again when it lost the answer to the first:
        // that one was recorded, and the audit is no longer running.
        const now = await op<{ run: { status: string; problemCount: number } | null }>(
          deps,
          "quality_audits.get",
          { auditRunId: subjectId },
        );
        if (now.run && now.run.status !== "running" && now.run.status !== "queued") {
          return {
            value: { status: now.run.status, problemCount: now.run.problemCount },
            done: { outcome: "completed", note: "the result was recorded by an earlier report" },
          };
        }
        throw new Error(`quality_audits.record_result failed: ${describeError(r.error)}`);
      },
    },
  },

  async listUnstarted(deps, limit) {
    const r = await op<{ auditRunIds: string[] }>(deps, "quality_audits.sweep_unstarted", {
      limit,
    });
    // #1843 — an audit waits while a content-feed plugin re-checks every
    // page; its progress is recorded for the editor, and the audit starts on
    // the first tick after the last pass ends.
    // Each audit against its own Stage (the draft feed's journal mark).
    const held = await holdForFeed(deps, r.auditRunIds);
    return r.auditRunIds.filter((id) => !held.has(id));
  },

  async giveUp(deps, subjectId, message) {
    const claimed = await op<{ state: ClaimState }>(deps, "quality_audits.claim", {
      auditRunId: subjectId,
    });
    if (claimed.state !== "claimed" && claimed.state !== "resumed") return;
    await op(deps, "quality_audits.record_result", {
      auditRunId: subjectId,
      baseUrl: null,
      outcome: { kind: "failed", code: "job-failed", message },
    });
  },
};
