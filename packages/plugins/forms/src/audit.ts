// SPDX-License-Identifier: MPL-2.0

/**
 * The forms check of a Stage audit (#1829): every form module of the
 * staged site against the registered definitions.
 *
 * The gateway accepts exactly the registered fields of a form, and the
 * module decides what visitors send. A form whose module changed after
 * `save_forms`, or that was never registered, refuses every visitor —
 * and nobody would notice before a lost enquiry. So a difference is an
 * `error`, which blocks Publish live until the AI registers the fields or
 * fixes the markup.
 *
 * Runs once per Stage on the main line (what the staged build was
 * rendered from) and reads every module: the check is site-wide by
 * nature, and a module carries no index of the forms in it.
 */

import type { PluginAuditFinding } from "@caelo-cms/plugin-sdk";
import { type ExtractedForm, extractForms, fieldDifferences, sameFields } from "./contract.js";
import { carriesForm, type RegisteredForm } from "./write-hints.js";

/** A module as `modules.list` returns it (the fields read here). */
export interface AuditModule {
  readonly id: string;
  readonly slug: string;
  readonly html: string;
}

/** A registered definition. */
export interface AuditDefinition extends RegisteredForm {
  readonly slug: string;
}

const SAVE_HINT =
  "call save_forms with the module's id (the site then accepts exactly the fields the markup sends)";

/**
 * The findings for the staged modules and definitions.
 *
 * @param modules - every module of the staged site
 * @param definitions - every registered form
 */
export function formFindings(
  modules: readonly AuditModule[],
  definitions: readonly AuditDefinition[],
): PluginAuditFinding[] {
  const findings: PluginAuditFinding[] = [];
  const registered = new Map(definitions.map((d) => [d.slug, d]));
  const shown = new Map<string, { module: AuditModule; form: ExtractedForm }>();

  for (const module of modules) {
    if (!carriesForm(module.html)) continue;
    for (const form of extractForms(module.html)) {
      const where = `the form "${form.slug}" in the module "${module.slug}"`;
      if (form.problems.length > 0) {
        findings.push({
          rule: "form-markup",
          severity: "error",
          message: `Form cannot be sent: ${where} ${form.problems.slice(0, 2).join(" ")}`,
          fix: { tool: "update_modules_many", hint: "fix the markup, then call save_forms" },
        });
        continue;
      }
      const other = shown.get(form.slug);
      if (other && !sameFields(other.form.fields, form.fields)) {
        findings.push({
          rule: "form-slug-clash",
          severity: "error",
          message: `Two forms, one name: the modules "${other.module.slug}" and "${module.slug}" both carry a form "${form.slug}" with different fields, and the site can accept only one of them. Give one form its own slug, or make both send the same fields.`,
          fix: {
            tool: "update_modules_many",
            hint: "rename one form's data-caelo-form, then call save_forms for it",
          },
        });
        continue;
      }
      shown.set(form.slug, { module, form });
      const known = registered.get(form.slug);
      if (!known) {
        findings.push({
          rule: "form-not-registered",
          severity: "error",
          message: `Form not registered: ${where} is not registered, so the site refuses every message sent through it.`,
          fix: { tool: "save_forms", hint: `${SAVE_HINT}: moduleIds ["${module.id}"]` },
        });
      } else if (!sameFields(form.fields, known.fields)) {
        findings.push({
          rule: "form-fields-differ",
          severity: "error",
          message: `Form fields changed: ${where} no longer matches its registered fields (${fieldDifferences(form.fields, known.fields).join("; ")}), so the site refuses what visitors send.`,
          fix: { tool: "save_forms", hint: `${SAVE_HINT}: moduleIds ["${module.id}"]` },
        });
      } else if (form.mailAnswers !== known.mailAnswers) {
        findings.push({
          rule: "form-mail-differs",
          severity: "error",
          message: `Form mail setting changed: ${where} says ${form.mailAnswers ? `the team's mails carry the answers` : `the team's mails only announce a message`}, but the registered form says otherwise, so the mails would not do what the markup says.`,
          fix: { tool: "save_forms", hint: `${SAVE_HINT}: moduleIds ["${module.id}"]` },
        });
      }
    }
  }

  for (const d of definitions) {
    if (shown.has(d.slug)) continue;
    findings.push({
      rule: "form-unused",
      severity: "warning",
      message: `Form without a module: the registered form "${d.slug}" is in no module any more, yet the site still accepts messages for it.`,
      fix: { tool: "delete_forms", hint: `delete it: slugs ["${d.slug}"]` },
    });
  }
  return findings;
}
