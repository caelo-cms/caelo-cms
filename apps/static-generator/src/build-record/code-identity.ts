// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — the version guard of the build record.
 *
 * A Stage keeps every page its changes do not reach, also across a Caelo
 * update. That is right only while the code that rendered the kept pages
 * is the code that would render them now. `RENDER_EPOCH` asks a person to
 * remember; this does not: the site key carries Caelo's release version and
 * a digest of the code that renders (the generator's own source and every
 * workspace package it renders with), so a release, or any change to that
 * code, builds every page once.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

function filesUnder(root: string, pattern: string, skip: (rel: string) => boolean): string[] {
  return [...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true })]
    .filter((rel) => !skip(rel))
    .sort();
}

/**
 * The packages a build renders with, besides the generator itself: their
 * source as Bun resolves them (each package's `src`), or their built files
 * where a package resolves to `dist`.
 */
const RENDER_PACKAGES = [
  "@caelo-cms/shared",
  "@caelo-cms/plugin-host",
  "@caelo-cms/plugin-sdk",
  "@caelo-cms/query-api",
  "@caelo-cms/font-service",
] as const;

const SKIP = /(?:^|\/)(?:__tests__|node_modules)\/|\.test\.ts$|\.d\.ts$/;

/**
 * The digest of the code that renders a build (computed once per process):
 * every `.ts` and `.js` file of the generator and of each package it
 * renders with (review of #1927: a `*.js` glob alone matched no file of a
 * package Bun resolves to its sources).
 */
export function renderCodeIdentity(): string {
  if (cached !== null) return cached;
  const hash = createHash("sha256");
  const roots: [string, string][] = [
    ["static-generator", join(dirname(fileURLToPath(import.meta.url)), "..")],
    ...RENDER_PACKAGES.map(
      (name) => [name, dirname(fileURLToPath(import.meta.resolve(name)))] as [string, string],
    ),
  ];
  let files = 0;
  for (const [name, root] of roots) {
    for (const rel of filesUnder(root, "**/*.{ts,js}", (r) => SKIP.test(r))) {
      hash.update(`${name}/${rel}\u0000`);
      hash.update(readFileSync(join(root, rel)));
      hash.update("\u0000");
      files += 1;
    }
  }
  if (files === 0)
    throw new Error("static-generator: found no render code to digest; the site key needs it");
  cached = hash.digest("base64url").slice(0, 24);
  return cached;
}

/** For the unit test: how many files of each root the digest covers. */
export function renderCodeFiles(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of ["static-generator", ...RENDER_PACKAGES]) {
    const root =
      name === "static-generator"
        ? join(dirname(fileURLToPath(import.meta.url)), "..")
        : dirname(fileURLToPath(import.meta.resolve(name)));
    out[name] = filesUnder(root, "**/*.{ts,js}", (r) => SKIP.test(r)).length;
  }
  return out;
}
