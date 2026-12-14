#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a shard entry point with the test consumer beside the
 * install's (`pipeline-test-consumer.ts`): what an entry point that
 * registers a consumer looks like.
 */

import { registerConsumer, shardMain } from "@caelo-cms/static-generator/shard";
import { installStageConsumers } from "../../stage/pipeline/stage-consumers.js";
import { TEST_CONSUMER } from "./pipeline-test-consumer.js";

installStageConsumers();
registerConsumer(TEST_CONSUMER);
process.exit(await shardMain());
