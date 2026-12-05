// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the scheduler tick's daily sweep of the audit's kept facts parts
 * no page record names any more: a page
 * whose facts changed, or that left the build, leaves the parts only it
 * carried behind.
 */

import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import { describeError } from "../ai/tools/_describe-error.js";
import { FACT_PARTS_DELETE_BATCH } from "../ops/quality/page-facts.js";
import { REPORTING_JOB_CTX } from "../reporting-jobs/kind.js";

/**
 * Sweep once: find the unused parts of every target in one pass each
 * (`quality_audits.find_unused_fact_parts`), then delete them in batches,
 * each one statement that checks every part again
 * (`quality_audits.delete_unused_fact_parts`). Returns how many went.
 */
export async function sweepFactParts(deps: {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}): Promise<number> {
  const call = async <T>(name: string, input: unknown): Promise<T> => {
    const r = await execute(deps.registry, deps.adapter, REPORTING_JOB_CTX, name, input);
    if (!r.ok) throw new Error(`${name} failed: ${describeError(r.error)}`);
    return r.value as T;
  };
  const found = await call<{ targets: { targetId: string; digests: string[] }[] }>(
    "quality_audits.find_unused_fact_parts",
    {},
  );
  let removed = 0;
  for (const t of found.targets) {
    for (let i = 0; i < t.digests.length; i += FACT_PARTS_DELETE_BATCH) {
      const r = await call<{ removed: number }>("quality_audits.delete_unused_fact_parts", {
        targetId: t.targetId,
        digests: t.digests.slice(i, i + FACT_PARTS_DELETE_BATCH),
      });
      removed += r.removed;
    }
  }
  return removed;
}
