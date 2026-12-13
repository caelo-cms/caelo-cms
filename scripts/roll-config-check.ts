// SPDX-License-Identifier: MPL-2.0

/**
 * PR CI's roll-configuration gate (#1993): a PR that changes what app-roll
 * applies to the services (its roll golden) must raise ROLL_CONFIG_VERSION
 * itself, against the main it merges onto. Checked only per release, a
 * raise made earlier in the cycle would cover a later PR's change, and a
 * stepping stone could then be rolled on a configuration it was never
 * built for. The release cut repeats the rule as a backstop
 * (release-checks.ts `runReleaseChecks`).
 *
 * Usage: bun scripts/roll-config-check.ts [--base <ref>]   (default HEAD^1)
 *
 * In PR CI, HEAD is the merge commit GitHub builds and HEAD^1 is main; on a
 * push to main, HEAD^1 is the commit before it.
 */

import { checkRollConfigSince } from "./release-checks.ts";

function baseArg(argv: readonly string[]): string {
  const i = argv.indexOf("--base");
  if (i === -1) return "HEAD^1";
  const value = argv[i + 1];
  if (!value) throw new Error("--base needs a ref");
  return value;
}

if (import.meta.main) {
  const base = baseArg(process.argv.slice(2));
  const result = checkRollConfigSince(base, process.cwd());
  if (!result.ok) {
    console.error(`::error::${result.message.replaceAll("\n", "%0A")}`);
    process.exit(1);
  }
  if (result.refactor) console.log(`::warning::${result.message}`);
  else console.log(`roll configuration: ${result.message} (against ${base})`);
}
