// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — `check_verdicts.rebuild`: the rebuild-from-source of the
 * build's stored check verdicts (`check_verdicts`, migration 1140; the
 * store, `apps/static-generator/src/check-verdicts.ts`).
 *
 * A row holds only the fingerprint of an input a check found clean, so the
 * table is rebuilt from source by emptying it: the next build of every
 * page runs both checks on every input again and stores each clean one,
 * exactly the keys a build from an empty table stores (the maintained ==
 * rebuilt test, `check-verdicts.integration.test.ts`). That first build is
 * also the backfill after the release that adds the table.
 */

import { defineOperation } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** `check_verdicts.rebuild` — empty the stored verdicts; the next full build stores them again. */
export const rebuildCheckVerdictsOp = defineOperation({
  name: "check_verdicts.rebuild",
  // Why human-only: system-only. Derived state no one decides about: the
  // repair path of docs/dev/state-and-changes.md rule 3, never editing,
  // and no tool (the tool catalogue shrinks, CLAUDE.md §11).
  actorScope: ["system"],
  // Why site-wide: a rebuild of the whole table (its purpose).
  readScope: "site",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    /** Verdicts removed; the next build of every page stores them again. */
    removed: z.number().int().nonnegative(),
  }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      WITH gone AS (DELETE FROM check_verdicts RETURNING 1)
      SELECT count(*)::int AS n FROM gone
    `)) as unknown as { n: number }[];
    return ok({ removed: rows[0]?.n ?? 0 });
  },
});
