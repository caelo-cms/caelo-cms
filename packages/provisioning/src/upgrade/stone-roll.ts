// SPDX-License-Identifier: MPL-2.0

/**
 * A stepping stone that keeps the services' configuration (#1993,
 * @caelo-cms/shared update-path.ts `keep-config`), as the converge job
 * installs it on the way to a release that needs a newer one than the
 * install runs:
 *
 *   1. plan the roll of the stone's images, every service keeping its env,
 *      secret files, volumes and resources (app-roll.ts `keepConfiguration`);
 *   2. verify the images' signatures (the manifest's digests, like
 *      upgrade.ts);
 *   3. back up the database — or keep the backup an interrupted run took;
 *   4. app-roll with the stone's admin image running its migrations, the
 *      deep health check, traffic back on any failure, the recorded digests.
 *
 * No converge: the stone's infrastructure contract is the one the services
 * were configured for, so the configuration its own roll would apply is the
 * one in place, and the target's contract (this code's) must not be
 * applied to the stone's images. The converge of the target follows in its
 * own step.
 */

import type { GcloudRunner, Sleep } from "../gcloud-retry.js";
import type { ImageDigests } from "../install-state.js";
import { SERVICE_IMAGE } from "../stack-contract.js";
import {
  type AppRollInstall,
  type AppRollPlan,
  executeAppRoll,
  planAppRoll,
  type ReleaseImage,
  type RollSlug,
} from "./app-roll.js";
import { backupFailureHelp, restoreCommand, takeSqlBackup } from "./backup.js";
import type { HealthProbe } from "./health.js";
import type { UpgradeReporter } from "./reporter.js";
import { type UpgradeCheckpoint, withPriorRevisions } from "./upgrade.js";

export interface StoneRollDeps {
  readonly run: GcloudRunner;
  readonly sleep?: Sleep;
  readonly reporter: UpgradeReporter;
  readonly verifyImages: (images: readonly { slug: string; digest: string }[]) => Promise<boolean>;
  readonly migrate: (
    imageRef: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly healthProbe: (
    plan: AppRollPlan,
  ) => Promise<
    | { readonly ok: true; readonly probe: HealthProbe }
    | { readonly ok: false; readonly error: string }
  >;
  readonly recordDigests: (digests: ImageDigests) => Promise<void>;
  readonly now?: () => Date;
  /** What an interrupted run of this same step already fixed. */
  readonly resume?: UpgradeCheckpoint;
  readonly onCheckpoint?: (checkpoint: UpgradeCheckpoint) => void;
}

/** How the stone's roll ended; `rolledBack`: every rolled service serves its prior revision again. */
export type StoneRollOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly rolledBack: boolean };

/** Install a `keep-config` stepping stone. See the file comment for the order. */
export async function rollStoneKeepingConfiguration(
  install: AppRollInstall,
  stone: {
    readonly version: string;
    readonly images: Readonly<Record<RollSlug, ReleaseImage>>;
    readonly migrationsContract: boolean;
  },
  deps: StoneRollDeps,
): Promise<StoneRollOutcome> {
  const r = deps.reporter;
  const failed = { ok: false as const, rolledBack: false };
  const sPre = r.step(`Planning ${stone.version}: its images, the services' configuration kept...`);
  const planned = await planAppRoll(install, stone.images, deps.run, {
    secretVolumes: true,
    keepConfiguration: true,
  });
  if (!planned.ok) {
    sPre.failed("Pre-flight failed. Nothing was changed.");
    r.error(planned.error);
    return failed;
  }
  const plan = withPriorRevisions(planned.plan, deps.resume, deps.onCheckpoint, r);
  sPre.done(`Pre-flight ok — ${plan.services.length} services planned`);

  // One check per release image (the staging gateway runs the gateway's).
  const images = [
    ...new Map(
      plan.services.map((s) => [
        `${SERVICE_IMAGE[s.slug]}@${s.digest}`,
        { slug: SERVICE_IMAGE[s.slug], digest: s.digest },
      ]),
    ).values(),
  ];
  if (!(await deps.verifyImages(images))) {
    r.error(`The images of ${stone.version} are not signed by Caelo's release workflow.`);
    return failed;
  }

  let backup: Awaited<ReturnType<typeof takeSqlBackup>>;
  if (deps.resume?.backup) {
    backup = { ok: true, backup: deps.resume.backup };
    r.info(
      `Continuing an interrupted update: keeping its pre-upgrade backup ${backup.backup.backupId}.`,
    );
  } else {
    const sBak = r.step("Taking a pre-upgrade Cloud SQL backup...");
    backup = await takeSqlBackup(
      deps.run,
      { projectId: install.projectId, env: install.env, credentials: install.credentials },
      `pre-upgrade to ${stone.version}`,
      deps.now,
    );
    if (!backup.ok) {
      sBak.failed(`Pre-upgrade backup failed: ${backup.error}`);
      r.warn(backupFailureHelp({ projectId: install.projectId }));
      return failed;
    }
    sBak.done(`Pre-upgrade backup ${backup.backup.backupId} of ${backup.backup.instance} taken`);
    deps.onCheckpoint?.({ backup: backup.backup });
  }

  const probe = await deps.healthProbe(plan);
  if (!probe.ok) {
    r.error(probe.error);
    r.warn("No migrations ran and no traffic moved.");
    return failed;
  }
  const rolled = await executeAppRoll(
    {
      plan,
      backup: backup.backup,
      targetVersion: stone.version,
      migrationsContract: stone.migrationsContract,
    },
    {},
    {
      run: deps.run,
      reporter: r,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      migrate: deps.migrate,
      health: probe.probe,
      recordDigests: deps.recordDigests,
    },
  );
  if (!rolled.ok) return { ok: false, rolledBack: rolled.rolledBack };
  r.success(`${stone.version} serves (admin, gateway and MCP-Auth-Proxy revisions).`);
  r.info(
    `Pre-upgrade backup: ${backup.backup.backupId} (restore: ${restoreCommand(backup.backup)})`,
  );
  return { ok: true };
}
