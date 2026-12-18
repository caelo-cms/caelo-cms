// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the build orders this process is carrying, and a wake-up for
 * the requests that wait on them here.
 *
 * A request that asked for a carried build looks at its order in the
 * database until the outcome is there (carry.ts `waitForOrder`), at most a
 * second apart: the 0.12.38-rc.1 cloud test measured 2 to 6 s between a
 * build's end and its caller's answer with looks 5 s apart. Every look is a
 * transaction, and a build of minutes would make a request's database work
 * grow with the build's length. Where the order's carrier request runs in
 * this process (a self-hosted admin always, a Google Cloud admin when the
 * carrier's report reached the instance that waits), the outcome is
 * recorded here: its run wakes the waiting requests at once
 * ({@link endCarrying}), and they look at the order only every few seconds
 * meanwhile, for what else can end it (the backstop's give-up). Elsewhere
 * nothing here knows the order, and the waiter looks every second.
 *
 * Process-local and lost with the process: a wake-up only shortens a wait
 * the database read ends anyway.
 */

/** The orders whose build runs in this process now. */
const carrying = new Set<string>();
/** The wake-ups of the requests that wait on an order here. */
const waiting = new Map<string, Set<() => void>>();

/** Order `id`'s build runs in this process from now on (its claim succeeded here). */
export function startCarrying(id: string): void {
  carrying.add(id);
}

/** Whether order `id`'s build runs in this process. */
export function carryingHere(id: string): boolean {
  return carrying.has(id);
}

/**
 * Order `id`'s build ended here and its outcome is recorded (or could not
 * be): wake every request that waits on it, which reads it now.
 */
export function endCarrying(id: string): void {
  carrying.delete(id);
  const wakes = waiting.get(id);
  waiting.delete(id);
  for (const wake of wakes ?? []) wake();
}

/**
 * Wait up to `ms` for order `id`: ends early when its build ends in this
 * process ({@link endCarrying}) or `signal` aborts.
 */
export function waitForCarriedEnd(id: string, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((done) => {
    const wakes = waiting.get(id) ?? new Set<() => void>();
    waiting.set(id, wakes);
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      wakes.delete(finish);
      if (wakes.size === 0 && waiting.get(id) === wakes) waiting.delete(id);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    wakes.add(finish);
  });
}
