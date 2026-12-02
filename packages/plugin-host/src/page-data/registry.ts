// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — declared list sources in the host's list source
 * registry (`list-sources.ts`). The loader calls {@link declarePageDataSources}
 * for every discovered plugin (the names are claimed site-wide, also while
 * the plugin is switched off) and {@link registerPageDataSources} when it
 * runs; `lifecycle.ts` drops them with the plugin's other live sources.
 *
 * {@link pageDataUses} is what a render reads with: every running declared
 * source and what it needs of the plugin's configuration, answered here in
 * the admin process (the generator subprocess gets the same answers over
 * the build channel).
 */

import type { PluginListSourceEntry, PluginTables } from "@caelo-cms/plugin-sdk";
import { makePluginConfigReader } from "../config-handle.js";
import {
  hostInfra,
  isPluginDisabled,
  loadedPlugins,
  type RenderScope,
  renderInvocation,
} from "../dispatch.js";
import { pluginListSourcesRegistry } from "../list-sources.js";
import {
  type DeclaredSourceBinding,
  type DeclaredSourceUse,
  declaredSourceBindings,
  declaredSourceSpec,
  declaredSourceUse,
  needsConfig,
} from "./declarations.js";

/** The definition parts the registry reads. */
interface PageDataDefinition {
  readonly slug: string;
  readonly listSources?: ReadonlyArray<PluginListSourceEntry>;
  readonly tables?: PluginTables;
}

/** Claim the names of a plugin's declared sources (also while it does not run). */
export function declarePageDataSources(def: PageDataDefinition): void {
  const specs = declaredSourceBindings({ pluginId: "", ...def }).map((b) =>
    declaredSourceSpec(b.source),
  );
  if (specs.length > 0) pluginListSourcesRegistry.declare(def.slug, specs);
}

/** Make a running plugin's declared sources readable by renders. */
export function registerPageDataSources(plugin: {
  readonly pluginId: string;
  readonly definition: PageDataDefinition;
}): void {
  const bindings = declaredSourceBindings({ pluginId: plugin.pluginId, ...plugin.definition });
  if (bindings.length > 0) pluginListSourcesRegistry.registerData(plugin.definition.slug, bindings);
}

/** Every running declared source (a switched-off plugin's are dormant). */
export function activePageDataSources(): DeclaredSourceBinding[] {
  return pluginListSourcesRegistry.activeData().filter((b) => !isPluginDisabled(b.pluginSlug));
}

/**
 * Every running declared source with its configuration answers, as a
 * render under `scope` sees the configuration (a preview: the chat's
 * branch first; a build: main). The configuration is read once per plugin
 * that needs it.
 */
export async function pageDataUses(scope: RenderScope): Promise<DeclaredSourceUse[]> {
  const bindings = activePageDataSources();
  const configs = new Map<string, Readonly<Record<string, unknown>>>();
  const out: DeclaredSourceUse[] = [];
  for (const binding of bindings) {
    if (!needsConfig(binding)) {
      out.push(declaredSourceUse(binding, null));
      continue;
    }
    let config = configs.get(binding.pluginSlug);
    if (config === undefined) {
      const lp = loadedPlugins.bySlug(binding.pluginSlug);
      if (!lp) {
        throw new Error(
          `page data: plugin "${binding.pluginSlug}" offers list source "${binding.source.name}" but is not loaded`,
        );
      }
      config = await makePluginConfigReader(lp, hostInfra(), renderInvocation(scope)).get();
      configs.set(binding.pluginSlug, config);
    }
    out.push(declaredSourceUse(binding, config));
  }
  return out;
}
