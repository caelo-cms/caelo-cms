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

/** Every shipped plugin, dependencies first (ratings requires consent-manager, site-assistant site-search). */
const EVERY_SHIPPED_PLUGIN = [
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

/**
 * #1772 load evidence (evidence branch only) — `SCALE_GATE_PLUGINS` names
 * the plugins a run activates (comma-separated slugs), for a site of a
 * production install's shape instead of every shipped plugin. The fixture
 * and the load read the same value, so both must run with it. Unset: all.
 */
function selectedPlugins(): readonly (typeof EVERY_SHIPPED_PLUGIN)[number][] {
  const raw = (process.env.SCALE_GATE_PLUGINS ?? "").trim();
  if (raw === "") return EVERY_SHIPPED_PLUGIN;
  const wanted = raw.split(",").map((s) => s.trim());
  const unknown = wanted.filter((w) => !EVERY_SHIPPED_PLUGIN.some((p) => p.slug === w));
  if (unknown.length > 0) {
    throw new Error(`SCALE_GATE_PLUGINS names no shipped plugin: ${unknown.join(", ")}`);
  }
  return EVERY_SHIPPED_PLUGIN.filter((p) => wanted.includes(p.slug));
}

/** The plugins this run activates, dependencies first. */
export const SHIPPED_PLUGINS = selectedPlugins();

/** Their slugs. */
export const SHIPPED_PLUGIN_SLUGS: readonly string[] = SHIPPED_PLUGINS.map((p) => p.slug);

/** The slugs of the plugins that declare a change consumer (#1267). */
export const CHANGE_CONSUMER_SLUGS: readonly string[] = SHIPPED_PLUGINS.filter(
  (p) => "changeConsumer" in p && p.changeConsumer !== undefined,
).map((p) => p.slug);

/** Plugins whose component the fixture places on pages (`data-caelo-plugin` placeholders). */
export const COMPONENT_PLUGIN_SLUGS: readonly string[] = SHIPPED_PLUGINS.filter(
  (p) => "component" in p && p.component !== undefined,
).map((p) => p.slug);
