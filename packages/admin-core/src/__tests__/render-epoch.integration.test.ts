// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1881) — the render epoch's golden site.
 *
 * A Stage keeps every page its changes do not reach, also across a Caelo
 * release. That is right only while a release renders the same inputs to
 * the same bytes. `RENDER_EPOCH` (static-generator, build-record/site-key.ts)
 * is part of every Stage's site key: raising it makes the next Stage build
 * every page. This test builds a fixed site and compares each file's digest
 * with the one recorded for the current epoch (`render-epoch-golden.json`).
 * A change to how pages are rendered changes a digest and fails here until
 * the epoch is raised with it, so no release keeps pages an older Caelo
 * rendered differently.
 *
 * What a build writes that does not come from the site (the run's id and
 * time, generated ids, dates) is replaced before the digests are taken.
 * The site has its own theme, so what other test files leave in the shared
 * seeded theme does not reach it. `CAELO_RENDER_EPOCH_RECORD=1` writes the
 * golden file anew (after raising the epoch); a failure prints the changed
 * files as they render now.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { isSitemapPart, RENDER_EPOCH } from "@caelo-cms/static-generator";
import { OracleSite } from "./fixtures/incremental-oracle.js";
import { urlBlocksByLoc, wholeSitemap } from "./fixtures/sitemap.js";

const GOLDEN_FILE = join(import.meta.dir, "fixtures", "render-epoch-golden.json");

/** The golden site's file digests at one epoch. */
interface Golden {
  readonly epoch: number;
  readonly files: Readonly<Record<string, string>>;
}

/**
 * The golden site's own theme: the active theme renders into every page,
 * and the seeded one is shared with every other test file.
 */
const GOLDEN_THEME = {
  color: {
    background: { $type: "color", $value: "#ffffff" },
    foreground: { $type: "color", $value: "#0a0a0a" },
    primary: { $type: "color", $value: "#171717" },
  },
  typography: {
    body: {
      $type: "typography",
      $value: {
        fontSize: "1rem",
        fontFamily: "system-ui, sans-serif",
        fontWeight: 400,
        lineHeight: 1.5,
      },
    },
  },
};

let site: OracleSite;
let activeTheme: string | null = null;

beforeAll(async () => {
  resetPluginHost();
  // A fixed prefix: the slugs, and so the paths, are part of the output.
  site = await OracleSite.open("t1881-golden");
  await site.sql(async (tx) => {
    const active = (await tx`SELECT id::text AS id FROM themes WHERE is_active`) as {
      id: string;
    }[];
    activeTheme = active[0]?.id ?? null;
    await tx`DELETE FROM themes WHERE slug = 't1881-golden-theme'`;
    await tx`UPDATE themes SET is_active = false WHERE is_active`;
    await tx`
      INSERT INTO themes (slug, display_name, is_active, tokens)
      VALUES ('t1881-golden-theme', 'Golden site', true, ${JSON.stringify(GOLDEN_THEME)}::text::jsonb)`;
  });
  await site.seed();
}, 180_000);

afterAll(async () => {
  await site.sql(async (tx) => {
    await tx`DELETE FROM themes WHERE slug = 't1881-golden-theme'`;
    if (activeTheme) await tx`UPDATE themes SET is_active = true WHERE id = ${activeTheme}::uuid`;
  });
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
const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December";
const HUMAN_DATE = new RegExp(
  `(?:\\d{1,2}\\.? (?:${MONTHS}) \\d{4}|(?:${MONTHS}) \\d{1,2}, \\d{4})`,
  "g",
);

/**
 * The build's files as the golden site compares them, with what does not
 * come from the site replaced: ids by their order of first appearance,
 * timestamps and dates by a marker. The sitemap's parts are named by the
 * pages' generated ids, so the sitemap is one entry, its URLs by address.
 */
async function goldenFiles(dir: string): Promise<Map<string, string>> {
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
      .replace(DAY, "<day>")
      .replace(HUMAN_DATE, "<date>");
  const out = new Map<string, string>();
  const files = await filesOf(dir);
  // The IndexNow key is the install's own (its file is named by it).
  const key = files.find((f) => /^[0-9a-f]{32}\.txt$/.test(f))?.slice(0, 32);
  const unkeyed = (text: string) => (key ? text.replaceAll(key, "<indexnow-key>") : text);
  // Ids are numbered in the order of the names as compared, so the key's
  // own place among the files does not renumber them.
  const named = files
    .map((rel) => [unkeyed(rel.replace(UUID, "<id>")), rel] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, rel] of named) {
    // Where this machine keeps media and fonts, not what the site serves.
    if (rel === "_caelo-asset-references.json") continue;
    if (rel === "sitemap.xml" || isSitemapPart(rel)) continue;
    const text = unkeyed(normal(await readFile(join(dir, rel), "utf8")));
    // The content types are listed by path, and the key file's path is the
    // install's key: listed again in the order of the compared names.
    out.set(
      name,
      rel === "_content-types.json"
        ? JSON.stringify(
            Object.fromEntries(
              Object.entries(JSON.parse(text) as Record<string, string>).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            ),
          )
        : text,
    );
  }
  out.set("<sitemap>", normal(urlBlocksByLoc((await wholeSitemap(dir)) ?? "").join("\n")));
  return out;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

describe("#1881 — the render epoch", () => {
  it("moves whenever the golden site's output bytes change", async () => {
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    const files = await goldenFiles(staged.buildDir);
    const now = Object.fromEntries([...files].map(([name, text]) => [name, digest(text)]));
    if (process.env.CAELO_RENDER_EPOCH_RECORD === "1") {
      await writeFile(
        GOLDEN_FILE,
        `${JSON.stringify({ epoch: RENDER_EPOCH, files: now } satisfies Golden, null, 2)}\n`,
      );
    }
    const golden = JSON.parse(await readFile(GOLDEN_FILE, "utf8")) as Golden;
    const changed = Object.keys({ ...golden.files, ...now })
      .filter((name) => golden.files[name] !== now[name])
      .sort();
    // The files as they render now, so a failure shows what moved.
    const shown = changed
      .slice(0, 4)
      .map((name) => `--- ${name}\n${(files.get(name) ?? "(gone)").slice(0, 3000)}`)
      .join("\n");
    expect({
      epoch: golden.epoch,
      changed,
      next:
        changed.length === 0
          ? "nothing to do"
          : `pages render differently than at render epoch ${golden.epoch}: raise RENDER_EPOCH (apps/static-generator/src/build-record/site-key.ts) and record the golden site again (CAELO_RENDER_EPOCH_RECORD=1)\n${shown}`,
    }).toEqual({ epoch: RENDER_EPOCH, changed: [], next: "nothing to do" });
  }, 180_000);
});
