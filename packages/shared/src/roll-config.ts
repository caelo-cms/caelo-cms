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
 * number says so: every change to the files in `ROLL_CONFIG_PATHS`
 * (provisioning release-contract.ts) raises it, with a step here that says
 * what kind of change it was. The release checks refuse a cut whose roll
 * files changed without a raise; there is no acknowledgement that skips it.
 *
 * Releases from v0.12.33 on sign their number into the release manifest
 * (`rollConfigVersion`); for the releases before, {@link LEGACY_ROLL_CONFIG}
 * records it, read from the history of those files.
 */

import { isNewerVersion } from "./version.js";

/**
 * What one raise of the roll configuration changed:
 *
 *   - `budget` — only the connection budget: the admin's and the gateways'
 *     pool env (`CAELO_DB_POOL_MAX`, `CAELO_DB_PUBLIC_POOL_MAX`), the
 *     services' maximum instances and the budget's labels. Every release
 *     since v0.12.19 reads those env vars the same way, and their values
 *     follow the database server, so the newest code's budget fits any of
 *     them (pool sizes are limits, never something a release depends on).
 *   - `config` — anything else (env contract, secret files, volumes,
 *     memory, CPU, request timeout, egress).
 *   - `base` — the oldest configuration this table knows.
 */
export type RollConfigStepKind = "base" | "budget" | "config";

/** One raise of the roll configuration. */
export interface RollConfigStep {
  readonly version: number;
  readonly kind: RollConfigStepKind;
  /** Which release and change, in one line. */
  readonly why: string;
}

/**
 * Every roll configuration, oldest first. Raise {@link ROLL_CONFIG_VERSION}
 * and add its step in the same PR that changes what a roll applies.
 */
export const ROLL_CONFIG_STEPS: readonly RollConfigStep[] = [
  {
    version: 1,
    kind: "base",
    why: "v0.12.19: the configuration of infrastructure contract 32 (#1776, epic #1777)",
  },
  {
    version: 2,
    kind: "budget",
    why: "v0.12.26 (#1854): the roll brings the admin's pools, the services' maximum instances and the budget's labels to the connection budget",
  },
  {
    version: 3,
    kind: "config",
    why: "v0.12.29 (#1944): the env contract of infrastructure contract 33 (the gateways' mail keys and settings)",
  },
  {
    version: 4,
    kind: "budget",
    why: "v0.12.30 (#1975): the connection budget's memory model (pooled connections live five minutes)",
  },
  {
    version: 5,
    kind: "config",
    why: "#1993: the roll code gains the stepping-stone mode (the services keep their configuration but for the connection budget). A release's own roll applies what it did, but the step counts as config: the safe side when in doubt",
  },
];

/**
 * The roll configuration this code applies. A literal, so the release
 * checks can read it from a past tag (scripts/release-checks.ts); a test
 * pins it to the last step.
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

const STABLE = /^\d+\.\d+\.\d+$/;

/**
 * The roll configuration a release rolls with: the signed field, else the
 * legacy record of a stable release. Null when not known (a release older
 * than the record, or a release candidate signed before the field: its code
 * may sit between two records).
 */
export function rollConfigVersionOf(m: {
  readonly version: string;
  readonly rollConfigVersion?: number;
}): number | null {
  if (m.rollConfigVersion !== undefined) return m.rollConfigVersion;
  if (!STABLE.test(m.version)) return null;
  let found: number | null = null;
  for (const entry of LEGACY_ROLL_CONFIG) {
    if (!isNewerVersion(entry.since, m.version)) found = entry.version;
  }
  return found;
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
