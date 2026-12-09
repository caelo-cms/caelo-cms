// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1883 — why a running build is stopped, and how.
 *
 * Two stops let the generator end its chunk and keep what it built for the
 * next Stage (a graceful stop: a few seconds to say it is stopping, then a
 * grace to end the chunk): the request limit a carried build runs under,
 * and the operator's Stop. Every other abort ends the generator at once:
 * a lost lease means another instance may already run the next build, and
 * a carrier that is gone took the request the build ran in with it, so
 * nothing the generator would still do can be recorded.
 */

import { OperatorStoppedError } from "../ai/chat-runner/agent-runs.js";

/** A graceful stop: the request limit, or the operator's Stop. */
export type GracefulStopKind = "request-limit" | "operator";

/**
 * An abort reason that lets the build end its chunk ({@link gracefulStopOf}).
 * A signal aborts once, so what must end the build at once while it ends
 * its chunk (its carrier went away) {@link kill}s it through the reason.
 */
export class GracefulBuildStop extends Error {
  readonly #onKill: (() => void)[] = [];
  #killed = false;

  constructor(
    readonly stopKind: GracefulStopKind,
    message: string,
  ) {
    super(message);
    this.name = "GracefulBuildStop";
  }

  /** End the stopping build at once (it no longer gets its grace). */
  kill(): void {
    this.#killed = true;
    for (const f of this.#onKill.splice(0)) f();
  }

  /** Run `f` when the build is to end at once (now, when that was asked already). */
  onKill(f: () => void): void {
    if (this.#killed) f();
    else this.#onKill.push(f);
  }
}

/**
 * The graceful stop an abort reason asks for, or null: the build is ended
 * at once.
 */
export function gracefulStopOf(reason: unknown): GracefulStopKind | null {
  if (reason instanceof GracefulBuildStop) return reason.stopKind;
  if (reason instanceof OperatorStoppedError) return "operator";
  return null;
}
