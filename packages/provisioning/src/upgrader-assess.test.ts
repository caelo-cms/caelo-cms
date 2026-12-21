// SPDX-License-Identifier: MPL-2.0

/**
 * The upgrader's refusal matrix (upgrader-assess.ts), table-driven: every
 * row is one way a request can be refused, handed to Cloud Shell, or let
 * through.
 */

import { describe, expect, it } from "bun:test";
import { ROLL_CONFIG_VERSION, type StoredUpdatePolicy } from "@caelo-cms/shared";
import type { ReleaseManifest, ReleaseManifestResult } from "./release-manifest.js";
import {
  type AssessmentInput,
  assessHandover,
  assessUpgradePath,
  assessUpgradeRequest,
  type InstalledState,
  type PathAssessmentInput,
  pluginApprovalHold,
} from "./upgrader-assess.js";

const D = (c: string) => `sha256:${c.repeat(64)}`;

const MANIFEST: ReleaseManifest = {
  manifestVersion: 1,
  version: "0.11.0",
  channel: "stable",
  digests: { admin: D("a"), gateway: D("b"), ops: D("c") },
  minFromVersion: "0.10.0",
  infraContractVersion: 2,
  migrations: { contract: false, lastContractVersion: null, head: "0267_platform_updates" },
  security: false,
  advisories: [],
};

const POLICY: StoredUpdatePolicy = {
  mode: "auto",
  autoSecurity: true,
  autoPatch: true,
  autoMinor: true,
  autoConverge: false,
  channel: "stable",
  windowStart: null,
  windowEnd: null,
  windowTimezone: "UTC",
  soakHours: 24,
  securitySoakHours: 2,
  paused: false,
  pausedReason: null,
  pausedAt: null,
  pausedUntil: null,
  pausedByOwner: false,
  updatedAt: "2026-10-13T00:00:00Z",
};

const INSTALLED: InstalledState = { version: "0.10.45", infraContractVersion: 2 };
const NOW = new Date("2026-10-13T12:00:00Z");

const verified = (m: Partial<ReleaseManifest> = {}): ReleaseManifestResult => ({
  ok: true,
  manifest: { ...MANIFEST, ...m },
});
const broken = (
  code: "registry" | "signature" | "schema" | "blob-digest" | "version-mismatch" | "artifact-shape",
  transient?: true,
): ReleaseManifestResult => ({
  ok: false,
  error: { code, message: `${code} problem`, ...(transient ? { transient } : {}) },
});

interface Row {
  readonly name: string;
  readonly manifest?: ReleaseManifestResult;
  readonly installed?: InstalledState;
  readonly trigger?: "manual" | "auto";
  readonly autoBasis?: "security" | "patch" | "minor";
  readonly policy?: StoredUpdatePolicy;
  readonly target?: string;
  /** "proceed" or `<status>/<code>`. */
  readonly expect: string;
  readonly reasonContains?: string;
}

const ROWS: readonly Row[] = [
  { name: "a signed, newer, app-only release", expect: "proceed" },
  {
    name: "registry unreachable",
    manifest: broken("registry", true),
    expect: "failed/registry",
    reasonContains: "try again later",
  },
  {
    // Regression #865: a 404 never heals, so it must not end retryable.
    name: "no signed manifest for the target (404)",
    manifest: broken("registry"),
    expect: "refused/manifest-missing",
    reasonContains: "has no signed release manifest",
  },
  { name: "bad signature", manifest: broken("signature"), expect: "refused/signature" },
  { name: "tampered blob", manifest: broken("blob-digest"), expect: "refused/signature" },
  { name: "replayed manifest", manifest: broken("version-mismatch"), expect: "refused/signature" },
  { name: "not an artifact", manifest: broken("artifact-shape"), expect: "refused/signature" },
  {
    name: "manifest too new for this upgrader",
    manifest: broken("schema"),
    expect: "needs_cloud_shell/manifest-unreadable",
  },
  {
    name: "installed version never recorded",
    installed: { version: null, infraContractVersion: 2 },
    expect: "needs_cloud_shell/install-version-unknown",
  },
  {
    name: "same version",
    installed: { version: "0.11.0", infraContractVersion: 2 },
    expect: "refused/not-newer",
    reasonContains: "v0.11.0 already serves on this install",
  },
  {
    name: "downgrade",
    installed: { version: "0.12.0", infraContractVersion: 2 },
    expect: "refused/not-newer",
    reasonContains: "never installs an older release",
  },
  {
    name: "below minFromVersion (the floor every job takes requests from)",
    manifest: verified({ minFromVersion: "0.10.50" }),
    expect: "refused/min-from-version",
    reasonContains: "Caelo's update jobs take over installs from v0.10.50 on",
  },
  {
    // #1993 — one step only: the release in between is the update job's
    // (assessUpgradePath); this verdict never names a step the Owner has
    // no button for.
    name: "below directFromVersion, one step",
    manifest: verified({ directFromVersion: "0.10.50" }),
    expect: "refused/min-from-version",
    reasonContains: "installs the release in between first",
  },
  {
    name: "infrastructure contract raised",
    installed: { version: "0.10.45", infraContractVersion: 1 },
    expect: "needs_cloud_shell/infra-contract",
    reasonContains: "Cloud Shell",
  },
  {
    name: "contract 2 → 4 names both pending steps (#633, #587)",
    manifest: verified({ infraContractVersion: 4 }),
    installed: { version: "0.10.45", infraContractVersion: 2 },
    expect: "needs_cloud_shell/infra-contract",
    reasonContains:
      "infrastructure contract 2 → 4: public_role out of the Cloud SQL superuser group (#633); the admin's permission to serve redirects from the load balancer (#587)",
  },
  {
    name: "contract 3 → 4 names only the redirects role (#587)",
    manifest: verified({ infraContractVersion: 4 }),
    installed: { version: "0.10.45", infraContractVersion: 3 },
    expect: "needs_cloud_shell/infra-contract",
    reasonContains:
      "infrastructure contract 3 → 4: the admin's permission to serve redirects from the load balancer (#587))",
  },
  {
    name: "contract 4 installed, release at 4",
    manifest: verified({ infraContractVersion: 4 }),
    installed: { version: "0.10.45", infraContractVersion: 4 },
    expect: "proceed",
  },
  {
    name: "never converged at all",
    installed: { version: "0.10.45", infraContractVersion: 0 },
    expect: "needs_cloud_shell/infra-contract",
  },
  {
    name: "contract migrations, Owner's click",
    manifest: verified({ migrations: { ...MANIFEST.migrations, contract: true } }),
    expect: "proceed",
  },
  {
    name: "contract migrations, automatic",
    manifest: verified({ migrations: { ...MANIFEST.migrations, contract: true } }),
    trigger: "auto",
    expect: "refused/contract-migrations",
  },
  {
    name: "skips a contract release, automatic",
    manifest: verified({ migrations: { ...MANIFEST.migrations, lastContractVersion: "0.10.50" } }),
    trigger: "auto",
    expect: "refused/contract-migrations",
  },
  { name: "automatic, allowed by policy", trigger: "auto", expect: "proceed" },
  {
    name: "automatic, policy off",
    trigger: "auto",
    policy: { ...POLICY, mode: "notify" },
    expect: "refused/policy",
  },
  {
    name: "automatic, paused",
    trigger: "auto",
    policy: { ...POLICY, paused: true },
    expect: "refused/policy",
  },
  {
    name: "automatic, minor not enabled",
    trigger: "auto",
    policy: { ...POLICY, autoMinor: false },
    expect: "refused/policy",
  },
  {
    name: "automatic security fix, only security enabled",
    trigger: "auto",
    policy: { ...POLICY, autoMinor: false, autoPatch: false },
    manifest: verified({ security: true, advisories: ["GHSA-abcd-efgh-ijkm"] }),
    expect: "proceed",
  },
  {
    name: "automatic 'security' flag without a published advisory",
    trigger: "auto",
    policy: { ...POLICY, autoMinor: false, autoPatch: false },
    manifest: verified({ security: true, advisories: [] }),
    expect: "refused/policy",
  },
  {
    name: "queued as a security fix, signed manifest says it is not one",
    trigger: "auto",
    autoBasis: "security",
    expect: "refused/policy",
    reasonContains: "names no published security advisory",
  },
  {
    name: "queued as a security fix, signed manifest agrees",
    trigger: "auto",
    autoBasis: "security",
    manifest: verified({ security: true, advisories: ["GHSA-abcd-efgh-ijkm"] }),
    expect: "proceed",
  },
  {
    name: "automatic, Owner pause already over",
    trigger: "auto",
    policy: {
      ...POLICY,
      paused: true,
      pausedByOwner: true,
      pausedAt: "2026-10-12T00:00:00Z",
      pausedUntil: "2026-10-13T00:00:00Z",
    },
    expect: "proceed",
  },
  {
    name: "automatic, outside the window",
    trigger: "auto",
    policy: { ...POLICY, windowStart: "02:00", windowEnd: "03:00" },
    expect: "refused/policy",
  },
  {
    name: "automatic, release candidate",
    trigger: "auto",
    target: "0.11.0-rc.1",
    manifest: verified({ version: "0.11.0-rc.1", channel: "rc" }),
    expect: "refused/policy",
  },
];

describe("assessUpgradeRequest — refusal matrix", () => {
  it.each(ROWS.map((r) => [r.name, r] as const))("%s", (_name, row) => {
    const d = assessUpgradeRequest({
      request: {
        targetVersion: row.target ?? "0.11.0",
        trigger: row.trigger ?? "manual",
        autoBasis: row.autoBasis ?? null,
      },
      manifest: row.manifest ?? verified(),
      installed: row.installed ?? INSTALLED,
      policy: row.policy ?? POLICY,
      now: NOW,
    });
    const got = d.kind === "proceed" ? "proceed" : `${d.status}/${d.codes.join(",")}`;
    expect(got).toBe(row.expect);
    if (row.reasonContains) expect(d.kind === "stop" ? d.reason : "").toContain(row.reasonContains);
    if (row.reasonLacks) expect(d.kind === "stop" ? d.reason : "").not.toContain(row.reasonLacks);
  });

  it("warns the Owner about destructive migrations it lets through", () => {
    const d = assessUpgradeRequest({
      request: { targetVersion: "0.11.0", trigger: "manual" },
      manifest: verified({ migrations: { ...MANIFEST.migrations, contract: true } }),
      installed: INSTALLED,
      policy: POLICY,
      now: NOW,
    });
    expect(d.kind === "proceed" ? d.warnings.join(" ") : "").toContain("backup must be restored");
  });

  it("keeps the verified manifest on a stop, for the facts the admin explains", () => {
    const d = assessUpgradeRequest({
      request: { targetVersion: "0.11.0", trigger: "manual" },
      manifest: verified(),
      installed: { version: "0.10.45", infraContractVersion: 1 },
      policy: POLICY,
      now: NOW,
    });
    expect(d.kind === "stop" && d.manifest?.infraContractVersion).toBe(2);
  });
});

describe("assessUpgradeRequest — self-hosted (the host agent, #696 Phase 4c)", () => {
  const SELF_HOSTED: InstalledState = { version: "0.10.45", infraContractVersion: null };
  const assess = (row: {
    installed?: InstalledState;
    manifest?: ReleaseManifestResult;
    trigger?: "manual" | "auto";
  }) =>
    assessUpgradeRequest({
      request: { targetVersion: "0.11.0", trigger: row.trigger ?? "manual" },
      manifest: row.manifest ?? verified(),
      installed: row.installed ?? SELF_HOSTED,
      policy: POLICY,
      now: NOW,
      manualPath: "server",
    });

  it("never sends a release to Cloud Shell for its infrastructure contract", () => {
    // The target's own CLI renders the Compose file in the same run.
    expect(assess({ manifest: verified({ infraContractVersion: 9 }) }).kind).toBe("proceed");
  });

  it("does not count the infrastructure contract as a reason to keep an automatic run manual", () => {
    expect(assess({ manifest: verified({ infraContractVersion: 9 }), trigger: "auto" }).kind).toBe(
      "proceed",
    );
  });

  it("names the upgrade command on the server, not Cloud Shell, for a hand-run upgrade", () => {
    const d = assess({ installed: { version: null, infraContractVersion: null } });
    expect(d.kind === "stop" ? `${d.status}/${d.codes.join(",")}` : d.kind).toBe(
      "needs_cloud_shell/install-version-unknown",
    );
    const reason = d.kind === "stop" ? d.reason : "";
    expect(reason).toContain("upgrade command on the server");
    expect(reason).not.toContain("Cloud Shell");
  });

  it("keeps every other refusal: downgrade, signature, contract migrations unattended", () => {
    const code = (d: ReturnType<typeof assess>) =>
      d.kind === "stop" ? `${d.status}/${d.codes.join(",")}` : d.kind;
    expect(code(assess({ installed: { version: "0.12.0", infraContractVersion: null } }))).toBe(
      "refused/not-newer",
    );
    expect(code(assess({ manifest: broken("signature") }))).toBe("refused/signature");
    expect(
      code(
        assess({
          manifest: verified({ migrations: { ...MANIFEST.migrations, contract: true } }),
          trigger: "auto",
        }),
      ),
    ).toBe("refused/contract-migrations");
  });
});

describe("assessUpgradeRequest — the converge route (#819)", () => {
  const assess = (row: {
    manifest?: ReleaseManifestResult;
    installed?: InstalledState;
    trigger?: "manual" | "auto";
    policy?: Partial<StoredUpdatePolicy>;
  }) =>
    assessUpgradeRequest({
      request: { targetVersion: "0.11.0", trigger: row.trigger ?? "manual" },
      manifest: row.manifest ?? verified({ infraContractVersion: 3 }),
      installed: row.installed ?? INSTALLED,
      policy: { ...POLICY, ...row.policy },
      now: NOW,
      route: "converge",
    });
  const code = (d: ReturnType<typeof assess>) =>
    d.kind === "stop" ? `${d.status}/${d.codes.join(",")}` : d.kind;

  it("installs a release that raises the infrastructure contract: that is its job", () => {
    expect(code(assess({}))).toBe("proceed");
  });

  it("the contract bump is no reason to warn about destructive migrations", () => {
    const d = assess({});
    expect(d.kind === "proceed" ? d.warnings : ["stopped"]).toEqual([]);
  });

  it("converges automatically only with the Owner's autoConverge (#864), default off", () => {
    expect(code(assess({ trigger: "auto" }))).toBe("refused/policy");
    const off = assess({ trigger: "auto" });
    expect(off.kind === "stop" ? off.reason : "").toContain("Settings → Updates");
    expect(code(assess({ trigger: "auto", policy: { autoConverge: true } }))).toBe("proceed");
  });

  it("autoConverge never widens the rest of the policy: kinds, mode and pause still decide", () => {
    const on = { autoConverge: true };
    // 0.10.45 → 0.11.0 is a minor release.
    expect(code(assess({ trigger: "auto", policy: { ...on, autoMinor: false } }))).toBe(
      "refused/policy",
    );
    expect(code(assess({ trigger: "auto", policy: { ...on, mode: "notify" } }))).toBe(
      "refused/policy",
    );
    expect(code(assess({ trigger: "auto", policy: { ...on, paused: true } }))).toBe(
      "refused/policy",
    );
    // The Owner's click needs no autoConverge.
    expect(code(assess({ trigger: "manual" }))).toBe("proceed");
  });

  it("keeps every other refusal: signature, downgrade, minFromVersion, unknown version", () => {
    expect(code(assess({ manifest: broken("signature") }))).toBe("refused/signature");
    expect(code(assess({ manifest: broken("blob-digest") }))).toBe("refused/signature");
    expect(code(assess({ installed: { version: "0.11.0", infraContractVersion: 2 } }))).toBe(
      "refused/not-newer",
    );
    expect(
      code(assess({ manifest: verified({ infraContractVersion: 3, minFromVersion: "0.10.50" }) })),
    ).toBe("refused/min-from-version");
    expect(code(assess({ installed: { version: null, infraContractVersion: 2 } }))).toBe(
      "needs_cloud_shell/install-version-unknown",
    );
  });

  it("the upgrader's own route still hands the contract bump on, naming the converge job first", () => {
    const d = assessUpgradeRequest({
      request: { targetVersion: "0.11.0", trigger: "manual" },
      manifest: verified({ infraContractVersion: 3 }),
      installed: INSTALLED,
      policy: POLICY,
      now: NOW,
    });
    expect(code(d)).toBe("needs_cloud_shell/infra-contract");
    expect(d.kind === "stop" ? d.reason : "").toContain("converge job");
  });
});

describe("assessHandover (#1029: stage 1, only what must hold before the target's code runs)", () => {
  const input = (over: Partial<AssessmentInput> = {}): AssessmentInput => ({
    request: { targetVersion: "0.11.0", trigger: "manual" },
    manifest: { ok: true, manifest: MANIFEST },
    installed: { version: "0.10.50", infraContractVersion: 2 },
    policy: POLICY,
    now: new Date("2026-10-13T12:00:00Z"),
    ...over,
  });

  it("proceeds with the verified manifest", () => {
    const d = assessHandover(input());
    expect(d).toEqual({ kind: "proceed", manifest: MANIFEST, warnings: [] });
  });

  it("leaves everything else to the target's code", () => {
    const tooFar = { ...MANIFEST, minFromVersion: "0.10.99" };
    expect(assessHandover(input({ manifest: { ok: true, manifest: tooFar } })).kind).toBe(
      "proceed",
    );
    const destructive = {
      ...MANIFEST,
      migrations: { ...MANIFEST.migrations, contract: true },
    };
    expect(assessHandover(input({ manifest: { ok: true, manifest: destructive } })).kind).toBe(
      "proceed",
    );
  });

  it("the same release passes: install.json may be the stale side", () => {
    expect(
      assessHandover(input({ installed: { version: "0.11.0", infraContractVersion: 2 } })).kind,
    ).toBe("proceed");
  });

  it("refuses a release older than install.json's, for any trigger", () => {
    const d = assessHandover(input({ installed: { version: "0.11.1", infraContractVersion: 2 } }));
    expect(d).toMatchObject({ kind: "stop", status: "refused", codes: ["not-newer"] });
  });

  it("refuses what the manifest does not vouch for", () => {
    const bad = (code: "signature" | "schema") =>
      assessHandover(input({ manifest: { ok: false, error: { code, message: "x" } } }));
    expect(bad("signature")).toMatchObject({ status: "refused", codes: ["signature"] });
    expect(bad("schema")).toMatchObject({
      status: "needs_cloud_shell",
      codes: ["manifest-unreadable"],
    });
  });

  it("stops when the install does not know what it runs", () => {
    const d = assessHandover(input({ installed: { version: null, infraContractVersion: 2 } }));
    expect(d).toMatchObject({ codes: ["install-version-unknown"] });
  });

  it("an infrastructure change is not this job's", () => {
    const d = assessHandover(input({ installed: { version: "0.10.50", infraContractVersion: 1 } }));
    expect(d).toMatchObject({ status: "needs_cloud_shell", codes: ["infra-contract"] });
  });

  it("an automatic request is judged in full: nobody asked for it", () => {
    const auto = input({
      request: { targetVersion: "0.11.0", trigger: "auto" },
      policy: { ...POLICY, mode: "notify" },
    });
    expect(assessHandover(auto)).toMatchObject({ kind: "stop", codes: ["policy"] });
  });
});

describe("assessHandover — stepping stones (#1993)", () => {
  it("an automatic request below the direct floor still moves: the target's job installs the stone", () => {
    const d = assessHandover({
      request: { targetVersion: "0.11.0", trigger: "auto" },
      manifest: verified({ directFromVersion: "0.10.50" }),
      installed: INSTALLED,
      policy: POLICY,
      now: NOW,
    });
    expect(d.kind).toBe("proceed");
  });

  it("an older stage 1 reads only minFromVersion, so the target keeps it at the old floor", () => {
    // What every stage 1 before #1993 runs: the one-step judgement on the
    // signed manifest. With minFromVersion at the floor it lets the request
    // through to the target's code; with 0.12.25 it was the dead end.
    const oldStageOne = (minFromVersion: string) =>
      assessUpgradeRequest(
        {
          request: { targetVersion: "0.12.33", trigger: "manual" },
          manifest: verified({ version: "0.12.33", minFromVersion, infraContractVersion: 33 }),
          installed: { version: "0.12.22", infraContractVersion: 32 },
          policy: POLICY,
          now: NOW,
          route: "converge",
        },
        { requireDirect: false },
      ).kind;
    expect(oldStageOne("0.10.0")).toBe("proceed");
    expect(oldStageOne("0.12.25")).toBe("stop");
  });
});

/**
 * #1993 — the whole way to the target, table-driven. The releases mirror the
 * real dead end: v0.12.22 installed (contract 32); v0.12.25–0.12.28 apply
 * over anything from 0.10.0 (contract 32); v0.12.29–0.12.32 only over
 * 0.12.25 (contract 33); the target v0.12.33 applies directly over 0.12.25
 * and takes requests from 0.10.0.
 */
describe("assessUpgradePath — stepping stones (#1993)", () => {
  const release = (version: string, over: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
    ...MANIFEST,
    version,
    digests: { ...MANIFEST.digests, "mcp-auth-proxy": D("e") },
    minFromVersion: "0.10.0",
    infraContractVersion: 32,
    ...over,
  });
  const range = (from: number, to: number, over: Partial<ReleaseManifest> = {}) =>
    Array.from({ length: to - from + 1 }, (_, i) => release(`0.12.${from + i}`, over));
  const RELEASES: readonly ReleaseManifest[] = [
    ...range(25, 28),
    ...range(29, 32, { minFromVersion: "0.12.25", infraContractVersion: 33 }),
  ];
  // A release from v0.12.33 on signs its roll configuration (#1993).
  const TARGET = release("0.12.33", {
    directFromVersion: "0.12.25",
    infraContractVersion: 33,
    rollConfigVersion: 4,
  });
  const INSTALLED_22 = release("0.12.22");

  interface PathRow {
    readonly name: string;
    readonly target?: ReleaseManifest;
    readonly candidates?: readonly ReleaseManifest[];
    readonly installed?: InstalledState;
    readonly installedManifest?: ReleaseManifest | null;
    readonly route?: "app_roll" | "converge";
    readonly trigger?: "manual" | "auto";
    readonly policy?: Partial<StoredUpdatePolicy>;
    readonly resumeStone?: string;
    readonly resumeBackup?: string;
    /** "v@roll,v@roll" for a proceed, or `<status>/<code>`. */
    readonly expect: string;
    readonly reasonContains?: string;
    readonly reasonLacks?: string;
  }

  const PATH_ROWS: readonly PathRow[] = [
    {
      name: "the dead end of v0.12.29: v0.12.28 first, keeping the services' configuration",
      route: "converge",
      expect: "0.12.28@keep-config,0.12.33@target",
    },
    {
      name: "same, on the upgrader route: the target changes the cloud setup, nothing is done",
      route: "app_roll",
      expect: "needs_cloud_shell/infra-contract",
    },
    {
      name: "target needs no converge: both steps on the upgrader route",
      target: release("0.12.33", { directFromVersion: "0.12.25", rollConfigVersion: 4 }),
      candidates: range(25, 28),
      route: "app_roll",
      expect: "0.12.28@keep-config,0.12.33@target",
    },
    {
      name: "already above the direct floor: one step",
      installed: { version: "0.12.30", infraContractVersion: 33 },
      installedManifest: release("0.12.30", { infraContractVersion: 33 }),
      route: "app_roll",
      expect: "0.12.33@target",
    },
    {
      name: "R withdrawn: the newest one that is not",
      target: { ...TARGET, withdrawn: [{ version: "0.12.28", reason: "broken" }] },
      route: "converge",
      expect: "0.12.27@keep-config,0.12.33@target",
    },
    {
      name: "every R withdrawn: no way, and no step the Owner has no button for",
      target: {
        ...TARGET,
        withdrawn: ["0.12.25", "0.12.26", "0.12.27", "0.12.28"].map((version) => ({
          version,
          reason: "broken",
        })),
      },
      route: "converge",
      expect: "refused/min-from-version",
      reasonContains: "without being withdrawn",
    },
    {
      name: "no R exists: nothing between applies to the install",
      candidates: range(29, 32, { minFromVersion: "0.12.25", infraContractVersion: 33 }),
      route: "converge",
      expect: "refused/min-from-version",
      reasonContains: "no release between v0.12.22 and v0.12.33 applies over v0.12.22",
    },
    {
      name: "R needs a converge to a contract the target does not have: its own installer",
      candidates: [release("0.12.28", { infraContractVersion: 33 })],
      target: release("0.12.33", { directFromVersion: "0.12.25", infraContractVersion: 34 }),
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains: "bunx @caelo-cms/provisioning@0.12.28 upgrade --version 0.12.28",
    },
    {
      name: "R needs a converge to the target's contract: the converge job installs it like the target",
      candidates: [release("0.12.28", { infraContractVersion: 33, rollConfigVersion: 4 })],
      route: "converge",
      expect: "0.12.28@release-contract,0.12.33@target",
    },
    {
      name: "R needs a converge, upgrader route: the converge job's work, named by the target",
      candidates: [release("0.12.28", { infraContractVersion: 33, rollConfigVersion: 4 })],
      route: "app_roll",
      expect: "needs_cloud_shell/infra-contract",
      reasonContains:
        "v0.12.33 changes this install's cloud setup (infrastructure contract 32 → 33",
    },
    {
      name: "an older R whose contract the services run is taken over a newer one that fits neither",
      candidates: [release("0.12.27"), release("0.12.28", { infraContractVersion: 34 })],
      target: release("0.12.33", {
        directFromVersion: "0.12.25",
        infraContractVersion: 35,
        rollConfigVersion: 4,
      }),
      route: "converge",
      expect: "0.12.27@keep-config,0.12.33@target",
    },
    {
      // B1 of the #1993 review: the infrastructure contract alone says
      // nothing about what a roll applies.
      name: "a stone whose roll configuration differs by more than the budget is not installed",
      candidates: [release("0.12.28", { rollConfigVersion: 3 })],
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains: "roll configuration 3",
    },
    {
      name: "the installed release's roll configuration is not known: no stone keeps its configuration",
      installed: { version: "0.12.10", infraContractVersion: 32 },
      installedManifest: release("0.12.10"),
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
    },
    {
      name: "resume: the stone a killed run was installing comes first, not the newest",
      resumeStone: "0.12.27",
      route: "converge",
      expect: "0.12.27@keep-config,0.12.33@target",
    },
    {
      name: "resume: a half-installed stone that no longer qualifies stops, never another stone",
      resumeStone: "0.12.27",
      resumeBackup: "b-17 of Cloud SQL instance caelo-production-pg",
      target: { ...TARGET, withdrawn: [{ version: "0.12.27", reason: "broken" }] },
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains: "stopped half-way was installing v0.12.27",
    },
    {
      name: "resume: past its backup, the stop says what holds, never that nothing was changed (#1993 N2)",
      resumeStone: "0.12.27",
      resumeBackup: "b-17 of Cloud SQL instance caelo-production-pg",
      target: { ...TARGET, withdrawn: [{ version: "0.12.27", reason: "broken" }] },
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains:
        "had taken its backup (b-17 of Cloud SQL instance caelo-production-pg) and then stopped part-way: the database may already have v0.12.27's migrations, and some services may run v0.12.27 while the others still run v0.12.22",
      reasonLacks: "Nothing was changed",
    },
    {
      name: "resume: stopped before its backup, nothing was changed",
      resumeStone: "0.12.27",
      target: { ...TARGET, withdrawn: [{ version: "0.12.27", reason: "broken" }] },
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains: "stopped before it took its backup, so nothing was changed",
    },
    {
      name: "resume: a registry that does not list the half-installed stone is a failure to retry, not a verdict",
      resumeStone: "0.12.27",
      resumeBackup: "b-17 of Cloud SQL instance caelo-production-pg",
      candidates: RELEASES.filter((c) => c.version !== "0.12.27"),
      route: "converge",
      expect: "failed/registry",
      reasonContains: "release information was not found in the registry this time",
      reasonLacks: "Nothing was changed",
    },
    {
      name: "N4 of round 4: no stone across a step that loosens the budget, keep-config or not",
      // A step this code's table does not hold is taken to loosen it
      // (budgetLoosenedBetween); none of the known steps does.
      target: { ...TARGET, rollConfigVersion: ROLL_CONFIG_VERSION + 1 },
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
      reasonContains: "more connections than v0.12.28's own code was measured for",
    },
    {
      name: "a target whose roll configuration is not known gives no stone its budget",
      target: { ...TARGET, rollConfigVersion: undefined },
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
    },
    {
      name: "the installed release's manifest is unknown: only the target's contract qualifies",
      installedManifest: null,
      route: "converge",
      expect: "needs_cloud_shell/stepping-stone",
    },
    {
      name: "two stones when one is not enough",
      installed: { version: "0.10.5", infraContractVersion: 32 },
      installedManifest: release("0.10.5", { rollConfigVersion: 1 }),
      candidates: [
        release("0.11.0", { rollConfigVersion: 1 }),
        release("0.12.28", { minFromVersion: "0.11.0" }),
      ],
      route: "converge",
      expect: "0.11.0@keep-config,0.12.28@keep-config,0.12.33@target",
    },
    {
      name: "below the floor every job takes requests from",
      installed: { version: "0.9.9", infraContractVersion: 32 },
      installedManifest: null,
      route: "converge",
      expect: "refused/min-from-version",
    },
    {
      name: "automatic: each step meets the policy",
      route: "converge",
      trigger: "auto",
      policy: { autoConverge: true },
      expect: "0.12.28@keep-config,0.12.33@target",
    },
    {
      name: "automatic: a stone the policy does not install",
      route: "converge",
      trigger: "auto",
      policy: { autoConverge: true, autoPatch: false, autoSecurity: true },
      target: release("0.12.33", {
        directFromVersion: "0.12.25",
        infraContractVersion: 33,
        rollConfigVersion: 4,
        security: true,
        advisories: ["GHSA-abcd-efgh-ijkm"],
      }),
      expect: "refused/policy",
      reasonContains: "which this update installs on the way",
    },
    {
      name: "automatic: a stone with destructive migrations",
      route: "converge",
      trigger: "auto",
      policy: { autoConverge: true },
      candidates: [
        release("0.12.28", {
          migrations: { contract: true, lastContractVersion: "0.12.28", head: "x" },
        }),
      ],
      expect: "refused/contract-migrations",
    },
    {
      name: "automatic converge without the Owner's autoConverge",
      route: "converge",
      trigger: "auto",
      expect: "refused/policy",
    },
  ];

  const run = (row: PathRow) => {
    const input: PathAssessmentInput = {
      request: { targetVersion: (row.target ?? TARGET).version, trigger: row.trigger ?? "manual" },
      manifest: { ok: true, manifest: row.target ?? TARGET },
      installed: row.installed ?? { version: "0.12.22", infraContractVersion: 32 },
      policy: { ...POLICY, ...row.policy },
      now: NOW,
      route: row.route ?? "app_roll",
      candidates: row.candidates ?? RELEASES,
      installedManifest: row.installedManifest === undefined ? INSTALLED_22 : row.installedManifest,
      ...(row.resumeStone ? { resumeStone: row.resumeStone } : {}),
      ...(row.resumeBackup ? { resumeBackup: row.resumeBackup } : {}),
    };
    return assessUpgradePath(input);
  };

  it.each(PATH_ROWS.map((r) => [r.name, r] as const))("%s", (_name, row) => {
    const d = run(row);
    const got =
      d.kind === "proceed"
        ? d.steps.map((s) => `${s.manifest.version}@${s.roll}`).join(",")
        : `${d.status}/${d.codes.join(",")}`;
    expect(got).toBe(row.expect);
    if (row.reasonContains) expect(d.kind === "stop" ? d.reason : "").toContain(row.reasonContains);
    // Never the v0.12.29 message: an Owner has no button for "install v0.12.25 first".
    if (d.kind === "stop") expect(d.reason).not.toMatch(/Install v\d+\.\d+\.\d+ first/);
  });

  it("names each step's destructive migrations for the Owner's click", () => {
    const d = run({
      name: "warnings",
      route: "converge",
      candidates: [
        release("0.12.28", {
          migrations: { contract: true, lastContractVersion: "0.12.28", head: "x" },
        }),
      ],
      expect: "",
    });
    expect(d.kind === "proceed" ? d.warnings.join(" ") : "").toContain(
      "v0.12.28: This release makes database changes",
    );
  });

  it("keeps the target's manifest as the request's facts when a stone stops it", () => {
    const d = run({
      name: "facts",
      route: "converge",
      trigger: "auto",
      policy: { autoConverge: true },
      candidates: [
        release("0.12.28", {
          migrations: { contract: true, lastContractVersion: "0.12.28", head: "x" },
        }),
      ],
      expect: "",
    });
    expect(d.kind === "stop" ? d.manifest?.version : null).toBe("0.12.33");
  });
});

describe("pluginApprovalHold — stop at the stone for plugin approvals (#1993)", () => {
  const D2 = (c: string) => c.repeat(64);
  const plugin = (slug: string, digest: string) => ({
    slug,
    version: "1.0.0",
    manifestDigest: D2(digest),
    manifest: { slug },
  });
  const m = (version: string, plugins?: ReturnType<typeof plugin>[]): ReleaseManifest => ({
    ...MANIFEST,
    version,
    ...(plugins ? { plugins } : {}),
  });

  it("names every shipped plugin whose manifest the target changes", () => {
    expect(
      pluginApprovalHold(
        m("0.12.28", [plugin("forms", "a"), plugin("search", "b"), plugin("comments", "c")]),
        m("0.12.33", [plugin("forms", "d"), plugin("search", "b"), plugin("comments", "e")]),
      ),
    ).toEqual({ stone: "0.12.28", plugins: ["comments", "forms"] });
  });

  it("runs straight through when the target changes no plugin manifest", () => {
    expect(
      pluginApprovalHold(
        m("0.12.28", [plugin("forms", "a")]),
        m("0.12.33", [plugin("forms", "a")]),
      ),
    ).toBeNull();
  });

  it("a plugin the target adds is not active anywhere yet: no stop", () => {
    expect(
      pluginApprovalHold(
        m("0.12.28", [plugin("forms", "a")]),
        m("0.12.33", [plugin("forms", "a"), plugin("new", "f")]),
      ),
    ).toBeNull();
  });

  it("a stone from before approvals ahead (#1894) could not show them: no stop", () => {
    expect(pluginApprovalHold(m("0.12.24"), m("0.12.33", [plugin("forms", "d")]))).toBeNull();
  });

  it("assessUpgradePath carries the hold after the stones, never on a direct update", () => {
    const stone = {
      ...MANIFEST,
      version: "0.12.28",
      digests: { ...MANIFEST.digests, "mcp-auth-proxy": D("e") },
      minFromVersion: "0.10.0",
      infraContractVersion: 32,
      plugins: [plugin("forms", "a")],
    };
    const target = {
      ...stone,
      version: "0.12.33",
      directFromVersion: "0.12.25",
      infraContractVersion: 33,
      rollConfigVersion: 4,
      plugins: [plugin("forms", "d")],
    };
    const input = (installed: string) => ({
      request: { targetVersion: "0.12.33", trigger: "manual" as const },
      manifest: { ok: true as const, manifest: target },
      installed: { version: installed, infraContractVersion: 32 },
      policy: POLICY,
      now: NOW,
      route: "converge" as const,
      candidates: [stone],
      installedManifest: { ...stone, version: installed, plugins: undefined },
    });
    const hop = assessUpgradePath(input("0.12.22"));
    expect(hop.kind === "proceed" ? hop.hold : "stopped").toEqual({
      stone: "0.12.28",
      plugins: ["forms"],
    });
    const direct = assessUpgradePath(input("0.12.28"));
    expect(direct.kind === "proceed" ? direct.hold : "stopped").toBeNull();
  });
});
