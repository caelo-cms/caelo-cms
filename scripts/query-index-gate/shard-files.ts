// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1293 — the integration files of one query index gate shard
 * (docs/dev/query-index-gate.md).
 *
 * The integration tier outgrew one job under the plan log (40 min on a
 * slow runner, 2026-12-04), so the gate runs it in shards, each on its own
 * database, and judges their plans together. The split is the test job's:
 * `shardFiles` of scripts/coverage-check.ts, balanced by the files' measured
 * run time (`scripts/test-timings.ts`), every file in exactly one shard. The
 * gate's analysis job checks that the shards' lists together are the whole
 * tier, each file once.
 *
 * Usage:
 *   git ls-files '*.integration.test.ts' | bun scripts/query-index-gate/shard-files.ts <i>/<n>
 *
 * Prints the shard's files, one per line. Fails on an empty share: `bun
 * test` with no file arguments would run the whole suite instead.
 */

import { statSync } from "node:fs";
import { parseShard, shardFiles } from "../coverage-check.js";
import { fileWeights, loadTestTimings } from "../test-timings.js";

if (import.meta.main) {
  const { index, count } = parseShard(process.argv[2] ?? "");
  const tier = (await Bun.stdin.text()).split("\n").filter((line) => line.trim() !== "");
  if (tier.length === 0) {
    console.error("[query-index-gate] no integration files on stdin");
    process.exit(1);
  }
  const size = (file: string) => statSync(file).size;
  const share = shardFiles(tier, fileWeights(tier, loadTestTimings(), size), index, count);
  if (share.length === 0) {
    console.error(`[query-index-gate] shard ${index}/${count} has no files of ${tier.length}`);
    process.exit(1);
  }
  console.log(share.join("\n"));
}
