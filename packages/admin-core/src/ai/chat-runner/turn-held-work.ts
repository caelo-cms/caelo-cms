// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — work a tool hands on that needs the admin's CPU after the
 * tool answered (a Stage's levelling of the other staging slot,
 * deploy/slot-tail.ts). The AI gets the tool's result at once and the turn
 * goes on beside the work; before its last event (`done`) the turn waits
 * for what is still running, so the work ends inside the turn's request
 * (CLAUDE.md §11.B Tier 5: CPU only while a request is open). A turn that
 * ends without its `done` (aborted, failed) waits for it last.
 *
 * Before `done`, not after: the editor's chat reads a turn's stream until
 * it closes, and a stream held open past `done` would overlap the
 * operator's next message. Work cut off with the request (a closed tab on
 * a request-billed admin) is work that is safe to cut off; a tool hands on
 * nothing else.
 */

/** The work handed on during one turn. */
export class TurnHeldWork {
  readonly #work: Promise<void>[] = [];

  /** Hand `work` on: the turn waits for it before its `done`. Never rejects the turn. */
  readonly hold = (work: Promise<void>): void => {
    this.#work.push(
      work.catch((e: unknown) => {
        console.error("[chat-runner] work handed on by a tool failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }),
    );
  };

  /** Wait for every piece handed on, also for pieces handed on while it waits. */
  async settled(): Promise<void> {
    while (this.#work.length > 0) await Promise.all(this.#work.splice(0));
  }

  /** A turn's `events`, its `done` held back until the work handed on is settled. */
  async *beforeDone<E extends { readonly kind: string }>(
    events: AsyncIterable<E>,
  ): AsyncIterable<E> {
    for await (const ev of events) {
      if (ev.kind === "done") await this.settled();
      yield ev;
    }
  }
}
