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
 * site's read and the plan; the generator's shard command line reads the
 * run from stdin then (shard-cli.ts `main`), so every entry point over it
 * takes the flag.
 */

import { shardMain } from "@caelo-cms/static-generator/shard";
import { installStageConsumers } from "./stage-consumers.js";

installStageConsumers();
process.exit(await shardMain());
