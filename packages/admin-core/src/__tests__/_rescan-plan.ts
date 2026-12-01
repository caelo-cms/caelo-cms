// SPDX-License-Identifier: MPL-2.0

/**
 * Runs operations under the plan that makes a wrongly written claim take
 * more rows than its limit (docs/dev/claim-queries.md, #1830).
 *
 * `UPDATE t … WHERE id IN (SELECT id … LIMIT n FOR UPDATE SKIP LOCKED)` is
 * correct only while Postgres runs the subquery once. As the inner side of
 * a nested-loop semi join it runs once per row of `t`, and each run skips
 * the rows this statement already changed, so the limit moves on until
 * every row is taken. The planner picks that plan on its own (CI's index
 * gate hit it); here it is forced, so a claim is tested under it every time.
 */

import {
  type DatabaseAdapter,
  joinHeldTransaction,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/**
 * With these off, a semi join can neither hash, sort or merge its subquery
 * nor keep its rows for the next loop: it runs it again for every outer row.
 */
const RESCAN_PLAN_OFF = [
  "enable_hashagg",
  "enable_sort",
  "enable_hashjoin",
  "enable_mergejoin",
  "enable_material",
] as const;

/**
 * Runs `fn` with every operation it executes on `database` planned that way.
 * The operations join one transaction of this helper, which holds the
 * planner settings; it commits when `fn` returns.
 *
 * @param database the database the operations under test run on
 * @returns what `fn` returned
 */
export async function underRescanPlan<T>(
  adapter: DatabaseAdapter,
  database: "cms_admin" | "cms_public",
  ctx: ExecutionContext,
  fn: () => Promise<T>,
): Promise<T> {
  const body = async (tx: TransactionRunner): Promise<T> => {
    for (const knob of RESCAN_PLAN_OFF) {
      await tx.execute(sql`SELECT set_config(${knob}, 'off', true)`);
    }
    return joinHeldTransaction(fn);
  };
  const options = { holder: "test.rescan-plan" };
  return database === "cms_admin"
    ? adapter.withAdminTransaction(ctx, body, options)
    : adapter.withPublicTransaction(ctx, body, options);
}
