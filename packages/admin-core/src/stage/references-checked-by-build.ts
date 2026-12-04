// SPDX-License-Identifier: MPL-2.0

/**
 * #1873 — a Stage checks the site's stored references once, where its
 * build starts.
 *
 * `deploy.start_trigger` checks the references of the main line on every
 * build (`buildReferenceGate`). The Stage flow merges its chats right
 * before that build, and the merge ran the same full-site check on exactly
 * the state the build then checks again: a Stage read every content
 * instance of the site twice, and the merge's check was most of its time
 * (it only warns about content; the Stage reports the build's warnings).
 *
 * The merge ops keep their check, because it can also refuse a merge: when
 * the check cannot run at all (no default deploy target), it rolls the
 * replay back. Only the Stage flow, which builds right after and refuses
 * there in the same case, merges without it: it runs its merges inside
 * {@link mergeWithReferencesLeftToBuild}. Carried in an AsyncLocalStorage
 * rather than as an op input, so no caller of the ops can switch the check
 * off; only code in this process that runs a Stage can.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const leftToBuild = new AsyncLocalStorage<true>();

/**
 * Run the Stage flow's merge `fn`: the merge leaves the reference check to
 * the build that follows it (`deploy.start_trigger`). Only the Stage flow
 * calls this, and only around a merge it builds right after.
 */
export function mergeWithReferencesLeftToBuild<T>(fn: () => Promise<T>): Promise<T> {
  return leftToBuild.run(true, fn);
}

/** Whether the merge running in this async chain leaves the reference check to its build. */
export function referencesLeftToBuild(): boolean {
  return leftToBuild.getStore() === true;
}
