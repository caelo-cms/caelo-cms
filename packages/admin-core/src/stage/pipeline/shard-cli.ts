#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard an install starts: the
 * generator's shard (`@caelo-cms/static-generator/shard`) with the
 * install's consumers behind every batch (`stage-consumers.ts`).
 *
 *   bun run shard-cli.ts --manifest <url> --shard <i>
 *   bun run shard-cli.ts --await-run
 *
 * Arguments, environment and exit codes are the generator's shard's
 * (`docs/dev/stage-pipeline.md`, section 9). It has no database access.
 *
 * Epic #1872 — `--await-run`: the admin starts the process before the run
 * is planned (launcher.ts `warm`), so its 1.2 to 2.1 s of loading (measured
 * on the 0.12.38-rc.1 cloud test, `shard.start.boot`) runs beside the
 * site's read and the plan. It loads its code, then reads one line on
 * stdin, `{"manifest":"<url>","shard":<i>}`, and runs as if started with
 * them. Its boot time is measured before it waits.
 */

import { shardMain } from "@caelo-cms/static-generator/shard";
import { z } from "zod";
import { installStageConsumers } from "./stage-consumers.js";

/** The line a shard started ahead of its run waits for. */
const awaitedRunSchema = z
  .object({ manifest: z.string().min(1).max(4096), shard: z.number().int().min(0).max(9999) })
  .strict();

/** The first line on stdin (empty when stdin ends first). */
async function firstLine(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const end = text.indexOf("\n");
    if (end !== -1) return text.slice(0, end);
    if (text.length > 8192) break;
  }
  return text;
}

installStageConsumers();
if (process.argv.slice(2).join(" ") === "--await-run") {
  const bootMs = Math.round(performance.now());
  const line = await firstLine();
  // Stdin ended without a run: the admin did not need this shard.
  if (line.trim() === "") process.exit(0);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Not JSON: refused below.
  }
  const run = awaitedRunSchema.safeParse(parsed);
  if (!run.success) {
    process.stderr.write(`the run handed to the waiting shard is not one: ${run.error.message}\n`);
    process.exit(2);
  }
  process.exit(
    await shardMain(
      ["--manifest", run.data.manifest, "--shard", String(run.data.shard)],
      process.env,
      {
        bootMs,
      },
    ),
  );
}
process.exit(await shardMain());
