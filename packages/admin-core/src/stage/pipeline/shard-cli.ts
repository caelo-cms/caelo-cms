#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard an install starts: the
 * generator's shard (`@caelo-cms/static-generator/shard`) with the
 * install's consumers behind every batch (`stage-consumers.ts`).
 *
 *   bun run shard-cli.ts --manifest <url> --shard <i>
 *
 * Arguments, environment and exit codes are the generator's shard's
 * (`docs/dev/stage-pipeline.md`, section 9). It has no database access.
 */

import { shardMain } from "@caelo-cms/static-generator/shard";
import { installStageConsumers } from "./stage-consumers.js";

installStageConsumers();
process.exit(await shardMain());
