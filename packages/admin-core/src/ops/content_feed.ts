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
 *   content_feed.ensure_passes  start the full pass of every plugin whose
 *                               digest moved (or that asked)
 *   content_feed.read           the store's pages (by id or after a
 *                               cursor) and the plugins' deliveries of them
 *   content_feed.sweep          what a pass still owes a plugin at its end
 *   content_feed.pass_step      a pass's progress, error or end
 *   content_feed.status         each subscribing plugin's state
 *   content_feed.request_pass   a plugin asks for its own full pass
 *
 * A succeeded Stage's deliveries count through {@link commitContentFeedRun},
 * inside `collections.finish_stage`, which orders it with every other
 * Stage. Every op but status and request_pass is the system's.
 */

import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../sql-helpers.js";

const uuid = z.string().uuid();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const passReason = z.enum(["new", "version", "settings", "request"]);

/** Statement fragments of a delivery row, shared by the pending and the committed table. */
const deliveryRow = z
  .object({
    pluginId: uuid,
    pageId: uuid,
    sourceHash: hash,
    itemHash: hash,
    receivedHash: hash,
    digest: hash,
  })
  .strict();

/** One plugin's state row, as the host reads it. */
const stateRow = z.object({
  pluginId: z.string(),
  digest: z.string().nullable(),
  version: z.string().nullable(),
  passDigest: z.string().nullable(),
  passVersion: z.string().nullable(),
  passReason: passReason.nullable(),
  passPhase: z.enum(["walk", "sweep"]).nullable(),
  passCursor: z.string().nullable(),
  passDone: z.number().int(),
  passTotal: z.number().int(),
  passError: z.string().nullable(),
  passRequestedAt: z.string().nullable(),
  passStartedAt: z.string().nullable(),
  passedAt: z.string().nullable(),
});
export type ContentFeedStateRow = z.infer<typeof stateRow>;

async function readStates(
  tx: TransactionRunner,
  pluginIds: readonly string[],
): Promise<ContentFeedStateRow[]> {
  if (pluginIds.length === 0) return [];
  return (await tx.execute(sql`
    SELECT plugin_id::text AS "pluginId", digest, version, pass_digest AS "passDigest",
           pass_version AS "passVersion", pass_reason AS "passReason", pass_phase AS "passPhase",
           pass_cursor::text AS "passCursor", pass_done AS "passDone", pass_total AS "passTotal",
           pass_error AS "passError", pass_requested_at::text AS "passRequestedAt",
           pass_started_at::text AS "passStartedAt", passed_at::text AS "passedAt"
    FROM plugin_feed_states WHERE plugin_id = ANY(${uuidArray([...pluginIds])})
  `)) as unknown as ContentFeedStateRow[];
}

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
      INSERT INTO stage_page_facts (page_id, run_id, source_hash, facts_hash, facts, placements, updated_at)
      SELECT x.page_id, ${input.runId}::uuid, x.source_hash, x.facts_hash, x.facts, x.placements, now()
      FROM jsonb_to_recordset(${jsonbParam(
        input.pages.map((p) => ({
          page_id: p.pageId,
          source_hash: p.sourceHash,
          facts_hash: p.factsHash,
          facts: p.facts,
          placements: p.placements,
        })),
      )}) AS x(page_id uuid, source_hash text, facts_hash text, facts jsonb, placements jsonb)
      ON CONFLICT (page_id) DO UPDATE SET run_id = EXCLUDED.run_id, source_hash = EXCLUDED.source_hash,
        facts_hash = EXCLUDED.facts_hash, facts = EXCLUDED.facts, placements = EXCLUDED.placements,
        updated_at = now()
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

/** Module id → placement count, as the build counts them. */
const moduleCounts = z.array(z.tuple([uuid, z.number().int().min(0)])).max(500_000);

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
    // goes. Compared here, not in SQL: `<> ALL(...)` is a filtered scan of
    // the whole table, the plain read of its keys is not.
    const stored = await storedPageIds(tx);
    const leaving = stored.filter((id) => !built.has(id));
    if (leaving.length > 0)
      await tx.execute(
        sql`DELETE FROM stage_page_facts WHERE page_id = ANY(${uuidArray(leaving)})`,
      );
    await tx.execute(sql`
      INSERT INTO stage_page_store (id, filled_run_id, page_count, module_counts, updated_at)
      VALUES (true, ${input.runId}::uuid, ${input.builtPageIds.length}, ${jsonbParam(Object.fromEntries(input.moduleCounts))}, now())
      ON CONFLICT (id) DO UPDATE SET filled_run_id = EXCLUDED.filled_run_id, page_count = EXCLUDED.page_count,
        module_counts = EXCLUDED.module_counts, updated_at = now()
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

/** The placement counts a plugin last received. */
async function storedModuleCounts(
  tx: TransactionRunner,
  pluginId: string,
): Promise<Map<string, number>> {
  const stored = (await tx.execute(sql`
    SELECT module_id::text AS module_id, placement_count FROM plugin_module_counts WHERE plugin_id = ${pluginId}::uuid
  `)) as unknown as { module_id: string; placement_count: number }[];
  return new Map(stored.map((r) => [r.module_id, r.placement_count] as const));
}

/** The counts that differ between what a plugin received and what the site has now. */
function moduleCountChanges(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): { moduleId: string; before: number; after: number }[] {
  const changes: { moduleId: string; before: number; after: number }[] = [];
  for (const [moduleId, count] of after)
    if ((before.get(moduleId) ?? 0) !== count)
      changes.push({ moduleId, before: before.get(moduleId) ?? 0, after: count });
  for (const [moduleId, count] of before)
    if (!after.has(moduleId) && count !== 0) changes.push({ moduleId, before: count, after: 0 });
  return changes;
}

/** Every page id in the staged page store (its keys only). */
async function storedPageIds(tx: TransactionRunner): Promise<string[]> {
  const rows = (await tx.execute(
    sql`SELECT page_id::text AS page_id FROM stage_page_facts`,
  )) as unknown as { page_id: string }[];
  return rows.map((r) => r.page_id);
}

/** Every page a plugin has received. */
async function deliveredPageIds(tx: TransactionRunner, pluginId: string): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT item_id::text AS item_id FROM plugin_feed_deliveries
    WHERE plugin_id = ${pluginId}::uuid AND item_kind = 'page'
  `)) as unknown as { item_id: string }[];
  return rows.map((r) => r.item_id);
}

/**
 * The placement counts that changed for one plugin since it last received
 * the site, with the new counts pending for the run (`runId`) or written at
 * once (null, a full pass's end).
 */
async function planModuleCounts(
  tx: TransactionRunner,
  runId: string | null,
  pluginId: string,
  after: ReadonlyMap<string, number>,
): Promise<{ moduleId: string; before: number; after: number }[]> {
  const changes = moduleCountChanges(await storedModuleCounts(tx, pluginId), after);
  const rows = jsonbParam([...after].map(([m, n]) => ({ module_id: m, n })));
  if (runId !== null) {
    await tx.execute(
      sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid AND plugin_id = ${pluginId}::uuid`,
    );
    await tx.execute(sql`
      INSERT INTO plugin_module_count_pending (run_id, plugin_id, module_id, placement_count)
      SELECT ${runId}::uuid, ${pluginId}::uuid, x.module_id, x.n
      FROM jsonb_to_recordset(${rows}) AS x(module_id uuid, n int)
    `);
  } else {
    await tx.execute(sql`DELETE FROM plugin_module_counts WHERE plugin_id = ${pluginId}::uuid`);
    await tx.execute(sql`
      INSERT INTO plugin_module_counts (plugin_id, module_id, placement_count)
      SELECT ${pluginId}::uuid, x.module_id, x.n FROM jsonb_to_recordset(${rows}) AS x(module_id uuid, n int)
    `);
  }
  return changes;
}

/**
 * Commits what a Stage delivered: deliveries, removals and placement
 * counts. A plugin in `failedPluginIds` (its handler failed, or its index
 * cannot be built) records nothing of the run, so the next Stage delivers
 * those pages again. Runs inside `collections.finish_stage`, in Stage order.
 */
export async function commitContentFeedRun(
  tx: TransactionRunner,
  input: { readonly runId: string; readonly failedPluginIds: readonly string[] },
): Promise<{ pages: number }> {
  if (input.failedPluginIds.length > 0) {
    const failed = uuidArray([...input.failedPluginIds]);
    await tx.execute(sql`
      DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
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
  return { pages: gone.length + kept.length };
}

/** Drops what a Stage delivered: it never counts (a failed or superseded Stage). */
export async function discardContentFeedRun(tx: TransactionRunner, runId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid`);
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

export const contentFeedEnsurePassesOp = defineOperation({
  name: "content_feed.ensure_passes",
  readScope: "request",
  // Why system-only: the tick and the Stage's build compare each
  // subscriber's digest with the one it has received every page under.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      plugins: z
        .array(
          z
            .object({
              pluginId: uuid,
              /** What shapes the plugin's view of every page now. */
              digest: hash,
              /** Its version and artifact, to tell a new version from new settings. */
              version: z.string().min(1).max(300),
            })
            .strict(),
        )
        .max(64),
    })
    .strict(),
  output: z.object({ states: z.array(stateRow), started: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const ids = input.plugins.map((p) => p.pluginId);
    // Rows first, so two ticks deciding at once serialise on them.
    if (ids.length > 0) {
      await tx.execute(sql`
        INSERT INTO plugin_feed_states (plugin_id)
        SELECT id FROM unnest(${uuidArray(ids)}) AS id
        ON CONFLICT (plugin_id) DO NOTHING
      `);
      await tx.execute(sql`
        SELECT plugin_id FROM plugin_feed_states WHERE plugin_id = ANY(${uuidArray(ids)})
        ORDER BY plugin_id FOR UPDATE
      `);
    }
    const states = new Map((await readStates(tx, ids)).map((s) => [s.pluginId, s] as const));
    const started: string[] = [];
    for (const p of input.plugins) {
      const s = states.get(p.pluginId);
      if (!s) continue;
      const requested = s.passRequestedAt !== null;
      const moved = s.digest !== p.digest;
      // A pass under this digest runs already; a moved digest restarts it.
      if (s.passDigest === p.digest && !requested) continue;
      if (!moved && !requested && s.passDigest === null) continue;
      const reason: z.infer<typeof passReason> = requested
        ? "request"
        : s.digest === null
          ? "new"
          : s.version !== p.version
            ? "version"
            : "settings";
      // A pass the plugin asked for delivers every page again, also under
      // an unchanged digest: what it received counts for nothing.
      if (reason === "request")
        await tx.execute(
          sql`DELETE FROM plugin_feed_deliveries WHERE plugin_id = ${p.pluginId}::uuid`,
        );
      await tx.execute(sql`
        UPDATE plugin_feed_states SET pass_digest = ${p.digest}, pass_version = ${p.version},
          pass_reason = ${reason}, pass_phase = 'walk', pass_cursor = NULL, pass_done = 0,
          pass_total = (SELECT count(*)::int FROM stage_page_facts), pass_started_at = now(),
          pass_updated_at = now(), pass_error = NULL, pass_requested_at = NULL
        WHERE plugin_id = ${p.pluginId}::uuid
      `);
      started.push(p.pluginId);
    }
    return ok({ states: await readStates(tx, ids), started });
  },
});

export const contentFeedReadOp = defineOperation({
  name: "content_feed.read",
  readScope: "request",
  // Why system-only: the plugin host reads the staged page store for a
  // full pass and for a handler's `needs`.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** The pages to read, or the next ones after a cursor. */
      pageIds: z.array(uuid).max(1000).optional(),
      after: z
        .object({ cursor: uuid.nullable(), limit: z.number().int().min(1).max(500) })
        .strict()
        .optional(),
      /** The plugins whose deliveries of these pages to return (one statement for all). */
      pluginIds: z.array(uuid).max(64),
    })
    .strict()
    .refine((i) => (i.pageIds === undefined) !== (i.after === undefined), {
      message: "name pageIds or after, not both",
    }),
  output: z.object({
    pages: z.array(
      z.object({
        pageId: z.string(),
        sourceHash: z.string(),
        factsHash: z.string(),
        facts: z.record(z.string(), z.unknown()),
        placements: z.array(z.tuple([z.string(), z.number().int()])),
      }),
    ),
    deliveries: z.array(
      z.object({
        pluginId: z.string(),
        pageId: z.string(),
        sourceHash: z.string(),
        itemHash: z.string(),
        receivedHash: z.string(),
        digest: z.string(),
      }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const columns = sql`page_id::text AS "pageId", source_hash AS "sourceHash", facts_hash AS "factsHash", facts, placements`;
    const after = input.after;
    // One statement per form, so each reads the primary key in order.
    const pages = (input.pageIds !== undefined
      ? await tx.execute(
          sql`SELECT ${columns} FROM stage_page_facts WHERE page_id = ANY(${uuidArray(input.pageIds)})`,
        )
      : after?.cursor
        ? await tx.execute(
            sql`SELECT ${columns} FROM stage_page_facts WHERE page_id > ${after.cursor}::uuid ORDER BY page_id LIMIT ${after.limit}`,
          )
        : await tx.execute(
            sql`SELECT ${columns} FROM stage_page_facts ORDER BY page_id LIMIT ${after?.limit ?? 1}`,
          )) as unknown as {
      pageId: string;
      sourceHash: string;
      factsHash: string;
      facts: Record<string, unknown>;
      placements: [string, number][];
    }[];
    if (pages.length === 0 || input.pluginIds.length === 0) return ok({ pages, deliveries: [] });
    const deliveries = (await tx.execute(sql`
      SELECT plugin_id::text AS "pluginId", item_id::text AS "pageId", source_hash AS "sourceHash",
             item_hash AS "itemHash", received_hash AS "receivedHash", digest
      FROM plugin_feed_deliveries
      WHERE plugin_id = ANY(${uuidArray(input.pluginIds)}) AND item_kind = 'page'
        AND item_id = ANY(${uuidArray(pages.map((p) => p.pageId))})
    `)) as unknown as {
      pluginId: string;
      pageId: string;
      sourceHash: string;
      itemHash: string;
      receivedHash: string;
      digest: string;
    }[];
    return ok({ pages, deliveries });
  },
});

export const contentFeedSweepOp = defineOperation({
  name: "content_feed.sweep",
  // Why site-wide: at the end of a full pass, the store's pages the plugin
  // has not received under the pass's digest (a Stage changed them after
  // the walk passed them) and the pages it received that are gone. Once
  // per pass end, in the background.
  readScope: "site",
  // Why system-only: the full pass's own bookkeeping.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({ pluginId: uuid, digest: hash, limit: z.number().int().min(1).max(500) })
    .strict(),
  output: z.object({
    owed: z.array(z.string()),
    removed: z.array(z.string()),
    /** With nothing owed: the placement counts that changed since the plugin last received the site. */
    placementChanges: z.array(
      z.object({ moduleId: z.string(), before: z.number().int(), after: z.number().int() }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    // Both sides read whole and compared here: a join of the two would be
    // a filtered scan of the store, the plain reads use their keys.
    const store = (await tx.execute(
      sql`SELECT page_id::text AS page_id, source_hash FROM stage_page_facts`,
    )) as unknown as { page_id: string; source_hash: string }[];
    const received = (await tx.execute(sql`
      SELECT item_id::text AS item_id, source_hash, digest FROM plugin_feed_deliveries
      WHERE plugin_id = ${input.pluginId}::uuid AND item_kind = 'page'
    `)) as unknown as { item_id: string; source_hash: string; digest: string }[];
    const got = new Map(received.map((r) => [r.item_id, r] as const));
    const owed = store
      .filter((f) => {
        const d = got.get(f.page_id);
        return !d || d.digest !== input.digest || d.source_hash !== f.source_hash;
      })
      .map((f) => f.page_id)
      .sort()
      .slice(0, input.limit);
    if (owed.length > 0) return ok({ owed, removed: [], placementChanges: [] });
    const inStore = new Set(store.map((f) => f.page_id));
    const [meta] = (await tx.execute(
      sql`SELECT module_counts FROM stage_page_store WHERE id = true`,
    )) as unknown as { module_counts: Record<string, number> }[];
    return ok({
      owed: [],
      removed: received.map((r) => r.item_id).filter((id) => !inStore.has(id)),
      placementChanges: moduleCountChanges(
        await storedModuleCounts(tx, input.pluginId),
        new Map(Object.entries(meta?.module_counts ?? {})),
      ),
    });
  },
});

export const contentFeedPassStepOp = defineOperation({
  name: "content_feed.pass_step",
  readScope: "request",
  // Why system-only: the full pass's own bookkeeping.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("progress"),
        /**
         * The plugins of one chunk, each with its pass's digest: a step of a
         * pass that was restarted meanwhile changes nothing. One statement
         * for all of them.
         */
        plugins: z
          .array(z.object({ pluginId: uuid, digest: hash }).strict())
          .min(1)
          .max(64),
        phase: z.enum(["walk", "sweep"]),
        cursor: uuid.nullable(),
        delivered: z.number().int().min(0),
      })
      .strict(),
    z
      .object({
        kind: z.literal("failed"),
        pluginId: uuid,
        digest: hash,
        error: z.string().max(2000),
      })
      .strict(),
    z
      .object({
        kind: z.literal("finish"),
        pluginId: uuid,
        digest: hash,
        /** The store's placement counts, the plugin's from now on. */
        moduleCounts,
        /** Pages it received that the store no longer holds: their deliveries go. */
        removed: z.array(uuid).max(500_000),
      })
      .strict(),
  ]),
  output: z.object({ applied: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (input.kind === "progress") {
      const r = (await tx.execute(sql`
        UPDATE plugin_feed_states s SET pass_phase = ${input.phase}, pass_cursor = ${input.cursor}::uuid,
          pass_done = s.pass_done + ${input.delivered},
          pass_total = GREATEST(s.pass_total, s.pass_done + ${input.delivered}),
          pass_updated_at = now(), pass_error = NULL
        FROM jsonb_to_recordset(${jsonbParam(input.plugins.map((p) => ({ plugin_id: p.pluginId, digest: p.digest })))})
          AS x(plugin_id uuid, digest text)
        WHERE s.plugin_id = x.plugin_id AND s.pass_digest = x.digest
        RETURNING s.plugin_id
      `)) as unknown as unknown[];
      return ok({ applied: r.length === input.plugins.length });
    }
    if (input.kind === "failed") {
      const r = (await tx.execute(sql`
        UPDATE plugin_feed_states SET pass_error = ${input.error}, pass_updated_at = now()
        WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        RETURNING plugin_id
      `)) as unknown as unknown[];
      return ok({ applied: r.length === 1 });
    }
    const r = (await tx.execute(sql`
      UPDATE plugin_feed_states SET digest = pass_digest, version = pass_version, pass_digest = NULL,
        pass_version = NULL, pass_reason = NULL, pass_phase = NULL, pass_cursor = NULL,
        pass_error = NULL, pass_updated_at = now(), passed_at = now()
      WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        AND pass_requested_at IS NULL
      RETURNING plugin_id
    `)) as unknown as unknown[];
    if (r.length === 0) return ok({ applied: false });
    await planModuleCounts(tx, null, input.pluginId, new Map(input.moduleCounts));
    if (input.removed.length > 0)
      await tx.execute(sql`
        DELETE FROM plugin_feed_deliveries
        WHERE plugin_id = ${input.pluginId}::uuid AND item_kind = 'page' AND item_id = ANY(${uuidArray(input.removed)})
      `);
    return ok({ applied: true });
  },
});

export const contentFeedStoreOp = defineOperation({
  name: "content_feed.store",
  readScope: "request",
  // Why system-only: the full pass asks whether a Stage filled the store.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    filled: z.boolean(),
    pageCount: z.number().int(),
    moduleCounts: z.array(z.tuple([z.string(), z.number().int()])),
  }),
  handler: async (_ctx, _input, tx) => {
    const [row] = (await tx.execute(sql`
      SELECT filled_run_id::text AS filled_run_id, page_count, module_counts FROM stage_page_store WHERE id = true
    `)) as unknown as {
      filled_run_id: string | null;
      page_count: number;
      module_counts: Record<string, number>;
    }[];
    return ok({
      filled: row !== undefined,
      pageCount: row?.page_count ?? 0,
      moduleCounts: Object.entries(row?.module_counts ?? {}),
    });
  },
});

/** The state a person or the AI reads per subscribing plugin. */
const statusRow = z.object({
  pluginId: z.string(),
  slug: z.string(),
  state: z.enum(["caught_up", "catching_up", "waiting_for_stage", "failed"]),
  reason: passReason.nullable(),
  done: z.number().int(),
  total: z.number().int(),
  error: z.string().nullable(),
  passedAt: z.string().nullable(),
});

export const contentFeedStatusOp = defineOperation({
  name: "content_feed.status",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      /** The subscribing plugins (id and slug), as the host lists them. */
      plugins: z.array(z.object({ pluginId: uuid, slug: z.string().max(80) }).strict()).max(64),
    })
    .strict(),
  output: z.object({ plugins: z.array(statusRow) }),
  handler: async (_ctx, input, tx) => {
    const states = new Map(
      (
        await readStates(
          tx,
          input.plugins.map((p) => p.pluginId),
        )
      ).map((s) => [s.pluginId, s] as const),
    );
    const [store] = (await tx.execute(
      sql`SELECT filled_run_id FROM stage_page_store WHERE id = true`,
    )) as unknown as { filled_run_id: string | null }[];
    return ok({
      plugins: input.plugins.map((p) => {
        const s = states.get(p.pluginId);
        const passing = s === undefined || s.passDigest !== null || s.digest === null;
        return {
          pluginId: p.pluginId,
          slug: p.slug,
          state: !passing
            ? ("caught_up" as const)
            : s?.passError
              ? ("failed" as const)
              : store === undefined
                ? ("waiting_for_stage" as const)
                : ("catching_up" as const),
          reason: s?.passReason ?? (s === undefined ? "new" : null),
          done: s?.passDone ?? 0,
          total: s?.passTotal ?? 0,
          error: s?.passError ?? null,
          passedAt: s?.passedAt ?? null,
        };
      }),
    });
  },
});

export const contentFeedRequestPassOp = defineOperation({
  name: "content_feed.request_pass",
  // The handle's own op (ctx.feed): no plugin calls it through ctx.cms.
  pluginAccess: "handle",
  readScope: "request",
  // Why plugin-only: a plugin asks for its own pass; RLS scopes the row to
  // the caller's plugin id. A person asks through the plugin's own tool.
  actorScope: ["plugin"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({}),
  handler: async (ctx, _input, tx) => {
    if (ctx.actorKind !== "plugin" || !ctx.pluginId)
      return err({
        kind: "HandlerError",
        operation: "content_feed.request_pass",
        message: "content_feed.request_pass: only a plugin asks for its own full pass",
      });
    await tx.execute(sql`
      INSERT INTO plugin_feed_states (plugin_id, pass_requested_at) VALUES (${ctx.pluginId}::uuid, now())
      ON CONFLICT (plugin_id) DO UPDATE SET pass_requested_at = now()
    `);
    return ok({});
  },
});

/** Every content-feed op, for register.ts. */
export const CONTENT_FEED_OPS = [
  contentFeedStageOfferOp,
  contentFeedStoreFactsOp,
  contentFeedRecordOp,
  contentFeedStageFinishOp,
  contentFeedDiscardRunOp,
  contentFeedEnsurePassesOp,
  contentFeedReadOp,
  contentFeedSweepOp,
  contentFeedPassStepOp,
  contentFeedStoreOp,
  contentFeedStatusOp,
  contentFeedRequestPassOp,
] as const;
