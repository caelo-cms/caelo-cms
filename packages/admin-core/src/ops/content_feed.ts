// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed's bookkeeping (docs/plugin-page-output.md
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
 * The full pass's operations are in content_feed_pass.ts.
 *
 * A succeeded Stage's deliveries count through {@link commitContentFeedRun},
 * inside `collections.finish_stage`, which orders it with every other
 * Stage. Every op but status and request_pass is the system's.
 */

import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../sql-helpers.js";
import { CONTENT_FEED_DRAFT_OPS } from "./content_feed_draft.js";
import {
  contentFeedEnsurePassesOp,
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

export const contentFeedStageOfferOp = defineOperation({
  name: "content_feed.stage_offer",
  readScope: "request",
  // Why system-only: the build's own bookkeeping, called by the plugin host.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** The chunk's pages and the hash of what they ship (HTML + page data). */
      pages: z
        .array(z.object({ pageId: uuid, sourceHash: hash }).strict())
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
    /** Plugins that have received every page under their digest and run no pass. */
    caughtUp: z.array(z.string()),
    /** Per caught-up plugin, the pages it has not received in this form. */
    needs: z.array(
      z.object({ pluginId: z.string(), pageId: z.string(), receivedHash: z.string().nullable() }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const pageIds = input.pages.map((p) => p.pageId);
    const stored = (await tx.execute(sql`
      SELECT page_id::text AS page_id, source_hash FROM stage_page_facts
      WHERE page_id = ANY(${uuidArray(pageIds)})
    `)) as unknown as { page_id: string; source_hash: string }[];
    const storedHash = new Map(stored.map((r) => [r.page_id, r.source_hash] as const));
    const read = input.pages
      .filter((p) => storedHash.get(p.pageId) !== p.sourceHash)
      .map((p) => p.pageId);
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
    return ok({ read, caughtUp: caughtUp.map((p) => p.pluginId), needs });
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
              factsHash: hash,
              facts: z.record(z.string(), z.unknown()),
              /** Its audit facts (the feed's `audit` detail) and their hash. */
              auditHash: hash,
              audit: z.record(z.string(), z.unknown()),
              /** Its placements with their content counts, for a pass's module steps. */
              placements: z.array(z.tuple([z.string().max(80), z.number().int().min(0)])).max(5000),
            })
            .strict(),
        )
        .min(1)
        .max(500),
    })
    .strict(),
  output: z.object({ stored: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    await tx.execute(sql`
      INSERT INTO stage_page_facts (page_id, run_id, source_hash, facts_hash, facts, audit_hash, audit_facts, placements, updated_at)
      SELECT x.page_id, ${input.runId}::uuid, x.source_hash, x.facts_hash, x.facts, x.audit_hash, x.audit_facts, x.placements, now()
      FROM jsonb_to_recordset(${jsonbParam(
        input.pages.map((p) => ({
          page_id: p.pageId,
          source_hash: p.sourceHash,
          facts_hash: p.factsHash,
          facts: p.facts,
          audit_hash: p.auditHash,
          audit_facts: p.audit,
          placements: p.placements,
        })),
      )}) AS x(page_id uuid, source_hash text, facts_hash text, facts jsonb, audit_hash text, audit_facts jsonb, placements jsonb)
      ON CONFLICT (page_id) DO UPDATE SET run_id = EXCLUDED.run_id, source_hash = EXCLUDED.source_hash,
        facts_hash = EXCLUDED.facts_hash, facts = EXCLUDED.facts, audit_hash = EXCLUDED.audit_hash,
        audit_facts = EXCLUDED.audit_facts, placements = EXCLUDED.placements, updated_at = now()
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

/**
 * Commits what a Stage delivered: the store's end (the pages it no longer
 * builds, its counts, the hashes it built), deliveries, removals, findings
 * and placement counts. A plugin in `failed` (its handler failed, or its
 * index cannot be built) records nothing of the run, so the next Stage
 * delivers those pages again. Runs inside `collections.finish_stage`, in
 * Stage order.
 *
 * A plugin in `waiting` was catching up when the Stage began, so the Stage
 * delivered nothing to it: its index and audit wait for its full pass. When
 * that pass ended during the build, a pass of the pages the Stage changed
 * meanwhile starts here (reason `stage`), unless the plugin has them all.
 *
 * @returns the pages whose delivery changed, and the plugins whose pass
 *   the Stage still waits for (a subset of `waiting`).
 */
export async function commitContentFeedRun(
  tx: TransactionRunner,
  input: {
    readonly runId: string;
    readonly failed: readonly { readonly pluginId: string; readonly error: string }[];
    readonly waiting?: readonly string[];
  },
): Promise<{ pages: number; waiting: string[] }> {
  await commitStore(tx, input.runId);
  if (input.failed.length > 0) {
    const failed = uuidArray(input.failed.map((f) => f.pluginId));
    // The audit of this Stage names why the plugin's pages never reached it.
    await tx.execute(sql`
      UPDATE plugin_feed_states s SET stage_error = x.error, stage_error_run_id = ${input.runId}::uuid
      FROM jsonb_to_recordset(${jsonbParam(input.failed.map((f) => ({ plugin_id: f.pluginId, error: f.error.slice(0, 2000) })))})
        AS x(plugin_id uuid, error text)
      WHERE s.plugin_id = x.plugin_id
    `);
    await tx.execute(sql`
      DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_feed_findings_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
  }
  // One statement per step: data-modifying CTEs of one statement share a
  // snapshot, so a delete and an insert of the same key would collide.
  const gone = (await tx.execute(sql`
    DELETE FROM plugin_feed_deliveries d USING plugin_feed_delivery_pending p
    WHERE p.run_id = ${input.runId}::uuid AND p.removed AND d.plugin_id = p.plugin_id
      AND d.item_kind = p.item_kind AND d.item_id = p.item_id
    RETURNING d.item_id
  `)) as unknown as unknown[];
  // A page the Stage no longer builds loses its findings with its delivery.
  await tx.execute(sql`
    DELETE FROM plugin_feed_findings f USING plugin_feed_delivery_pending p
    WHERE p.run_id = ${input.runId}::uuid AND p.removed AND p.item_kind = 'page'
      AND f.plugin_id = p.plugin_id AND f.page_id = p.item_id
  `);
  const kept = (await tx.execute(sql`
    INSERT INTO plugin_feed_deliveries (plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest)
    SELECT plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest
    FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND NOT removed
    ON CONFLICT (plugin_id, item_kind, item_id) DO UPDATE SET source_hash = EXCLUDED.source_hash,
      item_hash = EXCLUDED.item_hash, received_hash = EXCLUDED.received_hash, digest = EXCLUDED.digest
    RETURNING item_id
  `)) as unknown as unknown[];
  await tx.execute(
    sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid`,
  );
  // The findings of the pages the plugins were given replace what they had.
  await tx.execute(sql`
    DELETE FROM plugin_feed_findings f USING plugin_feed_findings_pending p
    WHERE p.run_id = ${input.runId}::uuid AND f.plugin_id = p.plugin_id AND f.page_id = p.page_id
  `);
  await tx.execute(sql`
    INSERT INTO plugin_feed_findings (plugin_id, page_id, findings, updated_at)
    SELECT plugin_id, page_id, findings, now() FROM plugin_feed_findings_pending
    WHERE run_id = ${input.runId}::uuid AND jsonb_array_length(findings) > 0
  `);
  await tx.execute(
    sql`DELETE FROM plugin_feed_findings_pending WHERE run_id = ${input.runId}::uuid`,
  );
  await tx.execute(sql`
    DELETE FROM plugin_module_counts c
    USING (SELECT DISTINCT plugin_id FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid) d
    WHERE c.plugin_id = d.plugin_id
  `);
  await tx.execute(sql`
    INSERT INTO plugin_module_counts (plugin_id, module_id, placement_count)
    SELECT plugin_id, module_id, placement_count FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid
  `);
  await tx.execute(
    sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid`,
  );
  const waiting: string[] = [];
  for (const pluginId of input.waiting ?? [])
    if (await stillCatchingUp(tx, pluginId)) waiting.push(pluginId);
  return { pages: gone.length + kept.length, waiting };
}

/**
 * The Stage's end of the staged page store: the pages it no longer builds
 * leave, its counts become the store's, and the facts it read count as
 * committed (`committed_hash`, what an audit compares with).
 */
async function commitStore(tx: TransactionRunner, runId: string): Promise<void> {
  const [end] = (await tx.execute(sql`
    DELETE FROM stage_page_store_pending WHERE run_id = ${runId}::uuid
    RETURNING page_count, module_counts, leaving
  `)) as unknown as {
    page_count: number;
    module_counts: Record<string, number>;
    leaving: string[];
  }[];
  if (!end) return;
  if (end.leaving.length > 0)
    await tx.execute(
      sql`DELETE FROM stage_page_facts WHERE page_id = ANY(${uuidArray(end.leaving)})`,
    );
  await tx.execute(sql`
    UPDATE stage_page_facts SET committed_hash = source_hash
    WHERE run_id = ${runId}::uuid AND committed_hash IS DISTINCT FROM source_hash
  `);
  await tx.execute(sql`
    INSERT INTO stage_page_store (id, filled_run_id, page_count, module_counts, updated_at)
    VALUES (true, ${runId}::uuid, ${end.page_count}, ${jsonbParam(end.module_counts)}, now())
    ON CONFLICT (id) DO UPDATE SET filled_run_id = EXCLUDED.filled_run_id, page_count = EXCLUDED.page_count,
      module_counts = EXCLUDED.module_counts, updated_at = now()
  `);
}

/**
 * Whether a plugin a Stage skipped (it was catching up when the Stage
 * began) still lacks part of what the Stage committed. A pass that runs or
 * was asked for will deliver it. A pass that ended during the build missed
 * the pages the Stage stored after its sweep: they start a pass of their
 * own (reason `stage`), in its sweep phase, so the plugin gets exactly
 * those. Compares the whole store with the plugin's deliveries, once per
 * such plugin and Stage.
 */
async function stillCatchingUp(tx: TransactionRunner, pluginId: string): Promise<boolean> {
  const [s] = (await tx.execute(sql`
    SELECT digest, pass_digest, pass_requested_at FROM plugin_feed_states
    WHERE plugin_id = ${pluginId}::uuid FOR UPDATE
  `)) as unknown as {
    digest: string | null;
    pass_digest: string | null;
    pass_requested_at: string | null;
  }[];
  if (!s || s.digest === null || s.pass_digest !== null || s.pass_requested_at !== null)
    return true;
  const store = (await tx.execute(
    sql`SELECT page_id::text AS page_id, source_hash FROM stage_page_facts`,
  )) as unknown as { page_id: string; source_hash: string }[];
  const received = (await tx.execute(sql`
    SELECT item_id::text AS item_id, source_hash, digest FROM plugin_feed_deliveries
    WHERE plugin_id = ${pluginId}::uuid AND item_kind = 'page'
  `)) as unknown as { item_id: string; source_hash: string; digest: string }[];
  const got = new Map(received.map((r) => [r.item_id, r] as const));
  const owed = store.filter((p) => {
    const d = got.get(p.page_id);
    return !d || d.digest !== s.digest || d.source_hash !== p.source_hash;
  }).length;
  const inStore = new Set(store.map((p) => p.page_id));
  const removed = received.filter((r) => !inStore.has(r.item_id)).length;
  if (owed === 0 && removed === 0) return false;
  await tx.execute(sql`
    UPDATE plugin_feed_states SET pass_digest = digest, pass_version = version, pass_reason = 'stage',
      pass_phase = 'sweep', pass_cursor = NULL, pass_done = 0, pass_total = ${owed},
      pass_started_at = now(), pass_updated_at = now(), pass_error = NULL
    WHERE plugin_id = ${pluginId}::uuid
  `);
  return true;
}

/** Drops what a Stage delivered: it never counts (a failed or superseded Stage). */
export async function discardContentFeedRun(tx: TransactionRunner, runId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_feed_findings_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM stage_page_store_pending WHERE run_id = ${runId}::uuid`);
}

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
    // of the store (cf. content_feed.sweep). What the last committed Stage
    // built (`committed_hash`): a newer Stage that runs or failed meanwhile
    // wrote facts the audited Stage never delivered, and changes nothing here.
    const store = (
      (await tx.execute(
        sql`SELECT page_id::text AS page_id, committed_hash AS source_hash FROM stage_page_facts`,
      )) as unknown as { page_id: string; source_hash: string | null }[]
    ).filter((p): p is { page_id: string; source_hash: string } => p.source_hash !== null);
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
  contentFeedAuditFindingsOp,
  contentFeedEnsurePassesOp,
  contentFeedReadOp,
  contentFeedSweepOp,
  contentFeedPassStepOp,
  contentFeedStoreOp,
  contentFeedStatusOp,
  contentFeedRequestPassOp,
] as const;
