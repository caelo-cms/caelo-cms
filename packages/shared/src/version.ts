// SPDX-License-Identifier: MPL-2.0

/**
 * P17.0 — single source of truth for the Caelo version.
 *
 * Bumped via `bun run scripts/release.ts <new-version>` which:
 *   1. Updates this constant + the root package.json `version`,
 *   2. Re-signs every Tier-1 plugin manifest under packages/plugins/,
 *   3. Builds + writes the release notes via `scripts/release-notes.ts`,
 *   4. Tags the commit as `vX.Y.Z`,
 *   5. Pushes — GitHub Actions takes over for the publish step.
 *
 * Read by:
 *   - admin's /settings index page (header badge + about-modal),
 *   - cms-provision CLI's `version` subcommand,
 *   - User-Agent header on plugin-host's outbound HTTP calls,
 *   - Tier-1 manifest signing (the version is hashed into the
 *     signature payload so a manifest from version 0.5.0 can't be
 *     replayed as a 0.6.0 manifest).
 *
 * Format: SemVer 2.0.0. Pre-1.0 minor bumps are breaking; post-1.0
 * follow standard SemVer.
 */

export const CAELO_VERSION = "0.12.38-rc.3";

/**
 * Deprecated alias for back-compat — early P17 work spelled this
 * `CALEO_VERSION` (typo of "Caelo"). New code should import
 * `CAELO_VERSION`. Kept as a re-export so external consumers of this
 * published package (plugin authors / embedders) keep compiling;
 * removal is deferred to the next major bump. Knip flags this as a
 * duplicate export — suppressed in `knip.json#ignoreIssues` because the
 * alias is intentional, mirroring `subagents.ts`.
 *
 * @deprecated use CAELO_VERSION
 */
export const CALEO_VERSION = CAELO_VERSION;

/**
 * A Caelo version as SemVer 2.0.0 writes it, without a leading `v`:
 * `X.Y.Z` with an optional pre-release (`0.12.38-rc.1`). The one pattern
 * every reader of a Caelo version uses ({@link parseVersion}, the release
 * manifest's and the update request's schemas), so a release candidate
 * parses the same everywhere. Numeric identifiers have no leading zero
 * (SemVer §2, §9); build metadata (`+…`) is not part of a Caelo version.
 */
export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/**
 * Parsed shape — major/minor/patch + optional pre-release tag.
 * Stable interface for callers that need to feature-gate (rare —
 * Caelo doesn't do feature flags, but version-gating a deprecation
 * warning is a legitimate use).
 */
export interface CaeloVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly preRelease: string | null;
  readonly raw: string;
}

/**
 * Parse a SemVer version (no leading `v`). Never split a version on `.`
 * and map the parts to numbers: `0.12.38-rc.1` gives a patch of `NaN` that
 * way. This parser is the one every reader uses.
 *
 * @throws Error when `raw` is not SemVer.
 * @example parseVersion("0.12.38-rc.1") // → { major: 0, minor: 12, patch: 38, preRelease: "rc.1", … }
 */
export function parseVersion(raw: string = CAELO_VERSION): CaeloVersion {
  const m = SEMVER_PATTERN.exec(raw);
  if (!m) {
    throw new Error(`invalid Caelo version: ${raw}`);
  }
  return {
    major: Number.parseInt(m[1] ?? "0", 10),
    minor: Number.parseInt(m[2] ?? "0", 10),
    patch: Number.parseInt(m[3] ?? "0", 10),
    preRelease: m[4] ?? null,
    raw,
  };
}

/**
 * Two numeric identifiers in order, as the decimal strings they are: SemVer
 * bounds them by nothing, and `Number` loses precision past 2^53. Without
 * leading zeros, the longer string is the larger number.
 */
function compareNumericIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * SemVer 2.0.0 §11 precedence of two pre-release tags (`rc.2` < `rc.10`):
 * identifier by identifier, numbers numerically and below text, a shorter
 * list first when all its identifiers are equal. Private: its callers pass
 * tags {@link SEMVER_PATTERN} matched ({@link compareVersions}).
 */
function comparePreReleases(x: string, y: string): number {
  const xs = x.split(".");
  const ys = y.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i];
    const q = ys[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const d = compareNumericIds(p, q);
      if (d !== 0) return d;
      continue;
    }
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two SemVer versions by SemVer 2.0.0 precedence: negative when
 * `a` is older, 0 when equal, positive when newer. A pre-release sorts
 * before its release, and two pre-releases of one `X.Y.Z` compare by
 * {@link comparePreReleases} (`0.12.38-rc.2` < `0.12.38-rc.10`).
 *
 * @throws Error when either is not SemVer (see {@link parseVersion}).
 */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER_PATTERN.exec(a);
  const y = SEMVER_PATTERN.exec(b);
  if (!x || !y) throw new Error(`invalid Caelo version: ${x ? b : a}`);
  for (const i of [1, 2, 3]) {
    const d = compareNumericIds(x[i] as string, y[i] as string);
    if (d !== 0) return d;
  }
  const xp = x[4] ?? null;
  const yp = y[4] ?? null;
  if (xp === null || yp === null) return xp === yp ? 0 : xp === null ? 1 : -1;
  return comparePreReleases(xp, yp);
}

/**
 * True when `v` is a stable release version: SemVer by {@link SEMVER_PATTERN}
 * without a pre-release (`0.12.38`, not `0.12.38-rc.1`, `v0.12.38` or
 * `0.12.038`). Every "stable releases only" filter uses it.
 */
export function isStableVersion(v: string): boolean {
  const m = SEMVER_PATTERN.exec(v);
  return m !== null && m[4] === undefined;
}

/**
 * True when release `latest` is newer than `current` by SemVer precedence
 * ({@link compareVersions}; a leading `v` is ignored). The release script
 * orders versions with the same function, so the "update available"
 * notice agrees with the release pipeline. A string that is not a version
 * is never newer.
 *
 * @example isNewerVersion("0.10.44", "0.10.43") // → true
 * @example isNewerVersion("0.12.38-rc.10", "0.12.38-rc.9") // → true
 */
export function isNewerVersion(latest: string, current: string): boolean {
  try {
    return compareVersions(latest.replace(/^v/, ""), current.replace(/^v/, "")) > 0;
  } catch {
    return false;
  }
}
