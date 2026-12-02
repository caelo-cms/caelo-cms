// SPDX-License-Identifier: MPL-2.0

/**
 * The core `layout` check over measurements (the browser part has its own
 * live test, quality/__tests__/clipped-text.test.ts), the rendered-check
 * runner, and the acceptance ratchet's view of a check that measured only
 * Lighthouse's pages.
 */

import { describe, expect, it } from "bun:test";
import type { ClippedTextMeasurement } from "@caelo-cms/shared";
import { measuredCheckIdsFor } from "../../../ops/quality/record-checks.js";
import type { PageLayout } from "../../layout-measure.js";
import type { RenderedPage } from "../check.js";
import { findingSchema } from "../findings.js";
import { createLayoutCheck, LAYOUT_CHECK_ID } from "../layout.js";
import type { ChecksOutcome } from "../outcome.js";
import { CheckRegistry } from "../registry.js";
import { runRenderedChecks } from "../runner.js";

const PAGE = "00000000-0000-4000-8000-0000000000aa";
const OTHER = "00000000-0000-4000-8000-0000000000bb";
const CARD = "23d8a45e-c17f-4861-9b48-f8f41091490b";
const modules = async () => [{ id: CARD, displayName: "Feature Card" }];

function at(
  width: number,
  m: Partial<ClippedTextMeasurement>,
): {
  width: number;
  measurement: ClippedTextMeasurement;
} {
  return {
    width,
    measurement: { viewportWidth: width, clipped: [], pageOverflow: null, truncated: false, ...m },
  };
}

const pill = (px: number, count = 2) => ({
  selector: ".feature-card__code code",
  moduleId: CARD,
  px,
  count,
  text: "$ caelo branch create pricing-refresh",
  severity: "error" as const,
  overflow: "auto",
});

function rendered(pageId: string, widths: ReturnType<typeof at>[]): RenderedPage {
  return {
    pageId,
    path: "/",
    url: "https://staging.example/",
    layout: { kind: "measured", widths },
  };
}

describe("layout check", () => {
  it("files one clipped-text error per box, with the pixels cut at each width and the fix", async () => {
    const findings = await createLayoutCheck({ modules }).run({
      pages: [
        rendered(PAGE, [at(412, { clipped: [pill(24)] }), at(1280, { clipped: [pill(19)] })]),
      ],
    });
    expect(findings).toHaveLength(1);
    const [f] = findings;
    expect(findingSchema.parse(f)).toEqual(f as never);
    expect(f).toMatchObject({
      ruleId: "layout/clipped-text",
      severity: "error",
      pageId: PAGE,
      fix: { tool: "edit_content" },
    });
    expect(f?.message).toStartWith("Clipped text: ");
    expect(f?.message).toContain(
      '`.feature-card__code code` in module "Feature Card" (23d8a45e-c17f-4861-9b48-f8f41091490b) cuts "$ caelo branch create pricing-refresh" by 19px at 1280px and 24px at 412px (overflow-x: auto, 2 boxes)',
    );
    expect(f?.message).toContain("Next step: edit_content on that module's css");
    expect(f?.message).toContain("white-space: normal; overflow-wrap: anywhere");
  });

  it("reports a scrolling multi-line listing as a warning and markup outside modules with grep_content", async () => {
    const findings = await createLayoutCheck({ modules }).run({
      pages: [
        rendered(PAGE, [
          at(1280, {
            clipped: [
              { ...pill(80, 1), selector: "pre", severity: "warning" },
              { ...pill(12, 1), selector: ".footer__legal", moduleId: null, overflow: "hidden" },
            ],
          }),
        ]),
      ],
    });
    expect(findings.map((f) => [f.severity, f.fix?.tool])).toEqual([
      ["warning", "edit_content"],
      ["error", "grep_content"],
    ]);
    expect(findings[0]?.message).toStartWith("Code listing scrolls sideways: ");
    expect(findings[1]?.message).toContain("the layout or template markup (no module)");
    expect(findings[1]?.message).toContain("Next step: grep_content");
  });

  it("files a page wider than the screen with what reaches past the edge", async () => {
    const findings = await createLayoutCheck({ modules }).run({
      pages: [
        rendered(PAGE, [
          at(412, {
            pageOverflow: {
              px: 120,
              culprits: [{ selector: ".feature-card", moduleId: CARD, px: 120 }],
            },
          }),
          at(1280, {}),
        ]),
      ],
    });
    expect(findings.map((f) => f.ruleId)).toEqual(["layout/page-wider-than-screen"]);
    expect(findings[0]?.message).toBe(
      'Page wider than the screen: the page scrolls sideways by 120px at 412px; what reaches past the edge: `.feature-card` in module "Feature Card" (23d8a45e-c17f-4861-9b48-f8f41091490b) (120px). Next step: edit_content on that module\'s css: keep it within the screen at every width (max-width: 100%, min-width: 0 on grid and flex children, let long words wrap).',
    );
  });

  it("keeps every message within the finding schema, however long the selectors", async () => {
    const long = `.${"x".repeat(299)}`;
    const findings = await createLayoutCheck({ modules: async () => [] }).run({
      pages: [
        rendered(PAGE, [
          at(1280, {
            clipped: [{ ...pill(5), selector: long, moduleId: null }],
            pageOverflow: {
              px: 9,
              culprits: [1, 2, 3].map(() => ({ selector: long, moduleId: CARD, px: 9 })),
            },
          }),
        ]),
      ],
    });
    for (const f of findings) expect(findingSchema.safeParse(f).success).toBe(true);
  });

  it("is clean on a page whose text fits", async () => {
    const findings = await createLayoutCheck({ modules }).run({
      pages: [rendered(PAGE, [at(412, {}), at(1280, {})])],
    });
    expect(findings).toEqual([]);
  });
});

describe("runRenderedChecks", () => {
  const registry = new CheckRegistry();
  registry.registerRendered(createLayoutCheck({ modules }), { kind: "core" });
  const failed: PageLayout = { kind: "failed", message: "net::ERR_CONNECTION_REFUSED" };

  it("runs on the measured pages, names them, and fails loudly on a page it could not measure", async () => {
    const out = await runRenderedChecks(registry.renderedChecks(), [
      {
        pageId: PAGE,
        path: "/",
        url: "u",
        layout: rendered(PAGE, [at(1280, { clipped: [pill(19)] })]).layout,
      },
      { pageId: OTHER, path: "/about", url: "u2", layout: failed },
    ]);
    expect(out.ran).toEqual([
      {
        id: LAYOUT_CHECK_ID,
        title: "Layout",
        scope: "rendered",
        source: { kind: "core" },
        pageIds: [PAGE],
      },
    ]);
    expect(out.findings.map((f) => [f.ruleId, f.pageId])).toEqual([["layout/clipped-text", PAGE]]);
    expect(out.errors).toEqual([
      {
        checkId: LAYOUT_CHECK_ID,
        pageId: OTHER,
        url: "u2",
        code: "check-failed",
        message:
          "check 'layout' on /about: the audit browser could not measure the page: net::ERR_CONNECTION_REFUSED",
      },
    ]);
  });

  it("rejects a finding about a page it did not measure, or about no page", async () => {
    const stray = new CheckRegistry();
    stray.registerRendered(
      {
        id: "layout",
        title: "Layout",
        scope: "rendered",
        run: () => [
          { ruleId: "layout/clipped-text", severity: "error", pageId: OTHER, message: "x: y" },
        ],
      },
      { kind: "core" },
    );
    const pages = [
      { pageId: PAGE, path: "/", url: "u", layout: rendered(PAGE, [at(1280, {})]).layout },
    ];
    const strayOut = await runRenderedChecks(stray.renderedChecks(), pages);
    expect(strayOut.errors[0]?.message).toContain("not a page of the staged build");
    const pageless = new CheckRegistry();
    pageless.registerRendered(
      {
        id: "layout",
        title: "Layout",
        scope: "rendered",
        run: () => [{ ruleId: "layout/clipped-text", severity: "error", message: "x: y" }],
      },
      { kind: "core" },
    );
    const pagelessOut = await runRenderedChecks(pageless.renderedChecks(), pages);
    expect(pagelessOut.findings).toEqual([]);
    expect(pagelessOut.errors[0]?.message).toContain("names no page");
  });

  it("is registered by core and kept out of the findings checks that read every page", async () => {
    const { createCoreCheckRegistry } = await import("../registry.js");
    const core = createCoreCheckRegistry({
      structure: {
        modules: async () => [],
        layouts: async () => [],
        pageIndex: async () => {
          throw new Error("unused");
        },
      },
      links: {} as never,
      references: {} as never,
      render: { failures: async () => ({ failures: [], total: 0 }) },
    });
    expect(core.renderedChecks().map((c) => c.id)).toEqual(["layout"]);
    expect(core.findingChecks().map((c) => c.id)).not.toContain("layout");
  });
});

describe("measuredCheckIdsFor — a rendered check measured only Lighthouse's pages", () => {
  const checks: ChecksOutcome = {
    ran: [
      { id: "structure", title: "S", scope: "site", source: { kind: "core" } },
      {
        id: "layout",
        title: "Layout",
        scope: "rendered",
        source: { kind: "core" },
        pageIds: [PAGE],
      },
    ],
    pages: [],
    findings: [],
    errors: [],
  };

  it("counts it on the pages it measured, never on others or site-wide", () => {
    expect([...measuredCheckIdsFor(checks, PAGE)].sort()).toEqual(["layout", "structure"]);
    expect([...measuredCheckIdsFor(checks, OTHER)]).toEqual(["structure"]);
    expect([...measuredCheckIdsFor(checks, null)]).toEqual(["structure"]);
  });
});
