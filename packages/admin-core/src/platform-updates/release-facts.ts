// SPDX-License-Identifier: MPL-2.0

/**
 * What the auto-update scheduler knows about a release before it queues an
 * install (epic #696 Phase 5): whether it is a security fix, carries
 * destructive migrations, or changes the cloud setup — read from the
 * release manifest in the public registry.
 *
 * Read, not verified: the admin image ships no cosign, and it does not need
 * to — these facts only decide *when to ask*. The upgrader job verifies the
 * signed manifest and re-checks every one of them before it changes
 * anything (provisioning upgrader-assess.ts). A registry that lies here can
 * at most make the scheduler ask early for a release the job then refuses.
 */

import {
  fetchReleaseArtifact,
  isNewerVersion,
  isSecurityRelease,
  isStableVersion,
  parseReleaseManifest,
  planUpdatePath,
  pluginsChangedBetween,
  type ReleaseArtifactDeps,
  type ReleaseFacts,
  type ReleaseManifest,
  releaseDirectFromVersion,
  rollConfigVersionOf,
  type UpdatePathRelease,
} from "@caelo-cms/shared";

/** What {@link readReleaseFacts} needs to know about this install. */
export interface ReleaseFactsInput {
  readonly installedVersion: string;
  readonly targetVersion: string;
  /**
   * `CAELO_PROVIDER`. A self-hosted install has no cloud setup apart from
   * the release (its Compose file is rendered by the target release's own
   * CLI in the same run), so a release never "changes the cloud setup" there.
   */
  readonly provider: string | undefined;
  /**
   * #1993 — the stable releases the release check listed (any order). When
   * the install is below the target's direct floor, the update passes
   * through one of them first; without a way through, nothing is queued.
   * `null`: the list is not known (no release check stored one), so a target
   * above its direct floor has no known way and its facts are unavailable.
   * Omitted: the way is not judged here (the job judges it in any case).
   */
  readonly releases?: readonly string[] | null;
}

/** Fetches a manifest; null + why when it cannot. Injectable for tests. */
export type ManifestReader = (
  version: string,
) => Promise<{ ok: true; manifest: ReleaseManifest } | { ok: false; message: string }>;

/** A {@link ManifestReader} over the registry, caching what it read (manifests never change). */
export function registryManifestReader(deps: ReleaseArtifactDeps): ManifestReader {
  const cache = new Map<string, ReleaseManifest>();
  return async (version) => {
    const hit = cache.get(version);
    if (hit) return { ok: true, manifest: hit };
    const artifact = await fetchReleaseArtifact(version, deps);
    if (!artifact.ok) return { ok: false, message: artifact.error.message };
    const parsed = parseReleaseManifest(artifact.manifestBytes, version);
    if (!parsed.ok) return { ok: false, message: parsed.message };
    cache.set(version, parsed.manifest);
    return { ok: true, manifest: parsed.manifest };
  };
}

/**
 * The facts of `targetVersion` relative to the installed release, or why
 * they could not be read (the scheduler then installs nothing and says so).
 */
export async function readReleaseFacts(
  input: ReleaseFactsInput,
  read: ManifestReader,
): Promise<ReleaseFacts | { unavailable: string }> {
  const target = await read(input.targetVersion);
  if (!target.ok) return { unavailable: target.message };
  const m = target.manifest;
  if (
    input.releases === null &&
    isNewerVersion(releaseDirectFromVersion(m), input.installedVersion)
  ) {
    // No list of releases to find the stone in: the way is not known.
    return {
      unavailable: `v${input.targetVersion} installs only over v${releaseDirectFromVersion(m)} or newer, and the release check has stored no list of releases to find the one it installs first; it is not installed automatically until a release check stores one.`,
    };
  }
  if (input.releases) {
    const path = await readUpdatePath({ ...input, releases: input.releases }, read);
    if (path !== null && "blocked" in path) return { unavailable: path.blocked };
    // A way not known from here is no way to queue an automatic install on:
    // the job would refuse it and the one automatic attempt per release
    // would be spent (Copilot review of #1993). The facts stay unavailable
    // until a later check can tell; the Owner can still install by hand.
    if (path === null) {
      return {
        unavailable: `v${input.targetVersion} installs only over v${releaseDirectFromVersion(m)} or newer, and which release it installs first cannot be told from the releases and manifests read so far; it is not installed automatically until it can.`,
      };
    }
  }
  const lastContract = m.migrations.lastContractVersion;
  const contractMigrations =
    m.migrations.contract ||
    (lastContract !== null && isNewerVersion(lastContract, input.installedVersion));

  let infraChange: boolean | null;
  if (input.provider === "self-hosted") {
    infraChange = false;
  } else {
    // The installed release's manifest names the contract this install was
    // converged to when it was installed. Releases from before the signed
    // manifest have none: then the upgrader decides from install.json.
    const installed = await read(input.installedVersion);
    infraChange = installed.ok
      ? m.infraContractVersion > installed.manifest.infraContractVersion
      : null;
  }
  return {
    security: isSecurityRelease(m),
    advisories: m.advisories,
    contractMigrations,
    infraChange,
    withdrawn: (m.withdrawn ?? []).map((w) => w.version),
  };
}

/**
 * #1993 — the way to a release as Settings → Updates and the scheduler see
 * it: the stepping stones the update installs first (`via`, empty when it
 * applies directly) and, when the update stops at the last stone for the
 * Owner's approval of the target's plugin changes, those plugins
 * (`holdForPlugins`); or why there is no way (`blocked`, plain words with
 * the step the Owner can take). Same rule as the update jobs
 * (@caelo-cms/shared update-path.ts), on manifests read without checking
 * their signatures: it only says up front what the job will decide.
 */
export type UpdatePathFacts = { via: string[]; holdForPlugins?: string[] } | { blocked: string };

/**
 * Read the way from `installedVersion` to `targetVersion` (see
 * {@link UpdatePathFacts}). Null when it cannot be told from here, which is
 * never taken as "no way" (the page would hide Install and the request op
 * refuse while the job, reading the signed manifests again, could install
 * a stone; Codex and the security review of #1993):
 *   - a manifest the answer depends on could not be read — the target's, a
 *     release in range (it may be the stone), or the installed one's (its
 *     contract and roll configuration decide how a stone installs) —
 *     whatever the reason, an outage or a manifest too new to parse;
 *   - no way was found and the listed releases (the release check keeps
 *     the newest 30) do not reach back to the installed one, so the way
 *     may sit among releases the list left out.
 */
export async function readUpdatePath(
  input: ReleaseFactsInput & { readonly releases: readonly string[] },
  read: ManifestReader,
): Promise<UpdatePathFacts | null> {
  const target = await read(input.targetVersion);
  if (!target.ok) return null;
  const m = target.manifest;
  const direct = releaseDirectFromVersion(m);
  if (!isNewerVersion(direct, input.installedVersion)) return { via: [] };
  const between = input.releases.filter(
    (v) =>
      isStableVersion(v) &&
      isNewerVersion(v, input.installedVersion) &&
      isNewerVersion(input.targetVersion, v),
  );
  const listed = await Promise.all(between.map((v) => read(v)));
  const installed = await read(input.installedVersion);
  if (!installed.ok || listed.some((r) => !r.ok)) return null;
  const manifests = listed.flatMap((r) => (r.ok ? [r.manifest] : []));
  const candidates: UpdatePathRelease[] = manifests
    .filter((c) => c.digests["mcp-auth-proxy"])
    .map(pathRelease);
  const selfHosted = input.provider === "self-hosted";
  // Self-hosted keeps no contract or roll configuration between releases:
  // any stone that applies does, judged with the target's numbers.
  const same = (c: UpdatePathRelease): UpdatePathRelease =>
    selfHosted
      ? {
          ...c,
          infraContractVersion: m.infraContractVersion,
          rollConfigVersion: rollConfigVersionOf(m),
        }
      : c;
  const plan = planUpdatePath({
    installed: {
      version: input.installedVersion,
      releaseContract: selfHosted ? null : installed.manifest.infraContractVersion,
      releaseRollConfig: selfHosted ? null : rollConfigVersionOf(installed.manifest),
    },
    target: pathRelease(m),
    candidates: candidates.map(same),
    withdrawn: (m.withdrawn ?? []).map((w) => w.version),
  });
  if (plan.ok) {
    const via = plan.stones.map((s) => s.version);
    // Self-hosted installs no stone by itself (provisioning agent/apply.ts):
    // the Owner installs it on the server first.
    if (selfHosted && via[0] !== undefined) {
      return {
        blocked: `v${input.targetVersion} installs only over v${direct} or newer, and this server runs v${input.installedVersion}. Install v${via[0]} on the server first (\`bunx @caelo-cms/provisioning@${via[0]} upgrade --version ${via[0]}\`), then update again here.`,
      };
    }
    const last = manifests.find((c) => c.version === via[via.length - 1]);
    const hold = last ? pluginsChangedBetween(last.plugins, m.plugins) : null;
    return hold && hold.length > 0 ? { via, holdForPlugins: hold } : { via };
  }
  // A list that does not reach back to the installed release may just be
  // missing the way; the job reads the whole registry and decides.
  const reachesBack = input.releases.some((v) => !isNewerVersion(v, input.installedVersion));
  if (!reachesBack) return null;
  if (plan.code === "stepping-stone-contract" && plan.stone !== null) {
    return {
      blocked: `${plan.reason}. Install v${plan.stone} once with its own installer from Cloud Shell or a terminal (\`bunx @caelo-cms/provisioning@${plan.stone} upgrade --version ${plan.stone}\`); afterwards Update installs v${input.targetVersion} from here.`,
    };
  }
  return {
    blocked: `${plan.reason}. Caelo has to publish a release that bridges the gap; the next release check offers it here.`,
  };
}

function pathRelease(m: ReleaseManifest): UpdatePathRelease {
  return {
    version: m.version,
    directFromVersion: releaseDirectFromVersion(m),
    infraContractVersion: m.infraContractVersion,
    rollConfigVersion: rollConfigVersionOf(m),
  };
}
