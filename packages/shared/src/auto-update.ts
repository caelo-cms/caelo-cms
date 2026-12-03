// SPDX-License-Identifier: MPL-2.0

/**
 * The automatic-update decision (epic #696 Phase 5): given the Owner's
 * policy, the installed and the newest release, and what the release's
 * manifest says about it, what the scheduler inside the admin does now.
 *
 * Pure and table-tested (auto-update.test.ts). The scheduler
 * (admin-core platform-updates/scheduler.ts) gathers the inputs, this
 * decides, the `platform_updates.scheduler_tick` op records the decision,
 * queues the install and the Owner's emails.
 *
 * The scheduler is not the trust boundary. It reads the manifest without
 * checking its signature (the admin image ships no cosign), so it only
 * decides *when to ask*. The upgrader job verifies the signed manifest
 * and refuses an automatic request the policy, the infrastructure contract
 * or destructive migrations forbid (provisioning upgrader-assess.ts),
 * including one queued as a security fix for a release whose signed
 * manifest names no advisory — so a forged "security" flag cannot shorten
 * the soak period.
 *
 * Rules, in order (maintainer decisions on #696):
 *   1. nothing newer → none (there is no "notices off": security
 *      releases are always announced, #862);
 *   2. off the stable channel, or the policy only notifies → notify;
 *   3. major → notify (never automatic before 1.0);
 *   4. release information unreadable → blocked (fails loudly, no guess);
 *   5. changes the cloud setup (#819): with no converge job on this
 *      install → needs_cloud_shell (the terminal path); with one but
 *      `autoConverge` off → manual (the Owner installs it from Settings →
 *      Updates); with `autoConverge` on → on through the rules below, and
 *      an install it decides goes to the converge job (`route: converge`);
 *   6. destructive database changes → manual (never automatic);
 *   7. the kind is not switched on (security / patch / minor) → notify;
 *   8. no upgrader on this install → blocked;
 *   9. paused by the Owner or after a failure → wait;
 *  10. the release's shipped-plugin changes (#1894): not read yet → wait
 *      for the release check; one that cannot be approved ahead → notify
 *      (the Owner installs and approves afterwards); one not approved yet →
 *      wait for the Owner's approval on Settings → Updates. Installed
 *      unapproved, the plugin would stop on the live site;
 *  11. soak period not over (security releases: their own, shorter one) → wait;
 *  12. outside the maintenance window → wait until it opens;
 *  13. otherwise → install.
 *
 * The rules decide about one release. Which release (#1910): every stable
 * release newer than the installed one is a candidate (newest first, at
 * most {@link AUTO_UPDATE_MAX_CANDIDATES}), so a new release does not push
 * back an update whose soak period is over:
 *   - the releases the newest one's manifest withdraws are left out, and
 *     so are the release the Owner skipped ("Skip this time" in Settings →
 *     Updates, #868) and every older one: a newer release installs
 *     automatically again, the skipped one stays installable by hand;
 *   - an automatic install of a candidate under way wins;
 *   - then the newest candidate the rules install now;
 *   - then the wait that ends first (a tie goes to the newer release);
 *   - then the newest wait without an end (paused, plugin approval);
 *   - otherwise the newest release's decision, as before #1910.
 * When the newest release's manifest cannot be read, nothing older is
 * chosen either: its withdrawals are unknown.
 * A candidate other than the newest one whose shipped-plugin changes wait
 * for the Owner's approval is not chosen: Settings → Updates offers the
 * approvals of the newest release only (#1894).
 * An earlier automatic attempt at a release is not repeated: one under
 * way is waited for, one that ended leaves the release to the Owner.
 */

import {
  inMaintenanceWindow,
  type PlatformUpdateRoute,
  type StoredUpdatePolicy,
  type UpdateKind,
  updateKind,
} from "./platform-updates.js";

/** Why the scheduler queued an automatic install (`platform_update_requests.auto_basis`). */
export const AUTO_UPDATE_BASES = ["security", "patch", "minor"] as const;
export type AutoUpdateBasis = (typeof AUTO_UPDATE_BASES)[number];

/** What the scheduler last did (`platform_update_scheduler.last_action`). */
export const AUTO_UPDATE_ACTIONS = [
  "none",
  "notify",
  "wait",
  "install",
  "manual",
  "needs_cloud_shell",
  "blocked",
] as const;
export type AutoUpdateAction = (typeof AUTO_UPDATE_ACTIONS)[number];

/** The Owner's update emails (`platform_update_notifications.kind`). */
export const UPDATE_NOTIFICATION_KINDS = [
  "available",
  "scheduled",
  "installed",
  "failed",
  "needs_cloud_shell",
] as const;
export type UpdateNotificationKind = (typeof UPDATE_NOTIFICATION_KINDS)[number];

/**
 * Whether a release counts as a security fix: the signed manifest says so
 * AND names at least one published GitHub Security Advisory (#696 decision
 * 2). The release workflow refuses `security: true` without one; this is
 * the second line.
 */
export function isSecurityRelease(manifest: {
  readonly security: boolean;
  readonly advisories: readonly string[];
}): boolean {
  return manifest.security && manifest.advisories.length > 0;
}

/** What the scheduler knows about the newest release from its manifest. */
export interface ReleaseFacts {
  /** {@link isSecurityRelease} of the manifest. */
  readonly security: boolean;
  readonly advisories: readonly string[];
  /** The release, or one it skips, carries destructive (contract) migrations. */
  readonly contractMigrations: boolean;
  /**
   * The release raises the infrastructure contract over the installed one.
   * null: not known here (the installed release has no manifest, or the
   * install has no separate cloud setup) — the upgrader checks it against
   * the install's own state before it changes anything.
   */
  readonly infraChange: boolean | null;
  /**
   * #1910 — the earlier releases this release withdraws from automatic
   * installs (its manifest's `withdrawn`). Only the newest release's list
   * counts; it is cumulative.
   */
  readonly withdrawn: readonly string[];
}

/** #1910 — at most this many releases newer than the installed one are weighed, newest first. */
export const AUTO_UPDATE_MAX_CANDIDATES = 10;

/** A release as the release check lists it: its version and when it was published. */
export interface PublishedRelease {
  readonly version: string;
  readonly publishedAt: string | null;
}

/**
 * #1910 — the releases {@link decideAutoUpdate} weighs: the stable releases
 * newer than `installedVersion` and not newer than `latest`, newest first,
 * `latest` always first while it is newer, at most
 * {@link AUTO_UPDATE_MAX_CANDIDATES}. `recent` null (a release check from
 * before #1910) leaves `latest` alone. The scheduler reads the manifests of
 * exactly these, and the tick op decides about exactly these; both call
 * this, so they cannot disagree about the list.
 */
export function autoUpdateCandidates(
  latest: PublishedRelease | null,
  recent: readonly PublishedRelease[] | null,
  installedVersion: string,
): PublishedRelease[] {
  if (latest === null || updateKind(installedVersion, latest.version) === null) return [];
  const older = (recent ?? []).filter(
    (r) =>
      isStable(r.version) &&
      updateKind(installedVersion, r.version) !== null &&
      updateKind(r.version, latest.version) !== null,
  );
  const unique = new Map(older.map((r) => [r.version, r]));
  const sorted = [...unique.values()].sort((a, b) =>
    updateKind(a.version, b.version) !== null ? 1 : -1,
  );
  return [latest, ...sorted].slice(0, AUTO_UPDATE_MAX_CANDIDATES);
}

/** #1910 — one release the scheduler may install. */
export interface AutoUpdateCandidate {
  readonly version: string;
  /** When it was published (its soak period counts from here); null: not known. */
  readonly publishedAt: string | null;
  /** The release's facts from its manifest, or why they could not be read. */
  readonly facts: ReleaseFacts | { readonly unavailable: string };
  /** #1894 — what the release changes of the shipped plugins this install runs. */
  readonly pluginChanges: AutoUpdatePluginChanges;
  /**
   * The status of an earlier automatic install of this release
   * (`platform_update_requests.status`), or null when there was none.
   */
  readonly priorAttempt: string | null;
}

/** Everything {@link decideAutoUpdate} looks at. */
export interface AutoUpdateInput {
  readonly policy: StoredUpdatePolicy;
  readonly installedVersion: string;
  /** The newest release the release check found, or null (none found, or its last attempt failed). */
  readonly latestVersion: string | null;
  /**
   * The stable releases newer than the installed one, newest first, the
   * first being `latestVersion` (admin-core `autoUpdateCandidateVersions`).
   */
  readonly candidates: readonly AutoUpdateCandidate[];
  /** This install has an upgrader the admin can hand a request to. */
  readonly upgraderAvailable: boolean;
  /**
   * This install has a converge job the admin can start (#819): releases
   * that change the cloud setup can install from Caelo at all.
   */
  readonly convergeAvailable: boolean;
  /** Why it has none right now, in plain words (null: none set up at all). */
  readonly upgraderProblem?: string | null;
  /**
   * The release whose automatic install the Owner skipped
   * (`platform_update_scheduler.skipped_version`, #868); null when none.
   */
  readonly skippedVersion: string | null;
  readonly now: Date;
}

/**
 * #1894 — a release's changes to the shipped plugins this install runs, as
 * the scheduler weighs them (admin-core `pluginChangesForCandidate`).
 */
export interface AutoUpdatePluginChanges {
  /**
   * The release check has read them from the release's manifest. A release
   * newer than one that runs this code always names its plugins, so false
   * means "not read yet" (or unreadable), never "changes none".
   */
  readonly known: boolean;
  /** Changed plugins the Owner has not approved ahead yet. */
  readonly awaitingApproval: readonly string[];
  /** Changed plugins whose release entry cannot be approved ahead (it does not match its digest). */
  readonly unapprovable: readonly string[];
}

/** What the scheduler does with the newest release now. */
export type AutoUpdateDecision =
  | { readonly action: "none"; readonly reason: string }
  | {
      readonly action: "notify" | "manual" | "needs_cloud_shell" | "blocked";
      readonly version: string;
      readonly kind: UpdateKind;
      readonly reason: string;
    }
  | {
      readonly action: "wait";
      readonly version: string;
      readonly kind: UpdateKind;
      readonly basis: AutoUpdateBasis;
      /** Which job installs it once the wait is over. */
      readonly route: PlatformUpdateRoute;
      readonly reason: string;
      /** When it becomes installable; null = until the Owner resumes. */
      readonly until: Date | null;
      /** Waiting because automatic installs are paused (not soak/window). */
      readonly paused: boolean;
      /** #1894 — waiting for the Owner to approve the release's plugin changes. */
      readonly pluginApproval: boolean;
    }
  | {
      readonly action: "install";
      readonly version: string;
      readonly kind: UpdateKind;
      readonly basis: AutoUpdateBasis;
      /** Which job installs it: the upgrader, or the converge job (#819). */
      readonly route: PlatformUpdateRoute;
      readonly reason: string;
    };

/** Whether automatic installs are paused at `now` (an Owner pause may have ended). */
export function isPausedAt(
  policy: Pick<StoredUpdatePolicy, "paused" | "pausedUntil">,
  now: Date,
): boolean {
  if (!policy.paused) return false;
  return policy.pausedUntil === null || new Date(policy.pausedUntil).getTime() > now.getTime();
}

/**
 * The first minute at or after `from` inside the maintenance window, or
 * null when it does not open within two days (cannot happen for a valid
 * window; null keeps the caller honest instead of guessing).
 */
export function nextWindowOpening(
  policy: Pick<StoredUpdatePolicy, "windowStart" | "windowEnd" | "windowTimezone">,
  from: Date,
): Date | null {
  const start = new Date(Math.ceil(from.getTime() / 60_000) * 60_000);
  for (let m = 0; m <= 2 * 24 * 60; m++) {
    const at = new Date(start.getTime() + m * 60_000);
    if (inMaintenanceWindow(policy, at)) return at;
  }
  return null;
}

const KIND_WORDS: Record<UpdateKind, string> = {
  major: "major release",
  minor: "minor release",
  patch: "patch release",
};

const BASIS_WORDS: Record<AutoUpdateBasis, string> = {
  security: "security fix",
  patch: "patch release",
  minor: "minor release",
};

/** `v0.11.0` channel by its pre-release tag (`0.11.0-rc.1` → rc). */
function isStable(version: string): boolean {
  return !version.includes("-");
}

const hours = (n: number) => `${n} hour${n === 1 ? "" : "s"}`;

/**
 * The scheduler's sentence for a release whose automatic install the Owner
 * skipped (#868); the skip op writes the same one right away.
 */
export function skippedInstallReason(version: string): string {
  return `The Owner skipped the automatic install of v${version}. It stays available in Settings → Updates; the next newer release installs automatically again.`;
}

/** Decide what the scheduler does now. See the file comment for the rules. */
export function decideAutoUpdate(input: AutoUpdateInput): AutoUpdateDecision {
  if (input.latestVersion === null) {
    return { action: "none", reason: "The release check has not found a Caelo release yet." };
  }
  const latestKind = updateKind(input.installedVersion, input.latestVersion);
  if (latestKind === null) {
    return { action: "none", reason: `v${input.installedVersion} is the newest release.` };
  }
  const newest = input.candidates[0];
  if (newest === undefined || newest.version !== input.latestVersion) {
    // The scheduler always passes the newest release first; anything else
    // is a bug in gathering the inputs, never a reason to pick another one.
    return {
      action: "blocked",
      version: input.latestVersion,
      kind: latestKind,
      reason: `The release information of v${input.latestVersion} has not been read for this decision, so nothing installs automatically now. The next check tries again; the Owner can install it from Settings → Updates.`,
    };
  }
  // The newest manifest names the withdrawn releases: unread, no older
  // release may be chosen, so the decision is the newest one's alone.
  if ("unavailable" in newest.facts) return withPriorAttempt(decideByRules(input, newest), newest);

  const withdrawn = new Set(newest.facts.withdrawn.filter((v) => v !== newest.version));
  const skipped = input.skippedVersion;
  const eligible = input.candidates.filter(
    (c) =>
      !withdrawn.has(c.version) &&
      updateKind(input.installedVersion, c.version) !== null &&
      (skipped === null || updateKind(skipped, c.version) !== null),
  );
  // Everything left is the skipped release or older: it is offered, not
  // installed or scheduled (#868).
  if (eligible[0]?.version !== newest.version) {
    const decision = decideByRules(input, newest);
    if (decision.action === "install" || decision.action === "wait") {
      return {
        action: "notify",
        version: decision.version,
        kind: decision.kind,
        reason: skippedInstallReason(decision.version),
      };
    }
    return decision;
  }

  const decided = eligible.map((c, i) => {
    const d = withPriorAttempt(decideByRules(input, c), c);
    return { c, d: i === 0 ? d : olderCandidate(d) };
  });
  const underWay = decided.find((x) => isUnderWay(x.c.priorAttempt));
  if (underWay) return underWay.d;
  const install = decided.find((x) => x.d.action === "install");
  if (install) return install.d;
  const waits = decided.flatMap((x) => (x.d.action === "wait" ? [x.d] : []));
  const timed = waits
    .filter((d) => d.until !== null)
    .reduce<(typeof waits)[number] | null>(
      (best, d) =>
        best === null || (d.until as Date).getTime() < (best.until as Date).getTime() ? d : best,
      null,
    );
  if (timed) return timed;
  const open = waits[0];
  if (open) return open;
  return (decided[0] as (typeof decided)[number]).d;
}

/** An automatic install of the release is pending or running. */
function isUnderWay(status: string | null): boolean {
  return status === "pending" || status === "running";
}

/**
 * One automatic attempt per release: a running one is not doubled, and a
 * failed, refused or cancelled one is not repeated on its own.
 */
function withPriorAttempt(
  decision: AutoUpdateDecision,
  candidate: AutoUpdateCandidate,
): AutoUpdateDecision {
  const status = candidate.priorAttempt;
  if (status === null || (decision.action !== "install" && decision.action !== "wait")) {
    return decision;
  }
  if (isUnderWay(status)) {
    return {
      ...decision,
      action: "wait",
      basis: decision.basis,
      route: decision.route,
      until: null,
      paused: false,
      pluginApproval: false,
      reason: `The automatic install of v${decision.version} is under way.`,
    };
  }
  return {
    action: "notify",
    version: decision.version,
    kind: decision.kind,
    reason: `The automatic install of v${decision.version} was already tried (${status.replace("_", " ")}); it is not retried automatically. Install it from Settings → Updates.`,
  };
}

/**
 * A release older than the newest one waiting for plugin approvals waits
 * for something the Owner cannot give: Settings → Updates offers the
 * newest release's approvals only (#1894).
 */
function olderCandidate(decision: AutoUpdateDecision): AutoUpdateDecision {
  if (decision.action !== "wait" || !decision.pluginApproval) return decision;
  return {
    action: "notify",
    version: decision.version,
    kind: decision.kind,
    reason: `v${decision.version} changes shipped plugins whose changes can only be approved for the newest release, so it does not install automatically.`,
  };
}

/** The numbered rules of the file comment, for one release. */
function decideByRules(input: AutoUpdateInput, release: AutoUpdateCandidate): AutoUpdateDecision {
  const { policy, now } = input;
  const kind = updateKind(input.installedVersion, release.version);
  if (kind === null) {
    return { action: "none", reason: `v${input.installedVersion} is the newest release.` };
  }
  const v = release.version;
  const base = { version: v, kind } as const;
  if (!isStable(v)) {
    return {
      action: "notify",
      ...base,
      reason: `v${v} is a pre-release; only stable releases install automatically.`,
    };
  }
  if (policy.mode === "notify") {
    return {
      action: "notify",
      ...base,
      reason: `v${v} is available. The update policy only notifies; the Owner installs it.`,
    };
  }
  if (kind === "major") {
    return {
      action: "notify",
      ...base,
      reason: `v${v} is a major release; major releases never install automatically before Caelo 1.0.`,
    };
  }
  if ("unavailable" in release.facts) {
    return {
      action: "blocked",
      ...base,
      reason: `The release information of v${v} could not be read (${release.facts.unavailable}), so it is not installed automatically. The next check tries again; the Owner can install it from Settings → Updates.`,
    };
  }
  const facts = release.facts;
  const converge = facts.infraChange === true;
  if (converge && !input.convergeAvailable) {
    return {
      action: "needs_cloud_shell",
      ...base,
      reason: `v${v} changes this install's cloud setup, and this install has no converge job to do that from Caelo. The Owner installs it once with their own account in Cloud Shell or from the computer they installed from.`,
    };
  }
  if (converge && !policy.autoConverge) {
    return {
      action: "manual",
      ...base,
      reason: `v${v} changes this install's cloud setup. The update policy does not install those automatically; the Owner installs it from Settings → Updates.`,
    };
  }
  const route: PlatformUpdateRoute = converge ? "converge" : "app_roll";
  if (facts.contractMigrations) {
    return {
      action: "manual",
      ...base,
      reason: `v${v} makes database changes the previous release cannot run on, so it never installs automatically. The Owner installs it from Settings → Updates.`,
    };
  }
  const basis: AutoUpdateBasis | null =
    facts.security && policy.autoSecurity
      ? "security"
      : kind === "patch" && policy.autoPatch
        ? "patch"
        : kind === "minor" && policy.autoMinor
          ? "minor"
          : null;
  if (basis === null) {
    const what = facts.security ? `security fix (${KIND_WORDS[kind]})` : KIND_WORDS[kind];
    return {
      action: "notify",
      ...base,
      reason: `v${v} is a ${what}; the update policy does not install those automatically. The Owner installs it.`,
    };
  }
  // A converge-route install needs the converge job (checked above), not the upgrader.
  if (!converge && !input.upgraderAvailable) {
    return {
      action: "blocked",
      ...base,
      reason: input.upgraderProblem
        ? `v${v} could install automatically, but the upgrader cannot take it now: ${input.upgraderProblem}`
        : `v${v} could install automatically, but this install has no upgrader the admin can start. Run the upgrade command from Settings → Updates once; it sets the upgrader up.`,
    };
  }
  const auto = { ...base, basis, route } as const;
  if (isPausedAt(policy, now)) {
    const until = policy.pausedUntil === null ? null : new Date(policy.pausedUntil);
    const who = policy.pausedByOwner ? "by the Owner" : "after a failed automatic install";
    return {
      action: "wait",
      ...auto,
      until,
      paused: true,
      pluginApproval: false,
      reason: `Automatic installs are paused ${who}${until ? ` until ${until.toISOString()}` : " until the Owner resumes them"}${policy.pausedReason ? ` (${policy.pausedReason})` : ""}.`,
    };
  }
  const plugins = release.pluginChanges;
  if (!plugins.known) {
    return {
      action: "wait",
      ...auto,
      until: null,
      paused: false,
      pluginApproval: false,
      reason: `v${v} installs automatically once Caelo has read which of the site's plugins it changes from its release manifest; the scheduler reads it again on its next run.`,
    };
  }
  if (plugins.unapprovable.length > 0) {
    const one = plugins.unapprovable.length === 1;
    return {
      action: "notify",
      ...base,
      reason: `v${v} changes the plugin${one ? "" : "s"} ${plugins.unapprovable.join(", ")}, and its description of ${one ? "it" : "them"} cannot be approved ahead, so it does not install automatically. The Owner installs it from Settings → Updates and approves ${one ? "the plugin" : "the plugins"} afterwards.`,
    };
  }
  if (plugins.awaitingApproval.length > 0) {
    const one = plugins.awaitingApproval.length === 1;
    return {
      action: "wait",
      ...auto,
      until: null,
      paused: false,
      pluginApproval: true,
      reason: `v${v} changes what the plugin${one ? "" : "s"} ${plugins.awaitingApproval.join(", ")} may do. It installs automatically once the Owner has approved those changes on Settings → Updates; installed without that approval, ${one ? "the plugin" : "these plugins"} would stop on the live site until approved.`,
    };
  }
  if (release.publishedAt === null) {
    return {
      action: "blocked",
      ...base,
      reason: `The publish date of v${v} is not known, so its soak period cannot be counted. The next release check fills it in.`,
    };
  }
  const soak = basis === "security" ? policy.securitySoakHours : policy.soakHours;
  const ready = new Date(new Date(release.publishedAt).getTime() + soak * 3_600_000);
  if (ready.getTime() > now.getTime()) {
    const opening = inMaintenanceWindow(policy, ready) ? ready : nextWindowOpening(policy, ready);
    return {
      action: "wait",
      ...auto,
      until: opening,
      paused: false,
      pluginApproval: false,
      reason: `v${v} (${BASIS_WORDS[basis]}) installs automatically once it has been out for ${hours(soak)}${opening && opening.getTime() !== ready.getTime() ? " and the maintenance window is open" : ""}.`,
    };
  }
  if (!inMaintenanceWindow(policy, now)) {
    return {
      action: "wait",
      ...auto,
      until: nextWindowOpening(policy, now),
      paused: false,
      pluginApproval: false,
      reason: `v${v} (${BASIS_WORDS[basis]}) installs automatically when the maintenance window opens (${policy.windowStart}–${policy.windowEnd} ${policy.windowTimezone}).`,
    };
  }
  return {
    action: "install",
    ...auto,
    reason: `v${v} (${BASIS_WORDS[basis]}) installs automatically: the update policy allows it, its ${hours(soak)} soak period is over${policy.windowStart ? " and the maintenance window is open" : ""}.`,
  };
}
