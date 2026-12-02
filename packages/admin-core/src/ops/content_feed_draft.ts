// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the draft feed's bookkeeping (docs/plugin-page-output.md
 * "The draft feed"). The draft feed is a change-journal consumer per
 * subscribing plugin (`feed:<plugin id>`): its batches are the journal's,
 * and its full pass is the consumer's resumable rebuild, which walks the
 * items of main in id order. These operations hold what the journal does
 * not: the digest a plugin received every draft item under, its pass's
 * reason and progress, and the reads the walk needs.
 *
 *   content_feed.draft_ids     the next item ids of a kind on main, by id
 *   content_feed.draft_exists  which of these ids exist on main (the pass's
 *                              end removes own rows of items that are gone)
 *   content_feed.draft_layout_placements
 *                              where the modules of a batch sit in the
 *                              site's layouts (a detail of module items)
 *   content_feed.draft_instances_of
 *                              the content instances of modules whose
 *                              carried columns changed (instances with the
 *                              `module` detail come again)
 *   content_feed.draft_states  the subscribers' state rows
 *   content_feed.draft_step    a pass begins, progresses, fails or ends
 *
 * Every op is the system's: the plugin host calls them for a drain.
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { findContentInstancesOfModules } from "./content/content-instance-refs.js";
import { loadLayoutPlacements } from "./content/shared-content.js";
import { hash, uuid } from "./content_feed_shared.js";

/** A kind of draft item, and the table it lives in. */
const draftKind = z.enum(["modules", "sharedContent", "lists", "pages"]);
type DraftKind = z.infer<typeof draftKind>;

/** The table of each kind; its rows on main are `chat_branch_id IS NULL`. */
const TABLES: Readonly<Record<DraftKind, SQL>> = {
  modules: sql`modules`,
  sharedContent: sql`content_instances`,
  lists: sql`lists`,
  pages: sql`pages`,
};

/**
 * The layout placements of the given modules as the caller's branch shows
 * them (`details: ["layoutPlacements"]` of the draft feed): one read for
 * every module of a batch. Layouts are site chrome; the read is of every
 * layout's placements, a few rows whatever the number of pages.
 */
export const contentFeedDraftLayoutPlacementsOp = defineOperation({
  name: "content_feed.draft_layout_placements",
  readScope: "request",
  // Why system-only: see draft_ids.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ moduleIds: z.array(uuid).min(1).max(1000) }).strict(),
  output: z.object({
    placements: z.array(
      z.object({
        moduleId: z.string(),
        layoutId: z.string(),
        layoutSlug: z.string(),
        blockName: z.string(),
        index: z.number().int(),
      }),
    ),
  }),
  handler: async (ctx, input, tx) => {
    const wanted = new Set(input.moduleIds.map((id) => id.toLowerCase()));
    const all = await loadLayoutPlacements(tx, ctx.chatBranchId ?? null);
    return ok({
      placements: all
        .filter((p) => wanted.has(p.moduleId))
        .map((p) => ({
          moduleId: p.moduleId,
          layoutId: p.layoutId,
          layoutSlug: p.layoutSlug,
          blockName: p.blockName,
          index: p.index,
        })),
    });
  },
});

/**
 * The content instances of the given modules as the caller's branch shows
 * them: a module whose fields, name or slug changed brings its instances
 * to a subscription that carries the module with each instance
 * (`details: ["module"]`). One read for every module of a batch; a module
 * is used by as many instances as editors placed, which is the work the
 * change asks for.
 */
export const contentFeedDraftInstancesOfOp = defineOperation({
  name: "content_feed.draft_instances_of",
  readScope: "request",
  // Why system-only: see draft_ids.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ moduleIds: z.array(uuid).min(1).max(1000) }).strict(),
  output: z.object({
    instances: z.array(z.object({ moduleId: z.string(), id: z.string() })),
  }),
  handler: async (ctx, input, tx) => {
    const refs = await findContentInstancesOfModules(
      tx,
      ctx.chatBranchId ?? null,
      input.moduleIds.map((id) => id.toLowerCase()),
    );
    return ok({
      instances: refs.map((r) => ({ moduleId: r.moduleId, id: r.contentInstanceId })),
    });
  },
});

/** Why a draft pass runs. */
const draftPassReason = z.enum(["new", "version", "settings", "request"]);

export const contentFeedDraftIdsOp = defineOperation({
  name: "content_feed.draft_ids",
  readScope: "request",
  // Why system-only: the draft feed's full pass walks main for the plugin host.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      kind: draftKind,
      /** The last id of the previous chunk; null at the start. */
      after: uuid.nullable(),
      limit: z.number().int().min(1).max(1000),
    })
    .strict(),
  output: z.object({ ids: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    // The primary key in order, the main rows only: a branch's own rows
    // reach the plugin with that branch's batches.
    const after = input.after ? sql`AND id > ${input.after}::uuid` : sql``;
    const rows = (await tx.execute(sql`
      SELECT id::text AS id FROM ${TABLES[input.kind]}
      WHERE chat_branch_id IS NULL AND deleted_at IS NULL ${after}
      ORDER BY id LIMIT ${input.limit}
    `)) as unknown as { id: string }[];
    return ok({ ids: rows.map((r) => r.id) });
  },
});

export const contentFeedDraftCountOp = defineOperation({
  name: "content_feed.draft_count",
  // Why site-wide: once per draft pass, the items it will walk (its progress).
  readScope: "site",
  // Why system-only: see draft_ids.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ kinds: z.array(draftKind).min(1).max(4) }).strict(),
  output: z.object({ total: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    // Every row, branch rows and deleted ones included: an upper bound for
    // the progress, read without a filtered scan (the pass's own count
    // corrects it as it goes, `draft_step`).
    let total = 0;
    for (const kind of new Set(input.kinds)) {
      const [r] = (await tx.execute(
        sql`SELECT count(*)::int AS n FROM ${TABLES[kind]}`,
      )) as unknown as { n: number }[];
      total += Number(r?.n ?? 0);
    }
    return ok({ total });
  },
});

export const contentFeedDraftExistsOp = defineOperation({
  name: "content_feed.draft_exists",
  readScope: "request",
  // Why system-only: see draft_ids.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ kind: draftKind, ids: z.array(uuid).min(1).max(10_000) }).strict(),
  output: z.object({ ids: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id FROM ${TABLES[input.kind]}
      WHERE id = ANY(${uuidArray(input.ids)}) AND chat_branch_id IS NULL AND deleted_at IS NULL
    `)) as unknown as { id: string }[];
    return ok({ ids: rows.map((r) => r.id) });
  },
});

/** One subscriber's draft state, as the host reads it. */
const draftStateRow = z.object({
  pluginId: z.string(),
  digest: z.string().nullable(),
  version: z.string().nullable(),
  passDigest: z.string().nullable(),
  passReason: draftPassReason.nullable(),
  passDone: z.number().int(),
  passTotal: z.number().int(),
  passError: z.string().nullable(),
  passRequestedAt: z.string().nullable(),
});

export const contentFeedDraftStatesOp = defineOperation({
  name: "content_feed.draft_states",
  readScope: "request",
  // Why system-only: the drain reads where each subscriber stands.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ pluginIds: z.array(uuid).max(64) }).strict(),
  output: z.object({ states: z.array(draftStateRow) }),
  handler: async (_ctx, input, tx) => {
    if (input.pluginIds.length === 0) return ok({ states: [] });
    const rows = (await tx.execute(sql`
      SELECT plugin_id::text AS "pluginId", digest, version, pass_digest AS "passDigest",
             pass_reason AS "passReason", pass_done AS "passDone", pass_total AS "passTotal",
             pass_error AS "passError", pass_requested_at::text AS "passRequestedAt"
      FROM plugin_draft_feed_states WHERE plugin_id = ANY(${uuidArray(input.pluginIds)})
    `)) as unknown as z.infer<typeof draftStateRow>[];
    return ok({ states: rows });
  },
});

export const contentFeedDraftStepOp = defineOperation({
  name: "content_feed.draft_step",
  readScope: "request",
  // Why system-only: the draft pass's own bookkeeping.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("begin"),
        pluginId: uuid,
        digest: hash,
        version: z.string().min(1).max(300),
        reason: draftPassReason,
        total: z.number().int().min(0),
      })
      .strict(),
    z
      .object({
        kind: z.literal("progress"),
        pluginId: uuid,
        digest: hash,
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
    z.object({ kind: z.literal("finish"), pluginId: uuid, digest: hash }).strict(),
    /**
     * A change whose reach the plugin cannot name item by item (its answer
     * asked, or a run input it names changed): every draft item again, at
     * the next drain. Nothing to do for a plugin without a state yet: its
     * first pass is due anyway.
     */
    z.object({ kind: z.literal("request"), pluginId: uuid }).strict(),
  ]),
  output: z.object({ applied: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (input.kind === "begin") {
      // A request is consumed by the pass it starts.
      await tx.execute(sql`
        INSERT INTO plugin_draft_feed_states (plugin_id, pass_digest, pass_version, pass_reason,
          pass_done, pass_total, pass_started_at, pass_updated_at, pass_error, pass_requested_at)
        VALUES (${input.pluginId}::uuid, ${input.digest}, ${input.version}, ${input.reason}, 0,
          ${input.total}, now(), now(), NULL, NULL)
        ON CONFLICT (plugin_id) DO UPDATE SET pass_digest = EXCLUDED.pass_digest,
          pass_version = EXCLUDED.pass_version, pass_reason = EXCLUDED.pass_reason, pass_done = 0,
          pass_total = EXCLUDED.pass_total, pass_started_at = now(), pass_updated_at = now(),
          pass_error = NULL, pass_requested_at = NULL
      `);
      return ok({ applied: true });
    }
    if (input.kind === "request") {
      const r = (await tx.execute(sql`
        UPDATE plugin_draft_feed_states SET pass_requested_at = now()
        WHERE plugin_id = ${input.pluginId}::uuid
        RETURNING plugin_id`)) as unknown as unknown[];
      return ok({ applied: r.length === 1 });
    }
    const r = (await tx.execute(
      input.kind === "progress"
        ? sql`
        UPDATE plugin_draft_feed_states SET pass_done = pass_done + ${input.delivered},
          pass_total = GREATEST(pass_total, pass_done + ${input.delivered}),
          pass_updated_at = now(), pass_error = NULL
        WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        RETURNING plugin_id`
        : input.kind === "failed"
          ? sql`
        UPDATE plugin_draft_feed_states SET pass_error = ${input.error}, pass_updated_at = now()
        WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        RETURNING plugin_id`
          : sql`
        UPDATE plugin_draft_feed_states SET digest = pass_digest, version = pass_version,
          pass_digest = NULL, pass_version = NULL, pass_reason = NULL, pass_error = NULL,
          pass_updated_at = now(), passed_at = now()
        WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        RETURNING plugin_id`,
    )) as unknown as unknown[];
    return ok({ applied: r.length === 1 });
  },
});

/** Every draft-feed op, for content_feed.ts's list. */
export const CONTENT_FEED_DRAFT_OPS = [
  contentFeedDraftIdsOp,
  contentFeedDraftCountOp,
  contentFeedDraftExistsOp,
  contentFeedDraftLayoutPlacementsOp,
  contentFeedDraftInstancesOfOp,
  contentFeedDraftStatesOp,
  contentFeedDraftStepOp,
] as const;
