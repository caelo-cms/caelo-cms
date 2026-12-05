// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the core `plugin-module-contract` check: does a
 * module copied from a plugin's template still fit the plugin that runs
 * now (docs/quality-checks.md)?
 *
 * A copy belongs to the site and is never changed by a plugin update. When
 * the running plugin is a newer version than the one the copy was made
 * from, the plugin may expect other markup (a form field it reads, a hook
 * its script needs). The plugin knows; so the check shows each such copy
 * to the plugin's `writeHintsOperation` (kind `module`), as stored on the
 * main line, and every sentence it answers is a finding with the next
 * step. A copy the plugin has nothing to say about passes.
 *
 * Rules:
 *   - `plugin-module-contract/outdated-copy` (error) — the plugin named
 *     what no longer fits.
 *   - `plugin-module-contract/check-failed` (warning) — the plugin could
 *     not answer; its health shows why.
 *   - `plugin-module-contract/limit-reached` (info) — more copies than one
 *     Stage asks about.
 *
 * The plugin calls run in the admin (plugin-module-contract-source.ts);
 * the audit job asks for the answer as one `source` read.
 */

import { truncateKeepingIds } from "@caelo-cms/shared";
import type { SiteCheck } from "./check.js";
import type { Finding } from "./findings.js";

export const PLUGIN_MODULE_CONTRACT_CHECK_ID = "plugin-module-contract";

/** Most copies one Stage asks plugins about. */
export const CONTRACT_CHECK_MAX_COPIES = 25;

/** One copy made from an older plugin version, with what its plugin said. */
export interface ModuleContractCopy {
  readonly moduleId: string;
  readonly displayName: string;
  readonly pluginSlug: string;
  readonly template: string;
  readonly copiedVersion: string;
  readonly runningVersion: string;
  /** The plugin's sentences; empty when the copy fits. */
  readonly hints: readonly string[];
  /** Why the plugin could not answer; null when it did. */
  readonly error: string | null;
}

/** What the check reads. */
export interface ModuleContractSources {
  copies(): Promise<{ readonly copies: readonly ModuleContractCopy[]; readonly more: boolean }>;
}

/** Build the core check over the given source. */
export function createPluginModuleContractCheck(sources: ModuleContractSources): SiteCheck {
  return {
    id: PLUGIN_MODULE_CONTRACT_CHECK_ID,
    title: "Modules copied from plugin templates",
    scope: "site",
    async run() {
      return moduleContractFindings(await sources.copies());
    },
  };
}

/** Map the answer to findings. Pure; exported for tests. */
export function moduleContractFindings(answer: {
  readonly copies: readonly ModuleContractCopy[];
  readonly more: boolean;
}): Finding[] {
  const findings: Finding[] = [];
  for (const c of answer.copies) {
    const what = `"${c.displayName}" (${c.moduleId}), copied from ${c.pluginSlug}'s template "${c.template}" at version ${c.copiedVersion}; ${c.pluginSlug} ${c.runningVersion} runs now`;
    if (c.error !== null) {
      findings.push({
        ruleId: `${PLUGIN_MODULE_CONTRACT_CHECK_ID}/check-failed`,
        severity: "warning",
        message: truncateKeepingIds(
          `Plugin could not check a module: ${what}. ${c.error}. get_plugin shows the plugin's health.`,
          1000,
        ),
      });
      continue;
    }
    if (c.hints.length === 0) continue;
    findings.push({
      ruleId: `${PLUGIN_MODULE_CONTRACT_CHECK_ID}/outdated-copy`,
      severity: "error",
      message: truncateKeepingIds(
        `Module no longer fits its plugin: ${what}. The plugin says: ${c.hints.join(" ")}`,
        1000,
      ),
      fix: {
        tool: "update_modules_many",
        hint: "Change the module's markup as the plugin says; list_module_templates shows the current template to compare with.",
      },
    });
  }
  if (answer.more) {
    findings.push({
      ruleId: `${PLUGIN_MODULE_CONTRACT_CHECK_ID}/limit-reached`,
      severity: "info",
      message: `More modules were copied from older plugin versions than one Stage checks (${CONTRACT_CHECK_MAX_COPIES}). Fix the listed ones and Stage again to see the rest.`,
    });
  }
  return findings;
}
