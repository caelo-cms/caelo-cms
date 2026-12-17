// SPDX-License-Identifier: MPL-2.0

/**
 * The stepping-stone rule (update-path.ts) and the registry's release list
 * it is fed from (release-manifest.ts `fetchReleaseVersions`). The jobs'
 * whole decision is table-tested in provisioning upgrader-assess.test.ts;
 * this pins the pure rule and the list reader on their own.
 */

import { describe, expect, it } from "bun:test";
import { fetchReleaseVersions, releaseDirectFromVersion } from "./release-manifest.js";
import {
  budgetLoosenedBetween,
  LEGACY_ROLL_CONFIG,
  LEGACY_ROLL_CONFIG_UNTIL,
  ROLL_CONFIG_STEPS,
  ROLL_CONFIG_VERSION,
  rollConfigGap,
  rollConfigVersionOf,
} from "./roll-config.js";
import { planUpdatePath, type UpdatePathRelease, updatePathText } from "./update-path.js";

const r = (
  version: string,
  directFromVersion = "0.10.0",
  infraContractVersion = 32,
  rollConfigVersion: number | null = 2,
): UpdatePathRelease => ({ version, directFromVersion, infraContractVersion, rollConfigVersion });

const TARGET = r("0.12.33", "0.12.25", 33, 4);

describe("planUpdatePath", () => {
  it("applies directly at or above the target's direct floor", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.25", releaseContract: 32, releaseRollConfig: 2 },
      target: TARGET,
      candidates: [r("0.12.28")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [] });
  });

  it("refuses an installed version that is no release instead of applying directly", () => {
    // Read as "not newer", a malformed version would sit at every floor.
    expect(() =>
      planUpdatePath({
        installed: { version: "0.12", releaseContract: 32, releaseRollConfig: 2 },
        target: TARGET,
        candidates: [r("0.12.28")],
        withdrawn: [],
      }),
    ).toThrow("invalid Caelo version: 0.12");
  });

  it("picks the newest release that applies to the install, not one that does not", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      // Unsorted on purpose; 0.12.29 applies only over 0.12.25.
      candidates: [r("0.12.26"), r("0.12.29", "0.12.25", 33), r("0.12.28"), r("0.12.25")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [{ version: "0.12.28", roll: "keep-config" }] });
  });

  it("ignores pre-releases and releases outside the range", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.30-rc.1"), r("0.12.21"), r("0.12.34"), r("0.12.27")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [{ version: "0.12.27", roll: "keep-config" }] });
  });

  it("a stone with the target's contract installs like the target", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 31, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.28", "0.10.0", 33, 4)],
      withdrawn: [],
    });
    expect(plan).toEqual({
      ok: true,
      stones: [{ version: "0.12.28", roll: "release-contract" }],
    });
  });

  it("names the stone it cannot install, and why", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 31, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.28", "0.10.0", 32)],
      withdrawn: [],
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.code).toBe("stepping-stone-contract");
    expect(plan.stone).toBe("0.12.28");
    expect(plan.reason).toContain("infrastructure contract 32");
  });

  it("says which releases were withdrawn when that is why there is none", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.28")],
      withdrawn: ["0.12.28"],
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.code).toBe("no-stepping-stone");
    expect(plan.reason).toContain("(v0.12.28 is)");
  });
});

describe("planUpdatePath — roll configuration (#1993, B1 of the review)", () => {
  it("keeps the configuration across a budget-only difference (#1854: 0.12.22 → 0.12.28)", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.28", "0.10.0", 32, 2)],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [{ version: "0.12.28", roll: "keep-config" }] });
  });

  it("never keeps the configuration across another change, even with the same contract", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [r("0.12.28", "0.10.0", 32, 3)],
      withdrawn: [],
    });
    expect(plan.ok ? "installed" : plan.code).toBe("stepping-stone-contract");
  });

  it("an unknown roll configuration on either side qualifies nothing", () => {
    for (const [installed, stone] of [
      [null, 2],
      [1, null],
    ] as const) {
      const plan = planUpdatePath({
        installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: installed },
        target: TARGET,
        candidates: [r("0.12.28", "0.10.0", 32, stone)],
        withdrawn: [],
      });
      expect(plan.ok).toBe(false);
    }
  });

  it("installs like the target only with the target's configuration, budget aside", () => {
    const like = (stoneRc: number) =>
      planUpdatePath({
        installed: { version: "0.12.22", releaseContract: 31, releaseRollConfig: 1 },
        target: r("0.12.33", "0.12.25", 33, 4),
        candidates: [r("0.12.28", "0.10.0", 33, stoneRc)],
        withdrawn: [],
      }).ok;
    expect(like(4)).toBe(true);
    expect(like(3)).toBe(true); // step 4 changed only the budget
    expect(like(2)).toBe(false); // step 3 changed the env contract
  });
});

describe("planUpdatePath — the stone a killed run left half-installed (#1993 N2)", () => {
  const plan = (candidates: readonly UpdatePathRelease[], withdrawn: readonly string[] = []) =>
    planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates,
      withdrawn,
      resumeStone: "0.12.27",
    });

  it("goes on with it", () => {
    expect(plan([r("0.12.27"), r("0.12.28")])).toEqual({
      ok: true,
      stones: [{ version: "0.12.27", roll: "keep-config" }],
    });
  });

  it("a registry that does not show it is not a verdict on the way", () => {
    const p = plan([r("0.12.28")]);
    expect(p.ok ? null : [p.code, p.stone, p.halfInstalled]).toEqual([
      "resume-stone-unseen",
      "0.12.27",
      true,
    ]);
  });

  it("withdrawn since: it stops, marked half-installed, and never takes another stone", () => {
    const p = plan([r("0.12.27"), r("0.12.28")], ["0.12.27"]);
    expect(p.ok ? null : [p.code, p.stone, p.halfInstalled]).toEqual([
      "stepping-stone-contract",
      "0.12.27",
      true,
    ]);
    expect(p.ok ? "" : p.reason).toContain("it was withdrawn since");
  });

  it("a stop that is not about a half-installed stone is not marked as one", () => {
    const p = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32, releaseRollConfig: 1 },
      target: TARGET,
      candidates: [],
      withdrawn: [],
    });
    expect(p.ok ? null : [p.code, p.halfInstalled]).toEqual(["no-stepping-stone", false]);
  });
});

describe("roll configuration (roll-config.ts)", () => {
  it("reads the signed number, else the legacy record of a stable release", () => {
    expect(rollConfigVersionOf({ version: "0.12.40", rollConfigVersion: 7 })).toBe(7);
    expect(rollConfigVersionOf({ version: "0.12.22" })).toBe(1);
    expect(rollConfigVersionOf({ version: "0.12.25" })).toBe(1);
    expect(rollConfigVersionOf({ version: "0.12.26" })).toBe(2);
    expect(rollConfigVersionOf({ version: "0.12.28" })).toBe(2);
    expect(rollConfigVersionOf({ version: "0.12.29" })).toBe(3);
    expect(rollConfigVersionOf({ version: "0.12.32" })).toBe(4);
    expect(rollConfigVersionOf({ version: "0.12.18" })).toBeNull();
    expect(rollConfigVersionOf({ version: "0.12.26-rc.1" })).toBeNull();
  });

  it("knows no number for an unsigned release after the legacy record (#1993 S3)", () => {
    // Every release after LEGACY_ROLL_CONFIG_UNTIL signs its number; one
    // read without it is not the last record's number carried forward.
    expect(LEGACY_ROLL_CONFIG_UNTIL).toBe("0.12.32");
    expect(rollConfigVersionOf({ version: LEGACY_ROLL_CONFIG_UNTIL })).toBe(4);
    expect(rollConfigVersionOf({ version: "0.12.33" })).toBeNull();
    expect(rollConfigVersionOf({ version: "0.13.0" })).toBeNull();
    expect(rollConfigVersionOf({ version: "0.12.33", rollConfigVersion: 4 })).toBe(4);
  });

  it("tells a budget-only difference from any other", () => {
    expect(rollConfigGap(2, 2)).toBe("same");
    expect(rollConfigGap(1, 2)).toBe("budget");
    expect(rollConfigGap(3, 4)).toBe("budget");
    expect(rollConfigGap(2, 4)).toBe("config");
    expect(rollConfigGap(2, 1)).toBe("config");
    expect(rollConfigGap(null, 2)).toBe("unknown");
    expect(rollConfigGap(4, ROLL_CONFIG_VERSION + 1)).toBe("unknown");
  });

  it("no stone gets a budget looser than its own code was measured for (round 4, N4)", () => {
    // None of the steps so far loosened it: #1854 introduced the budget,
    // #1944 raised adminPool 32 -> 37, #1975 kept the numbers.
    expect(ROLL_CONFIG_STEPS.some((s) => s.loosensBudget)).toBe(false);
    expect(budgetLoosenedBetween(2, 4)).toBe(false);
    expect(budgetLoosenedBetween(4, 4)).toBe(false);
    const steps = [
      { version: 4, loosensBudget: false },
      { version: 5, loosensBudget: true },
      { version: 6, loosensBudget: false },
    ];
    expect(budgetLoosenedBetween(4, 6, steps)).toBe(true);
    expect(budgetLoosenedBetween(5, 6, steps)).toBe(false);
    // Not known: assumed loosened.
    expect(budgetLoosenedBetween(null, 4)).toBe(true);
    expect(budgetLoosenedBetween(4, ROLL_CONFIG_VERSION + 1)).toBe(true);
    expect(budgetLoosenedBetween(4, 3)).toBe(true);
  });

  it("the table is complete and ordered", () => {
    expect(ROLL_CONFIG_STEPS.map((s) => s.version)).toEqual(
      Array.from({ length: ROLL_CONFIG_VERSION }, (_, i) => i + 1),
    );
    expect(LEGACY_ROLL_CONFIG.map((e) => e.version)).toEqual([1, 2, 3, 4]);
  });
});

describe("updatePathText", () => {
  it("reads as the order of the installs", () => {
    expect(updatePathText([], "0.12.33")).toBe("v0.12.33");
    expect(updatePathText(["0.12.28"], "0.12.33")).toBe("v0.12.28 first, then v0.12.33");
    expect(updatePathText(["0.11.0", "0.12.28"], "0.12.33")).toBe(
      "v0.11.0, then v0.12.28 first, then v0.12.33",
    );
  });
});

describe("releaseDirectFromVersion", () => {
  it("falls back to minFromVersion, the direct floor of manifests signed before the field", () => {
    expect(releaseDirectFromVersion({ minFromVersion: "0.12.25" })).toBe("0.12.25");
    expect(
      releaseDirectFromVersion({ minFromVersion: "0.10.0", directFromVersion: "0.12.25" }),
    ).toBe("0.12.25");
  });
});

describe("fetchReleaseVersions", () => {
  const BASE =
    "https://europe-west1-docker.pkg.dev/v2/caelo-website/caelo-cms-images/release-manifest";

  it("reads every page and keeps the stable versions only", async () => {
    const seen: string[] = [];
    const pages: Record<string, { tags: string[]; link?: string }> = {
      [`${BASE}/tags/list?n=100`]: {
        tags: ["0.12.22", "0.12.28", "rc-0.13.0-rc.1", "0.13.0-rc.1"],
        link: '</v2/caelo-website/caelo-cms-images/release-manifest/tags/list?n=100&last=0.13.0-rc.1>; rel="next"',
      },
      [`${BASE}/tags/list?n=100&last=0.13.0-rc.1`]: { tags: ["0.12.33", "latest"] },
    };
    const result = await fetchReleaseVersions({
      fetch: async (url) => {
        seen.push(url);
        const page = pages[url];
        if (!page) return new Response("missing", { status: 404 });
        return new Response(JSON.stringify({ tags: page.tags }), {
          status: 200,
          headers: page.link ? { link: page.link } : {},
        });
      },
    });
    expect(result).toEqual({ ok: true, versions: ["0.12.22", "0.12.28", "0.12.33"] });
    expect(seen).toHaveLength(2);
  });

  it("never follows a next page to another host", async () => {
    const seen: string[] = [];
    const result = await fetchReleaseVersions({
      fetch: async (url) => {
        seen.push(url);
        return new Response(JSON.stringify({ tags: ["0.12.28"] }), {
          status: 200,
          headers: { link: '<https://evil.example/v2/x/tags/list?n=100>; rel="next"' },
        });
      },
    });
    expect(result).toEqual({ ok: true, versions: ["0.12.28"] });
    expect(seen).toEqual([`${BASE}/tags/list?n=100`]);
  });

  it("an outage is a retry, a refusal is not", async () => {
    const outage = await fetchReleaseVersions({
      fetch: async () => new Response("", { status: 503 }),
    });
    expect(outage.ok ? null : outage.error.transient).toBe(true);
    const refused = await fetchReleaseVersions({
      fetch: async () => new Response("", { status: 403 }),
    });
    expect(refused.ok ? null : refused.error.transient).toBeUndefined();
  });
});
