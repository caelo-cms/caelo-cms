// SPDX-License-Identifier: MPL-2.0

/**
 * Settings → Plugins → Installations, one entry per plugin (#2047).
 *
 * `plugins.list_installations` answers one row per submitted version. The
 * Owner thinks in plugins: what runs, what waits for a decision, what came
 * before. So the page groups the rows by plugin:
 *
 * - **current**: the version that runs (`active`), the approved one whose
 *   activation did not complete (`approved`), or, when neither exists, the
 *   installed version a revoke retired and switched off (`installed`), which
 *   the Owner approves again to start it;
 * - **starting**: an approved update whose activation did not complete while
 *   another version keeps running. It keeps its retry and revoke: it was
 *   approved, never replaced;
 * - **waiting**: the newest version waiting for review (`pending`), if it was
 *   submitted after the current and the starting one. A pending version
 *   submitted before a version that was approved since stays `pending` in
 *   the database (approval retires only `active` and `approved` rows), but
 *   it is no update: offering it would offer a step back as one;
 * - **history**: everything else, newest first, each with a word for what
 *   became of it.
 */

/** The fields of an installation row the grouping reads. */
export interface InstallationRowLike {
  readonly id: string;
  readonly pluginId: string;
  readonly slug: string;
  readonly status: string;
  readonly submittedAt: string;
  /** The plugin's installed artifact (plugins.list_installations). */
  readonly installed: boolean;
}

/** What became of a version in the history. */
export type HistoryNote = "replaced" | "superseded";

/** One plugin with its versions. */
export interface PluginInstallations<R extends InstallationRowLike> {
  readonly pluginId: string;
  readonly slug: string;
  readonly current: R | null;
  readonly starting: R | null;
  readonly waiting: R | null;
  readonly history: readonly { readonly row: R; readonly note: HistoryNote }[];
}

const newestFirst = (a: InstallationRowLike, b: InstallationRowLike) =>
  a.submittedAt < b.submittedAt ? 1 : a.submittedAt > b.submittedAt ? -1 : 0;

/**
 * Group installation rows by plugin. Plugins with a version waiting for
 * review come first (newest submission first), then the others by slug.
 */
export function groupInstallations<R extends InstallationRowLike>(
  rows: readonly R[],
): PluginInstallations<R>[] {
  const byPlugin = new Map<string, R[]>();
  for (const row of rows) {
    const list = byPlugin.get(row.pluginId);
    if (list) list.push(row);
    else byPlugin.set(row.pluginId, [row]);
  }
  const entries = [...byPlugin.values()].map((versions) => {
    const sorted = [...versions].sort(newestFirst);
    const current =
      sorted.find((r) => r.status === "active") ??
      sorted.find((r) => r.status === "approved") ??
      sorted.find((r) => r.status === "retired" && r.installed) ??
      null;
    const starting =
      current?.status === "active" ? (sorted.find((r) => r.status === "approved") ?? null) : null;
    const after = [current, starting].reduce(
      (latest, r) => (r && r.submittedAt > latest ? r.submittedAt : latest),
      "",
    );
    const waiting = sorted.find((r) => r.status === "pending" && r.submittedAt > after) ?? null;
    const history = sorted
      .filter((r) => r !== current && r !== starting && r !== waiting)
      .map((row) => ({
        row,
        note: (row.status === "pending" ? "superseded" : "replaced") as HistoryNote,
      }));
    const first = sorted[0] as R;
    return { pluginId: first.pluginId, slug: first.slug, current, starting, waiting, history };
  });
  return entries.sort((a, b) => {
    if (a.waiting && b.waiting) return newestFirst(a.waiting, b.waiting);
    if (a.waiting) return -1;
    if (b.waiting) return 1;
    return a.slug.localeCompare(b.slug);
  });
}

/** The version a manifest names, or "?" when it names none. */
export function versionOf(manifest: unknown): string {
  const version = (manifest as { version?: unknown } | null)?.version;
  return typeof version === "string" ? version : "?";
}

/** A date for the page: `2026-12-17 14:05 UTC`. */
export function shortUtc(iso: string | null): string | null {
  if (iso === null) return null;
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
