// SPDX-License-Identifier: MPL-2.0

/**
 * Runs an operation under the plan that makes a wrongly written claim take
 * more rows than its limit (docs/dev/claim-queries.md, #1830).
 *
 * `UPDATE t … WHERE id IN (SELECT id … LIMIT n FOR UPDATE SKIP LOCKED)` is
 * correct only while Postgres runs the subquery once. As the inner side of
 * a nested-loop semi join it runs once per row of `t`, and each run skips
 * the rows this statement already changed, so the limit moves on. The
 * planner picks that plan on its own (stale statistics are enough); here it
 * is forced, so a claim is tested under it every time.
 *
 * What a case built on this proves: the claim it runs holds its limit. It
 * is not a detector for the statement shape. The window only moves while
 * the row Postgres is looking at lies inside it, so seed the rows in the
 * order the claim picks them; a claim that picks in another order takes its
 * limit even when it is written wrongly. The shape itself is refused by
 * `scripts/claim-queries.test.ts`.
 */

import {
  type DatabaseAdapter,
  execute,
  joinHeldTransaction,
  type OperationRegistry,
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
 * `execute`, with the operation planned that way. The operation joins one
 * transaction of this helper on the operation's own database, which holds
 * the planner settings and commits when the operation returns.
 *
 * @returns the operation's result, as `execute` returns it
 * @throws when no operation of that name is registered
 */
export async function executeUnderRescanPlan(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  name: string,
  input: unknown,
): ReturnType<typeof execute> {
  const op = registry.lookup(name);
  if (!op.ok) throw new Error(`executeUnderRescanPlan: no operation '${name}'`);
  const body = async (tx: TransactionRunner) => {
    for (const knob of RESCAN_PLAN_OFF) {
      await tx.execute(sql`SELECT set_config(${knob}, 'off', true)`);
    }
    return joinHeldTransaction(() => execute(registry, adapter, ctx, name, input));
  };
  const options = { holder: "test.rescan-plan" };
  // The settings must be on the connection the operation runs on.
  return op.value.database === "cms_public"
    ? adapter.withPublicTransaction(ctx, body, options)
    : adapter.withAdminTransaction(ctx, body, options);
}
