// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 2) — a Stage's audit waits while a content-feed plugin
 * re-checks every page (its full pass): its findings of the staged pages
 * are not all there yet. Its own module so the audit's start
 * (start-audit-job.ts) and the tick's backstop (audit-job-kind.ts) share it
 * without importing each other.
 */

import { type FeedAuditWait, feedAuditWait } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import { type AdminJobDeps, REPORTING_JOB_CTX } from "../reporting-jobs/kind.js";

/**
 * Whether queued audits `auditRunIds` wait for a content-feed plugin now:
 * records for whom (or that they wait for none) and answers the plugins.
 * An audit that waits is not started; its findings would lack the pages
 * that plugin has not re-checked yet.
 */
export async function holdForFeed(
  deps: AdminJobDeps,
  auditRunIds: readonly string[],
): Promise<readonly FeedAuditWait[]> {
  if (auditRunIds.length === 0) return [];
  const waits = await feedAuditWait();
  for (let i = 0; i < auditRunIds.length; i += 50) {
    const r = await execute(
      deps.registry,
      deps.adapter,
      REPORTING_JOB_CTX,
      "quality_audits.set_feed_wait",
      {
        auditRunIds: auditRunIds.slice(i, i + 50),
        wait: waits.length > 0 ? waits : null,
      },
    );
    if (!r.ok) throw new Error(`quality_audits.set_feed_wait failed: ${describeError(r.error)}`);
  }
  return waits;
}
