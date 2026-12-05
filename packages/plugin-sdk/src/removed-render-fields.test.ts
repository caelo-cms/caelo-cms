// SPDX-License-Identifier: MPL-2.0

/**
 * #1895 — the static render and its baked data are gone. A manifest that
 * still names `hasStaticRender` or `bakedData` (any value, `false`
 * included) is refused with the next step, never accepted and ignored, and
 * the one projection (`manifestFromDefinition`) writes neither.
 */

import { describe, expect, it } from "bun:test";
import { manifestFromDefinition, pluginManifest } from "./index.js";

function refusal(extra: Record<string, unknown>): string {
  const r = pluginManifest.safeParse({
    slug: "guestbook",
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: {},
    operations: [],
    ...extra,
  });
  return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
}

describe("pluginManifest — removed render fields", () => {
  it("refuses hasStaticRender, whatever its value, naming the module template", () => {
    for (const value of [true, false]) {
      const out = refusal({ hasStaticRender: value });
      expect(out).toContain("hasStaticRender: hasStaticRender was removed (#1895)");
      expect(out).toContain("moduleTemplates");
    }
  });

  it("refuses bakedData, naming the declared list source", () => {
    const out = refusal({ bakedData: { description: "x", triggers: [] } });
    expect(out).toContain("bakedData: bakedData was removed (#1895)");
    expect(out).toContain("listSources[].from");
  });

  it("accepts a manifest without them", () => {
    expect(refusal({})).toBe("");
  });
});

describe("manifestFromDefinition", () => {
  it("writes no render field", () => {
    const m = manifestFromDefinition({
      slug: "guestbook",
      version: "1.0.0",
      tier: 1,
      manifestFormat: 2,
      tables: {},
      operations: {},
    });
    expect(Object.keys(m)).not.toContain("hasStaticRender");
    expect(Object.keys(m)).not.toContain("bakedData");
  });
});
