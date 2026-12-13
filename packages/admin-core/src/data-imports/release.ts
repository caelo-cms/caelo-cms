// SPDX-License-Identifier: MPL-2.0

/**
 * Data imports: when imported rows reach visitors (kinds with release
 * `stage`, docs/data-imports.md).
 *
 *   draft    the import is written; editors see it, no environment does.
 *   merged   the Stage that ships its chat has merged it (or, without a
 *            chat, the next Stage takes it); the next Stage stamps it.
 *   staged   a Stage stamped it: environments whose release pointer names a
 *            run that started at or after the stamp show it.
 *
 * Two columns per stamp, which mean different things once a stamp is taken
 * over ({@link stampImportsForRun}):
 *
 *   staged_since   when the import began to show: the start of the Stage
 *                  that first stamped it. It never moves while the stamp
 *                  stays, so an environment that showed the import still
 *                  does after a takeover.
 *   staged_run_id  the Stage that builds the import's pages: the one that
 *                  stamped it, or a later one that took the stamp over (it
 *                  started after `staged_since`). A Stage plans an import's
 *                  pages by this column only (`stampedImportKeys`).
 *
 * The undo's `undo_staged_since` / `undo_staged_run_id` work the same way.
 * Migration 0950's header still describes the run as "that run's start";
 * that holds only until a takeover.
 *
 * An environment shows an import while `staged_since <= start of the run
 * its pointer names` and the undo, if any, is not stamped at or before that
 * start. A rollback moves the pointer back, which takes the imports of the
 * rolled-back release with it; nothing here needs to know about rollbacks.
 */

import { importShownSql } from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";

/**
 * Stage hook (deploy.start_trigger of a staging target): stamp every import
 * the Stage ships with its run. That is every merged import, and every
 * import made outside a chat, not stamped yet; and likewise their undos.
 * Runs in the transaction that creates the run, so the build reads exactly
 * the imports stamped here.
 *
 * Only a Stage stamps. An Owner's production build publishes what is staged
 * (#553, quality/production-gate.ts), and an import is draft state until the
 * Stage that ships it stamps it (CLAUDE.md §2): the build shows every import
 * a Stage that started before it stamped, and leaves the rest for the next
 * Stage. Before, it stamped them too: an import no Stage had staged went
 * live, and the stamp named a production run, which no Stage plans from. A
 * Stage that started while that build ran neither stamped the import nor
 * planned its pages (their live record had not moved yet), and its Publish
 * live took the import off live again.
 *
 * Review of #1972 — a Stage also takes over every stamp no Stage holds
 * alive: one a failed run kept ({@link unstampImportsOfFailedRun}: an
 * environment shows the import by it), and one a run of a target that is
 * not a staging target holds (a production build stamped it before
 * production builds stopped stamping). A stamp another staging target's
 * Stage holds stays its own: taking it would hand the stamp back and forth
 * between the targets, and each Publish live would find its own build's
 * stamp gone (the stamp names one Stage; which staging target built an
 * import's pages is not recorded per target). A Stage plans an import's pages only
 * by the stamps of its own runs (`stampedImportKeys`), and nothing
 * re-stamps a stamped import, so without this no Stage would build them:
 * staging, and with its Publish live production, would keep files without
 * the import while the import reads as live. The stamp keeps its time
 * (`staged_since`), so every environment that showed the import still
 * does. Once this Stage succeeds the stamp names a Stage that did, and no
 * later Stage plans the pages again; if it fails too, the next
 * Stage takes the stamp over in turn. A stamp a running Stage holds stays
 * its own: that Stage builds the pages ({@link importsUnbuiltIn} keeps
 * Publish live from shipping a build that missed them meanwhile).
 */
export async function stampImportsForRun(tx: TransactionRunner, runId: string): Promise<void> {
  for (const [run, since] of [
    [sql.raw("staged_run_id"), sql.raw("staged_since")],
    [sql.raw("undo_staged_run_id"), sql.raw("undo_staged_since")],
  ] as const) {
    await tx.execute(sql`
      UPDATE data_imports di
      SET ${run} = r.id, updated_at = now()
      FROM deploy_runs r
      WHERE r.id = ${runId}::uuid
        AND di.release = 'stage' AND di.${since} IS NOT NULL
        AND EXISTS (SELECT 1 FROM deploy_runs h JOIN deploy_targets ht ON ht.id = h.target_id
                    WHERE h.id = di.${run} AND (h.status = 'failed' OR ht.env <> 'staging'))
    `);
  }
  await tx.execute(sql`
    UPDATE data_imports di
    SET merged_at = COALESCE(di.merged_at, now()),
        staged_run_id = r.id, staged_since = r.started_at, updated_at = now()
    FROM deploy_runs r
    WHERE r.id = ${runId}::uuid
      AND di.release = 'stage' AND di.staged_since IS NULL AND di.undone_at IS NULL
      AND (di.merged_at IS NOT NULL OR di.chat_session_id IS NULL)
  `);
  await tx.execute(sql`
    UPDATE data_imports di
    SET undo_merged_at = COALESCE(di.undo_merged_at, now()),
        undo_staged_run_id = r.id, undo_staged_since = r.started_at, updated_at = now()
    FROM deploy_runs r
    WHERE r.id = ${runId}::uuid
      AND di.release = 'stage' AND di.undo_staged_since IS NULL AND di.undone_at IS NOT NULL
      AND di.staged_since IS NOT NULL
      AND (di.undo_merged_at IS NOT NULL OR di.undo_chat_session_id IS NULL)
  `);
}

/**
 * #1959 — a run that failed takes its stamps back (`deploy.fail_run`, and a
 * run marked failed because its process stopped). The stamp names the
 * Stage that builds the import's pages (the file header); once that run
 * failed, no build of it reaches staging, and a Stage that does not
 * continue it would never plan the import's pages: nothing journals an
 * import, so only a stamp makes a Stage build them (`stampedImportKeys`).
 * Taken back, the import is merged and unstamped again, so the next Stage
 * stamps it (`stampImportsForRun`), whether it continues the failed build
 * or not, and plans its pages. An undo a later run stamped keeps the
 * import's own stamp.
 *
 * Review of #1972 — only while no environment shows the import by that
 * stamp: an environment shows it while its release pointer names a run
 * that started at or after the stamp (the rule above, `importShownSql`),
 * so then the stamp stays. A production build that started after a Stage
 * stamped an import and froze its release still shows the import when that
 * Stage fails afterwards. A run that succeeded without moving a pointer to
 * such a run shows nothing of it: a Publish live of the Stage before (its
 * pointer names that older Stage), a rollback, a plugin-data build. A
 * stamp kept this way is taken over by the next Stage, which builds the
 * import's pages ({@link stampImportsForRun}).
 */
export async function unstampImportsOfFailedRun(
  tx: TransactionRunner,
  runId: string,
): Promise<void> {
  await tx.execute(sql`
    UPDATE data_imports di
    SET undo_staged_run_id = NULL, undo_staged_since = NULL, updated_at = now()
    WHERE di.undo_staged_run_id = ${runId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM projection_release_pointers p JOIN deploy_runs r ON r.id = p.run_id
        WHERE r.started_at >= di.undo_staged_since
      )
  `);
  await tx.execute(sql`
    UPDATE data_imports di
    SET staged_run_id = NULL, staged_since = NULL, updated_at = now()
    WHERE di.staged_run_id = ${runId}::uuid AND di.undo_staged_since IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM projection_release_pointers p JOIN deploy_runs r ON r.id = p.run_id
        WHERE r.started_at >= di.staged_since
      )
  `);
}

/** An import, or its undo, that a staged build shows but did not build. */
export interface UnbuiltImport {
  readonly id: string;
  readonly kind: string;
  readonly sourceLabel: string;
  /** True: the undo is not built (the build may still show the rows). */
  readonly undo: boolean;
  /**
   * Who holds the stamp instead: a Stage that failed, a Stage that is still
   * running or ended after this build, or a production build that stamped
   * it before production builds stopped stamping.
   */
  readonly heldBy: "failed-stage" | "later-stage" | "production-build";
}

/**
 * Review of #1972 — the imports, and undos, the staged build of `runId`
 * shows by the rule above although no Stage it keeps pages from planned
 * their pages.
 *
 * A stamp counts as built when its holder is this build, or a Stage that
 * succeeded and ended no later than this build did. Stages plan in turn: a
 * Stage takes the staging-publication lease before it reads the record it
 * plans from and gives it back in the transaction that records its end
 * (`deploy.acquire_staging_publication`, `deploy.finish_trigger`). So a
 * Stage that ended before this one ended had ended before this one planned,
 * and this one kept its pages. Which Stage started first says nothing: one
 * that started later can take the lease first (review of #1992), and a
 * Stage that took a stamp over after this build started may still have
 * ended before it planned. With several staging targets, a Stage of
 * another one counts as well: the stamp names one Stage, not one per target
 * (see {@link stampImportsForRun}).
 *
 * Otherwise this build planned none of the import's pages: Publish live of
 * it would ship them without the import (or still with an undone one)
 * while the live state reads the import as live (or undone), and when an
 * Owner's production build had shown the import, live would lose it. So
 * Publish live refuses the build until a Stage built them
 * (`deploy.start_promote`). A Stage that built every page carries them
 * anyway and is refused all the same; the next Stage builds only the
 * import's pages: it takes over a failed Stage's or a production build's
 * stamp, and plans on the record of a Stage that ended after this one.
 */
export async function importsUnbuiltIn(
  tx: TransactionRunner,
  runId: string,
): Promise<UnbuiltImport[]> {
  const builtBy = (run: SQL): SQL => sql`EXISTS (
    SELECT 1 FROM deploy_runs h JOIN deploy_targets ht ON ht.id = h.target_id
    WHERE h.id = ${run}
      AND (h.id = x.id OR (ht.env = 'staging' AND h.status = 'succeeded'
                            AND h.finished_at <= x.finished_at)))`;
  const heldBy = (run: SQL): SQL => sql`(
    SELECT CASE WHEN h.status = 'failed' THEN 'failed-stage'
                WHEN ht.env <> 'staging' THEN 'production-build'
                ELSE 'later-stage' END
    FROM deploy_runs h JOIN deploy_targets ht ON ht.id = h.target_id WHERE h.id = ${run})`;
  const rows = (await tx.execute(sql`
    WITH x AS (SELECT id, started_at, finished_at FROM deploy_runs WHERE id = ${runId}::uuid)
    SELECT di.id::text AS id, di.kind, di.source_label, false AS undo,
           ${heldBy(sql`di.staged_run_id`)} AS held_by
    FROM data_imports di CROSS JOIN x
    WHERE di.release = 'stage' AND di.staged_since <= x.started_at
      AND (di.undo_staged_since IS NULL OR di.undo_staged_since > x.started_at)
      AND NOT ${builtBy(sql`di.staged_run_id`)}
    UNION ALL
    SELECT di.id::text, di.kind, di.source_label, true,
           ${heldBy(sql`di.undo_staged_run_id`)}
    FROM data_imports di CROSS JOIN x
    WHERE di.release = 'stage' AND di.undo_staged_since <= x.started_at
      AND NOT ${builtBy(sql`di.undo_staged_run_id`)}
    ORDER BY id
  `)) as unknown as {
    id: string;
    kind: string;
    source_label: string;
    undo: boolean;
    held_by: UnbuiltImport["heldBy"];
  }[];
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    sourceLabel: r.source_label,
    undo: r.undo,
    heldBy: r.held_by,
  }));
}

/**
 * Stage hook (chat.merge_draft_to_main, chat.merge_to_main): the chats'
 * imports and undos are part of what this Stage ships.
 */
export async function mergeChatImports(
  tx: TransactionRunner,
  chatSessionIds: readonly string[],
): Promise<void> {
  if (chatSessionIds.length === 0) return;
  await tx.execute(sql`
    UPDATE data_imports SET merged_at = now(), updated_at = now()
    WHERE chat_session_id = ANY(${uuidArray(chatSessionIds)})
      AND release = 'stage' AND merged_at IS NULL AND undone_at IS NULL
  `);
  await tx.execute(sql`
    UPDATE data_imports SET undo_merged_at = now(), updated_at = now()
    WHERE undo_chat_session_id = ANY(${uuidArray(chatSessionIds)})
      AND release = 'stage' AND undo_merged_at IS NULL AND undone_at IS NOT NULL
      AND staged_since IS NOT NULL
  `);
}

/**
 * Where an import stands, as one SQL `CASE` over the row aliased `di`:
 * draft | waiting-for-build | staged | live | undo-pending | undone,
 * written for kinds with release `target` (redirects follow their own
 * drafts), and removal-pending for an undo whose removal did not finish.
 */
export function importStateSql(): SQL {
  return sql`CASE
    WHEN di.removal_pending THEN 'removal-pending'
    WHEN di.release = 'target' THEN CASE WHEN di.undone_at IS NULL THEN 'written' ELSE 'undone' END
    WHEN di.undone_at IS NOT NULL AND di.staged_since IS NULL THEN 'undone'
    WHEN di.undone_at IS NOT NULL THEN
      CASE WHEN ${importShownSql("live")} OR ${importShownSql("staging")} THEN 'undo-pending'
           ELSE 'undone' END
    WHEN ${importShownSql("live")} THEN 'live'
    WHEN ${importShownSql("staging")} THEN 'staged'
    WHEN di.staged_since IS NOT NULL OR di.merged_at IS NOT NULL THEN 'waiting-for-build'
    ELSE 'draft' END`;
}

/**
 * SQL predicate: the chat under `csAlias` has an import or an undo that
 * waits for its Stage. Open changes list such a chat, and "Stage all my
 * chats" stages it, like a chat with unstaged edits.
 */
export function chatHasPendingImportsSql(csAlias = "cs"): SQL {
  const cs = sql.raw(csAlias);
  return sql`(EXISTS (SELECT 1 FROM data_imports di
                      WHERE di.chat_session_id = ${cs}.id AND di.release = 'stage'
                        AND di.merged_at IS NULL AND di.undone_at IS NULL)
          OR EXISTS (SELECT 1 FROM data_imports di
                      WHERE di.undo_chat_session_id = ${cs}.id AND di.release = 'stage'
                        AND di.undo_merged_at IS NULL AND di.staged_since IS NOT NULL))`;
}

/** How many imports and undos wait for each chat's Stage. */
export async function pendingImportCounts(
  tx: TransactionRunner,
  chatSessionIds: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (chatSessionIds.length === 0) return out;
  const rows = (await tx.execute(sql`
    SELECT chat::text AS chat, count(*)::int AS n FROM (
      SELECT chat_session_id AS chat FROM data_imports
      WHERE chat_session_id = ANY(${uuidArray(chatSessionIds)}) AND release = 'stage'
        AND merged_at IS NULL AND undone_at IS NULL
      UNION ALL
      SELECT undo_chat_session_id FROM data_imports
      WHERE undo_chat_session_id = ANY(${uuidArray(chatSessionIds)}) AND release = 'stage'
        AND undo_merged_at IS NULL AND staged_since IS NOT NULL
    ) w GROUP BY chat
  `)) as unknown as { chat: string; n: number }[];
  for (const r of rows) out.set(r.chat, r.n);
  return out;
}
