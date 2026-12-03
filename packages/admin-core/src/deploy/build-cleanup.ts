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
