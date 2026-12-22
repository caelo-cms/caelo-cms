// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 (review of #1843) — writes
 * `packages/admin-core/src/__tests__/international-site-render-parity.golden.json`
 * from a checkout of main: what main renders for the render comparison's
 * site, so the file is reproducible instead of resting on a statement.
 *
 * It copies this tree's comparison (the test file and the fixtures it
 * imports) into the main checkout, runs it there with
 * `CAELO_WRITE_RENDER_GOLDEN=1` against the database the caller's
 * environment names (a throwaway one: the run resets it), copies the digests
 * it wrote back, and records the checkout's commit in the test file
 * (`RENDERED_FROM`). The checkout needs its own `bun install` (a linked
 * node_modules would resolve the workspace packages to this tree, not
 * main's). Run it only when main's rendering changes on purpose, or to
 * confirm the file:
 *
 *   git worktree add --detach /tmp/main-render <main commit>
 *   (cd /tmp/main-render && bun install)
 *   bun scripts/international-site-render-golden.ts /tmp/main-render
 */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const TESTS = "packages/admin-core/src/__tests__";
const TEST = `${TESTS}/international-site-render-parity.integration.test.ts`;
const GOLDEN = `${TESTS}/international-site-render-parity.golden.json`;
/** What the comparison imports from beside it (main may lack them, or have older ones). */
const FIXTURES = [
  `${TESTS}/fixtures/bilingual-site.ts`,
  `${TESTS}/fixtures/site-base-url.ts`,
  `${TESTS}/fixtures/site-language.ts`,
];

const base = process.argv[2];
if (!base)
  throw new Error("usage: bun scripts/international-site-render-golden.ts <main checkout>");
const here = join(import.meta.dir, "..");

for (const file of [TEST, ...FIXTURES]) {
  mkdirSync(dirname(join(base, file)), { recursive: true });
  copyFileSync(join(here, file), join(base, file));
}
const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: base }).stdout.toString().trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${base} is no git checkout`);

const run = Bun.spawnSync(["bun", "test", "--isolate", TEST], {
  cwd: base,
  env: { ...process.env, CAELO_TEST_DB_RESET: "1", CAELO_WRITE_RENDER_GOLDEN: "1" },
  stdout: "inherit",
  stderr: "inherit",
});
if (run.exitCode !== 0) throw new Error(`the comparison failed on ${commit}: see its output`);

const before = readFileSync(join(here, GOLDEN), "utf8");
const after = readFileSync(join(base, GOLDEN), "utf8");
writeFileSync(join(here, GOLDEN), after);
const test = readFileSync(join(here, TEST), "utf8");
writeFileSync(
  join(here, TEST),
  test.replace(/const RENDERED_FROM = "[0-9a-f]{40}";/, `const RENDERED_FROM = "${commit}";`),
);
console.log(
  before === after
    ? `main at ${commit} renders exactly the digests the file holds`
    : `wrote the digests main at ${commit} renders (they differ from the file's)`,
);
