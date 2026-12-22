// SPDX-License-Identifier: MPL-2.0

/**
 * Release-cut checks shared by `scripts/release.ts` (before the bump) and
 * `release.yml` (before the manifest is signed) — epic #696.
 *
 * The facts the signed manifest asserts are decided at release-cut time
 * and committed in `release-meta.json` with the release commit, so the
 * tag-triggered pipeline (which has no workflow inputs) signs exactly what
 * the maintainer declared. Both ends run the same checks: a release commit
 * edited after the cut still cannot sign a `security` flag without a
 * published advisory, or skip an infra-contract bump.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { INFRA_CONTRACT_VERSION } from "../packages/provisioning/src/infra-contract.ts";
import {
  isInfraContractPath,
  isRollConfigPath,
} from "../packages/provisioning/src/release-contract.ts";
import { compareSemver } from "../packages/provisioning/src/release-manifest.ts";
import {
  OWNER_ACTION_MAX_CHARS,
  type ReleasePlugin,
  type ReleaseWithdrawal,
} from "../packages/shared/src/release-manifest.ts";
import {
  ROLL_CONFIG_STEPS,
  ROLL_CONFIG_VERSION,
  rollConfigVersionOf,
} from "../packages/shared/src/roll-config.ts";
import { SEMVER_PATTERN } from "../packages/shared/src/version.ts";
import {
  formatFindings,
  lintMigrationsSince,
  outOfOrderMigrationsSince,
} from "./migration-lint.ts";
import { shippedReleasePlugins } from "./release-plugins.ts";
import {
  checkWithdrawn,
  parseWithdrawn,
  RELEASE_WITHDRAWN_PATH,
  readWithdrawn,
} from "./release-withdrawn.ts";

/** Repo-relative path of the release-cut declaration. */
export const RELEASE_META_PATH = "release-meta.json";

const GHSA_ID = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

/** What the maintainer declared when cutting the release. */
export const ReleaseMetaSchema = z.strictObject({
  version: z.string(),
  security: z.boolean(),
  advisories: z.array(z.string()),
  /** The release carries contract migrations and the maintainer accepts that. */
  acknowledgeContractMigrations: z.boolean(),
  /** Infra-contract files changed but the maintainer confirmed no IAM/secret/resource change. */
  acknowledgeInfraNeutral: z.boolean(),
  /**
   * Newest release (up to this one) with contract migrations — carried
   * forward release to release; see {@link expectedLastContractVersion}.
   */
  lastContractVersion: z.string().nullable(),
  /**
   * #868 — what the Owner has to do for this release's breaking change, in
   * one sentence; signed into the manifest as `ownerAction` and shown in
   * Settings → Updates. Required when a commit since the previous release
   * is breaking (`type!:`), refused otherwise (it would never be shown).
   */
  ownerAction: z.string().nullable(),
});
export type ReleaseMeta = z.infer<typeof ReleaseMetaSchema>;

/** Read and schema-check `release-meta.json`. */
export function readReleaseMeta(repoRoot: string): ReleaseMeta {
  const raw = readFileSync(resolve(repoRoot, RELEASE_META_PATH), "utf8");
  return ReleaseMetaSchema.parse(JSON.parse(raw));
}

/** Write `release-meta.json` (stable key order, trailing newline). */
export function writeReleaseMeta(repoRoot: string, meta: ReleaseMeta): void {
  writeFileSync(resolve(repoRoot, RELEASE_META_PATH), `${JSON.stringify(meta, null, 2)}\n`);
}

/**
 * Split a comma list of advisory ids (the release-cut input).
 *
 * @returns trimmed, de-duplicated ids; empty for an empty input.
 */
export function parseAdvisoryList(input: string): string[] {
  return [
    ...new Set(
      input
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** Static consistency of the declaration (no network). */
export function validateReleaseMetaShape(meta: ReleaseMeta): string[] {
  const errors: string[] = [];
  if (meta.security && meta.advisories.length === 0) {
    errors.push(
      "security=true needs at least one advisory: publish a GitHub Security Advisory for the fix and pass its GHSA id.",
    );
  }
  if (!meta.security && meta.advisories.length > 0) {
    errors.push("advisories were given but security=false — set security=true or drop them.");
  }
  for (const id of meta.advisories) {
    if (!GHSA_ID.test(id)) errors.push(`"${id}" is not a GHSA id (GHSA-xxxx-xxxx-xxxx).`);
  }
  if (meta.ownerAction !== null) {
    const action = meta.ownerAction;
    if (action.trim() !== action || action.length === 0 || /[\r\n]/.test(action)) {
      errors.push(
        "owner_action must be one sentence on one line, without leading or trailing spaces.",
      );
    } else if (action.length > OWNER_ACTION_MAX_CHARS) {
      errors.push(
        `owner_action is ${action.length} characters; keep it to one sentence of at most ${OWNER_ACTION_MAX_CHARS}.`,
      );
    }
  }
  return errors;
}

/**
 * A breaking conventional-commit subject (`feat(x)!: …`) — what
 * scripts/release.ts marks `⚠ BREAKING` in the release notes and the
 * Owner's page turns into "Before you update".
 */
export const BREAKING_SUBJECT = /^\w+(?:\([^)]*\))?!:/;

/**
 * Subjects of the breaking commits between `ref` and HEAD (every commit up
 * to HEAD when `ref` is null), merges excluded like the changelog.
 */
export function breakingCommitsSince(ref: string | null, repoRoot: string): string[] {
  const log = git(
    ["log", ref ? `${ref}..HEAD` : "HEAD", "--no-merges", "--pretty=format:%s"],
    repoRoot,
  );
  if (!log.ok) {
    throw new Error(`git log ${ref ?? ""}..HEAD failed — is the tag fetched (fetch-depth: 0)?`);
  }
  return log.out.split("\n").filter((subject) => BREAKING_SUBJECT.test(subject));
}

/**
 * The ownerAction rule (#868): a release with a breaking commit names what
 * the Owner has to do (or that nothing is: "Nothing to do — Caelo handles
 * this during the update."), and one without a breaking commit names
 * nothing, since the Owner's page shows the sentence only for a breaking
 * release. No silent default either way.
 */
export function checkOwnerAction(opts: {
  breakingSubjects: readonly string[];
  ownerAction: string | null;
}): string | null {
  if (opts.breakingSubjects.length > 0 && opts.ownerAction === null) {
    return (
      `breaking commits since the previous release, but no owner_action:\n  ${opts.breakingSubjects.join("\n  ")}\n` +
      'Say in one sentence what the Owner has to do before or after installing it (release-cut input owner_action / --owner-action "…"). ' +
      'If Caelo applies it during the update, say so: "Nothing to do — Caelo handles this during the update."'
    );
  }
  if (opts.breakingSubjects.length === 0 && opts.ownerAction !== null) {
    return "owner_action was given, but no commit since the previous release is breaking (type!:), so Settings → Updates would never show it. Drop it, or mark the breaking commit.";
  }
  return null;
}

/** Fetch for the GitHub API; injectable for tests. */
export type AdvisoryFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Check every id resolves to a PUBLISHED repository security advisory of
 * `repo` (the equivalent of `gh api repos/{repo}/security-advisories/<id>`).
 * Drafts, triage and closed advisories do not count.
 *
 * @returns one error per advisory that does not qualify.
 */
export async function verifyAdvisoriesPublished(
  ids: readonly string[],
  opts: { repo: string; token?: string; fetch?: AdvisoryFetch },
): Promise<string[]> {
  const doFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const errors: string[] = [];
  for (const id of ids) {
    const res = await doFetch(
      `https://api.github.com/repos/${opts.repo}/security-advisories/${id}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        },
      },
    );
    if (!res.ok) {
      errors.push(
        `${id}: not found as a security advisory of ${opts.repo} (HTTP ${res.status}). Publish it under Security → Advisories first.`,
      );
      continue;
    }
    const body = (await res.json()) as { state?: string; ghsa_id?: string };
    if (body.ghsa_id !== id) {
      errors.push(`${id}: the API returned ${body.ghsa_id ?? "no id"}.`);
    } else if (body.state !== "published") {
      errors.push(`${id}: advisory is "${body.state ?? "unknown"}", must be "published".`);
    }
  }
  return errors;
}

/** How long one read-only git command of the release checks may take. */
export const RELEASE_GIT_TIMEOUT_MS = 60_000;

/**
 * A read-only git command; never waits for a prompt (#814). `ok: false` is
 * git's own nonzero exit (e.g. `git show` of a file the ref does not
 * have), which callers may read as "absent". A command that did not end
 * in time throws: a release check must never take a hung git for an
 * answer.
 */
function git(
  args: readonly string[],
  cwd: string,
  timeoutMs: number = RELEASE_GIT_TIMEOUT_MS,
): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  if (proc.exitCode === null) {
    throw new Error(
      `git ${args.join(" ")} did not finish within ${timeoutMs} ms (${proc.signalCode ?? "killed"}); the release checks stop rather than skip what it would have told them`,
    );
  }
  return {
    ok: proc.exitCode === 0,
    out: new TextDecoder().decode(proc.stdout),
    err: new TextDecoder().decode(proc.stderr).trim(),
  };
}

/**
 * Every `vX.Y.Z[-pre]` tag in the repo, without the `v`.
 *
 * @throws when `git tag` fails or times out: an empty list would read as
 *   "no previous release" and skip every comparison against it
 */
export function readTags(repoRoot: string, timeoutMs: number = RELEASE_GIT_TIMEOUT_MS): string[] {
  const tags = git(["tag", "--list", "v*"], repoRoot, timeoutMs);
  if (!tags.ok) throw new Error(`git tag --list failed in ${repoRoot}: ${tags.err}`);
  const versions: string[] = [];
  for (const tag of tags.out.split("\n").map((t) => t.trim())) {
    if (tag === "") continue;
    // One hand-pushed tag that is no release (`v0.12.038`, `vnext`) must
    // not abort every cut: it is left out, and said.
    if (!SEMVER_PATTERN.test(tag.slice(1))) {
      console.warn(`release: ignoring tag ${tag}: not a SemVer release version (vX.Y.Z[-pre])`);
      continue;
    }
    versions.push(tag.slice(1));
  }
  return versions;
}

/**
 * The newest STABLE tag strictly older than `current` (or the newest
 * stable tag at all when `current` is null), as `vX.Y.Z`.
 *
 * Stable, not "previous of any kind": an install on the last stable jumps
 * straight to this release, so the comparison base must be what it runs.
 */
export function previousStableTag(
  versions: readonly string[],
  current: string | null,
): string | null {
  const candidates = versions
    .filter((v) => !v.includes("-"))
    .filter((v) => current === null || compareSemver(v, current) < 0)
    .sort(compareSemver);
  const last = candidates.at(-1);
  return last ? `v${last}` : null;
}

/**
 * The newest tag of any kind strictly older than `version`, as `vX.Y.Z[-pre]`.
 * Found by version, not by walking HEAD's history: a release commit sits only
 * on its tag and never reaches main, so the tag is never an ancestor of main.
 */
export function previousTag(versions: readonly string[], version: string): string | null {
  const last = versions
    .filter((v) => compareSemver(v, version) < 0)
    .sort(compareSemver)
    .at(-1);
  return last ? `v${last}` : null;
}

/**
 * Where `version`'s changelog starts, as `vX.Y.Z[-pre]`.
 *
 * A stable release starts at the previous STABLE tag. An install on that
 * release jumps straight to this one (release candidates are never offered
 * to installs), so its notes, which Settings → Updates shows, must list
 * everything in between, including what a candidate before it already
 * carried. Starting at the candidate would leave a stable release cut right
 * after its tested candidate with almost no notes. A release candidate
 * starts at the tag right before it: the previous candidate, or the last
 * stable release.
 */
export function changelogBaseTag(versions: readonly string[], version: string): string | null {
  return version.includes("-")
    ? previousTag(versions, version)
    : previousStableTag(versions, version);
}

/**
 * Why `version` cannot be cut, or null: a tag at or above it exists (an
 * explicit version or a pre-release line already past it). A bump from the
 * newest stable tag never collides, but `x.y.z` and `-rc.N` cuts can.
 */
export function taggedAheadProblem(versions: readonly string[], version: string): string | null {
  const ahead = versions
    .filter((v) => compareSemver(v, version) >= 0)
    .sort(compareSemver)
    .at(-1);
  if (!ahead) return null;
  return (
    `v${ahead} is already tagged, so v${version} would not be the newest release. ` +
    `Cut a version above v${ahead}. If v${ahead} never published, delete its tag first ` +
    `(RELEASING.md, "A release that failed after the cut").`
  );
}

/**
 * The version main is stamped with. Release stamps (version, changelog,
 * declaration) exist only on release commits, which never reach main, so
 * main says plainly that it is not a release.
 */
export const UNRELEASED_VERSION = "0.0.0";

/**
 * A release commit's own subject. The changelog leaves these out: the
 * squashed copies of release commits that main received before releases
 * stopped merging back sit in the next release's range.
 */
export const RELEASE_COMMIT_SUBJECT =
  /^chore\(release\): v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?( \(#\d+\))?$/;

/** Where INFRA_CONTRACT_VERSION lives (shared with the upgrade split's `needsConverge`). */
export const INFRA_CONTRACT_FILE = "packages/provisioning/src/infra-contract.ts";

/** `INFRA_CONTRACT_VERSION` as committed at `ref`; null when the constant did not exist yet. */
export function infraContractVersionAt(ref: string, repoRoot: string): number | null {
  const show = git(["show", `${ref}:${INFRA_CONTRACT_FILE}`], repoRoot);
  if (!show.ok) return null;
  const m = /export const INFRA_CONTRACT_VERSION = (\d+);/.exec(show.out);
  return m ? Number(m[1]) : null;
}

/**
 * Newest release with contract migrations before release-meta.json
 * existed: v0.10.42 (0259_drop_core_ab_testing). Used when the previous
 * tag predates the file, so the carry-forward chain starts correct.
 */
export const LAST_CONTRACT_BEFORE_MANIFESTS = "0.10.42";

/**
 * `lastContractVersion` from `release-meta.json` at `ref`; undefined when
 * the file or the field did not exist there yet.
 */
export function lastContractVersionAt(ref: string, repoRoot: string): string | null | undefined {
  const show = git(["show", `${ref}:${RELEASE_META_PATH}`], repoRoot);
  if (!show.ok) return undefined;
  const parsed = z
    .object({ lastContractVersion: z.string().nullable().optional() })
    .safeParse(JSON.parse(show.out));
  return parsed.success ? parsed.data.lastContractVersion : undefined;
}

/**
 * The `lastContractVersion` this release must declare: itself when it
 * carries contract migrations, else whatever the previous release
 * declared (carried forward), so an install that skips a contract
 * release is still caught.
 *
 * @param previous - the previous tag's value; undefined = tag predates it.
 */
export function expectedLastContractVersion(opts: {
  version: string;
  contractMigrations: boolean;
  previousTag: string | null;
  previous: string | null | undefined;
}): string | null {
  if (opts.contractMigrations) return opts.version;
  if (opts.previousTag === null) return null;
  return opts.previous === undefined ? LAST_CONTRACT_BEFORE_MANIFESTS : opts.previous;
}

/** Outcome of {@link checkInfraContract}. */
export interface InfraContractCheck {
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly message: string;
}

/**
 * The infra-contract rule: when infra-contract files changed since the
 * previous release, INFRA_CONTRACT_VERSION must have been bumped — or the
 * cut must record the change as infra-neutral. A decrease is always wrong.
 *
 * @param previous - the constant at the previous tag (null = no baseline yet).
 */
export function checkInfraContract(opts: {
  changedPaths: readonly string[];
  previous: number | null;
  current: number;
  acknowledgeInfraNeutral: boolean;
}): InfraContractCheck {
  const changedPaths = opts.changedPaths.filter(isInfraContractPath);
  if (opts.previous === null) {
    return {
      ok: true,
      changedPaths,
      message: "no previous infra contract to compare (first manifest)",
    };
  }
  if (opts.current < opts.previous) {
    return {
      ok: false,
      changedPaths,
      message: `INFRA_CONTRACT_VERSION went down (${opts.previous} → ${opts.current}); it only ever increases.`,
    };
  }
  if (opts.current > opts.previous) {
    return {
      ok: true,
      changedPaths,
      message: `infra contract bumped ${opts.previous} → ${opts.current}`,
    };
  }
  if (changedPaths.length === 0) {
    return { ok: true, changedPaths, message: "no infra-contract files changed" };
  }
  if (opts.acknowledgeInfraNeutral) {
    return {
      ok: true,
      changedPaths,
      message: `infra-contract files changed, recorded as infra-neutral at release cut: ${changedPaths.join(", ")}`,
    };
  }
  return {
    ok: false,
    changedPaths,
    message:
      `infra-contract files changed since the previous release without an INFRA_CONTRACT_VERSION bump:\n  ${changedPaths.join("\n  ")}\n` +
      "If any of them adds/removes/changes IAM, secrets, service accounts or cloud resources, bump INFRA_CONTRACT_VERSION in packages/provisioning/src/infra-contract.ts (installs then upgrade via Cloud Shell). " +
      "If none does, re-cut with the infra-neutral acknowledgement (release-cut input ack_infra_neutral / --ack-infra-neutral).",
  };
}

/** Where ROLL_CONFIG_VERSION lives (#1993). */
export const ROLL_CONFIG_FILE = "packages/shared/src/roll-config.ts";

/**
 * The roll golden (#1993): the arguments app-roll produces for fixed
 * installs, with the roll configuration they belong to
 * (packages/provisioning/src/upgrade/upgrade.test.ts, "the roll golden").
 */
export const ROLL_GOLDEN_PATH =
  "packages/provisioning/src/upgrade/__tests__/roll-config.golden.json";

const VERSION_TAG = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * `ROLL_CONFIG_VERSION` at `ref` (#1993). A release tag from before the
 * constant has its number in the legacy record (roll-config.ts
 * `LEGACY_ROLL_CONFIG`, up to `LEGACY_ROLL_CONFIG_UNTIL`); null when
 * neither knows it (another ref without the constant, a tag past the
 * record that signs none).
 */
export function rollConfigVersionAt(ref: string, repoRoot: string): number | null {
  const show = git(["show", `${ref}:${ROLL_CONFIG_FILE}`], repoRoot);
  if (show.ok) {
    const m = /export const ROLL_CONFIG_VERSION = (\d+);/.exec(show.out);
    return m ? Number(m[1]) : null;
  }
  if (!VERSION_TAG.test(ref)) return null;
  return rollConfigVersionOf({ version: ref.replace(/^v/, "") });
}

/** The roll golden at `ref`, or null when that commit has none (before #1993). */
export function rollGoldenAt(ref: string, repoRoot: string): string | null {
  const show = git(["show", `${ref}:${ROLL_GOLDEN_PATH}`], repoRoot);
  return show.ok ? show.out : null;
}

/** A roll golden as the test writes it (packages/provisioning/src/upgrade/upgrade.test.ts). */
interface RollGolden {
  readonly installs: Record<string, Record<string, readonly string[]>>;
  /** The gcloud answers each install replays: its live state. */
  readonly answers: Record<string, Record<string, unknown>>;
}

function parseGolden(text: string): RollGolden | string {
  try {
    const parsed = JSON.parse(text) as { installs?: unknown; answers?: unknown };
    if (typeof parsed.installs !== "object" || parsed.installs === null) {
      return "it has no `installs` object";
    }
    if (typeof parsed.answers !== "object" || parsed.answers === null) {
      return "it has no `answers` object";
    }
    return parsed as RollGolden;
  } catch (err) {
    return `it is not JSON (${err instanceof Error ? err.message : String(err)})`;
  }
}

/**
 * The connection-budget numbers in one service's roll arguments: the pools'
 * env (`CAELO_DB_POOL_MAX`, `CAELO_DB_PUBLIC_POOL_MAX`), `--max-instances`
 * and the budget's labels, keyed by name.
 */
function budgetNumbers(args: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const arg of args) {
    const maxInstances = /^--max-instances=(\d+)$/.exec(arg);
    if (maxInstances) out.set("max-instances", Number(maxInstances[1]));
    const list = /^--(?:update-env-vars|set-env-vars|update-labels)=(.*)$/.exec(arg)?.[1];
    if (list === undefined) continue;
    for (const pair of list.split(",")) {
      const m = /^(CAELO_DB_(?:PUBLIC_)?POOL_MAX|caelo-budget-[a-z-]+)=(\d+)$/.exec(pair);
      if (m) out.set(m[1] as string, Number(m[2]));
    }
  }
  return out;
}

/**
 * How the golden changed from `before` to `now`:
 *
 *   - `changed`: recorded installs a roll now configures differently — the
 *     arguments changed, the install left the golden, or an answer it
 *     replays (its live state) changed or went. A new answer or a new
 *     install is coverage, not a change; an edited answer could make a
 *     changed roll look the same (live made equal to the new desired
 *     state), so it counts like a changed argument.
 *   - `loosened`: budget numbers that rose for an install recorded in both,
 *     `install/service key a → b`.
 */
export function compareGoldens(
  before: string,
  now: string,
): { readonly changed: string[]; readonly loosened: string[] } | string {
  const a = parseGolden(before);
  if (typeof a === "string") return `the golden before ${a}`;
  const b = parseGolden(now);
  if (typeof b === "string") return `the golden ${b}`;
  const changed: string[] = [];
  const loosened: string[] = [];
  for (const name of Object.keys(a.installs)) {
    const was = a.installs[name] ?? {};
    const is = b.installs[name];
    if (!is) {
      changed.push(`${name} (left the golden)`);
      continue;
    }
    if (JSON.stringify(was) !== JSON.stringify(is)) changed.push(name);
    const wasAnswers = a.answers[name] ?? {};
    const isAnswers = b.answers[name] ?? {};
    const edited = Object.keys(wasAnswers).filter(
      (line) =>
        !(line in isAnswers) ||
        JSON.stringify(wasAnswers[line]) !== JSON.stringify(isAnswers[line]),
    );
    if (edited.length > 0 && !changed.includes(name)) {
      changed.push(`${name} (its recorded live state: ${edited.join("; ")})`);
    }
    for (const service of Object.keys(was)) {
      const before = budgetNumbers(was[service] ?? []);
      const after = budgetNumbers(is[service] ?? []);
      for (const [key, value] of after) {
        const old = before.get(key);
        if (old !== undefined && value > old)
          loosened.push(`${name}/${service} ${key} ${old} → ${value}`);
      }
    }
  }
  return { changed, loosened };
}

/**
 * The roll-configuration rule (#1993), between a commit (`before`: the
 * main commit a PR merges onto in PR CI, the previous release tag at the
 * release cut) and now. The roll golden records what app-roll applies for
 * fixed installs and its test fails on any difference, so a changed golden
 * IS a changed roll configuration: ROLL_CONFIG_VERSION must have risen
 * since `before`, with the step that says what changed. When the golden's
 * budget numbers rose, one of the new steps must say `loosensBudget`: no
 * stepping stone is then installed across it. A roll file that changed
 * while the golden stayed the same is a refactor and raises nothing. No
 * acknowledgement skips the rule, and checked per PR, a raise earlier in
 * the release cycle covers nothing merged after it.
 *
 * @param previous - ROLL_CONFIG_VERSION at `before` (null = not known)
 * @param goldenBefore - the golden at `before` (null = none yet: nothing to compare)
 * @param goldenNow - the golden now (null = missing: an error)
 */
export function checkRollConfig(opts: {
  changedPaths: readonly string[];
  previous: number | null;
  current: number;
  steps: readonly { readonly version: number; readonly loosensBudget?: boolean }[];
  goldenBefore: string | null;
  goldenNow: string | null;
}): {
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly message: string;
  /** Roll files changed with the golden unchanged: worth a look at the golden's coverage. */
  readonly refactor: boolean;
} {
  const changedPaths = opts.changedPaths.filter(isRollConfigPath);
  const fail = (message: string) => ({ ok: false, changedPaths, message, refactor: false });
  const last = opts.steps[opts.steps.length - 1]?.version;
  if (last !== opts.current) {
    return fail(
      `ROLL_CONFIG_VERSION is ${opts.current}, but the last step in ROLL_CONFIG_STEPS is ${last ?? "missing"} (packages/shared/src/roll-config.ts): add the step that says what changed.`,
    );
  }
  if (opts.previous !== null && opts.current < opts.previous) {
    return fail(
      `ROLL_CONFIG_VERSION went down (${opts.previous} → ${opts.current}); it only ever increases.`,
    );
  }
  if (opts.goldenNow === null) {
    return fail(
      `${ROLL_GOLDEN_PATH} is missing: the roll configuration cannot be checked without its golden.`,
    );
  }
  const compared =
    opts.goldenBefore === null
      ? { changed: [], loosened: [] }
      : compareGoldens(opts.goldenBefore, opts.goldenNow);
  if (typeof compared === "string") return fail(`${ROLL_GOLDEN_PATH}: ${compared}.`);
  const { changed, loosened } = compared;
  const raised = opts.previous !== null && opts.current > opts.previous;
  if (changed.length > 0 && !raised) {
    return fail(
      `the roll golden (${ROLL_GOLDEN_PATH}) changed for ${changed.join("; ")} without a ROLL_CONFIG_VERSION raise (${opts.previous ?? "not known"} before, ${opts.current} now): what app-roll applies to the services changed.\n` +
        "Raise ROLL_CONFIG_VERSION in packages/shared/src/roll-config.ts, add its step to ROLL_CONFIG_STEPS (`budget` only when the change is WHICH connection-budget settings a roll applies; `config` for anything else, a change to how the budget's numbers are computed included), and re-record the golden (CAELO_UPDATE_ROLL_GOLDEN=1 bun test packages/provisioning/src/upgrade/upgrade.test.ts). No acknowledgement skips this rule.",
    );
  }
  const newSteps = opts.steps.filter(
    (s) => opts.previous !== null && s.version > opts.previous && s.version <= opts.current,
  );
  if (loosened.length > 0 && !newSteps.some((s) => s.loosensBudget === true)) {
    return fail(
      `the roll golden's connection budget rose (${loosened.join("; ")}) without a step that says so: mark the new step in ROLL_CONFIG_STEPS \`loosensBudget: true\`. A stepping stone gets the target's budget, and its own code was measured for the tighter numbers, so no stone is installed across such a step (update-path.ts).`,
    );
  }
  if (changed.length > 0) {
    return {
      ok: true,
      changedPaths,
      message: `roll configuration raised ${opts.previous} → ${opts.current} with its golden`,
      refactor: false,
    };
  }
  if (changedPaths.length > 0) {
    return {
      ok: true,
      changedPaths,
      message: `roll files changed with the golden unchanged (a refactor: no raise): ${changedPaths.join(", ")}. If the change alters a roll for an install the golden does not record, add that install to the golden.`,
      refactor: true,
    };
  }
  return { ok: true, changedPaths, message: "no roll-configuration change", refactor: false };
}

/**
 * The per-PR roll-configuration rule (#1993, scripts/roll-config-check.ts):
 * {@link checkRollConfig} between `base` (in PR CI the first parent of the
 * merge commit GitHub checks out, i.e. main as the PR lands on it) and the
 * working tree. A raise made by an earlier PR of the same release cycle is
 * already in `base`, so it covers nothing this PR changes.
 *
 * @param now - the number and steps of the working tree (this checkout's
 *   roll-config.ts; tests pass a fixture's)
 */
export function checkRollConfigSince(
  base: string,
  repoRoot: string,
  now: {
    readonly current: number;
    readonly steps: readonly { readonly version: number; readonly loosensBudget?: boolean }[];
  } = {
    current: ROLL_CONFIG_VERSION,
    steps: ROLL_CONFIG_STEPS,
  },
): ReturnType<typeof checkRollConfig> {
  const resolved = git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`], repoRoot);
  if (!resolved.ok) {
    throw new Error(
      `${base} is not a commit here: the roll-configuration check compares against it (CI checks out with fetch-depth: 2 so the merge commit's first parent is present)`,
    );
  }
  const diff = git(["diff", "--name-only", base], repoRoot);
  if (!diff.ok) throw new Error(`git diff ${base} failed: ${diff.err.trim()}`);
  let goldenNow: string | null = null;
  try {
    goldenNow = readFileSync(resolve(repoRoot, ROLL_GOLDEN_PATH), "utf8");
  } catch {
    goldenNow = null;
  }
  return checkRollConfig({
    changedPaths: diff.out.split("\n").filter(Boolean),
    previous: rollConfigVersionAt(base, repoRoot),
    current: now.current,
    steps: now.steps,
    goldenBefore: rollGoldenAt(base, repoRoot),
    goldenNow,
  });
}

/** Repo-relative paths changed between `ref` and HEAD. */
export function changedPathsSince(ref: string, repoRoot: string): string[] {
  const diff = git(["diff", "--name-only", `${ref}..HEAD`], repoRoot);
  if (!diff.ok)
    throw new Error(`git diff ${ref}..HEAD failed — is the tag fetched (fetch-depth: 0)?`);
  return diff.out.split("\n").filter(Boolean);
}

/** Everything the release checks decided, for the manifest + logs. */
export interface ReleaseCheckResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly previousTag: string | null;
  readonly contractMigrations: boolean;
  /** What `meta.lastContractVersion` must be (see {@link expectedLastContractVersion}). */
  readonly lastContractVersion: string | null;
  /** #1894 — the shipped plugins the manifest names (empty when projecting them failed: an error). */
  readonly plugins: readonly ReleasePlugin[];
  /** #1910 — the releases withdrawn from automatic installs (`release-withdrawn.json`). */
  readonly withdrawn: readonly ReleaseWithdrawal[];
}

/**
 * Run every release-cut rule against HEAD for the declared `meta`.
 * Network: only the advisory lookup (skipped when there are none).
 */
export async function runReleaseChecks(
  meta: ReleaseMeta,
  opts: { repoRoot: string; repo: string; token?: string; fetch?: AdvisoryFetch },
): Promise<ReleaseCheckResult> {
  const errors = validateReleaseMetaShape(meta);
  const warnings: string[] = [];
  const previousTag = previousStableTag(readTags(opts.repoRoot), meta.version);

  const findings = lintMigrationsSince(previousTag, opts.repoRoot);
  const contractMigrations = findings.length > 0;
  if (contractMigrations && !meta.acknowledgeContractMigrations) {
    errors.push(
      `contract (destructive) migrations since ${previousTag}:\n${formatFindings(findings)}\n` +
        "Installs cannot take this release unattended. If that is intended, re-cut with the contract acknowledgement (release-cut input ack_contract_migrations / --ack-contract-migrations); otherwise move the destructive step to a later release (expand/contract).",
    );
  }

  // A migration numbered below one the previous release shipped would run
  // after it on upgraded installs but before it on fresh ones.
  for (const { file, head } of outOfOrderMigrationsSince(previousTag, opts.repoRoot)) {
    errors.push(
      `migration ${file} sorts below ${head}, which ${previousTag} already shipped: upgraded installs would apply it after ${head}, fresh installs before. Renumber it above ${head}.`,
    );
  }

  const infra = previousTag
    ? checkInfraContract({
        changedPaths: changedPathsSince(previousTag, opts.repoRoot),
        previous: infraContractVersionAt(previousTag, opts.repoRoot),
        current: INFRA_CONTRACT_VERSION,
        acknowledgeInfraNeutral: meta.acknowledgeInfraNeutral,
      })
    : { ok: true, changedPaths: [], message: "no previous stable tag" };
  if (!infra.ok) errors.push(infra.message);
  // #1993 — what a roll applies is versioned too: stepping stones depend on it.
  // The backstop of the per-PR rule (scripts/roll-config-check.ts).
  const roll = checkRollConfig({
    changedPaths: previousTag ? changedPathsSince(previousTag, opts.repoRoot) : [],
    previous: previousTag ? rollConfigVersionAt(previousTag, opts.repoRoot) : null,
    current: ROLL_CONFIG_VERSION,
    steps: ROLL_CONFIG_STEPS,
    goldenBefore: previousTag ? rollGoldenAt(previousTag, opts.repoRoot) : null,
    goldenNow: rollGoldenAt("HEAD", opts.repoRoot),
  });
  if (!roll.ok) errors.push(roll.message);
  else if (roll.refactor) warnings.push(roll.message);
  const infraBumped =
    previousTag !== null &&
    (infraContractVersionAt(previousTag, opts.repoRoot) ?? INFRA_CONTRACT_VERSION) <
      INFRA_CONTRACT_VERSION;

  const ownerAction = checkOwnerAction({
    breakingSubjects: breakingCommitsSince(previousTag, opts.repoRoot),
    ownerAction: meta.ownerAction,
  });
  if (ownerAction) errors.push(ownerAction);

  if (meta.advisories.length > 0) {
    errors.push(...(await verifyAdvisoriesPublished(meta.advisories, opts)));
  }
  if (meta.security && (contractMigrations || infraBumped)) {
    warnings.push(
      "security release with contract migrations or an infra contract bump: the manifest says security=true, but upgraders treat it as MANUAL (never auto-installed).",
    );
  }
  const lastContractVersion = expectedLastContractVersion({
    version: meta.version,
    contractMigrations,
    previousTag,
    previous: previousTag ? lastContractVersionAt(previousTag, opts.repoRoot) : null,
  });
  // #1894 — every shipped plugin's manifest goes into the signed manifest,
  // so the Owner can approve a changed one before installing.
  let plugins: ReleasePlugin[] = [];
  try {
    plugins = await shippedReleasePlugins(opts.repoRoot);
  } catch (e) {
    errors.push(
      `the shipped plugins cannot be described in the release manifest: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // #1910 — the withdrawal list goes into the signed manifest whole, and
  // only grows: compared with the list at the previous stable tag.
  let withdrawn: ReleaseWithdrawal[] = [];
  try {
    withdrawn = readWithdrawn(opts.repoRoot);
    const before = previousTag
      ? git(["show", `${previousTag}:${RELEASE_WITHDRAWN_PATH}`], opts.repoRoot)
      : null;
    errors.push(
      ...checkWithdrawn(withdrawn, meta.version, before?.ok ? parseWithdrawn(before.out) : null),
    );
  } catch (e) {
    errors.push(
      `${RELEASE_WITHDRAWN_PATH} cannot be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return {
    errors,
    warnings,
    previousTag,
    contractMigrations,
    lastContractVersion,
    plugins,
    withdrawn,
  };
}

/**
 * Sets the top-level `"version"` of a JSON manifest by editing the text, so
 * the file keeps the layout the repo's formatter gave it. Re-serialising with
 * `JSON.stringify(…, null, 2)` breaks short arrays onto one line per item,
 * which Biome rejects; that failed the v0.10.65 release gate's lint on the
 * Claude Code plugin manifest.
 *
 * @throws when the text has no `"version"` field to replace.
 */
export function setJsonVersionField(text: string, version: string): string {
  const pattern = /^(\s*"version":\s*)"[^"]*"/m;
  if (!pattern.test(text)) throw new Error('manifest has no "version" field to bump');
  return text.replace(pattern, `$1"${version}"`);
}
