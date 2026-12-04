// SPDX-License-Identifier: MPL-2.0

/**
 * #1843, #1845 — manifest fields Caelo removed that an installed plugin's
 * approved release may still declare: `changeConsumer` and
 * `pageOutputObserver` (an installed plugin could declare them since #1729,
 * with the `change_journal` and `page_output` grants) and
 * `auditFindingsOperation`. The SDK refuses all three, so a new submission
 * or a new version that names one is refused when it is staged, with the
 * next step.
 *
 * An update must not stop a plugin that runs (the coordinating session's
 * decision on #1845, for the maintainer to confirm; the host never switches
 * a plugin off, #1008). An approved release that still names one of them
 * loads without it: everything else of it runs, its visitor operations on
 * the gateway included. The admin records a plugin error that names what
 * does not run and the next step, which plugin health (`get_plugin`,
 * Settings → Plugins) and the editor's preview banner show, and Publish
 * live refuses while the running release declares them (admin-core
 * `deploy/plugin-problems.ts`): the site would go live without the
 * plugin's audit checks or the rows it derives from site changes. A version
 * on the content feed, approved by the Owner, clears it.
 *
 * #1737 stopped an installed plugin whose release declares a static render
 * instead: that declaration renders the page, so running without it would
 * ship pages without the plugin's output. These two add nothing to a page.
 */

/** A field #1843 removed from the plugin manifest. */
export type RemovedDeclaration = "auditFindingsOperation" | "changeConsumer" | "pageOutputObserver";

/** Each removed field, and what of the plugin does not run without it. */
const REMOVED: Readonly<Record<RemovedDeclaration, string>> = {
  auditFindingsOperation: "its Stage-audit page checks (auditFindingsOperation)",
  changeConsumer:
    "its change consumer (changeConsumer), so the rows it derives from site changes are not kept current",
  pageOutputObserver:
    "its page-output observer (pageOutputObserver), so the rows or search entries it derives from the staged pages are not kept current",
};

/** The removed fields `manifest` declares, in name order. */
export function removedDeclarationsOf(manifest: unknown): RemovedDeclaration[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return [];
  return (Object.keys(REMOVED) as RemovedDeclaration[]).filter(
    (field) => (manifest as Record<string, unknown>)[field] !== undefined,
  );
}

/**
 * An approved artifact's manifest without the removed fields, for the
 * parse that loads it. The artifact digest is always taken of the stored
 * manifest, never of this.
 */
export function withoutRemovedDeclarations(manifest: unknown): unknown {
  const removed = removedDeclarationsOf(manifest);
  if (removed.length === 0) return manifest;
  const rest = { ...(manifest as Record<string, unknown>) };
  for (const field of removed) delete rest[field];
  return rest;
}

/**
 * What a plugin that runs without `removed` lacks, and the next step: the
 * text of its plugin error, its health and the Publish live refusal.
 */
export function runsWithoutReason(removed: readonly RemovedDeclaration[]): string {
  const fields = removed.join(" and ");
  const lacks = removed.map((field) => REMOVED[field]).join(" and ");
  const steps = [
    ...(removed.includes("changeConsumer")
      ? ['draft subscriptions in contentFeed (feed: "draft") in place of changeConsumer']
      : []),
    ...(removed.includes("auditFindingsOperation")
      ? [
          'page findings from a stage subscription with details ["audit"], and checks across pages in siteAuditOperation, in place of auditFindingsOperation',
        ]
      : []),
    ...(removed.includes("pageOutputObserver")
      ? [
          'a stage subscription to the pages (feed: "stage", details: ["output"]) in place of pageOutputObserver',
        ]
      : []),
  ];
  // What it renders from rows those kept current (its page output, its
  // baked data) shows them as they were when they stopped.
  const stale =
    removed.includes("changeConsumer") || removed.includes("pageOutputObserver")
      ? "What it shows from those rows (its page output, its baked data) stays as it was until then. "
      : "";
  return (
    `its approved release declares ${fields}, which Caelo removed (#1843), so it runs without ${lacks}. ${stale}` +
    `Ship a version on the content feed (${steps.join("; ")}) with submit_plugin, and the Owner approves it. ` +
    "Until then Publish live refuses; deactivating the plugin (Settings → Plugins) lifts that."
  );
}

/**
 * The plugin error a load records for a release that declares removed
 * fields: the plugin's state, never a Caelo defect for the bug intake.
 */
export class RemovedDeclarationsError extends Error {
  constructor(removed: readonly RemovedDeclaration[]) {
    super(`Runs without removed declarations: ${runsWithoutReason(removed)}`);
    this.name = "RemovedDeclarationsError";
  }
}

/** Per plugin this instance loaded without removed fields, the fields. */
const runningWithout = new Map<string, readonly RemovedDeclaration[]>();

/** Records what `slug`'s loaded release runs without (nothing: it runs in full). */
export function noteRunsWithout(slug: string, removed: readonly RemovedDeclaration[]): void {
  if (removed.length === 0) runningWithout.delete(slug);
  else runningWithout.set(slug, [...removed]);
}

/** One plugin this instance runs without fields its release declares. */
export interface PluginRunningWithout {
  readonly slug: string;
  readonly removed: readonly RemovedDeclaration[];
  readonly reason: string;
}

/** The plugins this instance runs without removed fields of their release, by slug. */
export function pluginsRunningWithout(): ReadonlyArray<PluginRunningWithout> {
  return [...runningWithout.entries()]
    .map(([slug, removed]) => ({ slug, removed, reason: runsWithoutReason(removed) }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Forgets every note (the plugin host's reset). */
export function resetRunsWithout(): void {
  runningWithout.clear();
}
