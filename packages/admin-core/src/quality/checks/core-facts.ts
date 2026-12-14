// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the facts steps of core's checks, as one list.
 *
 * Three core checks take facts of a page (`structure`, `links`,
 * `structured-data`, #1885). The audit that reads pages runs each check's
 * own step (`QualityCheck.facts`); the Stage pipeline's shard takes the
 * same facts right behind the render (stage-facts/consumer.ts) and has no
 * check objects, whose sources read the database. Both get their steps
 * from the functions each check exports, and this list names them once: a
 * test holds it to the registry (`core-facts.test.ts`), so a core check
 * that starts to take facts cannot be forgotten in the shard.
 */

import type { PreparedFacts } from "./check.js";
import { LINKS_CHECK_ID, LINKS_FACTS_SHARED, linksFactsStep } from "./links.js";
import type { SharedFields } from "./page-facts-parts.js";
import { STRUCTURE_CHECK_ID, STRUCTURE_FACTS_SHARED, structureFactsStep } from "./structure.js";
import type { FactsStructure } from "./structure-analysis.js";
import { STRUCTURED_DATA_CHECK_ID, structuredDataFactsStep } from "./structured-data.js";

/** The core checks that take facts of a page, in the registry's order. */
export const CORE_FACT_CHECK_IDS: readonly string[] = [
  STRUCTURE_CHECK_ID,
  LINKS_CHECK_ID,
  STRUCTURED_DATA_CHECK_ID,
];

/** Check id → the array fields of its facts kept as parts (page-facts-parts.ts). */
export const CORE_FACTS_SHARED: SharedFields = new Map([
  [STRUCTURE_CHECK_ID, STRUCTURE_FACTS_SHARED],
  [LINKS_CHECK_ID, LINKS_FACTS_SHARED],
]);

/**
 * The facts step of every core check that takes facts, by check id, in
 * the registry's order.
 *
 * @param structure - the module templates the structure step asks for.
 * @param digestOf - the digest of what a page's facts read of a module.
 */
export function coreFactSteps(
  structure: FactsStructure,
  digestOf: (moduleId: string) => string,
): Map<string, PreparedFacts> {
  return new Map<string, PreparedFacts>([
    [STRUCTURE_CHECK_ID, structureFactsStep(structure, digestOf)],
    [LINKS_CHECK_ID, linksFactsStep()],
    [STRUCTURED_DATA_CHECK_ID, structuredDataFactsStep()],
  ]);
}
