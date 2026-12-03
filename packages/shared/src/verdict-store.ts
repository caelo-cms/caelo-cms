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
 * **Why this skips no check (soundness).** A stored key is the SHA-256 of
 * the check's name, {@link VERDICT_CHECKS_VERSION} and the whole input the
 * check reads, written only after the check itself found that very input
 * clean. The check reads nothing else (each call site says what it reads),
 * so the same key has the same verdict; a changed value, place or render is
 * another key and is checked. A problem is never stored, so a failure is
 * always the check's own, worked out where it is reported. When the checks
 * change, the version changes (`verdict-store.test.ts` pins the sources and
 * the parsers they run on), and every old key stops matching.
 *
 * The editor preview installs no store: it renders one page and checks
 * everything. Without a store every check runs, exactly as before.
 */

/** The checks whose clean verdicts are stored. */
export type VerdictCheck = "core-value-content" | "rendered-end";

/**
 * The version of the stored checks' rules. Bump it with any change to what
 * either check decides; `verdict-store.test.ts` fails until it is bumped
 * and the pin there updated.
 */
export const VERDICT_CHECKS_VERSION = 1;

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
