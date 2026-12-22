// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type OfferedPluginChange,
  type OfferedPluginChanges,
  pluginChangesLead,
  stoppingPlugins,
  stoppingSentence,
} from "./update-plugin-changes.js";

function change(slug: string, state: OfferedPluginChange["state"]): OfferedPluginChange {
  return {
    slug,
    version: "2.0.0",
    manifestDigest: "a".repeat(64),
    capabilities: [],
    changes: [],
    unchangedSummary: "Only the version number changed.",
    costPerPage: [],
    state,
    problem: null,
  };
}

const offered = (plugins: OfferedPluginChange[], listed = true): OfferedPluginChanges => ({
  release: "0.13.0",
  listed,
  plugins,
});

describe("#1894 — the Updates page's words about plugin changes", () => {
  it("says before the install which plugins stop, and how to prevent it", () => {
    const o = offered([change("forms", "needs_approval"), change("seo", "approved")]);
    expect(stoppingPlugins(o).map((p) => p.slug)).toEqual(["forms"]);
    expect(stoppingSentence(o)).toBe(
      'forms stops on your live site after this update until you approve its changes. Approve it under "Plugin changes" before you install, and it runs right after the update.',
    );
    const three = offered([
      change("forms", "needs_approval"),
      change("ratings", "needs_approval"),
      change("comments", "broken"),
    ]);
    expect(stoppingSentence(three)).toBe(
      'forms and ratings stop on your live site after this update until you approve their changes. Approve them under "Plugin changes" before you install, and they run right after the update. comments stops on your live site after this update until you approve it in Settings → Plugins: this release\'s description of it cannot be approved before the install.',
    );
  });

  it("never offers an approval ahead for a change that cannot have one", () => {
    const o = offered([change("comments", "broken")]);
    expect(stoppingSentence(o)).not.toContain("Plugin changes");
    expect(pluginChangesLead(o, true)).toBe(
      "v0.13.0 changes what these plugins may do, and its description of them cannot be approved before the install. Install it when it suits you and approve them afterwards in Settings → Plugins. It does not install automatically.",
    );
  });

  it("says nothing stops once every change is approved", () => {
    const o = offered([change("forms", "approved")]);
    expect(stoppingSentence(o)).toBeNull();
    expect(pluginChangesLead(o, true)).toBe(
      "You approved what v0.13.0 changes of your plugins. They run right after the update.",
    );
  });

  it("says that automatic updates wait, only when the policy installs by itself", () => {
    const o = offered([change("forms", "needs_approval")]);
    expect(pluginChangesLead(o, true)).toEndWith("Automatic updates wait for your approval.");
    expect(pluginChangesLead(o, false)).not.toContain("Automatic updates");
  });

  it("says when the release's plugins are not read yet", () => {
    expect(pluginChangesLead(offered([], false), true)).toBe(
      'Caelo has not read yet which of your plugins v0.13.0 changes ("Check now" reads it). A plugin it changes stops after the update until you approve it. Automatic updates wait until it is read.',
    );
    expect(pluginChangesLead(offered([]), true)).toBe(
      "v0.13.0 changes none of the plugins your site runs.",
    );
  });
});
