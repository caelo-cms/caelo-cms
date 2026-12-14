// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1390 — every plugin shipped in `packages/plugins/`, in the order
 * the fixture activates them (a plugin after the ones it `requiresPlugins`).
 * The gate runs with all of them active: their change consumers, workers
 * and render hooks add load, and a plugin left out adds load the gate
 * cannot see. `scripts/scale-gate-workflow.test.ts` fails when a directory under
 * `packages/plugins/` is missing here.
 */

import authPlugin from "@caelo-cms/plugin-auth";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import formsPlugin from "@caelo-cms/plugin-forms";
import intlPlugin from "@caelo-cms/plugin-international-site";
import newsletterPlugin from "@caelo-cms/plugin-newsletter";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import seoPlugin from "@caelo-cms/plugin-seo";
import siteAssistantPlugin from "@caelo-cms/plugin-site-assistant";
import siteSearchPlugin from "@caelo-cms/plugin-site-search";

/** The shipped plugins, dependencies first (ratings requires consent-manager, site-assistant site-search). */
export const SHIPPED_PLUGINS = [
  intlPlugin,
  consentPlugin,
  authPlugin,
  commentsPlugin,
  formsPlugin,
  newsletterPlugin,
  ratingsPlugin,
  seoPlugin,
  siteSearchPlugin,
  // Requires site-search: after it.
  siteAssistantPlugin,
] as const;

/** Their slugs. */
export const SHIPPED_PLUGIN_SLUGS: readonly string[] = SHIPPED_PLUGINS.map((p) => p.slug);

/**
 * The slugs of the plugins that follow the change journal: a subscription to
 * the content feed's draft (#1843: its consumer `feed:<plugin id>`).
 */
export const CHANGE_CONSUMER_SLUGS: readonly string[] = SHIPPED_PLUGINS.filter(
  (p) =>
    "contentFeed" in p &&
    (p.contentFeed?.subscriptions ?? []).some((s: { feed: string }) => s.feed === "draft"),
).map((p) => p.slug);

/** Plugins whose component the fixture places on pages (`data-caelo-plugin` placeholders). */
export const COMPONENT_PLUGIN_SLUGS: readonly string[] = SHIPPED_PLUGINS.filter(
  (p) => "component" in p && p.component !== undefined,
).map((p) => p.slug);

/** A shipped plugin's definition. */
export type ShippedPlugin = (typeof SHIPPED_PLUGINS)[number];

/**
 * Epic #1872 — the plugins a measurement runs with: `all` (every shipped
 * plugin, the default), `none` (the core alone), or a comma list of slugs.
 * Returned in {@link SHIPPED_PLUGINS} order, so each comes after the ones
 * it requires. Throws on an unknown slug and on a plugin listed without
 * one it requires: a measurement never activates more than it names.
 */
export function selectPlugins(spec: string): readonly ShippedPlugin[] {
  const s = spec.trim();
  if (s === "all") return SHIPPED_PLUGINS;
  if (s === "none") return [];
  const wanted = new Set(
    s
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x !== ""),
  );
  if (wanted.size === 0) throw new Error('--plugins: name "all", "none" or a comma list of slugs');
  for (const slug of wanted) {
    if (!SHIPPED_PLUGIN_SLUGS.includes(slug)) {
      throw new Error(
        `--plugins: "${slug}" is no shipped plugin (shipped: ${SHIPPED_PLUGIN_SLUGS.join(", ")})`,
      );
    }
  }
  const chosen = SHIPPED_PLUGINS.filter((p) => wanted.has(p.slug));
  for (const p of chosen) {
    const required: readonly string[] =
      "requiresPlugins" in p
        ? ((p as { requiresPlugins?: readonly string[] }).requiresPlugins ?? [])
        : [];
    for (const r of required) {
      if (!wanted.has(r)) throw new Error(`--plugins: "${p.slug}" requires "${r}"; list it too`);
    }
  }
  return chosen;
}

/** A draft plugin-row table of the searchVIU history shape, named by its plugin. */
export interface DraftPluginTable {
  readonly slug: string;
  readonly schema: string;
  readonly table: string;
  readonly rows: number;
  readonly share: number;
}

/**
 * The history shape's plugin tables for the plugins a measurement runs
 * with: their shares scaled back to 100, so the active ones keep their
 * ratio. Empty when none of them is active.
 */
export function draftPluginTables(
  tables: readonly DraftPluginTable[],
  pluginIdOf: (slug: string) => string,
): Array<{ pluginId: string; schema: string; table: string; rows: number; share: number }> {
  const total = tables.reduce((sum, t) => sum + t.share, 0);
  let given = 0;
  return tables.map((t, i) => {
    const share = i === tables.length - 1 ? 100 - given : Math.round((t.share * 100) / total);
    given += share;
    return { pluginId: pluginIdOf(t.slug), schema: t.schema, table: t.table, rows: t.rows, share };
  });
}
