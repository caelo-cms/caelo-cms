// SPDX-License-Identifier: MPL-2.0

/** The clipped-text lines of a `screenshot_page` result (pure). */

import { describe, expect, it } from "bun:test";
import type { ClippedTextMeasurement } from "@caelo-cms/shared";
import { clippedTextReport } from "../_clipped-text-report.js";

const CARD = "23d8a45e-c17f-4861-9b48-f8f41091490b";
const names = new Map([[CARD, "Feature Card"]]);

function measured(m: Partial<ClippedTextMeasurement>) {
  return {
    ok: true as const,
    measurement: { viewportWidth: 412, clipped: [], pageOverflow: null, truncated: false, ...m },
  };
}

describe("clippedTextReport", () => {
  it("names the module, the selector, the pixels and the width, one line per box", () => {
    const text = clippedTextReport(
      measured({
        clipped: [
          {
            selector: ".feature-card__code code",
            moduleId: CARD,
            px: 24,
            count: 1,
            text: "$ caelo branch create pricing-refresh",
            severity: "error",
            overflow: "auto",
          },
        ],
      }),
      412,
      names,
    );
    expect(text).toBe(
      "\nCut off at 412px (a Stage blocks this as layout/clipped-text or layout/page-wider-than-screen). Fix it with edit_content on the module's css: let the text wrap (white-space: normal; overflow-wrap: anywhere) or give the box room at every width; then re-screenshot that section by selector at both widths:\n" +
        '- clipped text: `.feature-card__code code` in module "Feature Card" (23d8a45e-c17f-4861-9b48-f8f41091490b), 24px at 412: "$ caelo branch create pricing-refresh"',
    );
  });

  it("reports a page wider than the screen and a scrolling listing, and caps the lines", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      selector: `.b${i}`,
      moduleId: null,
      px: 5,
      count: 1,
      text: "t",
      severity: "error" as const,
      overflow: "hidden",
    }));
    const text = clippedTextReport(
      measured({
        clipped: [
          ...many,
          {
            selector: "pre",
            moduleId: CARD,
            px: 80,
            count: 1,
            text: "const a",
            severity: "warning",
            overflow: "auto",
          },
        ],
        pageOverflow: { px: 120, culprits: [{ selector: ".hero", moduleId: CARD, px: 120 }] },
      }),
      412,
      names,
    );
    expect(text).toContain("- clipped text: `.b0` in layout/template markup, 5px at 412");
    expect(text).toContain("- and 3 more");
    expect(text).not.toContain("code listing scrolls");
  });

  it("only notes a scrolling listing as fine when nothing else is wrong", () => {
    const text = clippedTextReport(
      measured({
        clipped: [
          {
            selector: "pre",
            moduleId: CARD,
            px: 80,
            count: 1,
            text: "const a",
            severity: "warning",
            overflow: "auto",
          },
        ],
        pageOverflow: null,
      }),
      1280,
      names,
    );
    expect(text).toBe(
      '\nAt 1280px:\n- code listing scrolls: `pre` in module "Feature Card" (23d8a45e-c17f-4861-9b48-f8f41091490b), 80px at 1280: fine for a multi-line listing',
    );
  });

  it("states a page wider than the screen with what reaches past the edge", () => {
    const text = clippedTextReport(
      measured({
        pageOverflow: { px: 120, culprits: [{ selector: ".hero", moduleId: CARD, px: 120 }] },
      }),
      412,
      names,
    );
    expect(text).toContain(
      '- page wider than the screen by 120px at 412: `.hero` in module "Feature Card" (23d8a45e-c17f-4861-9b48-f8f41091490b) (120px) reach past the edge',
    );
  });

  it("is a short confirmation when everything fits, and names a missing measurement", () => {
    expect(clippedTextReport(measured({}), 375, names)).toBe(
      "\nText fits its boxes at 375px (nothing clipped, no sideways scroll).",
    );
    expect(
      clippedTextReport({ ok: false, message: "the browser could not measure: x" }, null, names),
    ).toBe("\nClipped text: not measured (the browser could not measure: x).");
  });
});
