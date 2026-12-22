// SPDX-License-Identifier: MPL-2.0

/**
 * Write hints (core's `writeHintsOperation` hook): when the AI writes a
 * module that carries a form, it hears in the same tool result what the
 * runtime cannot bind to and what the site would refuse — before a
 * visitor meets a form that does nothing (#1829).
 *
 * The checks follow `contract.ts`. They read the module markup as STORED
 * (`{{site_text.*}}` and `{{page.id}}` are still template text) and are
 * matched with attribute scans: they are advice, and the runtime still
 * warns on the rendered page, the Stage audit still blocks a form whose
 * fields are not registered.
 */

import type { PluginWrite } from "@caelo-cms/plugin-sdk";
import {
  attributesOf,
  FORMS_CONTRACT as C,
  type ExtractedForm,
  extractForms,
  type FormFieldDef,
  fieldDifferences,
  sameFields,
} from "./contract.js";

/** A registered form, as the hints and the Stage audit compare it with the markup. */
export interface RegisteredForm {
  readonly fields: readonly FormFieldDef[];
  /** Whether its mails carry the answers (`data-form-mail="answers"` when saved). */
  readonly mailAnswers: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORM_OPEN_RE = /<form\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;

/** Attributes whose values a visitor reads or hears. */
const VISIBLE_ATTRS = ["aria-label", "placeholder", "title", "alt"];

/** Whether the markup carries a form of this plugin. */
export function carriesForm(html: string): boolean {
  return /\bdata-caelo-form\b/i.test(html);
}

/**
 * The visible texts of the markup written out rather than read from a site
 * text or a field: text runs between tags and the values of
 * {@link VISIBLE_ATTRS}. A linear scan, no backtracking.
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

function hasAttr(html: string, attr: string): boolean {
  return new RegExp(`[\\s"']${attr}(?=[\\s=>/])`, "i").test(html);
}

/**
 * The hints for one module's markup; empty when it carries no form.
 *
 * @param registered - the definitions on the main line, by slug (a form
 *   saved in this chat but not staged yet is not among them)
 */
export function formModuleHints(
  html: string,
  moduleId: string | null,
  registered: ReadonlyMap<string, RegisteredForm>,
): string[] {
  if (!carriesForm(html)) return [];
  const out: string[] = [];
  const forms = extractForms(html);
  for (const form of forms) for (const p of form.problems) out.push(p);

  for (const m of html.matchAll(FORM_OPEN_RE)) {
    const attrs = attributesOf(m[1] ?? "");
    if (!attrs.has(C.form)) continue;
    const slug = attrs.get(C.form) ?? "";
    if (!attrs.has("hidden")) {
      out.push(
        `Add hidden to <form ${C.form}="${slug}">: the plugin shows the form once it can send it, so a visitor without JavaScript sees no form that does nothing.`,
      );
    }
    // A missing or broken page id is one of the form's problems (contract.ts).
    const pageId = attrs.get(C.pageId) ?? "";
    if (UUID_RE.test(pageId)) {
      out.push(
        `Write ${C.pageId}="{{page.id}}" instead of one page's id on <form ${C.form}="${slug}">: then one module serves every page it is placed on.`,
      );
    }
  }

  const missing: string[] = [];
  if (!/\btype\s*=\s*["']submit["']/i.test(html)) missing.push('a button type="submit"');
  if (!hasAttr(html, C.status)) missing.push(`an element with ${C.status} for the outcome`);
  if (!hasAttr(html, C.sent) || !hasAttr(html, C.error)) {
    missing.push(
      `the two messages inside it, <span ${C.sent} hidden>…</span> and <span ${C.error} hidden>…</span>`,
    );
  }
  if (missing.length > 0) {
    out.push(
      `The form is missing ${missing.join("; ")}. Without them the plugin keeps the form hidden.`,
    );
  } else if (!hasAttr(html, C.busy)) {
    // #1864 — the spam check runs in the visitor's browser before the
    // message leaves, which can take seconds on a phone.
    out.push(
      `Add <span ${C.busy} hidden>{{site_text.<key>}}</span> ("Sending…") inside ${C.status}: the plugin shows it while the message is on its way, so a visitor never waits at a button that seems dead.`,
    );
  }

  const literals = literalTexts(html);
  if (literals.length > 0) {
    const shown = literals
      .slice(0, 4)
      .map((t) => JSON.stringify(t))
      .join(", ");
    out.push(
      `Word every visible text with {{site_text.<key>}} (keys in the site-texts list, added with patch_list_items_many), never literal text: ${shown} would show in every language of the site as written.`,
    );
  }

  const unregistered = forms.filter((f) => {
    if (f.problems.length > 0) return false;
    const known = registered.get(f.slug);
    return !known || !sameFields(f.fields, known.fields) || known.mailAnswers !== f.mailAnswers;
  });
  if (unregistered.length > 0) {
    const names = unregistered.map((f) => {
      const known = registered.get(f.slug);
      const diff = known ? registrationDifferences(f, known) : [];
      return `"${f.slug}"${diff.length > 0 ? ` (${diff.join("; ")})` : ""}`;
    });
    out.push(
      `Register the fields of ${names.join(", ")} with save_forms${moduleId ? ` (moduleIds ["${moduleId}"])` : ""} unless you did after this change: the site accepts only registered fields and refuses everything else visitors send.`,
    );
  }
  return out;
}

/** How a form's markup differs from its registration, in words for the AI. */
export function registrationDifferences(form: ExtractedForm, known: RegisteredForm): string[] {
  const out = fieldDifferences(form.fields, known.fields);
  if (form.mailAnswers !== known.mailAnswers)
    out.push(
      form.mailAnswers
        ? `${C.mail}="answers" is new: the mails would carry the answers`
        : `the mails would no longer carry the answers`,
    );
  return out;
}

/** The slugs of the forms in a batch of writes (the definitions the hints read). */
export function formSlugsOf(writes: ReadonlyArray<PluginWrite>): string[] {
  const out = new Set<string>();
  for (const w of writes) {
    if (w.kind !== "module" || !carriesForm(w.html)) continue;
    for (const f of extractForms(w.html)) if (f.slug !== "") out.add(f.slug);
  }
  return [...out];
}

/** The hints for a batch of writes (core shows at most five). */
export function writeHints(
  writes: ReadonlyArray<PluginWrite>,
  registered: ReadonlyMap<string, RegisteredForm>,
): string[] {
  const out: string[] = [];
  for (const w of writes) {
    if (w.kind !== "module") continue;
    for (const hint of formModuleHints(w.html, w.moduleId, registered)) {
      if (!out.includes(hint)) out.push(hint);
    }
  }
  return out.slice(0, 5);
}
