// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — a caller that gives up stops the SQL it started, down to the
 * running statement.
 *
 * A plugin call (a content-feed handler, a Stage audit's whole-site call)
 * runs its reads and writes through the Query API on connections of the
 * adapter's pools. When its caller stops waiting — the request ended, the
 * Stage was stopped, the audit was superseded — the call's promise is
 * dropped, but Postgres keeps running the statement it is in, and the
 * transactions after it start anyway: on a database already short of CPU
 * (searchVIU, 2026-12-01) abandoned work is what keeps it busy.
 *
 * `withCancellation(signal, fn)` marks every transaction the adapter opens
 * for `fn` (in its async context, however deep: a plugin handle's Query API
 * call, a read scope, a step of a step-wise operation) as cancellable:
 *
 * - a transaction asked for after `signal` aborted is refused before it
 *   takes a connection ({@link OperationCancelledError});
 * - a running one carries a tag of its own in `application_name`, and the
 *   abort cancels the backend that carries it (`pg_cancel_backend`, from a
 *   connection of its own): the statement ends with `query_canceled`, the
 *   transaction rolls back, and the operation answers that it was
 *   cancelled.
 *
 * What an abort does NOT stop (#1843 review, X15): Postgres cancels only a
 * statement that runs. An abort while the transaction is idle between
 * two statements (its code awaits something else) cancels nothing: the
 * transaction's further statements run, and it commits. Only the scope's
 * later transactions are refused. A step that must not outlive its caller
 * checks `signal.aborted` between its statements itself.
 *
 * Code outside a cancellation scope runs exactly as before.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` with `signal` as its cancellation: every transaction the
 * adapter opens for it stops when `signal` aborts (see the file header). A
 * nested scope replaces the outer one for its own work; a caller that
 * needs both combines them (`AbortSignal.any`).
 */
export function withCancellation<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return signal === undefined ? fn() : scope.run(signal, fn);
}

/** The signal of the cancellation scope this call chain runs in, if any. */
export function currentCancellation(): AbortSignal | undefined {
  return scope.getStore();
}

/**
 * Thrown (and answered as a `HandlerError` by the operation) when work of
 * a cancelled caller asks for a transaction, or its statement was
 * cancelled: the caller stopped waiting, nothing of the transaction was
 * kept.
 */
export class OperationCancelledError extends Error {
  override readonly name = "OperationCancelledError";
  constructor(holder: string, reason: unknown) {
    super(
      `${holder}: cancelled — its caller stopped waiting (${describeReason(reason)}); nothing of it was kept`,
    );
  }
}

function describeReason(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string" && reason !== "") return reason;
  return "aborted";
}

/** Postgres's SQLSTATE of a statement ended by `pg_cancel_backend` (or a statement timeout). */
export const QUERY_CANCELED = "57014";
