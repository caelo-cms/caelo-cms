// SPDX-License-Identifier: MPL-2.0

/**
 * The release projections of the plugins this image ships (their
 * `publish: { when: "release" }` tables, epic #1893), read from their
 * signed `manifest.json` files on disk (issue #635).
 *
 * The migration job runs inside the admin image but loads no plugin code;
 * it still has to publish every declared plugin projection, so a gateway
 * rolled right after the migrations finds what it reads. The manifests are
 * the image's own build artefacts (signed at image build, verified by the
 * plugin loader at boot); only the declaration is taken from them, and
 * {@link assertReleaseProjection} checks every identifier before it can
 * reach SQL. A plugin without a manifest on disk (a fresh dev checkout
 * that has not booted the admin yet) simply has no declaration; the
 * admin publishes it from the verified definition at boot.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  assertReleaseProjection,
  type ReleaseProjection,
  type ReleaseProjectionDeclarations,
} from "./public-projection.js";

const manifestDeclaration = z.object({
  slug: z.string(),
  /**
   * Epic #1893 — only what the projection needs of each table, its
   * `publish release` columns (the loader checks the rest).
   */
  tables: z
    .record(
      z.string(),
      z.object({
        direction: z.object({
          publish: z.object({ when: z.string(), columns: z.array(z.string()) }).optional(),
        }),
      }),
    )
    .optional(),
});

/** The projection a shipped manifest declares: its release tables, or null for none. */
function projectionOf(parsed: z.infer<typeof manifestDeclaration>): ReleaseProjection | null {
  const out: Record<string, string[]> = {};
  for (const [table, decl] of Object.entries(parsed.tables ?? {})) {
    const publish = decl.direction.publish;
    if (publish?.when === "release") out[table] = [...publish.columns];
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Read every `<pluginsRoot>/<dir>/manifest.json`: its projection, or `null`
 * when the shipped version declares none (so an earlier version's
 * published rows are withdrawn). A plugin without a manifest here is not
 * in the map at all, and the publisher leaves its section alone.
 */
export function readShippedReleaseProjections(pluginsRoot: string): ReleaseProjectionDeclarations {
  const out = new Map<string, ReleaseProjection | null>();
  if (!existsSync(pluginsRoot)) return out;
  for (const dir of readdirSync(pluginsRoot)) {
    const path = resolve(pluginsRoot, dir, "manifest.json");
    if (!existsSync(path)) continue;
    const parsed = manifestDeclaration.parse(JSON.parse(readFileSync(path, "utf8")));
    const projection = projectionOf(parsed);
    if (!projection) {
      out.set(parsed.slug, null);
      continue;
    }
    assertReleaseProjection(parsed.slug, projection);
    out.set(parsed.slug, projection);
  }
  return out;
}
