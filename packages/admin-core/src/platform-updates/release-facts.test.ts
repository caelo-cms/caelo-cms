// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type { ReleaseManifest } from "@caelo-cms/shared";
import { updateNotificationHtml, updateNotificationText } from "./notification-text.js";
import { type ManifestReader, readReleaseFacts, readUpdatePath } from "./release-facts.js";

const manifest = (over: Partial<ReleaseManifest> & { version: string }): ReleaseManifest => ({
  manifestVersion: 1,
  channel: "stable",
  digests: {
    admin: `sha256:${"a".repeat(64)}`,
    gateway: `sha256:${"b".repeat(64)}`,
    ops: `sha256:${"c".repeat(64)}`,
  },
  minFromVersion: "0.1.0",
  infraContractVersion: 2,
  migrations: { contract: false, lastContractVersion: null, head: "0271_platform_auto_updates" },
  security: false,
  advisories: [],
  ...over,
});

function reader(manifests: ReleaseManifest[]): ManifestReader {
  return async (version) => {
    const m = manifests.find((x) => x.version === version);
    return m ? { ok: true, manifest: m } : { ok: false, message: `no manifest for v${version}` };
  };
}

const input = { installedVersion: "0.10.47", targetVersion: "0.10.48", provider: "gcp" };

describe("readReleaseFacts", () => {
  it("compares the infrastructure contract with the installed release's", async () => {
    const same = await readReleaseFacts(
      input,
      reader([manifest({ version: "0.10.47" }), manifest({ version: "0.10.48" })]),
    );
    expect(same).toEqual({
      security: false,
      advisories: [],
      contractMigrations: false,
      infraChange: false,
      withdrawn: [],
    });
    const raised = await readReleaseFacts(
      input,
      reader([
        manifest({ version: "0.10.47" }),
        manifest({ version: "0.10.48", infraContractVersion: 3 }),
      ]),
    );
    expect(raised).toMatchObject({ infraChange: true });
  });

  it("leaves the infra question to the upgrader when the installed release has no manifest", async () => {
    const facts = await readReleaseFacts(input, reader([manifest({ version: "0.10.48" })]));
    expect(facts).toMatchObject({ infraChange: null });
  });

  it("self-hosted installs have no separate cloud setup", async () => {
    const facts = await readReleaseFacts(
      { ...input, provider: "self-hosted" },
      reader([manifest({ version: "0.10.48", infraContractVersion: 9 })]),
    );
    expect(facts).toMatchObject({ infraChange: false });
  });

  it("counts a skipped contract release and needs an advisory for security", async () => {
    const facts = await readReleaseFacts(
      input,
      reader([
        manifest({ version: "0.10.47" }),
        manifest({
          version: "0.10.48",
          security: true,
          migrations: { contract: false, lastContractVersion: "0.10.48", head: "x" },
        }),
      ]),
    );
    expect(facts).toMatchObject({ contractMigrations: true, security: false });
  });

  it("#1910: names the releases the target withdraws from automatic installs", async () => {
    const facts = await readReleaseFacts(
      input,
      reader([
        manifest({ version: "0.10.47" }),
        manifest({
          version: "0.10.48",
          withdrawn: [{ version: "0.10.46", reason: "Broke the search; 0.10.47 fixes it." }],
        }),
      ]),
    );
    expect(facts).toMatchObject({ withdrawn: ["0.10.46"] });
  });

  it("says why when the target's manifest cannot be read", async () => {
    expect(await readReleaseFacts(input, reader([]))).toEqual({
      unavailable: "no manifest for v0.10.48",
    });
  });
});

describe("update emails", () => {
  it("name the version, the page and what happens", () => {
    const t = updateNotificationText({
      kind: "scheduled",
      version: "0.10.48",
      installedVersion: "0.10.47",
      reason: null,
      at: new Date("2026-10-15T02:00:00Z"),
    });
    expect(t.subject).toBe("Caelo v0.10.48 will install automatically");
    expect(t.body).toContain("at about 2026-10-15 02:00 UTC");
    expect(t.body).toContain("/settings/updates");
    expect(t.body).toContain("pause automatic updates");
  });

  it("render as escaped HTML paragraphs", () => {
    expect(updateNotificationHtml('a <b> & "c"\n\nnext\nline')).toBe(
      "<p>a &lt;b&gt; &amp; &quot;c&quot;</p>\n<p>next<br>line</p>",
    );
  });
});

describe("readUpdatePath (#1993)", () => {
  const D = (c: string) => `sha256:${c.repeat(64)}`;
  const withProxy = (over: Partial<ReleaseManifest> & { version: string }) =>
    manifest({
      digests: { admin: D("a"), gateway: D("b"), ops: D("c"), "mcp-auth-proxy": D("d") },
      minFromVersion: "0.10.0",
      infraContractVersion: 32,
      ...over,
    });
  const RELEASES = [
    withProxy({ version: "0.12.22" }),
    withProxy({ version: "0.12.27" }),
    withProxy({ version: "0.12.28" }),
    withProxy({ version: "0.12.29", minFromVersion: "0.12.25", infraContractVersion: 33 }),
    withProxy({ version: "0.12.32", minFromVersion: "0.12.25", infraContractVersion: 33 }),
  ];
  const TARGET = withProxy({
    version: "0.12.33",
    directFromVersion: "0.12.25",
    infraContractVersion: 33,
    // Signed, as every release after the legacy record (0.12.32) signs it.
    rollConfigVersion: 4,
  });
  const listed = ["0.12.33", "0.12.32", "0.12.29", "0.12.28", "0.12.27", "0.12.22", "0.12.20"];
  const path = (over: Partial<Parameters<typeof readUpdatePath>[0]> = {}, extra = TARGET) =>
    readUpdatePath(
      {
        installedVersion: "0.12.22",
        targetVersion: "0.12.33",
        provider: "gcp",
        releases: listed,
        ...over,
      },
      reader([...RELEASES, extra]),
    );

  it("shows the stepping stone the update installs first", async () => {
    expect(await path()).toEqual({ via: ["0.12.28"] });
  });

  it("applies directly above the direct floor", async () => {
    expect(await path({ installedVersion: "0.12.29" })).toEqual({ via: [] });
  });

  it("says why there is no way, with no step the Owner cannot take", async () => {
    const got = await path(
      {},
      { ...TARGET, withdrawn: ["0.12.27", "0.12.28"].map((version) => ({ version, reason: "x" })) },
    );
    expect(got && "blocked" in got ? got.blocked : "").toContain("without being withdrawn");
    expect(got && "blocked" in got ? got.blocked : "").not.toContain("Install v0.12.25 first");
  });

  it("an unreadable manifest is never 'no way': the way stays unknown (Codex review)", async () => {
    // The only stone's manifest fails to load for a moment.
    const flaky: ManifestReader = async (v) =>
      v === "0.12.28" || v === "0.12.27"
        ? { ok: false, message: "HTTP 503" }
        : reader([...RELEASES, TARGET])(v);
    expect(
      await readUpdatePath(
        {
          installedVersion: "0.12.22",
          targetVersion: "0.12.33",
          provider: "gcp",
          releases: listed,
        },
        flaky,
      ),
    ).toBeNull();
    // A newer release that could not be read may be the stone the job picks.
    const newerUnread: ManifestReader = async (v) =>
      v === "0.12.28" ? { ok: false, message: "HTTP 503" } : reader([...RELEASES, TARGET])(v);
    expect(
      await readUpdatePath(
        {
          installedVersion: "0.12.22",
          targetVersion: "0.12.33",
          provider: "gcp",
          releases: listed,
        },
        newerUnread,
      ),
    ).toBeNull();
    // The installed release's contract decides how a stone installs.
    const ownUnread: ManifestReader = async (v) =>
      v === "0.12.22" ? { ok: false, message: "HTTP 503" } : reader([...RELEASES, TARGET])(v);
    expect(
      await readUpdatePath(
        {
          installedVersion: "0.12.22",
          targetVersion: "0.12.33",
          provider: "gcp",
          releases: listed,
        },
        ownUnread,
      ),
    ).toBeNull();
  });

  it("says up front that the update stops at the stone for plugin approvals (#1993)", async () => {
    const plugin = (digest: string) => ({
      slug: "forms",
      version: "2.0.0",
      manifestDigest: digest.repeat(64),
      manifest: { slug: "forms" },
    });
    const stone = { ...withProxy({ version: "0.12.28" }), plugins: [plugin("a")] };
    const target = { ...TARGET, plugins: [plugin("b")] };
    const got = await readUpdatePath(
      { installedVersion: "0.12.22", targetVersion: "0.12.33", provider: "gcp", releases: listed },
      reader([...RELEASES.filter((r) => r.version !== "0.12.28"), stone, target]),
    );
    expect(got).toEqual({ via: ["0.12.28"], holdForPlugins: ["forms"] });
  });

  it("a stone it cannot install from a list cut short is unknown, never blocked (C1)", async () => {
    // Only a stone with a foreign contract is listed; an older one that
    // fits may sit beyond the newest 30 releases the check keeps.
    const got = await readUpdatePath(
      {
        installedVersion: "0.12.22",
        targetVersion: "0.12.33",
        provider: "gcp",
        releases: ["0.12.33", "0.12.28"],
      },
      reader([
        withProxy({ version: "0.12.22" }),
        withProxy({ version: "0.12.28", infraContractVersion: 31 }),
        TARGET,
      ]),
    );
    expect(got).toBeNull();
  });

  it("does not guess when the listed releases do not reach back to the install", async () => {
    expect(await path({ releases: ["0.12.33", "0.12.32", "0.12.29"] })).toBeNull();
  });

  it("self-hosted: names the stone's command on the server", async () => {
    const got = await path({ provider: "self-hosted" });
    expect(got && "blocked" in got ? got.blocked : "").toContain(
      "bunx @caelo-cms/provisioning@0.12.28 upgrade --version 0.12.28",
    );
  });

  it("the scheduler queues nothing when there is no way", async () => {
    const facts = await readReleaseFacts(
      { installedVersion: "0.12.22", targetVersion: "0.12.33", provider: "gcp", releases: [] },
      reader([...RELEASES, TARGET]),
    );
    // An empty list reaches back to nothing: the way is unknown, and an
    // unknown way queues no automatic install (it would spend the one
    // automatic attempt on a refusal; Copilot review).
    expect("unavailable" in facts ? facts.unavailable : "").toContain(
      "cannot be told from the releases and manifests read so far",
    );
    const direct = await readReleaseFacts(
      { installedVersion: "0.12.29", targetVersion: "0.12.33", provider: "gcp", releases: [] },
      reader([...RELEASES, TARGET]),
    );
    expect("unavailable" in direct).toBe(false);
    const blocked = await readReleaseFacts(
      {
        installedVersion: "0.12.22",
        targetVersion: "0.12.33",
        provider: "gcp",
        releases: ["0.12.33", "0.12.29", "0.12.22"],
      },
      reader([...RELEASES, TARGET]),
    );
    expect("unavailable" in blocked ? blocked.unavailable : "").toContain(
      "no release between v0.12.22 and v0.12.33 applies over v0.12.22",
    );
  });

  it("no stored release list: below the direct floor nothing is queued, at or above it the facts stand (#1993 N5)", async () => {
    const unknown = await readReleaseFacts(
      { installedVersion: "0.12.22", targetVersion: "0.12.33", provider: "gcp", releases: null },
      reader([...RELEASES, TARGET]),
    );
    expect("unavailable" in unknown ? unknown.unavailable : "").toContain(
      "the release check has stored no list of releases",
    );
    const direct = await readReleaseFacts(
      { installedVersion: "0.12.29", targetVersion: "0.12.33", provider: "gcp", releases: null },
      reader([...RELEASES, TARGET]),
    );
    expect("unavailable" in direct).toBe(false);
  });
});
