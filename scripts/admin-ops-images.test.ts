// SPDX-License-Identifier: MPL-2.0

/**
 * Contract over the admin and ops images' Debian packages and their Trivy
 * gate (#1932).
 *
 * Both run on `oven/bun:<version>-slim`, a Debian 13 base built from an older
 * snapshot. Without an upgrade they shipped Debian packages with fixed HIGH
 * findings (libssl3t64, libzstd1, zlib1g), and nothing scanned them. Now:
 *   - D1 the runtime base is pinned by digest, so every build starts from
 *     the same packages; in the ops file its tag matches `ARG BUN_VERSION`,
 *     the builder's tag, so a bump of one cannot leave the other behind;
 *   - D2 every Debian package of the runtime stage comes from one
 *     snapshot.debian.org timestamp, the same in both files, and the upgrade
 *     runs before anything else installs;
 *   - Dependabot can bump both pinned bases (scripts/dependabot-config.test.ts
 *     derives its docker directories from the published images);
 *   - G1 release-images.yml gates both images before the push build, with
 *     the minimal images' scanner, severities and ignore file, on the
 *     package types their matrix entry names.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as yaml from "js-yaml";

const ROOT = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

const DOCKERFILES = {
  admin: "apps/admin/Dockerfile",
  ops: "packages/provisioning/Dockerfile.ops",
} as const;

/** The runtime stage: from its `FROM … AS runtime` line to the end of the file. */
function runtimeStage(src: string): string {
  const start = src.search(/^FROM \S+ AS runtime$/m);
  if (start < 0) throw new Error("no `FROM … AS runtime` stage");
  const rest = src.slice(start);
  if (/\nFROM /.test(rest)) throw new Error("the runtime stage must be the last stage");
  return rest;
}

const PINNED_SLIM = /^FROM oven\/bun:(\d+\.\d+\.\d+)-slim@sha256:[0-9a-f]{64} AS runtime$/m;
const SNAPSHOT_ARG = /^ARG DEBIAN_SNAPSHOT=(\d{8}T\d{6}Z)$/m;

describe("D1: the runtime base is pinned by digest", () => {
  for (const [image, file] of Object.entries(DOCKERFILES)) {
    it(`${image}: oven/bun:<version>-slim@sha256:…`, () => {
      expect(runtimeStage(read(file))).toMatch(PINNED_SLIM);
    });
  }

  it("ops: the runtime tag is BUN_VERSION + -slim, so the builder and runtime move together", () => {
    const src = read(DOCKERFILES.ops);
    const arg = src.match(/^ARG BUN_VERSION=(\S+)$/m)?.[1];
    const runtime = runtimeStage(src).match(PINNED_SLIM)?.[1];
    expect(arg).toBeDefined();
    expect(runtime).toBe(arg);
  });
});

describe("D2: Debian packages come from one snapshot, upgraded first", () => {
  const snapshots = Object.values(DOCKERFILES).map(
    (file) => runtimeStage(read(file)).match(SNAPSHOT_ARG)?.[1],
  );

  it("both files pin the same snapshot.debian.org timestamp", () => {
    expect(snapshots[0]).toBeDefined();
    expect(new Set(snapshots).size).toBe(1);
  });

  for (const [image, file] of Object.entries(DOCKERFILES)) {
    it(`${image}: the sources name the snapshot, then the upgrade runs before any install`, () => {
      const stage = runtimeStage(read(file));
      for (const archive of ["debian", "debian-security"]) {
        expect(stage).toContain(
          `"URIs: http://snapshot.debian.org/archive/${archive}/\${DEBIAN_SNAPSHOT}"`,
        );
      }
      expect(stage.match(/'Check-Valid-Until: no'/g)?.length).toBe(2);
      const sources = stage.indexOf("> /etc/apt/sources.list.d/debian.sources");
      const upgrade = stage.indexOf("apt-get upgrade -y");
      const firstInstall = stage.search(/apt-get install|install --with-deps/);
      expect(stage.search(SNAPSHOT_ARG)).toBeLessThan(sources);
      expect(sources).toBeGreaterThan(-1);
      expect(upgrade).toBeGreaterThan(sources);
      expect(firstInstall).toBeGreaterThan(upgrade);
    });
  }
});

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
  readonly "continue-on-error"?: boolean;
}

describe("G1: release-images.yml gates admin and ops before the push build", () => {
  const wf = yaml.load(read(".github/workflows/release-images.yml")) as {
    jobs: {
      build: {
        strategy: { matrix: { include: Array<Record<string, string>> } };
        steps: Step[];
      };
    };
  };
  const { steps } = wf.jobs.build;
  const entry = (service: string) =>
    wf.jobs.build.strategy.matrix.include.find((e) => e.service === service);
  const index = (name: string) => steps.findIndex((s) => s.name === name);
  const gateName = "Trivy gate (high + critical, entry's package types)";
  const gate = steps[index(gateName)];
  const minimalGate = steps[index("Trivy gate (high + critical)")];

  it("both matrix entries name their package types, at least the OS packages", () => {
    for (const service of ["admin", "ops"]) {
      expect(entry(service)?.trivy_pkg_types?.split(",")).toContain("os");
    }
  });

  it("the gate blocks with the minimal images' scanner, severities and ignore file", () => {
    expect(gate?.if).toBe("matrix.trivy_pkg_types");
    expect(gate?.env?.TRIVY).toBe(minimalGate?.env?.TRIVY);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression under test
    expect(gate?.env?.PKG_TYPES).toBe("${{ matrix.trivy_pkg_types }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression under test
    expect(gate?.env?.IMAGE).toBe("caelo-${{ matrix.service }}:smoke");
    expect(gate?.run).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow shell text under test
      'trivy image --scanners vuln,secret --pkg-types "${PKG_TYPES}" --severity HIGH,CRITICAL --ignore-unfixed --ignorefile /trivyignore.yaml --exit-code 1 "${IMAGE}"',
    );
  });

  it("scans images built before it, and runs before anything is pushed", () => {
    const adminBuild = steps[index("Build admin image for the checks (amd64, no push)")];
    expect(adminBuild?.with?.tags).toBe("caelo-admin:smoke");
    expect(adminBuild?.with?.load).toBe(true);
    const opsBuild = index("Build ops image for the boot smoke (amd64, no push)");
    expect(steps[opsBuild]?.with?.tags).toBe("caelo-ops:smoke");
    const g = index(gateName);
    expect(g).toBeGreaterThan(index("Build admin image for the checks (amd64, no push)"));
    expect(g).toBeGreaterThan(opsBuild);
    expect(g).toBeLessThan(index("Build + push"));
  });

  it("the language-package report never blocks and exists only while the gate is OS-only", () => {
    const report = steps.find((s) => s.name?.startsWith("Trivy report, language packages"));
    expect(report?.if).toBe("matrix.trivy_pkg_types == 'os'");
    expect(report?.["continue-on-error"]).toBe(true);
    expect(report?.run).toContain("--pkg-types library");
    expect(report?.run).toContain("--exit-code 0");
  });
});
