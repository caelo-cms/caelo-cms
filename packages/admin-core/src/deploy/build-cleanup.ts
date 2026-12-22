// SPDX-License-Identifier: MPL-2.0

/**
 * #1211 — no build stays in the admin container on a provider that
 * uploads builds.
 *
 * On Cloud Run (gcp / aws / azure) builds are written to
 * `/tmp/caelo-builds/<env>`, and `/tmp` there is memory: keeping the last
 * five builds per env (the generator's self-hosted retention) cost a flat
 * 0.5–1 GiB of a 2 GiB instance (#1209). A publisher that uploads the build
 * (`servesCurrentDir: false`) holds what it serves in the provider, so the
 * local copy is deleted as soon as the run is done with it: after the
 * upload and the parity fingerprint, or after the run failed. Self-hosted
 * serves `current/` from disk and rolls back from `builds/`, so it keeps
 * its retention.
 */

import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { StaticPublisher } from "./static-publisher.js";
import { STAGING_GATEWAY_URL_ENV } from "./verify-staged-serve.js";

/**
 * Where the generator writes run `runId`'s build (static-generator
 * generate.ts: `<repoRoot>/<outDir>/builds/<runId>`). Known before the
 * generator runs, so a run that fails mid-build still finds what it wrote.
 */
export function buildDirOf(repoRoot: string, outDir: string, runId: string): string {
  return join(resolve(repoRoot, outDir), "builds", runId);
}

/**
 * The generator's `retainBuilds` for `publisher`: 0 (prune nothing, the
 * admin deletes each build itself) when it uploads, otherwise the
 * generator's default.
 */
export function retainedBuildsFor(publisher: StaticPublisher): number | undefined {
  return publisher.servesCurrentDir ? undefined : 0;
}

/**
 * #1877 — whether the generator mirrors a build for `target` into
 * `<outDir>/current/`: only where a serving layer reads that directory.
 * Self-hosted production is served from it (Caddy). Self-hosted staging is
 * served by the staging gateway straight from the run's build directory
 * (#1330), so on an install with one (`CAELO_STAGING_GATEWAY_URL`) a Stage
 * writes its files once and mirrors nothing: at 3,620 pages the mirror was
 * 1.86 ms of the Stage's 17.6 ms per page. A development checkout without a
 * staging gateway serves staging from `current/` and keeps the mirror.
 */
export function mirrorsIntoCurrent(
  publisher: StaticPublisher,
  target: { readonly env: string },
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!publisher.servesCurrentDir) return false;
  return !(target.env === "staging" && Boolean(env[STAGING_GATEWAY_URL_ENV]));
}

/**
 * #1877 — why a build for `target` cannot run on `provider`, or null when it
 * can. Only the builds that were broken are refused:
 *
 *   - gcp: every build fills the staging slot staging does not serve, and
 *     nothing writes the live bucket but Publish live. A dev build
 *     overwrote a staging slot without the staging lease, and an Owner's
 *     production build was recorded as live without being released. Only a
 *     Stage builds.
 *   - gcp-firebase: an Owner's production build finalized a Hosting version
 *     that nothing released (only Publish live, a rollback and a plugin-data
 *     build release one), yet was recorded as live; the next plugin-data
 *     build then refused, the live channel serving another version. A dev
 *     build stays: it finalizes a version that is served nowhere and
 *     touches neither staging nor live.
 *
 * Self-hosted serves every target's own directory and builds them all.
 * Production builds on the cloud publishers: #1923.
 */
export function cloudBuildRefusal(
  provider: string | undefined,
  target: { readonly name: string; readonly env: string },
): string | null {
  if (target.env === "staging") return null;
  if (target.env === "production" && (provider === "gcp" || provider === "gcp-firebase")) {
    return `On this install a build goes live only by Publish live: Stage, then Publish live the staged build. A direct build of "${target.name}" would not be released.`;
  }
  if (provider === "gcp") {
    return `On this install nothing serves the ${target.env} target "${target.name}", and its build would overwrite the staging site, so it is not built. Stage instead; the staging site serves the build.`;
  }
  return null;
}

/**
 * #1877 review — why a Publish live into `to` cannot run on `provider`, or
 * null when it can. On gcp and gcp-firebase a Publish live writes the live
 * site whatever its destination: the GCS publisher copies into the live
 * bucket, the Firebase one releases on the live channel. Promoting staging
 * into the dev target put the live site under the dev target's robots.txt
 * (`Disallow: /`) and skipped the production-only gates. There, only
 * production is a destination. Self-hosted promotes into each target's own
 * directory.
 */
export function cloudPromoteRefusal(
  provider: string | undefined,
  to: { readonly name: string; readonly env: string },
): string | null {
  if (provider !== "gcp" && provider !== "gcp-firebase") return null;
  if (to.env === "production") return null;
  return `On this install Publish live goes to production only: promoting into the ${to.env} target "${to.name}" would replace the live site. Publish live from staging to production instead.`;
}

/**
 * #1271 — how a build for `publisher` carries its media and fonts: linked
 * into the build directory when the serving layer reads that directory
 * (self-hosted), referenced by stored digest otherwise — the uploading
 * publisher then delivers them from their stores, and not one media byte
 * lands in the container's `/tmp`.
 */
export function mediaDeliveryFor(publisher: StaticPublisher): "link" | "reference" {
  return publisher.servesCurrentDir ? "link" : "reference";
}

/**
 * Delete `buildDir` when `publisher` uploads builds; leave it otherwise.
 * A failure is logged, never thrown: the run's outcome does not depend on
 * a temp directory, and the container's `/tmp` dies with the instance.
 */
export async function removeUploadedBuild(
  publisher: StaticPublisher,
  buildDir: string,
): Promise<void> {
  if (publisher.servesCurrentDir) return;
  try {
    await rm(buildDir, { recursive: true, force: true });
  } catch (e) {
    console.error("[deploy] could not delete the uploaded build from the container", {
      buildDir,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
