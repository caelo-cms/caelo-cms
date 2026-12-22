// SPDX-License-Identifier: MPL-2.0

/**
 * The clipped-text part of a `screenshot_page` result: one line per box
 * that cuts a text line, at the captured width, so the AI sees what the
 * Stage's `layout` check would block (quality/checks/layout.ts) before it
 * stages. A one-line pill cut by a few pixels is easy to miss in a picture,
 * especially in a viewport capture that does not show the section
 * (real-AI suite, 2026-12-02); a sentence naming it is not. A truncation
 * the visitor sees (an ellipsis) is named as information: it blocks
 * nothing. Quoted page text is marked as untrusted site data.
 */

import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import {
  type ClippedTextItem,
  type ClippedTextMeasurement,
  type ExecutionContext,
  siteData,
} from "@caelo-cms/shared";

/** A capture's measurement, or why there is none. */
export type ClippedTextResult =
  | { readonly ok: true; readonly measurement: ClippedTextMeasurement }
  | { readonly ok: false; readonly message: string };

/** Lines shown at most; the rest is counted. */
const MAX_LINES = 8;

function moduleName(id: string | null, names: ReadonlyMap<string, string>): string {
  if (id === null) return "layout/template markup";
  const name = names.get(id);
  return name ? `module "${name}" (${id})` : `module ${id}`;
}

function boxName(item: ClippedTextItem, names: ReadonlyMap<string, string>): string {
  const inside = item.component ? ` inside <${item.component}>` : "";
  return `\`${item.selector}\`${inside} in ${moduleName(item.moduleId, names)}`;
}

function itemLine(
  item: ClippedTextItem,
  width: number,
  names: ReadonlyMap<string, string>,
): string {
  const boxes = item.count > 1 ? ` (${item.count} boxes)` : "";
  const where = boxName(item, names);
  const text = siteData(`"${item.text}"`);
  if (item.severity === "info") {
    return `- truncated with an ellipsis (${item.overflow}, the designer's choice; blocks nothing): ${where}, ${item.px}px at ${width}${boxes}: ${text}`;
  }
  if (item.severity === "warning") {
    return `- code listing scrolls: ${where}, ${item.px}px at ${width}${boxes}: fine for a multi-line listing`;
  }
  const edge = item.axis === "y" ? " below the box's bottom (a fixed height)" : "";
  return `- clipped text: ${where}, ${item.px}px${edge} at ${width}${boxes}: ${text}`;
}

/**
 * The report appended to a screenshot result. Pure.
 *
 * @param result - the capture's measurement.
 * @param width - the width the page was captured at (CSS px), as the
 *   result's other sentences name it; null when the capture did not say.
 * @param names - module id → display name, for the modules it names.
 * @returns text starting with a line break, never empty: a capture that
 *   found nothing says so, so a fix can be confirmed.
 */
export function clippedTextReport(
  result: ClippedTextResult,
  capturedWidth: number | null,
  names: ReadonlyMap<string, string>,
): string {
  if (!result.ok) {
    const at = capturedWidth === null ? "" : ` at ${capturedWidth}px`;
    return `\nClipped text: not measured${at} (${result.message}).`;
  }
  const width = capturedWidth ?? result.measurement.viewportWidth;
  const { clipped, pageOverflow } = result.measurement;
  const lines: string[] = [];
  // The page's own width first: it is one fix that can move every box.
  if (pageOverflow) {
    const what = pageOverflow.culprits
      .slice(0, 3)
      .map((c) => `\`${c.selector}\` in ${moduleName(c.moduleId, names)} (${c.px}px)`)
      .join(", ");
    lines.push(
      `- page wider than the screen by ${pageOverflow.px}px at ${width}${what ? `: ${what} reach past the edge` : ""}`,
    );
  }
  for (const item of clipped) lines.push(itemLine(item, width, names));
  const errors = clipped.some((c) => c.severity === "error") || pageOverflow !== null;
  // A measurement that stopped early vouches for nothing past where it
  // stopped: never a confirmation, and said alongside what it found
  // (Codex on fb4403518).
  const partial = result.measurement.truncated
    ? `\n- measured incompletely at ${width}px: the page has more elements than the measurement reads (50,000 outside inline SVG) or cuts text in more boxes than it lists, so boxes past those were not checked; screenshot the section you changed by selector to check it`
    : "";
  if (lines.length === 0) {
    return partial
      ? `\nClipped text: not confirmed at ${width}px.${partial}`
      : `\nText fits its boxes at ${width}px (nothing clipped, no sideways scroll).`;
  }
  const shown = lines.slice(0, MAX_LINES);
  const more =
    (lines.length > MAX_LINES ? `\n- and ${lines.length - MAX_LINES} more` : "") + partial;
  const head = errors
    ? `\nCut off at ${width}px (a Stage blocks this as layout/clipped-text or layout/page-wider-than-screen). Fix it with edit_content on the module's css: let the text wrap (white-space: normal; overflow-wrap: anywhere) or give the box room at every width, and let a fixed-height box grow (min-height); then re-screenshot that section by selector at both widths:`
    : `\nAt ${width}px:`;
  return `${head}\n${shown.join("\n")}${more}`;
}

/**
 * Display names of the modules a measurement names, read as the chat sees
 * them (its branch's own modules included). The names only make the lines
 * easier to read: a module the read cannot name (deleted meanwhile, a read
 * that failed) is shown by its id, which is what edit_content takes.
 */
export async function clippedTextModuleNames(
  deps: { readonly registry: OperationRegistry; readonly adapter: DatabaseAdapter },
  ctx: ExecutionContext,
  result: ClippedTextResult,
): Promise<Map<string, string>> {
  if (!result.ok) return new Map();
  const { clipped, pageOverflow } = result.measurement;
  const ids = [
    ...new Set(
      [...clipped, ...(pageOverflow?.culprits ?? [])]
        .map((c) => c.moduleId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (ids.length === 0) return new Map();
  const r = await execute(deps.registry, deps.adapter, ctx, "modules.list", {
    moduleIds: ids,
  }).catch(() => null);
  if (!r?.ok) return new Map();
  const { modules } = r.value as { modules: { id: string; displayName: string }[] };
  return new Map(modules.map((m) => [m.id, m.displayName]));
}
