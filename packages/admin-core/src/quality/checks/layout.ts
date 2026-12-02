// SPDX-License-Identifier: MPL-2.0

/**
 * The core `layout` check: text cut off inside its box, and a page wider
 * than the screen, on the pages the audit browser rendered. A rendered
 * check (check.ts `RenderedCheck`): the measurement is the audit browser's
 * (quality/layout-measure.ts, `measureClippedText` in @caelo-cms/shared),
 * taken at Lighthouse's mobile width and at 1280px after each page's
 * Lighthouse runs; this file only turns it into findings.
 *
 * Rules:
 *   - `layout/clipped-text`  a text line runs past the edge of a box that
 *     hides or scrolls it (error); a multi-line `<pre>` listing the visitor
 *     can scroll is a warning
 *   - `layout/page-wider-than-screen`  the page scrolls sideways (error)
 *
 * One finding per page, module and selector (the three cards of a grid
 * are one finding), with the pixels cut at each width: the fix is one CSS
 * change in that module.
 */

import type { ClippedTextItem, PageOverflowItem } from "@caelo-cms/shared";
import type { RenderedCheck, RenderedPage } from "./check.js";
import type { Finding } from "./findings.js";

export const LAYOUT_CHECK_ID = "layout";

/** Where the check reads module names (the structure check's module read, memoised per audit). */
export interface LayoutSources {
  modules(): Promise<readonly { readonly id: string; readonly displayName: string }[]>;
}

/** How a module is named in a finding: its name and id, or the page's frame. */
export function moduleLabel(moduleId: string | null, names: ReadonlyMap<string, string>): string {
  if (moduleId === null) return "the layout or template markup (no module)";
  const name = names.get(moduleId);
  return name ? `module "${name}" (${moduleId})` : `module ${moduleId}`;
}

/** "19px at 1280px and 24px at 412px" — widest first. */
function atWidths(cuts: readonly { readonly width: number; readonly px: number }[]): string {
  return [...cuts]
    .sort((a, b) => b.width - a.width)
    .map((c) => `${c.px}px at ${c.width}px`)
    .join(" and ");
}

/** Findings text stays within the finding schema's bounds (findings.ts). */
function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const WRAP_HINT =
  "let the text wrap (white-space: normal; overflow-wrap: anywhere) or give the box room at every width (no fixed width, min-width: 0 on grid and flex children); only a multi-line <pre> listing may scroll";

function overflowNote(item: ClippedTextItem): string {
  if (item.overflow === "page") return "<html> or <body> hide what runs past the screen's edge";
  if (item.overflow === "ellipsis") return "text-overflow: ellipsis";
  return `overflow-x: ${item.overflow}`;
}

interface ClipGroup {
  readonly item: ClippedTextItem;
  readonly cuts: { width: number; px: number }[];
  count: number;
}

function clippedFindings(page: RenderedPage, names: ReadonlyMap<string, string>): Finding[] {
  const groups = new Map<string, ClipGroup>();
  for (const { width, measurement } of page.layout.widths) {
    for (const item of measurement.clipped) {
      const key = `${item.moduleId ?? ""}|${item.selector}|${item.severity}|${item.overflow}`;
      const known = groups.get(key);
      if (known) {
        known.cuts.push({ width, px: item.px });
        known.count = Math.max(known.count, item.count);
      } else {
        groups.set(key, { item, cuts: [{ width, px: item.px }], count: item.count });
      }
    }
  }
  return [...groups.values()].map(({ item, cuts, count }) => {
    const where = `\`${item.selector}\` in ${moduleLabel(item.moduleId, names)}`;
    const boxes = count > 1 ? `, ${count} boxes` : "";
    const fix =
      item.moduleId === null
        ? {
            tool: "grep_content",
            hint: cap(
              `find \`${item.selector}\` in the layout or template CSS, then ${WRAP_HINT}`,
              500,
            ),
          }
        : { tool: "edit_content", hint: `edit the module's css: ${WRAP_HINT}` };
    const nextStep =
      item.moduleId === null
        ? "grep_content for that selector in the layout or template CSS"
        : "edit_content on that module's css";
    if (item.severity === "warning") {
      return {
        ruleId: `${LAYOUT_CHECK_ID}/clipped-text`,
        severity: "warning" as const,
        pageId: page.pageId,
        message: cap(
          `Code listing scrolls sideways: ${where} cuts its lines by ${atWidths(cuts)} (${overflowNote(item)}${boxes}), "${item.text}". ` +
            "A multi-line listing may scroll; if visitors should read it without scrolling, let its lines wrap (white-space: pre-wrap).",
          1000,
        ),
        fix,
      };
    }
    return {
      ruleId: `${LAYOUT_CHECK_ID}/clipped-text`,
      severity: "error" as const,
      pageId: page.pageId,
      message: cap(
        `Clipped text: ${where} cuts "${item.text}" by ${atWidths(cuts)} (${overflowNote(item)}${boxes}). ` +
          `Next step: ${nextStep}: ${WRAP_HINT}; then screenshot_page that section by selector at 412 and 1280 to see it fit.`,
        1000,
      ),
      fix,
    };
  });
}

function pageWiderFinding(page: RenderedPage, names: ReadonlyMap<string, string>): Finding[] {
  const wider: { width: number; px: number }[] = [];
  const culprits = new Map<string, PageOverflowItem>();
  for (const { width, measurement } of page.layout.widths) {
    const over = measurement.pageOverflow;
    if (!over) continue;
    wider.push({ width, px: over.px });
    for (const c of over.culprits) {
      const key = `${c.moduleId ?? ""}|${c.selector}`;
      const known = culprits.get(key);
      if (!known || c.px > known.px) culprits.set(key, c);
    }
  }
  if (wider.length === 0) return [];
  const named = [...culprits.values()].sort((a, b) => b.px - a.px).slice(0, 3);
  const what =
    named.length > 0
      ? `; what reaches past the edge: ${named
          .map((c) => `\`${c.selector}\` in ${moduleLabel(c.moduleId, names)} (${c.px}px)`)
          .join(", ")}`
      : "";
  const moduleId = named.find((c) => c.moduleId !== null)?.moduleId ?? null;
  const nextStep =
    moduleId === null
      ? "grep_content for that selector in the layout or template CSS"
      : "edit_content on that module's css";
  return [
    {
      ruleId: `${LAYOUT_CHECK_ID}/page-wider-than-screen`,
      severity: "error",
      pageId: page.pageId,
      message: cap(
        `Page wider than the screen: the page scrolls sideways by ${atWidths(wider)}${what}. ` +
          `Next step: ${nextStep}: keep it within the screen at every width (max-width: 100%, min-width: 0 on grid and flex children, let long words wrap).`,
        1000,
      ),
      fix:
        moduleId === null
          ? {
              tool: "grep_content",
              hint: "find the element's selector in the layout or template CSS and keep it within the screen at every width",
            }
          : {
              tool: "edit_content",
              hint: "edit the module's css so the element stays within the screen at every width (max-width: 100%, min-width: 0, let long words wrap)",
            },
    },
  ];
}

/** Build the core check. */
export function createLayoutCheck(sources: LayoutSources): RenderedCheck {
  return {
    id: LAYOUT_CHECK_ID,
    title: "Layout",
    scope: "rendered",
    async run({ pages }) {
      const names = new Map((await sources.modules()).map((m) => [m.id, m.displayName]));
      return pages.flatMap((page) => [
        ...clippedFindings(page, names),
        ...pageWiderFinding(page, names),
      ]);
    },
  };
}
