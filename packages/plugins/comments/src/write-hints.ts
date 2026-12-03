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
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import { APPROVED_COMMENTS_SOURCE, COMMENT_SECTION_TEMPLATE } from "./data.js";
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

/** Whether `{{#approved_comments}}` sits inside another `{{#…}}`/`{{^…}}` section. */
function sourceIsNested(html: string, at: number): boolean {
  let depth = 0;
  for (const m of html.slice(0, at).matchAll(/\{\{([#^/])[^}]*\}\}/g)) {
    depth += m[1] === "/" ? -1 : 1;
  }
  return depth > 0;
}

/** Whether the markup is a comments module at all (old or new). */
function isCommentsModule(html: string): boolean {
  return (
    OLD_PLACEHOLDER_RE.test(html) ||
    FORM_RE.test(html) ||
    hasAttr(html, C.section) ||
    html.includes(`{{#${SOURCE}}}`)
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

  const at = html.indexOf(`{{#${SOURCE}}}`);
  if (at === -1 || !html.includes(`{{/${SOURCE}}}`)) {
    out.push(
      `The comments module shows no approved comments: keep the {{#${SOURCE}}}…{{/${SOURCE}}} section of the template (fields author_name, content, submitted_at), or copy the template again with ${COPY_TEMPLATE}.`,
    );
  } else if (sourceIsNested(html, at)) {
    out.push(
      `Move {{#${SOURCE}}} out of the {{#…}} section around it, directly into an element: only a top-level section is refreshed when the team approves a comment.`,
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
