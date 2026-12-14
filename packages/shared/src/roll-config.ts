// SPDX-License-Identifier: MPL-2.0

/**
 * The roll configuration version (#1993): what an app-roll applies to the
 * Cloud Run services besides their images — the env contract, secret files,
 * volumes, resources, and the connection budget (the pools' env, the
 * services' maximum instances and the budget's labels).
 *
 * The infrastructure contract does not cover this. A change to what a roll
 * applies needs no new grant, so it can ship without a contract bump (the
 * budget did, #1854 in v0.12.26), and `acknowledgeInfraNeutral` lets a
 * contract file change without one. A stepping stone is installed by the
 * target's roll code, not its own, so the update jobs must know whether the
 * stone's own roll would have configured the services differently. This
 * number says so.
 *
 * What raises it is mechanical: the roll golden
 * (provisioning `upgrade/__tests__/roll-config.golden.json`) records the
 * arguments app-roll produces for a set of fixed installs, and the test
 * that compares it fails on any difference. A PR that changes the golden
 * must raise this number and add the step that says what changed, against
 * the main it lands on (`scripts/roll-config-check.ts` in CI; the release
 * checks repeat it per release as a backstop). A refactor that leaves the
 * golden as it was raises nothing; a step whose golden shows more
 * connections for the same server says `loosensBudget`. The files whose
 * changes the golden must cover are `ROLL_CONFIG_PATHS` (provisioning
 * release-contract.ts).
 *
 * Releases that sign their number carry it in the release manifest
 * (`rollConfigVersion`); for the releases before the field,
 * {@link LEGACY_ROLL_CONFIG} records it, read from the history of the roll
 * files, up to {@link LEGACY_ROLL_CONFIG_UNTIL}.
 */

import { isNewerVersion } from "./version.js";

/**
 * What one raise of the roll configuration changed:
 *
 *   - `budget` — only WHICH connection-budget settings a roll applies (the
 *     admin's and the gateways' pool env `CAELO_DB_POOL_MAX` /
 *     `CAELO_DB_PUBLIC_POOL_MAX`, the services' maximum instances, the
 *     budget's labels). A stone installed across such a step gets the
 *     target's budget numbers. So a change to HOW the numbers are computed
 *     (the per-connection memory model, reserves, the tiers) is `config`:
 *     the numbers fit the code they were measured for, and an older stone
 *     given a newer model's numbers may hold more connections than its own
 *     code can afford.
 *   - `config` — anything else (env contract, secret files, volumes,
 *     memory, CPU, request timeout, egress, the budget's numbers).
 *   - `base` — the oldest configuration this table knows.
 */
export type RollConfigStepKind = "base" | "budget" | "config";

/** One raise of the roll configuration. */
export interface RollConfigStep {
  readonly version: number;
  readonly kind: RollConfigStepKind;
  /** Which release and change, in one line. */
  readonly why: string;
  /**
   * The step lets a roll give the services more database connections on
   * the same server than the configuration before it: a pool or a maximum
   * instance count in the roll golden went up (the per-connection cost
   * fell, a reserve shrank). Every stepping stone gets the target's budget,
   * so no stone is installed across such a step: its own code was measured
   * for the tighter numbers (update-path.ts). The roll-configuration check
   * refuses a golden whose budget numbers rose without a step that says so.
   */
  readonly loosensBudget: boolean;
}

/**
 * Every roll configuration, oldest first. Raise {@link ROLL_CONFIG_VERSION}
 * and add its step in the PR that changes the roll golden.
 */
export const ROLL_CONFIG_STEPS: readonly RollConfigStep[] = [
  {
    version: 1,
    kind: "base",
    why: "v0.12.19: the configuration of infrastructure contract 32 (#1776, epic #1777)",
    loosensBudget: false,
  },
  {
    version: 2,
    kind: "budget",
    why: "v0.12.26 (#1854): the roll brings the admin's pools, the services' maximum instances and the budget's labels to the connection budget",
    // Before it a roll set no pool at all; the budget only ever caps.
    loosensBudget: false,
  },
  {
    version: 3,
    kind: "config",
    why: "v0.12.29 (#1944): the env contract of infrastructure contract 33 (the gateways' mail keys and settings)",
    // It also raised BACKEND_MEMORY_MB.adminPool from 32 to 37: tighter.
    loosensBudget: false,
  },
  {
    version: 4,
    kind: "budget",
    why: "v0.12.30 (#1975): the connection budget's memory model (pooled connections live five minutes)",
    // The numbers stayed (adminPool 37, schemaWork 13, small 4, idle 2).
    loosensBudget: false,
  },
  {
    version: 5,
    kind: "config",
    why: "epic #1872: the env contract of infrastructure contract 34 (the render job and the pipeline bucket on the admin), and the render job among the jobs a roll moves onto the admin's image",
    loosensBudget: false,
  },
];

/**
 * The roll configuration this code applies. A literal, so the checks can
 * read it from another commit (scripts/roll-config-check.ts,
 * scripts/release-checks.ts); a test pins it to the last step and to the
 * roll golden.
 */
export const ROLL_CONFIG_VERSION = 5;

/**
 * The roll configuration of the stable releases signed before the manifest
 * field: from `since` on (until the next entry), a release rolls with
 * `version`. Found by the commits to the roll files between the tags
 * (v0.12.26: #1854; v0.12.29: #1944; v0.12.30: #1975). Older releases are
 * not known here. Never changes: every later release signs its number.
 */
export const LEGACY_ROLL_CONFIG: readonly { readonly since: string; readonly version: number }[] = [
  { since: "0.12.19", version: 1 },
  { since: "0.12.26", version: 2 },
  { since: "0.12.29", version: 3 },
  { since: "0.12.30", version: 4 },
];

/**
 * The newest release the legacy record covers: the last stable release cut
 * before the field. A stable release after it that signs no number is not
 * known (null), never the last record's number carried forward.
 */
export const LEGACY_ROLL_CONFIG_UNTIL = "0.12.32";

const STABLE = /^\d+\.\d+\.\d+$/;

/**
 * The roll configuration a release rolls with: the signed field, else the
 * legacy record of a stable release up to {@link LEGACY_ROLL_CONFIG_UNTIL}.
 * Null when not known (a release older than the record, a newer one that
 * signs none, or a release candidate signed before the field: its code may
 * sit between two records).
 */
export function rollConfigVersionOf(m: {
  readonly version: string;
  readonly rollConfigVersion?: number;
}): number | null {
  if (m.rollConfigVersion !== undefined) return m.rollConfigVersion;
  if (!STABLE.test(m.version)) return null;
  if (isNewerVersion(m.version, LEGACY_ROLL_CONFIG_UNTIL)) return null;
  let found: number | null = null;
  for (const entry of LEGACY_ROLL_CONFIG) {
    if (!isNewerVersion(entry.since, m.version)) found = entry.version;
  }
  return found;
}

/**
 * Whether the target's budget may give a stone more connections than the
 * stone's own code was measured for: a step after `stone` up to `target`
 * loosens it, or the numbers or a step between them are not known (assumed
 * so: a stone then is not installed with the target's budget).
 */
export function budgetLoosenedBetween(
  stone: number | null,
  target: number | null,
  steps: readonly Pick<RollConfigStep, "version" | "loosensBudget">[] = ROLL_CONFIG_STEPS,
): boolean {
  if (stone === null || target === null || target < stone) return true;
  for (let v = stone + 1; v <= target; v++) {
    const step = steps.find((s) => s.version === v);
    if (!step || step.loosensBudget) return true;
  }
  return false;
}

/**
 * How the roll configuration differs from `from` to `to`: `same`, only the
 * connection budget (`budget`), anything else (`config`), or `unknown` when
 * either is not known or a step between them is not in this code's table
 * (a newer release than this code).
 */
export type RollConfigGap = "same" | "budget" | "config" | "unknown";

export function rollConfigGap(from: number | null, to: number | null): RollConfigGap {
  if (from === null || to === null) return "unknown";
  if (from === to) return "same";
  // A configuration that went back is not one this code can vouch for.
  if (to < from) return "config";
  let kind: RollConfigGap = "budget";
  for (let v = from + 1; v <= to; v++) {
    const step = ROLL_CONFIG_STEPS.find((s) => s.version === v);
    if (!step) return "unknown";
    if (step.kind !== "budget") kind = "config";
  }
  return kind;
}
