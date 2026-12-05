// SPDX-License-Identifier: MPL-2.0
import { joinHeldTransaction } from "@caelo-cms/query-api";
import { SQL } from "bun";

/**
 * #1843 — a test build run as the admin runs one. A build's run is a deploy
 * run of its target: a Stage's page output goes to the content feed, whose
 * bookkeeping belongs to that run (its rows reference `deploy_runs`). And
 * the build's plugin answers join a held transaction, as the generator
 * subprocess's answer channel joins each answer's (generator-subprocess.ts,
 * #1254): a test that holds the build's transaction would otherwise see
 * the feed's ops ask the pool for a second connection, which the pool
 * guard refuses (#1210).
 *
 * `run` gets the run's id; the run and what the feed kept of it are
 * deleted afterwards, so the shared test database keeps no running run.
 */
export async function withBuildRun<T>(
  adminUrl: string,
  actorId: string,
  env: "staging" | "production",
  run: (runId: string) => Promise<T>,
): Promise<T> {
  const runId = crypto.randomUUID();
  const sql = new SQL(adminUrl);
  const asSystem = (fn: (tx: Bun.SQL) => Promise<unknown>) =>
    sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await fn(tx as unknown as Bun.SQL);
    });
  try {
    await asSystem(
      (tx) => tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
                 SELECT ${runId}::uuid, t.id, ${actorId}::uuid, 'running', clock_timestamp()
                 FROM deploy_targets t WHERE t.name = ${env}`,
    );
    return await joinHeldTransaction(() => run(runId));
  } finally {
    try {
      await asSystem((tx) => tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`);
    } finally {
      await sql.end();
    }
  }
}
