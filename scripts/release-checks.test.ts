// SPDX-License-Identifier: MPL-2.0

import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  RELEASE_DIRECT_FROM_VERSION,
  RELEASE_MIN_FROM_VERSION,
} from "../packages/provisioning/src/release-contract.ts";
import { compareSemver } from "../packages/provisioning/src/release-manifest.ts";
import {
  LEGACY_ROLL_CONFIG,
  ROLL_CONFIG_STEPS,
  ROLL_CONFIG_VERSION,
} from "../packages/shared/src/roll-config.ts";
import { gitFixture } from "./git-fixture.test-helpers.ts";
import {
  BREAKING_SUBJECT,
  breakingCommitsSince,
  changedPathsSince,
  changelogBaseTag,
  checkInfraContract,
  checkOwnerAction,
  checkRollConfig,
  checkRollConfigSince,
  expectedLastContractVersion,
  infraContractVersionAt,
  LAST_CONTRACT_BEFORE_MANIFESTS,
  lastContractVersionAt,
  parseAdvisoryList,
  previousStableTag,
  previousTag,
  RELEASE_COMMIT_SUBJECT,
  type ReleaseMeta,
  ReleaseMetaSchema,
  ROLL_GOLDEN_PATH,
  readTags,
  rollConfigVersionAt,
  setJsonVersionField,
  taggedAheadProblem,
  UNRELEASED_VERSION,
  validateReleaseMetaShape,
  verifyAdvisoriesPublished,
} from "./release-checks.ts";
import { buildReleaseManifest, parseDigestFlags } from "./release-manifest.ts";
import { checkWithdrawn, readWithdrawn } from "./release-withdrawn.ts";
import { rollCheckBase } from "./roll-config-check.ts";

const META: ReleaseMeta = {
  version: "0.11.0",
  security: false,
  advisories: [],
  acknowledgeContractMigrations: false,
  acknowledgeInfraNeutral: false,
  lastContractVersion: "0.10.42",
  ownerAction: null,
};
const GHSA = "GHSA-2c2m-4x8q-wx9f";
const d = (c: string) => `sha256:${c.repeat(64)}`;

describe("release-meta.json", () => {
  // Main is stamped with the unreleased marker and carries no declaration;
  // a release commit (what the release gate tests) carries its own.
  it("main has none; a release commit's parses and matches its version", () => {
    const root = resolve(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    if (pkg.version === UNRELEASED_VERSION) {
      expect(existsSync(join(root, "release-meta.json"))).toBe(false);
      expect(existsSync(join(root, "CHANGELOG.md"))).toBe(false);
      return;
    }
    const meta = ReleaseMetaSchema.parse(
      JSON.parse(readFileSync(join(root, "release-meta.json"), "utf8")),
    );
    expect(meta.version).toBe(pkg.version);
  });
});

describe("validateReleaseMetaShape", () => {
  it("accepts a normal release and a security release with a GHSA id", () => {
    expect(validateReleaseMetaShape(META)).toEqual([]);
    expect(validateReleaseMetaShape({ ...META, security: true, advisories: [GHSA] })).toEqual([]);
  });

  it("refuses security without advisories, advisories without security, and non-GHSA ids", () => {
    expect(validateReleaseMetaShape({ ...META, security: true })).toHaveLength(1);
    expect(validateReleaseMetaShape({ ...META, advisories: [GHSA] })).toHaveLength(1);
    expect(
      validateReleaseMetaShape({ ...META, security: true, advisories: ["CVE-2026-1"] }),
    ).toHaveLength(1);
  });

  it("#868: accepts one line of owner action, refuses blank, multi-line or overlong text", () => {
    expect(
      validateReleaseMetaShape({ ...META, ownerAction: "Re-enter the SMTP password." }),
    ).toEqual([]);
    for (const ownerAction of ["", " padded ", "two\nlines", "x".repeat(301)]) {
      expect(validateReleaseMetaShape({ ...META, ownerAction })).toHaveLength(1);
    }
  });

  it("parses the comma-list input", () => {
    expect(parseAdvisoryList(` ${GHSA} , ,${GHSA},GHSA-x `)).toEqual([GHSA, "GHSA-x"]);
    expect(parseAdvisoryList("")).toEqual([]);
  });
});

describe("verifyAdvisoriesPublished", () => {
  const api =
    (byId: Record<string, { status: number; body?: unknown }>) =>
    async (url: string, init?: RequestInit) => {
      expect(url).toStartWith(
        "https://api.github.com/repos/caelo-cms/caelo-cms/security-advisories/",
      );
      expect((init?.headers ?? {}) as Record<string, string>).toMatchObject({
        Authorization: "Bearer tkn",
      });
      const hit = byId[url.split("/").at(-1) ?? ""];
      return hit
        ? Response.json(hit.body ?? {}, { status: hit.status })
        : new Response("", { status: 404 });
    };

  it("passes only published advisories of this repo", async () => {
    const errors = await verifyAdvisoriesPublished(
      [GHSA, "GHSA-3c3c-3c3c-3c3c", "GHSA-4c4c-4c4c-4c4c"],
      {
        repo: "caelo-cms/caelo-cms",
        token: "tkn",
        fetch: api({
          [GHSA]: { status: 200, body: { ghsa_id: GHSA, state: "published" } },
          "GHSA-3c3c-3c3c-3c3c": {
            status: 200,
            body: { ghsa_id: "GHSA-3c3c-3c3c-3c3c", state: "draft" },
          },
        }),
      },
    );
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('"draft"');
    expect(errors[1]).toContain("HTTP 404");
  });
});

describe("previousStableTag", () => {
  const tags = ["0.10.42", "0.10.43", "0.11.0-rc.1", "0.9.0", "0.11.0"];
  it("picks the newest stable tag below the release", () => {
    expect(previousStableTag(tags, "0.11.1")).toBe("v0.11.0");
    expect(previousStableTag(tags, "0.11.0")).toBe("v0.10.43");
    expect(previousStableTag(tags, "0.11.0-rc.2")).toBe("v0.10.43");
    expect(previousStableTag(tags, "0.9.0")).toBeNull();
    expect(previousStableTag(tags, null)).toBe("v0.11.0");
  });
});

describe("checkInfraContract", () => {
  const stack = "packages/provisioning/stacks/gcp/index.ts";
  const base = { previous: 2, current: 2, acknowledgeInfraNeutral: false };

  it("fails when infra files changed without a bump, and names them", () => {
    const r = checkInfraContract({ ...base, changedPaths: [stack, "apps/admin/x.ts"] });
    expect(r.ok).toBe(false);
    expect(r.changedPaths).toEqual([stack]);
    expect(r.message).toContain("INFRA_CONTRACT_VERSION");
  });

  it("passes on a bump, on an infra-neutral acknowledgement, and when nothing relevant changed", () => {
    expect(checkInfraContract({ ...base, current: 3, changedPaths: [stack] }).ok).toBe(true);
    expect(
      checkInfraContract({ ...base, acknowledgeInfraNeutral: true, changedPaths: [stack] }).ok,
    ).toBe(true);
    expect(
      checkInfraContract({
        ...base,
        changedPaths: ["packages/provisioning/src/stack-converge.test.ts"],
      }).ok,
    ).toBe(true);
  });

  it("never allows the version to go down; a missing baseline passes", () => {
    expect(checkInfraContract({ ...base, current: 1, changedPaths: [] }).ok).toBe(false);
    expect(checkInfraContract({ ...base, previous: null, changedPaths: [stack] }).ok).toBe(true);
  });
});

describe("expectedLastContractVersion", () => {
  const base = { version: "0.11.0", contractMigrations: false, previousTag: "v0.10.50" };
  it("is the release itself when it carries contract migrations", () => {
    expect(
      expectedLastContractVersion({ ...base, contractMigrations: true, previous: "0.10.42" }),
    ).toBe("0.11.0");
  });

  it("carries the previous release's value forward, seeded for pre-manifest tags", () => {
    expect(expectedLastContractVersion({ ...base, previous: "0.10.48" })).toBe("0.10.48");
    expect(expectedLastContractVersion({ ...base, previous: null })).toBeNull();
    expect(expectedLastContractVersion({ ...base, previous: undefined })).toBe(
      LAST_CONTRACT_BEFORE_MANIFESTS,
    );
    expect(
      expectedLastContractVersion({ ...base, previousTag: null, previous: undefined }),
    ).toBeNull();
  });
});

/**
 * A roll golden with `installs` (one recorded install per entry, its admin's
 * arguments) and the live state each replays (`answers`, default: the
 * admin's env as `ENV=1`).
 */
const golden = (
  version: number,
  installs: Record<string, readonly string[]>,
  answers: Record<string, Record<string, { stdout: string; exitCode: number }>> = {},
) =>
  `${JSON.stringify(
    {
      rollConfigVersion: version,
      installs: Object.fromEntries(
        Object.entries(installs).map(([name, args]) => [name, { admin: args }]),
      ),
      answers: Object.fromEntries(
        Object.keys(installs).map((name) => [
          name,
          answers[name] ?? { "run services describe admin": { stdout: "ENV=1", exitCode: 0 } },
        ]),
      ),
    },
    null,
    2,
  )}\n`;

describe("checkRollConfig (#1993): a changed roll golden raises ROLL_CONFIG_VERSION", () => {
  const appRoll = "packages/provisioning/src/upgrade/app-roll.ts";
  const before = golden(4, { f1: ["--memory=2Gi"], big: ["--memory=2Gi"] });
  const changedGolden = golden(4, { f1: ["--memory=4Gi"], big: ["--memory=2Gi"] });
  const base = {
    previous: 4,
    current: 4,
    steps: [{ version: 4 }],
    changedPaths: [appRoll],
    goldenBefore: before,
  };

  it("refuses a changed golden without a raise, names the install, and offers no acknowledgement", () => {
    const r = checkRollConfig({ ...base, goldenNow: changedGolden });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("changed for f1 without a ROLL_CONFIG_VERSION raise");
    expect(r.message).toContain("No acknowledgement skips this rule");
  });

  it("accepts the change with a raise and its step", () => {
    const r = checkRollConfig({
      ...base,
      current: 5,
      steps: [{ version: 4 }, { version: 5 }],
      goldenNow: golden(5, { f1: ["--memory=4Gi"], big: ["--memory=2Gi"] }),
    });
    expect(r).toMatchObject({ ok: true, refactor: false });
  });

  it("a roll file changed with the golden unchanged is a refactor: no raise, a reminder", () => {
    const r = checkRollConfig({ ...base, goldenNow: before });
    expect(r).toMatchObject({ ok: true, refactor: true });
    expect(r.message).toContain("add that install to the golden");
    // Tests next to the roll files are no roll change at all.
    const tests = checkRollConfig({
      ...base,
      changedPaths: ["packages/shared/src/pool-budget.test.ts"],
      goldenNow: before,
    });
    expect(tests).toMatchObject({ ok: true, refactor: false });
  });

  it("a new install in the golden is coverage, not a change; a dropped one counts as a change", () => {
    const more = golden(4, { f1: ["--memory=2Gi"], big: ["--memory=2Gi"], gcp: ["x"] });
    expect(checkRollConfig({ ...base, goldenNow: more }).ok).toBe(true);
    const fewer = golden(4, { f1: ["--memory=2Gi"] });
    expect(checkRollConfig({ ...base, goldenNow: fewer }).ok).toBe(false);
  });

  it("refuses a raise without its step, a number that went down, a missing or broken golden", () => {
    expect(checkRollConfig({ ...base, current: 5, goldenNow: before }).ok).toBe(false);
    expect(checkRollConfig({ ...base, previous: 5, current: 4, goldenNow: before }).ok).toBe(false);
    expect(checkRollConfig({ ...base, goldenNow: null }).ok).toBe(false);
    expect(checkRollConfig({ ...base, goldenNow: "{" }).ok).toBe(false);
  });

  it("an edited live state of a recorded install counts as a change; a new answer does not (round 4, 1)", () => {
    // A PR adds CAELO_FOO to the contract AND to the recorded live env: the
    // arguments stay the same, the change would pass as a refactor.
    const live = (env: string) => ({
      f1: { "run services describe admin": { stdout: env, exitCode: 0 } },
      big: { "run services describe admin": { stdout: "ENV=1", exitCode: 0 } },
    });
    const hidden = golden(
      4,
      { f1: ["--memory=2Gi"], big: ["--memory=2Gi"] },
      live("ENV=1,CAELO_FOO=1"),
    );
    const r = checkRollConfig({ ...base, goldenNow: hidden });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("f1 (its recorded live state: run services describe admin)");
    const more = golden(
      4,
      { f1: ["--memory=2Gi"], big: ["--memory=2Gi"] },
      {
        f1: {
          "run services describe admin": { stdout: "ENV=1", exitCode: 0 },
          "run jobs describe new": { stdout: "{}", exitCode: 0 },
        },
      },
    );
    expect(checkRollConfig({ ...base, goldenNow: more }).ok).toBe(true);
  });

  it("budget numbers that rise need a step that says it loosens the budget (round 4, 4)", () => {
    const pools = (pool: number, max: number) =>
      golden(4, {
        f1: [
          `--update-env-vars=CAELO_PROVIDER=gcp,CAELO_DB_POOL_MAX=${pool}`,
          `--max-instances=${max}`,
        ],
        big: ["--memory=2Gi"],
      });
    const at = (pool: number, max: number, version: number) =>
      pools(pool, max).replace('"rollConfigVersion": 4', `"rollConfigVersion": ${version}`);
    const loosened = checkRollConfig({
      ...base,
      goldenBefore: pools(4, 1),
      current: 5,
      steps: [{ version: 4 }, { version: 5, loosensBudget: false }],
      goldenNow: at(5, 1, 5),
    });
    expect(loosened.ok).toBe(false);
    expect(loosened.message).toContain("f1/admin CAELO_DB_POOL_MAX 4 → 5");
    expect(loosened.message).toContain("loosensBudget: true");
    expect(
      checkRollConfig({
        ...base,
        goldenBefore: pools(4, 1),
        current: 5,
        steps: [{ version: 4 }, { version: 5, loosensBudget: true }],
        goldenNow: at(4, 2, 5),
      }).ok,
    ).toBe(true);
    // Tighter numbers need no mark.
    expect(
      checkRollConfig({
        ...base,
        goldenBefore: pools(5, 2),
        current: 5,
        steps: [{ version: 4 }, { version: 5, loosensBudget: false }],
        goldenNow: at(4, 1, 5),
      }).ok,
    ).toBe(true);
  });

  it("before the golden existed there is nothing to compare", () => {
    expect(checkRollConfig({ ...base, goldenBefore: null, goldenNow: changedGolden }).ok).toBe(
      true,
    );
  });

  it("the shipped number is the last step's, and the legacy record ends where the field starts", () => {
    expect(ROLL_CONFIG_STEPS.at(-1)?.version).toBe(ROLL_CONFIG_VERSION);
    expect(LEGACY_ROLL_CONFIG.at(-1)?.version).toBeLessThanOrEqual(ROLL_CONFIG_VERSION);
    // v0.12.26 (#1854) set the admin's pools without a contract bump: the
    // record must show it as a roll-configuration change (B1 of the review).
    expect(ROLL_CONFIG_STEPS.find((s) => s.version === 2)?.kind).toBe("budget");
  });

  it("the repo's golden is there and records this code's number", () => {
    const text = readFileSync(resolve(import.meta.dir, "..", ROLL_GOLDEN_PATH), "utf8");
    expect((JSON.parse(text) as { rollConfigVersion: number }).rollConfigVersion).toBe(
      ROLL_CONFIG_VERSION,
    );
  });
});

describe("rollCheckBase: what CI compares the roll golden with (round 4, 3)", () => {
  it("a PR: the merge commit's first parent", () => {
    expect(rollCheckBase("pull_request", "")).toEqual({
      ok: true,
      base: "HEAD^1",
      fetch: false,
      merge: true,
    });
  });

  it("a push: the main it replaced, fetched first — not HEAD^1, which a rebase merge makes a commit of the same PR", () => {
    const before = "a".repeat(40);
    expect(rollCheckBase("push", before)).toEqual({
      ok: true,
      base: before,
      fetch: true,
      merge: false,
    });
  });

  it("never passes without something to compare with", () => {
    const zero = rollCheckBase("push", "0".repeat(40));
    expect(zero.ok ? "" : zero.error).toContain("all zeros");
    expect(rollCheckBase("push", "").ok).toBe(false);
    expect(rollCheckBase("push", "HEAD~1").ok).toBe(false);
    expect(rollCheckBase("workflow_dispatch", "a".repeat(40)).ok).toBe(false);
  });
});

describe("roll configuration per PR and per release (git, #1993)", () => {
  const fixture = gitFixture("caelo-roll-config-");
  afterAll(() => fixture.remove());
  const { repo, git, write } = fixture;
  const file = "packages/shared/src/roll-config.ts";
  const appRoll = "packages/provisioning/src/upgrade/app-roll.ts";
  const version = (n: number) => `export const ROLL_CONFIG_VERSION = ${n};\n`;

  it("reads the number at a commit, else the legacy record of a release tag", () => {
    write(file, version(4));
    write(ROLL_GOLDEN_PATH, golden(4, { f1: ["a"] }));
    write(appRoll, "// v1\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("tag", "v0.13.0");
    expect(rollConfigVersionAt("v0.13.0", repo)).toBe(4);
    // A tag from before the constant: the legacy record (#1854 in v0.12.26),
    // up to the last release it covers.
    expect(rollConfigVersionAt("v0.12.25", repo)).toBe(1);
    expect(rollConfigVersionAt("v0.12.26", repo)).toBe(2);
    expect(rollConfigVersionAt("v0.12.32", repo)).toBe(4);
    expect(rollConfigVersionAt("v0.12.33", repo)).toBeNull();
    expect(rollConfigVersionAt("v0.9.0", repo)).toBeNull();
    expect(rollConfigVersionAt("some-branch", repo)).toBeNull();
  });

  it("a raise earlier in the cycle covers nothing a later PR changes (S1 of the review)", () => {
    // PR A raises the number with a golden change of its own and merges.
    write(file, version(5));
    write(ROLL_GOLDEN_PATH, golden(5, { f1: ["b"] }));
    git("commit", "-qam", "PR A: budget change, raised to 5");
    const mainAfterA = git("rev-parse", "HEAD").trim();
    // PR B, branched off main after A, adds an env var: golden changes again.
    write(appRoll, "// v2: a new env var on the admin\n");
    write(ROLL_GOLDEN_PATH, golden(5, { f1: ["b", "--update-env-vars=NEW=1"] }));
    const steps = [{ version: 4 }, { version: 5 }];
    const pr = checkRollConfigSince(mainAfterA, repo, { current: 5, steps });
    expect(pr.ok).toBe(false);
    expect(pr.message).toContain(
      "changed for f1 without a ROLL_CONFIG_VERSION raise (5 before, 5 now)",
    );
    // With its own raise it passes.
    expect(
      checkRollConfigSince(mainAfterA, repo, { current: 6, steps: [...steps, { version: 6 }] }).ok,
    ).toBe(true);
    // Per release, against the tag before A, both changes look covered by
    // A's raise: why the rule runs per PR.
    expect(
      checkRollConfig({
        changedPaths: changedPathsSince("v0.13.0", repo),
        previous: 4,
        current: 5,
        steps: [{ version: 4 }, { version: 5 }],
        goldenBefore: golden(4, { f1: ["a"] }),
        goldenNow: golden(5, { f1: ["b", "--update-env-vars=NEW=1"] }),
      }).ok,
    ).toBe(true);
  });

  it("a PR that leaves the golden as main has it passes, a roll file changed or not", () => {
    git("checkout", "-q", "--", ".");
    write(appRoll, "// v3: a refactor\n");
    const r = checkRollConfigSince("HEAD", repo, {
      current: 5,
      steps: [{ version: 4 }, { version: 5 }],
    });
    expect(r).toMatchObject({ ok: true, refactor: true });
    expect(r.changedPaths).toEqual([appRoll]);
  });

  it("names a base that is not a commit instead of passing", () => {
    expect(() => checkRollConfigSince("no-such-ref", repo)).toThrow(/fetch-depth: 2/);
  });
});

describe("infra contract against a real previous tag (git)", () => {
  const fixture = gitFixture("caelo-infra-contract-");
  afterAll(() => fixture.remove());
  const { repo, git, write } = fixture;
  const contract = "packages/provisioning/src/infra-contract.ts";
  const stack = "packages/provisioning/stacks/gcp/index.ts";

  it("detects a stack change since the tag that did not bump the constant", () => {
    write(contract, "export const INFRA_CONTRACT_VERSION = 4;\n");
    write(stack, "// v1\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("tag", "v0.1.0");
    write(stack, "// v2: new IAM binding\n");
    git("commit", "-qam", "stack change");

    const previous = infraContractVersionAt("v0.1.0", repo);
    expect(previous).toBe(4);
    const changed = changedPathsSince("v0.1.0", repo);
    expect(
      checkInfraContract({
        changedPaths: changed,
        previous,
        current: 4,
        acknowledgeInfraNeutral: false,
      }).ok,
    ).toBe(false);
    expect(
      checkInfraContract({
        changedPaths: changed,
        previous,
        current: 5,
        acknowledgeInfraNeutral: false,
      }).ok,
    ).toBe(true);
    expect(infraContractVersionAt("HEAD~1:does-not-exist", repo)).toBeNull();
    // No release-meta.json at the tag → undefined (seeded by the caller).
    expect(lastContractVersionAt("v0.1.0", repo)).toBeUndefined();
    write("release-meta.json", JSON.stringify({ lastContractVersion: "0.0.9" }));
    git("add", ".");
    git("commit", "-qm", "meta");
    git("tag", "v0.1.1");
    expect(lastContractVersionAt("v0.1.1", repo)).toBe("0.0.9");
  });
});

describe("readTags: a failing git is an error, not an empty history (#814 review)", () => {
  it("reads the tags of a repository and keeps a missing file at a ref as absent", () => {
    const f = gitFixture("caelo-read-tags-");
    try {
      f.git("commit", "-q", "--allow-empty", "-m", "base");
      f.git("tag", "v0.1.0");
      f.git("tag", "not-a-release");
      // A hand-pushed v-tag that is no SemVer release is left out, not fatal.
      f.git("tag", "v0.1.01");
      f.git("tag", "vnext");
      expect(readTags(f.repo)).toEqual(["0.1.0"]);
      // `git show` of a file the tag does not have stays "absent".
      expect(infraContractVersionAt("v0.1.0", f.repo)).toBeNull();
    } finally {
      f.remove();
    }
  });

  it("throws when git tag fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "caelo-not-a-repo-"));
    try {
      expect(() => readTags(dir)).toThrow(/git tag --list failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when git does not finish in time", () => {
    const bin = mkdtempSync(join(tmpdir(), "caelo-hanging-git-"));
    const path = process.env.PATH;
    try {
      writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 5\n");
      chmodSync(join(bin, "git"), 0o755);
      process.env.PATH = `${bin}:${path ?? ""}`;
      expect(() => readTags(bin, 300)).toThrow(/did not finish within 300 ms/);
    } finally {
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("ownerAction rule (#868)", () => {
  it("recognises breaking conventional-commit subjects only", () => {
    expect(BREAKING_SUBJECT.test("feat(updates)!: drop the old step-up")).toBe(true);
    expect(BREAKING_SUBJECT.test("fix!: x")).toBe(true);
    expect(BREAKING_SUBJECT.test("feat(updates): add skip")).toBe(false);
    expect(BREAKING_SUBJECT.test("chore: bump! deps")).toBe(false);
  });

  it("requires an owner action for a breaking release and refuses one without", () => {
    const breaking = ["feat(x)!: remove y"];
    expect(checkOwnerAction({ breakingSubjects: breaking, ownerAction: null })).toContain(
      "feat(x)!: remove y",
    );
    expect(checkOwnerAction({ breakingSubjects: breaking, ownerAction: "Do z." })).toBeNull();
    expect(checkOwnerAction({ breakingSubjects: [], ownerAction: null })).toBeNull();
    expect(checkOwnerAction({ breakingSubjects: [], ownerAction: "Do z." })).toContain(
      "never show it",
    );
  });

  it("finds the breaking commits since a tag (git)", () => {
    const fixture = gitFixture("caelo-owner-action-");
    const { repo, git } = fixture;
    try {
      git("commit", "-q", "--allow-empty", "-m", "feat!: before the tag");
      git("tag", "v0.1.0");
      git("commit", "-q", "--allow-empty", "-m", "fix: harmless");
      git("commit", "-q", "--allow-empty", "-m", "feat(updates)!: breaks something");
      expect(breakingCommitsSince("v0.1.0", repo)).toEqual(["feat(updates)!: breaks something"]);
      expect(breakingCommitsSince(null, repo)).toHaveLength(2);
    } finally {
      fixture.remove();
    }
  });
});

describe("buildReleaseManifest / parseDigestFlags", () => {
  const digests = { admin: d("a"), gateway: d("b"), ops: d("c"), "mcp-auth-proxy": d("d") };
  const platformDigests = {
    admin: d("1"),
    gateway: d("2"),
    ops: d("3"),
    "mcp-auth-proxy": d("4"),
  };

  it("builds a schema-valid manifest carrying the declaration", () => {
    const m = buildReleaseManifest({
      meta: { ...META, version: "0.11.0-rc.1", security: true, advisories: [GHSA] },
      digests,
      platformDigests,
      contractMigrations: true,
      migrationHead: "0262_x",
      plugins: [],
      withdrawn: [],
    });
    expect(m.channel).toBe("rc");
    expect(m.security).toBe(true);
    expect(m.advisories).toEqual([GHSA]);
    expect(m.migrations).toEqual({
      contract: true,
      head: "0262_x",
      lastContractVersion: "0.10.42",
    });
    expect(m.manifestVersion).toBe(1);
    // No breaking change declared: no ownerAction key at all.
    expect("ownerAction" in m).toBe(false);
  });

  it("signs both floors: the one every stage 1 judges, and the direct one stage 2 steps over", () => {
    const m = buildReleaseManifest({
      meta: META,
      digests,
      platformDigests,
      contractMigrations: false,
      migrationHead: "0262_x",
      plugins: [],
      withdrawn: [],
    });
    expect(m.minFromVersion).toBe(RELEASE_MIN_FROM_VERSION);
    expect(m.directFromVersion).toBe(RELEASE_DIRECT_FROM_VERSION);
    // The v0.12.29 dead end: an older install's stage 1 refuses below
    // minFromVersion before this release's code (which installs the
    // stepping stone) runs. The floor every stage 1 sees stays at the
    // first release with in-product updates.
    expect(compareSemver(RELEASE_MIN_FROM_VERSION, RELEASE_DIRECT_FROM_VERSION)).toBeLessThan(1);
    expect(RELEASE_MIN_FROM_VERSION).toBe("0.10.0");
  });

  it("#868: signs the owner action into the manifest when declared", () => {
    const m = buildReleaseManifest({
      meta: { ...META, ownerAction: "Re-enter the SMTP password in Settings → Email." },
      digests,
      platformDigests,
      contractMigrations: false,
      migrationHead: "0332_x",
      plugins: [],
      withdrawn: [],
    });
    expect(m.ownerAction).toBe("Re-enter the SMTP password in Settings → Email.");
  });

  it("refuses a version without a known channel and a bad digest", () => {
    expect(() =>
      buildReleaseManifest({
        meta: { ...META, version: "0.11.0-nightly.1" },
        digests,
        platformDigests,
        contractMigrations: false,
        migrationHead: "h",
        plugins: [],
        withdrawn: [],
      }),
    ).toThrow(/channel/);
    expect(() =>
      buildReleaseManifest({
        meta: META,
        digests: { ...digests, ops: "latest" },
        platformDigests,
        contractMigrations: false,
        migrationHead: "h",
        plugins: [],
        withdrawn: [],
      }),
    ).toThrow();
  });

  it("#1328: refuses a release without the mcp-auth-proxy image (the schema alone would accept it)", () => {
    const { "mcp-auth-proxy": _proxy, ...withoutProxy } = digests;
    expect(() =>
      buildReleaseManifest({
        meta: META,
        digests: withoutProxy as typeof digests,
        platformDigests,
        contractMigrations: false,
        migrationHead: "h",
        plugins: [],
        withdrawn: [],
      }),
    ).toThrow(/no digest for: mcp-auth-proxy/);
    const { "mcp-auth-proxy": _p, ...platformWithoutProxy } = platformDigests;
    expect(() =>
      buildReleaseManifest({
        meta: META,
        digests,
        platformDigests: platformWithoutProxy as typeof platformDigests,
        contractMigrations: false,
        migrationHead: "h",
        plugins: [],
        withdrawn: [],
      }),
    ).toThrow(/no platform digest for: mcp-auth-proxy/);
    const m = buildReleaseManifest({
      meta: META,
      digests,
      platformDigests,
      contractMigrations: false,
      migrationHead: "h",
      plugins: [],
      withdrawn: [],
    });
    expect(m.digests["mcp-auth-proxy"]).toBe(d("d"));
  });

  it("#1894: signs the shipped plugins into the manifest", () => {
    const plugins = [
      {
        slug: "forms",
        version: "2.0.0",
        manifestDigest: "e".repeat(64),
        manifest: { slug: "forms", version: "2.0.0", tier: 1 },
      },
    ];
    const m = buildReleaseManifest({
      meta: META,
      digests,
      platformDigests,
      contractMigrations: false,
      migrationHead: "h",
      plugins,
      withdrawn: [],
    });
    expect(m.plugins).toEqual(plugins);
    // Still version 1: a reader without the field installs as before.
    expect(m.manifestVersion).toBe(1);
  });

  it("parses --digest flags and rejects unknown images", () => {
    expect(parseDigestFlags(["--digest", `admin=${d("a")}`, "--digest", `ops=${d("c")}`])).toEqual({
      admin: d("a"),
      ops: d("c"),
    });
    expect(() => parseDigestFlags(["--digest", `edge=${d("a")}`])).toThrow(/bad --digest/);
  });

  it("#1025: signs each index's linux/amd64 digest and parses --platform-digest", () => {
    const m = buildReleaseManifest({
      meta: META,
      digests,
      platformDigests,
      contractMigrations: false,
      migrationHead: "h",
      plugins: [],
      withdrawn: [],
    });
    expect(m.platformDigests).toEqual(platformDigests);
    const argv = ["--digest", `admin=${d("a")}`, "--platform-digest", `admin=${d("1")}`];
    expect(parseDigestFlags(argv)).toEqual({ admin: d("a") });
    expect(parseDigestFlags(argv, "--platform-digest")).toEqual({ admin: d("1") });
    expect(() => parseDigestFlags(["--platform-digest", "admin"], "--platform-digest")).toThrow(
      /bad --platform-digest/,
    );
  });
});

describe("#1910 — releases withdrawn from automatic installs", () => {
  const reason = "Broke the site search on Cloud Run; v0.12.24 fixes it.";

  it("signs the whole list into the manifest", () => {
    const m = buildReleaseManifest({
      meta: { ...META, version: "0.12.24" },
      digests: { admin: d("a"), gateway: d("b"), ops: d("c"), "mcp-auth-proxy": d("d") },
      platformDigests: { admin: d("1"), gateway: d("2"), ops: d("3"), "mcp-auth-proxy": d("4") },
      contractMigrations: false,
      migrationHead: "h",
      plugins: [],
      withdrawn: [{ version: "0.12.22", reason }],
    });
    expect(m.withdrawn).toEqual([{ version: "0.12.22", reason }]);
  });

  it("accepts earlier stable releases, once each", () => {
    expect(checkWithdrawn([{ version: "0.12.22", reason }], "0.12.24")).toEqual([]);
    expect(checkWithdrawn([], "0.12.24")).toEqual([]);
  });

  it("refuses the release itself, a later one, a pre-release and a repeat", () => {
    const errors = checkWithdrawn(
      [
        { version: "0.12.24", reason },
        { version: "0.13.0", reason },
        { version: "0.12.23-rc.1", reason },
        { version: "0.12.22", reason },
        { version: "0.12.22", reason },
      ],
      "0.12.24",
    );
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).toContain("v0.12.24, which is not older");
    expect(errors.join("\n")).toContain("v0.13.0, which is not older");
    expect(errors.join("\n")).toContain("pre-release v0.12.23-rc.1");
    expect(errors.join("\n")).toContain("names v0.12.22 twice");
  });

  it("refuses dropping a release the previous release withdrew", () => {
    const before = [{ version: "0.12.22", reason }];
    expect(checkWithdrawn([], "0.12.25", before)).toEqual([
      "release-withdrawn.json no longer names v0.12.22, which the previous release withdrew; the list only grows (a removed entry would make that release install automatically again).",
    ]);
    expect(checkWithdrawn([...before, { version: "0.12.23", reason }], "0.12.25", before)).toEqual(
      [],
    );
  });

  it("the repo's list parses and passes for the next release", () => {
    const list = readWithdrawn(resolve(import.meta.dir, ".."));
    expect(checkWithdrawn(list, "999.0.0")).toEqual([]);
  });
});

describe("setJsonVersionField", () => {
  const manifest = `{
  "name": "caelo",
  "version": "0.10.64",
  "keywords": ["cms", "mcp"],
  "author": { "name": "Caelo", "version": "keep" }
}
`;

  it("bumps the top-level version and leaves the rest byte-identical (v0.10.65 gate lint)", () => {
    expect(setJsonVersionField(manifest, "0.10.65")).toBe(
      manifest.replace('"version": "0.10.64"', '"version": "0.10.65"'),
    );
  });

  it("refuses a manifest without a version field", () => {
    expect(() => setJsonVersionField('{ "name": "x" }\n', "1.0.0")).toThrow(/no "version" field/);
  });
});

describe("previousTag", () => {
  const tags = ["0.10.64", "0.10.65", "0.11.0-rc.1", "0.9.0"];
  it("picks the newest tag of any kind below the release, by version", () => {
    expect(previousTag(tags, "0.10.66")).toBe("v0.10.65");
    expect(previousTag(tags, "0.11.0")).toBe("v0.11.0-rc.1");
    expect(previousTag(["0.10.65"], "0.10.65")).toBeNull();
  });
});

describe("changelogBaseTag (changelog start)", () => {
  const tags = ["0.10.64", "0.10.65", "0.11.0-rc.1", "0.11.0-rc.2", "0.9.0"];
  it("starts a stable release at the previous stable one, past its candidates", () => {
    // An install on 0.10.65 jumps straight to 0.11.0, so the notes it is
    // shown must cover everything both candidates carried.
    expect(changelogBaseTag(tags, "0.11.0")).toBe("v0.10.65");
    expect(changelogBaseTag(tags, "0.10.66")).toBe("v0.10.65");
  });
  it("starts a release candidate at the tag right before it", () => {
    expect(changelogBaseTag(tags, "0.11.0-rc.3")).toBe("v0.11.0-rc.2");
    expect(changelogBaseTag(["0.10.65"], "0.11.0-rc.1")).toBe("v0.10.65");
  });
  it("has no start for the first release", () => {
    expect(changelogBaseTag([], "0.1.0")).toBeNull();
    expect(changelogBaseTag(["0.11.0-rc.1"], "0.11.0")).toBeNull();
  });
});

describe("taggedAheadProblem", () => {
  it("passes a version above every tag", () => {
    expect(taggedAheadProblem(["0.10.64", "0.10.65"], "0.10.66")).toBeNull();
  });

  it("refuses an explicit version at or below an existing tag", () => {
    const problem = taggedAheadProblem(["0.10.65", "0.11.0-rc.1"], "0.10.66");
    expect(problem).toContain("v0.11.0-rc.1 is already tagged");
    expect(taggedAheadProblem(["0.10.66"], "0.10.66")).toContain("v0.10.66 is already tagged");
  });
});

describe("RELEASE_COMMIT_SUBJECT", () => {
  it("matches the release commit and its squashed copy, nothing else", () => {
    expect(RELEASE_COMMIT_SUBJECT.test("chore(release): v0.10.65")).toBe(true);
    expect(RELEASE_COMMIT_SUBJECT.test("chore(release): v0.10.65 (#1012)")).toBe(true);
    expect(RELEASE_COMMIT_SUBJECT.test("chore(release): v0.11.0-rc.1")).toBe(true);
    expect(RELEASE_COMMIT_SUBJECT.test("fix(release): bump the plugin manifest (#1013)")).toBe(
      false,
    );
  });
});
