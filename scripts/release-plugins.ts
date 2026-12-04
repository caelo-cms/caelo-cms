// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — the shipped plugins a release names in its signed manifest
 * (`ReleaseManifestSchema.plugins`), so an install can show the Owner what
 * the release changes of each plugin and take their approval BEFORE the
 * update installs it.
 *
 * Each entry is the plugin's whole manifest as the plugin host digests it
 * (`manifestFromDefinition`, the projection the image's `manifest.json` is
 * signed from, see plugin-host dev-signing.ts) and that digest
 * (`releaseManifestDigest`). The image is built from the same commit, so a
 * plugin in it has exactly this manifest; release-plugins.test.ts checks
 * the source projection against the built dist, and that the digest
 * survives the loader's parse of `manifest.json`.
 *
 * Run by `scripts/release-manifest.ts generate` (via `runReleaseChecks`),
 * so a plugin whose manifest cannot be projected stops the release cut
 * before anything is signed.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  feedCostDigest,
  SHIPPED_FEED_COST_FILE,
} from "../packages/plugin-host/src/cost-measure/shipped.ts";
import { releaseManifestDigest } from "../packages/plugin-sandbox/src/artifact.ts";
import {
  manifestFromDefinition,
  type PluginDefinition,
  pluginManifest,
} from "../packages/plugin-sdk/src/index.ts";
import {
  type ReleasePlugin,
  ReleasePluginSchema,
} from "../packages/shared/src/release-manifest.ts";

/** Where the shipped plugins live, relative to the repository root. */
export const SHIPPED_PLUGINS_DIR = "packages/plugins";

/** The directories of the shipped plugins (each with a package.json), sorted. */
export function shippedPluginDirs(repoRoot: string): string[] {
  const root = resolve(repoRoot, SHIPPED_PLUGINS_DIR);
  return readdirSync(root)
    .map((entry) => resolve(root, entry))
    .filter((dir) => statSync(dir).isDirectory() && existsSync(resolve(dir, "package.json")))
    .sort();
}

/** The plugin's definition from its package entry (its source; Bun runs TypeScript). */
async function importDefinition(dir: string): Promise<PluginDefinition<never>> {
  const pkg = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as {
    main?: unknown;
  };
  if (typeof pkg.main !== "string") throw new Error(`${dir}/package.json names no main entry`);
  const mod = (await import(resolve(dir, pkg.main))) as { default?: PluginDefinition<never> };
  if (!mod.default) throw new Error(`${dir}/${pkg.main} has no default export`);
  return mod.default;
}

/**
 * One shipped plugin as the release names it.
 *
 * @param feedCost the plugin's `feed-cost.json` (CI's measurement of this
 *   release, #1845); undefined when its package carries none.
 * @throws Error when the manifest does not survive the loader's parse
 *   unchanged: its digest would then differ from the one the plugin host
 *   computes, and an approval given ahead would never apply. Also when a
 *   plugin with a content feed carries no measurement of exactly this
 *   release: its approval card would say "not measured".
 */
export function releasePluginEntry(
  definition: PluginDefinition<never>,
  feedCost?: unknown,
): ReleasePlugin {
  // Plain data, as `manifest.json` in the image holds it.
  const manifest = JSON.parse(JSON.stringify(manifestFromDefinition(definition))) as Record<
    string,
    unknown
  >;
  const manifestDigest = releaseManifestDigest(manifest);
  const loaded = releaseManifestDigest(pluginManifest.parse(manifest));
  if (loaded !== manifestDigest) {
    throw new Error(
      `plugin "${definition.slug}": its manifest changes when the plugin host parses it (digest ${manifestDigest} vs ${loaded}), so an approval given before the update would never apply. Fix the manifest projection (plugin-sdk manifestFromDefinition).`,
    );
  }
  if (manifest.tier !== 1) {
    throw new Error(`plugin "${definition.slug}" ships with the release but is not tier 1`);
  }
  if (definition.contentFeed) {
    const record = feedCost as { slug?: unknown; version?: unknown; declarationsDigest?: unknown };
    const declarations = feedCostDigest(manifest as never);
    if (
      record?.slug !== definition.slug ||
      record?.version !== definition.version ||
      record?.declarationsDigest !== declarations
    )
      throw new Error(
        `plugin "${definition.slug}": its ${SHIPPED_FEED_COST_FILE} is missing or measured another release, so its approval card would say "not measured" — write it with CAELO_WRITE_FEED_COST=1 bun test packages/admin-core/src/quality/__tests__/shipped-feed-cost.test.ts`,
      );
  }
  return ReleasePluginSchema.parse({
    slug: definition.slug,
    version: definition.version,
    manifestDigest,
    manifest,
    ...(definition.contentFeed ? { feedCost } : {}),
  });
}

/** The package's measurement file, parsed; undefined when it has none. */
function feedCostOf(dir: string): unknown {
  const path = resolve(dir, SHIPPED_FEED_COST_FILE);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** Every shipped plugin as the release names it, sorted by slug. */
export async function shippedReleasePlugins(repoRoot: string): Promise<ReleasePlugin[]> {
  const entries: ReleasePlugin[] = [];
  for (const dir of shippedPluginDirs(repoRoot)) {
    entries.push(releasePluginEntry(await importDefinition(dir), feedCostOf(dir)));
  }
  const slugs = entries.map((e) => e.slug);
  const duplicate = slugs.find((s, i) => slugs.indexOf(s) !== i);
  if (duplicate) throw new Error(`two shipped plugins share the slug "${duplicate}"`);
  return entries.sort((a, b) => a.slug.localeCompare(b.slug));
}
