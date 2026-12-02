// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — which AI tool calls hold the change consumers' wake-ups
 * (plugin-host `withChangeConsumersHeld`): a call's writes then drain once,
 * after it, so the same call costs the same every time.
 *
 * Not held:
 * - a subagent spawn: its child turns are tool calls of their own, each
 *   held; a hold around them would delay the consumers for the whole child
 *   run;
 * - a Stage (`stage_changes`, `deploy_staging`): the merge's changes reach
 *   main, and the Stage's own audit reads what the main-line consumers
 *   derive from them (international-site's staleness marks), while the
 *   call is still running.
 */

import { withChangeConsumersHeld } from "@caelo-cms/plugin-host";

const UNHELD_TOOLS: ReadonlySet<string> = new Set([
  "spawn_subagent",
  "spawn_subagents",
  "stage_changes",
  "deploy_staging",
]);

/**
 * Run the call of tool `toolName` with the wake-ups held, unless it is one
 * that must not hold them (above).
 */
export function runToolCallHeld<T>(toolName: string, work: () => Promise<T>): Promise<T> {
  return UNHELD_TOOLS.has(toolName) ? work() : withChangeConsumersHeld(work);
}
