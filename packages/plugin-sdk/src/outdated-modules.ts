// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — Stage-audit findings for modules that still hold markup a
 * plugin no longer serves: the placeholder a format-1 static render filled,
 * or the Web Component an older version defined. Nothing renders into it
 * any more, so the pages that show such a module lose what the plugin
 * showed there without a sign. Each placed module becomes an `error`
 * finding of the plugin's `siteAuditOperation`, so Publish live waits
 * until the module is replaced by a copy of the plugin's module template.
 *
 * Pure: the plugin reads the modules (`modules.list`) and where the
 * matching ones show (`modules.list_usage`) through `ctx.cms` and passes
 * both in, so the core operations it calls stay named in its own source.
 */

import type { PluginAuditFinding } from "./audit-finding.js";

/** A module as core's `modules.list` answers it: the parts these findings read. */
export interface OutdatedModuleCandidate {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly html: string;
}

/** Where a module shows, as core's `modules.list_usage` answers it. */
export interface OutdatedModuleUsage {
  readonly moduleId: string;
  /** Pages that place it, counted up to the operation's cap. */
  readonly placementCount: number;
  readonly placementCountCapped: boolean;
  /** A few of those pages' paths. */
  readonly samplePaths: readonly string[];
  /** Slugs of the layouts that place it (every page of the layout shows it). */
  readonly layouts: readonly string[];
  /** Slugs of the modules whose module list holds it. */
  readonly nestedIn: readonly string[];
}

/** What a plugin says about its retired markup. */
export interface OutdatedMarkupRule {
  /** The finding's rule, lower-case kebab words (`comment-section-outdated`). */
  readonly rule: string;
  /** The message's lead before the colon ("Comments missing"). */
  readonly label: string;
  /** Whether a module's stored markup holds the retired markup. */
  readonly matches: (html: string) => boolean;
  /** The retired markup as a person recognises it (`<div data-caelo-plugin="comments">`). */
  readonly markup: string;
  /** What visitors no longer get where the module shows ("no comments and no comment form"). */
  readonly lost: string;
  /** The plugin's slug, as `insert_module_template` takes it. */
  readonly plugin: string;
  /** The module template that replaces the module. */
  readonly template: string;
}

/** Most modules one rule names, each in its own finding; the rest are counted in one more. */
export const OUTDATED_MODULES_NAMED = 20;

/** Most modules one `modules.list_usage` call takes (core's limit). */
export const OUTDATED_MODULES_USAGE_BATCH = 1000;

/** The modules whose markup holds the plugin's retired markup, in the order given. */
export function modulesWithOutdatedMarkup<M extends OutdatedModuleCandidate>(
  modules: readonly M[],
  rule: Pick<OutdatedMarkupRule, "matches">,
): M[] {
  return modules.filter((m) => rule.matches(m.html));
}

/** Cut `text` to `max` characters at a word, marking the cut. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${at > max / 2 ? cut.slice(0, at) : cut}…`;
}

/** Where the module shows, in words; null when nothing places it. */
function whereItShows(u: OutdatedModuleUsage): string | null {
  const parts: string[] = [];
  if (u.placementCount > 0) {
    const count = u.placementCountCapped ? `more than ${u.placementCount}` : `${u.placementCount}`;
    const more = u.placementCountCapped || u.placementCount > u.samplePaths.length ? ", …" : "";
    parts.push(
      `on ${count} page${u.placementCount === 1 && !u.placementCountCapped ? "" : "s"} (${u.samplePaths.join(", ")}${more})`,
    );
  }
  if (u.layouts.length > 0) {
    parts.push(
      `in layout${u.layouts.length === 1 ? "" : "s"} ${u.layouts.join(", ")} (every page that uses ${u.layouts.length === 1 ? "it" : "them"})`,
    );
  }
  if (u.nestedIn.length > 0) parts.push(`inside module ${u.nestedIn.join(", ")}`);
  return parts.length > 0 ? parts.join(" and ") : null;
}

/** The placement of the copy, as `insert_module_template` takes it. */
function placementOf(u: OutdatedModuleUsage): string {
  const layout = u.layouts[0];
  if (layout !== undefined) {
    return `target "layout", targetRef "${layout}"${u.layouts.length > 1 ? " (and each other layout it is in)" : ""}`;
  }
  const page = u.samplePaths[0];
  if (u.placementCount === 1 && !u.placementCountCapped && page !== undefined) {
    return `target "page", targetRef "${page}"`;
  }
  if (u.placementCount > 0) {
    return `target "template" when those pages share a template, else "page" for each`;
  }
  return `no target, then put the copy in its place inside module ${u.nestedIn.join(", ")}`;
}

/**
 * One `error` finding per module that holds the retired markup and shows
 * somewhere (a module nothing places costs no visitor anything), at most
 * {@link OUTDATED_MODULES_NAMED}; past that, one more finding counts the
 * rest. Each names the module, the pages, layouts or modules that show
 * it, and the fix: a copy of the plugin's template in the same place,
 * then the old module removed.
 *
 * @param candidates the modules {@link modulesWithOutdatedMarkup} picked.
 * @param usage `modules.list_usage` of (at most
 *   {@link OUTDATED_MODULES_USAGE_BATCH} of) those modules; a candidate
 *   without usage is counted in the last finding, as not checked.
 */
export function outdatedModuleFindings(
  candidates: readonly OutdatedModuleCandidate[],
  usage: readonly OutdatedModuleUsage[],
  rule: OutdatedMarkupRule,
): PluginAuditFinding[] {
  const usageOf = new Map(usage.map((u) => [u.moduleId, u]));
  const findings: PluginAuditFinding[] = [];
  let unnamed = 0;
  for (const m of candidates) {
    const u = usageOf.get(m.id);
    const where = u ? whereItShows(u) : null;
    if (u && where === null) continue;
    if (!u || findings.length >= OUTDATED_MODULES_NAMED) {
      unnamed += 1;
      continue;
    }
    findings.push({
      rule: rule.rule,
      severity: "error",
      message: clip(
        `${rule.label}: module "${m.displayName}" (${m.slug}) ${where} still holds ${rule.markup} of an older ${rule.plugin} version, which shows nothing any more, so visitors there get ${rule.lost}.`,
        1000,
      ),
      fix: {
        tool: "insert_module_template",
        hint: clip(
          `insert_module_template plugin "${rule.plugin}", template "${rule.template}", ${placementOf(u)}, in the block the old module sits in; carry its words and look over to the copy, then remove the old module "${m.slug}" with remove_module_from.`,
          500,
        ),
      },
    });
  }
  if (unnamed > 0) {
    findings.push({
      rule: rule.rule,
      severity: "error",
      message: `${rule.label}: ${unnamed} more module${unnamed === 1 ? "" : "s"} still hold${unnamed === 1 ? "s" : ""} ${rule.markup} of an older ${rule.plugin} version, so the pages that show them give visitors ${rule.lost}.`,
      fix: {
        tool: "insert_module_template",
        hint: clip(
          `grep_content for ${rule.markup} lists them. Replace each placed one with a copy of template "${rule.template}" (insert_module_template plugin "${rule.plugin}", same place), then remove it with remove_module_from, and Stage again.`,
          500,
        ),
      },
    });
  }
  return findings;
}
