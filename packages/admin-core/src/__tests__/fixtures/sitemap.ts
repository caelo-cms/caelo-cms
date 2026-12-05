// SPDX-License-Identifier: MPL-2.0

/**
 * #1879 — a build's sitemap as tests read it: the index (`sitemap.xml`) and
 * every part it lists, one after the other.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readWholeSitemap } from "@caelo-cms/static-generator";

/** The whole sitemap of the build in `dir`; null when it has none. */
export async function wholeSitemap(dir: string): Promise<string | null> {
  return readWholeSitemap(async (rel) => {
    try {
      return await readFile(join(dir, rel), "utf8");
    } catch {
      return null;
    }
  });
}

/** Every `<url>` block of a sitemap text, ordered by its `<loc>`. */
export function urlBlocksByLoc(xml: string): string[] {
  const blocks = [...xml.matchAll(/ {2}<url>[\s\S]*?<\/url>/g)].map((m) => m[0]);
  const loc = (b: string) => /<loc>([^<]*)<\/loc>/.exec(b)?.[1] ?? "";
  return blocks.sort((a, b) => (loc(a) < loc(b) ? -1 : loc(a) > loc(b) ? 1 : 0));
}
