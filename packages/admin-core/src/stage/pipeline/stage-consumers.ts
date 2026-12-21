// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the consumers an install runs beside
 * the generator's built-in ones (`docs/dev/stage-pipeline.md`, section 10).
 *
 * Both the admin (the coordinator plans and records with the consumers'
 * names and versions) and every shard entry point (`shard-cli.ts` here, a
 * cloud install's render task) call {@link installStageConsumers} before
 * they do anything else, so the two sides hold the same list; a shard whose
 * list differs from the run manifest's refuses the run.
 *
 * This module is loaded in a shard: it and the consumers it names import
 * nothing that opens a database. A consumer's host part is registered in
 * `consumer-hosts-install.ts`, which only the admin loads.
 */

import { registerConsumer } from "@caelo-cms/static-generator/shard";
import { factsConsumer } from "../../quality/stage-facts/consumer.js";

let installed = false;

/** Register the install's consumers, once per process. */
export function installStageConsumers(): void {
  if (installed) return;
  installed = true;
  // A consumer is added here with one line: registerConsumer(theConsumer).
  registerConsumer(factsConsumer);
}
