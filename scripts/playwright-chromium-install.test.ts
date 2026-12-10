// SPDX-License-Identifier: MPL-2.0

/**
 * `ensure_ubuntu_archive` of `.github/actions/playwright-chromium/install.sh`.
 *
 * On 2026-12-09 an AWS-hosted ubuntu-26.04 runner booted with
 * packages.microsoft.com as its only apt source. The plan step's apt
 * simulation knew none of Playwright's fonts, Playwright's own `apt-get
 * update` fetched only Microsoft's index, and the test shard died in setup.
 * The plan step now makes sure apt sees the Ubuntu archive first: a local
 * check on a healthy runner, `apt-get update` when only the lists are
 * missing, and an added source of its own when the archive is not configured.
 *
 * The script is sourced in bash with apt, dpkg and sudo replaced by shell
 * functions, so the test runs anywhere and touches no system state.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(
  import.meta.dir,
  "..",
  ".github",
  "actions",
  "playwright-chromium",
  "install.sh",
);

// `apt-cache policy` lines as a healthy ubuntu-26.04 runner prints them
// (runner-apt diagnostic, 2026-12-09), and the only ones the broken runner had.
const UBUNTU_POLICY = [
  " 500 mirror+file:/etc/apt/apt-mirrors.txt resolute/universe amd64v3 Packages",
  "     release v=26.04,o=Ubuntu,a=resolute,n=resolute,l=Ubuntu,c=universe,b=amd64v3",
].join("\n");
const MICROSOFT_POLICY = [
  " 500 https://packages.microsoft.com/ubuntu/26.04/prod resolute/main amd64 Packages",
  "     release o=microsoft-ubuntu-resolute-prod resolute,a=resolute,n=resolute,l=microsoft-ubuntu-resolute-prod resolute,c=main,b=amd64",
].join("\n");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pw-apt-"));
  writeFileSync(join(dir, "ubuntu.policy"), UBUNTU_POLICY);
  writeFileSync(join(dir, "microsoft.policy"), MICROSOFT_POLICY);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The runner state: `indexed` (apt has the archive's lists), `source` (the
 * archive is configured, so an update fetches its lists), `updateFetches`
 * (an update after the source was added brings the lists), `arch`.
 */
interface Runner {
  indexed: boolean;
  source: boolean;
  updateFetches?: boolean;
  arch?: string;
}

function run(runner: Runner, call: string): { code: number; out: string; calls: string[] } {
  if (runner.indexed) writeFileSync(join(dir, "indexed"), "");
  if (runner.source) writeFileSync(join(dir, "source"), "");
  const fetches = runner.updateFetches ?? true;
  const harness = `
    export DEB_DIR="$T/debs" PLAYWRIGHT_CLI="$T/node_modules/playwright/cli.js" RUNNER_TEMP="$T" GITHUB_OUTPUT="$T/output"
    source "$SCRIPT"
    ubuntu_codename() { echo resolute; }
    dpkg() { echo "${runner.arch ?? "amd64"}"; }
    apt-cache() {
      cat "$T/microsoft.policy"
      if [[ -f "$T/indexed" ]]; then echo; cat "$T/ubuntu.policy"; fi
    }
    sudo() {
      echo "sudo $*" >>"$T/calls"
      case "$1" in
        apt-get) if [[ -f "$T/source" ]]; then touch "$T/indexed"; fi ;;
        tee) cat >"$T/added.sources"; ${fetches ? 'touch "$T/source"' : ":"} ;;
      esac
    }
    ${call}
  `;
  const proc = Bun.spawnSync(["bash", "-c", harness], {
    env: { ...process.env, T: dir, SCRIPT },
    stdout: "pipe",
    stderr: "pipe",
  });
  const callsFile = join(dir, "calls");
  return {
    code: proc.exitCode ?? 1,
    out: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    calls: existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n") : [],
  };
}

describe("ensure_ubuntu_archive (Playwright apt packages on a runner without the Ubuntu archive)", () => {
  it("does nothing on a healthy runner: one local check, no network, no sudo", () => {
    const r = run({ indexed: true, source: true }, "ensure_ubuntu_archive");
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(existsSync(join(dir, "added.sources"))).toBe(false);
  });

  it("refreshes the lists when the archive is configured but not indexed", () => {
    const r = run({ indexed: false, source: true }, "ensure_ubuntu_archive");
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(["sudo apt-get update"]);
    expect(existsSync(join(dir, "added.sources"))).toBe(false);
  });

  it("adds the archive's release pocket as a source of its own when the runner has none (the 2026-12-09 runner)", () => {
    const r = run({ indexed: false, source: false }, "ensure_ubuntu_archive");
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      "sudo apt-get update",
      "sudo tee /etc/apt/sources.list.d/caelo-ubuntu-archive.sources",
      "sudo apt-get update -o Acquire::Languages=none",
    ]);
    // Release pocket only: today's -updates would make the simulation plan
    // upgrade dependencies (dbus-broker) and miss the healthy runners' cache.
    expect(readFileSync(join(dir, "added.sources"), "utf8")).toBe(
      [
        "Types: deb",
        "URIs: http://archive.ubuntu.com/ubuntu/",
        "Suites: resolute",
        "Components: main universe",
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
        "",
      ].join("\n"),
    );
  });

  it("fails loudly when even the added source brings no lists", () => {
    const r = run({ indexed: false, source: false, updateFetches: false }, "ensure_ubuntu_archive");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("::error::apt still has no Ubuntu archive lists for resolute");
  });

  it("refuses to guess an archive URL for another architecture", () => {
    const r = run({ indexed: false, source: false, arch: "arm64" }, "ensure_ubuntu_archive");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("knows only the amd64 archive URL");
    expect(existsSync(join(dir, "added.sources"))).toBe(false);
  });

  it("the plan step ensures the archive before the apt simulation", () => {
    const r = run(
      { indexed: false, source: false },
      `
      jq() { echo 1.0.0; }
      sha256sum() { echo 0123456789abcdef0123; }
      list_missing_packages() { echo "list_missing_packages" >>"$T/calls"; echo fonts-unifont; }
      cmd_plan
      `,
    );
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)).toBe("list_missing_packages");
    expect(r.calls.slice(0, -1)).toContain(
      "sudo tee /etc/apt/sources.list.d/caelo-ubuntu-archive.sources",
    );
    expect(readFileSync(join(dir, "output"), "utf8")).toContain("needed=true");
  });
});
