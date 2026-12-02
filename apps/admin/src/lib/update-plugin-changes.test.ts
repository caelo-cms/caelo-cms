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
    const two = offered([change("forms", "needs_approval"), change("comments", "broken")]);
    expect(stoppingSentence(two)).toStartWith("forms and comments stop on your live site");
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

  it("says when a release does not name its plugins (a release before #1894)", () => {
    expect(pluginChangesLead(offered([], false), true)).toContain(
      "does not say which plugins it changes",
    );
    expect(pluginChangesLead(offered([]), true)).toBe(
      "v0.13.0 changes none of the plugins your site runs.",
    );
  });
});
