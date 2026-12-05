// SPDX-License-Identifier: MPL-2.0

/**
 * Write hints (core's `writeHintsOperation` hook, epic #1893): when the AI
 * writes a module that shows a rating, it hears in the same tool result
 * what will not work — a page without its rating, or stars that do
 * nothing. The Stage check `plugin-module-contract` asks the same about
 * copies made from an older version of the template.
 *
 * The checks follow the template (`data.ts`) and the vote contract
 * (`runtime.ts`), on the markup as STORED (`{{page.id}}` is still template
 * text here). Simple scans, not a parser: the runtime still warns on the
 * rendered page.
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import { RATING_SUMMARY_SOURCE, RATING_TEMPLATE } from "./data.js";
import { RATINGS_CONTRACT as C } from "./runtime.js";

const SOURCE = RATING_SUMMARY_SOURCE.name;
/** The Web Component of ratings 1.x, which nothing defines any more. */
export const OLD_COMPONENT_RE = /<caelo-rating\b/i;
const VOTE_RE = new RegExp(`<[a-z][a-z0-9]*\\b[^>]*\\b${C.vote}\\b[^>]*>`, "i");
const PAGE_ID_RE = /\bdata-page-id\s*=\s*"([^"]*)"/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasAttr(html: string, attr: string): boolean {
  return new RegExp(`[\\s"']${attr}(?=[\\s=>/])`, "i").test(html);
}

/** Whether `{{#rating_summary}}` sits inside another `{{#…}}`/`{{^…}}` section. */
function sourceIsNested(html: string, at: number): boolean {
  let depth = 0;
  for (const m of html.slice(0, at).matchAll(/\{\{([#^/])[^}]*\}\}/g)) {
    depth += m[1] === "/" ? -1 : 1;
  }
  return depth > 0;
}

const COPY_TEMPLATE = `insert_module_template (plugin 'ratings', template '${RATING_TEMPLATE}')`;

/** The hints for one module's markup; empty when it shows no rating. */
export function ratingsModuleHints(html: string): string[] {
  const old = OLD_COMPONENT_RE.test(html);
  const isRating =
    old || VOTE_RE.test(html) || hasAttr(html, C.section) || html.includes(`{{#${SOURCE}}}`);
  if (!isRating) return [];
  if (old) {
    return [
      `This module uses the <caelo-rating> element of an older ratings version, which shows nothing any more. Replace it: copy the rating with ${COPY_TEMPLATE}, place the copy where this module is placed, then remove this module with remove_module_from.`,
    ];
  }
  const out: string[] = [];
  const at = html.indexOf(`{{#${SOURCE}}}`);
  if (at === -1 || !html.includes(`{{/${SOURCE}}}`)) {
    out.push(
      `The rating module shows no rating: keep the {{#${SOURCE}}}…{{/${SOURCE}}} section of the template (fields count, average_whole, average_tenth, half_stars), or copy the template again with ${COPY_TEMPLATE}.`,
    );
  } else if (sourceIsNested(html, at)) {
    out.push(
      `Move {{#${SOURCE}}} out of the {{#…}} section around it, directly into an element: only a top-level section is refreshed after the votes are recounted.`,
    );
  }
  const vote = VOTE_RE.exec(html);
  if (!vote) {
    out.push(
      `The rating module has no star buttons (an element with ${C.vote} data-page-id="{{page.id}}" hidden): visitors cannot rate. Keep the vote part of the template.`,
    );
    return out;
  }
  const pageId = PAGE_ID_RE.exec(vote[0])?.[1];
  if (pageId === undefined || (pageId !== "{{page.id}}" && !UUID_RE.test(pageId))) {
    out.push(`Put data-page-id="{{page.id}}" on the ${C.vote} element: it names the rated page.`);
  } else if (UUID_RE.test(pageId)) {
    out.push(
      `The star buttons name one page by id, so every vote lands on that page wherever the module is placed. Use data-page-id="{{page.id}}".`,
    );
  }
  const missing: string[] = [];
  for (const score of [1, 2, 3, 4, 5]) {
    if (!new RegExp(`<button\\b[^>]*\\b${C.score}="${score}"`, "i").test(html))
      missing.push(`<button type="button" ${C.score}="${score}">`);
  }
  if (!hasAttr(html, C.status)) missing.push(`an element with ${C.status} for the outcome`);
  const messages = [C.busy, C.sent, C.error].filter((a) => !hasAttr(html, a));
  if (messages.length > 0)
    missing.push(`inside it ${messages.map((a) => `<span ${a} hidden>…</span>`).join(", ")}`);
  if (missing.length > 0) {
    out.push(
      `The star buttons are missing ${missing.join("; ")}. Without them visitors cannot rate or do not see that the vote was taken.`,
    );
  }
  return out.slice(0, 5);
}

/** The hints for a batch of writes (core shows at most five). */
export function writeHints(writes: ReadonlyArray<PluginWrite>): string[] {
  const out: string[] = [];
  for (const w of writes) {
    if (w.kind !== "module") continue;
    for (const hint of ratingsModuleHints(w.html)) if (!out.includes(hint)) out.push(hint);
  }
  return out.slice(0, 5);
}
