// SPDX-License-Identifier: MPL-2.0

/**
 * The stepping stones on the way to a release (#1993): which earlier
 * releases an update installs first when the install is older than the
 * target can be applied to directly (`directFromVersion`, release-manifest.ts).
 *
 * One rule, shared by the two places that need it:
 *
 *   - the update jobs' stage 2 (provisioning upgrader-assess.ts
 *     `assessUpgradePath`), on manifests whose signatures it verified — this
 *     is the decision;
 *   - Settings → Updates and the auto-update scheduler (admin-core
 *     release-facts.ts), on the same manifests read without a signature
 *     check — this only says up front what the job will do.
 *
 * The rule, step by step from the installed release: when the target
 * applies directly, nothing more; otherwise the newest stable release that
 * is newer than the current one, older than the target, applies directly
 * to the current one and is not withdrawn. Repeat from there.
 *
 * A stepping stone is installed by the TARGET's update code (its own job
 * code cannot run for it: it would read the request's target and hand the
 * request on). So the step must be one whose result does not depend on
 * whose code runs it. Two numbers decide: the infrastructure contract
 * (grants, accounts, secrets, cloud resources: what a converge creates) and
 * the roll configuration (roll-config.ts: what a roll applies to the
 * services besides their images). Two kinds of stone qualify:
 *
 *   - `keep-config`: the stone has the contract of the release whose roll
 *     configured the services now, and its roll configuration differs from
 *     that release's at most in the connection budget. Its images roll; the
 *     services keep their configuration, except the connection budget,
 *     which the target's code computes for the database server as it runs
 *     (every release since v0.12.19 reads the budget's env the same way).
 *   - `release-contract`: the stone has the target's contract, and its roll
 *     configuration differs from the target's at most in the budget. The
 *     target's install (its converge and roll) is the stone's own.
 *
 * A stone that is neither is not installed: there is no code at hand that
 * provably installs it as its own release would.
 */

import { budgetLoosenedBetween, type RollConfigGap, rollConfigGap } from "./roll-config.js";
import { compareVersions, isNewerVersion, isStableVersion } from "./version.js";

/** One release as the path sees it (from its release manifest). */
export interface UpdatePathRelease {
  readonly version: string;
  /** `releaseDirectFromVersion` of its manifest. */
  readonly directFromVersion: string;
  readonly infraContractVersion: number;
  /** `rollConfigVersionOf` its manifest; null when not known. */
  readonly rollConfigVersion: number | null;
}

/** How a stepping stone is installed (see the file comment). */
export type SteppingStoneRoll = "keep-config" | "release-contract";

/** One release installed on the way to the target. */
export interface SteppingStone {
  readonly version: string;
  readonly roll: SteppingStoneRoll;
}

/**
 * Why there is no way to the target. `resume-stone-unseen`: the stone a
 * killed run left half-installed is not among the candidates (the registry
 * did not list it or its release information could not be verified this
 * time) — a reason to try again, never a verdict on the way.
 */
export type UpdatePathProblem =
  | "no-stepping-stone"
  | "stepping-stone-contract"
  | "resume-stone-unseen";

export type UpdatePathPlan =
  | {
      readonly ok: true;
      /** In install order, the target not included; empty when it applies directly. */
      readonly stones: readonly SteppingStone[];
    }
  | {
      readonly ok: false;
      readonly code: UpdatePathProblem;
      /** The release the path stopped at (the install's, or the last stone's). */
      readonly from: string;
      /** For `stepping-stone-contract` and `resume-stone-unseen`: the stone it could not install. */
      readonly stone: string | null;
      /**
       * The stone is the one a killed run left half-installed
       * (`resumeStone`): the install may run partly on it, so callers must
       * not say that nothing was changed.
       */
      readonly halfInstalled: boolean;
      /** What is missing, in plain words (no step for the Owner: callers add that). */
      readonly reason: string;
    };

export interface UpdatePathInput {
  readonly installed: {
    readonly version: string;
    /**
     * The infrastructure contract of the installed release's own manifest:
     * the services run the configuration its roll applied. Null when that
     * manifest could not be read; then only `release-contract` stones go.
     */
    readonly releaseContract: number | null;
    /**
     * The installed release's roll configuration (`rollConfigVersionOf`):
     * the services run the configuration its roll applied. Null when not
     * known; then only `release-contract` stones go.
     */
    readonly releaseRollConfig: number | null;
  };
  readonly target: UpdatePathRelease;
  /** Releases that may be stones, any order; ones outside the range are ignored. */
  readonly candidates: readonly UpdatePathRelease[];
  /** Versions withdrawn from installs (the target's signed `withdrawn` list). */
  readonly withdrawn: readonly string[];
  /**
   * A stone a killed run was installing and did not finish (the converge
   * job's checkpoint): the way must go on with it, never pick another one
   * whose backup and rollback targets the checkpoint does not hold. Null
   * (default) when nothing is half-done.
   */
  readonly resumeStone?: string | null;
}

/**
 * `a` is `b` or newer. Throws on a string that is not a version: read as
 * "not newer", a malformed installed version would make every release
 * apply directly (CLAUDE.md §2, no fallbacks).
 */
const atLeast = (a: string, b: string): boolean => compareVersions(a, b) >= 0;

/** The configuration the services run now: whose contract and roll configuration. */
interface LiveConfig {
  readonly contract: number | null;
  readonly rollConfig: number | null;
}

/** A roll-configuration difference the target's code can bridge: none, or only the budget. */
const bridged = (gap: RollConfigGap): boolean => gap === "same" || gap === "budget";

/**
 * How `stone` would be installed when the services run `live`, or null.
 * Both ways give the stone the target's connection budget (keep-config
 * applies it, release-contract installs like the target), so neither runs
 * across a step that loosens the budget (roll-config.ts
 * `budgetLoosenedBetween`): the stone's code was measured for tighter
 * numbers.
 */
function rollFor(
  stone: UpdatePathRelease,
  live: LiveConfig,
  target: UpdatePathRelease,
): SteppingStoneRoll | null {
  if (budgetLoosenedBetween(stone.rollConfigVersion, target.rollConfigVersion)) return null;
  return rollShape(stone, live, target);
}

/** {@link rollFor} without the budget rule: which way the configuration allows. */
function rollShape(
  stone: UpdatePathRelease,
  live: LiveConfig,
  target: UpdatePathRelease,
): SteppingStoneRoll | null {
  if (
    live.contract !== null &&
    stone.infraContractVersion === live.contract &&
    bridged(rollConfigGap(live.rollConfig, stone.rollConfigVersion))
  ) {
    return "keep-config";
  }
  if (
    stone.infraContractVersion === target.infraContractVersion &&
    bridged(rollConfigGap(stone.rollConfigVersion, target.rollConfigVersion))
  ) {
    return "release-contract";
  }
  return null;
}

/**
 * The stepping stones from `installed` to `target` (see the file comment).
 * Pure; the caller fetched (and, in the jobs, verified) every manifest.
 */
export function planUpdatePath(input: UpdatePathInput): UpdatePathPlan {
  const { target } = input;
  const withdrawn = new Set(input.withdrawn);
  const stones: SteppingStone[] = [];
  let current = input.installed.version;
  let live: LiveConfig = {
    contract: input.installed.releaseContract,
    rollConfig: input.installed.releaseRollConfig,
  };
  // Each round moves `current` strictly forward among finitely many
  // candidates, so the loop ends.
  for (;;) {
    if (atLeast(current, target.directFromVersion)) return { ok: true, stones };
    const eligible = input.candidates
      .filter(
        (c) =>
          isStableVersion(c.version) &&
          isNewerVersion(c.version, current) &&
          isNewerVersion(target.version, c.version) &&
          atLeast(current, c.directFromVersion) &&
          !withdrawn.has(c.version),
      )
      .sort((a, b) => (isNewerVersion(a.version, b.version) ? -1 : 1));
    // The stone a killed run left half-installed comes first, or nothing.
    const resume = stones.length === 0 ? (input.resumeStone ?? null) : null;
    if (resume !== null) {
      const seen = input.candidates.find((c) => c.version === resume);
      if (!seen) {
        return {
          ok: false,
          code: "resume-stone-unseen",
          from: current,
          stone: resume,
          halfInstalled: true,
          reason: `the update that stopped half-way was installing v${resume} on the way to v${target.version}, and v${resume}'s release information was not found in the registry this time`,
        };
      }
      const pinned = eligible.find((c) => c.version === resume);
      const roll = pinned ? rollFor(pinned, live, target) : null;
      if (!pinned || !roll) {
        return {
          ok: false,
          code: "stepping-stone-contract",
          from: current,
          stone: resume,
          halfInstalled: true,
          reason: `the update that stopped half-way was installing v${resume} on the way to v${target.version}, and v${resume} no longer qualifies as the release to install first (${withdrawn.has(resume) ? "it was withdrawn since" : "its release information no longer lets this update install it"}), so this update cannot continue it`,
        };
      }
      stones.push({ version: pinned.version, roll });
      current = pinned.version;
      live = { contract: pinned.infraContractVersion, rollConfig: pinned.rollConfigVersion };
      continue;
    }
    const newest = eligible[0];
    if (!newest) {
      const skipped = input.candidates
        .filter(
          (c) =>
            withdrawn.has(c.version) &&
            isNewerVersion(c.version, current) &&
            isNewerVersion(target.version, c.version),
        )
        .map((c) => `v${c.version}`);
      return {
        ok: false,
        code: "no-stepping-stone",
        from: current,
        stone: null,
        halfInstalled: false,
        reason: `v${target.version} applies directly only over v${target.directFromVersion} or newer, and no release between v${current} and v${target.version} applies over v${current}${skipped.length > 0 ? ` without being withdrawn (${skipped.join(", ")} ${skipped.length === 1 ? "is" : "are"})` : ""}`,
      };
    }
    // The newest one whose install provably matches its own; an older one
    // only when the newer ones cannot be installed that way.
    const chosen = eligible
      .map((c) => ({ c, roll: rollFor(c, live, target) }))
      .find((x) => x.roll !== null);
    if (!chosen?.roll && rollShape(newest, live, target) !== null) {
      return {
        ok: false,
        code: "stepping-stone-contract",
        from: current,
        stone: newest.version,
        halfInstalled: false,
        reason: `v${target.version} applies directly only over v${target.directFromVersion} or newer, so v${newest.version} would be installed first; every stone gets v${target.version}'s connection budget, and that budget lets the database server hold more connections than v${newest.version}'s own code was measured for (a step of the roll configuration from ${newest.rollConfigVersion ?? "unknown"} to ${target.rollConfigVersion ?? "unknown"} loosens it, or is not known here), so no update code at hand installs it safely`,
      };
    }
    if (!chosen?.roll) {
      return {
        ok: false,
        code: "stepping-stone-contract",
        from: current,
        stone: newest.version,
        halfInstalled: false,
        reason: `v${target.version} applies directly only over v${target.directFromVersion} or newer, so v${newest.version} would be installed first; its cloud setup and service configuration (infrastructure contract ${newest.infraContractVersion}, roll configuration ${newest.rollConfigVersion ?? "unknown"}) match neither what this install's services run (${live.contract ?? "unknown"}, ${live.rollConfig ?? "unknown"}) nor v${target.version} (${target.infraContractVersion}, ${target.rollConfigVersion ?? "unknown"}), so no update code at hand installs it exactly as its own release would`,
      };
    }
    stones.push({ version: chosen.c.version, roll: chosen.roll });
    current = chosen.c.version;
    live = { contract: chosen.c.infraContractVersion, rollConfig: chosen.c.rollConfigVersion };
  }
}

/** "v0.12.28 first, then v0.12.33" — the path in words, for timelines and pages. */
export function updatePathText(stones: readonly string[], target: string): string {
  if (stones.length === 0) return `v${target}`;
  const all = [...stones, target].map((v) => `v${v}`);
  return `${all.slice(0, -1).join(", then ")} first, then ${all[all.length - 1]}`;
}

/**
 * The shipped plugins whose manifest changes from `stone` to `target`
 * (#1993, the stop at the stone): every plugin `target` names with another
 * manifest digest than `stone` does, sorted by slug. A plugin only the
 * target names is new and active nowhere yet. Null when the stone names no
 * plugins: a release older than the approval ahead (#1894), whose admin
 * could not show the changes, so stopping there would not help.
 */
export function pluginsChangedBetween(
  stone: readonly { readonly slug: string; readonly manifestDigest: string }[] | undefined,
  target: readonly { readonly slug: string; readonly manifestDigest: string }[] | undefined,
): string[] | null {
  if (!stone || !target) return null;
  const before = new Map(stone.map((p) => [p.slug, p.manifestDigest]));
  return target
    .filter((p) => {
      const digest = before.get(p.slug);
      return digest !== undefined && digest !== p.manifestDigest;
    })
    .map((p) => p.slug)
    .sort();
}
