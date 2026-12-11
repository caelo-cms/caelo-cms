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
 * whose roll code runs it. Two kinds qualify, decided by the
 * infrastructure contract numbers, because every change to the services'
 * configuration (env, secrets, resources) raises that number
 * (provisioning infra-contract.ts, the release checks):
 *
 *   - `keep-config`: the stone has the contract of the release whose roll
 *     configured the services now. Only its images change; the
 *     configuration it would have applied is the one in place.
 *   - `release-contract`: the stone has the target's contract. The target's
 *     install (its converge and roll configuration) is the stone's own.
 *
 * A stone that has neither is not installed: there is no code at hand that
 * provably installs it as its own release would.
 */

import { isNewerVersion } from "./version.js";

/** One release as the path sees it (from its release manifest). */
export interface UpdatePathRelease {
  readonly version: string;
  /** `releaseDirectFromVersion` of its manifest. */
  readonly directFromVersion: string;
  readonly infraContractVersion: number;
}

/** How a stepping stone is installed (see the file comment). */
export type SteppingStoneRoll = "keep-config" | "release-contract";

/** One release installed on the way to the target. */
export interface SteppingStone {
  readonly version: string;
  readonly roll: SteppingStoneRoll;
}

/** Why there is no way to the target. */
export type UpdatePathProblem = "no-stepping-stone" | "stepping-stone-contract";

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
      /** For `stepping-stone-contract`: the stone it could not install. */
      readonly stone: string | null;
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
  };
  readonly target: UpdatePathRelease;
  /** Releases that may be stones, any order; ones outside the range are ignored. */
  readonly candidates: readonly UpdatePathRelease[];
  /** Versions withdrawn from installs (the target's signed `withdrawn` list). */
  readonly withdrawn: readonly string[];
}

const STABLE = /^\d+\.\d+\.\d+$/;

/** `a` is `b` or newer. */
const atLeast = (a: string, b: string): boolean => !isNewerVersion(b, a);

/** How `stone` would be installed when the services follow `liveContract`, or null. */
function rollFor(
  stone: UpdatePathRelease,
  liveContract: number | null,
  target: UpdatePathRelease,
): SteppingStoneRoll | null {
  if (liveContract !== null && stone.infraContractVersion === liveContract) return "keep-config";
  if (stone.infraContractVersion === target.infraContractVersion) return "release-contract";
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
  let liveContract = input.installed.releaseContract;
  // Each round moves `current` strictly forward among finitely many
  // candidates, so the loop ends.
  for (;;) {
    if (atLeast(current, target.directFromVersion)) return { ok: true, stones };
    const eligible = input.candidates
      .filter(
        (c) =>
          STABLE.test(c.version) &&
          isNewerVersion(c.version, current) &&
          isNewerVersion(target.version, c.version) &&
          atLeast(current, c.directFromVersion) &&
          !withdrawn.has(c.version),
      )
      .sort((a, b) => (isNewerVersion(a.version, b.version) ? -1 : 1));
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
        reason: `v${target.version} applies directly only over v${target.directFromVersion} or newer, and no release between v${current} and v${target.version} applies over v${current}${skipped.length > 0 ? ` without being withdrawn (${skipped.join(", ")} ${skipped.length === 1 ? "is" : "are"})` : ""}`,
      };
    }
    // The newest one whose install provably matches its own; an older one
    // only when the newer ones cannot be installed that way.
    const chosen = eligible
      .map((c) => ({ c, roll: rollFor(c, liveContract, target) }))
      .find((x) => x.roll !== null);
    if (!chosen?.roll) {
      return {
        ok: false,
        code: "stepping-stone-contract",
        from: current,
        stone: newest.version,
        reason: `v${target.version} applies directly only over v${target.directFromVersion} or newer, so v${newest.version} would be installed first; it needs infrastructure contract ${newest.infraContractVersion}, while this install's services follow ${liveContract === null ? "an unknown one" : liveContract} and v${target.version} brings ${target.infraContractVersion}, so no update code at hand installs it exactly as its own release would`,
      };
    }
    stones.push({ version: chosen.c.version, roll: chosen.roll });
    current = chosen.c.version;
    liveContract = chosen.c.infraContractVersion;
  }
}

/** "v0.12.28 first, then v0.12.33" — the path in words, for timelines and pages. */
export function updatePathText(stones: readonly string[], target: string): string {
  if (stones.length === 0) return `v${target}`;
  const all = [...stones, target].map((v) => `v${v}`);
  return `${all.slice(0, -1).join(", then ")} first, then ${all[all.length - 1]}`;
}
