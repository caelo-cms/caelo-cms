// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — how Caelo says that a Stage's quality check waits for a
 * content-feed plugin re-checking every page (its full pass): one wording
 * for the audit's reads, the AI's tools and Publish live's gate.
 */

/** One plugin a check waits for. */
export interface FeedWaitText {
  readonly slug: string;
  /** Why its full pass runs. */
  readonly reason: "new" | "version" | "settings" | "request" | "stage" | null;
  readonly done: number;
  readonly total: number;
}

/**
 * One clause per plugin, joined: "seo is re-checking 331 pages after its
 * activation, 120 done".
 *
 * @example describeFeedWait([{ slug: "seo", reason: "settings", done: 120, total: 331 }])
 *   // → "seo is re-checking 331 pages for its new settings, 120 done"
 */
export function describeFeedWait(waits: readonly FeedWaitText[]): string {
  return waits
    .map((w) => {
      const why =
        w.reason === "new"
          ? " after its activation"
          : w.reason === "version"
            ? " for its new version"
            : w.reason === "settings"
              ? " for its new settings"
              : w.reason === "request"
                ? " as it asked"
                : "";
      // A pass that delivers only what a Stage changed while it caught up.
      if (w.reason === "stage")
        return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"} a Stage changed while it caught up, ${w.done} done`;
      return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"}${why}, ${w.done} done`;
    })
    .join("; ");
}
