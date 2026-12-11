// SPDX-License-Identifier: MPL-2.0

/**
 * Data imports: when imported rows reach visitors (kinds with release
 * `stage`, docs/data-imports.md).
 *
 *   draft    the import is written; editors see it, no environment does.
 *   merged   the Stage that ships its chat has merged it (or, without a
 *            chat, the next build takes it); the next build stamps it.
 *   staged   a build stamped it: environments whose release pointer names
 *            that run or a later one show it.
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
 * Deploy hook (deploy.start_trigger, both environments): stamp every import
 * the build carries with the run. That is every merged import, and every
 * import made outside a chat, not stamped yet; and likewise their undos.
 * Runs in the transaction that creates the run, so the build reads exactly
 * the imports stamped here.
 *
 * Review of #1972 — a Stage also takes over every stamp a failed run kept
 * ({@link unstampImportsOfFailedRun}: an environment shows the import by
 * it). A Stage plans an import's pages only by the stamps of its own runs
 * (`stampedImportKeys`), and nothing re-stamps a stamped import, so
 * without this no Stage that does not continue the failed run would build
 * them: staging, and with its Publish live production, would keep files
 * without the import while the import reads as live. The stamp keeps its
 * time (`staged_since`), so every environment that showed the import still
 * does. Once this Stage succeeds the stamp names a run that did, and no
 * later Stage plans the pages again; if it fails too, the next Stage takes
 * the stamp over in turn. Only a Stage: an Owner's production build shows
 * the import anyway and leaves staging's files as they are.
 */
export async function stampImportsForRun(tx: TransactionRunner, runId: string): Promise<void> {
  for (const [run, since] of [
    [sql.raw("staged_run_id"), sql.raw("staged_since")],
    [sql.raw("undo_staged_run_id"), sql.raw("undo_staged_since")],
  ] as const) {
    await tx.execute(sql`
      UPDATE data_imports di
      SET ${run} = r.id, updated_at = now()
      FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
      WHERE r.id = ${runId}::uuid AND t.env = 'staging'
        AND di.release = 'stage' AND di.${since} IS NOT NULL
        AND EXISTS (SELECT 1 FROM deploy_runs f WHERE f.id = di.${run} AND f.status = 'failed')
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
 * run marked failed because its process stopped). The stamp names the run
 * whose build first shows the import; once that run failed, no build of it
 * reaches staging, and a Stage that does not continue it would never plan
 * the import's pages: nothing journals an import, so only a stamp makes a
 * Stage build them (`stampedImportKeys`). Taken back, the import is merged
 * and unstamped again, so the next run stamps it (`stampImportsForRun`),
 * whether it continues the failed build or not, and plans its pages. An
 * undo a later run stamped keeps the import's own stamp.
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
