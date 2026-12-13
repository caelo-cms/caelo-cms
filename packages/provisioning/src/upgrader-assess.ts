// SPDX-License-Identifier: MPL-2.0

/**
 * Whether the upgrader job may install the release an update request names
 * (epic #696). Pure: the job fetches the signed manifest and reads the
 * install's own state, this decides.
 *
 * The request row comes from the admin, so it is untrusted input: it only
 * names a version and who asked. Everything that decides — the digests, the
 * minimum version to upgrade from, whether the release changes the
 * infrastructure or carries destructive migrations, whether it is a
 * security release — comes from the manifest Caelo's release workflow
 * signed, and the installed version from install.json in the install's ops
 * bucket (which the admin cannot write). So a compromised admin can at most
 * ask for "the newest signed release" again; it cannot pick an older one,
 * skip a required intermediate release or get an infrastructure change past
 * the Owner.
 *
 * Refusal matrix (table-tested in upgrader-assess.test.ts):
 *
 * | Condition                                           | Status            |
 * |-----------------------------------------------------|-------------------|
 * | registry unreachable                                | failed (retry)    |
 * | bad signature / tampered blob / replayed manifest   | refused           |
 * | manifest too new for this upgrader                  | needs_cloud_shell |
 * | installed version unknown (never upgraded via CLI)  | needs_cloud_shell |
 * | target not newer than installed (downgrade/same)    | refused           |
 * | installed below the release's minFromVersion        | refused           |
 * | installed below its directFromVersion (one step)    | refused           |
 * |   … in stage 2: stepping stone, see assessUpgradePath | proceed         |
 * | release raises the infrastructure contract          | needs_cloud_shell |
 * |   … on the converge route (#819, the converge job)  | proceed           |
 * |   … converge route, automatic, autoConverge off     | refused           |
 * | contract (destructive) migrations, automatic run    | refused           |
 * | contract migrations, Owner's click                  | proceed + warning |
 * | automatic run the update policy does not allow      | refused           |
 * | automatic "security" run, signed manifest disagrees | refused           |
 *
 * Self-hosted installs (the host agent, #696 Phase 4c) have no separately
 * converged infrastructure: their Compose file, roles and bootstrap script
 * are rendered by the target release's own provisioning CLI in the same run
 * that rolls the images. So for them `installed.infraContractVersion` is
 * null and the infra-contract row never applies; every "needs_cloud_shell"
 * stop names the upgrade command on the server instead of Cloud Shell.
 *
 * The converge job (#819, converge-job.ts) asks with `route: "converge"`:
 * it runs as the install's provisioner, so an infrastructure change is what
 * it is for — every other row still applies. An automatic run on the
 * converge route needs the Owner's `autoConverge` (#864) on top of
 * everything an automatic install needs; the scheduler queues one only
 * then, and the job re-checks it here against the policy it claimed.
 *
 * Stage 1 of the upgrader job (#1029) asks {@link assessHandover}, not this:
 * it only decides whether the job may move onto the target's ops image.
 * This full assessment then runs in the TARGET's code, so a fix to it reaches
 * the installs that need it.
 *
 * Stepping stones (#1993). A release may apply directly only over a newer
 * release than its `minFromVersion` (`directFromVersion`). Stage 2 — the
 * TARGET's code — asks {@link assessUpgradePath}, which then installs the
 * newest release that applies to the install first and the target after it,
 * in the same run, each step judged like a request of its own; it stops at
 * the stone when the target changes shipped plugins the Owner approves
 * there first ({@link pluginApprovalHold}). Every stage 1 judges only
 * `minFromVersion` (an older release's stage 1 does not know the direct
 * floor at all), so the request reaches the target's code, and that is how
 * an install whose admin only ever asks for "the newest release" gets
 * there with one click. (A one-stage upgrader of v0.10.x–v0.11.x judges it
 * too and would install itself, but runs only on installs converged at
 * contract 22 or lower and refuses every release that needs more.)
 */

import {
  type AutoUpdateBasis,
  autoInstallRefusal,
  type PlatformUpdateTrigger,
  planUpdatePath,
  pluginsChangedBetween,
  releaseDirectFromVersion,
  rollConfigVersionOf,
  type SteppingStone,
  type SteppingStoneRoll,
  type StoredUpdatePolicy,
  type UpdatePathPlan,
  type UpdatePathRelease,
  updateKind,
  updatePathText,
} from "@caelo-cms/shared";
import { infraStepsText } from "./infra-contract.js";
import {
  assessAutoInstall,
  channelForVersion,
  compareSemver,
  type ReleaseManifest,
  type ReleaseManifestResult,
} from "./release-manifest.js";
import { needsConverge } from "./upgrade/converge.js";

/** Machine-readable reason codes (`platform_update_requests.refusal_codes`). */
export type RefusalCode =
  | "registry"
  | "manifest-missing"
  | "signature"
  | "manifest-unreadable"
  | "install-version-unknown"
  | "not-newer"
  | "min-from-version"
  | "stepping-stone"
  | "plugin-approval"
  | "infra-contract"
  | "contract-migrations"
  | "policy";

export type RequestDecision =
  | {
      readonly kind: "proceed";
      readonly manifest: ReleaseManifest;
      /** Notes for the timeline (e.g. destructive migrations the Owner accepted). */
      readonly warnings: readonly string[];
    }
  | {
      readonly kind: "stop";
      readonly status: "refused" | "needs_cloud_shell" | "failed";
      readonly codes: readonly RefusalCode[];
      /** Plain words for the Owner. */
      readonly reason: string;
      /** The manifest, when it verified (for the facts the page explains). */
      readonly manifest?: ReleaseManifest;
    };

/** What the install's own state says it runs. */
export interface InstalledState {
  /** install.json `releaseVersion` (self-hosted: release.json); null when never recorded. */
  readonly version: string | null;
  /**
   * install.json `infraContractVersion` (0 when never converged); null for
   * an install without separately converged infrastructure (self-hosted).
   */
  readonly infraContractVersion: number | null;
}

/** Where the Owner runs an upgrade by hand when the automatic path cannot. */
export type ManualUpgradePath = "cloud-shell" | "server";

/** "…once with Cloud Shell" / "…once on the server": the hand-run upgrade, in words. */
function manualRun(path: ManualUpgradePath): string {
  return path === "server"
    ? "with the upgrade command on the server (Settings → Updates shows it)"
    : "with Cloud Shell";
}

const stop = (
  status: "refused" | "needs_cloud_shell" | "failed",
  code: RefusalCode,
  reason: string,
  manifest?: ReleaseManifest,
): RequestDecision => ({
  kind: "stop",
  status,
  codes: [code],
  reason,
  ...(manifest ? { manifest } : {}),
});

/** What {@link assessUpgradeRequest} decides from. */
export interface AssessmentInput {
  readonly request: {
    readonly targetVersion: string;
    readonly trigger: PlatformUpdateTrigger;
    /** Why the admin's scheduler queued an automatic request (Phase 5). */
    readonly autoBasis?: AutoUpdateBasis | null;
  };
  readonly manifest: ReleaseManifestResult;
  readonly installed: InstalledState;
  readonly policy: StoredUpdatePolicy;
  readonly now: Date;
  /** Default `cloud-shell` (the GCP upgrader job). */
  readonly manualPath?: ManualUpgradePath;
  /**
   * Which job asks (#819). `converge` = the converge job: an infrastructure
   * contract bump is installed, not handed to Cloud Shell. Default `app_roll`.
   */
  readonly route?: "app_roll" | "converge";
}

/** Why the manifest cannot be used, as a stop; the first rows of the matrix. */
function manifestStop(
  e: Extract<ReleaseManifestResult, { ok: false }>["error"],
  target: string,
  by: string,
): RequestDecision {
  switch (e.code) {
    case "registry":
      // Only an outage is worth retrying: a manifest the registry says
      // does not exist (404 / other 4xx) never appears, so retrying would
      // loop on "try again later" forever.
      if (e.transient) {
        return stop(
          "failed",
          "registry",
          `Could not reach the Caelo release registry to verify v${target} (${e.message}). Nothing was changed; try again later.`,
        );
      }
      return stop(
        "refused",
        "manifest-missing",
        `v${target} has no signed release manifest in the Caelo release registry, so it cannot be verified and will not be installed. Nothing was changed; retrying will not help. (${e.message})`,
      );
    case "schema":
      return stop(
        "needs_cloud_shell",
        "manifest-unreadable",
        `This upgrader is too old to read the release information of v${target}. Install it once ${by}; afterwards the admin can install updates again. (${e.message})`,
      );
    default:
      return stop(
        "refused",
        "signature",
        `The release information of v${target} is not signed by Caelo's release workflow, so it was not installed. Nothing was changed. (${e.message})`,
      );
  }
}

function versionUnknownStop(by: string, manifest: ReleaseManifest): RequestDecision {
  return stop(
    "needs_cloud_shell",
    "install-version-unknown",
    `This install has not recorded which Caelo release it runs yet. Upgrade it once ${by}; that records it, and the admin can install updates from then on.`,
    manifest,
  );
}

function olderStop(target: string, installed: string, manifest: ReleaseManifest): RequestDecision {
  return stop(
    "refused",
    "not-newer",
    `v${target} is not newer than the installed v${installed}; Caelo never installs an older release over a newer one.`,
    manifest,
  );
}

function infraChangeStop(
  target: string,
  installed: number,
  required: number,
  manifest: ReleaseManifest,
): RequestDecision {
  return stop(
    "needs_cloud_shell",
    "infra-contract",
    `v${target} changes this install's cloud setup (infrastructure contract ${installed} → ${required}: ${infraStepsText(installed, required)}). The upgrader may not change cloud permissions, so Caelo installs this release with its converge job: start it again from Settings → Updates. On an install without the converge job, install it once with your own Google account in Cloud Shell.`,
    manifest,
  );
}

/**
 * Stage 1 of the upgrader job (#1029): may this job move onto the target's
 * ops image? Moving changes nothing on the site, so this is deliberately
 * only what must hold before ANY of the target's code runs as the job's
 * account, and everything else waits for {@link assessUpgradePath} in
 * the target's code. Whatever this checks cannot be fixed forward.
 *
 *   - The manifest verified, so the digest comes from Caelo's signature.
 *   - The target is not older than install.json's release. This is the
 *     line that keeps a compromised admin from pointing the job at an
 *     older signed release; the request row is untrusted. The same release
 *     passes: install.json may be stale, and the target's code sorts it out.
 *   - No infrastructure change: the upgrader job cannot install it.
 *   - An automatic request is judged in full, except for the stepping
 *     stone (#1993): nobody asked for it, so the job does not move unless
 *     the policy allows the install; a bug here costs an automatic run, and
 *     the Owner's click still gets through. Whether the install needs a
 *     release in between is the target's code's call: it installs that one
 *     too, and judges each step against the policy.
 *
 * @returns `proceed` when stage 1 may hand over, with the verified manifest
 */
export function assessHandover(input: AssessmentInput): RequestDecision {
  const { request, installed } = input;
  const by = manualRun(input.manualPath ?? "cloud-shell");
  const target = request.targetVersion;
  if (!input.manifest.ok) return manifestStop(input.manifest.error, target, by);
  const manifest = input.manifest.manifest;
  if (installed.version === null) return versionUnknownStop(by, manifest);
  if (compareSemver(target, installed.version) < 0) {
    return olderStop(target, installed.version, manifest);
  }
  const contract = installed.infraContractVersion ?? manifest.infraContractVersion;
  if (needsConverge({ infraContractVersion: contract }, manifest.infraContractVersion)) {
    return infraChangeStop(target, contract, manifest.infraContractVersion, manifest);
  }
  if (request.trigger === "auto") return assessUpgradeRequest(input, { requireDirect: false });
  return { kind: "proceed", manifest, warnings: [] };
}

/** How {@link assessUpgradeRequest} treats an install below the direct floor. */
export interface SingleStepOptions {
  /**
   * True (default): the release must apply directly to the install. False:
   * a stage 1 that only hands over to the target's own job, which installs
   * a stepping stone where one is needed (#1993); only `minFromVersion`,
   * the floor every job takes requests from, applies then.
   */
  readonly requireDirect?: boolean;
}

/** The target-level checks every assessment starts with; the verified manifest on success. */
function assessTarget(
  input: AssessmentInput,
):
  | { readonly kind: "ok"; readonly manifest: ReleaseManifest; readonly installed: string }
  | Extract<RequestDecision, { kind: "stop" }> {
  const { request, installed } = input;
  const by = manualRun(input.manualPath ?? "cloud-shell");
  const target = request.targetVersion;
  if (!input.manifest.ok) {
    return manifestStop(input.manifest.error, target, by) as Extract<
      RequestDecision,
      { kind: "stop" }
    >;
  }
  const manifest = input.manifest.manifest;
  const asStop = (d: RequestDecision) => d as Extract<RequestDecision, { kind: "stop" }>;
  if (installed.version === null) return asStop(versionUnknownStop(by, manifest));
  const order = compareSemver(target, installed.version);
  if (order === 0) {
    // Reached after a run that rolled but could not record it (#860): the
    // next run re-records the serving release, which then is the target.
    return asStop(
      stop(
        "refused",
        "not-newer",
        `v${target} already serves on this install, so there is nothing to install. Nothing was changed.`,
        manifest,
      ),
    );
  }
  if (order < 0) return asStop(olderStop(target, installed.version, manifest));
  if (compareSemver(installed.version, manifest.minFromVersion) < 0) {
    // Below the floor no in-product update reaches: only releases from
    // before in-product updates are there (release-contract.ts).
    return asStop(
      stop(
        "refused",
        "min-from-version",
        `v${target} cannot be installed from Settings → Updates on an install as old as v${installed.version}: Caelo's update jobs take over installs from v${manifest.minFromVersion} on. Nothing was changed. Upgrade this install once ${by}, which brings it to a release the update jobs know.`,
        manifest,
      ),
    );
  }
  return { kind: "ok", manifest, installed: installed.version };
}

/**
 * The checks of one step of an update: installing `manifest` over the
 * release `from`, on an install whose recorded infrastructure contract is
 * `contract` (null: self-hosted). `isTarget`: the release the request
 * names (the scheduler's basis for an automatic run applies to it only).
 */
function assessStep(
  input: AssessmentInput,
  manifest: ReleaseManifest,
  from: string,
  contract: number | null,
  isTarget: boolean,
):
  | { readonly kind: "ok"; readonly warnings: readonly string[] }
  | Extract<RequestDecision, { kind: "stop" }> {
  const { request } = input;
  const target = manifest.version;
  // The target's manifest stays the request's facts, whichever step stops.
  const facts = input.manifest.ok ? input.manifest.manifest : manifest;
  const asStop = (d: RequestDecision) => d as Extract<RequestDecision, { kind: "stop" }>;
  // Self-hosted: the target's own CLI renders the host setup in this run.
  const infraContractVersion = contract ?? manifest.infraContractVersion;
  const converge = input.route === "converge";
  const infraChange =
    contract !== null && needsConverge({ infraContractVersion }, manifest.infraContractVersion);
  if (infraChange && !converge) {
    // Named by the request's release: a stone that changes the cloud setup
    // means the target does too (contracts only grow), and the admin
    // routes the target's next request to the converge job.
    return asStop(
      infraChangeStop(
        facts.version,
        infraContractVersion,
        Math.max(manifest.infraContractVersion, facts.infraContractVersion),
        facts,
      ),
    );
  }
  // On the converge route the contract bump is the job's work, not a
  // reason for a manual install: only the migrations decide below.
  const assessment = assessAutoInstall(manifest, {
    version: from,
    infraContractVersion: converge
      ? Math.max(infraContractVersion, manifest.infraContractVersion)
      : infraContractVersion,
  });
  const destructive = assessment.mode === "manual";
  const warnings: string[] = [];
  if (destructive) {
    if (request.trigger === "auto") {
      return asStop(
        stop(
          "refused",
          "contract-migrations",
          `v${target} makes database changes the previous release cannot run on (${assessment.reasons.join("; ")}), so it never installs automatically. Install it from Settings → Updates.`,
          facts,
        ),
      );
    }
    warnings.push(
      `This release makes database changes the previous release cannot run on (${assessment.reasons.join("; ")}). If it has to roll back, the pre-upgrade backup must be restored.`,
    );
  }
  if (request.trigger === "auto") {
    const kind = updateKind(from, target);
    const refusal =
      kind === null
        ? "the release is not a newer version"
        : autoInstallRefusal(
            input.policy,
            {
              kind,
              security: assessment.kind === "security",
              contractMigrations: destructive,
              channel: channelForVersion(target) ?? "unknown",
            },
            input.now,
          );
    if (refusal) {
      return asStop(
        stop(
          "refused",
          "policy",
          isTarget
            ? `Not installed automatically: ${refusal}.`
            : `Not installed automatically: v${target}, which this update installs on the way, is not one the update policy installs by itself (${refusal}). Install it from Settings → Updates.`,
          facts,
        ),
      );
    }
    // The scheduler read the manifest unverified; it may only have used the
    // security fix's shorter soak period if the SIGNED manifest backs it.
    if (isTarget && request.autoBasis === "security" && assessment.kind !== "security") {
      return asStop(
        stop(
          "refused",
          "policy",
          `Not installed automatically: v${target} was queued as a security fix, but its signed release information names no published security advisory. Install it from Settings → Updates.`,
          facts,
        ),
      );
    }
  }
  return { kind: "ok", warnings };
}

/** The automatic converge gate (#864): on the converge route only with the Owner's autoConverge. */
function autoConvergeStop(
  input: AssessmentInput,
  manifest: ReleaseManifest,
): Extract<RequestDecision, { kind: "stop" }> | null {
  if (input.route !== "converge" || input.request.trigger !== "auto" || input.policy.autoConverge) {
    return null;
  }
  return stop(
    "refused",
    "policy",
    `Not installed automatically: v${input.request.targetVersion} changes this install's cloud setup, and the update policy does not install those automatically. Install it from Settings → Updates.`,
    manifest,
  ) as Extract<RequestDecision, { kind: "stop" }>;
}

/**
 * Decide whether the release a request names may be installed directly
 * over the install, in one step. See the file comment for the matrix.
 *
 * The update jobs' stage 2 asks {@link assessUpgradePath} instead, which
 * installs a stepping stone first where one is needed; this is the
 * one-step judgement for stage 1 (`requireDirect: false`) and the
 * self-hosted agent, which installs no stepping stone.
 */
export function assessUpgradeRequest(
  input: AssessmentInput,
  options: SingleStepOptions = {},
): RequestDecision {
  const t = assessTarget(input);
  if (t.kind === "stop") return t;
  const { manifest, installed } = t;
  const direct = releaseDirectFromVersion(manifest);
  if (options.requireDirect !== false && compareSemver(installed, direct) < 0) {
    return stop(
      "refused",
      "min-from-version",
      input.manualPath === "server"
        ? `v${manifest.version} installs only over v${direct} or newer; this install runs v${installed}. Install the newest release before v${manifest.version} that installs over v${installed} first, ${manualRun("server")}, then update again. Nothing was changed.`
        : `v${manifest.version} installs only over v${direct} or newer; this install runs v${installed}, and this run cannot install the release in between. Nothing was changed. Start the update again from Settings → Updates: the update job of v${manifest.version} installs the release in between first.`,
      manifest,
    );
  }
  const auto = autoConvergeStop(input, manifest);
  if (auto) return auto;
  const step = assessStep(input, manifest, installed, input.installed.infraContractVersion, true);
  if (step.kind === "stop") return step;
  return { kind: "proceed", manifest, warnings: step.warnings };
}

/** One release an update installs, in order; the last one is the target. */
export interface UpdateStep {
  readonly manifest: ReleaseManifest;
  /**
   * `target`: the request's release, installed the way its own job always
   * does. A stepping stone: how its services are configured
   * (@caelo-cms/shared update-path.ts): `keep-config` rolls only its
   * images, `release-contract` installs it exactly like the target.
   */
  readonly roll: SteppingStoneRoll | "target";
}

/** What {@link assessUpgradePath} decides from, on top of {@link AssessmentInput}. */
export interface PathAssessmentInput extends AssessmentInput {
  /**
   * Verified manifests of the releases the update may pass through, any
   * order (update-path-resolve.ts reads them from the fixed registry and
   * checks each signature). Read only when the install is below the
   * target's direct floor.
   */
  readonly candidates: readonly ReleaseManifest[];
  /**
   * The installed release's own verified manifest: its infrastructure
   * contract is the one the services' configuration follows. Null when it
   * could not be verified; then only stepping stones with the target's
   * contract qualify.
   */
  readonly installedManifest: ReleaseManifest | null;
  /**
   * A stepping stone a killed run left half-installed (the converge job's
   * checkpoint): the way goes on with it (update-path.ts `resumeStone`).
   */
  readonly resumeStone?: string | null;
  /**
   * The backup the half-installed step took before it changed anything
   * (`projects/<p>/instances/<i>/backups/<id>`, from the checkpoint), or null
   * when it stopped before taking one. Says what holds when the way cannot
   * go on with {@link resumeStone}.
   */
  readonly resumeBackup?: string | null;
  /**
   * Releases the resolver left out for good, with why
   * (update-path-resolve.ts `dropped`): a half-installed stone among them
   * is no case for "try again later".
   */
  readonly droppedCandidates?: Readonly<Record<string, string>>;
  /**
   * Roles an earlier run of this update granted the converge job's own
   * account (its checkpoint), named wherever a message says what changed:
   * they are a change, if not one to the site.
   */
  readonly earlierGrants?: readonly string[];
  /**
   * The verified manifest of the release installed now, when this request
   * already installed it as a stepping stone and its run died before the
   * request ended (the request names an older release than install.json,
   * or the converge checkpoint names the stone). The stop at the stone is
   * judged again from it: continuing must never install the target over
   * plugin changes nobody approved (Codex review of #1993).
   */
  readonly continuesAfterStone?: ReleaseManifest | null;
}

/**
 * The update stops after its stepping stones, before the target (maintainer
 * decision on #1993): the target changes shipped plugins whose new manifests
 * the Owner has not approved, and the stone's admin is the first that can
 * show those changes for approval before the install (#1894). Without the
 * stop they would stop on the live site the moment the target rolls.
 */
export interface PluginApprovalHold {
  /** The stone the update stops at. */
  readonly stone: string;
  /** Slugs of the shipped plugins whose manifest the target changes. */
  readonly plugins: readonly string[];
}

export type PathDecision =
  | {
      readonly kind: "proceed";
      /** The target's verified manifest. */
      readonly manifest: ReleaseManifest;
      /** Stepping stones first, the target last; one entry when it applies directly. */
      readonly steps: readonly UpdateStep[];
      readonly warnings: readonly string[];
      /** Stop after the stones (the target is judged but not installed); null: install it. */
      readonly hold: PluginApprovalHold | null;
    }
  | Extract<RequestDecision, { kind: "stop" }>;

/**
 * Whether the update must stop at `stone` before `target`
 * ({@link PluginApprovalHold}). From the two signed manifests: every shipped
 * plugin the target names with another manifest digest than the stone does.
 * The install's own approvals are not read (the job's database login sees
 * only its requests): a plugin the Owner already approved ahead, or one
 * that is not active, still stops the update once — one more click, never a
 * plugin stopped on the live site. A stone whose manifest names no plugins
 * is older than the approval ahead (#1894); its admin could not show them,
 * so the update goes on.
 */
export function pluginApprovalHold(
  stone: ReleaseManifest,
  target: ReleaseManifest,
): PluginApprovalHold | null {
  const changed = pluginsChangedBetween(stone.plugins, target.plugins);
  return changed && changed.length > 0 ? { stone: stone.version, plugins: changed } : null;
}

/** Whether the install is below the target's direct floor, so stepping stones are needed. */
export function needsSteppingStone(installedVersion: string, manifest: ReleaseManifest): boolean {
  return compareSemver(installedVersion, releaseDirectFromVersion(manifest)) < 0;
}

/**
 * Decide the whole update a request asks for (#1993): the target, and the
 * stepping stones before it when the install is older than the target
 * applies to directly. The update jobs' stage 2 — always the TARGET's code
 * — asks this, so the rule reaches installs whose admin and stage 1 only
 * know "install the newest release".
 *
 * Every input that decides is signed: the target's manifest (its direct
 * floor and its withdrawn list), the candidates' manifests (each one's own
 * direct floor and infrastructure contract), the installed release's
 * manifest. The request still names only the target, so a compromised
 * admin cannot pick the stepping stone, skip one, or route around the
 * policy: each step is judged here like a request of its own (infra
 * contract per route, destructive migrations, the automatic policy).
 *
 * Extra rows of the matrix:
 *
 * | Condition                                              | Status            |
 * |--------------------------------------------------------|-------------------|
 * | below the direct floor, stepping stone found           | proceed (2 steps) |
 * | no release applies to the install (or all withdrawn)   | refused           |
 * | stone's contract is neither the live nor the target's  | needs_cloud_shell |
 * | a step changes the cloud setup, upgrader route         | needs_cloud_shell |
 * | automatic run, a stone the policy does not install     | refused           |
 */
export function assessUpgradePath(input: PathAssessmentInput): PathDecision {
  const t = assessTarget(input);
  if (t.kind === "stop") return t;
  const { manifest, installed } = t;
  const auto = autoConvergeStop(input, manifest);
  if (auto) return auto;

  let stones: readonly SteppingStone[] = [];
  if (needsSteppingStone(installed, manifest)) {
    const own = input.installedManifest?.version === installed ? input.installedManifest : null;
    const plan = planUpdatePath({
      installed: {
        version: installed,
        releaseContract: own ? own.infraContractVersion : null,
        releaseRollConfig: own ? rollConfigVersionOf(own) : null,
      },
      target: pathRelease(manifest),
      candidates: input.candidates.map(pathRelease),
      withdrawn: (manifest.withdrawn ?? []).map((w) => w.version),
      resumeStone: input.resumeStone ?? null,
    });
    if (!plan.ok) return pathStop(input, manifest, plan);
    stones = plan.stones;
  }

  const byVersion = new Map(input.candidates.map((c) => [c.version, c]));
  const steps: UpdateStep[] = [
    ...stones.map((s) => ({ manifest: byVersion.get(s.version) as ReleaseManifest, roll: s.roll })),
    { manifest, roll: "target" as const },
  ];
  const warnings: string[] = [];
  let from = installed;
  let contract = input.installed.infraContractVersion;
  for (const step of steps) {
    const isTarget = step.roll === "target";
    const judged = assessStep(input, step.manifest, from, contract, isTarget);
    if (judged.kind === "stop") return judged;
    const prefix = steps.length > 1 ? `v${step.manifest.version}: ` : "";
    for (const w of judged.warnings) warnings.push(`${prefix}${w}`);
    // A stone installed like the target converges the install to the
    // target's contract on the converge route (they are the same number).
    if (contract !== null && input.route === "converge" && step.roll === "release-contract") {
      contract = Math.max(contract, step.manifest.infraContractVersion);
    }
    from = step.manifest.version;
  }
  const lastStone = steps.length > 1 ? steps[steps.length - 2]?.manifest : undefined;
  const stone =
    lastStone ??
    (input.continuesAfterStone?.version === installed ? input.continuesAfterStone : undefined);
  // Continuing after a stone this request installed: no stone runs now,
  // and a hold means the target is not installed in this run either.
  const hold = stone ? pluginApprovalHold(stone, manifest) : null;
  return { kind: "proceed", manifest, steps, warnings, hold };
}

function pathRelease(m: ReleaseManifest): UpdatePathRelease {
  return {
    version: m.version,
    directFromVersion: releaseDirectFromVersion(m),
    infraContractVersion: m.infraContractVersion,
    rollConfigVersion: rollConfigVersionOf(m),
  };
}

/** How a request ends when no path leads to the target (never a step the Owner cannot take). */
function pathStop(
  input: PathAssessmentInput,
  manifest: ReleaseManifest,
  plan: Extract<UpdatePathPlan, { ok: false }>,
): Extract<RequestDecision, { kind: "stop" }> {
  const target = manifest.version;
  const grants = input.earlierGrants ?? [];
  const changed = plan.halfInstalled
    ? halfInstalledText(plan.stone ?? "", plan.from, input.resumeBackup ?? null, grants)
    : nothingChangedText(grants);
  const dropped = plan.stone !== null ? input.droppedCandidates?.[plan.stone] : undefined;
  if (plan.code === "resume-stone-unseen" && dropped !== undefined) {
    // Left out for good: retrying would leave the stone half-installed for
    // ever. Its own installer verifies the release itself and says why.
    const by =
      input.manualPath === "server"
        ? manualRun("server")
        : `with its own installer from Cloud Shell or a terminal (\`bunx @caelo-cms/provisioning@${plan.stone} upgrade --version ${plan.stone}\`)`;
    return stop(
      "needs_cloud_shell",
      "stepping-stone",
      `The update that stopped half-way was installing v${plan.stone} on the way to v${target}, and v${plan.stone} can no longer be installed by it: ${dropped}. ${changed} Install v${plan.stone} once ${by}: it checks its release information itself and installs all of it over the half-done step. Afterwards Update installs v${target} from Settings → Updates.`,
      manifest,
    ) as Extract<RequestDecision, { kind: "stop" }>;
  }
  if (plan.code === "resume-stone-unseen") {
    // The registry not listing a release this run verified before is not
    // a verdict on the way: the next run reads it again.
    return stop(
      "failed",
      "registry",
      `${plan.reason}. ${changed} Try again later; the next run continues the step from where it stopped.`,
      manifest,
    ) as Extract<RequestDecision, { kind: "stop" }>;
  }
  if (plan.code === "stepping-stone-contract" && plan.stone !== null) {
    const by =
      input.manualPath === "server"
        ? manualRun("server")
        : `with its own installer from Cloud Shell or a terminal (\`bunx @caelo-cms/provisioning@${plan.stone} upgrade --version ${plan.stone}\`)`;
    const install = plan.halfInstalled
      ? `Install v${plan.stone} once ${by}: it installs all of v${plan.stone} over the half-done step. Afterwards Update installs v${target} from Settings → Updates.`
      : `Install v${plan.stone} once ${by}; afterwards Update installs v${target} from Settings → Updates.`;
    return stop(
      "needs_cloud_shell",
      "stepping-stone",
      `${plan.reason}. ${changed} ${install}`,
      manifest,
    ) as Extract<RequestDecision, { kind: "stop" }>;
  }
  return stop(
    "refused",
    "min-from-version",
    `${plan.reason}. Nothing was changed. Caelo has to publish a release that bridges the gap; the next release check offers it in Settings → Updates.`,
    manifest,
  ) as Extract<RequestDecision, { kind: "stop" }>;
}

/**
 * What holds after a killed run left stepping stone `stone` half-installed
 * (#1993): without a backup in its checkpoint it stopped before changing
 * anything on the site; with one, the database may carry the stone's
 * migrations and the services may run partly on it, partly on `from`.
 * Roles the run granted the converge job's own account are named either way.
 */
export function halfInstalledText(
  stone: string,
  from: string,
  backup: string | null,
  grants: readonly string[],
): string {
  if (backup === null) {
    return grants.length > 0
      ? `That run stopped before it took its backup, so nothing on the site was changed (the converge job's account got ${grants.join(", ")}): the install runs v${from}.`
      : `That run stopped before it took its backup, so nothing was changed: the install runs v${from}.`;
  }
  return `That run had taken its backup (${backup}) and then stopped part-way: the database may already have v${stone}'s migrations, and some services may run v${stone} while the others still run v${from}.${grants.length > 0 ? ` Before that, the converge job's account got ${grants.join(", ")}.` : ""}`;
}

/** "Nothing was changed.", naming roles an earlier run granted the converge job's account. */
function nothingChangedText(grants: readonly string[]): string {
  return grants.length > 0
    ? `Nothing on the site was changed (an earlier run of this update gave the converge job's account ${grants.join(", ")}).`
    : "Nothing was changed.";
}

/** One step of an update, for the timeline ("Step 1 of 2: …"). */
export function updateStepText(step: UpdateStep, target: string): string {
  const v = step.manifest.version;
  switch (step.roll) {
    case "target":
      return `installing Caelo ${v}.`;
    case "keep-config":
      return `installing Caelo ${v} on the way to ${target}. Only its images change: the services keep their configuration, which is the one ${v} runs with.`;
    case "release-contract":
      return `installing Caelo ${v} on the way to ${target}, the same way as ${target}, whose infrastructure contract it shares.`;
  }
}

/** "forms, search" / "forms" — the plugins a hold names. */
function pluginList(plugins: readonly string[]): string {
  return plugins.join(", ");
}

/**
 * The plan line of an update with stepping stones (both jobs): which
 * releases it installs, and whether it stops before the target for the
 * Owner's approval of plugin changes ({@link PluginApprovalHold}).
 */
export function pathPlanText(
  from: string,
  target: ReleaseManifest,
  steps: readonly UpdateStep[],
  hold: PluginApprovalHold | null,
): string {
  const stones = steps.slice(0, -1).map((s) => s.manifest.version);
  const lead = `${from} → ${target.version}: v${target.version} installs only over v${releaseDirectFromVersion(target)} or newer, so this update`;
  if (hold === null) {
    return `${lead} installs ${updatePathText(stones, target.version)}, one after the other.`;
  }
  return `${lead} installs ${stones.map((v) => `v${v}`).join(", then ")}, then asks you to approve the changes v${target.version} makes to shipped plugins (${pluginList(hold.plugins)}): Update installs v${target.version} once they are approved.`;
}

/**
 * The request's reason when the update stopped at the stone for plugin
 * approvals. Honest about what holds: the stone is installed and serves,
 * the target is not, and one Update click after the approvals installs it.
 */
export function pluginHoldReason(hold: PluginApprovalHold, target: string): string {
  const n = hold.plugins.length;
  return `Caelo ${hold.stone} is installed and serves. The update stopped there on purpose, before ${target}: ${target} changes ${n === 1 ? "a shipped plugin" : `${n} shipped plugins`} (${pluginList(hold.plugins)}), and without your approval ${n === 1 ? "it" : "they"} would stop on the live site. Approve the plugin changes on Settings → Updates, then Update installs ${target}.`;
}

/**
 * Whether request `fromVersion` already moved the install to a stepping
 * stone: the install runs a newer release than the one the request was
 * made from, and still an older one than the target. Then a run that
 * continues the request judges the stop at the stone again
 * ({@link PathAssessmentInput.continuesAfterStone}).
 */
export function movedToStone(
  fromVersion: string | undefined,
  installed: string | null,
  target: string,
): boolean {
  if (fromVersion === undefined || installed === null) return false;
  try {
    return compareSemver(fromVersion, installed) < 0 && compareSemver(installed, target) < 0;
  } catch {
    // A request made from a build without a version (0.0.0-style or not
    // SemVer) names nothing to compare.
    return false;
  }
}
