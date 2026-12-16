// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 2) — `quality_audits.set_feed_wait`: what a queued audit
 * waits for. A Stage's audit reads every content-feed plugin's findings of
 * the staged pages; a plugin that is re-checking every page (its full pass
 * after activation, a new version, new settings or its own request) has
 * not answered them all yet. The admin then holds the audit's job
 * (quality/start-audit-job.ts, the backstop's `listUnstarted`) and records
 * here for whom and how far, so the editor, the AI and Publish live say
 * "seo is re-checking 331 pages, 120 done" instead of a bare "running". The
 * tick's backstop refreshes it while the passes run, clears it and starts
 * the job once none runs: the audit never fails on a time limit for it.
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../../sql-helpers.js";

/** One plugin a queued audit waits for. */
export const feedWaitEntrySchema = z
  .object({
    pluginId: z.string().uuid(),
    slug: z.string().max(120),
    reason: z.enum(["new", "version", "settings", "request", "stage"]).nullable(),
    done: z.number().int().min(0),
    total: z.number().int().min(0),
    /** #1843 review — `draft`: its draft feed (X4); absent: its full pass. */
    feed: z.enum(["stage", "draft"]).optional(),
    /** #1843 review (X12) — passes in a row it asked for while the previous one ran. */
    askedInRow: z.number().int().min(0).optional(),
    /**
     * #1998 — when its pass is expected to end (ISO time), refreshed with
     * the wait every tick; null while it cannot say yet. A release before
     * #1998 reads past it (it does not validate what it reads back).
     */
    expectedEndAt: z.string().datetime().nullable().optional(),
  })
  .strict();

export type FeedWaitEntry = z.infer<typeof feedWaitEntrySchema>;

export const setAuditFeedWaitOp = defineOperation({
  name: "quality_audits.set_feed_wait",
  readScope: "request",
  // Why system-only: the admin's audit start and the tick's backstop
  // record what they hold an audit for; nobody sets it by hand.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      auditRunIds: z.array(z.string().uuid()).min(1).max(50),
      /** The plugins it waits for; null when it waits for none (its job starts). */
      wait: z.array(feedWaitEntrySchema).max(64).nullable(),
    })
    .strict(),
  output: z.object({ updated: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    // Only a queued audit waits: one that started or ended keeps its row.
    const rows = (await tx.execute(sql`
      UPDATE quality_audit_runs SET feed_wait = ${input.wait === null ? null : jsonbParam(input.wait)}
      WHERE id = ANY(${uuidArray(input.auditRunIds)}) AND status = 'queued'
      RETURNING id
    `)) as unknown as unknown[];
    return ok({ updated: rows.length });
  },
});
