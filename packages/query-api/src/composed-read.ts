// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — one operation's handler inside the transaction of another:
 * the building block of a composed read.
 *
 * A loader that runs a fixed set of reads one after the other paid a
 * transaction for each (BEGIN, the identity, the projection-dirty check,
 * COMMIT: four statements before any work), about thirty per page load in
 * the editor. CLAUDE.md §11: a chain of calls belongs inside one
 * operation. A composed read operation runs the chain in its own
 * transaction and calls each operation through {@link callWithin}, which
 * makes the checks `execute()` makes before the adapter (actor scope, the
 * input schema with its defaults, the branch gate for the branches the
 * call names) and then runs the handler on the composed operation's
 * connection. The composed operation's mode governs: declared `readOnly`,
 * Postgres refuses a write of any operation it calls.
 *
 * Only for operations that run in one transaction: a read operation (its
 * reads in short transactions, plugins asked in between), a step-wise or a
 * detached operation (`transaction: "none"`) holds none to share.
 */

import type { ExecutionContext, Result } from "@caelo-cms/shared";
import { err } from "@caelo-cms/shared";
import {
  branchNotFound,
  firstInvisibleBranch,
  firstMalformedBranch,
  namedBranches,
} from "./branch-access.js";
import type { QueryError } from "./errors.js";
import {
  type AnyOperationDefinition,
  isReadOperation,
  type TransactionRunner,
} from "./operation.js";

/**
 * Run `op` for `ctx` with `input` inside `tx`, the transaction of a
 * composed operation, after the checks `execute()` makes.
 *
 * @example
 *   const sessions = await callWithin(tx, listSessionsOp, ctx, { pageId, agentChats: "exclude" });
 *   if (!sessions.ok) return err(sessions.error);
 */
export async function callWithin<I, O>(
  tx: TransactionRunner,
  op: AnyOperationDefinition<I, O>,
  ctx: ExecutionContext,
  input: unknown,
): Promise<Result<O, QueryError>> {
  // A read operation runs its reads in short transactions of its own so
  // that it can ask plugins in between, which refuse while an admin
  // transaction is held (#1212): inside a composed read it would hold one.
  if (isReadOperation(op) || op.transaction === "none" || op.stepwise !== undefined) {
    throw new Error(
      `${op.name} runs without a transaction of its own (a read operation, step-wise or detached): it cannot be called within another operation's transaction; execute it on its own`,
    );
  }
  if (!op.actorScope.includes(ctx.actorKind)) {
    return err({ kind: "ActorScopeRejected", operation: op.name, actorKind: ctx.actorKind });
  }
  // As `execute()`: a malformed branch id names no branch. Checked before
  // any statement, because the visibility check below would cast it to a
  // uuid, and the failed cast would abort the composed transaction for
  // every call after this one.
  const malformed = firstMalformedBranch(namedBranches(ctx, input));
  if (malformed !== null) return err(branchNotFound(op.name, malformed));
  const parsed = op.input.safeParse(input);
  if (!parsed.success) return err({ kind: "ValidationFailed", issues: parsed.error.issues });
  const denied = await firstInvisibleBranch(tx, namedBranches(ctx, parsed.data), ctx);
  if (denied !== null) return err(branchNotFound(op.name, denied));
  return op.handler(ctx, parsed.data, tx);
}
