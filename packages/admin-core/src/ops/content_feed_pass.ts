// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed's full pass and status, the bookkeeping side
 * (the runner is the plugin host's `content-feed/pass.ts`, on the
 * scheduler tick; docs/content-feed.md "The full pass"):
 *
 *   content_feed.ensure_passes  start the pass of every plugin whose
 *                               digest moved (or that asked)
 *   content_feed.passes_idle    whether a tick's slice has nothing to do
 *                               again, as the last one found
 *   content_feed.read           the store's pages (by id or after a
 *                               cursor) and the plugins' deliveries of them
 *   content_feed.sweep          what a pass still owes a plugin at its end
 *   content_feed.pass_step      a pass's progress, error or end
 *   content_feed.store          whether a Stage filled the staged page store
 *   content_feed.status         each subscribing plugin's state
 *   content_feed.request_pass   a plugin asks for its own full pass
 */

import { itemHashOf, stepsKeyOf } from "@caelo-cms/plugin-host";
import {
  defineOperation,
  journalHeadSql,
  journalHorizonSql,
  snapshotCoversJournal,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { releaseWaitingCollections } from "../collections/ops.js";
import { jsonbParam } from "../sql-helpers.js";
import {
  hash,
  moduleCountChanges,
  moduleCounts,
  passReason,
  planModuleCounts,
  readStates,
  stateFingerprint,
  stateRow,
  storedModuleCounts,
  storeFilledSql,
  uuid,
} from "./content_feed_shared.js";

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
      /**
       * The Stage that opens with these plugins (#1843 review, X1): each
       * one caught up now is recorded with its digest and the end of its
       * last pass, which the Stage's commit compares with (a pass that
       * ran, started or was asked for meanwhile voids the run's deliveries).
       */
      runId: uuid.optional(),
    })
    .strict(),
  output: z.object({
    states: z.array(stateRow),
    started: z.array(z.string()),
    /** Each state row as this left it ({@link stateFingerprint}), for `passes_idle`. */
    fingerprints: z.array(z.object({ pluginId: z.string(), fingerprint: hash })),
  }),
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
      // An ask while it runs does not restart it (#1843 review, X12): the
      // asks coalesce into one more pass after it, so a plugin that asks on
      // every run still finishes each pass.
      if (s.passDigest === p.digest) continue;
      if (!moved && !requested && s.passDigest === null) continue;
      const reason: z.infer<typeof passReason> = requested
        ? "request"
        : s.digest === null
          ? "new"
          : s.version !== p.version
            ? "version"
            : "settings";
      // A pass the plugin asked for delivers every page again, also under
      // an unchanged digest: what it received counts for nothing. The rows
      // stay (under a digest no plugin has), so a page a Stage removes
      // before the walk reaches it is still reported gone at the pass's end
      // (Codex on #1845: deleting them lost that record).
      if (reason === "request")
        await tx.execute(
          sql`UPDATE plugin_feed_deliveries SET digest = '' WHERE plugin_id = ${p.pluginId}::uuid`,
        );
      // Passes it asked for in a row: an ask made while the previous pass
      // ran (before that pass ended) follows it, and counts on.
      await tx.execute(sql`
        UPDATE plugin_feed_states SET pass_digest = ${p.digest}, pass_version = ${p.version},
          pass_reason = ${reason}, pass_phase = 'walk', pass_cursor = NULL, pass_done = 0,
          pass_total = (SELECT count(*)::int FROM stage_pages), pass_started_at = now(),
          pass_updated_at = now(), pass_error = NULL, pass_requested_at = NULL, pass_inputs_hash = NULL,
          passes_asked_in_row = CASE
            WHEN ${reason} = 'request' AND passed_at IS NOT NULL AND pass_requested_at <= passed_at
            THEN passes_asked_in_row + 1 ELSE 0 END
        WHERE plugin_id = ${p.pluginId}::uuid
      `);
      started.push(p.pluginId);
    }
    const after = await readStates(tx, ids);
    if (input.runId !== undefined) {
      const caughtUp = after.filter(
        (s) =>
          s.passDigest === null &&
          s.passRequestedAt === null &&
          input.plugins.some((p) => p.pluginId === s.pluginId && p.digest === s.digest),
      );
      if (caughtUp.length > 0)
        await tx.execute(sql`
          INSERT INTO plugin_feed_run_plugins (run_id, plugin_id, digest, passed_at)
          SELECT ${input.runId}::uuid, x.plugin_id, x.digest, x.passed_at
          FROM jsonb_to_recordset(${jsonbParam(
            caughtUp.map((s) => ({
              plugin_id: s.pluginId,
              digest: s.digest,
              passed_at: s.passedAt,
            })),
          )}) AS x(plugin_id uuid, digest text, passed_at timestamptz)
          ON CONFLICT (run_id, plugin_id) DO NOTHING
        `);
    }
    return ok({
      states: after,
      started,
      fingerprints: after.map((s) => ({ pluginId: s.pluginId, fingerprint: stateFingerprint(s) })),
    });
  },
});

/**
 * #1845's flow budget — whether the tick's slice of the full passes has
 * nothing to do again, as the last slice on this instance found: nothing
 * journaled since that slice began (the subscribers' settings, versions
 * and run inputs are as they were), every subscriber's state row as that
 * slice left it, and, when it waited for a Stage, still no Stage that
 * filled the store. Then the slice reads no settings and starts nothing.
 * Always answers the journal's position now, which a slice that has work
 * keeps for the next one.
 */
export const contentFeedPassesIdleOp = defineOperation({
  name: "content_feed.passes_idle",
  readOnly: true,
  readScope: "request",
  // Why system-only: the tick's own bookkeeping.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      /** What the last slice with nothing to do saw; null when there was none. */
      since: z
        .object({
          at: z
            .string()
            .max(100_000)
            .regex(/^\d{1,20}:\d{1,20}:(\d{1,20}(,\d{1,20})*)?$/),
          waitingForStage: z.boolean(),
          plugins: z
            .array(z.object({ pluginId: uuid, fingerprint: hash }).strict())
            .min(1)
            .max(64),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  output: z.object({ at: z.string(), idle: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    const [now] = (await tx.execute(sql`
      SELECT pg_current_snapshot()::text AS at, ${journalHeadSql} AS head,
             ${journalHorizonSql} AS horizon,
             EXISTS (SELECT 1 FROM stage_page_store s WHERE s.id = true AND ${storeFilledSql}) AS filled
    `)) as unknown as {
      at: string;
      head: string | null;
      horizon: string | null;
      filled: boolean;
    }[];
    if (!now) throw new Error("content_feed.passes_idle: the snapshot read returned no row");
    const since = input.since;
    if (
      since === null ||
      !snapshotCoversJournal(since.at, now) ||
      (since.waitingForStage && now.filled)
    )
      return ok({ at: now.at, idle: false });
    const states = new Map(
      (
        await readStates(
          tx,
          since.plugins.map((p) => p.pluginId),
        )
      ).map((s) => [s.pluginId, stateFingerprint(s)] as const),
    );
    return ok({
      at: now.at,
      idle: since.plugins.every((p) => states.get(p.pluginId) === p.fingerprint),
    });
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
      /**
       * The Stage reading by id (a handler's `needs`, a group's other
       * pages): its own pending facts first, the committed store else. A
       * full pass names none: it reads only what a committed Stage built.
       */
      runId: uuid.optional(),
    })
    .strict()
    .refine((i) => (i.pageIds === undefined) !== (i.after === undefined), {
      message: "name pageIds or after, not both",
    })
    .refine((i) => i.runId === undefined || i.pageIds !== undefined, {
      message: "a Stage reads pages by id; a full pass walks the committed store",
    }),
  output: z.object({
    pages: z.array(
      z.object({
        pageId: z.string(),
        sourceHash: z.string(),
        factsHash: z.string(),
        facts: z.record(z.string(), z.unknown()),
        auditHash: z.string(),
        audit: z.record(z.string(), z.unknown()),
        /** S3 (#1876) — its layout's parts around its body, by hash. */
        chrome: z.object({ before: z.array(z.string()), after: z.array(z.string()) }),
        placements: z.array(z.tuple([z.string(), z.number().int()])),
      }),
    ),
    /** Every chrome part the pages name, once. */
    parts: z.array(
      z.object({
        hash: z.string(),
        output: z.record(z.string(), z.unknown()),
        audit: z.record(z.string(), z.unknown()),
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
    // A store row's facts are in the facts set of the Stage it names.
    const columns = sql`f.page_id::text AS "pageId", f.source_hash AS "sourceHash", f.facts_hash AS "factsHash",
      s.facts, f.audit_hash AS "auditHash", s.audit_facts AS audit, f.chrome_before, f.chrome_after, f.placements`;
    const sets = sql`LEFT JOIN stage_page_sets s ON s.run_id = f.run_id AND s.page_id = f.page_id`;
    const after = input.after;
    type Row = {
      pageId: string;
      sourceHash: string;
      factsHash: string;
      facts: Record<string, unknown> | null;
      auditHash: string;
      audit: Record<string, unknown> | null;
      chrome_before: string[];
      chrome_after: string[];
      placements: [string, number][];
    };
    // One statement per form, so each reads the primary key in order, and
    // the parts the rows name in the same statement: one snapshot, so a
    // full pass that reads while a Stage commits never sees a row whose
    // part the commit dropped (review of #1952).
    const rowsOf = (where: SQL) => sql`
      WITH f AS (SELECT ${columns} FROM stage_pages f ${sets} ${where}),
      h AS (SELECT DISTINCT unnest(f.chrome_before || f.chrome_after) AS hash FROM f),
      p AS (
        SELECT s.hash, s.output, s.audit FROM h
        JOIN stage_chrome_parts c ON c.hash = h.hash
        JOIN stage_chrome_part_sets s ON s.run_id = c.run_id AND s.hash = c.hash
      )
      SELECT (SELECT coalesce(jsonb_agg(f ORDER BY f."pageId"), '[]'::jsonb) FROM f) AS rows,
             (SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM p) AS parts`;
    const [read] = (await tx.execute(
      input.pageIds !== undefined
        ? rowsOf(sql`WHERE f.page_id = ANY(${uuidArray(input.pageIds)})`)
        : after?.cursor
          ? rowsOf(
              sql`WHERE f.page_id > ${after.cursor}::uuid ORDER BY f.page_id LIMIT ${after.limit}`,
            )
          : rowsOf(sql`ORDER BY f.page_id LIMIT ${after?.limit ?? 1}`),
    )) as unknown as { rows: Row[] | string; parts: ChromePartRow[] | string }[];
    const parse = <T>(v: T[] | string | undefined): T[] =>
      typeof v === "string" ? (JSON.parse(v) as T[]) : (v ?? []);
    const stored = parse(read?.rows);
    const committedParts = parse(read?.parts);
    const missing = stored.find((p) => p.facts === null || p.audit === null);
    if (missing)
      throw new Error(
        `the staged page store names facts of page ${missing.pageId} that its Stage no longer holds: a bug in the store's commit (report it with bug_report)`,
      );
    type Page = {
      pageId: string;
      sourceHash: string;
      factsHash: string;
      facts: Record<string, unknown>;
      auditHash: string;
      audit: Record<string, unknown>;
      chrome: { before: string[]; after: string[] };
      placements: [string, number][];
    };
    const pageOf = (r: Row): Page => ({
      pageId: r.pageId,
      sourceHash: r.sourceHash,
      factsHash: r.factsHash,
      facts: r.facts as Record<string, unknown>,
      auditHash: r.auditHash,
      audit: r.audit as Record<string, unknown>,
      chrome: { before: r.chrome_before, after: r.chrome_after },
      placements: r.placements,
    });
    const pages = stored.map(pageOf);
    if (input.runId !== undefined && input.pageIds !== undefined && input.pageIds.length > 0) {
      // The run's own facts of these pages win; a row without facts (its
      // own facts read as the store holds them: only its chrome, source or
      // counts moved) keeps the committed facts and takes the rest.
      const mine = (await tx.execute(sql`
        SELECT page_id::text AS "pageId", source_hash AS "sourceHash", facts_hash AS "factsHash", facts,
               audit_hash AS "auditHash", audit_facts AS audit, chrome_before, chrome_after, placements
        FROM stage_page_sets
        WHERE run_id = ${input.runId}::uuid AND page_id = ANY(${uuidArray(input.pageIds)})
      `)) as unknown as Row[];
      const byId = new Map(pages.map((p) => [p.pageId, p] as const));
      for (const m of mine) {
        const committed = byId.get(m.pageId);
        if (m.facts !== null) byId.set(m.pageId, pageOf(m));
        else if (committed)
          byId.set(m.pageId, {
            ...committed,
            sourceHash: m.sourceHash,
            chrome: { before: m.chrome_before, after: m.chrome_after },
            placements: m.placements,
          });
      }
      pages.splice(0, pages.length, ...byId.values());
    }
    const parts = await readChromeParts(
      tx,
      [...new Set(pages.flatMap((p) => [...p.chrome.before, ...p.chrome.after]))],
      committedParts,
      input.runId ?? null,
    );
    if (pages.length === 0 || input.pluginIds.length === 0)
      return ok({ pages, parts, deliveries: [] });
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
    return ok({ pages, parts, deliveries });
  },
});

/** One chrome part as the store keeps it. */
type ChromePartRow = {
  hash: string;
  output: Record<string, unknown>;
  audit: Record<string, unknown>;
};

/**
 * S3 (#1876) — the facts of chrome parts by hash: the store's (read with
 * its rows, `committed`), else, for a Stage reading its own pages
 * (`runId`), the parts it wrote. A part a page names that neither holds is
 * a fault of the store's commit, and fails loudly.
 */
async function readChromeParts(
  tx: TransactionRunner,
  hashes: readonly string[],
  committed: readonly ChromePartRow[],
  runId: string | null,
): Promise<ChromePartRow[]> {
  if (hashes.length === 0) return [];
  const rows = [...committed];
  const found = new Set(rows.map((r) => r.hash));
  const rest = hashes.filter((h) => !found.has(h));
  if (rest.length > 0 && runId !== null) {
    // The Stage's own rows name parts the committed rows read above did
    // not: the store's (held, so the Stage did not write them), or its own.
    const own = (await tx.execute(sql`
      SELECT s.hash, s.output, s.audit
      FROM stage_chrome_parts p JOIN stage_chrome_part_sets s ON s.run_id = p.run_id AND s.hash = p.hash
      WHERE p.hash = ANY(${textArray(rest)})
      UNION ALL
      SELECT hash, output, audit FROM stage_chrome_part_sets
      WHERE run_id = ${runId}::uuid AND hash = ANY(${textArray(rest)})
        AND (SELECT 1 FROM stage_chrome_parts p WHERE p.hash = stage_chrome_part_sets.hash LIMIT 1) IS NULL
    `)) as unknown as ChromePartRow[];
    for (const r of own) {
      if (found.has(r.hash)) continue;
      rows.push(r);
      found.add(r.hash);
    }
  }
  const lost = hashes.find((h) => !found.has(h));
  if (lost !== undefined)
    throw new Error(
      `the staged page store names chrome part ${lost}, which no Stage holds: a bug in the store's commit (report it with bug_report)`,
    );
  return rows;
}

/** Most pages one sweep call compares (one window of the store, by its primary key). */
export const SWEEP_WINDOW_MAX = 2000;

export const contentFeedSweepOp = defineOperation({
  name: "content_feed.sweep",
  // At the end of a full pass, one window of the staged page store at a
  // time (`after`, `window`): the pages the plugin has not received under
  // the pass's digest (a Stage changed them after the walk passed them),
  // and, with placement steps, those whose steps moved. The call after the
  // last window also names the pages the plugin received that are gone,
  // and the placement counts that changed.
  // Why site-wide: at the last window, one anti-join of the plugin's page
  // deliveries against the store (the pages that left it), once per sweep
  // round; every other call reads one window by the primary key.
  readScope: "site",
  // Why system-only: the full pass's own bookkeeping.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      pluginId: uuid,
      digest: hash,
      /** The last page of the previous window; null at the start of a round. */
      after: uuid.nullable(),
      window: z.number().int().min(1).max(SWEEP_WINDOW_MAX),
      /**
       * The plugin's placement steps (Codex on #1845): a page whose modules
       * changed step after the walk passed it (a Stage moved a placement
       * count) is owed too, though its HTML is the same. Its item hash is
       * computed as delivery computes it: `pageCount` is the page count the
       * pass delivers under, `settingsHash` the hash of the settings of a
       * page the plugin keeps none for ("" without page settings). The
       * pages it keeps settings for carry theirs, which only the host
       * reads: the host skips them in `stepsMoved` and offers them again
       * itself.
       */
      steps: z
        .object({
          thresholds: z.array(z.number().int()).min(1).max(4),
          halfFrom: z.number().int().min(0).optional(),
          pageCount: z.number().int().min(0),
          settingsHash: z.union([z.literal(""), hash]),
        })
        .strict()
        .optional(),
    })
    .strict(),
  output: z.object({
    /** The window's pages not received under the digest, or with another source. */
    owed: z.array(z.string()),
    /** The window's pages received as they are, whose placement steps moved. */
    stepsMoved: z.array(z.string()),
    /** The window's last page, to continue after; null when this was the last window. */
    next: z.string().nullable(),
    /** At the last window: the pages the plugin received that left the store. */
    removed: z.array(z.string()),
    /** At the last window: the placement counts that changed since the plugin last received the site. */
    placementChanges: z.array(
      z.object({ moduleId: z.string(), before: z.number().int(), after: z.number().int() }),
    ),
  }),
  handler: async (_ctx, input, tx) => {
    const { steps } = input;
    const columns = steps
      ? sql`page_id::text AS page_id, source_hash, placements`
      : sql`page_id::text AS page_id, source_hash`;
    // One statement per form, so each reads the primary key in order.
    const store = (await tx.execute(
      input.after === null
        ? sql`SELECT ${columns} FROM stage_pages ORDER BY page_id LIMIT ${input.window}`
        : sql`SELECT ${columns} FROM stage_pages WHERE page_id > ${input.after}::uuid
              ORDER BY page_id LIMIT ${input.window}`,
    )) as unknown as { page_id: string; source_hash: string; placements?: [string, number][] }[];
    const received =
      store.length === 0
        ? []
        : ((await tx.execute(sql`
            SELECT item_id::text AS item_id, source_hash, item_hash, digest FROM plugin_feed_deliveries
            WHERE plugin_id = ${input.pluginId}::uuid AND item_kind = 'page'
              AND item_id = ANY(${uuidArray(store.map((f) => f.page_id))})
          `)) as unknown as {
            item_id: string;
            source_hash: string;
            item_hash: string;
            digest: string;
          }[]);
    const got = new Map(received.map((r) => [r.item_id, r] as const));
    const owed: string[] = [];
    const stepsMoved: string[] = [];
    for (const f of store) {
      const d = got.get(f.page_id);
      if (!d || d.digest !== input.digest || d.source_hash !== f.source_hash) owed.push(f.page_id);
      // The item hash as delivery computes it: same thresholds, page count
      // and settings, the placements the Stage stored.
      else if (
        steps &&
        d.item_hash !==
          itemHashOf(
            f.source_hash,
            steps.settingsHash,
            stepsKeyOf(steps, f.placements ?? [], steps.pageCount),
          )
      )
        stepsMoved.push(f.page_id);
    }
    if (store.length === input.window) {
      const last = store[store.length - 1] as (typeof store)[number];
      return ok({ owed, stepsMoved, next: last.page_id, removed: [], placementChanges: [] });
    }
    // The last window: the pages that left the store, by the store's key.
    const removed = (await tx.execute(sql`
      SELECT d.item_id::text AS item_id FROM plugin_feed_deliveries d
      WHERE d.plugin_id = ${input.pluginId}::uuid AND d.item_kind = 'page'
        AND NOT EXISTS (SELECT 1 FROM stage_pages f WHERE f.page_id = d.item_id)
      ORDER BY d.item_id
    `)) as unknown as { item_id: string }[];
    const [meta] = (await tx.execute(
      sql`SELECT module_counts FROM stage_page_store WHERE id = true`,
    )) as unknown as { module_counts: Record<string, number> }[];
    return ok({
      owed,
      stepsMoved,
      next: null,
      removed: removed.map((r) => r.item_id),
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
        /**
         * #1843 review (X11) — the run inputs one tick of the pass judges
         * by (their hash): when they differ from an earlier tick's, the
         * pass's earlier chunks were judged by others, and one more pass
         * follows this one (coalesced with any ask).
         */
        kind: z.literal("inputs"),
        pluginId: uuid,
        digest: hash,
        inputsHash: hash,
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
  output: z.object({
    applied: z.boolean(),
    /**
     * At a pass's end: the Stage runs whose index waited for it and may
     * start now (#1843): the caller starts their index job.
     */
    indexRuns: z.array(z.string()),
  }),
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
      return ok({ applied: r.length === input.plugins.length, indexRuns: [] });
    }
    if (input.kind === "inputs") {
      const r = (await tx.execute(sql`
        UPDATE plugin_feed_states s SET pass_inputs_hash = ${input.inputsHash},
          pass_requested_at = CASE
            WHEN s.pass_inputs_hash IS NOT NULL AND s.pass_inputs_hash <> ${input.inputsHash}
            THEN now() ELSE s.pass_requested_at END
        WHERE s.plugin_id = ${input.pluginId}::uuid AND s.pass_digest = ${input.digest}
        RETURNING s.plugin_id
      `)) as unknown as unknown[];
      return ok({ applied: r.length === 1, indexRuns: [] });
    }
    if (input.kind === "failed") {
      const r = (await tx.execute(sql`
        UPDATE plugin_feed_states SET pass_error = ${input.error}, pass_updated_at = now()
        WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
        RETURNING plugin_id
      `)) as unknown as unknown[];
      return ok({ applied: r.length === 1, indexRuns: [] });
    }
    const r = (await tx.execute(sql`
      UPDATE plugin_feed_states SET digest = pass_digest, version = pass_version, pass_digest = NULL,
        pass_version = NULL, pass_reason = NULL, pass_phase = NULL, pass_cursor = NULL,
        pass_error = NULL, pass_inputs_hash = NULL, pass_updated_at = now(), passed_at = now()
      WHERE plugin_id = ${input.pluginId}::uuid AND pass_digest = ${input.digest}
      RETURNING plugin_id, pass_requested_at IS NOT NULL AS "followUp"
    `)) as unknown as { followUp: boolean }[];
    if (r.length === 0) return ok({ applied: false, indexRuns: [] });
    await planModuleCounts(tx, null, input.pluginId, new Map(input.moduleCounts));
    if (input.removed.length > 0) {
      await tx.execute(sql`
        DELETE FROM plugin_feed_deliveries
        WHERE plugin_id = ${input.pluginId}::uuid AND item_kind = 'page' AND item_id = ANY(${uuidArray(input.removed)})
      `);
      // A page gone from the store loses the plugin's findings with its delivery.
      await tx.execute(sql`
        DELETE FROM plugin_feed_findings
        WHERE plugin_id = ${input.pluginId}::uuid AND page_id = ANY(${uuidArray(input.removed)})
      `);
    }
    // The Stage whose index waited for this pass takes in its writes now;
    // with one more pass asked for meanwhile (X12), at the end of that one.
    if (r[0]?.followUp) return ok({ applied: true, indexRuns: [] });
    return ok({ applied: true, indexRuns: await releaseWaitingCollections(tx, input.pluginId) });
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
      SELECT ${storeFilledSql} AS filled, page_count, module_counts FROM stage_page_store s WHERE s.id = true
    `)) as unknown as {
      filled: boolean;
      page_count: number;
      module_counts: Record<string, number>;
    }[];
    // S3 (#1876): filled by a Stage of this release's store (stage_pages),
    // and no Stage of an earlier release committed since (storeFilledSql).
    return ok({
      filled: row?.filled === true,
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
  /** #1843 review (X12) — passes in a row it asked for while the previous one ran. */
  askedInRow: z.number().int(),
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
      sql`SELECT ${storeFilledSql} AS filled, page_count FROM stage_page_store s WHERE s.id = true`,
    )) as unknown as { filled: boolean; page_count: number }[];
    // S3 (#1876), review of #1952: until a Stage of this release filled the
    // store (after an upgrade, a rollback's commits, a rebuild) no plugin
    // has read what it holds, caught up or not: the audit names it instead
    // of reading findings of an empty or older store.
    const filled = store?.filled === true;
    return ok({
      plugins: input.plugins.map((p) => {
        const s = states.get(p.pluginId);
        // A pass the plugin asked for counts from the ask: the next tick
        // starts it, and the audit waits for it already.
        const passing =
          s === undefined ||
          s.passDigest !== null ||
          s.digest === null ||
          s.passRequestedAt !== null;
        return {
          pluginId: p.pluginId,
          slug: p.slug,
          state:
            passing && s?.passError
              ? ("failed" as const)
              : !filled
                ? ("waiting_for_stage" as const)
                : passing
                  ? ("catching_up" as const)
                  : ("caught_up" as const),
          reason:
            s?.passReason ??
            (s === undefined ? "new" : s.passRequestedAt !== null ? "request" : null),
          // Asked for and not started yet: none of the next pass is done.
          done: s && s.passDigest === null && s.passRequestedAt !== null ? 0 : (s?.passDone ?? 0),
          // Asked for and not started yet: it will walk the store as it is.
          total:
            s && s.passDigest === null && s.passRequestedAt !== null
              ? Number(store?.page_count ?? 0)
              : (s?.passTotal ?? 0),
          error: s?.passError ?? null,
          passedAt: s?.passedAt ?? null,
          // Asked again before its running pass ended: the next one counts on.
          askedInRow:
            (s?.passesAskedInRow ?? 0) +
            (s && s.passDigest !== null && s.passRequestedAt !== null ? 1 : 0),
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
  // Why human-only: neither a person nor the AI asks here — a plugin asks
  // for its own pass, and RLS scopes the row to the caller's plugin id; a
  // person asks through the plugin's own tool or panel.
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
    // A draft-feed subscriber's pass too (wave 3): its next drain starts it.
    // No row yet means its first pass has not run, which delivers everything.
    await tx.execute(sql`
      UPDATE plugin_draft_feed_states SET pass_requested_at = now() WHERE plugin_id = ${ctx.pluginId}::uuid
    `);
    return ok({});
  },
});
