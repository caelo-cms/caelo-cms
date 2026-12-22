// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — at most `size` tasks of one kind at once (Hosting uploads,
 * `populateFiles` calls), across every batch of one upload. Unlike `runBatched`, tasks arrive one by one while the build goes
 * on, so the limit holds over the whole upload, not per batch. A finished
 * task hands its lane to the next waiting one directly, so the limit is
 * never exceeded, not even for a moment.
 */
export class UploadLanes {
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(readonly size: number) {
    if (!Number.isInteger(size) || size < 1) {
      throw new Error(`UploadLanes: size must be a positive integer, got ${size}`);
    }
  }

  /** Run `task` once a lane is free. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running < this.size) this.#running += 1;
    else await new Promise<void>((r) => this.#waiting.push(r));
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }
}
