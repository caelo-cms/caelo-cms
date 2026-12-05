// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the scheduler tick's daily sweep of the audit's kept facts parts
 * no page record names any more (`quality_audits.gc_fact_parts`): a page
 * whose facts changed, or that left the build, leaves the parts only it
 * carried behind.
 */

import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import { REPORTING_JOB_CTX } from "../reporting-jobs/kind.js";

/** Sweep once; returns how many parts went. */
export async function sweepFactParts(deps: {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}): Promise<number> {
  const r = await execute(
    deps.registry,
    deps.adapter,
    REPORTING_JOB_CTX,
    "quality_audits.gc_fact_parts",
    {},
  );
  if (!r.ok) throw new Error(`quality_audits.gc_fact_parts failed: ${describeError(r.error)}`);
  return (r.value as { removed: number }).removed;
}
