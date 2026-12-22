// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type { PlatformUpdateStatus } from "../../../ops/platform-updates.js";
import { formatCaeloVersion, getCaeloVersionTool } from "../get-caelo-version.js";

const base: PlatformUpdateStatus = {
  installedVersion: "0.10.43",
  latestVersion: "0.10.44",
  upgradeAvailable: true,
  releaseUrl: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.10.44",
  releaseNotes: "## Fixes",
  publishedAt: "2026-10-12T09:00:00Z",
  checkedAt: "2026-10-13T10:00:00Z",
  listedAt: "2026-10-13T10:00:00Z",
  checkFailure: null,
  recentReleases: null,
  infraChange: null,
  ownerAction: null,
  updatePath: null,
  updatesPath: "/settings/updates",
};

describe("get_caelo_version", () => {
  it("says when the release has to be installed once from Google Cloud Shell (#817)", () => {
    expect(formatCaeloVersion(base)).not.toContain("Cloud Shell");
    expect(formatCaeloVersion({ ...base, infraChange: true })).toContain(
      "changes this install's Google Cloud setup",
    );
  });

  it("reports the update and sends the operator to Settings → Updates", () => {
    const out = formatCaeloVersion(base);
    expect(out).toContain("Installed Caelo version: 0.10.43");
    expect(out).toContain(
      "Newest release: 0.10.44 (published 2026-10-12) — an update is available.",
    );
    expect(out).toContain("releases/tag/v0.10.44");
    expect(out).toContain("installed by the Owner at /settings/updates");
    expect(out).toContain("You cannot install or schedule an update");
  });

  it("says up to date, and why the newest release can be unknown", () => {
    expect(
      formatCaeloVersion({ ...base, latestVersion: "0.10.43", upgradeAvailable: false }),
    ).toContain("this install is up to date");
    expect(
      formatCaeloVersion({
        ...base,
        latestVersion: null,
        upgradeAvailable: false,
        checkedAt: null,
      }),
    ).toContain("has not run yet");
    expect(formatCaeloVersion({ ...base, latestVersion: null, upgradeAvailable: false })).toContain(
      "the last release check (2026-10-13T10:00:00Z) failed.",
    );
  });

  it("#2021: after a failed check it reports the release an earlier check found, never 'up to date'", () => {
    const checkFailure = {
      at: "2026-10-13T10:00:00Z",
      problem: "rate_limited" as const,
      message: "GitHub is limiting how often this server may ask until 10:40 UTC.",
    };
    const offered = formatCaeloVersion({
      ...base,
      listedAt: "2026-10-13T09:00:00Z",
      checkFailure,
    });
    expect(offered).toContain(
      "Newest release: 0.10.44 (published 2026-10-12) — an update is available.",
    );
    expect(offered).toContain(
      "The last release check (2026-10-13T10:00:00Z) failed: GitHub is limiting how often this server may ask until 10:40 UTC.",
    );
    const none = formatCaeloVersion({
      ...base,
      latestVersion: "0.10.43",
      upgradeAvailable: false,
      listedAt: "2026-10-13T09:00:00Z",
      checkFailure,
    });
    expect(none).not.toContain("up to date");
    expect(none).toContain(
      "Newest release Caelo knows: 0.10.43 (as of 2026-10-13T09:00:00Z). Whether a newer one is out is not known.",
    );
    const unknown = formatCaeloVersion({
      ...base,
      latestVersion: null,
      upgradeAvailable: false,
      listedAt: null,
      checkFailure,
    });
    expect(unknown).toContain(
      "Newest release: unknown — the last release check (2026-10-13T10:00:00Z) failed: GitHub is limiting",
    );
    expect(unknown).not.toContain("What is shown is what the check before it found");
  });

  it("#1993: says the one update installs the stepping stone itself, or why it cannot", () => {
    const via = formatCaeloVersion({
      ...base,
      updatePath: { via: ["0.10.43"] },
    } as PlatformUpdateStatus);
    expect(via).toContain("the one update installs v0.10.43 first, then v0.10.44, by itself");
    const blocked = formatCaeloVersion({
      ...base,
      updatePath: { blocked: "no release applies over v0.10.43." },
    } as PlatformUpdateStatus);
    expect(blocked).toContain("It cannot be installed on this site yet: no release applies");
  });

  it("tells the AI up front that it cannot install updates", () => {
    expect(getCaeloVersionTool.name).toBe("get_caelo_version");
    expect(getCaeloVersionTool.description).toContain("You cannot install updates");
  });
});
