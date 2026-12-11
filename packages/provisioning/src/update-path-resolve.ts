// SPDX-License-Identifier: MPL-2.0

/**
 * What {@link assessUpgradePath} needs besides the target's manifest when
 * the install is below the target's direct floor (#1993): the verified
 * manifests of the releases between the install and the target, and the
 * installed release's own.
 *
 * The releases come from the FIXED registry's tag list (@caelo-cms/shared
 * `fetchReleaseVersions`), never from the request or the admin. The list
 * itself is not signed, so it only says which manifests to fetch: each one
 * is verified like the target's (fetchVerifiedReleaseManifest). A registry
 * that hides releases can make the path pick an older signed release or
 * find none; it cannot make the job install one Caelo did not sign.
 */

import type { ReleaseVersionsResult } from "@caelo-cms/shared";
import {
  compareSemver,
  type ReleaseManifest,
  type ReleaseManifestResult,
} from "./release-manifest.js";
import { needsSteppingStone } from "./upgrader-assess.js";

/** Where the resolver reads from: the fixed registry, injectable for tests. */
export interface PathResolveDeps {
  /** The stable releases with a manifest (`fetchReleaseVersions` against the fixed registry). */
  readonly listReleases: () => Promise<ReleaseVersionsResult>;
  /** fetchVerifiedReleaseManifest against the fixed registry. */
  readonly fetchManifest: (version: string) => Promise<ReleaseManifestResult>;
}

export type PathInputs =
  | {
      readonly ok: true;
      /** Verified manifests of the releases between the install and the target. */
      readonly candidates: readonly ReleaseManifest[];
      /** The installed release's verified manifest, or null. */
      readonly installedManifest: ReleaseManifest | null;
      /** What was left out and why, for the timeline. */
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

/** Manifests verified at once (each a cosign run). */
const VERIFY_CONCURRENCY = 4;

/**
 * Read the stepping-stone candidates for an update from `installed` to
 * `target`. Nothing to read when the target applies directly.
 *
 * @returns `ok: false` only for a failure a retry may cure (the registry
 *   could not be reached or listed); a candidate whose manifest is missing
 *   or does not verify is left out with a note instead.
 */
export async function resolvePathInputs(
  installed: string,
  target: ReleaseManifest,
  deps: PathResolveDeps,
): Promise<PathInputs> {
  if (!needsSteppingStone(installed, target)) {
    return { ok: true, candidates: [], installedManifest: null, notes: [] };
  }
  const listed = await deps.listReleases();
  if (!listed.ok) {
    return {
      ok: false,
      reason: `Nothing was changed: v${target.version} needs a release installed on the way, and the list of Caelo releases could not be read (${listed.error.message}). Try again later.`,
    };
  }
  const between = listed.versions
    .filter((v) => compareSemver(v, installed) > 0 && compareSemver(v, target.version) < 0)
    .sort((a, b) => compareSemver(b, a));
  const notes: string[] = [];
  const candidates: ReleaseManifest[] = [];
  const results = new Map<string, ReleaseManifestResult>();
  for (let i = 0; i < between.length; i += VERIFY_CONCURRENCY) {
    const chunk = between.slice(i, i + VERIFY_CONCURRENCY);
    const fetched = await Promise.all(chunk.map((v) => deps.fetchManifest(v)));
    for (const [j, v] of chunk.entries()) results.set(v, fetched[j] as ReleaseManifestResult);
  }
  for (const v of between) {
    const r = results.get(v) as ReleaseManifestResult;
    if (!r.ok) {
      if (r.error.code === "registry" && r.error.transient) {
        return {
          ok: false,
          reason: `Nothing was changed: v${target.version} needs a release installed on the way, and the release information of v${v} could not be read (${r.error.message}). Try again later.`,
        };
      }
      notes.push(`v${v} is left out: its release information is not usable (${r.error.message}).`);
      continue;
    }
    // This code rolls four services; a release from before the
    // MCP-Auth-Proxy (#1328) names three images (manifestServiceImages).
    if (!r.manifest.digests["mcp-auth-proxy"]) {
      notes.push(`v${v} is left out: it predates the MCP-Auth-Proxy, which this update rolls.`);
      continue;
    }
    candidates.push(r.manifest);
  }
  const own = await deps.fetchManifest(installed);
  if (!own.ok && own.error.code === "registry" && own.error.transient) {
    return {
      ok: false,
      reason: `Nothing was changed: the release information of the installed v${installed} could not be read (${own.error.message}). Try again later.`,
    };
  }
  if (!own.ok) {
    notes.push(
      `The release information of the installed v${installed} is not usable (${own.error.message}); only a release with v${target.version}'s infrastructure contract can be installed on the way.`,
    );
  }
  return { ok: true, candidates, installedManifest: own.ok ? own.manifest : null, notes };
}
