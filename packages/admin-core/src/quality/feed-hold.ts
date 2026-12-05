// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 2) — a Stage's audit waits while a content-feed plugin
 * re-checks every page (its full pass): its findings of the staged pages
 * are not all there yet. Its own module so the audit's start
 * (start-audit-job.ts) and the tick's backstop (audit-job-kind.ts) share it
 * without importing each other.
 */

import { draftAuditWait, type FeedAuditWait, feedAuditWait } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import { type AdminJobDeps, REPORTING_JOB_CTX } from "../reporting-jobs/kind.js";

/**
 * Whether queued audits `auditRunIds` wait for a content-feed plugin now:
 * records for whom (or that they wait for none) and answers the audits
 * that wait. An audit that waits is not started; its findings would lack
 * the pages a plugin has not re-checked yet, or read state its draft feed
 * has not brought up to the audit's Stage (#1843 review, X4: each audit
 * against its own journal mark).
 *
 * @returns per audit that waits, for whom.
 */
export async function holdForFeed(
  deps: AdminJobDeps,
  auditRunIds: readonly string[],
): Promise<ReadonlyMap<string, readonly FeedAuditWait[]>> {
  const out = new Map<string, readonly FeedAuditWait[]>();
  if (auditRunIds.length === 0) return out;
  const stage = await feedAuditWait();
  for (const auditRunId of auditRunIds) {
    const waits = [...stage, ...(await draftAuditWait(auditRunId))];
    const r = await execute(
      deps.registry,
      deps.adapter,
      REPORTING_JOB_CTX,
      "quality_audits.set_feed_wait",
      { auditRunIds: [auditRunId], wait: waits.length > 0 ? waits : null },
    );
    if (!r.ok) throw new Error(`quality_audits.set_feed_wait failed: ${describeError(r.error)}`);
    if (waits.length > 0) out.set(auditRunId, waits);
  }
  return out;
}
