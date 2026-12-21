// SPDX-License-Identifier: MPL-2.0

/**
 * The release list's writer (#2021): what `scripts/release-list.ts` builds
 * from GitHub's releases, and the wiring that would hide releases from
 * installs if it drifted:
 *
 *   L1 An answer without a stable release writes nothing (an empty list
 *      pushed over a good one would hide every release).
 *   L2 The workflow pushes the artifact the admin reads: the tag, artifact
 *      type and layer type of packages/shared/src/release-list.ts, into the
 *      repository the admin's default names.
 *   L3 The pushed list is read back through the shared library, and after a
 *      stable release it must name that release.
 *   L4 release.yml writes the list only after the GitHub Release exists, and
 *      no job waits for it.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as yaml from "js-yaml";
import {
  RELEASE_LIST_ARTIFACT_TYPE,
  RELEASE_LIST_MEDIA_TYPE,
  RELEASE_LIST_REPOSITORY,
  RELEASE_LIST_TAG,
  type ReleaseList,
} from "../packages/shared/src/release-list.ts";
import {
  RELEASE_MANIFEST_REGISTRY,
  RELEASE_MANIFEST_REPOSITORY,
} from "../packages/shared/src/release-manifest.ts";
import { buildReleaseList, releaseListDifferences } from "./release-list.ts";

const ROOT = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
}
interface Job {
  readonly needs?: string | readonly string[];
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly jobs: Record<string, Job>;
}

const NOW = new Date("2026-12-16T12:05:00.000Z");

describe("buildReleaseList", () => {
  it("writes GitHub's stable releases, newest first, with the time it was written", () => {
    const list = buildReleaseList(
      [
        { tag_name: "v0.12.37-rc.1", prerelease: true, published_at: "2026-12-16T09:00:00Z" },
        {
          tag_name: "v0.12.35",
          html_url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.35",
          body: "### Features",
          published_at: "2026-12-15T16:24:58Z",
        },
        {
          tag_name: "v0.12.36",
          html_url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.36",
          body: "### Fixes",
          published_at: "2026-12-16T12:00:00Z",
        },
      ],
      NOW,
    );
    expect(list).toEqual({
      listVersion: 1,
      generatedAt: "2026-12-16T12:05:00.000Z",
      releases: [
        {
          version: "0.12.36",
          publishedAt: "2026-12-16T12:00:00Z",
          url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.36",
          notes: "### Fixes",
        },
        {
          version: "0.12.35",
          publishedAt: "2026-12-15T16:24:58Z",
          url: "https://github.com/caelo-cms/caelo-cms/releases/tag/v0.12.35",
          notes: null,
        },
      ],
    });
  });

  it("L1: writes nothing when GitHub names no stable release", () => {
    expect(() => buildReleaseList([{ tag_name: "v1.0.0-rc.1", prerelease: true }], NOW)).toThrow(
      "names no stable release",
    );
    expect(() => buildReleaseList({ message: "Not Found" }, NOW)).toThrow(
      "names no stable release",
    );
  });
});

describe("releaseListDifferences", () => {
  const list: ReleaseList = buildReleaseList(
    [
      { tag_name: "v0.12.36", published_at: "2026-12-16T12:00:00Z" },
      { tag_name: "v0.12.35", published_at: "2026-12-15T16:24:58Z" },
    ],
    NOW,
  );

  it("finds none between a list and itself", () => {
    expect(releaseListDifferences(list, structuredClone(list))).toEqual([]);
  });

  it("names a list another run wrote, a release that is missing and one that differs", () => {
    const older = { ...list, generatedAt: "2026-12-16T11:00:00.000Z" };
    expect(releaseListDifferences(list, older)).toEqual([
      "generatedAt: wrote 2026-12-16T12:05:00.000Z, the registry serves 2026-12-16T11:00:00.000Z",
    ]);
    const shorter = { ...list, releases: list.releases.slice(1) };
    const differences = releaseListDifferences(list, shorter);
    expect(differences).toHaveLength(2);
    expect(differences[0]).toContain('releases[0]: wrote {"version":"0.12.36"');
    expect(differences[1]).toContain("the registry serves null");
  });
});

describe("release-list.yml", () => {
  const wf = yaml.load(read(".github/workflows/release-list.yml")) as Workflow;
  const steps = wf.jobs.publish?.steps ?? [];
  const push = steps.find((s) => s.run?.includes("oras push"));

  it("L2: pushes the artifact the admin reads", () => {
    expect(push?.run).toContain(`/release-list:${RELEASE_LIST_TAG}"`);
    expect(push?.run).toContain(`--artifact-type ${RELEASE_LIST_ARTIFACT_TYPE}`);
    expect(push?.run).toContain(`release-list.json:${RELEASE_LIST_MEDIA_TYPE}`);
    // The workflow's default registry and repository are the admin's.
    const region = /\|\| '([^']+)'/.exec(push?.env?.AR_REGION ?? "")?.[1];
    const project = /\|\| '([^']+)'/.exec(push?.env?.AR_PROJECT ?? "")?.[1];
    const repo = /\|\| '([^']+)'/.exec(push?.env?.AR_REPO ?? "")?.[1];
    expect(`${region}-docker.pkg.dev`).toBe(RELEASE_MANIFEST_REGISTRY);
    expect(`${project}/${repo}/release-list`).toBe(RELEASE_LIST_REPOSITORY);
    // Next to the manifests: one repository, one read grant, one cleanup policy.
    expect(RELEASE_LIST_REPOSITORY.replace(/\/release-list$/, "/release-manifest")).toBe(
      RELEASE_MANIFEST_REPOSITORY,
    );
  });

  it("L3: reads the pushed list back, and a stable release must be in it", () => {
    const run = push?.run ?? "";
    expect(run.indexOf("bun scripts/release-list.ts verify")).toBeGreaterThan(
      run.indexOf("oras push"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow text under test
    expect(run).toContain('expect=(--expect-version "${V}")');
    expect(run).toContain("^[0-9]+\\.[0-9]+\\.[0-9]+$");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow text under test
    expect(push?.env?.RELEASE_TAG).toBe("${{ inputs.release-tag }}");
    const generate = steps.find((s) => s.run?.includes("release-list.ts generate"));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow text under test
    expect(generate?.env?.GH_TOKEN).toBe("${{ github.token }}");
  });

  it("writes nothing, and says so, in a repository without the public registry", () => {
    const [notice, ...rest] = steps;
    expect(notice?.if).toBe("vars.GCP_PUBLIC_REGISTRY_WIF_PROVIDER == ''");
    for (const step of rest) expect(step.if).toBe("vars.GCP_PUBLIC_REGISTRY_WIF_PROVIDER != ''");
  });
});

describe("release.yml", () => {
  const wf = yaml.load(read(".github/workflows/release.yml")) as Workflow;

  it("L4: writes the list after the GitHub Release, and nothing waits for it", () => {
    const job = wf.jobs["release-list"];
    expect(job?.uses).toBe("./.github/workflows/release-list.yml");
    expect(job?.needs).toBe("github-release");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow text under test
    expect(job?.with?.["release-tag"]).toBe("${{ github.event.inputs.tag || github.ref_name }}");
    expect(job?.permissions).toEqual({ contents: "read", "id-token": "write" });
    for (const [name, other] of Object.entries(wf.jobs)) {
      const needs = typeof other.needs === "string" ? [other.needs] : (other.needs ?? []);
      expect(`${name}: ${needs.includes("release-list")}`).toBe(`${name}: false`);
    }
  });
});
