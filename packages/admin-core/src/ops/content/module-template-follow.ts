// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — `followsTemplateVersion` on a module update: the copy of a
 * plugin's module template now follows the running plugin's current
 * template, which takes or dismisses its update offer
 * (docs/plugin-page-data.md "Module templates"). The version and digest
 * are read here from the running plugin, never from the caller, so no
 * write can claim an origin the plugin does not ship.
 */

import { runningModuleTemplates } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import type { ModuleOrigin } from "../../snapshots/state.js";

/**
 * The origin a copy gets when it follows its plugin's current template.
 *
 * @param origin the copy's origin as the caller sees it (its chat's view);
 *   null for a module the site wrote itself.
 * @returns the refusal's message, with the next step, when the module is
 *   no copy, its plugin does not run, or the plugin no longer ships it.
 */
export async function followedTemplateOrigin(
  tx: TransactionRunner,
  moduleId: string,
  origin: ModuleOrigin | null,
): Promise<{ ok: true; origin: ModuleOrigin } | { ok: false; message: string }> {
  if (origin === null) {
    return {
      ok: false,
      message: `module ${moduleId} is not a copy of a plugin's module template, so there is no update offer to take or dismiss: drop followsTemplateVersion.`,
    };
  }
  const shipped = runningModuleTemplates().filter((t) => t.pluginId === origin.pluginId);
  const current = shipped.find((t) => t.template.name === origin.template);
  if (current) {
    return {
      ok: true,
      origin: { ...origin, version: current.pluginVersion, digest: current.digest },
    };
  }
  if (shipped.length > 0) {
    const slug = shipped[0]?.pluginSlug;
    return {
      ok: false,
      message: `plugin "${slug}" no longer ships the template "${origin.template}" module ${moduleId} was copied from (it ships ${shipped.map((t) => t.template.name).join(", ")}), so there is nothing newer to follow: drop followsTemplateVersion.`,
    };
  }
  const rows = (await tx.execute(sql`
    SELECT slug FROM plugins WHERE id = ${origin.pluginId}::uuid
  `)) as unknown as { slug: string }[];
  const slug = rows[0]?.slug;
  return {
    ok: false,
    message:
      slug === undefined
        ? `module ${moduleId} was copied from a plugin that is no longer installed, so there is no template to follow: drop followsTemplateVersion.`
        : `plugin "${slug}", which module ${moduleId} was copied from, does not run, so its current template cannot be read: get_plugin "${slug}" says why; send followsTemplateVersion again once it runs.`,
  };
}
