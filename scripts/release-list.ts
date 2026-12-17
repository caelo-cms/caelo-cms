#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Write and verify the release list in the public registry (#2021): the
 * stable releases with their publish dates, which an install's release
 * check reads when GitHub's API does not answer it (shared release-list.ts
 * says why). Driven by `release-list.yml`; see RELEASING.md ("Release list").
 *
 *   bun scripts/release-list.ts generate [--repo owner/name] [--out release-list.json]
 *       Asks GitHub for the releases (authenticated with GH_TOKEN, so the
 *       workflow is not held to the unauthenticated limit) and writes the
 *       stable ones, through the same function the release check reads
 *       GitHub's answer with. Pushing the file is the workflow's step (oras).
 *
 *   bun scripts/release-list.ts verify [--file release-list.json] \
 *     [--registry <host> --repository <path>] [--expect-version X.Y.Z]
 *       Reads the pushed list back the way an install does (anonymous,
 *       through the shared library) and compares it with the file. With
 *       --expect-version, the list must name that release: a list written
 *       before GitHub lists the release it was written for would hide it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import {
  fetchReleaseList,
  parseReleaseList,
  RELEASE_LIST_MAX,
  type ReleaseList,
  ReleaseListSchema,
  releaseListFromGitHub,
} from "../packages/shared/src/release-list.ts";

/** GitHub's page size limit; drafts and pre-releases take up places too. */
const GITHUB_PAGE_SIZE = 100;

/**
 * The list for GitHub's answer `json` (`GET /repos/<repo>/releases`).
 *
 * @throws Error when the answer names no stable release: an empty list
 *   pushed over a good one would hide every release from the installs
 *   that read it.
 */
export function buildReleaseList(json: unknown, now: Date): ReleaseList {
  const releases = releaseListFromGitHub(json);
  if (releases.length === 0) {
    throw new Error("GitHub's releases list names no stable release; nothing was written.");
  }
  return ReleaseListSchema.parse({
    listVersion: 1,
    generatedAt: now.toISOString(),
    releases,
  });
}

/**
 * Where two lists differ in what an install reads (everything but
 * `generatedAt`); empty when they agree.
 */
export function releaseListDifferences(expected: ReleaseList, actual: ReleaseList): string[] {
  const out: string[] = [];
  if (expected.generatedAt !== actual.generatedAt) {
    out.push(
      `generatedAt: wrote ${expected.generatedAt}, the registry serves ${actual.generatedAt}`,
    );
  }
  const max = Math.max(expected.releases.length, actual.releases.length);
  for (let i = 0; i < max; i++) {
    const want = JSON.stringify(expected.releases[i] ?? null);
    const got = JSON.stringify(actual.releases[i] ?? null);
    if (want !== got) out.push(`releases[${i}]: wrote ${want}, the registry serves ${got}`);
  }
  return out;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function generate(argv: readonly string[]): Promise<void> {
  const repo = flag(argv, "repo") ?? process.env.GITHUB_REPOSITORY ?? "caelo-cms/caelo-cms";
  const outPath = flag(argv, "out") ?? "release-list.json";
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error(
      "GH_TOKEN is required: without it GitHub holds this run to the unauthenticated limit the list exists to avoid.",
    );
  }
  const res = await fetch(
    `https://api.github.com/repos/${repo}/releases?per_page=${GITHUB_PAGE_SIZE}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (!res.ok) {
    throw new Error(`GitHub answered the releases list of ${repo} with HTTP ${res.status}.`);
  }
  const list = buildReleaseList(await res.json(), new Date());
  writeFileSync(outPath, `${JSON.stringify(list, null, 2)}\n`);
  console.log(
    `release list: ${list.releases.length} stable release(s) (at most ${RELEASE_LIST_MAX}), newest v${list.releases[0]?.version}`,
  );
}

async function verify(argv: readonly string[]): Promise<void> {
  const file = flag(argv, "file") ?? "release-list.json";
  const registry = flag(argv, "registry");
  const repository = flag(argv, "repository");
  const expectVersion = flag(argv, "expect-version");
  const written = parseReleaseList(new Uint8Array(readFileSync(file)));
  if (!written.ok) throw new Error(`${file}: ${written.message}`);
  const served = await fetchReleaseList({
    fetch: (url, init) => fetch(url, init),
    ...(registry ? { registry } : {}),
    ...(repository ? { repository } : {}),
  });
  if (!served.ok) throw new Error(`[${served.error.code}] ${served.error.message}`);
  const differences = releaseListDifferences(written.list, served.list);
  if (differences.length > 0) {
    throw new Error(
      `the registry does not serve the list that was written:\n${differences.join("\n")}`,
    );
  }
  if (expectVersion && !served.list.releases.some((r) => r.version === expectVersion)) {
    throw new Error(
      `the release list does not name v${expectVersion}. GitHub did not list that release when the list was written; run the release-list workflow again.`,
    );
  }
  console.log(
    `release list verified: the registry serves ${served.list.releases.length} release(s), newest v${served.list.releases[0]?.version}`,
  );
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "generate") await generate(rest);
    else if (cmd === "verify") await verify(rest);
    else {
      console.error("usage: bun scripts/release-list.ts <generate|verify> …");
      process.exit(2);
    }
  } catch (e) {
    console.error(`::error::${(e instanceof Error ? e.message : String(e)).replace(/\n/g, "%0A")}`);
    process.exit(1);
  }
}
