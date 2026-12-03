// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1881) — the render epoch's golden site.
 *
 * A Stage keeps every page its changes do not reach, also across a Caelo
 * release. That is right only while a release renders the same inputs to
 * the same bytes. `RENDER_EPOCH` (static-generator, build-record/site-key.ts)
 * is part of every Stage's site key: raising it makes the next Stage build
 * every page. This test builds a fixed site and compares a digest of its
 * files with the one recorded here for the current epoch. A change to how
 * pages are rendered changes the digest and fails here until the epoch is
 * raised with it, so no release keeps pages an older Caelo rendered
 * differently.
 *
 * What a build writes that does not come from the site (the run's id and
 * time, generated ids, dates) is replaced before the digest is taken.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { isSitemapPart, RENDER_EPOCH } from "@caelo-cms/static-generator";
import { OracleSite } from "./fixtures/incremental-oracle.js";
import { urlBlocksByLoc, wholeSitemap } from "./fixtures/sitemap.js";

/**
 * The digest of the golden site's build at each epoch. When this test fails
 * because the digest changed, raise `RENDER_EPOCH` and record the new
 * digest under the new epoch here, in the same change.
 */
const GOLDEN: Readonly<Record<number, string>> = {
  1: "d9443418e56f5bd38aff3023d81c9d0598332812194a172f78812d8cba034cd9",
};

let site: OracleSite;

beforeAll(async () => {
  resetPluginHost();
  // A fixed prefix: the slugs, and so the paths, are part of the output.
  site = await OracleSite.open("t1881-golden");
  await site.seed();
}, 180_000);

afterAll(async () => {
  await site.close();
});

/** Every file under `dir`, relative, sorted. */
async function filesOf(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(dir, p));
    }
  };
  await walk(dir);
  return out.sort();
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const DAY = /\d{4}-\d{2}-\d{2}/g;

/**
 * The build's files with what does not come from the site replaced: ids
 * by their order of first appearance, timestamps and days by a marker.
 */
async function digestOf(dir: string): Promise<string> {
  const ids = new Map<string, string>();
  const normal = (text: string) =>
    text
      .replace(UUID, (id) => {
        let n = ids.get(id);
        if (n === undefined) {
          n = `id-${ids.size}`;
          ids.set(id, n);
        }
        return n;
      })
      .replace(ISO, "<time>")
      .replace(DAY, "<day>");
  const hash = createHash("sha256");
  for (const rel of await filesOf(dir)) {
    // Where this machine keeps media and fonts, not what the site serves.
    if (rel === "_caelo-asset-references.json") continue;
    // The sitemap's parts are named by the pages' (generated) ids: it is
    // taken whole, below.
    if (rel === "sitemap.xml" || isSitemapPart(rel)) continue;
    hash.update(
      `${rel.replace(UUID, "<id>")}\u0000${normal(await readFile(join(dir, rel), "utf8"))}\u0000`,
    );
  }
  const sitemap = (await wholeSitemap(dir)) ?? "";
  hash.update(`sitemap\u0000${normal(urlBlocksByLoc(sitemap).join("\n"))}\u0000`);
  return hash.digest("hex");
}

describe("#1881 — the render epoch", () => {
  it("moves whenever the golden site's output bytes change", async () => {
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    const digest = await digestOf(staged.buildDir);
    const golden = GOLDEN[RENDER_EPOCH];
    expect({
      epoch: RENDER_EPOCH,
      digest,
      next:
        golden === digest
          ? "nothing to do"
          : `pages render differently than at render epoch ${RENDER_EPOCH}: raise RENDER_EPOCH (apps/static-generator/src/build-record/site-key.ts) and record this digest under the new epoch in GOLDEN`,
    }).toEqual({ epoch: RENDER_EPOCH, digest: golden ?? "", next: "nothing to do" });
  }, 180_000);
});
