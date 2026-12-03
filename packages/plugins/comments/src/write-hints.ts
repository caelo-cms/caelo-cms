// SPDX-License-Identifier: MPL-2.0

/**
 * Write hints (core's `writeHintsOperation` hook, #1511, epic #1893): when
 * the AI writes a module that shows comments, it hears in the same tool
 * result what will not work — before a visitor finds a form that does
 * nothing or a page without its comments. The Stage check
 * `plugin-module-contract` asks the same question about copies made from
 * an older version of the template.
 *
 * The checks follow the template (`data.ts`) and the form contract
 * (`runtime.ts`). They read the module markup as STORED, so `{{page.id}}`
 * and `{{#approved_comments}}` are still template text here, which is what
 * they check for. Markup is matched with simple scans, not parsed: the
 * hints are advice to the AI, and the runtime still warns on the rendered
 * page.
 *
 * The template shows the newest comments open and the older ones in a
 * `<details>` (epic #1893 decision 10): two windows over the source,
 * `{{#approved_comments.first_10}}` and `{{#approved_comments.after_10}}`,
 * each with a `{{#approved_comments}}` loop inside. A copy may keep one
 * plain loop instead (every comment open); what it may not do is leave
 * comments out (windows that do not meet) or nest the loop in another
 * section, which the plugin-data tick could not refresh.
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import { APPROVED_COMMENTS_SOURCE, COMMENT_SECTION_TEMPLATE, OPEN_COMMENTS } from "./data.js";
import { COMMENTS_CONTRACT as C } from "./runtime.js";

const SOURCE = APPROVED_COMMENTS_SOURCE.name;
/** The comments placeholder of comments 1.x, which the build no longer fills. */
export const OLD_PLACEHOLDER_RE = /\bdata-caelo-plugin\s*=\s*["']comments["']/i;
const FORM_RE = /<form\b[^>]*\bdata-comment-form\b[^>]*>/i;
const PAGE_ID_RE = /\bdata-page-id\s*=\s*"([^"]*)"/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasAttr(html: string, attr: string): boolean {
  return new RegExp(`[\\s"']${attr}(?=[\\s=>/])`, "i").test(html);
}

function hasName(html: string, name: string): boolean {
  return new RegExp(`\\bname\\s*=\\s*["']${name}["']`, "i").test(html);
}

/** Attributes whose values a visitor reads or hears. */
const VISIBLE_ATTRS = ["aria-label", "placeholder", "title", "alt"];

/**
 * The visible texts of the markup that are written out rather than read
 * from a field: text runs between tags and the values of
 * {@link VISIBLE_ATTRS}. A linear scan over the markup, no backtracking.
 */
function literalTexts(html: string): string[] {
  const out: string[] = [];
  const add = (raw: string) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (text !== "" && !text.includes("{{") && /\p{L}/u.test(text) && !out.includes(text)) {
      out.push(text);
    }
  };
  for (const part of html.split("<")) {
    const close = part.indexOf(">");
    if (close === -1) continue;
    const tag = part.slice(0, close);
    for (const name of VISIBLE_ATTRS) {
      const at = tag.indexOf(`${name}="`);
      if (at === -1 || !/[\s"']/.test(tag[at - 1] ?? "")) continue;
      const end = tag.indexOf('"', at + name.length + 2);
      if (end !== -1) add(tag.slice(at + name.length + 2, end));
    }
    if (!tag.startsWith("!--")) add(part.slice(close + 1));
  }
  return out;
}

const SECTION_TAG_RE = /\{\{\s*([#^/])\s*([a-z][a-z0-9_.]*)\s*\}\}/g;
const WINDOW_RE = new RegExp(`^${SOURCE}\\.(first|after)_([1-9][0-9]{0,2})$`);

/** How the markup shows the approved comments ({@link sourceShown}). */
interface SourceShown {
  /** `{{#approved_comments}}` loops. */
  readonly loops: number;
  /** A loop or a window inside another section (or a loop deeper than its window). */
  readonly nested: boolean;
  /** The comments each well-placed loop shows, by place, newest first: [from, to). */
  readonly ranges: readonly (readonly [number, number])[];
}

/** The approved-comments loops of the markup and the windows around them, in one scan. */
function sourceShown(html: string): SourceShown {
  const open: { name: string; range: readonly [number, number] | null }[] = [];
  const ranges: (readonly [number, number])[] = [];
  let loops = 0;
  let nested = false;
  for (const m of html.matchAll(SECTION_TAG_RE)) {
    const sigil = m[1] as string;
    const name = m[2] as string;
    if (sigil === "/") {
      const at = open.map((o) => o.name).lastIndexOf(name);
      if (at !== -1) open.length = at;
      continue;
    }
    // Not `window`: the plugin validator refuses that name in plugin code.
    const part = WINDOW_RE.exec(name);
    if (part !== null) {
      if (open.length > 0) nested = true;
      const n = Number(part[2]);
      open.push({ name, range: part[1] === "first" ? [0, n] : [n, Number.POSITIVE_INFINITY] });
      continue;
    }
    if (name === SOURCE && sigil === "#") {
      loops += 1;
      const around = open[0]?.range;
      if (open.length === 0) ranges.push([0, Number.POSITIVE_INFINITY]);
      else if (open.length === 1 && around) ranges.push(around);
      else nested = true;
    }
    open.push({ name, range: null });
  }
  return { loops, nested, ranges };
}

/** The first comments (by place) no loop shows, or null when every comment shows. */
function leftOut(ranges: SourceShown["ranges"]): { from: number; to: number } | null {
  let shown = 0;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > shown) return { from: shown, to: from };
    shown = Math.max(shown, to);
  }
  return shown === Number.POSITIVE_INFINITY ? null : { from: shown, to: Number.POSITIVE_INFINITY };
}

/** Whether the markup is a comments module at all (old or new). */
function isCommentsModule(html: string): boolean {
  return (
    OLD_PLACEHOLDER_RE.test(html) ||
    FORM_RE.test(html) ||
    hasAttr(html, C.section) ||
    html.includes(`{{#${SOURCE}}}`) ||
    html.includes(`{{#${SOURCE}.`)
  );
}

const COPY_TEMPLATE = `insert_module_template (plugin 'comments', template '${COMMENT_SECTION_TEMPLATE}')`;

/** The hints for one module's markup; empty when it shows no comments. */
export function commentsModuleHints(html: string): string[] {
  if (!isCommentsModule(html)) return [];
  if (OLD_PLACEHOLDER_RE.test(html)) {
    return [
      `This module uses the comments placeholder of an older comments version, which shows no comments and no form any more. Replace it: copy the comments section with ${COPY_TEMPLATE}, place the copy where this module is placed, then remove this module with remove_module_from.`,
    ];
  }
  const out: string[] = [];

  const shown = sourceShown(html);
  const gap = leftOut(shown.ranges);
  const open = `{{#${SOURCE}.first_${OPEN_COMMENTS}}}`;
  const older = `{{#${SOURCE}.after_${OPEN_COMMENTS}}}`;
  if (shown.loops === 0 || !html.includes(`{{/${SOURCE}}}`)) {
    out.push(
      `The comments module shows no approved comments: keep the template's ${open}…${older}… parts, each with its {{#${SOURCE}}}…{{/${SOURCE}}} loop (fields author_name, content, submitted_at), or copy the template again with ${COPY_TEMPLATE}.`,
    );
  } else if (shown.nested) {
    out.push(
      `Move {{#${SOURCE}}} (and its windows ${open}, ${older}) out of the {{#…}} section around it, directly into an element, with the loop right inside its window: only a top-level section is refreshed when the team approves a comment.`,
    );
  } else if (gap !== null) {
    const which =
      gap.to === Number.POSITIVE_INFINITY
        ? `every comment after the newest ${gap.from}`
        : `comments ${gap.from + 1} to ${gap.to}`;
    out.push(
      `The comments module leaves out ${which}: a {{#${SOURCE}.first_N}} window and an {{#${SOURCE}.after_N}} window need the same N (the template: ${open} open, ${older} inside a <details>), so every approved comment is in the page.`,
    );
  }

  const form = FORM_RE.exec(html);
  if (!form) {
    out.push(
      `The comments module has no comment form (<form ${C.form} data-page-id="{{page.id}}" hidden>): visitors cannot comment. Keep the form of the template.`,
    );
  } else {
    const pageId = PAGE_ID_RE.exec(form[0])?.[1];
    if (pageId === undefined) {
      out.push(
        `Put data-page-id="{{page.id}}" on the <form ${C.form}>: it names the page a comment belongs to.`,
      );
    } else if (UUID_RE.test(pageId)) {
      out.push(
        'The comment form names one page by id, so every comment sent from it lands on that page, wherever the module is placed. Use data-page-id="{{page.id}}".',
      );
    } else if (pageId !== "{{page.id}}") {
      out.push('Set data-page-id="{{page.id}}" on the comment form.');
    }
    const missing: string[] = [];
    if (!hasName(html, C.authorField)) missing.push(`a name field name="${C.authorField}"`);
    if (!hasName(html, C.contentField)) missing.push(`a comment field name="${C.contentField}"`);
    if (!/\btype\s*=\s*["']submit["']/i.test(html)) missing.push('a button type="submit"');
    if (!hasAttr(html, C.status)) missing.push(`an element with ${C.status} for the outcome`);
    const messages = [C.busy, C.sent, C.error].filter((a) => !hasAttr(html, a));
    if (messages.length > 0)
      missing.push(`inside it ${messages.map((a) => `<span ${a} hidden>…</span>`).join(", ")}`);
    if (missing.length > 0) {
      out.push(
        `The comment form is missing ${missing.join("; ")}. Without them visitors cannot send a comment or do not see that it was sent.`,
      );
    }
    // Two fields need two names: a <label> each, or an aria-label(ledby) on the field itself.
    const labels = (html.match(/<label\b/gi) ?? []).length;
    const namedFields = (html.match(/<(?:input|textarea)\b[^>]*\baria-label(?:ledby)?\s*=/gi) ?? [])
      .length;
    if (labels + namedFields < 2) {
      out.push(
        "Give the name and comment fields visible <label>s (a placeholder is no label: screen readers and autofill need one).",
      );
    }
  }

  const literals = literalTexts(html);
  if (literals.length > 0) {
    const shown = literals
      .slice(0, 4)
      .map((t) => JSON.stringify(t))
      .join(", ");
    out.push(
      `Keep every visible text of the comments module in a field ({{heading}}, {{sent_text}}, …) and set its words with update_modules_many: ${shown} is written into the markup, so no language version can translate it.`,
    );
  }
  return out.slice(0, 5);
}

/** The hints for a batch of writes (core shows at most five). */
export function writeHints(writes: ReadonlyArray<PluginWrite>): string[] {
  const out: string[] = [];
  for (const w of writes) {
    if (w.kind !== "module") continue;
    for (const hint of commentsModuleHints(w.html)) if (!out.includes(hint)) out.push(hint);
  }
  return out.slice(0, 5);
}
