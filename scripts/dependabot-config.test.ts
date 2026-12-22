// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #25 regression contract over `.github/dependabot.yml`.
 *
 * The Dependabot config is a single file GitHub parses server-side and
 * acts on autonomously. A typo, a dropped field, or a renamed ecosystem
 * would silently break the auto-update loop in ways that only surface
 * weeks later when a PR fails to arrive. This test locks every
 * load-bearing field so a regression fires locally before merge.
 *
 * Each assertion names the invariant that would fail if the field were
 * removed; the cross-references to CLAUDE.md / the issue scope are in
 * the same file the assertion guards.
 *
 * S1: SPDX header is the file's first non-blank line (CLAUDE.md §5).
 * S2: `version: 2` (Dependabot's required schema version).
 * S3: three `updates` entries — one per ecosystem.
 * S4: bun block targets the repo root ONLY (`directory: "/"`). A root
 *     run resolves every workspace through the root `package.json`
 *     `workspaces` field and updates the manifests plus the single root
 *     bun.lock together; per-workspace directories produced duplicate
 *     PRs that never touched bun.lock and always failed "Lockfile
 *     freshness".
 * S5: every ecosystem block carries `schedule.interval: weekly`,
 *     `schedule.day: monday` (issue #25 AC #2 — first PR within
 *     7 days).
 * S6: every block carries `labels: ["dependencies"]` so issue #25
 *     AC #3 security PRs are filterable on arrival.
 * S7: every block carries `commit-message.prefix: "chore(deps)"` so
 *     PR titles match Conventional Commits (CLAUDE.md §9).
 * S8: bun block carries `versioning-strategy: "increase"`, NOT
 *     `lockfile-only`. Every workspace `package.json` uses exact pins
 *     (no `^`/`~`); under lockfile-only Dependabot only updates the
 *     lockfile, but the lockfile can't move while the constraint is
 *     exact, so lockfile-only would silently produce zero PRs.
 * S9: every block carries `rebase-strategy: "auto"` so PRs stay
 *     mergeable as `main` advances.
 * S10: every block carries `open-pull-requests-limit: 10` so the
 *     first weekly run can't open all 22+ workspace PRs at once.
 * S11: every block carries a `minor-and-patch` group with
 *     `update-types: ["minor", "patch"]` (issue #25 scope — keeps
 *     majors as individual PRs for focused breaking-change review).
 * S12: every block carries `cooldown.default-days: 3` so brand-new
 *     releases don't reach the queue (defends against publish-then-
 *     yank / publish-then-hot-patch). Security PRs ignore cooldown.
 * S13: negative assertions — no `registries`, no `allow`, no
 *     `reviewers`, no `assignees`. These are deliberately deferred
 *     until the conventions form on real Dependabot PR traffic.
 * S14: the bun block ignores lighthouse >=13.6.0. That release pulls
 *     the FSL-licensed `sentry` CLI, which the licence gate refuses
 *     (CLAUDE.md §3, #1355); a mistyped entry would let it back into
 *     the grouped PR and fail the whole group every week. Drop this
 *     assertion together with the entry once #1355 is resolved.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as yaml from "js-yaml";

const REPO_ROOT = join(import.meta.dir, "..");
const CONFIG_PATH = join(REPO_ROOT, ".github", "dependabot.yml");
const RAW = readFileSync(CONFIG_PATH, "utf8");

type CommitMessage = {
  prefix?: string;
  "prefix-development"?: string;
};

type ScheduleBlock = {
  interval?: string;
  day?: string;
  time?: string;
  timezone?: string;
};

type GroupBlock = {
  "update-types"?: ReadonlyArray<string>;
  patterns?: ReadonlyArray<string>;
};

type CooldownBlock = {
  "default-days"?: number;
};

type IgnoreEntry = {
  "dependency-name"?: string;
  versions?: ReadonlyArray<string>;
  "update-types"?: ReadonlyArray<string>;
};

type UpdateEntry = {
  "package-ecosystem"?: string;
  directory?: string;
  directories?: ReadonlyArray<string>;
  schedule?: ScheduleBlock;
  labels?: ReadonlyArray<string>;
  "commit-message"?: CommitMessage;
  "versioning-strategy"?: string;
  "rebase-strategy"?: string;
  "open-pull-requests-limit"?: number;
  cooldown?: CooldownBlock;
  groups?: Record<string, GroupBlock>;
  ignore?: ReadonlyArray<IgnoreEntry>;
  registries?: unknown;
  allow?: unknown;
  reviewers?: unknown;
  assignees?: unknown;
};

type DependabotConfig = {
  version?: number;
  updates?: ReadonlyArray<UpdateEntry>;
};

const parsed = yaml.load(RAW) as DependabotConfig;

const updates = parsed.updates ?? [];
const bunEntry = updates.find((u) => u["package-ecosystem"] === "bun");
const actionsEntry = updates.find((u) => u["package-ecosystem"] === "github-actions");
const dockerEntry = updates.find((u) => u["package-ecosystem"] === "docker");

const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
  workspaces?: ReadonlyArray<string>;
};

describe("S1: SPDX header", () => {
  it("first non-blank line is the MPL-2.0 SPDX marker", () => {
    const firstNonBlank = RAW.split("\n").find((l) => l.trim().length > 0);
    expect(firstNonBlank).toBe("# SPDX-License-Identifier: MPL-2.0");
  });
});

describe("S2 + S3: schema version + entry count", () => {
  it("version is 2", () => {
    expect(parsed.version).toBe(2);
  });

  it("has exactly three update entries", () => {
    expect(updates).toHaveLength(3);
  });

  it("covers bun, github-actions, and docker", () => {
    expect(bunEntry).toBeDefined();
    expect(actionsEntry).toBeDefined();
    expect(dockerEntry).toBeDefined();
  });
});

describe("S4: bun block targets the repo root only", () => {
  it('uses `directory: "/"` and no per-workspace `directories`', () => {
    expect(bunEntry?.directory).toBe("/");
    expect(bunEntry?.directories).toBeUndefined();
  });

  it("root package.json declares workspaces, so the root run covers them", () => {
    expect(rootPkg.workspaces?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("S5: weekly Monday schedule on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: interval weekly, day monday", (_ecosystem, entry) => {
    expect(entry?.schedule?.interval).toBe("weekly");
    expect(entry?.schedule?.day).toBe("monday");
  });
});

describe("S6: dependencies label on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: labels === ['dependencies']", (_ecosystem, entry) => {
    expect(entry?.labels).toEqual(["dependencies"]);
  });
});

describe("S7: Conventional Commits commit-message prefix", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: prefix is `chore(deps)`", (_ecosystem, entry) => {
    expect(entry?.["commit-message"]?.prefix).toBe("chore(deps)");
  });

  it("bun block carries `chore(deps-dev)` for devDependencies", () => {
    expect(bunEntry?.["commit-message"]?.["prefix-development"]).toBe("chore(deps-dev)");
  });
});

describe("S8: bun block uses versioning-strategy `increase`", () => {
  it("not `lockfile-only` (would be a no-op against exact pins)", () => {
    expect(bunEntry?.["versioning-strategy"]).toBe("increase");
  });
});

describe("S9: rebase-strategy `auto` on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: rebase-strategy auto", (_ecosystem, entry) => {
    expect(entry?.["rebase-strategy"]).toBe("auto");
  });
});

describe("S10: open-pull-requests-limit 10 on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: cap is 10", (_ecosystem, entry) => {
    expect(entry?.["open-pull-requests-limit"]).toBe(10);
  });
});

describe("S11: minor-and-patch group on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: groups.minor-and-patch update-types === ['minor', 'patch']", (_ecosystem, entry) => {
    const group = entry?.groups?.["minor-and-patch"];
    expect(group).toBeDefined();
    expect(group?.["update-types"]).toEqual(["minor", "patch"]);
  });
});

describe("S12: cooldown default-days 3 on every block", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: cooldown.default-days is 3", (_ecosystem, entry) => {
    expect(entry?.cooldown?.["default-days"]).toBe(3);
  });
});

describe("S13: deferred-scope keys stay absent", () => {
  it.each([
    ["bun", bunEntry],
    ["github-actions", actionsEntry],
    ["docker", dockerEntry],
  ])("%s: no registries / allow / reviewers / assignees keys", (_ecosystem, entry) => {
    expect(entry?.registries).toBeUndefined();
    expect(entry?.allow).toBeUndefined();
    expect(entry?.reviewers).toBeUndefined();
    expect(entry?.assignees).toBeUndefined();
  });
});

describe("docker block covers the right paths", () => {
  it("covers every app's Dockerfile, every published image's and the root compose file", () => {
    // Derived from the tree, so a new service image cannot be missed (the
    // MCP-Auth-Proxy was, and its base fell behind the gateway's). The
    // release-images.yml matrix adds the ops image, whose Dockerfile lives
    // in packages/provisioning and whose runtime base is pinned by digest.
    const appDirs = readdirSync(join(REPO_ROOT, "apps"))
      .filter((app) => existsSync(join(REPO_ROOT, "apps", app, "Dockerfile")))
      .map((app) => `/apps/${app}`);
    const releaseImages = yaml.load(
      readFileSync(join(REPO_ROOT, ".github", "workflows", "release-images.yml"), "utf8"),
    ) as { jobs: { build: { strategy: { matrix: { include: Array<{ dockerfile: string }> } } } } };
    const publishedDirs = releaseImages.jobs.build.strategy.matrix.include.map(
      (entry) => `/${dirname(entry.dockerfile)}`,
    );
    const dirs = new Set(dockerEntry?.directories ?? []);
    expect(dirs).toEqual(new Set([...appDirs, ...publishedDirs, "/"]));
  });

  it("bumps the distroless base of every service image in one PR, before minor-and-patch", () => {
    // The gateway, the MCP-Auth-Proxy and the bug intake must share one
    // distroless digest (scripts/service-image.test.ts); a bump of one alone
    // always fails.
    const names = Object.keys(dockerEntry?.groups ?? {});
    expect(dockerEntry?.groups?.distroless?.patterns).toEqual(["gcr.io/distroless/*"]);
    expect(names.indexOf("distroless")).toBeLessThan(names.indexOf("minor-and-patch"));
  });
});

describe("github-actions block covers workflows and composite actions", () => {
  // "/" makes Dependabot read .github/workflows only; the composite actions
  // under .github/actions/ hold SHA pins too (#104) and would go stale
  // without their own directory entry.
  it("directories are / and /.github/actions/*", () => {
    expect(actionsEntry?.directory).toBeUndefined();
    expect(new Set(actionsEntry?.directories ?? [])).toEqual(new Set(["/", "/.github/actions/*"]));
  });
});

describe("S14: lighthouse held below 13.6.0 until #1355", () => {
  it("bun block ignores lighthouse >=13.6.0", () => {
    const entry = bunEntry?.ignore?.find((i) => i["dependency-name"] === "lighthouse");
    expect(entry?.versions).toEqual([">=13.6.0"]);
  });
});
