// SPDX-License-Identifier: MPL-2.0

/**
 * The release workflows survive a Sigstore outage, and a moving image tag
 * never points at an unsigned image.
 *
 * v0.12.30 and v0.12.31 were spent: every image job failed in `cosign sign`
 * on a Rekor 500 ("unexpected result from transparency log", the Sigstore
 * incident of 2026-12-11), after the build had already pushed `:latest` and
 * `:0.12`, which then pointed at unsigned images of a release that never
 * published.
 *
 *   B1 scripts/with-backoff.sh retries a failing command with doubling waits
 *      (8 attempts, 15 s up to 120 s, about 10 minutes), annotates each
 *      failed attempt with its error and returns the command's own status.
 *   B2 Every Sigstore write in a workflow (cosign sign, sign-blob, attest)
 *      goes through it.
 *   T1 release-images.yml pushes only the tags that never move; the moving
 *      ones come from a step of their own, and a pre-release has none.
 *   T2 The moving tags are set last: after the signature verified and after
 *      the AR copy verified, on the signed digest, and read back.
 *   T3 The image is signed once, by digest.
 *   T4 bug-intake-image.yml moves `:main` the same way, after the signature
 *      and the SBOM attestation verified.
 *   T5 `:latest` and `:X.Y` never go backwards: a re-run or repair of an
 *      older release tag leaves them on the newer release (as release.yml
 *      does for release-latest), and a failed read of the tags moves nothing.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as yaml from "js-yaml";

const ROOT = resolve(import.meta.dir, "..");
const WITH_BACKOFF = resolve(ROOT, "scripts/with-backoff.sh");

/** The shell line that fails a job when a moved tag is not the signed digest. */
const READ_BACK_CHECK = `if [ "\${resolved}" != "\${DIGEST}" ]; then`;

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
}
interface Workflow {
  readonly jobs: Record<string, { readonly steps?: readonly Step[] }>;
}

const loadWorkflow = (file: string): Workflow =>
  yaml.load(readFileSync(resolve(ROOT, ".github/workflows", file), "utf8")) as Workflow;

const scratch = mkdtempSync(join(tmpdir(), "release-signing-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Writes an executable script into a fresh directory and returns that directory. */
function binDir(name: string, scripts: Record<string, string>): string {
  const dir = join(scratch, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, file), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  return dir;
}

// ---------------------------------------------------------------------------
// B1 — the retry helper
// ---------------------------------------------------------------------------

/**
 * A stand-in for `cosign sign`: fails FAILS times with a Rekor-like error
 * on stderr, then succeeds. Counts its calls in COUNTER. `sleep` is faked
 * so the schedule is recorded instead of waited.
 */
const fakes = binDir("backoff-bin", {
  flaky: [
    'n=$(( $(cat "$COUNTER" 2>/dev/null || echo 0) + 1 ))',
    'echo "$n" > "$COUNTER"',
    'if [ "$n" -le "$FAILS" ]; then',
    '  echo \'Error: signing: status 500: {"message":"100% unexpected result from transparency log"}\' >&2',
    "  exit 7",
    "fi",
    "echo signed",
  ].join("\n"),
  sleep: 'echo "$1" >> "$SLEEP_LOG"',
});

function runWithBackoff(fails: number, extraEnv: Record<string, string> = {}, args = ["flaky"]) {
  const dir = mkdtempSync(join(scratch, "run-"));
  const counter = join(dir, "counter");
  const sleepLog = join(dir, "sleeps");
  writeFileSync(sleepLog, "");
  const r = Bun.spawnSync(["bash", WITH_BACKOFF, ...args], {
    env: {
      PATH: `${fakes}:${process.env.PATH ?? ""}`,
      FAILS: String(fails),
      COUNTER: counter,
      SLEEP_LOG: sleepLog,
      ...extraEnv,
    },
  });
  const out = `${r.stdout.toString()}${r.stderr.toString()}`;
  const calls = Number(readFileSync(counter, "utf8").trim() || "0");
  const sleeps = readFileSync(sleepLog, "utf8").split("\n").filter(Boolean).map(Number);
  return { status: r.exitCode, out, calls, sleeps };
}

describe("scripts/with-backoff.sh", () => {
  it("B1: runs a command that succeeds once, without waiting or annotating", () => {
    const r = runWithBackoff(0);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.out).toContain("signed");
    expect(r.out).not.toContain("::warning::");
  });

  it("B1: retries through an outage and says on which attempt it got through", () => {
    const r = runWithBackoff(2);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(3);
    expect(r.sleeps).toEqual([15, 30]);
    const warnings = r.out.split("\n").filter((l) => l.startsWith("::warning::"));
    expect(warnings).toHaveLength(2);
    // Each attempt's error is in its annotation; `%` is escaped for it.
    expect(warnings[0]).toContain("flaky failed (exit 7) on attempt 1 of 8");
    expect(warnings[0]).toContain("100%25 unexpected result from transparency log");
    expect(warnings[1]).toContain("attempt 2 of 8");
    expect(r.out).toContain("flaky succeeded on attempt 3 of 8");
  });

  it("B1: gives up after 8 attempts and about 10 minutes, with the command's status", () => {
    const r = runWithBackoff(100);
    expect(r.status).toBe(7);
    expect(r.calls).toBe(8);
    expect(r.sleeps).toEqual([15, 30, 60, 120, 120, 120, 120]);
    expect(r.sleeps.reduce((a, b) => a + b, 0)).toBe(585);
    const errors = r.out.split("\n").filter((l) => l.startsWith("::error::"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("attempt 8 of 8");
    expect(errors[0]).toContain("unexpected result from transparency log");
    expect(errors[0]).toContain("giving up");
  });

  it("B1: the schedule is overridable (attempts, first and longest wait)", () => {
    const r = runWithBackoff(100, {
      BACKOFF_ATTEMPTS: "4",
      BACKOFF_FIRST_DELAY: "1",
      BACKOFF_MAX_DELAY: "3",
    });
    expect(r.calls).toBe(4);
    expect(r.sleeps).toEqual([1, 2, 3]);
  });

  it("B1: refuses to run without a command", () => {
    const r = Bun.spawnSync(["bash", WITH_BACKOFF]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("usage: with-backoff.sh");
  });
});

// ---------------------------------------------------------------------------
// B2 — every Sigstore write in a workflow retries
// ---------------------------------------------------------------------------

describe("workflows — Sigstore writes retry", () => {
  it("B2: every cosign sign / sign-blob / attest runs through with-backoff.sh", () => {
    const writes: string[] = [];
    const bare: string[] = [];
    const files = readdirSync(resolve(ROOT, ".github/workflows")).filter((f) => f.endsWith(".yml"));
    for (const file of files) {
      for (const [jobName, job] of Object.entries(loadWorkflow(file).jobs)) {
        for (const step of job.steps ?? []) {
          // One logical command per line: join `\` continuations, drop comments.
          const lines = (step.run ?? "")
            .replace(/\s*\\\n\s*/g, " ")
            .split("\n")
            .filter((l) => !l.trim().startsWith("#"));
          for (const line of lines) {
            if (!/\bcosign\s+(sign|sign-blob|attest)\b/.test(line)) continue;
            const where = `${file} / ${jobName} / ${step.name}`;
            writes.push(where);
            if (!line.includes("bash scripts/with-backoff.sh cosign ")) bare.push(where);
          }
        }
      }
    }
    // release-images sign, release.yml sign-blob, bug-intake sign + attest.
    expect(writes.length).toBeGreaterThanOrEqual(4);
    expect(bare).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T1–T3 — release-images.yml
// ---------------------------------------------------------------------------

describe("release-images.yml — moving tags only on a signed digest", () => {
  const steps = loadWorkflow("release-images.yml").jobs.build?.steps ?? [];
  const indexOf = (name: string): number => {
    const i = steps.findIndex((s) => s.name === name);
    if (i === -1) throw new Error(`step \`${name}\` not found in release-images.yml`);
    return i;
  };
  const step = (name: string): Step => steps[indexOf(name)] as Step;

  it("T1: the build pushes only the tags that never move", () => {
    const meta = step("Compute tags + labels");
    expect(meta.id).toBe("meta");
    // In `auto` mode metadata-action adds `latest` to a stable semver tag.
    expect(String(meta.with?.flavor)).toContain("latest=false");
    const fixed = String(meta.with?.tags);
    expect(fixed).toContain("type=semver,pattern={{version}}");
    for (const moving of [
      "{{major}}.{{minor}}",
      "pattern=latest",
      "type=ref,event=branch",
      "type=raw",
    ]) {
      expect(fixed).not.toContain(moving);
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    expect(step("Build + push").with?.tags).toBe("${{ steps.meta.outputs.tags }}");
  });

  it("T1: the moving tags have their own step; a pre-release gets none", () => {
    const moving = step("Compute moving tags");
    expect(moving.id).toBe("moving");
    expect(String(moving.with?.flavor)).toContain("latest=false");
    const tags = String(moving.with?.tags);
    const stableOnly =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      "enable=${{ startsWith(github.ref, 'refs/tags/v') && !contains(github.ref_name, '-') }}";
    expect(tags).toContain(`type=semver,pattern={{major}}.{{minor}},${stableOnly}`);
    expect(tags).toContain(`type=semver,pattern=latest,${stableOnly}`);
    expect(tags).toContain("type=ref,event=branch");
  });

  it("T2: only the last steps read the moving tags, after both signature checks", () => {
    const readersOf = (output: string) =>
      steps
        .map((s, i) => ({ name: s.name, i, reads: JSON.stringify(s).includes(output) }))
        .filter((s) => s.reads);
    const readers = [...readersOf("steps.moving.outputs"), ...readersOf("steps.forward.outputs")];
    expect(readers.map((r) => r.name)).toEqual([
      "Keep the moving tags from going backwards",
      "Point the moving AR tags at the signed image",
      "Point the moving GHCR tags at the signed image",
    ]);
    // The tag moves read the filtered list, never the raw one.
    expect(readersOf("steps.moving.outputs").map((r) => r.name)).toEqual([
      "Keep the moving tags from going backwards",
    ]);
    const lastCheck = Math.max(
      indexOf("Sign image with cosign (keyless / OIDC)"),
      indexOf("Verify the signed image (sanity check)"),
      indexOf("Mirror image (+ signatures) to GCP public AR"),
      indexOf("Verify the mirrored image is signed (gate)"),
    );
    for (const r of readers) expect(r.i).toBeGreaterThan(lastCheck);
    // GHCR's `:latest` moves last of all.
    expect(steps.at(-1)?.name).toBe("Point the moving GHCR tags at the signed image");
    // The mirror copies the fixed tags only.
    expect(JSON.stringify(step("Mirror image (+ signatures) to GCP public AR"))).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      "${{ steps.meta.outputs.tags }}",
    );
  });

  it("T2: tags the signed digest and reads each tag back", () => {
    for (const name of [
      "Point the moving AR tags at the signed image",
      "Point the moving GHCR tags at the signed image",
    ]) {
      const run = step(name).run ?? "";
      expect(run).toMatch(/oras tag "\$\{(AR_BASE|IMAGE)\}@\$\{DIGEST\}" "\$\{tag\}"/);
      expect(run).toContain(READ_BACK_CHECK);
    }
  });

  // Runs the GHCR step's own script against a fake `oras`.
  const moveGhcr = (movingTags: string, resolvesTo: string) => {
    const log = join(scratch, `oras-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(log, "");
    const oras = binDir("oras-bin", {
      oras: [
        'case "$1" in',
        "  login) cat >/dev/null ;;",
        '  tag) echo "tag $2 $3" >> "$ORAS_LOG" ;;',
        '  resolve) echo "$RESOLVES_TO" ;;',
        "esac",
      ].join("\n"),
    });
    const r = Bun.spawnSync(
      ["bash", "-c", step("Point the moving GHCR tags at the signed image").run ?? ""],
      {
        env: {
          PATH: `${oras}:${process.env.PATH ?? ""}`,
          ORAS_LOG: log,
          RESOLVES_TO: resolvesTo,
          DIGEST: "sha256:signed",
          IMAGE: "ghcr.io/caelo-cms/admin",
          MOVING_TAGS: movingTags,
          GHCR_TOKEN: "token",
          GITHUB_ACTOR: "ci",
        },
      },
    );
    return { status: r.exitCode, out: r.stdout.toString(), tagged: readFileSync(log, "utf8") };
  };

  it("T2: a stable release moves :0.12 and :latest to the signed digest", () => {
    const r = moveGhcr(
      "ghcr.io/caelo-cms/admin:0.12\nghcr.io/caelo-cms/admin:latest",
      "sha256:signed",
    );
    expect(r.status).toBe(0);
    expect(r.tagged).toBe(
      "tag ghcr.io/caelo-cms/admin@sha256:signed 0.12\ntag ghcr.io/caelo-cms/admin@sha256:signed latest\n",
    );
  });

  it("T2: a pre-release moves nothing; a tag that resolves elsewhere fails the job", () => {
    expect(moveGhcr("", "sha256:signed")).toEqual({ status: 0, out: "", tagged: "" });
    const wrong = moveGhcr("ghcr.io/caelo-cms/admin:latest", "sha256:other");
    expect(wrong.status).toBe(1);
    expect(wrong.out).toContain("::error::ghcr.io/caelo-cms/admin:latest resolves to sha256:other");
  });

  /**
   * Runs the never-backwards step's own script for a run on `ref`, with a
   * fake `git` whose `ls-remote` lists `tags` (or fails when `tags` is
   * null). Returns the tags it lets move and its log.
   */
  const forward = (ref: string, moving: string, tags: string[] | null) => {
    const dir = mkdtempSync(join(scratch, "forward-"));
    const output = join(dir, "output");
    writeFileSync(output, "");
    const listing = (tags ?? []).map((t) => `0123abcd\trefs/tags/${t}`).join("\n");
    writeFileSync(join(dir, "listing"), listing ? `${listing}\n` : "");
    const git = binDir("git-bin", {
      git: [
        '[ "$1 $2 $3" = "ls-remote --tags --refs" ] || { echo "unexpected git $*" >&2; exit 9; }',
        '[ -n "$GIT_FAILS" ] && { echo "fatal: unable to access" >&2; exit 128; }',
        'cat "$LISTING"',
      ].join("\n"),
    });
    const r = Bun.spawnSync(
      ["bash", "-c", step("Keep the moving tags from going backwards").run ?? ""],
      {
        env: {
          PATH: `${git}:${process.env.PATH ?? ""}`,
          GITHUB_REF_NAME: ref,
          GITHUB_OUTPUT: output,
          MOVING_TAGS: moving,
          LISTING: join(dir, "listing"),
          GIT_FAILS: tags === null ? "1" : "",
        },
      },
    );
    const kept = readFileSync(output, "utf8").match(/^tags=(.*)$/m)?.[1];
    return { status: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}`, kept };
  };
  const IMG = "ghcr.io/caelo-cms/admin";
  const STABLE = `${IMG}:0.12\n${IMG}:latest`;
  const RELEASES = ["v0.11.9", "v0.11.10", "v0.12.9", "v0.12.10", "v0.12.11-rc.1", "v0.12.30"];

  it("T5: the newest stable release moves :0.12 and :latest (version order, not text order)", () => {
    // v0.12.30 > v0.12.10 > v0.12.9; the newer rc of 0.12.11 does not count.
    const r = forward("v0.12.30", STABLE, RELEASES);
    expect(r.status).toBe(0);
    expect(r.kept).toBe(`${IMG}:0.12 ${IMG}:latest`);
  });

  it("T5: a re-run or repair of an older release moves neither", () => {
    const r = forward("v0.12.10", STABLE, RELEASES);
    expect(r.status).toBe(0);
    expect(r.kept).toBe("");
    expect(r.out).toContain("::notice:::latest stays on v0.12.30, newer than v0.12.10.");
    expect(r.out).toContain("::notice:::0.12 stays on v0.12.30, newer than v0.12.10.");
  });

  it("T5: a patch of an older line moves its X.Y, not :latest", () => {
    const r = forward("v0.11.10", `${IMG}:0.11\n${IMG}:latest`, RELEASES);
    expect(r.status).toBe(0);
    expect(r.kept).toBe(`${IMG}:0.11`);
  });

  it("T5: :main and a pre-release need no tag listing", () => {
    // A null listing makes the fake git fail: neither run may ask it.
    expect(forward("main", `${IMG}:main`, null)).toMatchObject({ status: 0, kept: `${IMG}:main` });
    expect(forward("v0.12.31-rc.1", "", null)).toMatchObject({ status: 0, kept: "" });
  });

  it("T5: a failed read of the tags, or a run on an unknown tag, moves nothing", () => {
    const failed = forward("v0.12.30", STABLE, null);
    expect(failed.status).toBe(1);
    expect(failed.kept).toBeUndefined();
    expect(failed.out).toContain("could not list the release tags; no moving tag was moved.");
    const unknown = forward("v0.12.31", STABLE, RELEASES);
    expect(unknown.status).toBe(1);
    expect(unknown.kept).toBeUndefined();
    expect(unknown.out).toContain("v0.12.31 is not among the stable release tags");
  });

  it("T3: signs once, by digest", () => {
    const run = step("Sign image with cosign (keyless / OIDC)").run ?? "";
    const signs = run.split("\n").filter((l) => !l.trim().startsWith("#") && l.includes("cosign"));
    expect(signs.map((l) => l.trim())).toEqual([
      `bash scripts/with-backoff.sh cosign sign --yes "\${IMAGE}@\${DIGEST}"`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// T4 — bug-intake-image.yml
// ---------------------------------------------------------------------------

describe("bug-intake-image.yml — :main only on a signed digest", () => {
  const steps = loadWorkflow("bug-intake-image.yml").jobs.publish?.steps ?? [];
  const indexOf = (name: string): number => {
    const i = steps.findIndex((s) => s.name === name);
    if (i === -1) throw new Error(`step \`${name}\` not found in bug-intake-image.yml`);
    return i;
  };

  it("T4: the build pushes the sha tag only; :main moves last, after the consumer's check", () => {
    const meta = steps[indexOf("Compute tags + labels")];
    expect(String(meta?.with?.tags)).not.toContain("main");
    const move = indexOf("Point :main at the signed image");
    expect(move).toBe(steps.length - 1);
    expect(move).toBeGreaterThan(
      indexOf("Verify signature + SBOM attestation (the consumer's check)"),
    );
    const run = steps[move]?.run ?? "";
    expect(run).toContain(`oras tag "\${IMAGE}@\${DIGEST}" main`);
    expect(run).toContain(READ_BACK_CHECK);
  });
});
