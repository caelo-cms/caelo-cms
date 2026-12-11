// SPDX-License-Identifier: MPL-2.0

/**
 * The stepping-stone rule (update-path.ts) and the registry's release list
 * it is fed from (release-manifest.ts `fetchReleaseVersions`). The jobs'
 * whole decision is table-tested in provisioning upgrader-assess.test.ts;
 * this pins the pure rule and the list reader on their own.
 */

import { describe, expect, it } from "bun:test";
import { fetchReleaseVersions, releaseDirectFromVersion } from "./release-manifest.js";
import { planUpdatePath, type UpdatePathRelease, updatePathText } from "./update-path.js";

const r = (
  version: string,
  directFromVersion = "0.10.0",
  infraContractVersion = 32,
): UpdatePathRelease => ({ version, directFromVersion, infraContractVersion });

const TARGET = r("0.12.33", "0.12.25", 33);

describe("planUpdatePath", () => {
  it("applies directly at or above the target's direct floor", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.25", releaseContract: 32 },
      target: TARGET,
      candidates: [r("0.12.28")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [] });
  });

  it("picks the newest release that applies to the install, not one that does not", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32 },
      target: TARGET,
      // Unsorted on purpose; 0.12.29 applies only over 0.12.25.
      candidates: [r("0.12.26"), r("0.12.29", "0.12.25", 33), r("0.12.28"), r("0.12.25")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [{ version: "0.12.28", roll: "keep-config" }] });
  });

  it("ignores pre-releases and releases outside the range", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 32 },
      target: TARGET,
      candidates: [r("0.12.30-rc.1"), r("0.12.21"), r("0.12.34"), r("0.12.27")],
      withdrawn: [],
    });
    expect(plan).toEqual({ ok: true, stones: [{ version: "0.12.27", roll: "keep-config" }] });
  });

  it("a stone with the target's contract installs like the target", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 31 },
      target: TARGET,
      candidates: [r("0.12.28", "0.10.0", 33)],
      withdrawn: [],
    });
    expect(plan).toEqual({
      ok: true,
      stones: [{ version: "0.12.28", roll: "release-contract" }],
    });
  });

  it("names the stone it cannot install, and why", () => {
    const plan = planUpdatePath({
      installed: { version: "0.12.22", releaseContract: 31 },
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
      installed: { version: "0.12.22", releaseContract: 32 },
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
