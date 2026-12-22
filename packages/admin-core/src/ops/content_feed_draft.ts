// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the draft feed's bookkeeping (docs/content-feed.md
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

import { CLAIM_MS, draftConsumerName } from "@caelo-cms/plugin-host";
import {
  claimConsumer,
  defineOperation,
  journalHeadSql,
  journalHorizonSql,
  journalSeenBy,
  saveConsumerRebuildCursor,
  snapshotCoversJournal,
  uuidArray,
} from "@caelo-cms/query-api";
import { expectedPassEnd, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { findContentInstancesOfModules } from "./content/content-instance-refs.js";
import { loadLayoutPlacements } from "./content/shared-content.js";
import { hash, uuid } from "./content_feed_shared.js";

/** Longest cursor a pass stores on its consumer (a kind and an id). */
const REBUILD_CURSOR_MAX = 4096;

/**
 * #1998 — a pass's pace window (migration 1199). Its marks are stale when
 * they are missing or older than the pass (a release before #1998 began
 * it, or ran its chunks); the next mark becomes the window's start once it
 * is half an hour old, so the window spans 30 to 60 minutes.
 */
const paceStale = sql`(pace_next_at IS NULL OR pace_at IS NULL OR pace_at < pass_started_at)`;
const paceNextDue = sql`(pace_next_at <= now() - interval '30 minutes')`;

/**
 * #1998 — where a pass's pace window starts, as epoch milliseconds and
 * items done, for {@link expectedPassEnd}: its window's start when it is
 * this pass's, else the pass's own start. `st` names `plugin_draft_feed_states`.
 */
export const draftPaceSinceSql = sql`
  (extract(epoch FROM CASE WHEN st.pace_at >= st.pass_started_at THEN st.pace_at
                           ELSE st.pass_started_at END) * 1000)::float8 AS "paceSinceMs",
  CASE WHEN st.pace_at >= st.pass_started_at THEN COALESCE(st.pace_done, 0) ELSE 0 END
    AS "paceSinceDone",
  (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS "nowMs"`;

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
    // reach the plugin with that branch's batches. Ordered by the column,
    // not by the text the select names `id`: that order is the same, but
    // only the column's reads the next chunk off the index. Sorted by the
    // text, each chunk read and sorted every row after the cursor, and a
    // pass over 1.85 million instances (50,000 pages) never ended (#1995).
    const after = input.after ? sql`AND t.id > ${input.after}::uuid` : sql``;
    const rows = (await tx.execute(sql`
      SELECT t.id::text AS id FROM ${TABLES[input.kind]} AS t
      WHERE t.chat_branch_id IS NULL AND t.deleted_at IS NULL ${after}
      ORDER BY t.id LIMIT ${input.limit}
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
  /** Why its last draft delivery failed, until it delivers again (#1843 review, X4). */
  deliveryError: z.string().nullable(),
});

/** A journal position as `pg_snapshot` text (`xmin:xmax:xip,…`). */
const journalSnapshot = z
  .string()
  .max(100_000)
  .regex(/^\d{1,20}:\d{1,20}:(\d{1,20}(,\d{1,20})*)?$/);

export const contentFeedDraftStatesOp = defineOperation({
  name: "content_feed.draft_states",
  readOnly: true,
  readScope: "request",
  // Why system-only: the drain reads where each subscriber stands.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      pluginIds: z.array(uuid).max(64),
      /**
       * Where this instance's last drain left a subscriber with nothing to
       * do: the journal position taken before it computed the subscriber's
       * digest, and that digest.
       */
      idleSince: z
        .array(z.object({ pluginId: uuid, at: journalSnapshot, digest: hash }).strict())
        .max(64)
        .default([]),
    })
    .strict(),
  output: z.object({
    /** The journal position this read took, before the drain reads anything else. */
    at: z.string(),
    states: z.array(draftStateRow),
    /**
     * The subscribers of `idleSince` with nothing to do: nothing journaled
     * since `at` (which had no transaction in flight), the same digest
     * stored, no pass running or asked for, no failure recorded, and their
     * consumer neither rebuilding nor paging a read.
     */
    idle: z.array(z.string()),
  }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT n.at, n.head, n.horizon, st.plugin_id::text AS "pluginId", st.digest, st.version,
             st.pass_digest AS "passDigest", st.pass_reason AS "passReason",
             st.pass_done AS "passDone", st.pass_total AS "passTotal", st.pass_error AS "passError",
             st.pass_requested_at::text AS "passRequestedAt", st.delivery_error AS "deliveryError",
             (c.name IS NOT NULL AND NOT c.rebuild_pending AND c.page_target IS NULL) AS "consumerAtRest"
      FROM (SELECT pg_current_snapshot()::text AS at, ${journalHeadSql} AS head,
                   ${journalHorizonSql} AS horizon) n
      LEFT JOIN plugin_draft_feed_states st ON st.plugin_id = ANY(${uuidArray(input.pluginIds)})
      LEFT JOIN change_consumers c ON c.name = 'feed:' || st.plugin_id::text
    `)) as unknown as (z.infer<typeof draftStateRow> & {
      at: string;
      head: string | null;
      horizon: string | null;
      pluginId: string | null;
      consumerAtRest: boolean | null;
    })[];
    const first = rows[0];
    if (first === undefined)
      throw new Error("content_feed.draft_states: the snapshot read returned no row");
    const states = rows.filter(
      (r): r is (typeof rows)[number] & z.infer<typeof draftStateRow> => r.pluginId !== null,
    );
    const byId = new Map(states.map((r) => [r.pluginId, r] as const));
    // #1845's flow budget: a subscriber a drain left with nothing to do,
    // whose state asks for nothing now, is idle while nothing has been
    // journaled since: its settings (read for the digest after `at`) and
    // its items are as they were, and its cursor has seen the journal.
    // Decided by the journal's newest row and its garbage collection's
    // horizon, read in this statement: no statement more for a drain that
    // has work, and a cursor collection passed is rebuilt, not skipped.
    const idle = input.idleSince.filter((s) => {
      const r = byId.get(s.pluginId);
      return (
        r?.consumerAtRest === true &&
        r.digest === s.digest &&
        r.passDigest === null &&
        r.passRequestedAt === null &&
        r.passError === null &&
        r.deliveryError === null &&
        snapshotCoversJournal(s.at, first)
      );
    });
    return ok({
      at: first.at,
      states: states.map(
        ({ at: _at, head: _head, horizon: _horizon, consumerAtRest: _rest, ...state }) => state,
      ),
      idle: idle.map((s) => s.pluginId),
    });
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
    /**
     * #1998 — a chunk of the pass is delivered: where the pass goes on
     * (the consumer's rebuild cursor, fenced on `holder`'s claim, which it
     * takes back as `plugin_changes.commit` does) and how many items it
     * delivered, in one transaction. Before, two operations: the count
     * could land while the cursor did not (another instance took the
     * consumer over), so the chunk counted twice.
     */
    z
      .object({
        kind: z.literal("progress"),
        pluginId: uuid,
        digest: hash,
        delivered: z.number().int().min(0),
        /** The claim's holder: nothing is stored while another instance holds the consumer. */
        holder: z.string().min(1).max(200),
        /** `<kind>:<last id>`, `<kind>:` at a kind's start, `end:` once every kind is walked. */
        cursor: z.string().min(1).max(REBUILD_CURSOR_MAX),
        leaseMs: z.number().int().min(1000).max(CLAIM_MS),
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
    /**
     * #1843 review (X4) — how the subscriber's last delivery went: the
     * error it failed with (its batch comes again after its backoff), or
     * null once it delivers again. A Stage audit fails the plugin's check
     * while one is recorded, instead of reading derived state the draft
     * feed never brought up to date.
     */
    z
      .object({
        kind: z.literal("delivery"),
        pluginId: uuid,
        error: z.string().max(2000).nullable(),
      })
      .strict(),
  ]),
  output: z.object({ applied: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (input.kind === "progress") {
      // The claim first: a drain that stalled between requests (#1361) may
      // have outlived it, and only an unclaimed consumer is taken back.
      const consumer = draftConsumerName(input.pluginId);
      if (!(await claimConsumer(tx, consumer, input.holder, input.leaseMs)))
        return ok({ applied: false });
      if (!(await saveConsumerRebuildCursor(tx, consumer, input.holder, input.cursor)))
        return ok({ applied: false });
      // The pace window (migration 1199): marks a release before #1998 left,
      // or of an earlier pass, start afresh here; a next mark half an hour
      // old becomes the window's start. SET reads the row as it was.
      if (input.delivered > 0)
        await tx.execute(sql`
          UPDATE plugin_draft_feed_states SET pass_done = pass_done + ${input.delivered},
            pass_total = GREATEST(pass_total, pass_done + ${input.delivered}),
            pass_updated_at = now(), pass_error = NULL,
            pace_at = CASE WHEN ${paceStale} THEN now()
                           WHEN ${paceNextDue} THEN pace_next_at ELSE pace_at END,
            pace_done = CASE WHEN ${paceStale} THEN pass_done
                             WHEN ${paceNextDue} THEN pace_next_done ELSE pace_done END,
            pace_next_at = CASE WHEN ${paceStale} OR ${paceNextDue} THEN now() ELSE pace_next_at END,
            pace_next_done = CASE WHEN ${paceStale} OR ${paceNextDue} THEN pass_done
                                  ELSE pace_next_done END
          WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}`);
      return ok({ applied: true });
    }
    if (input.kind === "delivery") {
      const r = (await tx.execute(
        input.error === null
          ? sql`
        UPDATE plugin_draft_feed_states SET delivery_error = NULL
        WHERE plugin_id = ${input.pluginId}::uuid AND delivery_error IS NOT NULL
        RETURNING plugin_id`
          : sql`
        INSERT INTO plugin_draft_feed_states (plugin_id, delivery_error) VALUES (${input.pluginId}::uuid, ${input.error})
        ON CONFLICT (plugin_id) DO UPDATE SET delivery_error = EXCLUDED.delivery_error
        RETURNING plugin_id`,
      )) as unknown as unknown[];
      return ok({ applied: r.length === 1 });
    }
    if (input.kind === "begin") {
      // A request is consumed by the pass it starts.
      await tx.execute(sql`
        INSERT INTO plugin_draft_feed_states (plugin_id, pass_digest, pass_version, pass_reason,
          pass_done, pass_total, pass_started_at, pass_updated_at, pass_error, pass_requested_at,
          pace_at, pace_done, pace_next_at, pace_next_done)
        VALUES (${input.pluginId}::uuid, ${input.digest}, ${input.version}, ${input.reason}, 0,
          ${input.total}, now(), now(), NULL, NULL, now(), 0, now(), 0)
        ON CONFLICT (plugin_id) DO UPDATE SET pass_digest = EXCLUDED.pass_digest,
          pass_version = EXCLUDED.pass_version, pass_reason = EXCLUDED.pass_reason, pass_done = 0,
          pass_total = EXCLUDED.pass_total, pass_started_at = now(), pass_updated_at = now(),
          pass_error = NULL, pass_requested_at = NULL,
          pace_at = now(), pace_done = 0, pace_next_at = now(), pace_next_done = 0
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
      input.kind === "failed"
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

/** Where a draft subscriber stands against a Stage audit's journal mark. */
const draftAuditState = z.object({
  pluginId: z.string(),
  slug: z.string(),
  /**
   * `ready`: it processed every change journaled before the audit was
   * queued; `behind`: not yet; `passing`: its full pass over the draft
   * runs or is due; `failed`: its last delivery or its pass failed.
   */
  state: z.enum(["ready", "behind", "passing", "failed"]),
  reason: z.enum(["new", "version", "settings", "request"]).nullable(),
  done: z.number().int(),
  total: z.number().int(),
  error: z.string().nullable(),
  /** #1998 — `passing`: when its pass is expected to end (ISO time), or null while it cannot say. */
  expectedEndAt: z.string().nullable(),
});

export const contentFeedDraftAuditWaitOp = defineOperation({
  name: "content_feed.draft_audit_wait",
  readScope: "request",
  // Why system-only: the audit's hold and its plugin check ask where each
  // draft subscriber stands; the admin reads as the system.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      auditRunId: uuid,
      /** The draft subscribers with a whole-site audit call, each with its digest now. */
      plugins: z
        .array(z.object({ pluginId: uuid, slug: z.string().max(120), digest: hash }).strict())
        .max(64),
    })
    .strict(),
  output: z.object({ plugins: z.array(draftAuditState) }),
  handler: async (_ctx, input, tx) => {
    if (input.plugins.length === 0) return ok({ plugins: [] });
    const rows = (await tx.execute(sql`
      WITH m AS (SELECT journal_mark::text AS s FROM quality_audit_runs WHERE id = ${input.auditRunId}::uuid)
      SELECT x.plugin_id::text AS "pluginId", m.s AS mark, ${journalHorizonSql} AS horizon,
             ${draftPaceSinceSql},
             (c.name IS NOT NULL) AS consumer,
             c.cursor_snapshot::text AS cursor, COALESCE(c.rebuild_pending, true) AS "rebuildPending",
             st.digest, st.pass_digest AS "passDigest", st.pass_reason AS "passReason",
             COALESCE(st.pass_done, 0) AS "passDone", COALESCE(st.pass_total, 0) AS "passTotal",
             st.pass_error AS "passError", st.pass_requested_at::text AS "passRequestedAt",
             st.delivery_error AS "deliveryError"
      FROM unnest(${uuidArray(input.plugins.map((p) => p.pluginId))}) AS x(plugin_id)
      LEFT JOIN m ON true
      LEFT JOIN change_consumers c ON c.name = 'feed:' || x.plugin_id::text
      LEFT JOIN plugin_draft_feed_states st ON st.plugin_id = x.plugin_id
    `)) as unknown as {
      pluginId: string;
      mark: string | null;
      horizon: string | null;
      nowMs: number;
      paceSinceMs: number | null;
      paceSinceDone: number;
      consumer: boolean;
      cursor: string | null;
      rebuildPending: boolean;
      digest: string | null;
      passDigest: string | null;
      passReason: "new" | "version" | "settings" | "request" | null;
      passDone: number;
      passTotal: number;
      passError: string | null;
      passRequestedAt: string | null;
      deliveryError: string | null;
    }[];
    const byId = new Map(rows.map((r) => [r.pluginId, r] as const));
    const states: z.infer<typeof draftAuditState>[] = [];
    // The subscribers the journal decides (neither failed nor passing):
    // behind until their cursor has processed every row the mark saw.
    const asked: { readonly at: number; readonly cursor: string }[] = [];
    let mark: string | null = null;
    for (const p of input.plugins) {
      const r = byId.get(p.pluginId);
      const base = {
        pluginId: p.pluginId,
        slug: p.slug,
        done: 0,
        total: 0,
        error: null,
        expectedEndAt: null,
      };
      if (!r || r.mark === null) {
        states.push({ ...base, state: "ready", reason: null });
        continue;
      }
      const error = r.deliveryError ?? r.passError;
      if (error !== null) {
        states.push({ ...base, state: "failed", reason: null, error });
        continue;
      }
      if (
        !r.consumer ||
        r.cursor === null ||
        r.rebuildPending ||
        r.passDigest !== null ||
        r.passRequestedAt !== null ||
        r.digest !== p.digest
      ) {
        states.push({
          ...base,
          state: "passing",
          reason:
            r.passReason ??
            (r.passRequestedAt !== null ? "request" : r.digest === null ? "new" : "settings"),
          done: r.passDone,
          total: r.passTotal,
          // #1998 — a pass asked for but not begun has no pace yet.
          expectedEndAt:
            r.passDigest === null
              ? null
              : expectedPassEnd(
                  {
                    done: r.passDone,
                    total: r.passTotal,
                    since: {
                      at: r.paceSinceMs === null ? null : new Date(Number(r.paceSinceMs)),
                      done: Number(r.paceSinceDone),
                    },
                  },
                  Number(r.nowMs),
                ),
        });
        continue;
      }
      mark = r.mark;
      asked.push({ at: states.length, cursor: r.cursor });
      states.push({ ...base, state: "behind", reason: null });
    }
    // The consumer has processed every journal row the mark saw (what the
    // journal held when the audit was queued, its Stage's merge among it),
    // read by key with the bounds as parameters (journalSeenBy); one whose
    // cursor garbage collection passed waits for its rebuild (Codex on #1845).
    if (mark !== null) {
      const reached = await journalSeenBy(
        tx,
        asked.map((a) => a.cursor),
        mark,
        rows[0]?.horizon ?? null,
      );
      asked.forEach((a, i) => {
        const s = states[a.at];
        if (reached[i] && s) states[a.at] = { ...s, state: "ready" };
      });
    }
    return ok({ plugins: states });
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
  contentFeedDraftAuditWaitOp,
] as const;
