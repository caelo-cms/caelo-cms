// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — where a Stage's levelling of the other staging slot runs
 * (deploy-trigger.ts `levelIdleSlot`): work after the Stage is recorded
 * that needs the admin's CPU, so a request must still be open while it runs
 * (CLAUDE.md §11.B Tier 5).
 *
 * A build carrier announces that it will wait for the tail itself
 * ({@link collectSlotTail}): its request then records the order's outcome
 * first, so the person waiting for the Stage is answered at once, and keeps
 * the CPU for the tail after ({@link awaitSlotTail}). The Live Edit chat's
 * Stage is collected by its turn ({@link collectedByTurn}): the AI gets the
 * Stage's result at once and works on beside the tail, and the turn waits
 * for the tail before it ends (chat-runner/turn-held-work.ts). Without a
 * collector the Stage's own request waits for the tail before it answers:
 * a Stage in its caller's request (its tail is a few copies), a test.
 *
 * Request-scoped: an entry lives as long as the request that collects it.
 */

const collectors = new Set<string>();
const tails = new Map<string, Promise<void>>();

/** A carried build's request will wait for run `runId`'s tail after recording its outcome. */
export function collectSlotTail(runId: string): void {
  collectors.add(runId);
}

/**
 * Start run `runId`'s tail. Returns the promise when this request must wait
 * for it now (no collector); null when the collector waits for it later.
 * Never rejects: the tail logs its own failure.
 */
export function startSlotTail(runId: string, work: () => Promise<void>): Promise<void> | null {
  const running = work().catch((e: unknown) => {
    console.error(`[deploy] ${runId}: the Stage's tail failed`, {
      error: e instanceof Error ? e.message : String(e),
    });
  });
  if (!collectors.has(runId)) return running;
  tails.set(runId, running);
  return null;
}

/** Wait for run `runId`'s tail, if it has one, and forget the collector. */
export async function awaitSlotTail(runId: string): Promise<void> {
  const running = tails.get(runId);
  tails.delete(runId);
  collectors.delete(runId);
  await running;
}

/**
 * Run the Stage `runId` with its tail collected by the chat turn that
 * `hold` hands work on to (ToolContext `holdUntilTurnEnds`): the Stage
 * answers without waiting for its tail, and the turn waits for it before
 * its request ends. Without `hold` the Stage waits for its tail itself.
 */
export async function collectedByTurn<T>(
  runId: string,
  hold: ((work: Promise<void>) => void) | undefined,
  stage: () => Promise<T>,
): Promise<T> {
  if (!hold) return stage();
  collectSlotTail(runId);
  try {
    return await stage();
  } finally {
    hold(awaitSlotTail(runId));
  }
}
