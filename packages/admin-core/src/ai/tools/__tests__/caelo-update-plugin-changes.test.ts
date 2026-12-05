// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type {
  OfferedPluginChange,
  OfferedPluginChanges,
} from "../../../ops/plugins/release_preapproval.js";
import { formatCaeloUpdate, formatOfferedPluginChanges } from "../caelo-updates.js";

const forms: OfferedPluginChange = {
  slug: "forms",
  version: "2.0.0",
  manifestDigest: "a".repeat(64),
  capabilities: [
    { id: "background_workers", label: "Background jobs", allows: "runs scheduled work" },
  ],
  changes: [{ area: "Internal operations", added: ["export"], removed: ["old"], changed: [] }],
  unchangedSummary: null,
  costPerPage: [],
  state: "needs_approval",
  problem: null,
};

const offered = (plugins: OfferedPluginChange[], listed = true): OfferedPluginChanges => ({
  release: "0.13.0",
  listed,
  plugins,
});

describe("#1894 — get_caelo_update tells the AI what the next update asks of the Owner", () => {
  it("lists each changed plugin with its new permissions, changes and approval state", () => {
    const lines = formatOfferedPluginChanges(
      offered([forms, { ...forms, slug: "seo", state: "approved", capabilities: [] }]),
    );
    expect(lines[0]).toContain("BEFORE installing");
    expect(lines[0]).toContain("You cannot approve");
    expect(lines[1]).toBe(
      "- forms 2.0.0: not approved yet. new permissions: Background jobs (runs scheduled work). changes: Internal operations (+export, -old)",
    );
    expect(lines[2]).toStartWith("- seo 2.0.0: approved ahead by the Owner.");
  });

  it("says when nothing is offered, nothing changes, or the release does not say", () => {
    expect(formatOfferedPluginChanges({ release: null, listed: false, plugins: [] })).toEqual([]);
    expect(formatOfferedPluginChanges(offered([]))[0]).toContain("changes none of the shipped");
    expect(formatOfferedPluginChanges(offered([], false))[0]).toContain(
      "has not read yet which shipped plugins",
    );
  });

  it("is part of the tool's answer, also before any update was installed", () => {
    const text = formatCaeloUpdate({ request: null, events: [], offered: offered([forms]) });
    expect(text).toContain("No update has been installed from the admin yet.");
    expect(text).toContain("- forms 2.0.0: not approved yet.");
  });
});
