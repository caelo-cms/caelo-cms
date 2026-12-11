// SPDX-License-Identifier: MPL-2.0

/**
 * The release workflows survive a Sigstore outage, and a moving image tag
 * never points at an unsigned image or at a mix of releases.
 *
 * v0.12.30 and v0.12.31 were spent: every image job failed in `cosign sign`
 * on a Rekor 500 ("unexpected result from transparency log", the Sigstore
 * incident of 2026-12-11), after the build had already pushed `:latest` and
 * `:0.12`, which then pointed at unsigned images of a release that never
 * published.
 *
 *   B1 scripts/with-backoff.sh retries a failing command with doubling waits
 *      (8 attempts, 15 s up to 120 s, about 10 minutes), annotates each
 *      failed attempt with its error, keeps stdout for the command's own
 *      output, fails at once on 126/127 and returns the command's status.
 *   B2 Every Sigstore write in a workflow (cosign sign, sign-blob, attest)
 *      goes through it.
 *   T1 release-images.yml's legs push only the tags that never move, sign
 *      once by digest, and hand the digest on after both signature checks;
 *      no leg moves a tag.
 *   T2 The moving tags move in image-tags.yml only once every leg succeeded:
 *      release-images.yml's `tags` job (needs: build, main only) and
 *      release.yml's `image-tags` job (needs: docker + github-release), which
 *      no publishing job waits for. Nothing lets them run after a failure.
 *   T3 scripts/image-tags-to-move.sh: `:main` for main, `:X.Y` + `:latest`
 *      only for the newest stable git tag (never backwards), nothing for a
 *      pre-release; a failed tag listing retries, then moves nothing.
 *   T4 scripts/move-image-tags.sh and image-tags.yml's AR and GHCR steps tag
 *      every service's signed digest, read each tag back, retry a transient
 *      registry failure and fail at once on a wrong digest.
 *   T5 bug-intake-image.yml moves `:main` last, through the same script.
 */

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as yaml from "js-yaml";

const ROOT = resolve(import.meta.dir, "..");
const script = (name: string) => resolve(ROOT, "scripts", name);

// Each test runs the real scripts, a few dozen bash processes for the
// workflow steps; on a busy machine that outlasts Bun's 5 s default.
setDefaultTimeout(30_000);

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly "continue-on-error"?: unknown;
}
interface Job {
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly uses?: string;
  readonly steps?: readonly Step[];
  readonly "continue-on-error"?: unknown;
}
interface Workflow {
  readonly jobs: Record<string, Job>;
}

const loadWorkflow = (file: string): Workflow =>
  yaml.load(readFileSync(resolve(ROOT, ".github/workflows", file), "utf8")) as Workflow;
const needsOf = (job: Job | undefined): string[] =>
  job?.needs === undefined ? [] : typeof job.needs === "string" ? [job.needs] : [...job.needs];

const scratch = mkdtempSync(join(tmpdir(), "release-signing-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => {
  const dir = join(scratch, `d${dirs++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Writes executable scripts into a fresh directory and returns it. */
function binDir(scripts: Record<string, string>): string {
  const dir = freshDir();
  for (const [file, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, file), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  return dir;
}

/** Records the waits instead of waiting. */
const fakeSleep = binDir({ sleep: `echo "$1" >> "\${SLEEP_LOG:-/dev/null}"` });

const signedDigest = (c: string) => `sha256:${c.repeat(64)}`;

// ---------------------------------------------------------------------------
// B1 — the retry helper
// ---------------------------------------------------------------------------

/**
 * A stand-in for `cosign sign`: fails FAILS times with a Rekor-like error
 * on stderr, then prints `signed` on stdout. Counts its calls in COUNTER.
 */
const flaky = binDir({
  flaky: [
    'n=$(( $(cat "$COUNTER" 2>/dev/null || echo 0) + 1 ))',
    'echo "$n" > "$COUNTER"',
    'if [ "$n" -le "$FAILS" ]; then',
    "  echo 'progress on stdout'",
    '  echo \'Error: signing: status 500: {"message":"100% unexpected result from transparency log"}\' >&2',
    "  exit 7",
    "fi",
    "echo signed",
  ].join("\n"),
});

function runWithBackoff(fails: number, extraEnv: Record<string, string> = {}, args = ["flaky"]) {
  const dir = freshDir();
  const counter = join(dir, "counter");
  const sleepLog = join(dir, "sleeps");
  writeFileSync(sleepLog, "");
  const r = Bun.spawnSync(["bash", script("with-backoff.sh"), ...args], {
    env: {
      PATH: `${flaky}:${fakeSleep}:${process.env.PATH ?? ""}`,
      FAILS: String(fails),
      COUNTER: counter,
      SLEEP_LOG: sleepLog,
      ...extraEnv,
    },
  });
  let calls = 0;
  try {
    calls = Number(readFileSync(counter, "utf8").trim());
  } catch {
    // The command never ran.
  }
  const sleeps = readFileSync(sleepLog, "utf8").split("\n").filter(Boolean).map(Number);
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
    calls,
    sleeps,
  };
}

const lines = (text: string, prefix: string) =>
  text.split("\n").filter((l) => l.startsWith(prefix));

describe("scripts/with-backoff.sh", () => {
  it("B1: runs a command that succeeds once, without waiting or annotating", () => {
    const r = runWithBackoff(0);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(r.stdout).toBe("signed\n");
    expect(r.stderr).not.toContain("::warning::");
  });

  it("B1: retries through an outage; stdout holds only the successful attempt's output", () => {
    const r = runWithBackoff(2);
    expect(r.status).toBe(0);
    expect(r.calls).toBe(3);
    expect(r.sleeps).toEqual([15, 30]);
    // What a caller captures: no annotation, no failed attempt's output.
    expect(r.stdout).toBe("signed\n");
    const warnings = lines(r.stderr, "::warning::");
    expect(warnings).toHaveLength(2);
    // Each attempt's error is in its annotation; `%` is escaped for it.
    expect(warnings[0]).toContain("flaky failed (exit 7) on attempt 1 of 8");
    expect(warnings[0]).toContain("100%25 unexpected result from transparency log");
    expect(warnings[1]).toContain("attempt 2 of 8");
    expect(r.stderr).toContain("progress on stdout");
    expect(r.stderr).toContain("flaky succeeded on attempt 3 of 8");
  });

  it("B1: gives up after 8 attempts and about 10 minutes, with the command's status", () => {
    const r = runWithBackoff(100);
    expect(r.status).toBe(7);
    expect(r.calls).toBe(8);
    expect(r.sleeps).toEqual([15, 30, 60, 120, 120, 120, 120]);
    expect(r.sleeps.reduce((a, b) => a + b, 0)).toBe(585);
    expect(r.stdout).toBe("");
    const errors = lines(r.stderr, "::error::");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("attempt 8 of 8");
    expect(errors[0]).toContain("unexpected result from transparency log");
    expect(errors[0]).toContain("giving up");
  });

  it("B1: a command that cannot run (127 missing, 126 not executable) fails at once", () => {
    const missing = runWithBackoff(0, {}, ["no-such-command-anywhere"]);
    expect(missing.status).toBe(127);
    expect(missing.sleeps).toEqual([]);
    expect(lines(missing.stderr, "::error::")[0]).toContain("it cannot run, not retrying");
    const dir = freshDir();
    writeFileSync(join(dir, "not-executable"), "echo hi\n", { mode: 0o644 });
    const blocked = runWithBackoff(0, {}, [join(dir, "not-executable")]);
    expect(blocked.status).toBe(126);
    expect(blocked.sleeps).toEqual([]);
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
    const r = Bun.spawnSync(["bash", script("with-backoff.sh")]);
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
          const commands = (step.run ?? "")
            .replace(/\s*\\\n\s*/g, " ")
            .split("\n")
            .filter((l) => !l.trim().startsWith("#"));
          for (const command of commands) {
            if (!/\bcosign\s+(sign|sign-blob|attest)\b/.test(command)) continue;
            const where = `${file} / ${jobName} / ${step.name}`;
            writes.push(where);
            if (!command.includes("bash scripts/with-backoff.sh cosign ")) bare.push(where);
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
// T1 — release-images.yml's legs
// ---------------------------------------------------------------------------

const releaseImages = loadWorkflow("release-images.yml");
const release = loadWorkflow("release.yml");
const imageTags = loadWorkflow("image-tags.yml");

describe("release-images.yml — the legs sign; no leg moves a tag", () => {
  const steps = releaseImages.jobs.build?.steps ?? [];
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
    // No leg moves a tag: that is the tag job's, once every leg succeeded.
    const legs = JSON.stringify(steps);
    expect(legs).not.toContain("oras tag");
    expect(legs).not.toContain("move-image-tags");
  });

  it("T1: signs once, by digest", () => {
    const run = step("Sign image with cosign (keyless / OIDC)").run ?? "";
    const signs = run.split("\n").filter((l) => !l.trim().startsWith("#") && l.includes("cosign"));
    expect(signs.map((l) => l.trim())).toEqual([
      `bash scripts/with-backoff.sh cosign sign --yes "\${IMAGE}@\${DIGEST}"`,
    ]);
  });

  it("T1: hands the digest on last, after both signature checks", () => {
    const handOff = indexOf("Hand the signed digest to the tag job");
    expect(handOff).toBe(steps.length - 1);
    expect(indexOf("Write the signed digest for the tag job")).toBe(steps.length - 2);
    for (const check of [
      "Verify the signed image (sanity check)",
      "Verify the mirrored image is signed (gate)",
    ]) {
      expect(handOff).toBeGreaterThan(indexOf(check));
    }
    expect(step("Hand the signed digest to the tag job").with?.name).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      "image-digest-${{ matrix.service }}",
    );
    // The mirror copies the fixed tags only.
    expect(JSON.stringify(step("Mirror image (+ signatures) to GCP public AR"))).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      "${{ steps.meta.outputs.tags }}",
    );
  });
});

// ---------------------------------------------------------------------------
// T2 — the tag jobs run only after every leg succeeded, and block nothing
// ---------------------------------------------------------------------------

/** A condition that would let a job or step run after a failure. */
const RUNS_AFTER_FAILURE = /\b(always|failure|cancelled)\s*\(/;

describe("the moving-tag jobs", () => {
  it("T2: release-images.yml's `tags` job needs every leg and runs for main only", () => {
    const tags = releaseImages.jobs.tags;
    expect(tags?.uses).toBe("./.github/workflows/image-tags.yml");
    expect(needsOf(tags)).toEqual(["build"]);
    expect(tags?.if ?? "").toContain("github.ref == 'refs/heads/main'");
    expect(tags?.if ?? "").not.toMatch(RUNS_AFTER_FAILURE);
    expect(tags?.["continue-on-error"]).toBeUndefined();
  });

  it("T2: release.yml's `image-tags` job follows the GitHub Release, and nothing waits for it", () => {
    const job = release.jobs["image-tags"];
    expect(job?.uses).toBe("./.github/workflows/image-tags.yml");
    expect(needsOf(job).sort()).toEqual(["docker", "github-release"]);
    expect(job?.if).toBeUndefined();
    expect(job?.["continue-on-error"]).toBeUndefined();
    const waiting = Object.entries(release.jobs)
      .filter(([, j]) => needsOf(j).includes("image-tags"))
      .map(([name]) => name);
    expect(waiting).toEqual([]);
  });

  it("T2: image-tags.yml never runs a step after a failure and never hides one", () => {
    for (const [name, job] of Object.entries(imageTags.jobs)) {
      expect(job["continue-on-error"], name).toBeUndefined();
      expect(job.if ?? "", name).not.toMatch(RUNS_AFTER_FAILURE);
      for (const s of job.steps ?? []) {
        expect(s["continue-on-error"], s.name).toBeUndefined();
        expect(s.if ?? "", s.name).not.toMatch(RUNS_AFTER_FAILURE);
      }
    }
  });

  it("T2: image-tags.yml reads every leg's digest and moves the AR before GHCR", () => {
    const steps = imageTags.jobs.move?.steps ?? [];
    const fetch = steps.find((s) => s.name === "Fetch the signed digests");
    expect(fetch?.with).toMatchObject({ pattern: "image-digest-*", "merge-multiple": true });
    const names = steps.map((s) => s.name);
    expect(names.indexOf("Point the moving AR tags at the signed images")).toBeLessThan(
      names.indexOf("Point the moving GHCR tags at the signed images"),
    );
    expect(names.at(-1)).toBe("Point the moving GHCR tags at the signed images");
  });
});

// ---------------------------------------------------------------------------
// T3 — which tags move (never backwards)
// ---------------------------------------------------------------------------

/**
 * Runs scripts/image-tags-to-move.sh for GITHUB_REF `ref` with a fake `git`
 * whose `ls-remote` lists `tags`, or fails when `tags` is null.
 */
function tagsToMove(ref: string, tags: string[] | null) {
  const dir = freshDir();
  const listing = (tags ?? []).map((t) => `0123abcd\trefs/tags/${t}`).join("\n");
  writeFileSync(join(dir, "listing"), listing ? `${listing}\n` : "");
  const calls = join(dir, "calls");
  const git = binDir({
    git: [
      'echo "$*" >> "$GIT_CALLS"',
      '[ "$1 $2 $3" = "ls-remote --tags --refs" ] || { echo "unexpected git $*" >&2; exit 9; }',
      '[ -n "$GIT_FAILS" ] && { echo "fatal: unable to access" >&2; exit 128; }',
      'cat "$LISTING"',
    ].join("\n"),
  });
  const r = Bun.spawnSync(["bash", script("image-tags-to-move.sh")], {
    env: {
      PATH: `${git}:${fakeSleep}:${process.env.PATH ?? ""}`,
      GITHUB_REF: ref,
      LISTING: join(dir, "listing"),
      GIT_CALLS: calls,
      GIT_FAILS: tags === null ? "1" : "",
      BACKOFF_ATTEMPTS: "3",
    },
  });
  let gitCalls = 0;
  try {
    gitCalls = readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  } catch {
    // git was never asked.
  }
  return {
    status: r.exitCode,
    tags: r.stdout.toString().trim(),
    stderr: r.stderr.toString(),
    gitCalls,
  };
}

const RELEASES = ["v0.11.9", "v0.11.10", "v0.12.9", "v0.12.10", "v0.12.11-rc.1", "v0.12.30"];

describe("scripts/image-tags-to-move.sh", () => {
  it("T3: main moves :main without asking git", () => {
    expect(tagsToMove("refs/heads/main", null)).toMatchObject({
      status: 0,
      tags: "main",
      gitCalls: 0,
    });
  });

  it("T3: the newest stable release moves :0.12 and :latest (version order, not text order)", () => {
    // v0.12.30 > v0.12.10 > v0.12.9; the newer rc of 0.12.11 does not count.
    expect(tagsToMove("refs/tags/v0.12.30", RELEASES)).toMatchObject({
      status: 0,
      tags: "0.12 latest",
    });
  });

  it("T3: a re-run of an older release moves neither; newer tags count, spent or not", () => {
    const r = tagsToMove("refs/tags/v0.12.10", RELEASES);
    expect(r).toMatchObject({ status: 0, tags: "" });
    expect(r.stderr).toContain("::notice:::latest stays: v0.12.30 is a newer tag than v0.12.10.");
    expect(r.stderr).toContain("::notice:::0.12 stays: v0.12.30 is a newer tag than v0.12.10.");
  });

  it("T3: a patch of an older line moves its X.Y, not :latest", () => {
    expect(tagsToMove("refs/tags/v0.11.10", RELEASES)).toMatchObject({ status: 0, tags: "0.11" });
  });

  it("T3: a pre-release moves nothing and asks no git", () => {
    expect(tagsToMove("refs/tags/v0.12.11-rc.1", null)).toMatchObject({
      status: 0,
      tags: "",
      gitCalls: 0,
    });
  });

  it("T3: a failed listing retries, then moves nothing; so does an unknown tag or ref", () => {
    const failed = tagsToMove("refs/tags/v0.12.30", null);
    expect(failed.status).toBe(1);
    expect(failed.gitCalls).toBe(3);
    expect(failed.tags).toBe("");
    expect(failed.stderr).toContain("could not list the release tags; no moving tag moves.");
    const unknown = tagsToMove("refs/tags/v0.12.31", RELEASES);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("v0.12.31 is not among the stable release tags");
    const branch = tagsToMove("refs/heads/feature", RELEASES);
    expect(branch.status).toBe(1);
    expect(branch.stderr).toContain("images publish from main or a v* tag");
  });
});

// ---------------------------------------------------------------------------
// T4 — moving the tags
// ---------------------------------------------------------------------------

/**
 * A fake `oras` backed by files in ORAS_STATE: `tag` records the digest
 * under the tag, `resolve` returns it (or a wrong digest with ORAS_WRONG),
 * and the first ORAS_FAILS calls fail like a registry outage.
 */
const fakeOras = binDir({
  oras: `
n=$(( $(cat "$ORAS_STATE/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ORAS_STATE/calls"
if [ "$n" -le "\${ORAS_FAILS:-0}" ]; then echo "Error: 503 Service Unavailable" >&2; exit 1; fi
key() { printf "%s" "$1" | tr "/:" "__"; }
case "$1" in
  login) cat >/dev/null; echo "login $2" >> "$ORAS_STATE/log" ;;
  tag) echo "tag $2 $3" >> "$ORAS_STATE/log"; echo "\${2#*@}" > "$ORAS_STATE/$(key "\${2%@*}:$3")"; echo "Tagged $3" ;;
  resolve) if [ -n "$ORAS_WRONG" ]; then echo "sha256:$(printf "f%.0s" $(seq 64))"; else cat "$ORAS_STATE/$(key "$2")"; fi ;;
  *) echo "unexpected oras $*" >&2; exit 9 ;;
esac`,
  gcloud: '[ "$*" = "auth print-access-token" ] && echo ar-token',
});

/** Runs `argv` with a fake oras (and gcloud), returning its result and the oras log. */
function withFakeOras(
  argv: string[],
  opts: { env?: Record<string, string>; cwd?: string; fails?: number; wrong?: boolean } = {},
) {
  const state = freshDir();
  const r = Bun.spawnSync(argv, {
    cwd: opts.cwd,
    env: {
      PATH: `${fakeOras}:${fakeSleep}:${process.env.PATH ?? ""}`,
      ORAS_STATE: state,
      ORAS_FAILS: String(opts.fails ?? 0),
      ORAS_WRONG: opts.wrong ? "1" : "",
      BACKOFF_FIRST_DELAY: "0",
      ...opts.env,
    },
  });
  let log = "";
  try {
    log = readFileSync(join(state, "log"), "utf8");
  } catch {
    // oras was never asked.
  }
  return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), log };
}

describe("scripts/move-image-tags.sh", () => {
  const IMAGE = "ghcr.io/caelo-cms/admin";
  const move = (digest: string, tags: string[], opts = {}) =>
    withFakeOras(["bash", script("move-image-tags.sh"), IMAGE, digest, ...tags], opts);

  it("T4: tags the signed digest and reads every tag back", () => {
    const r = move(signedDigest("a"), ["0.12", "latest"]);
    expect(r.status).toBe(0);
    expect(r.log).toBe(
      `tag ${IMAGE}@${signedDigest("a")} 0.12\ntag ${IMAGE}@${signedDigest("a")} latest\n`,
    );
    expect(r.stdout).toContain(`${IMAGE}:latest -> ${signedDigest("a")}`);
  });

  it("T4: retries a registry outage", () => {
    const r = move(signedDigest("a"), ["latest"], { fails: 2 });
    expect(r.status).toBe(0);
    expect(lines(r.stderr, "::warning::")).toHaveLength(2);
    expect(r.log).toBe(`tag ${IMAGE}@${signedDigest("a")} latest\n`);
  });

  it("T4: a tag that resolves to another digest fails at once; a non-digest is refused", () => {
    const wrong = move(signedDigest("a"), ["latest"], { wrong: true });
    expect(wrong.status).toBe(1);
    expect(lines(wrong.stderr, "::warning::")).toHaveLength(0);
    expect(wrong.stderr).toContain(`::error::${IMAGE}:latest resolves to sha256:fff`);
    const bad = move("latest", ["main"]);
    expect(bad.status).toBe(1);
    expect(bad.log).toBe("");
    expect(bad.stderr).toContain("not an image digest");
  });
});

describe("image-tags.yml — the AR and GHCR steps", () => {
  const steps = imageTags.jobs.move?.steps ?? [];
  const runOf = (name: string) => steps.find((s) => s.name === name)?.run ?? "";
  const SERVICES = { admin: "a", gateway: "b", "mcp-auth-proxy": "c", ops: "d" } as const;

  /** A working directory like the job's: the scripts plus a digest per service. */
  const workdir = (): string => {
    const dir = freshDir();
    symlinkSync(resolve(ROOT, "scripts"), join(dir, "scripts"));
    mkdirSync(join(dir, "digests"));
    for (const [svc, c] of Object.entries(SERVICES)) {
      writeFileSync(join(dir, "digests", svc), `${signedDigest(c)}\n`);
    }
    return dir;
  };
  const expectedLog = (base: string, tags: string[]) =>
    Object.entries(SERVICES)
      .flatMap(([svc, c]) => tags.map((t) => `tag ${base}/${svc}@${signedDigest(c)} ${t}`))
      .join("\n");

  it("T4: the AR step tags every service's signed digest in the AR", () => {
    const r = withFakeOras(["bash", "-c", runOf("Point the moving AR tags at the signed images")], {
      cwd: workdir(),
      env: {
        AR_REGION: "europe-west1",
        AR_PROJECT: "caelo-website",
        AR_REPO: "caelo-cms-images",
        TAGS: "0.12 latest",
      },
    });
    expect(r.status).toBe(0);
    const base = "europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images";
    expect(r.log).toBe(
      `login europe-west1-docker.pkg.dev\n${expectedLog(base, ["0.12", "latest"])}\n`,
    );
  });

  it("T4: the GHCR step tags every service's signed digest in GHCR", () => {
    const r = withFakeOras(
      ["bash", "-c", runOf("Point the moving GHCR tags at the signed images")],
      {
        cwd: workdir(),
        env: {
          GHCR_BASE: "ghcr.io/caelo-cms",
          TAGS: "main",
          GHCR_TOKEN: "token",
          GITHUB_ACTOR: "ci",
        },
      },
    );
    expect(r.status).toBe(0);
    expect(r.log).toBe(`login ghcr.io\n${expectedLog("ghcr.io/caelo-cms", ["main"])}\n`);
  });

  it("T4: no handed-over digest stops the job before any tag moves", () => {
    const dir = freshDir();
    mkdirSync(join(dir, "digests"));
    const r = Bun.spawnSync(["bash", "-c", runOf("Decide the moving tags")], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: join(dir, "out") },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toContain("no signed image digests were handed over");
  });
});

// ---------------------------------------------------------------------------
// T5 — bug-intake-image.yml
// ---------------------------------------------------------------------------

describe("bug-intake-image.yml — :main only on a signed digest", () => {
  const steps = loadWorkflow("bug-intake-image.yml").jobs.publish?.steps ?? [];
  const indexOf = (name: string): number => {
    const i = steps.findIndex((s) => s.name === name);
    if (i === -1) throw new Error(`step \`${name}\` not found in bug-intake-image.yml`);
    return i;
  };

  it("T5: the build pushes the sha tag only; :main moves last, after the consumer's check", () => {
    const meta = steps[indexOf("Compute tags + labels")];
    expect(String(meta?.with?.tags)).not.toContain("main");
    const move = indexOf("Point :main at the signed image");
    expect(move).toBe(steps.length - 1);
    expect(move).toBeGreaterThan(
      indexOf("Verify signature + SBOM attestation (the consumer's check)"),
    );
    const run = steps[move]?.run ?? "";
    expect(run).toContain(`bash scripts/move-image-tags.sh "\${IMAGE}" "\${DIGEST}" main`);
    // The summary names `:main` only once it moved.
    expect(run.indexOf("move-image-tags.sh")).toBeLessThan(run.indexOf("GITHUB_STEP_SUMMARY"));
    expect(steps[move]?.["continue-on-error"]).toBeUndefined();
  });
});
