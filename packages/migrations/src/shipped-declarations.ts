// SPDX-License-Identifier: MPL-2.0

/**
 * The `visitorProjection` declarations of the plugins this image ships
 * (format 2: their `publish release` tables, epic #1893),
 * read from their signed `manifest.json` files on disk (issue #635).
 *
 * The migration job runs inside the admin image but loads no plugin code;
 * it still has to publish every declared plugin projection, so a gateway
 * rolled right after the migrations finds what it reads. The manifests are
 * the image's own build artefacts (signed at image build, verified by the
 * plugin loader at boot); only the declaration is taken from them, and
 * {@link assertVisitorProjection} checks every identifier before it can
 * reach SQL. A plugin without a manifest on disk (a fresh dev checkout
 * that has not booted the admin yet) simply has no declaration; the
 * admin publishes it from the verified definition at boot.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  assertVisitorProjection,
  type VisitorProjection,
  type VisitorProjectionDeclarations,
} from "./public-projection.js";

const manifestDeclaration = z.object({
  slug: z.string(),
  manifestFormat: z.number().int().optional(),
  visitorProjection: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * Epic #1893 — format 2: only what the projection needs of each table,
   * its `publish release` columns (the loader checks the rest).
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

/** The projection a shipped manifest declares: format 2's release tables, else `visitorProjection`. */
function projectionOf(parsed: z.infer<typeof manifestDeclaration>): VisitorProjection | null {
  if (parsed.manifestFormat === 2) {
    const out: Record<string, string[]> = {};
    for (const [table, decl] of Object.entries(parsed.tables ?? {})) {
      const publish = decl.direction.publish;
      if (publish?.when === "release") out[table] = [...publish.columns];
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  return parsed.visitorProjection ?? null;
}

/**
 * Read every `<pluginsRoot>/<dir>/manifest.json`: its projection, or `null`
 * when the shipped version declares none (so an earlier version's
 * published rows are withdrawn). A plugin without a manifest here is not
 * in the map at all, and the publisher leaves its section alone.
 */
export function readShippedVisitorProjections(pluginsRoot: string): VisitorProjectionDeclarations {
  const out = new Map<string, VisitorProjection | null>();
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
    assertVisitorProjection(parsed.slug, projection);
    out.set(parsed.slug, projection);
  }
  return out;
}
