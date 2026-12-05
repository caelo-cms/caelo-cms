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
  /**
   * #1843 review (X4) — `draft`: the plugin's draft feed, which keeps the
   * state its whole-site check reads up to date with the changes; absent:
   * its full pass over the staged pages.
   */
  readonly feed?: "stage" | "draft";
  /**
   * #1843 review (X12) — how many passes in a row the plugin asked for
   * while its previous one ran. From 2 on, the words say that a plugin
   * that keeps asking holds the check, and what to do.
   */
  readonly askedInRow?: number;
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
      if (w.feed === "draft")
        return w.reason === null
          ? `${w.slug} is taking in the changes made before the Stage`
          : `${w.slug} is re-reading every draft item${why}, ${w.done} of ${w.total} done`;
      // A pass that delivers only what a Stage changed while it caught up.
      if (w.reason === "stage")
        return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"} a Stage changed while it caught up, ${w.done} done`;
      const again =
        w.reason === "request" && (w.askedInRow ?? 0) >= 2
          ? ` (it asked again while each of its last ${w.askedInRow} passes ran: a plugin that keeps asking holds the check — if it does not stop, deactivate it in Settings → Plugins or update it to a version that asks only when what it judges pages by changed)`
          : "";
      return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"}${why}, ${w.done} done${again}`;
    })
    .join("; ");
}
