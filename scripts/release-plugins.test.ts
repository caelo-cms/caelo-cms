// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — the shipped plugins the signed release manifest names must be
 * exactly the manifests the release's images carry, or an approval the
 * Owner gives before the update would bind to a digest no image has and
 * never apply. The images sign `manifestFromDefinition` of each plugin's
 * BUILT dist (plugin-host dev-signing.ts); the release job projects the
 * source. CI builds the dists before the tests (`tsc -b`), so a missing
 * dist is a broken build, not a reason to skip.
 */

import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { releaseEntryCost } from "../packages/plugin-host/src/cost-measure/shipped.ts";
import { releaseManifestDigest } from "../packages/plugin-sandbox/src/artifact.ts";
import {
  manifestFromDefinition,
  type PluginDefinition,
  pluginManifest,
} from "../packages/plugin-sdk/src/index.ts";
import { ReleaseManifestSchema } from "../packages/shared/src/release-manifest.ts";
import { releasePluginEntry, shippedPluginDirs, shippedReleasePlugins } from "./release-plugins.ts";

const ROOT = resolve(import.meta.dir, "..");

describe("#1894 — the shipped plugins in the release manifest", async () => {
  const entries = await shippedReleasePlugins(ROOT);
  const dirs = shippedPluginDirs(ROOT);

  it("names every shipped plugin once, sorted, in a manifest that parses", () => {
    expect(entries.length).toBe(dirs.length);
    expect(entries.length).toBeGreaterThanOrEqual(5);
    expect(entries.map((e) => e.slug)).toEqual([...entries.map((e) => e.slug)].sort());
    const parsed = ReleaseManifestSchema.shape.plugins.safeParse(entries);
    expect(parsed.success).toBe(true);
  });

  for (const dir of dirs) {
    const name = basename(dir);
    it(`${name}: the digest is the one the plugin host computes from the image's manifest`, async () => {
      const distPath = resolve(dir, "dist", "index.js");
      expect(existsSync(distPath)).toBe(true);
      const built = (await import(`file://${distPath}`)) as {
        default: PluginDefinition<never>;
      };
      // What the image signs as manifest.json, read back the way the
      // loader reads it (verifyDiskPlugin: pluginManifest.parse).
      const imageManifest = JSON.parse(JSON.stringify(manifestFromDefinition(built.default)));
      const hostDigest = releaseManifestDigest(pluginManifest.parse(imageManifest));
      const entry = entries.find((e) => e.slug === built.default.slug);
      expect(entry?.manifestDigest).toBe(hostDigest);
      // The in-memory path (testPlugins, the dev host) digests the projection directly.
      expect(releaseManifestDigest(manifestFromDefinition(built.default))).toBe(hostDigest);
      // The dialog text is the manifest the digest covers.
      expect(releaseManifestDigest(entry?.manifest)).toBe(hostDigest);
    });
  }

  it("#1845: carries each content-feed plugin's measurement of exactly this release, and stops the cut without one", () => {
    const fed = entries.filter((e) => (e.manifest as { contentFeed?: unknown }).contentFeed);
    expect(fed.length).toBeGreaterThanOrEqual(4);
    for (const e of fed) {
      expect(releaseEntryCost(e)[0]).toContain("Measured before activation");
    }
    for (const e of entries.filter((x) => !fed.includes(x))) expect(e.feedCost).toBeUndefined();
    const definition = {
      slug: "fed",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: {
        rows: {
          description: "One row per page.",
          columns: { page_id: "text" },
          direction: { adminOnly: { draft: true } },
        },
      },
      requestedCapabilities: ["page_output"],
      contentFeed: {
        operation: "feed",
        subscriptions: [{ name: "pages", feed: "stage", items: "pages" }],
      },
      operations: { feed: async () => undefined },
    } as unknown as PluginDefinition<never>;
    expect(() => releasePluginEntry(definition)).toThrow(/feed-cost.json is missing/);
    expect(() =>
      releasePluginEntry(definition, {
        slug: "fed",
        version: "0.9.0",
        declarationsDigest: "0".repeat(64),
        handlers: [],
        refusal: null,
      }),
    ).toThrow(/measured another release/);
  });

  it("refuses a plugin whose manifest the host would read differently", () => {
    const definition = {
      slug: "odd",
      version: "1.0.0",
      tier: 2,
      manifestFormat: 2,
      tables: {},
      operations: {},
    } as unknown as PluginDefinition<never>;
    expect(() => releasePluginEntry(definition)).toThrow(/not tier 1/);
  });
});
