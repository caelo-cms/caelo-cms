// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — module templates: modules a plugin ships for the AI
 * to copy into the site (`insert_module_template`, docs/plugin-page-data.md
 * "Module templates").
 *
 * A template must pass as a module before the plugin runs: the loader
 * checks every template when it registers the plugin, and the submission
 * of a runtime-installed plugin checks them before the Owner approves it.
 * The checks are the ones `modules.create` runs; they live in admin-core,
 * which hands them in through {@link setModuleTemplateValidator}. A load
 * without a validator fails loudly (CLAUDE.md §2, no fallbacks).
 *
 * The copy belongs to the site. Its row remembers the template's digest
 * ({@link moduleTemplateDigest}); a running template with another digest
 * is offered as an update, never applied.
 */

import { createHash } from "node:crypto";
import type { PluginModuleTemplate } from "@caelo-cms/plugin-sdk";
import { isPluginDisabled, loadedPlugins } from "../dispatch.js";
import { stableJson } from "./declarations.js";

/**
 * The checks a template must pass: problems as sentences, none when it
 * would be accepted as a module.
 *
 * @param plugin.sources - the plugin's own list source names, which the
 *   template's sections may iterate before they are registered.
 */
export type ModuleTemplateValidator = (
  template: PluginModuleTemplate,
  plugin: { readonly slug: string; readonly sources: ReadonlySet<string> },
) => readonly string[];

let validator: ModuleTemplateValidator | null = null;

/** Set (or, in a test, clear) the checks templates must pass. admin-core sets it with its ops. */
export function setModuleTemplateValidator(v: ModuleTemplateValidator | null): void {
  validator = v;
}

/** The definition parts the checks read. */
interface TemplateDefinition {
  readonly slug: string;
  readonly moduleTemplates?: ReadonlyArray<PluginModuleTemplate>;
  readonly listSources?: ReadonlyArray<{ readonly name: string }>;
}

/** Every problem of a plugin's templates, each prefixed with the template's name. */
export function moduleTemplateProblems(def: TemplateDefinition): string[] {
  const templates = def.moduleTemplates ?? [];
  if (templates.length === 0) return [];
  if (validator === null) {
    throw new Error(
      `plugin "${def.slug}" ships module templates, but no module template validator is set (admin-core sets it when it registers its operations)`,
    );
  }
  const sources = new Set((def.listSources ?? []).map((s) => s.name));
  const out: string[] = [];
  for (const t of templates) {
    for (const p of validator(t, { slug: def.slug, sources })) out.push(`${t.name}: ${p}`);
  }
  return out;
}

/** Throw when a template would not pass as a module (load, submission). */
export function assertModuleTemplates(def: TemplateDefinition): void {
  const problems = moduleTemplateProblems(def);
  if (problems.length === 0) return;
  throw new Error(
    `plugin "${def.slug}" ships module templates that would not pass as modules: ${problems.join("; ")}`,
  );
}

/** sha256 (hex) of a template as shipped: what a copy remembers. */
export function moduleTemplateDigest(template: PluginModuleTemplate): string {
  return createHash("sha256").update(stableJson(template), "utf8").digest("hex");
}

/** A template of a running plugin. */
export interface RunningModuleTemplate {
  readonly pluginId: string;
  readonly pluginSlug: string;
  readonly pluginVersion: string;
  readonly template: PluginModuleTemplate;
  readonly digest: string;
}

/** The templates of every running plugin (or of `slug` only), by plugin and name. */
export function runningModuleTemplates(slug?: string): RunningModuleTemplate[] {
  return loadedPlugins
    .all()
    .filter((lp) => (slug === undefined || lp.slug === slug) && !isPluginDisabled(lp.slug))
    .flatMap((lp) =>
      (lp.definition.moduleTemplates ?? []).map((template) => ({
        pluginId: lp.pluginId,
        pluginSlug: lp.slug,
        pluginVersion: lp.version,
        template,
        digest: moduleTemplateDigest(template),
      })),
    )
    .sort((a, b) =>
      a.pluginSlug === b.pluginSlug
        ? a.template.name.localeCompare(b.template.name)
        : a.pluginSlug.localeCompare(b.pluginSlug),
    );
}
