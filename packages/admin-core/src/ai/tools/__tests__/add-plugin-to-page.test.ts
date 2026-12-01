// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — `add_plugin_to_page` places a placeholder that only a plugin's
 * `staticRender` fills. For any other plugin (forms, whose visitors see a
 * module the AI writes) it used to report success and leave an empty box
 * on the built page. It now refuses before any write and names the
 * plugin's skill.
 */

import { afterEach, describe, expect, it } from "bun:test";
import formsPlugin from "@caelo-cms/plugin-forms";
import { type LoadedPlugin, loadedPlugins } from "@caelo-cms/plugin-host";
import type { ExecutionContext } from "@caelo-cms/shared";
import { addPluginToPageTool, nothingToRender } from "../add-plugin-to-page.js";
import type { ToolContext } from "../dispatch.js";

const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000aaaa",
  actorKind: "ai",
  requestId: "add-plugin-to-page",
};

function load(definition: LoadedPlugin["definition"]): void {
  loadedPlugins.set({
    pluginId: "00000000-0000-4000-8000-000000001829",
    slug: definition.slug,
    version: definition.version,
    tier: 1,
    provenance: "release-signed",
    definition,
    pluginActorId: "00000000-0000-4000-8000-000000001830",
  });
}

afterEach(() => loadedPlugins.unload(formsPlugin.slug));

describe("add_plugin_to_page", () => {
  it("refuses a plugin with nothing to render, names its skill, and writes nothing", async () => {
    load(formsPlugin);
    // Any op the handler reached would throw: the refusal comes first.
    const toolCtx = {
      registry: new Proxy(
        {},
        {
          get: () => () => {
            throw new Error("no op may run");
          },
        },
      ),
      adapter: {},
    } as unknown as ToolContext;
    const r = await addPluginToPageTool.handler(
      AI,
      {
        pageId: "2fb1f285-0607-448f-9b0a-0aff424674a8",
        pluginSlug: "forms",
        blockName: "content",
        position: 1,
      },
      toolCtx,
    );
    expect(r.ok).toBe(false);
    expect(r.content).toContain("renders nothing into a placeholder");
    expect(r.content).toContain('"forms-setup"');
  });

  it("points a plugin without skills at get_plugin", () => {
    expect(nothingToRender("x", undefined)).toContain("get_plugin");
  });
});
