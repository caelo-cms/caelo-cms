// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the stored verdicts of the two checks a build parses HTML for.
 *
 * Two safety checks parse with parse5 on every page of a Stage: a core value
 * holding markup in element content (#1748, `core-value-structure.ts`) and
 * how a rendered part ends (#1822, `renderedEndsInContent`). Each verdict is
 * a pure function of its input (the value and its place, or the rendered
 * HTML), and a site's rich text and module renders are the same from one
 * Stage to the next unless someone edits them. So the static generator keeps
 * the inputs each check found clean, by fingerprint (the `check_verdicts`
 * table, `apps/static-generator/src/check-verdicts.ts`), and installs them
 * here for its run: an input the store knows clean is clean without a parse.
 *
 * This is decision 4 of the epic's second plan round (#1872): the safety
 * checks run once per distinct value and template, remembered by
 * fingerprint. The store is a memo keyed by the check's whole input and by
 * the checks' own code, so by construction it cannot be stale.
 *
 * **Why this skips no check (soundness).** A stored key is the SHA-256 of
 * the check's name, {@link VERDICT_CHECKS_FINGERPRINT} and the whole input
 * the check reads, written only after the check itself found that very
 * input clean. The check reads nothing else (each call site says what it
 * reads), so the same key has the same verdict; a changed value, place or
 * render is another key and is checked. A problem is never stored, so a
 * failure is always the check's own, worked out where it is reported. The
 * fingerprint is the SHA-256 of the checks' source files (the import
 * closure of `core-value-structure.ts` and `template-verification.ts`, read
 * with Bun's import scanner) and the versions of the packages they import
 * and of every package those depend on (`verdict-store.test.ts` computes it
 * and fails until it is recorded here): a change to any of them
 * is a new fingerprint, so every old key stops matching by itself.
 *
 * The editor preview installs no store: it renders one page and checks
 * everything. Without a store every check runs, exactly as before.
 */

/** The checks whose clean verdicts are stored. */
export type VerdictCheck = "core-value-content" | "rendered-end";

/**
 * SHA-256 of the stored checks' code: every source file in the import
 * closure of `core-value-structure.ts` and `template-verification.ts`
 * (this file aside), and the versions of the packages they import and of
 * every package those depend on (`entities` under `parse5`). Part of
 * every stored key, so a change to the checks invalidates every verdict on
 * its own. `verdict-store.test.ts` computes it and fails until this value
 * is the computed one.
 */
export const VERDICT_CHECKS_FINGERPRINT =
  "bcb0f212a5e4eb0ee75d5a6af64967794813dccb7724498fd0b2594a05a13dd5";

/** Clean verdicts known before a check runs, and the place new ones go. */
export interface VerdictStore {
  /** Whether `check` found `input` clean before (the input is everything the check reads). */
  knownClean(check: VerdictCheck, input: string): boolean;
  /** `check` found `input` clean just now. */
  clean(check: VerdictCheck, input: string): void;
}

let installed: VerdictStore | null = null;
const forgets: (() => void)[] = [];

/**
 * A check's in-process memo registers how to forget itself: installing a
 * store empties it, so every input of the store's run passes through the
 * store once (a memo filled earlier, by a write's check, would answer it
 * without the store learning that the input is still in use).
 */
export function forgetOnNewStore(forget: () => void): void {
  forgets.push(forget);
}

/** Install `store` for the checks of this process (null: none, every check runs). */
export function useVerdictStore(store: VerdictStore | null): void {
  installed = store;
  for (const forget of forgets) forget();
}

/** The installed store, or null. */
export function verdictStore(): VerdictStore | null {
  return installed;
}
