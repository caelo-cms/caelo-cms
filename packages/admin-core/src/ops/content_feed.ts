// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed's bookkeeping (docs/content-feed.md
 * "Content feed"). The plugin host calls these while it serves a Stage's
 * build and while it runs full passes on the scheduler tick:
 *
 *   content_feed.stage_offer    per chunk: which pages the Stage must read
 *                               (the staged page store lacks them) and
 *                               which pages each caught-up plugin needs
 *   content_feed.store_facts    the facts a Stage read, into the store
 *   content_feed.record         what plugins received (pending for a
 *                               Stage, direct for a full pass)
 *   content_feed.stage_finish   pages gone and placement counts changed,
 *                               per caught-up plugin; the store's pages
 *   content_feed.discard_run    the Stage failed: its deliveries never
 *                               happened
 *   content_feed.store_findings the audit findings plugins answered for the
 *                               pages of a chunk (replacing theirs)
 *   content_feed.audit_findings a plugin's stored findings of the staged
 *                               pages, and whether every one reached it
 *
 * The full pass's operations are in content_feed_pass.ts; the store's
 * recount and rebuild (check_store, rebuild_store) in content_feed_store.ts.
 *
 * A succeeded Stage's deliveries count through `commitContentFeedRun`
 * (content_feed_commit.ts), inside `collections.finish_stage`, which orders
 * it with every other Stage. Every op but status and request_pass is the
 * system's.
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import { MAX_CHROME_PARTS_PER_SIDE, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../sql-helpers.js";
import { discardContentFeedRun } from "./content_feed_commit.js";
import { CONTENT_FEED_DRAFT_OPS } from "./content_feed_draft.js";
import {
  contentFeedEnsurePassesOp,
  contentFeedPassesIdleOp,
  contentFeedPassStepOp,
  contentFeedReadOp,
  contentFeedRequestPassOp,
  contentFeedStatusOp,
  contentFeedStoreOp,
  contentFeedSweepOp,
} from "./content_feed_pass.js";
import {
  deliveredPageIds,
  deliveryRow,
  hash,
  moduleCounts,
  planModuleCounts,
  readStates,
  storedPageIds,
  uuid,
} from "./content_feed_shared.js";
import { contentFeedCheckStoreOp, contentFeedRebuildStoreOp } from "./content_feed_store.js";

/** A page's placements with their content counts, as the build counted them. */
const placementsSchema = z.array(z.tuple([z.string().max(80), z.number().int().min(0)])).max(5000);

/** A page's chrome parts by hash, in document order around its body (S3, #1876). */
const chromeRefs = z
  .object({
    before: z.array(hash).max(MAX_CHROME_PARTS_PER_SIDE),
    after: z.array(hash).max(MAX_CHROME_PARTS_PER_SIDE),
  })
  .strict();

/** One chrome part's facts as the store keeps them. */
const chromePart = z
  .object({
    hash,
    output: z.record(z.string(), z.unknown()),
    audit: z.record(z.string(), z.unknown()),
  })
  .strict();

/** Placements as one comparable text (their order is the build's). */
const placementsKey = (p: readonly (readonly [string, number])[]) =>
  JSON.stringify([...p].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export const contentFeedStageOfferOp = defineOperation({
  name: "content_feed.stage_offer",
  readScope: "request",
  // Why system-only: the build's own bookkeeping, called by the plugin host.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** The Stage whose build offers the chunk. */
      runId: uuid,
      /** The chunk's pages, the hash of what they ship (HTML + page data) and their placements. */
      pages: z
        .array(z.object({ pageId: uuid, sourceHash: hash, placements: placementsSchema }).strict())
        .min(1)
        .max(1000),
      /** The subscribing plugins, each with its digest and its item hash per page. */
      plugins: z
        .array(
          z
            .object({
              pluginId: uuid,
              digest: hash,
              items: z.array(z.object({ pageId: uuid, itemHash: hash }).strict()).max(1000),
            })
            .strict(),
        )
        .max(64),
    })
    .strict(),
  output: z.object({
    /** Pages the store lacks in this form: the Stage reads their facts. */
    read: z.array(z.string()),
    /**
     * S3 (#1876) — per page to read or needed that the store holds, the
     * hashes of its own facts there: a page whose own facts read the same
     * is written without them (`store_facts`), its chrome and source only.
     */
    stored: z.array(z.object({ pageId: z.string(), factsHash: z.string(), auditHash: z.string() })),
    /** Plugins that have received every page under their digest and run no pass. */
    caughtUp: z.array(z.string()),
    /** Per caught-up plugin, the pages it has not received in this form. */
    needs: z.array(
      z.object({ pluginId: z.string(), pageId: z.string(), receivedHash: z.string().nullable() }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const pageIds = input.pages.map((p) => p.pageId);
    // What the last committed Stage built (#1843 review, X2): facts a
    // Stage that failed read are its own and were dropped with it, so the
    // next Stage reads such a page again and commits it.
    const stored = (await tx.execute(sql`
      SELECT page_id::text AS page_id, source_hash, placements, facts_hash, audit_hash,
             chrome_before, chrome_after
      FROM stage_pages
      WHERE page_id = ANY(${uuidArray(pageIds)})
    `)) as unknown as {
      page_id: string;
      source_hash: string;
      placements: [string, number][];
      facts_hash: string;
      audit_hash: string;
      chrome_before: string[];
      chrome_after: string[];
    }[];
    const storedOf = new Map(stored.map((r) => [r.page_id, r] as const));
    const read = input.pages
      .filter((p) => storedOf.get(p.pageId)?.source_hash !== p.sourceHash)
      .map((p) => p.pageId);
    // A page whose HTML is the same while its placement counts moved (a
    // page that shows the same content came or went): its counts are kept
    // for the run without reading its facts again, so a later full pass
    // judges its modules' steps by what this Stage built (Codex on #1845).
    const recounted = input.pages.filter((p) => {
      const s = storedOf.get(p.pageId);
      return (
        s !== undefined &&
        s.source_hash === p.sourceHash &&
        placementsKey(s.placements) !== placementsKey(p.placements)
      );
    });
    // A row without facts that names the facts the store holds (S3): the
    // commit keeps them and takes the row's placements.
    if (recounted.length > 0)
      await tx.execute(sql`
        INSERT INTO stage_page_sets
          (run_id, page_id, source_hash, facts_hash, audit_hash, chrome_before, chrome_after, placements)
        SELECT ${input.runId}::uuid, x.page_id, x.source_hash, x.facts_hash, x.audit_hash,
               ARRAY(SELECT jsonb_array_elements_text(x.chrome_before)),
               ARRAY(SELECT jsonb_array_elements_text(x.chrome_after)), x.placements
        FROM jsonb_to_recordset(${jsonbParam(
          recounted.map((p) => {
            const s = storedOf.get(p.pageId) as (typeof stored)[number];
            return {
              page_id: p.pageId,
              source_hash: p.sourceHash,
              facts_hash: s.facts_hash,
              audit_hash: s.audit_hash,
              chrome_before: s.chrome_before,
              chrome_after: s.chrome_after,
              placements: p.placements,
            };
          }),
        )}) AS x(page_id uuid, source_hash text, facts_hash text, audit_hash text,
                 chrome_before jsonb, chrome_after jsonb, placements jsonb)
        ON CONFLICT (run_id, page_id) DO UPDATE SET placements = EXCLUDED.placements
          WHERE stage_page_sets.facts IS NULL
      `);
    const states = new Map(
      (
        await readStates(
          tx,
          input.plugins.map((p) => p.pluginId),
        )
      ).map((s) => [s.pluginId, s] as const),
    );
    const caughtUp = input.plugins.filter((p) => {
      const s = states.get(p.pluginId);
      return s !== undefined && s.digest === p.digest && s.passDigest === null;
    });
    const needs: { pluginId: string; pageId: string; receivedHash: string | null }[] = [];
    if (caughtUp.length > 0) {
      // One statement for every plugin of the chunk.
      const rows = (await tx.execute(sql`
        SELECT plugin_id::text AS plugin_id, item_id::text AS item_id, item_hash, received_hash
        FROM plugin_feed_deliveries
        WHERE plugin_id = ANY(${uuidArray(caughtUp.map((p) => p.pluginId))})
          AND item_kind = 'page' AND item_id = ANY(${uuidArray(pageIds)})
      `)) as unknown as {
        plugin_id: string;
        item_id: string;
        item_hash: string;
        received_hash: string;
      }[];
      const seen = new Map(rows.map((r) => [`${r.plugin_id}:${r.item_id}`, r] as const));
      for (const plugin of caughtUp) {
        for (const item of plugin.items) {
          const row = seen.get(`${plugin.pluginId}:${item.pageId}`);
          if (!row || row.item_hash !== item.itemHash)
            needs.push({
              pluginId: plugin.pluginId,
              pageId: item.pageId,
              receivedHash: row?.received_hash ?? null,
            });
        }
      }
    }
    const toRead = new Set([...read, ...needs.map((n) => n.pageId)]);
    return ok({
      read,
      stored: stored
        .filter((r) => toRead.has(r.page_id))
        .map((r) => ({ pageId: r.page_id, factsHash: r.facts_hash, auditHash: r.audit_hash })),
      caughtUp: caughtUp.map((p) => p.pluginId),
      needs,
    });
  },
});

export const contentFeedStoreFactsOp = defineOperation({
  name: "content_feed.store_facts",
  readScope: "request",
  // Why system-only: see stage_offer.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      runId: uuid,
      pages: z
        .array(
          z
            .object({
              pageId: uuid,
              sourceHash: hash,
              /** Its own output facts' hash, and the facts when the store does not hold them as they are. */
              factsHash: hash,
              facts: z.record(z.string(), z.unknown()).optional(),
              /** Its own audit facts (the feed's `audit` detail), the same way. */
              auditHash: hash,
              audit: z.record(z.string(), z.unknown()).optional(),
              /** S3 (#1876) — its layout's parts around its body, by hash. */
              chrome: chromeRefs,
              /** Its placements with their content counts, for a pass's module steps. */
              placements: placementsSchema,
            })
            .strict()
            .refine((p) => (p.facts === undefined) === (p.audit === undefined), {
              message: "a page carries both kinds of its own facts, or neither",
            }),
        )
        .min(1)
        .max(500),
      /**
       * The chrome parts these pages name that the run has not written yet;
       * a part the store holds is skipped.
       */
      parts: z.array(chromePart).max(1000),
    })
    .strict(),
  output: z.object({ stored: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    // Pending for the run (#1843 review, X3): the staged page store holds
    // only what a committed Stage built, which is what a full pass, an
    // audit and the next Stage read. The commit names these as the store's.
    // One statement: the parts the store does not hold, then the pages' rows.
    await tx.execute(sql`
      WITH parts AS (
        INSERT INTO stage_chrome_part_sets (run_id, hash, output, audit)
        SELECT ${input.runId}::uuid, x.hash, x.output, x.audit
        FROM jsonb_to_recordset(${jsonbParam(input.parts)}) AS x(hash text, output jsonb, audit jsonb)
        WHERE NOT EXISTS (SELECT 1 FROM stage_chrome_parts p WHERE p.hash = x.hash)
        ON CONFLICT (run_id, hash) DO NOTHING
      )
      INSERT INTO stage_page_sets
        (run_id, page_id, source_hash, facts_hash, facts, audit_hash, audit_facts, chrome_before, chrome_after, placements)
      SELECT ${input.runId}::uuid, x.page_id, x.source_hash, x.facts_hash, x.facts, x.audit_hash, x.audit_facts,
             ARRAY(SELECT jsonb_array_elements_text(x.chrome_before)),
             ARRAY(SELECT jsonb_array_elements_text(x.chrome_after)), x.placements
      FROM jsonb_to_recordset(${jsonbParam(
        input.pages.map((p) => ({
          page_id: p.pageId,
          source_hash: p.sourceHash,
          facts_hash: p.factsHash,
          facts: p.facts ?? null,
          audit_hash: p.auditHash,
          audit_facts: p.audit ?? null,
          chrome_before: p.chrome.before,
          chrome_after: p.chrome.after,
          placements: p.placements,
        })),
      )}) AS x(page_id uuid, source_hash text, facts_hash text, facts jsonb, audit_hash text, audit_facts jsonb,
               chrome_before jsonb, chrome_after jsonb, placements jsonb)
      ON CONFLICT (run_id, page_id) DO UPDATE SET source_hash = EXCLUDED.source_hash,
        facts_hash = EXCLUDED.facts_hash, facts = EXCLUDED.facts, audit_hash = EXCLUDED.audit_hash,
        audit_facts = EXCLUDED.audit_facts, chrome_before = EXCLUDED.chrome_before,
        chrome_after = EXCLUDED.chrome_after, placements = EXCLUDED.placements
    `);
    return ok({ stored: input.pages.length });
  },
});

export const contentFeedRecordOp = defineOperation({
  name: "content_feed.record",
  readScope: "request",
  // Why system-only: see stage_offer.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** The Stage whose build delivered (pending until it succeeds), or null for a full pass (counts at once). */
      runId: uuid.nullable(),
      deliveries: z.array(deliveryRow).min(1).max(5000),
    })
    .strict(),
  output: z.object({ recorded: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const rows = jsonbParam(
      input.deliveries.map((d) => ({
        plugin_id: d.pluginId,
        item_id: d.pageId,
        source_hash: d.sourceHash,
        item_hash: d.itemHash,
        received_hash: d.receivedHash,
        digest: d.digest,
      })),
    );
    // One statement for every plugin of the chunk.
    if (input.runId !== null) {
      await tx.execute(sql`
        INSERT INTO plugin_feed_delivery_pending
          (run_id, plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest, removed)
        SELECT ${input.runId}::uuid, x.plugin_id, 'page', x.item_id, x.source_hash, x.item_hash, x.received_hash, x.digest, false
        FROM jsonb_to_recordset(${rows})
          AS x(plugin_id uuid, item_id uuid, source_hash text, item_hash text, received_hash text, digest text)
        ON CONFLICT (run_id, plugin_id, item_kind, item_id) DO UPDATE SET
          source_hash = EXCLUDED.source_hash, item_hash = EXCLUDED.item_hash,
          received_hash = EXCLUDED.received_hash, digest = EXCLUDED.digest, removed = false
      `);
    } else {
      await tx.execute(sql`
        INSERT INTO plugin_feed_deliveries (plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest)
        SELECT x.plugin_id, 'page', x.item_id, x.source_hash, x.item_hash, x.received_hash, x.digest
        FROM jsonb_to_recordset(${rows})
          AS x(plugin_id uuid, item_id uuid, source_hash text, item_hash text, received_hash text, digest text)
        ON CONFLICT (plugin_id, item_kind, item_id) DO UPDATE SET
          source_hash = EXCLUDED.source_hash, item_hash = EXCLUDED.item_hash,
          received_hash = EXCLUDED.received_hash, digest = EXCLUDED.digest
      `);
    }
    return ok({ recorded: input.deliveries.length });
  },
});

/** One table's writes of a feed answer, as the answer names them. */
const tableWrites = z
  .object({
    upsert: z
      .array(
        z
          .object({
            key: z.record(z.string(), z.unknown()),
            values: z.record(z.string(), z.unknown()),
          })
          .strict(),
      )
      .optional(),
    delete: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .strict();

export const contentFeedStoreRowsPendingOp = defineOperation({
  name: "content_feed.store_rows_pending",
  readScope: "request",
  // Why system-only: the host keeps what a Stage's feed handler answered
  // until the Stage commits (#1843 review, X3).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      runId: uuid,
      pluginId: uuid,
      tables: z
        .array(
          z
            .object({ table: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/), writes: tableWrites })
            .strict(),
        )
        .min(1)
        .max(64),
    })
    .strict(),
  output: z.object({ stored: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    // One statement per answer: the commit applies them in this order.
    await tx.execute(sql`
      INSERT INTO plugin_feed_rows_pending (run_id, plugin_id, table_name, writes)
      SELECT ${input.runId}::uuid, ${input.pluginId}::uuid, e.v->>'table_name', e.v->'writes'
      FROM jsonb_array_elements(${jsonbParam(
        input.tables.map((t) => ({ table_name: t.table, writes: t.writes })),
      )}) WITH ORDINALITY AS e(v, n)
      ORDER BY e.n
    `);
    return ok({ stored: input.tables.length });
  },
});

export const contentFeedWantPassOp = defineOperation({
  name: "content_feed.want_pass",
  readScope: "request",
  // Why system-only: a Stage's answer asked for every page again; the ask
  // counts at the Stage's commit, with its deliveries (#1843 review, X1).
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ runId: uuid, pluginId: uuid }).strict(),
  output: z.object({ recorded: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    const r = (await tx.execute(sql`
      UPDATE plugin_feed_run_plugins SET pass_wanted = true
      WHERE run_id = ${input.runId}::uuid AND plugin_id = ${input.pluginId}::uuid
      RETURNING plugin_id
    `)) as unknown as unknown[];
    return ok({ recorded: r.length === 1 });
  },
});

export const contentFeedStageFinishOp = defineOperation({
  name: "content_feed.stage_finish",
  // Why site-wide: what each plugin received is compared with every page
  // the Stage built, once per Stage, and the store drops pages it no
  // longer builds.
  readScope: "site",
  // Why system-only: see stage_offer.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      runId: uuid,
      /** Every published page the Stage built. */
      builtPageIds: z.array(uuid).max(500_000),
      moduleCounts,
      /** The caught-up plugins the Stage delivered to. */
      pluginIds: z.array(uuid).max(64),
    })
    .strict(),
  output: z.object({
    plugins: z.array(
      z.object({
        pluginId: z.string(),
        removed: z.array(z.string()),
        placementChanges: z.array(
          z.object({ moduleId: z.string(), before: z.number().int(), after: z.number().int() }),
        ),
      }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const built = new Set(input.builtPageIds);
    // The store holds what this Stage builds: a page it no longer builds
    // goes, with the Stage's counts, when the Stage commits
    // (commitContentFeedRun); a Stage that fails changes nothing an older
    // Stage's audit reads. Compared here, not in SQL: `<> ALL(...)` is a
    // filtered scan of the whole table, the plain read of its keys is not.
    const stored = await storedPageIds(tx);
    const leaving = stored.filter((id) => !built.has(id));
    await tx.execute(sql`
      INSERT INTO stage_page_store_pending (run_id, page_count, module_counts, leaving)
      VALUES (${input.runId}::uuid, ${input.builtPageIds.length}, ${jsonbParam(Object.fromEntries(input.moduleCounts))}, ${jsonbParam(leaving)})
      ON CONFLICT (run_id) DO UPDATE SET page_count = EXCLUDED.page_count,
        module_counts = EXCLUDED.module_counts, leaving = EXCLUDED.leaving
    `);
    const after = new Map(input.moduleCounts);
    const out: {
      pluginId: string;
      removed: string[];
      placementChanges: { moduleId: string; before: number; after: number }[];
    }[] = [];
    for (const pluginId of input.pluginIds) {
      const removed = (await deliveredPageIds(tx, pluginId)).filter((id) => !built.has(id));
      if (removed.length > 0)
        await tx.execute(sql`
          INSERT INTO plugin_feed_delivery_pending (run_id, plugin_id, item_kind, item_id, removed)
          SELECT ${input.runId}::uuid, ${pluginId}::uuid, 'page', id, true FROM unnest(${uuidArray(removed)}) AS id
          ON CONFLICT (run_id, plugin_id, item_kind, item_id) DO UPDATE SET removed = true,
            source_hash = NULL, item_hash = NULL, received_hash = NULL, digest = NULL
        `);
      const placementChanges = await planModuleCounts(tx, input.runId, pluginId, after);
      out.push({ pluginId, removed, placementChanges });
    }
    return ok({ plugins: out });
  },
});

export const contentFeedDiscardRunOp = defineOperation({
  name: "content_feed.discard_run",
  readScope: "request",
  // Why system-only: the Stage's failure path drops what it delivered.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ runId: uuid }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    await discardContentFeedRun(tx, input.runId);
    return ok({});
  },
});

/** One stored finding (`ContentFeedAnswer.findings` without its page). */
const storedFinding = z
  .object({
    rule: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
    severity: z.enum(["error", "warning", "info"]),
    message: z.string().min(1).max(1000),
    fix: z
      .object({ tool: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), hint: z.string().min(1).max(500) })
      .strict()
      .optional(),
  })
  .strict();

export const contentFeedStoreFindingsOp = defineOperation({
  name: "content_feed.store_findings",
  readScope: "request",
  // Why system-only: see stage_offer — the host stores what handlers answered.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /**
       * The Stage whose build delivered the chunk: its findings are pending
       * until it commits (commitContentFeedRun). Null in a full pass: they
       * count at once, as its deliveries do.
       */
      runId: uuid.nullable(),
      /** Per plugin of a chunk: the pages it was given (their findings are replaced) and its findings. */
      plugins: z
        .array(
          z
            .object({
              pluginId: uuid,
              pageIds: z.array(uuid).min(1).max(2000),
              findings: z
                .array(
                  z
                    .object({ pageId: uuid, findings: z.array(storedFinding).min(1).max(50) })
                    .strict(),
                )
                .max(2000),
            })
            .strict()
            .refine((p) => p.findings.every((f) => p.pageIds.includes(f.pageId)), {
              message: "a finding names a page the plugin was not given in this chunk",
            }),
        )
        .min(1)
        .max(64),
    })
    .strict(),
  output: z.object({ pages: z.number().int(), findings: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    // One statement pair for every plugin of the chunk: a page given to a
    // plugin keeps exactly what it answered for it now, nothing if nothing.
    const given = input.plugins.flatMap((p) =>
      p.pageIds.map((pageId) => ({ plugin_id: p.pluginId, page_id: pageId })),
    );
    if (input.runId !== null) {
      const byPage = new Map(
        input.plugins.flatMap((p) =>
          p.findings.map((f) => [`${p.pluginId}:${f.pageId}`, f.findings] as const),
        ),
      );
      const rows = given.map((g) => ({
        ...g,
        findings: byPage.get(`${g.plugin_id}:${g.page_id}`) ?? [],
      }));
      await tx.execute(sql`
        INSERT INTO plugin_feed_findings_pending (run_id, plugin_id, page_id, findings)
        SELECT ${input.runId}::uuid, x.plugin_id, x.page_id, x.findings
        FROM jsonb_to_recordset(${jsonbParam(rows)}) AS x(plugin_id uuid, page_id uuid, findings jsonb)
        ON CONFLICT (run_id, plugin_id, page_id) DO UPDATE SET findings = EXCLUDED.findings
      `);
      return ok({
        pages: given.length,
        findings: rows.reduce((n, r) => n + r.findings.length, 0),
      });
    }
    await tx.execute(sql`
      DELETE FROM plugin_feed_findings f
      USING jsonb_to_recordset(${jsonbParam(given)}) AS x(plugin_id uuid, page_id uuid)
      WHERE f.plugin_id = x.plugin_id AND f.page_id = x.page_id
    `);
    const rows = input.plugins.flatMap((p) =>
      p.findings.map((f) => ({ plugin_id: p.pluginId, page_id: f.pageId, findings: f.findings })),
    );
    if (rows.length > 0)
      await tx.execute(sql`
        INSERT INTO plugin_feed_findings (plugin_id, page_id, findings, updated_at)
        SELECT x.plugin_id, x.page_id, x.findings, now()
        FROM jsonb_to_recordset(${jsonbParam(rows)}) AS x(plugin_id uuid, page_id uuid, findings jsonb)
      `);
    return ok({
      pages: given.length,
      findings: rows.reduce((n, r) => n + r.findings.length, 0),
    });
  },
});

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 } as const;

export const contentFeedAuditFindingsOp = defineOperation({
  name: "content_feed.audit_findings",
  // Why site-wide: once per Stage audit and plugin — its findings of every
  // staged page, and whether every staged page reached it (its delivery of
  // the page's staged form), compared with the whole staged page store.
  readScope: "site",
  // Why system-only: the quality audit's job asks the admin, which reads
  // as the system (quality/audit-job-kind.ts).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      pluginId: uuid,
      /** The Stage the audit checks: a handler failure on it is named. */
      deployRunId: uuid,
      /** Findings returned at most, the most severe first (the report's cap). */
      limit: z.number().int().min(1).max(5000),
    })
    .strict(),
  output: z.object({
    findings: z.array(
      z.object({
        pageId: z.string(),
        rule: z.string(),
        severity: z.enum(["error", "warning", "info"]),
        message: z.string(),
        fix: z.object({ tool: z.string(), hint: z.string() }).optional(),
      }),
    ),
    /** Every stored finding of the staged pages. */
    total: z.number().int(),
    /** Staged pages the plugin did not receive in their staged form. */
    uncovered: z.number().int(),
    uncoveredSample: z.array(z.string()),
    /** The error its handler failed with on this Stage, if it did. */
    stageError: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    // Plain reads by key, compared here: a join would be a filtered scan
    // of the store (cf. content_feed.sweep). The store holds what the last
    // committed Stage built: a newer Stage that runs or failed meanwhile
    // keeps its facts pending, and changes nothing here.
    const store = (await tx.execute(
      sql`SELECT page_id::text AS page_id, source_hash FROM stage_pages`,
    )) as unknown as { page_id: string; source_hash: string }[];
    const received = (await tx.execute(sql`
      SELECT item_id::text AS item_id, source_hash FROM plugin_feed_deliveries
      WHERE plugin_id = ${input.pluginId}::uuid AND item_kind = 'page'
    `)) as unknown as { item_id: string; source_hash: string }[];
    const got = new Map(received.map((r) => [r.item_id, r.source_hash] as const));
    const uncovered = store
      .filter((p) => got.get(p.page_id) !== p.source_hash)
      .map((p) => p.page_id)
      .sort();
    const staged = new Set(store.map((p) => p.page_id));
    const rows = (await tx.execute(sql`
      SELECT page_id::text AS page_id, findings FROM plugin_feed_findings
      WHERE plugin_id = ${input.pluginId}::uuid
    `)) as unknown as { page_id: string; findings: z.infer<typeof storedFinding>[] }[];
    const all = rows
      .filter((r) => staged.has(r.page_id))
      .flatMap((r) => r.findings.map((f) => ({ pageId: r.page_id, ...f })));
    all.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
    const [state] = (await tx.execute(sql`
      SELECT stage_error, stage_error_run_id::text AS run_id FROM plugin_feed_states
      WHERE plugin_id = ${input.pluginId}::uuid
    `)) as unknown as { stage_error: string | null; run_id: string | null }[];
    return ok({
      findings: all.slice(0, input.limit),
      total: all.length,
      uncovered: uncovered.length,
      uncoveredSample: uncovered.slice(0, 5),
      stageError: state?.run_id === input.deployRunId ? (state.stage_error ?? null) : null,
    });
  },
});

/** Every content-feed op, for register.ts. */
export const CONTENT_FEED_OPS = [
  ...CONTENT_FEED_DRAFT_OPS,
  contentFeedStageOfferOp,
  contentFeedStoreFactsOp,
  contentFeedRecordOp,
  contentFeedStageFinishOp,
  contentFeedDiscardRunOp,
  contentFeedStoreFindingsOp,
  contentFeedStoreRowsPendingOp,
  contentFeedWantPassOp,
  contentFeedAuditFindingsOp,
  contentFeedEnsurePassesOp,
  contentFeedPassesIdleOp,
  contentFeedReadOp,
  contentFeedSweepOp,
  contentFeedPassStepOp,
  contentFeedStoreOp,
  contentFeedStatusOp,
  contentFeedRequestPassOp,
  contentFeedCheckStoreOp,
  contentFeedRebuildStoreOp,
] as const;
