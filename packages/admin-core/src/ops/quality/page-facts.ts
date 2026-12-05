// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 (epic #1872, step I) — the facts the quality audit's checks took of
 * each staged page, kept by the page's bytes (`quality_page_facts`,
 * migration 1170; quality/checks/page-facts-pipeline.ts says why kept facts
 * give the findings an audit that reads every page gives).
 *
 *   quality_audits.read_page_facts    the kept facts of a running audit's
 *                                     pages whose key matches
 *   quality_audits.write_page_facts   keep facts the audit's job took
 *   quality_audits.rebuild_page_facts empty the table: the next audit of
 *                                     each target reads every page
 *
 * The admin never reads facts: it keeps the gzip the job sent and returns
 * it as it is. A page's row follows the build record's row of the page
 * (foreign key, ON DELETE CASCADE), so a page a Stage drops loses its
 * facts with its record, and facts exist only for pages a record names.
 */

import { defineOperation, type QueryError, textArray, uuidArray } from "@caelo-cms/query-api";
import { err, ok, type Result } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  auditFactsReadSchema,
  auditFactsWriteSchema,
  type WireKeptFacts,
  wireKeptFactsSchema,
} from "../../quality/audit-job-wire.js";
import { jsonbParam } from "../../sql-helpers.js";

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

/** The staging target a running audit audits, or null when it is not running. */
async function runningAuditTarget(tx: Tx, auditRunId: string): Promise<string | null> {
  const rows = (await tx.execute(sql`
    SELECT r.target_id::text AS target_id
    FROM quality_audit_runs q JOIN deploy_runs r ON r.id = q.deploy_run_id
    WHERE q.id = ${auditRunId}::uuid AND q.status = 'running'
  `)) as unknown as { target_id: string }[];
  return rows[0]?.target_id ?? null;
}

function notRunning(operation: string, auditRunId: string): Result<never, QueryError> {
  return err({
    kind: "HandlerError",
    operation,
    message: `audit run ${auditRunId} is not running: only the job that claimed an audit reads and keeps its pages' facts`,
    refusal: true,
  });
}

export const readPageFactsOp = defineOperation({
  name: "quality_audits.read_page_facts",
  readScope: "request",
  // Why human-only: job-internal — the audit's job asks for the facts it
  // keeps (#1885, quality/audit-job-kind.ts `facts-read`); nothing else
  // reads them.
  actorScope: ["system"],
  database: "cms_admin",
  input: auditFactsReadSchema.extend({ auditRunId: z.string().uuid() }).strict(),
  output: z.object({ facts: z.array(wireKeptFactsSchema) }),
  handler: async (_ctx, input, tx) => {
    const target = await runningAuditTarget(tx, input.auditRunId);
    if (target === null) return notRunning("quality_audits.read_page_facts", input.auditRunId);
    if (input.pages.length === 0) return ok({ facts: [] });
    const rows = (await tx.execute(sql`
      SELECT f.page_id::text AS page_id, f.facts_key, f.deps, encode(f.facts, 'base64') AS facts
      FROM unnest(${uuidArray(input.pages.map((p) => p.pageId))},
                  ${textArray(input.pages.map((p) => p.key))}) AS t(page_id, facts_key)
      JOIN quality_page_facts f
        ON f.target_id = ${target}::uuid AND f.page_id = t.page_id AND f.facts_key = t.facts_key
    `)) as unknown as {
      page_id: string;
      facts_key: string;
      deps: Record<string, string>;
      facts: string;
    }[];
    return ok({
      facts: rows.map(
        (r): WireKeptFacts => ({
          pageId: r.page_id,
          key: r.facts_key,
          deps: r.deps,
          // `encode(…, 'base64')` breaks lines every 76 characters.
          facts: r.facts.replace(/\n/g, ""),
        }),
      ),
    });
  },
});

export const writePageFactsOp = defineOperation({
  name: "quality_audits.write_page_facts",
  readScope: "request",
  // Why human-only: job-internal — the audit's job keeps the facts it took
  // (#1885, quality/audit-job-kind.ts `facts-write`).
  actorScope: ["system"],
  database: "cms_admin",
  input: auditFactsWriteSchema.extend({ auditRunId: z.string().uuid() }).strict(),
  output: z.object({
    /** Pages whose facts are kept now. */
    kept: z.number().int().nonnegative(),
    /** Pages no build record names (deleted meanwhile): nothing to keep them by. */
    skipped: z.number().int().nonnegative(),
  }),
  handler: async (_ctx, input, tx) => {
    const target = await runningAuditTarget(tx, input.auditRunId);
    if (target === null) return notRunning("quality_audits.write_page_facts", input.auditRunId);
    if (input.pages.length === 0) return ok({ kept: 0, skipped: 0 });
    const rows = (await tx.execute(sql`
      INSERT INTO quality_page_facts AS f (target_id, page_id, facts_key, deps, facts, updated_at)
      SELECT r.target_id, r.page_id, x.facts_key, x.deps, decode(x.facts, 'base64'), clock_timestamp()
      FROM jsonb_to_recordset(${jsonbParam(
        input.pages.map((p) => ({
          page_id: p.pageId,
          facts_key: p.key,
          deps: p.deps,
          facts: p.facts,
        })),
      )}) AS x(page_id uuid, facts_key text, deps jsonb, facts text)
      JOIN stage_page_records r ON r.target_id = ${target}::uuid AND r.page_id = x.page_id
      ON CONFLICT (target_id, page_id) DO UPDATE SET
        facts_key = EXCLUDED.facts_key, deps = EXCLUDED.deps, facts = EXCLUDED.facts,
        updated_at = EXCLUDED.updated_at
      RETURNING f.page_id
    `)) as unknown as { page_id: string }[];
    return ok({ kept: rows.length, skipped: input.pages.length - rows.length });
  },
});

export const rebuildPageFactsOp = defineOperation({
  name: "quality_audits.rebuild_page_facts",
  // Why human-only: system-only. Derived state no one decides about: the
  // repair path of docs/dev/state-and-changes.md rule 3; the next audit of
  // each target reads every page and keeps its facts again. No tool.
  actorScope: ["system"],
  // Why site-wide: a rebuild of the whole table (its purpose).
  readScope: "site",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ removed: z.number().int().nonnegative() }),
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      WITH gone AS (DELETE FROM quality_page_facts RETURNING 1) SELECT count(*)::int AS n FROM gone
    `)) as unknown as { n: number }[];
    return ok({ removed: rows[0]?.n ?? 0 });
  },
});
