// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 — load what the Publish gate decides on: the newest audit of
 * a staging deploy run plus the live acceptances of its pages. Shared by
 * `deploy.promote` (the one choke point every Publish-live path runs
 * through, including the approval path that calls its handler directly)
 * and the gate read ops. Kept free of deploy imports so deploy.ts can use
 * it without an import cycle.
 */

import { type defineOperation, uuidArray } from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";
import { type RenderReport, renderReportSchema } from "../../deploy/render-failures.js";
import { type LinkNotice, linkNoticeSchema } from "../../links/link-notice.js";
import type { CheckRuleProblem } from "../../quality/checks/evaluate.js";
import {
  checkKey,
  decideGate,
  findingKey,
  type GateAudit,
  type GateDecision,
  resourceKey,
  scoreKey,
} from "../../quality/gate.js";
import type { QualityCategory, QualityProblem } from "../../quality/ratchet.js";

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

/** The newest audit of `deployRunId`, shaped for the gate (null = none). */
export async function loadGateAudit(tx: Tx, deployRunId: string): Promise<GateAudit | null> {
  return loadGateAuditWhere(tx, sql`deploy_run_id = ${deployRunId}::uuid`);
}

/** One audit run by id, shaped for the gate (null = none). */
export async function loadGateAuditById(tx: Tx, auditRunId: string): Promise<GateAudit | null> {
  return loadGateAuditWhere(tx, sql`id = ${auditRunId}::uuid`);
}

async function loadGateAuditWhere(tx: Tx, where: SQL): Promise<GateAudit | null> {
  const runs = (await tx.execute(sql`
    SELECT id::text AS id, status, gate_rules, error_code, error_message,
           publish_override_by::text AS publish_override_by, publish_override_reason,
           COALESCE(checks->'siteProblems', '[]'::jsonb) AS site_problems, feed_wait
    FROM quality_audit_runs
    WHERE ${where}
    ORDER BY created_at DESC LIMIT 1
  `)) as unknown as {
    id: string;
    status: GateAudit["status"];
    gate_rules: number;
    error_code: string | null;
    error_message: string | null;
    publish_override_by: string | null;
    publish_override_reason: string | null;
    site_problems: unknown;
    feed_wait: GateAudit["feedWait"];
  }[];
  const run = runs[0];
  if (!run) return null;
  const pages = (await tx.execute(sql`
    SELECT qp.page_id::text AS page_id, p.current_path, qp.url, qp.problems
    FROM quality_audit_pages qp
    -- Deliberately NOT filtered on deleted_at: the staged build is frozen
    -- and still contains a page deleted after its audit, problems and all.
    JOIN pages p ON p.id = qp.page_id
    WHERE qp.audit_run_id = ${run.id}::uuid
    ORDER BY (p.current_path = '/') DESC, p.current_path
  `)) as unknown as { page_id: string; current_path: string; url: string; problems: unknown }[];
  return {
    id: run.id,
    status: run.status,
    gateRules: Number(run.gate_rules),
    errorCode: run.error_code,
    errorMessage: run.error_message,
    feedWait: run.status === "queued" ? (run.feed_wait ?? null) : null,
    publishOverride:
      run.publish_override_by !== null
        ? { by: run.publish_override_by, reason: run.publish_override_reason ?? "" }
        : null,
    pages: pages.map((p) => ({
      pageId: p.page_id,
      pagePath: p.current_path,
      pageUrl: p.url,
      problems: p.problems as QualityProblem[],
    })),
    siteProblems: run.site_problems as CheckRuleProblem[],
  };
}

/**
 * Live acceptances of the given pages plus the page-less ones (site-wide
 * findings-check rules, and audits accepted for a shipped file, #1446),
 * keyed for `decideGate`.
 */
export async function loadAcceptances(
  tx: Tx,
  pageIds: readonly string[],
): Promise<{
  findings: Map<string, number | null>;
  scores: Map<string, number>;
  checks: Map<string, number>;
  resources: Map<string, number>;
}> {
  const findings = new Map<string, number | null>();
  const scores = new Map<string, number>();
  const checks = new Map<string, number>();
  const resources = new Map<string, number>();
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, kind, audit_id, category, accepted_score, accepted_count,
           resource_path
    FROM quality_acceptances
    WHERE revoked_at IS NULL
      AND (page_id = ANY(${uuidArray(pageIds)}) OR page_id IS NULL)
  `)) as unknown as {
    page_id: string | null;
    kind: "finding" | "score" | "check";
    audit_id: string | null;
    category: QualityCategory | null;
    accepted_score: number | null;
    accepted_count: number | null;
    resource_path: string | null;
  }[];
  for (const r of rows) {
    if (r.kind === "check" && r.audit_id && r.accepted_count !== null) {
      checks.set(checkKey(r.page_id, r.audit_id), r.accepted_count);
      continue;
    }
    if (r.resource_path !== null && r.audit_id && r.accepted_score !== null) {
      resources.set(resourceKey(r.audit_id, r.resource_path), Number(r.accepted_score));
      continue;
    }
    if (r.page_id === null) continue;
    if (r.kind === "finding" && r.audit_id) {
      findings.set(
        findingKey(r.page_id, r.audit_id),
        r.accepted_score === null ? null : Number(r.accepted_score),
      );
    }
    if (r.kind === "score" && r.category && r.accepted_score !== null) {
      scores.set(scoreKey(r.page_id, r.category), Number(r.accepted_score));
    }
  }
  return { findings, scores, checks, resources };
}

/** The gate decision for publishing `deployRunId`. */
export async function publishGateForRun(tx: Tx, deployRunId: string): Promise<GateDecision> {
  const audit = await loadGateAudit(tx, deployRunId);
  const acceptances = await loadAcceptances(tx, audit?.pages.map((p) => p.pageId) ?? []);
  const recorded = await loadRunBuildNotices(tx, deployRunId);
  return decideGate(audit, acceptances, recorded.linkNotice, recorded.renderReport);
}

/**
 * What a run's build recorded about itself: the language links it rendered
 * (#1240) and the content it could not render (#1604).
 */
async function loadRunBuildNotices(
  tx: Tx,
  deployRunId: string,
): Promise<{ linkNotice: LinkNotice | null; renderReport: RenderReport | null }> {
  const rows = (await tx.execute(sql`
    SELECT link_notice, render_report FROM deploy_runs WHERE id = ${deployRunId}::uuid
  `)) as unknown as { link_notice: unknown; render_report: unknown }[];
  const link = rows[0]?.link_notice ?? null;
  const render = rows[0]?.render_report ?? null;
  return {
    linkNotice: link === null ? null : linkNoticeSchema.parse(link),
    renderReport: render === null ? null : renderReportSchema.parse(render),
  };
}

/** The newest succeeded deploy run of a target (what Publish would ship). */
export async function latestSucceededRun(
  tx: Tx,
  targetName: string,
): Promise<{ id: string; env: string } | null> {
  const rows = (await tx.execute(sql`
    SELECT r.id::text AS id, t.env
    FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
    WHERE t.name = ${targetName} AND r.status = 'succeeded' AND r.build_id IS NOT NULL
    ORDER BY r.started_at DESC LIMIT 1
  `)) as unknown as { id: string; env: string }[];
  return rows[0] ?? null;
}
