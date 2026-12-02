// SPDX-License-Identifier: MPL-2.0

/**
 * The core `layout` check: text cut off inside its box, and a page wider
 * than the screen, on the pages the audit browser rendered. A rendered
 * check (check.ts `RenderedCheck`): the measurement is the audit browser's
 * (quality/layout-measure.ts, `measureClippedText` in @caelo-cms/shared),
 * taken at Lighthouse's mobile width and at 1280px after each page's
 * Lighthouse runs, once the page settled; this file only turns it into
 * findings.
 *
 * Rules:
 *   - `layout/clipped-text`  a text line runs past the edge of a box that
 *     hides or scrolls it, or below a fixed-height box that hides it
 *     (error); a multi-line `<pre>` listing the visitor can scroll is a
 *     warning. A truncation the visitor sees (`text-overflow: ellipsis`,
 *     `line-clamp`) is the designer's choice and no finding:
 *     `screenshot_page` names it as information.
 *   - `layout/page-wider-than-screen`  the page scrolls sideways (error)
 *
 * One finding per page, module, selector and edge (the three cards of a
 * grid are one finding), with the pixels cut at each width: the fix is one
 * CSS change in that module. A page's findings are capped so the audit
 * stays inside the runner's bound (runner.ts `MAX_FINDINGS_PER_CALL`); the
 * last one counts the rest. The quoted page text is marked as untrusted
 * site data (`<site-data>`): a page can carry text a visitor wrote.
 */

import { type ClippedTextItem, type PageOverflowItem, siteData } from "@caelo-cms/shared";
import type { RenderedCheck, RenderedPage } from "./check.js";
import type { Finding } from "./findings.js";
import { MAX_FINDINGS_PER_CALL } from "./runner.js";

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
const HEIGHT_HINT =
  "let the box grow with its text (min-height instead of a fixed height or max-height); if the cut is a deliberate excerpt, truncate with line-clamp, which shows an ellipsis";

function overflowNote(item: ClippedTextItem): string {
  if (item.overflow === "page") return "<html> or <body> hide what runs past the screen's edge";
  return `overflow-${item.axis}: ${item.overflow}`;
}

/** Where the box sits: its selector, the plugin component holding it, its module. */
function whereOf(item: ClippedTextItem, names: ReadonlyMap<string, string>): string {
  const inComponent = item.component
    ? ` inside the plugin component <${item.component}> (its own CSS; give the component room in the module's css instead)`
    : "";
  return `\`${item.selector}\`${inComponent} in ${moduleLabel(item.moduleId, names)}`;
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
      // A visible ellipsis is the designer's truncation, not a gate finding.
      if (item.severity === "info") continue;
      const key = [
        item.moduleId,
        item.component,
        item.selector,
        item.axis,
        item.severity,
        item.overflow,
      ].join("|");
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
    const where = whereOf(item, names);
    const boxes = count > 1 ? `, ${count} boxes` : "";
    const hint = item.axis === "y" ? HEIGHT_HINT : WRAP_HINT;
    const quoted = siteData(`"${item.text}"`);
    const fix =
      item.moduleId === null
        ? {
            tool: "grep_content",
            hint: cap(`find \`${item.selector}\` in the layout or template CSS, then ${hint}`, 500),
          }
        : { tool: "edit_content", hint: cap(`edit the module's css: ${hint}`, 500) };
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
          `Code listing scrolls sideways: ${where} cuts its lines by ${atWidths(cuts)} (${overflowNote(item)}${boxes}), ${quoted}. ` +
            "A multi-line listing may scroll; if visitors should read it without scrolling, let its lines wrap (white-space: pre-wrap).",
          1000,
        ),
        fix,
      };
    }
    const how = item.axis === "y" ? "hides the end of" : "cuts";
    const edge = item.axis === "y" ? " below its bottom edge" : "";
    return {
      ruleId: `${LAYOUT_CHECK_ID}/clipped-text`,
      severity: "error" as const,
      pageId: page.pageId,
      message: cap(
        `Clipped text: ${where} ${how} ${quoted} by ${atWidths(cuts)}${edge} (${overflowNote(item)}${boxes}). ` +
          `Next step: ${nextStep}: ${hint}; then screenshot_page that section by selector at 412 and 1280 to see it fit.`,
        1000,
      ),
      fix,
    };
  });
}

/**
 * At most `limit` findings for one page: the last one kept counts the rest,
 * so nothing goes missing and the audit never trips the runner's bound.
 */
function capped(findings: Finding[], limit: number): Finding[] {
  if (findings.length <= limit) return findings;
  const kept = findings.slice(0, limit);
  const last = kept[limit - 1] as Finding;
  const note = ` (And ${findings.length - limit} more clipped boxes on this page: fix these first, then the next Stage names the rest.)`;
  kept[limit - 1] = { ...last, message: `${cap(last.message, 1000 - note.length)}${note}` };
  return kept;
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
      // Every page keeps room for its page-width finding; together they
      // stay under the runner's bound however many pages were measured.
      const perPage = Math.max(
        2,
        Math.floor(MAX_FINDINGS_PER_CALL / Math.max(1, pages.length)) - 1,
      );
      return pages.flatMap((page) => [
        ...capped(clippedFindings(page, names), perPage - 1),
        ...pageWiderFinding(page, names),
      ]);
    },
  };
}
