// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 / #727 — `quality_audits.record_result`: the audit's job (#1359)
 * reports one audit run's outcome and the op settles it.
 *
 * A completed audit carries two parts:
 * - Lighthouse (`pages`, `pageErrors`): per audited page the scores and
 *   failing audits; every category below 100 and every failing audit is a
 *   problem (ratchet.ts, #727 "optimum"). Empty when the Stage needed no
 *   Lighthouse.
 * - the findings checks (`checks`): every finding on every page of the
 *   staged build; every rule with an error is a problem
 *   (checks/evaluate.ts).
 *
 * Problems are recorded with what was measured and WITHOUT applying
 * acceptances: the gate applies the live ones (quality/gate.ts), so an
 * acceptance or a revoke counts at once. What is recorded here is the
 * acceptance ratchet — accepted values that improved are tightened.
 *
 * Both land in the same rows: `quality_audit_pages.problems` holds a page's
 * Lighthouse AND check problems (that is what the gate, the chat offer and
 * the fix skill read), `check_findings` every finding as measured. A page
 * gets a row when Lighthouse audited it or a check found something on it;
 * clean check-only pages leave no row. Site-wide findings and problems go
 * to `quality_audit_runs.checks`.
 *
 * Anything that kept a part from measuring — a Lighthouse page error, a
 * page staging did not serve, a check that failed — ends the run as
 * `errored` with the reasons: never a silent pass (CLAUDE.md §2).
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { type CheckRuleProblem, evaluateCheckFindings } from "../../quality/checks/evaluate.js";
import type { Finding } from "../../quality/checks/findings.js";
import { checksOutcomeSchema } from "../../quality/checks/outcome.js";
import { pageMeasurementSchema } from "../../quality/lighthouse-protocol.js";
import {
  evaluatePage,
  type LighthouseAcceptance,
  lighthouseAcceptanceUpdates,
  type PageMeasurement,
  type QualityProblem,
} from "../../quality/ratchet.js";
import { BROWSER_MEASURED_RULE_IDS } from "../../quality/rendered-text.js";
import { jsonbParam } from "../../sql-helpers.js";
import { deletePluginCallsOf } from "./plugin-calls.js";
import {
  applyAcceptanceTightening,
  loadCheckAcceptances,
  measuredCheckIdsFor,
  summarizeChecks,
} from "./record-checks.js";

/** #1886 — the rules a page has only when the audit browser read it. */
const BROWSER_MEASURED: ReadonlySet<string> = new Set(BROWSER_MEASURED_RULE_IDS);
const NONE: ReadonlySet<string> = new Set();

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

const auditedPageInput = z
  .object({
    pageId: z.string().uuid(),
    url: z.string(),
    finalUrl: z.string().optional(),
    measurement: pageMeasurementSchema,
    performanceRuns: z.array(z.number().int().min(0).max(100)).min(1),
  })
  .strict();

const pageErrorInput = z
  .object({
    pageId: z.string().uuid(),
    url: z.string(),
    code: z.string(),
    message: z.string().min(1),
  })
  .strict();

/**
 * The live finding + score acceptances of one page. Runs once per audited
 * page per Stage, so it must stay an index lookup
 * (`quality_acceptances_page_kind_idx`, #1291) however many acceptances
 * the site has. Exported so the plan test checks this exact statement.
 */
export function liveLighthouseAcceptancesSql(pageId: string) {
  return sql`
    SELECT id::text AS id, kind, audit_id, category, accepted_score
    FROM quality_acceptances
    WHERE page_id = ${pageId}::uuid AND kind IN ('finding', 'score') AND revoked_at IS NULL
  `;
}

/**
 * The Lighthouse part of one page: every problem off target (ratchet.ts),
 * plus the acceptance ratchet — a deterministic score or finding measured
 * better than its accepted value tightens the acceptance, a category back
 * at 100 spends it (revoked by the worker, recorded as such).
 */
async function evaluateLighthousePage(
  tx: Tx,
  actorId: string,
  page: z.infer<typeof auditedPageInput>,
): Promise<readonly QualityProblem[]> {
  const measurement = page.measurement as PageMeasurement;
  const rows = (await tx.execute(liveLighthouseAcceptancesSql(page.pageId))) as unknown as {
    id: string;
    kind: "finding" | "score";
    audit_id: string | null;
    category: string | null;
    accepted_score: number | null;
  }[];
  const acceptances: LighthouseAcceptance[] = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    key: (r.kind === "finding" ? r.audit_id : r.category) ?? "",
    accepted: r.accepted_score === null ? null : Number(r.accepted_score),
  }));
  for (const u of lighthouseAcceptanceUpdates(acceptances, measurement)) {
    if (u.action === "spend") {
      await tx.execute(sql`
        UPDATE quality_acceptances SET revoked_at = now(), revoked_by = ${actorId}::uuid
        WHERE id = ${u.id}::uuid AND revoked_at IS NULL
      `);
    } else {
      await tx.execute(sql`
        UPDATE quality_acceptances SET accepted_score = ${u.value} WHERE id = ${u.id}::uuid
      `);
    }
  }
  return evaluatePage(measurement);
}

/** One `quality_audit_pages` row, Lighthouse and check parts merged. */
interface PageRow {
  readonly pageId: string;
  url: string;
  lighthouse: z.infer<typeof auditedPageInput> | null;
  lighthouseError: z.infer<typeof pageErrorInput> | null;
  problems: QualityProblem[];
  findings: Finding[];
}

async function insertPageRow(tx: Tx, auditRunId: string, row: PageRow): Promise<void> {
  const failed = row.lighthouseError;
  const status = failed ? "errored" : row.problems.length > 0 ? "problems" : "clean";
  await tx.execute(sql`
    INSERT INTO quality_audit_pages
      (audit_run_id, page_id, url, status, scores, performance_runs,
       failing_audits, metrics, problems, held_back, check_findings, error_code, error_message)
    VALUES (
      ${auditRunId}::uuid, ${row.pageId}::uuid, ${row.url}, ${status},
      ${row.lighthouse ? jsonbParam(row.lighthouse.measurement.scores) : null},
      ARRAY(SELECT jsonb_array_elements_text(${jsonbParam(row.lighthouse?.performanceRuns ?? [])})::int),
      ${jsonbParam(row.lighthouse?.measurement.failingAudits ?? [])},
      ${row.lighthouse ? jsonbParam(row.lighthouse.measurement.metrics) : null},
      ${jsonbParam(row.problems)},
      -- #727: no noise guard holds anything back any more (ratchet.ts).
      '[]'::jsonb,
      ${jsonbParam(row.findings)},
      ${failed?.code ?? null}, ${failed?.message ?? null}
    )
  `);
}

const completedOutcome = z
  .object({
    kind: z.literal("completed"),
    /** Lighthouse results; empty when this Stage needed no Lighthouse. */
    pages: z.array(auditedPageInput),
    pageErrors: z.array(pageErrorInput),
    /** #727 — the findings checks over every page of the staged build. */
    checks: checksOutcomeSchema,
  })
  .strict();

/**
 * An audit's outcome as `quality_audits.record_result` takes it: completed
 * with what was measured, or failed with the reason. #1359 — the audit's
 * job reports exactly this (quality/audit-job-kind.ts `result`).
 */
export const auditOutcomeSchema = z.discriminatedUnion("kind", [
  completedOutcome,
  z.object({ kind: z.literal("failed"), code: z.string(), message: z.string().min(1) }).strict(),
]);

function failureOf(
  lighthouseErrors: readonly z.infer<typeof pageErrorInput>[],
  checkErrors: readonly { message: string }[],
): { code: string; message: string } | null {
  const parts: string[] = [];
  if (lighthouseErrors.length > 0) {
    parts.push(
      `${lighthouseErrors.length} page(s) could not be audited: ${lighthouseErrors
        .map((e) => `${e.url} (${e.code}: ${e.message.slice(0, 160)})`)
        .join("; ")}`,
    );
  }
  if (checkErrors.length > 0) {
    const shown = checkErrors.slice(0, 5).map((e) => e.message.slice(0, 240));
    const more = checkErrors.length > 5 ? `; and ${checkErrors.length - 5} more` : "";
    parts.push(`the page checks could not finish: ${shown.join("; ")}${more}`);
  }
  if (parts.length === 0) return null;
  return {
    code: lighthouseErrors.length > 0 ? "page-failed" : "check-failed",
    message: parts.join(". "),
  };
}

/**
 * Record a completed audit. Returns the run's status, problem count, error
 * (if any), and the page ids dropped because they were deleted meanwhile.
 */
async function recordCompleted(
  tx: Tx,
  auditRunId: string,
  actorId: string,
  outcome: z.infer<typeof completedOutcome>,
): Promise<{
  status: "passed" | "problems" | "errored";
  problemCount: number;
  failure: { code: string; message: string } | null;
  vanished: string[];
}> {
  const checks = outcome.checks;
  // A page deleted outright while the audit ran has nothing left to gate;
  // its measurement is dropped and named in the audit record. #1885: the
  // pages the checks could not read are named too: an error of a page that
  // still exists is never dropped (it was, and the audit passed without
  // the page).
  const named = [
    ...outcome.pages.map((p) => p.pageId),
    ...outcome.pageErrors.map((e) => e.pageId),
    ...checks.pages.map((p) => p.pageId),
    ...checks.errors.flatMap((e) => (e.pageId === undefined ? [] : [e.pageId])),
  ];
  const existing = new Set(
    (
      (await tx.execute(sql`
        SELECT id::text AS id FROM pages WHERE id = ANY(${uuidArray(named)})
      `)) as unknown as { id: string }[]
    ).map((r) => r.id),
  );
  const vanished = [...new Set(named.filter((id) => !existing.has(id)))];
  const checkedPages = checks.pages.filter((p) => existing.has(p.pageId));
  const findings = checks.findings.filter((f) => f.pageId === undefined || existing.has(f.pageId));
  const checkErrors = checks.errors.filter((e) => e.pageId === undefined || existing.has(e.pageId));

  const rows = new Map<string, PageRow>();
  const rowFor = (pageId: string, url: string): PageRow => {
    let row = rows.get(pageId);
    if (!row) {
      row = {
        pageId,
        url,
        lighthouse: null,
        lighthouseError: null,
        problems: [],
        findings: [],
      };
      rows.set(pageId, row);
    }
    return row;
  };

  for (const page of outcome.pages.filter((p) => existing.has(p.pageId))) {
    const row = rowFor(page.pageId, page.finalUrl ?? page.url);
    row.lighthouse = page;
    row.problems.push(...(await evaluateLighthousePage(tx, actorId, page)));
  }
  const lighthouseErrors = outcome.pageErrors.filter((e) => existing.has(e.pageId));
  for (const e of lighthouseErrors) rowFor(e.pageId, e.url).lighthouseError = e;

  // The per-rule ratchet of the findings checks. #1886: the audit browser
  // read the rendered text of Lighthouse's pages only. A page it could not
  // read is in this set too, but carries a `structure` check error
  // (audit-run.ts `rendered-text-unread`), so `measuredCheckIdsFor` drops
  // `structure` there and none of its acceptances move.
  const browserMeasured = new Set(outcome.pages.map((p) => p.pageId));
  const accepted = await loadCheckAcceptances(
    tx,
    checkedPages.map((p) => p.pageId),
  );
  const urlOf = new Map(checkedPages.map((p) => [p.pageId, p.url]));
  const findingsByPage = new Map<string, Finding[]>();
  const siteFindings: Finding[] = [];
  for (const f of findings) {
    if (f.pageId === undefined) {
      siteFindings.push(f);
      continue;
    }
    const list = findingsByPage.get(f.pageId);
    if (list) list.push(f);
    else findingsByPage.set(f.pageId, [f]);
  }
  for (const [pageId, pageFindings] of findingsByPage) {
    const row = rowFor(pageId, urlOf.get(pageId) ?? rows.get(pageId)?.url ?? "");
    row.findings = pageFindings;
    row.problems.push(...evaluateCheckFindings(pageFindings, accepted.counts(pageId)));
  }
  const siteProblems: CheckRuleProblem[] = evaluateCheckFindings(
    siteFindings,
    accepted.counts(null),
  );
  await applyAcceptanceTightening(tx, actorId, {
    accepted,
    checkedPageIds: checkedPages.map((p) => p.pageId),
    findingsByPage,
    siteFindings,
    measured: (pageId) => measuredCheckIdsFor(checks, pageId),
    // #1886 — the browser measured only the pages Lighthouse audited.
    unmeasuredRules: (pageId) =>
      pageId !== null && browserMeasured.has(pageId) ? NONE : BROWSER_MEASURED,
  });

  let problemCount = siteProblems.length;
  for (const row of rows.values()) {
    problemCount += row.problems.length;
    await insertPageRow(tx, auditRunId, row);
  }
  await tx.execute(sql`
    UPDATE quality_audit_runs
       SET checks = ${jsonbParam(
         summarizeChecks(checks, {
           pagesChecked: checkedPages.length,
           findings,
           siteFindings,
           siteProblems,
           errors: checkErrors,
         }),
       )}
     WHERE id = ${auditRunId}::uuid
  `);

  const failure = failureOf(lighthouseErrors, checkErrors);
  if (failure) return { status: "errored", problemCount, failure, vanished };
  if (named.length > 0 && existing.size === 0) {
    return {
      status: "errored",
      problemCount,
      failure: {
        code: "pages-deleted",
        message:
          "every audited page was deleted while the audit ran — Stage again to audit the current pages",
      },
      vanished,
    };
  }
  return {
    status: problemCount > 0 ? "problems" : "passed",
    problemCount,
    failure: null,
    vanished,
  };
}

export const recordAuditResultOp = defineOperation({
  name: "quality_audits.record_result",
  readScope: "request",
  // Why human-only: job-internal — the audit outcome comes from the
  // audit's job through its report (system, #1359); nobody else may write
  // scores or findings.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      auditRunId: z.string().uuid(),
      /** Staging origin the pages were fetched from (null when it could
       *  not even be resolved). */
      baseUrl: z.string().nullable(),
      outcome: auditOutcomeSchema,
    })
    .strict(),
  output: z.object({
    /** `discarded`: the run no longer exists (its deploy run was deleted
     *  while the audit ran), so there is nothing to record on. */
    status: z.enum(["passed", "problems", "errored", "discarded"]),
    problemCount: z.number().int(),
  }),
  handler: async (ctx, input, tx) => {
    const runRows = (await tx.execute(sql`
      SELECT status FROM quality_audit_runs WHERE id = ${input.auditRunId}::uuid FOR UPDATE
    `)) as unknown as { status: string }[];
    const current = runRows[0];
    if (!current) return ok({ status: "discarded" as const, problemCount: 0 });
    if (current.status !== "running") {
      return err({
        kind: "HandlerError",
        operation: "quality_audits.record_result",
        message: `audit run ${input.auditRunId} is ${current.status}, not running — results are only recorded once, by the job that claimed it`,
      });
    }

    const settled =
      input.outcome.kind === "failed"
        ? {
            status: "errored" as const,
            problemCount: 0,
            failure: { code: input.outcome.code, message: input.outcome.message },
            vanished: [] as string[],
          }
        : await recordCompleted(tx, input.auditRunId, ctx.actorId, input.outcome);

    await tx.execute(sql`
      UPDATE quality_audit_runs
         SET status = ${settled.status}, finished_at = now(), base_url = ${input.baseUrl},
             error_code = ${settled.failure?.code ?? null},
             error_message = ${settled.failure?.message ?? null},
             problem_count = ${settled.problemCount}
       WHERE id = ${input.auditRunId}::uuid
    `);
    // #1839 — the audit's plugin calls served its attempts; it has ended.
    await deletePluginCallsOf(tx, [input.auditRunId]);
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: "quality_audits.record_result",
      input: { auditRunId: input.auditRunId, outcome: input.outcome.kind },
      succeeded: true,
      entityId: input.auditRunId,
      resultSummary: `${
        settled.failure
          ? `${settled.status}: ${settled.failure.message.slice(0, 200)}`
          : `${settled.status}: ${settled.problemCount} problem(s)`
      }${settled.vanished.length > 0 ? `; dropped deleted page(s) ${settled.vanished.join(", ")}` : ""}`,
    });
    return ok({ status: settled.status, problemCount: settled.problemCount });
  },
});
