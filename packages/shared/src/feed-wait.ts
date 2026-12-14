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
  /**
   * #1998 — when its pass is expected to end (ISO time, {@link expectedPassEnd});
   * null or absent while it cannot say yet.
   */
  readonly expectedEndAt?: string | null;
}

/**
 * #1998 — when a pass that has done `done` of about `total` items is
 * expected to end, at the pace it kept since `since` (the start of the
 * window over its recent progress, or its own start): the time between
 * scheduler ticks counts, so the estimate holds on a quiet install too.
 * `total` may be an upper bound (the draft feed counts rows it then skips),
 * which makes the estimate an "at the latest". Null while nothing was done
 * in the window.
 *
 * @param now - ms since the epoch: the clock `since.at` was written by
 * @example expectedPassEnd({ done: 300, total: 500, since: { at: "2026-12-13T10:00:00Z", done: 100 } },
 *   Date.parse("2026-12-13T10:10:00Z")) // → "2026-12-13T10:20:00.000Z"
 */
export function expectedPassEnd(
  pass: {
    readonly done: number;
    readonly total: number;
    readonly since: { readonly at: string | Date | null; readonly done: number };
  },
  now: number,
): string | null {
  if (pass.since.at === null) return null;
  const elapsed = now - new Date(pass.since.at).getTime();
  const gained = pass.done - pass.since.done;
  if (!(elapsed > 0) || gained <= 0) return null;
  const left = Math.max(0, pass.total - pass.done);
  return new Date(now + Math.round((elapsed * left) / gained)).toISOString();
}

/**
 * #1998 — ", expected to end in about 25 min (by 2026-12-13 14:35 UTC)":
 * when a pass is expected to end, seen from `now`; "" without an estimate.
 */
export function describeExpectedEnd(
  expectedEndAt: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!expectedEndAt) return "";
  const at = new Date(expectedEndAt);
  const ms = at.getTime() - now;
  if (Number.isNaN(ms)) return "";
  const clock = `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)} UTC`;
  // A wait read some time after it was written can name a time that has passed.
  if (ms < -60_000) return `, overdue: it was expected to end by ${clock}`;
  if (ms <= 60_000) return ", expected to end within a minute";
  const minutes = Math.round(ms / 60_000);
  const span = minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
  return `, expected to end in about ${span} (by ${clock})`;
}

/**
 * One clause per plugin, joined: "seo is re-checking 331 pages after its
 * activation, 120 done".
 *
 * @example describeFeedWait([{ slug: "seo", reason: "settings", done: 120, total: 331 }])
 *   // → "seo is re-checking 331 pages for its new settings, 120 done"
 */
export function describeFeedWait(waits: readonly FeedWaitText[], now: number = Date.now()): string {
  return waits
    .map((w) => {
      const end = describeExpectedEnd(w.expectedEndAt, now);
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
          : `${w.slug} is re-reading every draft item${why}, ${w.done} of ${w.total} done${end}`;
      // A pass that delivers only what a Stage changed while it caught up.
      if (w.reason === "stage")
        return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"} a Stage changed while it caught up, ${w.done} done`;
      const again =
        w.reason === "request" && (w.askedInRow ?? 0) >= 2
          ? ` (it asked again while each of its last ${w.askedInRow} passes ran: a plugin that keeps asking holds the check — if it does not stop, deactivate it in Settings → Plugins or update it to a version that asks only when what it judges pages by changed)`
          : "";
      return `${w.slug} is re-checking ${w.total} page${w.total === 1 ? "" : "s"}${why}, ${w.done} done${end}${again}`;
    })
    .join("; ");
}
