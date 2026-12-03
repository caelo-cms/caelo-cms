// SPDX-License-Identifier: MPL-2.0

/**
 * #1910 — releases withdrawn from automatic installs.
 *
 * The auto-update scheduler installs the newest release whose soak period
 * is over, which can be an older one than the newest. A release that turned
 * out broken and was fixed by a later one would then still install
 * automatically after its own soak. A maintainer withdraws it by adding it
 * to `release-withdrawn.json` (a reviewed PR); the next release signs the
 * whole list into its manifest (`withdrawn`), and every install's scheduler
 * reads it from the newest release. Installing a withdrawn release by hand
 * stays possible. See RELEASING.md ("Withdrawing a release").
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { updateKind } from "../packages/shared/src/platform-updates.ts";
import {
  RELEASE_WITHDRAWN_MAX,
  type ReleaseWithdrawal,
  ReleaseWithdrawalSchema,
} from "../packages/shared/src/release-manifest.ts";

/** Repo-relative path of the withdrawal list. */
export const RELEASE_WITHDRAWN_PATH = "release-withdrawn.json";

const WithdrawnFileSchema = z.array(ReleaseWithdrawalSchema).max(RELEASE_WITHDRAWN_MAX);

/** Schema-check the text of a `release-withdrawn.json`. */
export function parseWithdrawn(raw: string): ReleaseWithdrawal[] {
  return WithdrawnFileSchema.parse(JSON.parse(raw));
}

/**
 * Read and schema-check `release-withdrawn.json`.
 *
 * @throws Error when the file is missing or does not parse (a broken repo, not input).
 */
export function readWithdrawn(repoRoot: string): ReleaseWithdrawal[] {
  return parseWithdrawn(readFileSync(resolve(repoRoot, RELEASE_WITHDRAWN_PATH), "utf8"));
}

/**
 * The release-cut rules for the list: each entry names a stable release
 * older than the one being cut (a release cannot withdraw itself or one
 * that does not exist yet), once; and every release the previous release
 * withdrew stays withdrawn. Dropping an entry would let the next manifest
 * make a known-broken release install automatically again, unnoticed.
 *
 * @param previous the list at the previous stable tag; null when that tag
 *   predates the file.
 * @returns one error sentence per broken entry; empty when the list is fine.
 */
export function checkWithdrawn(
  list: readonly ReleaseWithdrawal[],
  version: string,
  previous: readonly ReleaseWithdrawal[] | null = null,
): string[] {
  const errors: string[] = [];
  const listed = new Set(list.map((w) => w.version));
  for (const w of previous ?? []) {
    if (!listed.has(w.version)) {
      errors.push(
        `${RELEASE_WITHDRAWN_PATH} no longer names v${w.version}, which the previous release withdrew; the list only grows (a removed entry would make that release install automatically again).`,
      );
    }
  }
  const seen = new Set<string>();
  for (const w of list) {
    if (seen.has(w.version)) {
      errors.push(`${RELEASE_WITHDRAWN_PATH} names v${w.version} twice.`);
    }
    seen.add(w.version);
    if (w.version.includes("-")) {
      errors.push(
        `${RELEASE_WITHDRAWN_PATH} names the pre-release v${w.version}; pre-releases never install automatically, so there is nothing to withdraw.`,
      );
    } else if (updateKind(w.version, version) === null) {
      errors.push(
        `${RELEASE_WITHDRAWN_PATH} names v${w.version}, which is not older than this release (v${version}); a release can only withdraw earlier ones.`,
      );
    }
  }
  return errors;
}
