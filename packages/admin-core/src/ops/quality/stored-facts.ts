// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what the audit of a pipeline Stage
 * reads of the facts the Stage took while it rendered
 * (quality/stage-facts/, `docs/quality-checks.md`).
 *
 *   quality_audits.stored_facts_target   the deploy target of a running
 *                                        audit: where its Stage's kept
 *                                        facts objects lie
 *
 * The objects themselves are no rows: the pipeline's store keeps one per
 * chunk for as long as a page row of the pipeline's record names the chunk
 * (stage/pipeline/consumer-hosts.ts). Which chunk holds a page's facts is
 * part of the claim (`quality_audits.claim`, lifecycle.ts), read through
 * the record's own readers. The job's `stored-facts` report
 * (quality/audit-job-kind.ts) asks for objects by run and chunk; this op
 * gives its handler the store they are in, and only while the audit runs.
 */

import { defineOperation } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { rowToTarget, TARGET_COLUMNS, type TargetDbRow, targetRow } from "../deploy-common.js";

export const storedFactsTargetOp = defineOperation({
  name: "quality_audits.stored_facts_target",
  readScope: "request",
  // Why human-only: job-internal — the audit's job asks for the kept facts
  // of the Stage it audits (quality/audit-job-kind.ts `stored-facts`);
  // nothing else reads them.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ auditRunId: z.string().uuid() }).strict(),
  output: z.object({ target: targetRow }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT ${TARGET_COLUMNS} FROM deploy_targets
      WHERE id = (SELECT r.target_id FROM quality_audit_runs q
                  JOIN deploy_runs r ON r.id = q.deploy_run_id
                  WHERE q.id = ${input.auditRunId}::uuid AND q.status = 'running')
    `)) as unknown as TargetDbRow[];
    const row = rows[0];
    if (!row) {
      return err({
        kind: "HandlerError",
        operation: "quality_audits.stored_facts_target",
        message: `audit run ${input.auditRunId} is not running: only the job that claimed an audit reads its Stage's kept facts`,
        refusal: true,
      });
    }
    return ok({ target: rowToTarget(row) });
  },
});
