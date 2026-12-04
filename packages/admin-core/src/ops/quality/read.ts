// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 — read surfaces of the quality gate (CLAUDE.md §11: every
 * domain has list + get, open to every actor kind, so the AI can plan its
 * fixes without asking the operator).
 *
 *   quality_audits.list       audit runs, newest first, filterable.
 *   quality_audits.get        one run with every page's scores, findings
 *                             and problems, each marked when a live
 *                             acceptance covers it.
 *   quality_acceptances.list  accepted findings / scores / rules per page.
 *
 * Pages that were deleted (soft delete) drop out of every read: their
 * acceptances no longer apply anywhere (#553 §5).
 */

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type StagedBy, stagedBySchema } from "../../quality/chat-feedback.js";
import { findingSchema } from "../../quality/checks/findings.js";
import {
  type RunChecksSummary,
  readStoredRan,
  runChecksSummarySchema,
} from "../../quality/checks/outcome.js";
import { RENDERED_CHECK_IDS } from "../../quality/checks/registry.js";
import { isProblemAccepted, SITE_WIDE_PATH } from "../../quality/gate.js";
import { performanceMetricsSchema } from "../../quality/lighthouse-protocol.js";
import type { QualityCategory, QualityProblem } from "../../quality/ratchet.js";
import {
  auditRunStatusSchema,
  categorySchema,
  failingAuditSchema,
  iso,
  problemSchema,
  stageClassificationSchema,
} from "./_shared.js";
import { type FeedWaitEntry, feedWaitEntrySchema } from "./feed-wait.js";
import { loadAcceptances } from "./gate-loader.js";
import { loadPreviousScores } from "./previous-scores.js";

export const runSummarySchema = z.object({
  id: z.string(),
  deployRunId: z.string(),
  chatSessionId: z.string().nullable(),
  status: auditRunStatusSchema,
  classification: stageClassificationSchema,
  /** Pages Lighthouse audited (0 when the Stage needed no Lighthouse). */
  pageCount: z.number().int(),
  /** #727 — the findings checks of the run (null before they ran). */
  checkSummary: z
    .object({
      checkIds: z.array(z.string()),
      pagesChecked: z.number().int(),
      findingCounts: z.object({ error: z.number(), warning: z.number(), info: z.number() }),
    })
    .nullable(),
  problemCount: z.number().int(),
  baseUrl: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** #553 fix loop: 0 for a chat's first audit of a problem chain, then 1, 2. */
  fixRound: z.number().int(),
  /** The failed audit this run retries, if any. */
  retryOf: z.string().nullable(),
  /** #685 — who staged the build of a chat Stage (null outside a chat). */
  stagedBy: stagedBySchema.nullable(),
  /** An editor's recorded "publish anyway" over this failed audit. */
  publishOverride: z.object({ by: z.string(), reason: z.string(), at: z.string() }).nullable(),
  /**
   * #1843 — a queued audit waits for these content-feed plugins, which
   * re-check every page (their full pass); null when it waits for none.
   */
  feedWait: z.array(feedWaitEntrySchema).nullable(),
});

export type RunSummary = z.infer<typeof runSummarySchema>;

export interface RunDbRow {
  id: string;
  deploy_run_id: string;
  chat_session_id: string | null;
  status: RunSummary["status"];
  classification: unknown;
  page_count: number;
  problem_count: number;
  base_url: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string | Date;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  fix_round: number;
  retry_of: string | null;
  staged_by: StagedBy | null;
  publish_override_by: string | null;
  publish_override_reason: string | null;
  publish_override_at: string | Date | null;
  checks: unknown;
  feed_wait: FeedWaitEntry[] | null;
}

export const RUN_COLUMNS = sql`
  q.id::text AS id, q.deploy_run_id::text AS deploy_run_id,
  q.chat_session_id::text AS chat_session_id, q.status, q.classification,
  cardinality(q.target_page_ids) AS page_count, q.problem_count, q.base_url,
  q.error_code, q.error_message, q.created_at, q.started_at, q.finished_at,
  q.fix_round, q.retry_of::text AS retry_of, q.staged_by, q.publish_override_by::text AS publish_override_by,
  q.publish_override_reason, q.publish_override_at, q.checks, q.feed_wait`;

/** `quality_audit_runs.checks` as the read surfaces show it (`readStoredRan`). */
export function storedChecks(stored: unknown): RunChecksSummary | null {
  if (stored === null) return null;
  const checks = stored as RunChecksSummary;
  return { ...checks, ran: checks.ran.map((c) => readStoredRan(c, RENDERED_CHECK_IDS)) };
}

export function toRunSummary(r: RunDbRow): RunSummary {
  const checks = storedChecks(r.checks);
  return {
    id: r.id,
    deployRunId: r.deploy_run_id,
    chatSessionId: r.chat_session_id,
    status: r.status,
    classification: r.classification as RunSummary["classification"],
    pageCount: Number(r.page_count),
    checkSummary: checks
      ? {
          checkIds: checks.ran.map((c) => c.id),
          pagesChecked: checks.pagesChecked,
          findingCounts: checks.findingCounts,
        }
      : null,
    problemCount: Number(r.problem_count),
    baseUrl: r.base_url,
    errorCode: r.error_code,
    errorMessage: r.error_message,
    createdAt: iso(r.created_at),
    startedAt: r.started_at === null ? null : iso(r.started_at),
    finishedAt: r.finished_at === null ? null : iso(r.finished_at),
    fixRound: Number(r.fix_round),
    retryOf: r.retry_of,
    stagedBy: r.staged_by,
    publishOverride:
      r.publish_override_by !== null && r.publish_override_at !== null
        ? {
            by: r.publish_override_by,
            reason: r.publish_override_reason ?? "",
            at: iso(r.publish_override_at),
          }
        : null,
    feedWait: r.status === "queued" ? (r.feed_wait ?? null) : null,
  };
}

export const listAuditsOp = defineOperation({
  name: "quality_audits.list",
  readScope: "request",
  // CLAUDE.md §11: read-only, open to every actor — the AI checks whether
  // its last Stage's audit finished and how it ended.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      chatSessionId: z.string().uuid().optional(),
      deployRunId: z.string().uuid().optional(),
      status: auditRunStatusSchema.optional(),
      /** Only runs an editor published over ("publish anyway"). */
      publishOverrideOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(20),
      /** #1538 — runs to skip, newest first, so a reader reaches older audits. */
      offset: z.number().int().min(0).default(0),
    })
    .strict(),
  output: z.object({ runs: z.array(runSummarySchema) }),
  handler: async (_ctx, input, tx) => {
    const filters: SQL[] = [];
    if (input.chatSessionId)
      filters.push(sql` AND q.chat_session_id = ${input.chatSessionId}::uuid`);
    if (input.deployRunId) filters.push(sql` AND q.deploy_run_id = ${input.deployRunId}::uuid`);
    if (input.status) filters.push(sql` AND q.status = ${input.status}`);
    if (input.publishOverrideOnly) filters.push(sql` AND q.publish_override_by IS NOT NULL`);
    const rows = (await tx.execute(sql`
      SELECT ${RUN_COLUMNS}
      FROM quality_audit_runs q
      WHERE TRUE${sql.join(filters, sql``)}
      ORDER BY q.created_at DESC, q.id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `)) as unknown as RunDbRow[];
    return ok({ runs: rows.map(toRunSummary) });
  },
});

const auditPageSchema = z.object({
  pageId: z.string(),
  pageTitle: z.string(),
  pagePath: z.string(),
  url: z.string(),
  status: z.enum(["clean", "problems", "errored"]),
  /** 0..100 per category; every category is held to 100 (#727). */
  scores: z.record(categorySchema, z.number().int()).nullable(),
  /** The page's scores in its newest EARLIER audit on the same branch
   *  lineage (Performance only when measured at the same CPU calibration,
   *  previous-scores.ts), so a drop can be pointed out as "check recent
   *  changes first". Null when there is no such audit. */
  previousScores: z.partialRecord(categorySchema, z.number().int()).nullable(),
  performanceRuns: z.array(z.number().int()),
  failingAudits: z.array(failingAuditSchema),
  /** Lighthouse's Performance metrics (FCP, LCP, TBT, CLS, SI: the best
   *  run's values, the LCP element, layout shifts). Data, not problems.
   *  Null when Lighthouse did not audit the page in this run. */
  metrics: performanceMetricsSchema.nullable(),
  /** Everything off target in this audit, as measured. */
  problems: z.array(problemSchema),
  /** Per problem (same order): a live editor acceptance covers it now, so
   *  it does not block (#727: accepted findings stay visible). */
  problemAccepted: z.array(z.boolean()),
  /** #727 — every finding of the page checks on this page (all severities). */
  checkFindings: z.array(findingSchema),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
});

export const getAuditOp = defineOperation({
  name: "quality_audits.get",
  readScope: "request",
  // CLAUDE.md §11: read-only — the AI reads the full findings to fix them.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      /** A specific run. Omit both ids for the newest audit run. */
      auditRunId: z.string().uuid().optional(),
      /** The newest audit of this staging deploy run. */
      deployRunId: z.string().uuid().optional(),
      /** The newest audit of this chat's Stages. */
      chatSessionId: z.string().uuid().optional(),
    })
    .strict(),
  output: z.object({
    run: runSummarySchema.nullable(),
    pages: z.array(auditPageSchema),
    /** #727 — the page checks of the run: which ran, site-wide findings
     *  and problems, check errors. Null before they ran. */
    checks: runChecksSummarySchema.nullable(),
    /** Per site-wide problem (same order as checks.siteProblems): covered
     *  by a live editor acceptance. */
    siteProblemAccepted: z.array(z.boolean()),
  }),
  handler: async (_ctx, input, tx) => {
    const given = [input.auditRunId, input.deployRunId, input.chatSessionId].filter(
      (v) => v !== undefined,
    );
    if (given.length > 1) {
      return err({
        kind: "HandlerError",
        operation: "quality_audits.get",
        message: "pass at most one of auditRunId, deployRunId, chatSessionId",
      });
    }
    const where = input.auditRunId
      ? sql`q.id = ${input.auditRunId}::uuid`
      : input.deployRunId
        ? sql`q.deploy_run_id = ${input.deployRunId}::uuid`
        : input.chatSessionId
          ? sql`q.chat_session_id = ${input.chatSessionId}::uuid`
          : sql`TRUE`;
    const runRows = (await tx.execute(sql`
      SELECT ${RUN_COLUMNS} FROM quality_audit_runs q
      WHERE ${where}
      ORDER BY q.created_at DESC LIMIT 1
    `)) as unknown as RunDbRow[];
    const runRow = runRows[0];
    if (!runRow) {
      if (input.auditRunId) {
        return err({
          kind: "HandlerError",
          operation: "quality_audits.get",
          message: `audit run ${input.auditRunId} not found — call list_quality_audits for valid ids`,
          refusal: true,
        });
      }
      return ok({ run: null, pages: [], checks: null, siteProblemAccepted: [] });
    }
    const pageRows = (await tx.execute(sql`
      SELECT qp.page_id::text AS page_id, p.title, p.current_path, qp.url, qp.status, qp.scores,
             qp.performance_runs, qp.failing_audits, qp.metrics, qp.problems,
             qp.check_findings, qp.error_code, qp.error_message
      FROM quality_audit_pages qp
      JOIN pages p ON p.id = qp.page_id
      WHERE qp.audit_run_id = ${runRow.id}::uuid AND p.deleted_at IS NULL
      ORDER BY (p.current_path = '/') DESC, p.current_path
    `)) as unknown as {
      page_id: string;
      title: string;
      current_path: string;
      url: string;
      status: "clean" | "problems" | "errored";
      scores: unknown;
      performance_runs: number[] | null;
      failing_audits: unknown;
      metrics: unknown;
      problems: unknown;
      check_findings: unknown;
      error_code: string | null;
      error_message: string | null;
    }[];
    const acceptances = await loadAcceptances(
      tx,
      pageRows.map((r) => r.page_id),
    );
    const previousScores = await loadPreviousScores(
      tx,
      runRow.id,
      pageRows.map((r) => r.page_id),
    );
    const checks = storedChecks(runRow.checks);
    return ok({
      run: toRunSummary(runRow),
      pages: pageRows.map((r) => ({
        pageId: r.page_id,
        pageTitle: r.title,
        pagePath: r.current_path,
        url: r.url,
        status: r.status,
        scores: r.scores === null ? null : (r.scores as Record<QualityCategory, number>),
        previousScores: previousScores.get(r.page_id) ?? null,
        performanceRuns: (r.performance_runs ?? []).map(Number),
        failingAudits: r.failing_audits as z.infer<typeof failingAuditSchema>[],
        metrics:
          r.metrics === null ? null : (r.metrics as z.infer<typeof performanceMetricsSchema>),
        problems: r.problems as z.infer<typeof problemSchema>[],
        problemAccepted: (r.problems as QualityProblem[]).map((p) =>
          isProblemAccepted(r.page_id, p, acceptances, r.url),
        ),
        checkFindings: r.check_findings as z.infer<typeof findingSchema>[],
        errorCode: r.error_code,
        errorMessage: r.error_message,
      })),
      checks,
      siteProblemAccepted: (checks?.siteProblems ?? []).map((p) =>
        isProblemAccepted(null, p, acceptances, null),
      ),
    });
  },
});

const acceptanceSchema = z.object({
  id: z.string(),
  /** Null for a site-wide page-check acceptance (#727) or an audit accepted
   *  for a shipped file (#1446). */
  pageId: z.string().nullable(),
  pageTitle: z.string(),
  /** The page's path, or "site-wide". */
  pagePath: z.string(),
  /** `check` (#727): a page-check rule accepted up to `acceptedCount`. */
  kind: z.enum(["finding", "score", "check"]),
  /** The Lighthouse audit id, or the page-check rule id. */
  auditId: z.string().nullable(),
  /** #1446 — the shipped file an audit is accepted for, on every page that
   *  loads it; the content hash in the name ends it when the file changes. */
  resourcePath: z.string().nullable(),
  category: categorySchema.nullable(),
  acceptedScore: z.number().int().nullable(),
  acceptedCount: z.number().int().nullable(),
  reason: z.string(),
  acceptedBy: z.string(),
  acceptedAt: z.string(),
  auditRunId: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

export const listAcceptancesOp = defineOperation({
  name: "quality_acceptances.list",
  readScope: "request",
  // CLAUDE.md §11: read-only — the AI checks what an editor already
  // accepted before asking again.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      pageId: z.string().uuid().optional(),
      /** Substring of the Lighthouse audit id / rule id, the reason, the page path, or the file. */
      query: z.string().max(200).optional(),
      includeRevoked: z.boolean().default(false),
      limit: z.number().int().min(1).max(500).default(100),
      /** #1538 — rows to skip, newest first, so a reader reaches every acceptance. */
      offset: z.number().int().min(0).default(0),
    })
    .strict(),
  output: z.object({ acceptances: z.array(acceptanceSchema) }),
  handler: async (_ctx, input, tx) => {
    const filters: SQL[] = [];
    if (input.pageId) filters.push(sql` AND a.page_id = ${input.pageId}::uuid`);
    if (!input.includeRevoked) filters.push(sql` AND a.revoked_at IS NULL`);
    if (input.query && input.query.length > 0) {
      const like = `%${input.query}%`;
      filters.push(
        sql` AND (a.audit_id ILIKE ${like} OR a.reason ILIKE ${like} OR p.current_path ILIKE ${like} OR a.resource_path ILIKE ${like})`,
      );
    }
    const rows = (await tx.execute(sql`
      SELECT a.id::text AS id, a.page_id::text AS page_id, p.title, p.current_path, a.kind,
             a.audit_id, a.resource_path, a.category, a.accepted_score, a.accepted_count, a.reason,
             a.accepted_by::text AS accepted_by, a.accepted_at, a.audit_run_id::text AS audit_run_id, a.revoked_at
      FROM quality_acceptances a
      LEFT JOIN pages p ON p.id = a.page_id
      WHERE (a.page_id IS NULL OR p.deleted_at IS NULL)${sql.join(filters, sql``)}
      ORDER BY a.accepted_at DESC, a.id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `)) as unknown as {
      id: string;
      page_id: string | null;
      title: string | null;
      current_path: string | null;
      kind: "finding" | "score" | "check";
      audit_id: string | null;
      resource_path: string | null;
      category: z.infer<typeof categorySchema> | null;
      accepted_score: number | null;
      accepted_count: number | null;
      reason: string;
      accepted_by: string;
      accepted_at: string | Date;
      audit_run_id: string | null;
      revoked_at: string | Date | null;
    }[];
    return ok({
      acceptances: rows.map((r) => ({
        id: r.id,
        pageId: r.page_id,
        pageTitle: r.title ?? SITE_WIDE_PATH,
        pagePath: r.current_path ?? SITE_WIDE_PATH,
        kind: r.kind,
        auditId: r.audit_id,
        resourcePath: r.resource_path,
        category: r.category,
        acceptedScore: r.accepted_score,
        acceptedCount: r.accepted_count === null ? null : Number(r.accepted_count),
        reason: r.reason,
        acceptedBy: r.accepted_by,
        acceptedAt: iso(r.accepted_at),
        auditRunId: r.audit_run_id,
        revokedAt: r.revoked_at === null ? null : iso(r.revoked_at),
      })),
    });
  },
});
