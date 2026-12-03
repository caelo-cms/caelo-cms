// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — the repair path of `content_font_texts` (migration 1110): the
 * content instances' texts the font usage scan reads, kept by triggers on
 * content_instances (rule 3 of docs/dev/state-and-changes.md). The rebuild
 * derives the table from the instances again and reports how far the
 * triggers had drifted; the test preload checks the same after every
 * integration file.
 */

import { defineOperation, type TransactionRunner } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** Drift of `content_font_texts` from content_instances: rows missing and rows extra. */
export async function contentFontTextsDrift(
  tx: TransactionRunner,
): Promise<{ missing: number; extra: number }> {
  const rows = (await tx.execute(sql`
    WITH expected AS (SELECT * FROM caelo_content_font_texts_expected()),
         maintained AS (SELECT content_instance_id, label, text FROM content_font_texts)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) d) AS missing,
           (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) d) AS extra`)) as unknown as {
    missing: number;
    extra: number;
  }[];
  return { missing: rows[0]?.missing ?? 0, extra: rows[0]?.extra ?? 0 };
}

export const rebuildContentFontTextsOp = defineOperation({
  name: "themes.rebuild_content_font_texts",
  // Why human-only: system-only. Derived state the database maintains
  // itself; the rebuild is the repair path of rule 3
  // (docs/dev/state-and-changes.md), never part of editing.
  actorScope: ["system"],
  // Why site-wide: a rebuild re-derives the text of every content instance.
  readScope: "site",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    /** Rows the table holds after the rebuild. */
    rows: z.number().int().nonnegative(),
    /** Drift found before the rebuild (0/0 = the triggers were exact). */
    drift: z.object({
      missing: z.number().int().nonnegative(),
      extra: z.number().int().nonnegative(),
    }),
  }),
  handler: async (_ctx, _input, tx) => {
    const drift = await contentFontTextsDrift(tx);
    const rows = (await tx.execute(
      sql`SELECT caelo_content_font_texts_rebuild()::int AS n`,
    )) as unknown as { n: number }[];
    return ok({ rows: rows[0]?.n ?? 0, drift });
  },
});
