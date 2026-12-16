// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the list of core facts steps the Stage pipeline's shard
 * runs (core-facts.ts) is the list of core checks that take facts: a core
 * check that starts to take facts without a step here would get no facts
 * on a pipeline Stage.
 */

import { describe, expect, it } from "bun:test";
import { CORE_FACT_CHECK_IDS, CORE_FACTS_SHARED, coreFactSteps } from "../core-facts.js";
import { createCoreCheckRegistry } from "../registry.js";

const never = async (): Promise<never> => {
  throw new Error("a source read: the registry's shape needs none");
};

function coreFactChecks() {
  return createCoreCheckRegistry({
    structure: { modules: never, layouts: never, pageIndex: never },
    links: {
      modules: never,
      layouts: never,
      redirects: never,
      siteUrls: never,
      reportedDraftLinks: never,
      neverLivePageIds: never,
    },
    references: { issues: never },
    render: { failures: never },
    moduleContract: { copies: never },
  })
    .findingChecks()
    .filter((c) => c.check.facts !== undefined);
}

describe("#1872 — the core facts steps", () => {
  it("name exactly the core checks that take facts, in the registry's order", () => {
    expect(CORE_FACT_CHECK_IDS).toEqual(coreFactChecks().map((c) => c.id));
  });

  it("keep as parts the fields each check declares as shared", () => {
    const declared = new Map(
      coreFactChecks().flatMap((c) =>
        c.check.facts?.shared ? [[c.id, c.check.facts.shared] as const] : [],
      ),
    );
    expect([...CORE_FACTS_SHARED]).toEqual([...declared]);
  });

  it("have a step for each of them", () => {
    const steps = coreFactSteps(
      { parsed: { get: () => undefined }, listing: { get: () => undefined } },
      () => "",
    );
    expect([...steps.keys()]).toEqual([...CORE_FACT_CHECK_IDS]);
  });
});
