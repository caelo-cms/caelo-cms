// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  AUTO_UPDATE_MAX_CANDIDATES,
  type AutoUpdateCandidate,
  type AutoUpdateInput,
  autoUpdateCandidates,
  decideAutoUpdate,
  isPausedAt,
  isSecurityRelease,
  nextWindowOpening,
  type ReleaseFacts,
} from "./auto-update.js";
import type { StoredUpdatePolicy } from "./platform-updates.js";

const NOW = new Date("2026-10-14T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const POLICY: StoredUpdatePolicy = {
  mode: "auto",
  autoSecurity: true,
  autoPatch: true,
  autoMinor: false,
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
  updatedAt: "2026-10-01T00:00:00Z",
};

const FACTS: ReleaseFacts = {
  security: false,
  advisories: [],
  contractMigrations: false,
  infraChange: false,
  withdrawn: [],
};
const SECURITY: ReleaseFacts = {
  ...FACTS,
  security: true,
  advisories: ["GHSA-abcd-efgh-jkmp"],
};

const INSTALLED = "0.10.47";
const NO_PLUGIN_CHANGES = { known: true, awaitingApproval: [], unapprovable: [] } as const;
const awaiting = (...slugs: string[]) => ({ ...NO_PLUGIN_CHANGES, awaitingApproval: slugs });
const VERSIONS = { patch: "0.10.48", minor: "0.11.0", major: "1.0.0" } as const;

/** One candidate release (#1910); defaults: a patch release out for 48 h, nothing changed. */
function candidate(over: Partial<AutoUpdateCandidate> & { publishedHoursAgo?: number } = {}) {
  const { publishedHoursAgo = 48, ...rest } = over;
  return {
    version: VERSIONS.patch,
    publishedAt: hoursAgo(publishedHoursAgo),
    facts: FACTS,
    pluginChanges: NO_PLUGIN_CHANGES,
    priorAttempt: null,
    ...rest,
  } satisfies AutoUpdateCandidate;
}

/**
 * The input for one newest release (the tests before #1910): the release's
 * own fields go into its candidate, `older` adds older candidates behind it.
 */
function input(
  over: Partial<Omit<AutoUpdateInput, "candidates" | "latestVersion">> &
    Partial<Omit<AutoUpdateCandidate, "version">> & {
      version?: string;
      publishedHoursAgo?: number;
      older?: AutoUpdateCandidate[];
    },
) {
  const {
    version = VERSIONS.patch,
    publishedHoursAgo = 48,
    publishedAt,
    facts,
    pluginChanges,
    priorAttempt,
    older = [],
    ...rest
  } = over;
  const newest = candidate({
    version,
    publishedHoursAgo,
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(facts !== undefined ? { facts } : {}),
    ...(pluginChanges !== undefined ? { pluginChanges } : {}),
    ...(priorAttempt !== undefined ? { priorAttempt } : {}),
  });
  return {
    policy: POLICY,
    installedVersion: INSTALLED,
    latestVersion: version,
    candidates: [newest, ...older],
    upgraderAvailable: true,
    convergeAvailable: true,
    skippedVersion: null,
    now: NOW,
    ...rest,
  } satisfies AutoUpdateInput;
}

describe("decideAutoUpdate — release type × policy toggles", () => {
  type Kind = keyof typeof VERSIONS;
  const cases: [Kind, boolean, Partial<StoredUpdatePolicy>, string, string | null][] = [
    // [type, security, policy toggles, expected action, expected basis]
    ["patch", false, { autoPatch: true }, "install", "patch"],
    ["patch", false, { autoPatch: false, autoSecurity: true }, "notify", null],
    ["minor", false, { autoMinor: true }, "install", "minor"],
    ["minor", false, { autoMinor: false, autoPatch: true }, "notify", null],
    ["patch", true, { autoSecurity: true, autoPatch: false }, "install", "security"],
    ["minor", true, { autoSecurity: true, autoMinor: false }, "install", "security"],
    ["patch", true, { autoSecurity: false, autoPatch: true }, "install", "patch"],
    ["minor", true, { autoSecurity: false, autoMinor: false }, "notify", null],
    // Major never installs automatically, whatever is switched on.
    ["major", false, { autoPatch: true, autoMinor: true, autoSecurity: true }, "notify", null],
    ["major", true, { autoPatch: true, autoMinor: true, autoSecurity: true }, "notify", null],
  ];
  it.each(cases)("%s (security=%s) %o → %s", (kind, security, toggles, action, basis) => {
    const d = decideAutoUpdate(
      input({
        version: VERSIONS[kind],
        policy: { ...POLICY, ...toggles },
        facts: security ? SECURITY : FACTS,
      }),
    );
    expect(d.action).toBe(action);
    expect("basis" in d ? d.basis : null).toBe(basis);
  });
});

describe("decideAutoUpdate — security flag needs a published advisory", () => {
  it("a manifest saying security without a GHSA is a normal release", () => {
    const facts = { ...FACTS, security: isSecurityRelease({ security: true, advisories: [] }) };
    const d = decideAutoUpdate(
      input({ policy: { ...POLICY, autoPatch: false }, facts, publishedHoursAgo: 3 }),
    );
    expect(d.action).toBe("notify");
  });
  it("isSecurityRelease", () => {
    expect(isSecurityRelease({ security: true, advisories: ["GHSA-abcd-efgh-jkmp"] })).toBe(true);
    expect(isSecurityRelease({ security: true, advisories: [] })).toBe(false);
    expect(isSecurityRelease({ security: false, advisories: ["GHSA-abcd-efgh-jkmp"] })).toBe(false);
  });
});

describe("decideAutoUpdate — soak period", () => {
  const cases: [string, ReleaseFacts, Partial<StoredUpdatePolicy>, number, string][] = [
    ["patch inside the 24 h soak", FACTS, {}, 23, "wait"],
    ["patch after the 24 h soak", FACTS, {}, 25, "install"],
    ["security inside its 2 h soak", SECURITY, {}, 1, "wait"],
    ["security after its 2 h soak", SECURITY, {}, 3, "install"],
    ["security with zero soak", SECURITY, { securitySoakHours: 0 }, 0, "install"],
    // Security soak only applies when the release installs AS a security fix.
    [
      "security installed as patch keeps the patch soak",
      SECURITY,
      { autoSecurity: false },
      3,
      "wait",
    ],
    ["zero soak installs at once", FACTS, { soakHours: 0, securitySoakHours: 0 }, 0, "install"],
  ];
  it.each(cases)("%s", (_name, facts, policy, publishedHoursAgo, action) => {
    const d = decideAutoUpdate(
      input({ facts, policy: { ...POLICY, ...policy }, publishedHoursAgo }),
    );
    expect(d.action).toBe(action);
  });

  it("names when the wait ends", () => {
    const d = decideAutoUpdate(input({ publishedHoursAgo: 20 }));
    expect(d.action).toBe("wait");
    if (d.action !== "wait") return;
    expect(d.until?.toISOString()).toBe(new Date(NOW.getTime() + 4 * 3_600_000).toISOString());
    expect(d.paused).toBe(false);
  });

  it("a release without a publish date is blocked, not guessed", () => {
    const d = decideAutoUpdate(input({ publishedAt: null }));
    expect(d.action).toBe("blocked");
    expect(d.reason).toContain("publish date");
  });
});

describe("decideAutoUpdate — maintenance window", () => {
  // NOW is 12:00 UTC = 14:00 in Berlin (CEST).
  const cases: [string, Partial<StoredUpdatePolicy>, string][] = [
    [
      "inside a daytime window",
      { windowStart: "13:00", windowEnd: "15:00", windowTimezone: "Europe/Berlin" },
      "install",
    ],
    [
      "outside a night window",
      { windowStart: "02:00", windowEnd: "05:00", windowTimezone: "Europe/Berlin" },
      "wait",
    ],
    [
      "inside a window spanning midnight (UTC)",
      { windowStart: "11:00", windowEnd: "01:00" },
      "install",
    ],
    ["no window = any time", {}, "install"],
  ];
  it.each(cases)("%s", (_name, policy, action) => {
    expect(decideAutoUpdate(input({ policy: { ...POLICY, ...policy } })).action).toBe(action);
  });

  it("waits until the window opens", () => {
    const d = decideAutoUpdate(
      input({
        policy: {
          ...POLICY,
          windowStart: "02:00",
          windowEnd: "05:00",
          windowTimezone: "Europe/Berlin",
        },
      }),
    );
    expect(d.action === "wait" && d.until?.toISOString()).toBe("2026-10-15T00:00:00.000Z");
  });

  it("soak ending outside the window waits for the next opening", () => {
    const d = decideAutoUpdate(
      input({
        publishedHoursAgo: 23, // soak ends 13:00 UTC
        policy: { ...POLICY, windowStart: "20:00", windowEnd: "22:00" },
      }),
    );
    expect(d.action === "wait" && d.until?.toISOString()).toBe("2026-10-14T20:00:00.000Z");
  });
});

describe("decideAutoUpdate — pause", () => {
  const cases: [string, Partial<StoredUpdatePolicy>, string, boolean][] = [
    [
      "paused indefinitely by the Owner",
      { paused: true, pausedAt: hoursAgo(1), pausedByOwner: true },
      "wait",
      true,
    ],
    [
      "paused after a failure",
      { paused: true, pausedAt: hoursAgo(1), pausedReason: "rolled back" },
      "wait",
      true,
    ],
    [
      "paused until tomorrow",
      {
        paused: true,
        pausedAt: hoursAgo(1),
        pausedByOwner: true,
        pausedUntil: "2026-10-15T00:00:00Z",
      },
      "wait",
      true,
    ],
    [
      "pause already over",
      { paused: true, pausedAt: hoursAgo(30), pausedByOwner: true, pausedUntil: hoursAgo(1) },
      "install",
      false,
    ],
  ];
  it.each(cases)("%s", (_name, policy, action, paused) => {
    const d = decideAutoUpdate(input({ policy: { ...POLICY, ...policy } }));
    expect(d.action).toBe(action);
    if (d.action === "wait") expect(d.paused).toBe(paused);
  });

  it("isPausedAt", () => {
    expect(isPausedAt({ paused: false, pausedUntil: null }, NOW)).toBe(false);
    expect(isPausedAt({ paused: true, pausedUntil: null }, NOW)).toBe(true);
    expect(isPausedAt({ paused: true, pausedUntil: hoursAgo(-1) }, NOW)).toBe(true);
    expect(isPausedAt({ paused: true, pausedUntil: hoursAgo(1) }, NOW)).toBe(false);
  });
});

describe("decideAutoUpdate — releases that never install automatically", () => {
  const cases: [string, Parameters<typeof input>[0], string][] = [
    // autoConverge is off by default: the Owner installs it (#819).
    ["infra change", { facts: { ...FACTS, infraChange: true } }, "manual"],
    ["infra change on a security fix", { facts: { ...SECURITY, infraChange: true } }, "manual"],
    [
      "infra change, no converge job on this install",
      { facts: { ...FACTS, infraChange: true }, convergeAvailable: false },
      "needs_cloud_shell",
    ],
    ["destructive migrations", { facts: { ...FACTS, contractMigrations: true } }, "manual"],
    ["destructive security fix", { facts: { ...SECURITY, contractMigrations: true } }, "manual"],
    ["manifest unreadable", { facts: { unavailable: "HTTP 404" } }, "blocked"],
    ["no upgrader", { upgraderAvailable: false }, "blocked"],
  ];
  it.each(cases)("%s → %s", (_name, over, action) => {
    expect(decideAutoUpdate(input(over)).action).toBe(action);
  });

  it("auto_converge on installs a cloud-setup change through the converge job (#819)", () => {
    const everything = {
      ...POLICY,
      autoSecurity: true,
      autoPatch: true,
      autoMinor: true,
      autoConverge: true,
    };
    for (const facts of [
      { ...FACTS, infraChange: true },
      { ...SECURITY, infraChange: true },
    ]) {
      for (const version of [VERSIONS.patch, VERSIONS.minor]) {
        const d = decideAutoUpdate(input({ policy: everything, facts, version }));
        expect(d.action).toBe("install");
        expect(d.action === "install" && d.route).toBe("converge");
      }
    }
  });

  it("auto_converge only widens WHERE a release may install, never WHICH kinds", () => {
    const d = decideAutoUpdate(
      input({
        policy: { ...POLICY, autoPatch: false, autoSecurity: false, autoConverge: true },
        facts: { ...FACTS, infraChange: true },
      }),
    );
    expect(d.action).toBe("notify");
  });

  it("auto_converge still waits for the soak period and never takes destructive migrations", () => {
    const on = { ...POLICY, autoPatch: true, autoConverge: true };
    const soaking = decideAutoUpdate(
      input({ policy: on, facts: { ...FACTS, infraChange: true }, publishedHoursAgo: 1 }),
    );
    expect(soaking.action).toBe("wait");
    expect(soaking.action === "wait" && soaking.route).toBe("converge");
    const destructive = decideAutoUpdate(
      input({ policy: on, facts: { ...FACTS, infraChange: true, contractMigrations: true } }),
    );
    expect(destructive.action).toBe("manual");
  });

  it("a converge-route install needs the converge job, not the upgrader", () => {
    const on = { ...POLICY, autoPatch: true, autoConverge: true };
    const d = decideAutoUpdate(
      input({ policy: on, facts: { ...FACTS, infraChange: true }, upgraderAvailable: false }),
    );
    expect(d.action).toBe("install");
    const none = decideAutoUpdate(
      input({ policy: on, facts: { ...FACTS, infraChange: true }, convergeAvailable: false }),
    );
    expect(none.action).toBe("needs_cloud_shell");
  });

  it("auto_converge off: the Owner installs it from Settings → Updates", () => {
    const d = decideAutoUpdate(input({ facts: { ...FACTS, infraChange: true } }));
    expect(d.action).toBe("manual");
    expect(d.reason).toContain("Settings → Updates");
  });

  it("auto_converge does not touch releases without a cloud-setup change", () => {
    const off = decideAutoUpdate(input({}));
    const on = decideAutoUpdate(input({ policy: { ...POLICY, autoConverge: true } }));
    expect(on).toEqual(off);
  });

  it("infra unknown here is left to the upgrader (it checks install.json)", () => {
    expect(decideAutoUpdate(input({ facts: { ...FACTS, infraChange: null } })).action).toBe(
      "install",
    );
  });

  it("an infra-changing major is still just a major (notify)", () => {
    const d = decideAutoUpdate(
      input({ version: VERSIONS.major, facts: { ...FACTS, infraChange: true } }),
    );
    expect(d.action).toBe("notify");
  });
});

describe("decideAutoUpdate — upgrader not ready", () => {
  it("names why the upgrader cannot take the release (e.g. the self-hosted agent)", () => {
    const d = decideAutoUpdate({
      ...input({}),
      upgraderAvailable: false,
      upgraderProblem: "The update agent on box-1 has not checked in since 10:00.",
    });
    expect(d.action).toBe("blocked");
    expect(d.reason).toContain("has not checked in");
  });
});

describe("decideAutoUpdate — modes and versions", () => {
  it.each([
    ["up to date", { version: INSTALLED }, "none"],
    ["older release", { version: "0.10.40" }, "none"],
    ["notify mode", { policy: { ...POLICY, mode: "notify" as const } }, "notify"],
    [
      "notify mode, infra change",
      { policy: { ...POLICY, mode: "notify" as const }, facts: { ...FACTS, infraChange: true } },
      "notify",
    ],
    ["pre-release", { version: "0.11.0-rc.1" }, "notify"],
  ] as const)("%s → %s", (_name, over, action) => {
    expect(decideAutoUpdate(input(over as Parameters<typeof input>[0])).action).toBe(action);
  });

  it("no release known yet → none", () => {
    expect(decideAutoUpdate({ ...input({}), latestVersion: null, candidates: [] }).action).toBe(
      "none",
    );
  });
});

describe("decideAutoUpdate — the Owner skipped a scheduled install (#868)", () => {
  it("does not install or schedule the skipped release, but still offers it", () => {
    for (const publishedHoursAgo of [48, 2]) {
      const d = decideAutoUpdate(input({ publishedHoursAgo, skippedVersion: VERSIONS.patch }));
      expect(d.action).toBe("notify");
      if (d.action !== "notify") continue;
      expect(d.version).toBe(VERSIONS.patch);
      expect(d.reason).toContain("skipped the automatic install of v0.10.48");
    }
  });

  it("installs a newer release than the skipped one automatically again", () => {
    const d = decideAutoUpdate(input({ version: "0.10.49", skippedVersion: VERSIONS.patch }));
    expect(d.action).toBe("install");
  });

  it("leaves every other decision about the skipped release as it was", () => {
    const d = decideAutoUpdate(
      input({ skippedVersion: VERSIONS.patch, facts: { ...FACTS, contractMigrations: true } }),
    );
    expect(d.action).toBe("manual");
  });
});

describe("decideAutoUpdate — plugin changes the Owner has not approved (#1894)", () => {
  it("waits for the approval and names the plugins and where to approve", () => {
    const d = decideAutoUpdate(input({ pluginChanges: awaiting("forms", "seo") }));
    expect(d.action).toBe("wait");
    if (d.action !== "wait") return;
    expect(d.pluginApproval).toBe(true);
    expect(d.paused).toBe(false);
    // Waits for the Owner, not for a time.
    expect(d.until).toBeNull();
    expect(d.reason).toContain("forms, seo");
    expect(d.reason).toContain("Settings → Updates");
    expect(d.reason).toContain("would stop on the live site");
  });

  it("installs once every change is approved", () => {
    const d = decideAutoUpdate(input({ pluginChanges: NO_PLUGIN_CHANGES }));
    expect(d.action).toBe("install");
  });

  it("asks for the approval during the soak too, so the Owner can give it early", () => {
    const d = decideAutoUpdate(input({ publishedHoursAgo: 2, pluginChanges: awaiting("forms") }));
    expect(d.action === "wait" && d.pluginApproval).toBe(true);
  });

  it("leaves the decisions that never install automatically as they are", () => {
    const manual = decideAutoUpdate(
      input({ pluginChanges: awaiting("forms"), facts: { ...FACTS, contractMigrations: true } }),
    );
    expect(manual.action).toBe("manual");
    const notify = decideAutoUpdate(
      input({
        pluginChanges: awaiting("forms"),
        policy: { ...POLICY, mode: "notify" as const },
      }),
    );
    expect(notify.action).toBe("notify");
    const paused = decideAutoUpdate(
      input({ pluginChanges: awaiting("forms"), policy: { ...POLICY, paused: true } }),
    );
    expect(paused.action === "wait" && paused.paused && !paused.pluginApproval).toBe(true);
  });

  it("waits while the release's plugin changes are not read yet", () => {
    const d = decideAutoUpdate(input({ pluginChanges: { ...NO_PLUGIN_CHANGES, known: false } }));
    expect(d.action).toBe("wait");
    if (d.action !== "wait") return;
    expect(d.pluginApproval).toBe(false);
    expect(d.until).toBeNull();
    expect(d.reason).toContain("once Caelo has read which of the site's plugins it changes");
  });

  it("leaves a change that cannot be approved ahead to the Owner's install", () => {
    const d = decideAutoUpdate(
      input({ pluginChanges: { ...awaiting("forms"), unapprovable: ["comments"] } }),
    );
    expect(d.action).toBe("notify");
    expect(d.reason).toContain("comments");
    expect(d.reason).toContain("approves the plugin afterwards");
  });
});

describe("decideAutoUpdate — the newest release whose soak is over (#1910)", () => {
  // caelo-cms.com on 2026-12-02: v0.12.22 out 30 h, v0.12.24 out 10 h.
  const OLDER = "0.10.48";
  const NEWER = "0.10.50";
  const older = (over: Partial<AutoUpdateCandidate> & { publishedHoursAgo?: number } = {}) =>
    candidate({ version: OLDER, publishedHoursAgo: 30, ...over });

  it("installs the older release whose soak is over instead of waiting for the newest", () => {
    const d = decideAutoUpdate(input({ version: NEWER, publishedHoursAgo: 10, older: [older()] }));
    expect(d.action).toBe("install");
    expect(d.action === "install" && d.version).toBe(OLDER);
  });

  it("prefers the newest release that installs now", () => {
    const d = decideAutoUpdate(
      input({ version: NEWER, publishedHoursAgo: 26, older: [older({ publishedHoursAgo: 40 })] }),
    );
    expect(d.action === "install" && d.version).toBe(NEWER);
  });

  it("names the wait that ends first while none has soaked", () => {
    const d = decideAutoUpdate(
      input({ version: NEWER, publishedHoursAgo: 2, older: [older({ publishedHoursAgo: 20 })] }),
    );
    expect(d.action).toBe("wait");
    if (d.action !== "wait") return;
    expect(d.version).toBe(OLDER);
    expect(d.until?.toISOString()).toBe(new Date(NOW.getTime() + 4 * 3_600_000).toISOString());
  });

  it("leaves out a release the newest one withdraws", () => {
    const d = decideAutoUpdate(
      input({
        version: NEWER,
        publishedHoursAgo: 10,
        facts: { ...FACTS, withdrawn: [OLDER] },
        older: [older()],
      }),
    );
    expect(d.action).toBe("wait");
    expect(d.action === "wait" && d.version).toBe(NEWER);
  });

  it("chooses nothing older while the newest release's manifest is unreadable", () => {
    const d = decideAutoUpdate(
      input({
        version: NEWER,
        publishedHoursAgo: 10,
        facts: { unavailable: "HTTP 404" },
        older: [older()],
      }),
    );
    expect(d.action).toBe("blocked");
    expect(d.action === "blocked" && d.version).toBe(NEWER);
  });

  it("installs an allowed older patch when the newest is a minor the policy leaves to the Owner", () => {
    const d = decideAutoUpdate(input({ version: VERSIONS.minor, older: [older()] }));
    expect(d.action === "install" && d.version).toBe(OLDER);
  });

  it("installs an older release without destructive migrations when the newest has them", () => {
    const d = decideAutoUpdate(
      input({
        version: NEWER,
        facts: { ...FACTS, contractMigrations: true },
        older: [older()],
      }),
    );
    expect(d.action === "install" && d.version).toBe(OLDER);
  });

  it("reports the newest release's decision when no candidate installs or waits", () => {
    const d = decideAutoUpdate(
      input({
        version: NEWER,
        facts: { ...FACTS, contractMigrations: true },
        older: [older({ facts: { ...FACTS, contractMigrations: true } })],
      }),
    );
    expect(d.action).toBe("manual");
    expect(d.action === "manual" && d.version).toBe(NEWER);
  });

  it("never chooses the skipped release or an older one, but a newer one", () => {
    const skippedNewest = decideAutoUpdate(
      input({ version: NEWER, older: [older()], skippedVersion: NEWER }),
    );
    expect(skippedNewest.action).toBe("notify");
    expect(skippedNewest.reason).toContain(`skipped the automatic install of v${NEWER}`);
    const skippedOlder = decideAutoUpdate(
      input({ version: NEWER, publishedHoursAgo: 10, older: [older()], skippedVersion: OLDER }),
    );
    expect(skippedOlder.action === "wait" && skippedOlder.version).toBe(NEWER);
  });

  it("waits for an automatic install under way, whichever release it is", () => {
    const d = decideAutoUpdate(
      input({ version: NEWER, older: [older({ priorAttempt: "running" })] }),
    );
    expect(d.action).toBe("wait");
    if (d.action !== "wait") return;
    expect(d.version).toBe(OLDER);
    expect(d.reason).toContain("under way");
  });

  it("does not repeat an attempt that ended, and moves on to the next release", () => {
    const d = decideAutoUpdate(
      input({ version: NEWER, older: [older({ priorAttempt: "failed" })] }),
    );
    expect(d.action === "install" && d.version).toBe(NEWER);
    const only = decideAutoUpdate(input({ version: NEWER, priorAttempt: "refused" }));
    expect(only.action).toBe("notify");
    expect(only.reason).toContain("already tried (refused)");
  });

  it("does not install an older release whose plugin changes wait for an approval the page cannot give", () => {
    const d = decideAutoUpdate(
      input({
        version: NEWER,
        publishedHoursAgo: 10,
        older: [older({ pluginChanges: awaiting("forms") })],
      }),
    );
    expect(d.action === "wait" && d.version).toBe(NEWER);
  });

  it("a paused policy pauses every release", () => {
    const d = decideAutoUpdate(
      input({ version: NEWER, older: [older()], policy: { ...POLICY, paused: true } }),
    );
    expect(d.action === "wait" && d.paused && d.version).toBe(NEWER);
  });

  it("refuses inputs whose first candidate is not the newest release", () => {
    const d = decideAutoUpdate({ ...input({ version: NEWER }), latestVersion: "0.10.51" });
    expect(d.action).toBe("blocked");
  });
});

describe("autoUpdateCandidates (#1910)", () => {
  const at = (version: string) => ({ version, publishedAt: hoursAgo(1) });

  it("lists the stable releases newer than the installed one, newest first, the newest first of all", () => {
    const list = autoUpdateCandidates(
      at("0.10.50"),
      [at("0.10.49"), at("0.10.50"), at("0.10.51-rc.1"), at("0.10.47"), at("0.10.48")],
      INSTALLED,
    );
    expect(list.map((r) => r.version)).toEqual(["0.10.50", "0.10.49", "0.10.48"]);
  });

  it("ignores listed releases newer than the newest one", () => {
    const list = autoUpdateCandidates(at("0.10.49"), [at("0.10.50"), at("0.10.48")], INSTALLED);
    expect(list.map((r) => r.version)).toEqual(["0.10.49", "0.10.48"]);
  });

  it("is the newest release alone without a list, and empty when nothing is newer", () => {
    expect(autoUpdateCandidates(at("0.10.48"), null, INSTALLED)).toHaveLength(1);
    expect(autoUpdateCandidates(at(INSTALLED), [at("0.10.48")], INSTALLED)).toHaveLength(0);
    expect(autoUpdateCandidates(null, [at("0.10.48")], INSTALLED)).toHaveLength(0);
  });

  it("weighs at most AUTO_UPDATE_MAX_CANDIDATES releases", () => {
    const many = Array.from({ length: 20 }, (_, i) => at(`0.10.${48 + i}`));
    const list = autoUpdateCandidates(at("0.10.67"), many, INSTALLED);
    expect(list).toHaveLength(AUTO_UPDATE_MAX_CANDIDATES);
    expect(list[0]?.version).toBe("0.10.67");
  });
});

describe("nextWindowOpening", () => {
  it("returns the start of the next window in the window's time zone", () => {
    const p = { windowStart: "02:00", windowEnd: "05:00", windowTimezone: "America/New_York" };
    // 12:00 UTC = 08:00 New York (EDT) → next 02:00 New York = 06:00 UTC tomorrow.
    expect(nextWindowOpening(p, NOW)?.toISOString()).toBe("2026-10-15T06:00:00.000Z");
  });
  it("is `from` itself (rounded up to the minute) inside the window", () => {
    const p = { windowStart: "11:00", windowEnd: "13:00", windowTimezone: "UTC" };
    expect(nextWindowOpening(p, new Date("2026-10-14T12:00:30Z"))?.toISOString()).toBe(
      "2026-10-14T12:01:00.000Z",
    );
  });
});
