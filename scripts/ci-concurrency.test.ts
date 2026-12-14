// SPDX-License-Identifier: MPL-2.0

/**
 * The CI workflows' concurrency (2026-12-14): a new commit on a pull
 * request cancels the run of its older commit, and a push to main is never
 * cancelled. Before `ci.yml` had a group, every push queued a whole run:
 * on 2026-12-14 five CI runs of one branch and four of another waited for
 * runners, with the v0.12.34 release run behind them.
 *
 * Pure-string checks, as the other workflow tests (no YAML parser).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const workflow = (name: string) =>
  readFileSync(resolve(REPO_ROOT, ".github/workflows", name), "utf8");

/** The workflow-level `concurrency:` block (unindented), or null. */
function workflowConcurrency(text: string): string | null {
  const m = /^concurrency:\n((?: {2}.*\n)+)/m.exec(text);
  return m?.[1] ?? null;
}

describe("ci.yml concurrency", () => {
  const block = workflowConcurrency(workflow("ci.yml"));

  it("has a workflow-level group keyed by the pull request's number", () => {
    expect(block).not.toBeNull();
    expect(block).toContain("github.event.pull_request.number");
  });

  it("cancels in-progress runs for pull requests only", () => {
    expect(block).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  });

  it("gives a push to main a group of its own run, so no merge commit's run is cancelled while pending", () => {
    // A group by ref would replace a pending main run with the next one.
    expect(block).toContain("github.run_id");
    expect(block).not.toMatch(/\|\| github\.ref\b/);
  });
});

describe("ci.yml jobs that run after a failure", () => {
  it("use !cancelled(), not always(), so a cancelled run ends without waiting for a runner", () => {
    // A job-level always() still runs in a cancelled run; the newer run of
    // the same group stays pending until it has had a runner and ended.
    const jobLevelIfs = workflow("ci.yml").match(/^ {4}if: .*$/gm) ?? [];
    expect(jobLevelIfs.length).toBeGreaterThan(0);
    for (const line of jobLevelIfs) expect(line).not.toContain("always()");
  });
});

describe("the other workflows a pull request's push starts", () => {
  for (const name of ["release-images.yml", "bug-intake-image.yml"]) {
    it(`${name} cancels a pull request's superseded run and never a push's`, () => {
      const block = workflowConcurrency(workflow(name));
      expect(block).toContain("github.event.pull_request.number");
      expect(block).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
    });
  }

  for (const name of ["dependency-review.yml", "security-review.yml", "codeql.yml"]) {
    it(`${name} cancels a pull request's superseded run`, () => {
      expect(workflowConcurrency(workflow(name))).toMatch(/cancel-in-progress: true/);
    });
  }
});
