// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — which AI tool calls hold the change consumers' wake-ups
 * (plugin-host `withChangeConsumersHeld`), and which writes drain them at
 * once whatever holds are open.
 *
 * A held call's writes drain once, after it, so the same call costs the
 * same every time. Not held:
 * - a subagent spawn: its child turns are tool calls of their own, each
 *   held; a hold around them would delay the consumers for the whole child
 *   run;
 * - a Stage (`stage_changes`, `deploy_staging`): its build and audit run
 *   inside the call, after its merge;
 * - `retry_tool_call`: it runs the kept call again under that tool's own
 *   rule (a kept `stage_changes` call is a Stage).
 *
 * The holds are per process, so a write whose consumer-derived state must
 * be current at once drains itself, ignoring every hold on the instance
 * (`drainChangeConsumersNow`): the Stage after its merge
 * (stage/stage-chats.ts: its audit reads international-site's staleness
 * marks), and the main-line writes of {@link drainsAfterCommit}.
 */

import { drainChangeConsumersNow, withChangeConsumersHeld } from "@caelo-cms/plugin-host";
import { observeCommittedOperations } from "@caelo-cms/query-api";

const UNHELD_TOOLS: ReadonlySet<string> = new Set([
  "spawn_subagent",
  "spawn_subagents",
  "stage_changes",
  "deploy_staging",
  "retry_tool_call",
]);

/** Whether a call of `toolName` holds the wake-ups ({@link runToolCallHeld}). */
export function holdsChangeConsumers(toolName: string): boolean {
  return !UNHELD_TOOLS.has(toolName);
}

/**
 * Run the call of tool `toolName` with the wake-ups held, unless it is one
 * that must not hold them (above). `onEndDrain` gets the drain the end of
 * the last open hold starts (plugin-host `withChangeConsumersHeld`).
 */
export function runToolCallHeld<T>(
  toolName: string,
  work: () => Promise<T>,
  onEndDrain?: (drained: Promise<void>) => void,
): Promise<T> {
  return holdsChangeConsumers(toolName) ? withChangeConsumersHeld(work, onEndDrain) : work();
}

/**
 * The operations that write the main line outside a chat's draft and whose
 * commit drains the consumers at once: Publish live and the production
 * builds, a rollback, the reverts, Go live now, and every approved write
 * (`<domain>.execute_proposal`, which an AI call runs inside its held
 * tool call once the operator approved it).
 */
const MAIN_LINE_WRITES: ReadonlySet<string> = new Set([
  "deploy.promote",
  "deploy.rollback",
  "quality_audits.publish_anyway",
  "snapshots.revert_site",
  "snapshots.revert_page",
  "snapshots.revert_module",
  "snapshots.revert_template",
  "links.revert_migration",
  "redirects.go_live_now",
  "redirects.execute_go_live",
]);

/** Whether the commit of `operationName` drains the consumers whatever holds are open. */
export function drainsAfterCommit(operationName: string): boolean {
  return MAIN_LINE_WRITES.has(operationName) || operationName.endsWith(".execute_proposal");
}

/**
 * Drain the change consumers after every commit of {@link drainsAfterCommit}
 * in this process, whatever holds are open. The drain starts inside the
 * committing request and is not awaited by it: as a NOTIFY's drain, it
 * never changes the operation's result.
 *
 * @returns the unsubscribe function
 */
export function drainAfterMainLineWrites(): () => void {
  return observeCommittedOperations((operationName) => {
    if (!drainsAfterCommit(operationName)) return;
    drainChangeConsumersNow().catch((thrown: unknown) =>
      console.error(`[plugin-host] the drain after ${operationName} failed`, thrown),
    );
  });
}
