// SPDX-License-Identifier: MPL-2.0

/**
 * Release-contract constants that every signed release manifest carries
 * (epic #696). The infrastructure contract number itself lives in
 * infra-contract.ts (shared with the upgrade split's `needsConverge`);
 * this module says which files can change it and the min-from version. They tell an upgrader, without running any code from the
 * new release, whether the release can be installed as an app-roll or
 * needs the operator's own identity.
 *
 * The admin's upgrader job (Phase 2) only rolls images: it holds no IAM
 * write, no secret create, no resource create. Anything a release needs
 * beyond "new image digests + expand-only migrations" must therefore be
 * declared here, so the upgrader refuses it and the admin routes the
 * release to the converge job (#819; the provisioner's identity) instead
 * of half-applying it.
 */

/**
 * Oldest installed version a release can be applied to directly (the
 * manifest's `directFromVersion`). An install below it passes through a
 * stepping stone first: the newest earlier release that applies to it,
 * installed by this release's own update job in the same run, then this
 * release (upgrader-assess.ts `assessUpgradePath`, @caelo-cms/shared
 * update-path.ts). The Owner clicks Update once.
 *
 * Raise it when a release depends on a migration or runtime change that
 * an older install has not been through (the expand/contract rule only
 * guarantees N-1 → N).
 *
 * 0.12.25 (epic #1893 parts B + C): that release ships the Owner's
 * approval of a shipped plugin's new manifest before the install (#1894,
 * PR #1901). Parts B + C move every shipped plugin to manifest format 2,
 * so an install from an older release would stop every plugin whose
 * manifest changed on the live site after the update. It protects that
 * approval, not migrations: the contract migrations of v0.12.29 need no
 * earlier run, and there is none between v0.12.22 and v0.12.28. So an
 * update from below it installs the stone and stops there while the target
 * changes shipped plugins (upgrader-assess.ts `pluginApprovalHold`): the
 * stone's admin shows the changes for approval, and one more Update
 * installs the target with every plugin running.
 */
export const RELEASE_DIRECT_FROM_VERSION = "0.12.25";

/**
 * Oldest installed version whose update job takes a request for this
 * release at all (the manifest's `minFromVersion`).
 *
 * Every job's stage 1 judges this number, including the stage 1 of
 * releases that predate stepping stones and read it as "install directly
 * from here". Stage 1 only hands over to this release's own job, which
 * then installs the stepping stone, so the number has to stay at or below
 * every install the stepping-stone path reaches. The one older reader
 * that installs with its own code, the one-stage upgrader job of
 * v0.10.x–v0.11.x, cannot get there: an install whose upgrader job still
 * runs such an image was last converged at contract 22 or lower, and it
 * refuses every release that needs more ("changes the cloud setup"). Raising it towards
 * {@link RELEASE_DIRECT_FROM_VERSION} brings back the dead end of v0.12.29:
 * an older install's stage 1 refuses ("install v0.12.25 first") before
 * this release's code runs, and the Owner has no Update button for that
 * step. 0.10.0 is the first release with in-product updates.
 */
export const RELEASE_MIN_FROM_VERSION = "0.10.0";

/**
 * Repo-relative paths (a trailing `/` means "everything below") whose
 * changes can alter the infrastructure contract. Tests and READMEs under
 * them are ignored — see {@link isInfraContractPath}.
 */
export const INFRA_CONTRACT_PATHS: readonly string[] = [
  "packages/provisioning/stacks/",
  "packages/provisioning/src/stack-contract.ts",
  "packages/provisioning/src/stack-converge.ts",
  "packages/provisioning/src/runtime-secrets.ts",
  "packages/provisioning/src/operator-access.ts",
  "packages/provisioning/src/gcp-names.ts",
  // Upgrade-time mutators outside stack-converge: the converge half of the
  // upgrade (it decides which ensure* steps run), the MCP IAP service
  // account + bindings, the default firewall policy.
  "packages/provisioning/src/upgrade/converge.ts",
  "packages/provisioning/src/mcp-iap.ts",
  "packages/provisioning/src/default-firewall.ts",
  // #587 — the admin's URL-map redirects role and the URL map's shape.
  "packages/provisioning/src/url-map-redirects-access.ts",
  "packages/provisioning/src/gcp-url-map.ts",
  // The in-cloud upgrader job's service account, custom roles and bucket
  // grants (#799 added one without the checks noticing).
  "packages/provisioning/src/upgrader-setup.ts",
  // #875 — the quality-audit job, its service account, results bucket and
  // grants.
  "packages/provisioning/src/audit-job-setup.ts",
  // #1217 — the capture job, its service account, bucket and grants.
  "packages/provisioning/src/capture-job-setup.ts",
  // Epic #1872 — the render job, its service account, the pipeline bucket
  // and their grants, and the network its traffic is confined to.
  "packages/provisioning/src/render-job-setup.ts",
  "packages/provisioning/src/render-job-egress.ts",
  // #1140 — the scheduler tick: its service account, workflow, Cloud
  // Scheduler job and grants.
  "packages/provisioning/src/scheduler-setup.ts",
  // #819 — the converge job, its database login and the admin's grant on it.
  "packages/provisioning/src/converge-job-setup.ts",
  // #891 — the edge security headers the stacks attach, and the converge's
  // SVG backfill + CDN purge on `gcp`.
  "packages/provisioning/src/static-security-headers.ts",
  "packages/provisioning/src/static-svg-gcp.ts",
];

/**
 * Whether a changed repo-relative path can alter the infrastructure
 * contract.
 *
 * @param path - a path as `git diff --name-only` prints it.
 */
export function isInfraContractPath(path: string): boolean {
  if (/\.test\.ts$/.test(path) || /(^|\/)README\.md$/.test(path)) return false;
  return INFRA_CONTRACT_PATHS.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

/**
 * #1993 — repo-relative paths whose changes can alter what an app-roll
 * applies to the services besides their images: the env contract and its
 * planning, service accounts, secret files, volumes, resources, and the
 * connection budget with its inputs. The roll golden
 * (upgrade/__tests__/roll-config.golden.json) records what these produce
 * for fixed installs, and a changed golden must raise `ROLL_CONFIG_VERSION`
 * (@caelo-cms/shared roll-config.ts) in the same PR
 * (scripts/roll-config-check.ts). A change here with the golden unchanged
 * is a refactor: the check passes and says so, as a reminder to add an
 * install to the golden when the change only shows on one it does not
 * record. A test keeps this list complete against the imports of
 * {@link ROLL_WALK_ENTRIES} (release-manifest.test.ts,
 * {@link ROLL_IMPORTS_NOT_CONFIG}).
 *
 * The converge's hooks shape a converge-route roll too
 * (upgrade/converge.ts `afterMigrations` → app-roll.ts `adjustingEnv`):
 * `extraEnv` (the remote-MCP identity env, remote-mcp.ts
 * `resolveRemoteMcpIdentity` + stack-contract.ts `remoteMcpIdentityEnv`)
 * and `databaseHost` are in the golden's converge-route install and in the
 * walk. `leaveUntouched` is not: it only keeps a var as the services have
 * it when the converge step behind it failed on this install, so it sets
 * nothing a release could change.
 */
export const ROLL_CONFIG_PATHS: readonly string[] = [
  "packages/provisioning/src/upgrade/app-roll.ts",
  "packages/provisioning/src/upgrade/admin-image-jobs.ts",
  "packages/provisioning/src/upgrade/live-database.ts",
  "packages/provisioning/src/pool-budget-stack.ts",
  "packages/provisioning/src/database-memory.ts",
  "packages/provisioning/src/stack-contract.ts",
  "packages/provisioning/src/stack-converge.ts",
  "packages/provisioning/src/reporting-job-catalog.ts",
  "packages/provisioning/src/collection-stores.ts",
  "packages/provisioning/src/gcp-names.ts",
  "packages/provisioning/src/runtime-secrets.ts",
  "packages/provisioning/src/remote-mcp.ts",
  "packages/shared/src/pool-budget.ts",
  "packages/shared/src/pool-budget-fit.ts",
  "packages/shared/src/pool-budget-memory.ts",
  "packages/shared/src/database-tls.ts",
  "packages/shared/src/gateway-refresh.ts",
];

/**
 * #1993 — the code a roll's arguments come from: app-roll (every roll) and
 * the remote-MCP identity the converge route adds (see
 * {@link ROLL_CONFIG_PATHS}).
 */
export const ROLL_WALK_ENTRIES: readonly string[] = [
  "packages/provisioning/src/upgrade/app-roll.ts",
  "packages/provisioning/src/remote-mcp.ts",
];

/**
 * #1993 — modules {@link ROLL_WALK_ENTRIES} reach (runtime imports,
 * transitively) that do not decide what a roll applies to the services,
 * each with the reason. Every other module they reach must be in
 * {@link ROLL_CONFIG_PATHS}.
 */
export const ROLL_IMPORTS_NOT_CONFIG: Readonly<Record<string, string>> = {
  "packages/provisioning/src/gcloud.ts": "the gcloud shell-out wrapper: runs commands, sets none",
  "packages/provisioning/src/gcloud-retry.ts": "retries transient gcloud failures",
  "packages/provisioning/src/upgrade/gcp-lookup.ts":
    "read-only lookups of the live install and the traffic move that undoes a roll; app-roll.ts decides what to apply from them",
  "packages/provisioning/src/upgrade/backup.ts": "the backup taken before a roll",
  "packages/provisioning/src/upgrade/budget-refusal.ts":
    "the wording of a refused connection budget",
  "packages/provisioning/src/default-firewall.ts":
    "the converge's deletion of the default network's firewall rules (stack-converge.ts invariants), no service setting",
  "packages/provisioning/src/static-security-headers.ts":
    "the static site's edge headers (bucket and CDN), not a Cloud Run service",
  "packages/provisioning/src/static-svg-gcp.ts":
    "the converge's backfill of the static bucket's SVG objects",
  "packages/shared/src/static-security-headers.ts":
    "the header values for media and the static site, not a Cloud Run service",
  "packages/provisioning/src/self-command.ts": "command lines printed in hints",
  "packages/shared/src/provisioning-command.ts": "command lines printed in hints",
  "packages/shared/src/version.ts": "version comparison",
  "packages/provisioning/src/mcp-auth-proxy-setup.ts":
    "the converge's creation of the MCP-Auth-Proxy service (infrastructure contract), not what a roll applies",
  "packages/provisioning/src/remote-mcp-edge.ts":
    "the load balancer's remote-MCP routes (infrastructure contract)",
  "packages/provisioning/src/serverless-backend.ts":
    "the load balancer's serverless backends (infrastructure contract)",
  "packages/provisioning/src/staging-gateway-setup.ts":
    "the staging gateway's edge (infrastructure contract)",
  "packages/shared/src/redirect-emit-gcp.ts":
    "the URL map's redirect rules, not a Cloud Run service",
  "packages/shared/src/redirect-target.ts": "redirect target parsing for the URL map",
  "packages/shared/src/staging-old-route.ts": "the URL map's route for an old staging host",
};

/** Whether a changed repo-relative path can alter what a roll applies (see {@link ROLL_CONFIG_PATHS}). */
export function isRollConfigPath(path: string): boolean {
  if (/\.test\.ts$/.test(path)) return false;
  return ROLL_CONFIG_PATHS.includes(path);
}
