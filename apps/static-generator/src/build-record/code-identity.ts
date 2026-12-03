// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — the version guard of the build record.
 *
 * A Stage keeps every page its changes do not reach, also across a Caelo
 * update. That is right only while the code that rendered the kept pages
 * is the code that would render them now. `RENDER_EPOCH` asks a person to
 * remember; this does not: the site key carries Caelo's release version and
 * a digest of the code that renders (the generator's own source and the
 * shared package it renders with), so a release, or any change to that
 * code, builds every page once.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

function filesUnder(root: string, pattern: string, skip: (rel: string) => boolean): string[] {
  return [...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true })]
    .filter((rel) => !skip(rel))
    .sort();
}

/** The digest of the code that renders a build (computed once per process). */
export function renderCodeIdentity(): string {
  if (cached !== null) return cached;
  const hash = createHash("sha256");
  const generator = join(dirname(fileURLToPath(import.meta.url)), "..");
  const shared = dirname(fileURLToPath(import.meta.resolve("@caelo-cms/shared")));
  for (const [name, root, pattern] of [
    ["static-generator", generator, "**/*.ts"],
    ["shared", shared, "**/*.js"],
  ] as const) {
    for (const rel of filesUnder(root, pattern, (r) => /\.test\.ts$|__tests__/.test(r))) {
      hash.update(`${name}/${relative(root, join(root, rel))}\u0000`);
      hash.update(readFileSync(join(root, rel)));
      hash.update("\u0000");
    }
  }
  cached = hash.digest("base64url").slice(0, 24);
  return cached;
}
