// SPDX-License-Identifier: MPL-2.0

/**
 * CI's roll-configuration gate (#1993): a change that alters what app-roll
 * applies to the services (its roll golden) must raise ROLL_CONFIG_VERSION
 * itself, against the main it lands on. Checked only per release, a raise
 * made earlier in the cycle would cover a later change, and a stepping
 * stone could then be rolled on a configuration it was never built for.
 * The release cut repeats the rule as a backstop (release-checks.ts
 * `runReleaseChecks`).
 *
 * Usage:
 *   bun scripts/roll-config-check.ts --event <github.event_name> --before <github.event.before>
 *   bun scripts/roll-config-check.ts --base <ref>          (locally, e.g. origin/main)
 *
 * What it compares against ({@link rollCheckBase}):
 *   - pull_request: HEAD is the merge commit GitHub builds, HEAD^1 is main;
 *   - push to main: `github.event.before`, the main the push replaced. Not
 *     HEAD^1: a rebase merge pushes several commits at once, and HEAD^1 is
 *     then a commit of the same PR. The commit is fetched first (the
 *     checkout is shallow).
 */

import { checkRollConfigSince } from "./release-checks.ts";

/** What to compare against, or why the run cannot tell. */
export type RollCheckBase =
  | { readonly ok: true; readonly base: string; readonly fetch: boolean; readonly merge: boolean }
  | { readonly ok: false; readonly error: string };

/**
 * The commit a CI run compares the roll golden with.
 *
 * @param event - `github.event_name`
 * @param before - `github.event.before` (a push's previous head)
 */
export function rollCheckBase(event: string, before: string): RollCheckBase {
  if (event === "pull_request") return { ok: true, base: "HEAD^1", fetch: false, merge: true };
  if (event === "push") {
    if (/^0{40}$/.test(before)) {
      // GitHub sends all zeros when the push created the branch; main is
      // never created by a push this workflow sees.
      return {
        ok: false,
        error:
          "the push created the branch (github.event.before is all zeros): there is no earlier state to compare the roll golden with. Compare by hand with --base <ref>.",
      };
    }
    if (!/^[0-9a-f]{40}$/.test(before)) {
      return {
        ok: false,
        error: `a push without the commit it replaced (github.event.before is "${before}"): nothing to compare the roll golden with, so the check cannot pass`,
      };
    }
    return { ok: true, base: before, fetch: true, merge: false };
  }
  return {
    ok: false,
    error: `no rule for the event "${event}": the roll-configuration check runs on pull_request and push (or with --base <ref>)`,
  };
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

function git(args: readonly string[]): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  return { ok: proc.exitCode === 0, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function fail(message: string): never {
  console.error(`::error::${message.replaceAll("\n", "%0A")}`);
  process.exit(1);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const explicit = arg(argv, "--base");
  let base: string;
  if (explicit) {
    base = explicit;
  } else {
    const decided = rollCheckBase(arg(argv, "--event") ?? "", arg(argv, "--before") ?? "");
    if (!decided.ok) fail(decided.error);
    base = decided.base;
    if (decided.merge) {
      // HEAD^1 is main only on the merge commit GitHub builds for a PR.
      const parents = git(["rev-list", "--parents", "-n", "1", "HEAD"]).out.trim().split(" ");
      if (parents.length !== 3) {
        fail(
          "HEAD is not the merge commit GitHub builds for a pull request, so HEAD^1 is not main; check out the merge ref (the default) with fetch-depth: 2",
        );
      }
    }
    if (decided.fetch) {
      const fetched = git(["fetch", "--no-tags", "--depth=1", "origin", base]);
      if (!fetched.ok) {
        fail(`could not fetch ${base}, the main the push replaced: ${fetched.err.trim()}`);
      }
    }
  }
  const result = checkRollConfigSince(base, process.cwd());
  if (!result.ok) fail(result.message);
  if (result.refactor) console.log(`::warning::${result.message}`);
  else console.log(`roll configuration: ${result.message} (against ${base})`);
}
