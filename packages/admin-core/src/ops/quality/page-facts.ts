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
 *   quality_audits.rebuild_page_facts empty both tables: the next audit of
 *                                     each target reads every page
 *
 * The admin never reads facts: it keeps the gzip the job sent and returns
 * it as it is. A page's row follows the build record's row of the page
 * (foreign key, ON DELETE CASCADE), so a page a Stage drops loses its
 * facts with its record, and facts exist only for pages a record names.
 *
 * #1885 (migration 1171) — a record names parts (page-facts-parts.ts), each
 * kept once per target by its digest: the chrome's facts once for the
 * site, not once per page.
 *
 *   quality_audits.read_fact_parts    the parts kept records name
 *   quality_audits.find_unused_fact_parts    parts no record names (the daily sweep)
 *   quality_audits.delete_unused_fact_parts  drop them, each checked again
 *
 * A part no record names any more goes with the daily sweep; a record
 * naming a part that went (a sweep racing a write) only makes the next
 * audit read that page again.
 */

import { defineOperation, type QueryError, textArray, uuidArray } from "@caelo-cms/query-api";
import { err, ok, type Result } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  auditFactsPartsReadSchema,
  auditFactsReadSchema,
  auditFactsWriteSchema,
  type WireFactsPart,
  type WireKeptFacts,
  wireFactsPartSchema,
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
      SELECT f.page_id::text AS page_id, f.facts_key, f.deps, encode(f.facts, 'base64') AS facts,
             f.parts
      FROM unnest(${uuidArray(input.pages.map((p) => p.pageId))},
                  ${textArray(input.pages.map((p) => p.key))}) AS t(page_id, facts_key)
      JOIN quality_page_facts f
        ON f.target_id = ${target}::uuid AND f.page_id = t.page_id AND f.facts_key = t.facts_key
    `)) as unknown as {
      page_id: string;
      facts_key: string;
      deps: Record<string, string>;
      facts: string;
      parts: string[];
    }[];
    return ok({
      facts: rows.map(
        (r): WireKeptFacts => ({
          pageId: r.page_id,
          key: r.facts_key,
          deps: r.deps,
          // `encode(…, 'base64')` breaks lines every 76 characters.
          facts: r.facts.replace(/\n/g, ""),
          parts: r.parts,
        }),
      ),
    });
  },
});

export const readFactPartsOp = defineOperation({
  name: "quality_audits.read_fact_parts",
  readScope: "request",
  // Why human-only: job-internal — the audit's job asks for the parts its
  // kept records name (#1885, quality/audit-job-kind.ts `facts-parts-read`).
  actorScope: ["system"],
  database: "cms_admin",
  input: auditFactsPartsReadSchema.extend({ auditRunId: z.string().uuid() }).strict(),
  output: z.object({ parts: z.array(wireFactsPartSchema) }),
  handler: async (_ctx, input, tx) => {
    const target = await runningAuditTarget(tx, input.auditRunId);
    if (target === null) return notRunning("quality_audits.read_fact_parts", input.auditRunId);
    if (input.digests.length === 0) return ok({ parts: [] });
    const rows = (await tx.execute(sql`
      SELECT p.digest, encode(p.items, 'base64') AS items
      FROM quality_fact_parts p
      WHERE p.target_id = ${target}::uuid AND p.digest = ANY(${textArray(input.digests)})
    `)) as unknown as { digest: string; items: string }[];
    return ok({
      parts: rows.map(
        (r): WireFactsPart => ({ digest: r.digest, items: r.items.replace(/\n/g, "") }),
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
    // One row per page and per digest: an upsert that lists a key twice
    // fails ("cannot affect row a second time"). The job sends each once;
    // a later record of a page wins, as it would in two writes.
    const pages = [...new Map(input.pages.map((p) => [p.pageId, p])).values()];
    const parts = [...new Map(input.parts.map((p) => [p.digest, p])).values()];
    // A report may carry parts only (a batch whose parts exceed one
    // report's cap sends them ahead of its records, audit-job.ts).
    const rows =
      pages.length === 0
        ? []
        : ((await tx.execute(sql`
      INSERT INTO quality_page_facts AS f
        (target_id, page_id, facts_key, deps, facts, parts, updated_at)
      SELECT r.target_id, r.page_id, x.facts_key, x.deps, decode(x.facts, 'base64'),
             ARRAY(SELECT jsonb_array_elements_text(x.parts)), clock_timestamp()
      FROM jsonb_to_recordset(${jsonbParam(
        pages.map((p) => ({
          page_id: p.pageId,
          facts_key: p.key,
          deps: p.deps,
          facts: p.facts,
          parts: p.parts,
        })),
      )}) AS x(page_id uuid, facts_key text, deps jsonb, facts text, parts jsonb)
      JOIN stage_page_records r ON r.target_id = ${target}::uuid AND r.page_id = x.page_id
        -- #1883 — a row a Stage that ended wrote: a page a building or
        -- stopped Stage wrote is another file than the audited one.
        AND EXISTS (SELECT 1 FROM deploy_runs d WHERE d.id = r.run_id AND d.status = 'succeeded')
      ON CONFLICT (target_id, page_id) DO UPDATE SET
        facts_key = EXCLUDED.facts_key, deps = EXCLUDED.deps, facts = EXCLUDED.facts,
        parts = EXCLUDED.parts, updated_at = EXCLUDED.updated_at
      RETURNING f.page_id
    `)) as unknown as { page_id: string }[]);
    // A part another record keeps already is the same bytes: kept once.
    if (parts.length > 0) {
      await tx.execute(sql`
        INSERT INTO quality_fact_parts (target_id, digest, items)
        SELECT ${target}::uuid, x.digest, decode(x.items, 'base64')
        FROM jsonb_to_recordset(${jsonbParam(parts)}) AS x(digest text, items text)
        -- A part is written only when the audit holds none it could trust:
        -- one kept with other items than its digest names (#1885 review)
        -- is replaced; the same items leave the row as it is. The items are
        -- the job's gzip: a runtime whose gzip writes other bytes for the
        -- same JSON rewrites each part once, the next time it is written.
        ON CONFLICT (target_id, digest) DO UPDATE SET items = EXCLUDED.items
          WHERE quality_fact_parts.items IS DISTINCT FROM EXCLUDED.items
      `);
    }
    return ok({ kept: rows.length, skipped: pages.length - rows.length });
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
    await tx.execute(sql`DELETE FROM quality_fact_parts`);
    return ok({ removed: rows[0]?.n ?? 0 });
  },
});

/** Unused parts one sweep finds at most, across targets (the rest wait for the next day). */
export const FACT_PARTS_FIND_MAX = 200_000;

/** Parts one delete names at most (one statement, its own transaction). */
export const FACT_PARTS_DELETE_BATCH = 5000;

export const findUnusedFactPartsOp = defineOperation({
  name: "quality_audits.find_unused_fact_parts",
  // Why human-only: system-only. The scheduler tick's daily sweep of
  // derived state (scheduler/core-tasks.ts `quality-fact-parts-gc`); no tool.
  actorScope: ["system"],
  // Why site-wide: a pass over every kept part and record reference (its purpose).
  readScope: "site",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    targets: z.array(
      z.object({
        targetId: z.string().uuid(),
        digests: z.array(z.string()).max(FACT_PARTS_FIND_MAX),
      }),
    ),
  }),
  handler: async (_ctx, _input, tx) => {
    const targets = (await tx.execute(sql`
      SELECT id::text AS id FROM deploy_targets ORDER BY id
    `)) as unknown as { id: string }[];
    const out: { targetId: string; digests: string[] }[] = [];
    let room = FACT_PARTS_FIND_MAX;
    for (const t of targets) {
      if (room <= 0) break;
      // One pass per target and day: every part against every reference,
      // joined by hash (a join that outgrows work_mem goes on in batches on
      // disk, where a set operation would sort everything), in the "C"
      // collation both columns carry. The deletes recheck each part.
      const rows = (await tx.execute(sql`
        SELECT p.digest FROM quality_fact_parts p
        WHERE p.target_id = ${t.id}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM quality_page_facts f CROSS JOIN LATERAL unnest(f.parts) AS r(digest)
            WHERE f.target_id = ${t.id}::uuid AND r.digest = p.digest)
        LIMIT ${room}
      `)) as unknown as { digest: string }[];
      if (rows.length === 0) continue;
      out.push({ targetId: t.id, digests: rows.map((r) => r.digest) });
      room -= rows.length;
    }
    return ok({ targets: out });
  },
});

export const deleteUnusedFactPartsOp = defineOperation({
  name: "quality_audits.delete_unused_fact_parts",
  // Why human-only: system-only, the second step of the daily sweep above.
  actorScope: ["system"],
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      targetId: z.string().uuid(),
      digests: z.array(z.string()).min(1).max(FACT_PARTS_DELETE_BATCH),
    })
    .strict(),
  output: z.object({ removed: z.number().int().nonnegative() }),
  handler: async (_ctx, input, tx) => {
    // One statement that checks each part again, by the records' index on
    // `parts`: a record committed since the parts were found keeps them.
    const rows = (await tx.execute(sql`
      WITH gone AS (
        DELETE FROM quality_fact_parts p
        WHERE p.target_id = ${input.targetId}::uuid
          AND p.digest = ANY(${textArray(input.digests)})
          AND NOT EXISTS (
            SELECT 1 FROM quality_page_facts f
            WHERE f.target_id = ${input.targetId}::uuid AND f.parts @> ARRAY[p.digest])
        RETURNING 1)
      SELECT count(*)::int AS n FROM gone
    `)) as unknown as { n: number }[];
    return ok({ removed: rows[0]?.n ?? 0 });
  },
});
