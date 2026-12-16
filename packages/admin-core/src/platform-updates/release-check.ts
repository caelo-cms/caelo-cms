// SPDX-License-Identifier: MPL-2.0

/**
 * The release check: ask for the Caelo releases and keep the answer in
 * `release_check_cache` (singleton row): the newest stable release, which
 * `platform_updates.status` reads for Settings → Updates, the bell and the
 * AI's `get_caelo_version`, and the recent stable releases with their
 * publish dates, which the auto-update scheduler weighs (#1910: it installs
 * the newest one whose soak period is over).
 *
 * Two sources name the releases (#2021). GitHub's API is asked first. It
 * answers 60 unauthenticated requests an hour per address, and a Cloud Run
 * admin shares its outgoing addresses with other Google Cloud customers, so
 * GitHub refuses the check whenever they have used the hour up. Then the
 * check reads the release list in the public registry (shared
 * release-list.ts), which the release workflow writes from GitHub's list
 * after every release and which has no limit per address. A check that
 * either source answered is an answered check.
 *
 * Two callers share it:
 *   - the release-check worker, once at admin start and then hourly;
 *   - Settings → Updates' "Check now" (`checkReleasesNow`), which records
 *     its result through the human-only `platform_updates.check_now` op.
 *
 * The network call always happens OUTSIDE any database transaction
 * (`fetchLatestRelease`); only the cache write (`writeReleaseCheck`) runs in
 * one. A slow GitHub holding a pooled connection open is the
 * connection-pool exhaustion vector P21 ship 5 removed — see
 * release-check-worker.ts.
 */

import {
  type DatabaseAdapter,
  execute,
  type OperationRegistry,
  type QueryError,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import {
  CAELO_VERSION,
  type ExecutionContext,
  fetchReleaseList,
  isNewerVersion,
  OWNER_ACTION_MAX_CHARS,
  RELEASE_LIST_MAX,
  RELEASE_LIST_NOTES_MAX_CHARS,
  RELEASE_PLUGINS_MAX,
  type ReleaseArtifactDeps,
  type ReleaseListEntry,
  ReleasePluginSchema,
  releaseListFromGitHub,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type ManifestReader, readReleaseFacts, readUpdatePath } from "./release-facts.js";

/**
 * GitHub's list of releases, newest first. One request answers both what
 * Settings → Updates offers (the newest stable release) and what the
 * auto-update scheduler weighs (#1910); 30 covers
 * `AUTO_UPDATE_MAX_CANDIDATES` with room for pre-releases in between.
 */
export const GITHUB_RELEASES_URL =
  "https://api.github.com/repos/caelo-cms/caelo-cms/releases?per_page=30";
const FETCH_TIMEOUT_MS = 5_000;
/** At most this many recent releases are kept (`release_check_cache.recent_releases`). */
export const RECENT_RELEASES_MAX = RELEASE_LIST_MAX;
/** Settings → Updates shows an excerpt; the full notes stay on GitHub. */
const RELEASE_NOTES_MAX_CHARS = RELEASE_LIST_NOTES_MAX_CHARS;

/** Where a release check's answer came from (#2021). */
export type ReleaseListSource = "github" | "registry";

/**
 * A "Check now" click within this long of the last check (by anyone, or the
 * hourly worker) is refused: GitHub allows 60 unauthenticated API calls an
 * hour per IP, and a release does not appear more often than that.
 */
export const RELEASE_CHECK_COOLDOWN_MS = 60_000;

/** Why the check did not produce a release. */
export const RELEASE_CHECK_PROBLEMS = [
  "unreachable",
  "rate_limited",
  "http_error",
  "malformed",
] as const;

/**
 * #1910 — `release_check_cache.recent_releases`: the stable releases the
 * last check listed, newest first. Read back with this schema too (the
 * status and scheduler ops): a row that does not parse is a bug, never
 * "no releases".
 */
export const recentReleasesSchema = z
  .array(
    z
      .object({
        version: z.string().min(1).max(100),
        publishedAt: z.string().max(100).nullable(),
      })
      .strict(),
  )
  .max(RECENT_RELEASES_MAX);

/** Why a source gave no answer: a code, and the sentence for the page. */
const sourceFailureSchema = z
  .object({
    problem: z.enum(RELEASE_CHECK_PROBLEMS),
    message: z.string().min(1).max(500),
  })
  .strict();

/** Why a source gave no answer. */
type SourceFailure = z.infer<typeof sourceFailureSchema>;

const latestReleaseSchema = z
  .object({
    reached: z.literal(true),
    /**
     * #2021 — null: GitHub's API named the releases. Set: GitHub did not
     * answer, for this reason, and the release list in the registry named
     * them. `writeReleaseCheck` records it as the check's failure when that
     * list is older than what the install already knows.
     */
    githubFailure: sourceFailureSchema.nullable(),
    latestVersion: z.string().min(1).max(100),
    releaseUrl: z.string().max(2000).nullable(),
    releaseNotes: z.string().max(RELEASE_NOTES_MAX_CHARS).nullable(),
    publishedAt: z.string().max(100).nullable(),
    /**
     * #1910 — the stable releases the source listed, newest first, with
     * their publish dates (the newest one included).
     */
    recentReleases: recentReleasesSchema,
  })
  .strict();

const checkFailedSchema = sourceFailureSchema.extend({ reached: z.literal(false) }).strict();

/** #1993 — `release_check_cache.latest_update_path` and the status op's `updatePath`. */
export const updatePathSchema = z.union([
  z
    .object({
      via: z.array(z.string().max(64)).max(RECENT_RELEASES_MAX),
      /** The update stops at the last stone for the approval of these plugins' changes. */
      holdForPlugins: z.array(z.string().max(55)).max(RELEASE_PLUGINS_MAX).optional(),
    })
    .strict(),
  z.object({ blocked: z.string().min(1).max(2000) }).strict(),
]);

/** What the sources answered: the newest release, or why there is none. */
export type LatestReleaseOutcome =
  | z.infer<typeof latestReleaseSchema>
  | z.infer<typeof checkFailedSchema>;

/**
 * What one release check found: the newest release plus how it would be
 * installed (#817), or why there is none.
 */
export const releaseCheckOutcomeSchema = z.discriminatedUnion("reached", [
  latestReleaseSchema
    .extend({
      /**
       * The release raises the infrastructure contract over the running
       * release (its manifest vs the running release's), so the in-admin
       * upgrader cannot install it. null = not known (a manifest could not
       * be read) or nothing to install. Display only: the upgrader job
       * re-decides from the signed manifest before it changes anything.
       */
      infraChange: z.boolean().nullable(),
      /**
       * #868 — the release manifest's `ownerAction`: what the Owner has to
       * do for the release's breaking change, in one sentence. null = none
       * declared, the manifest could not be read, or nothing to install.
       */
      ownerAction: z.string().min(1).max(OWNER_ACTION_MAX_CHARS).nullable(),
      /**
       * #1894 — the release manifest's shipped plugins (their manifests and
       * digests), so Settings → Updates can show what the release changes
       * of each and the Owner can approve it before installing. null = the
       * manifest names none (a release before #1894), could not be read,
       * or nothing to install.
       */
      plugins: z.array(ReleasePluginSchema).max(RELEASE_PLUGINS_MAX).nullable(),
      /**
       * #1993 — the way to the release from the running one (release-facts.ts
       * `readUpdatePath`): the stepping stones the update installs first,
       * or why there is none. null = not known, or nothing to install.
       * Display only: the update job decides from the signed manifests.
       */
      updatePath: updatePathSchema.nullable().optional(),
    })
    .strict(),
  checkFailedSchema,
]);

/** Output of `predictReleaseRoute`; input of `writeReleaseCheck`. */
export type ReleaseCheckOutcome = z.infer<typeof releaseCheckOutcomeSchema>;

/** The `fetch` shape the check needs — injectable for tests and the e2e stand-in. */
export type ReleaseFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Reads the release list from the registry (#2021); why not when it cannot.
 * Injectable for tests and the e2e stand-in.
 */
export type ReleaseListReader = () => Promise<
  | { readonly ok: true; readonly releases: readonly ReleaseListEntry[] }
  | { readonly ok: false; readonly message: string }
>;

/** A {@link ReleaseListReader} over the public registry. */
export function registryReleaseListReader(deps: ReleaseArtifactDeps): ReleaseListReader {
  return async () => {
    const r = await fetchReleaseList(deps);
    return r.ok ? { ok: true, releases: r.list.releases } : { ok: false, message: r.error.message };
  };
}

/** Options for `fetchLatestRelease`. */
export interface FetchLatestReleaseOpts {
  /**
   * Defaults to Caelo's GitHub releases list ({@link GITHUB_RELEASES_URL}).
   * Setting it turns the registry's release list off (`readReleaseList`).
   */
  readonly url?: string;
  /** Defaults to the global `fetch`. */
  readonly fetchImpl?: ReleaseFetch;
  /**
   * #2021 — the release list in the registry, read when GitHub does not
   * answer. Omitted, or with `url` set: GitHub is the only source (a fork
   * that points `url` at its own releases must not be offered Caelo's).
   */
  readonly readReleaseList?: ReleaseListReader;
}

/** GitHub's rate-limit answer: 403/429 with no requests left. */
function rateLimitMessage(res: Response): string | null {
  const limited =
    res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
  if (!limited) return null;
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  const when =
    Number.isFinite(reset) && reset > 0
      ? ` until ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC`
      : " for a while";
  return `GitHub is limiting how often this server may ask${when}. Caelo checks again by itself every hour.`;
}

/** The check's failure when a source's answer names no stable release. */
const namedNoRelease = (who: string): LatestReleaseOutcome => ({
  reached: false,
  problem: "malformed",
  message: `${who} answer to the release check named no release. Try again later.`,
});

/**
 * The outcome of a check whose source listed `releases` (newest first).
 * `githubFailure`: null for GitHub's own answer, GitHub's failure for the
 * registry's list.
 */
function outcomeOf(
  releases: readonly ReleaseListEntry[],
  githubFailure: SourceFailure | null,
): LatestReleaseOutcome | null {
  const newest = releases[0];
  if (newest === undefined) return null;
  return {
    reached: true,
    githubFailure,
    latestVersion: newest.version.slice(0, 100),
    releaseUrl: newest.url,
    releaseNotes: newest.notes === null ? null : newest.notes.slice(0, RELEASE_NOTES_MAX_CHARS),
    publishedAt: newest.publishedAt,
    recentReleases: releases
      .slice(0, RECENT_RELEASES_MAX)
      .map((r) => ({ version: r.version.slice(0, 100), publishedAt: r.publishedAt })),
  };
}

/** Ask GitHub's API for the releases. Never throws. */
async function askGitHub(opts: FetchLatestReleaseOpts): Promise<LatestReleaseOutcome> {
  const doFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  let res: Response;
  try {
    res = await doFetch(opts.url ?? GITHUB_RELEASES_URL, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return {
      reached: false,
      problem: "unreachable",
      message: timedOut
        ? "GitHub did not answer within 5 seconds. Try again in a few minutes."
        : "Could not reach GitHub from this server. Check its internet access, or try again in a few minutes.",
    };
  }
  const limited = rateLimitMessage(res);
  if (limited) return { reached: false, problem: "rate_limited", message: limited };
  if (!res.ok) {
    return {
      reached: false,
      problem: "http_error",
      message: `GitHub answered the release check with HTTP ${res.status}. Try again in a few minutes.`,
    };
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return {
      reached: false,
      problem: "malformed",
      message: "GitHub's answer to the release check was not readable. Try again later.",
    };
  }
  // The list GitHub answers; one release object is what a `url` pointing at
  // a single release (`/releases/latest` of a fork) answers.
  return outcomeOf(releaseListFromGitHub(json), null) ?? namedNoRelease("GitHub's");
}

/**
 * Ask for the releases: the newest stable one, and the recent stable ones
 * with their publish dates (#1910). GitHub first; when it does not answer
 * and `readReleaseList` is given, the release list in the registry (#2021).
 * Never throws and never touches the database: a failure comes back as
 * `{ reached: false, problem, message }` with a sentence the page can show
 * as it is. When neither source answered, that is GitHub's failure (it says
 * when GitHub's limit ends) plus why the registry's list could not be read.
 *
 * With `url` set the list is never read, whatever reader was passed: the
 * list names Caelo's releases, and a check pointed at other releases must
 * not be answered with them.
 */
export async function fetchLatestRelease(
  opts: FetchLatestReleaseOpts = {},
): Promise<LatestReleaseOutcome> {
  const github = await askGitHub(opts);
  if (github.reached || opts.readReleaseList === undefined || opts.url !== undefined) {
    return github;
  }
  const listed = await opts.readReleaseList();
  const fromList = listed.ok
    ? outcomeOf(listed.releases, { problem: github.problem, message: github.message })
    : null;
  if (fromList !== null) return fromList;
  const why = listed.ok ? "it names no release" : listed.message;
  return {
    ...github,
    message: `${github.message} Caelo's own release list could not be read either: ${why}`.slice(
      0,
      500,
    ),
  };
}

/** What {@link predictReleaseRoute} needs: where manifests come from, and the install's provider. */
export interface RoutePredictionOpts {
  /** Reads release manifests from the registry (release-facts.ts). */
  readonly readManifest: ManifestReader;
  /** `CAELO_PROVIDER` as Settings → Updates resolves it (`self-hosted` has no cloud setup to change). */
  readonly provider: string | undefined;
}

/**
 * Add the route to a release the check found (#817): does it raise the
 * infrastructure contract over the running release? Reads the manifests
 * over the network, so it runs outside any transaction like the fetch. The
 * same comparison the auto-update scheduler makes (`readReleaseFacts`), so
 * the page and the scheduler never disagree about a release.
 */
export async function predictReleaseRoute(
  outcome: LatestReleaseOutcome,
  opts: RoutePredictionOpts,
): Promise<ReleaseCheckOutcome> {
  if (!outcome.reached) return outcome;
  // Not newer than what runs: there is no install to route.
  if (!isNewerVersion(outcome.latestVersion, CAELO_VERSION)) {
    return { ...outcome, infraChange: null, ownerAction: null, plugins: null, updatePath: null };
  }
  const facts = await readReleaseFacts(
    {
      installedVersion: CAELO_VERSION,
      targetVersion: outcome.latestVersion,
      provider: opts.provider,
    },
    opts.readManifest,
  );
  // The reader caches manifests, so this is the one readReleaseFacts fetched.
  const target = await opts.readManifest(outcome.latestVersion);
  // #1993 — which releases the update installs on the way, from the list
  // the check just read.
  const updatePath = await readUpdatePath(
    {
      installedVersion: CAELO_VERSION,
      targetVersion: outcome.latestVersion,
      provider: opts.provider,
      releases: outcome.recentReleases.map((r) => r.version),
    },
    opts.readManifest,
  );
  return {
    ...outcome,
    infraChange: "unavailable" in facts ? null : facts.infraChange,
    ownerAction: target.ok ? (target.manifest.ownerAction ?? null) : null,
    plugins: target.ok ? (target.manifest.plugins ?? null) : null,
    updatePath,
  };
}

/** What {@link writeReleaseCheck} did. */
export type ReleaseCheckWrite =
  /** Nothing: the previous check is younger than `onlyIfOlderThanMs`. */
  | { readonly wrote: false }
  /** The release and the list. */
  | { readonly wrote: true; readonly failure: null; readonly latestVersion: string }
  /** Only that the check failed, and why. */
  | { readonly wrote: true; readonly failure: SourceFailure; readonly latestVersion: null };

/**
 * #2021 — is the registry's list older than what the install already knows?
 *
 * The list is GitHub's list as it was when the release workflow last wrote
 * it, so it can lag: in the minutes between a GitHub Release and the job
 * that writes the list, or for as long as that job has failed. A check that
 * GitHub answered may already have stored a newer release. Taken as an
 * answer, the older list would take that update away from Settings →
 * Updates and from the scheduler, which is what a failed check must never
 * do. So it is no answer: the check failed for GitHub's reason, and the
 * cache keeps what it knows.
 *
 * Decided on the locked row, so a check that stores a newer release at the
 * same moment cannot be overwritten either.
 *
 * @returns the failure to record instead, or null when the answer stands
 */
async function olderThanKnown(
  tx: TransactionRunner,
  outcome: Extract<ReleaseCheckOutcome, { reached: true }>,
): Promise<SourceFailure | null> {
  // GitHub's own answer is the newest there is.
  if (outcome.githubFailure === null) return null;
  const rows = (await tx.execute(sql`
    SELECT latest_version FROM release_check_cache WHERE id = 1 FOR UPDATE
  `)) as unknown as { latest_version: string | null }[];
  const known = rows[0]?.latest_version ?? null;
  if (known === null || !isNewerVersion(known, outcome.latestVersion)) return null;
  return {
    problem: outcome.githubFailure.problem,
    message:
      `${outcome.githubFailure.message} Caelo's own release list names v${outcome.latestVersion} as the newest release, older than v${known}, which this install already knows, so it was not used.`.slice(
        0,
        500,
      ),
  };
}

/**
 * Store one check's result in the cache.
 *
 * A check that got an answer stores the release and the list, with the time
 * they were read (`listed_at`). A check that failed stores only that it
 * failed, when and why (#2021): the release and the list the last answer
 * held stay, so an update the install knows stays installable and the
 * scheduler's list is not lost to one refused request. Cleared, as it was
 * before, an install with three newer releases out showed "Last check
 * failed" and no update. The page never reads "Up to date" from a list a
 * failed check left behind: `platform_updates.status` says both when the
 * list was read and that the last check failed.
 *
 * Both stamp `fetched_at`, the time of the last attempt.
 *
 * An answer from the registry's list that is older than the release the
 * cache holds is stored as a failed check too (#2021, `olderThanKnown`).
 *
 * `onlyIfOlderThanMs`: write only when the previous check is at least that
 * old (the "Check now" cooldown, decided inside the same transaction so two
 * simultaneous clicks cannot both write).
 *
 * @returns whether it wrote, and what: the answer, or a failure
 */
export async function writeReleaseCheck(
  tx: TransactionRunner,
  outcome: ReleaseCheckOutcome,
  onlyIfOlderThanMs?: number,
): Promise<ReleaseCheckWrite> {
  const cooldown =
    onlyIfOlderThanMs === undefined
      ? sql`true`
      : sql`fetched_at <= now() - (${Math.round(onlyIfOlderThanMs)}::int * interval '1 millisecond')`;
  const recordFailure = async (failure: SourceFailure): Promise<ReleaseCheckWrite> => {
    const failed = (await tx.execute(sql`
      UPDATE release_check_cache
         SET failed_at      = now(),
             failed_problem = ${failure.problem},
             failed_message = ${failure.message},
             fetched_at     = now()
       WHERE id = 1 AND ${cooldown}
       RETURNING id
    `)) as unknown as { id: number }[];
    return failed.length > 0
      ? {
          wrote: true,
          failure: { problem: failure.problem, message: failure.message },
          latestVersion: null,
        }
      : { wrote: false };
  };
  if (!outcome.reached) return recordFailure(outcome);
  const stale = await olderThanKnown(tx, outcome);
  if (stale !== null) return recordFailure(stale);
  const updatePath = outcome.updatePath ?? null;
  const rows = (await tx.execute(sql`
    UPDATE release_check_cache
       SET latest_version = ${outcome.latestVersion},
           release_url    = ${outcome.releaseUrl},
           release_notes  = ${outcome.releaseNotes},
           published_at   = ${outcome.publishedAt}::timestamptz,
           latest_infra_change = ${outcome.infraChange}::boolean,
           latest_owner_action = ${outcome.ownerAction},
           latest_plugins = (${outcome.plugins === null ? null : JSON.stringify(outcome.plugins)}::text)::jsonb,
           latest_update_path = (${updatePath === null ? null : JSON.stringify(updatePath)}::text)::jsonb,
           recent_releases = (${JSON.stringify(outcome.recentReleases)}::text)::jsonb,
           infra_change_from   = ${CAELO_VERSION},
           listed_at      = now(),
           failed_at      = NULL,
           failed_problem = NULL,
           failed_message = NULL,
           fetched_at     = now()
     WHERE id = 1 AND ${cooldown}
     RETURNING id
  `)) as unknown as { id: number }[];
  return rows.length > 0
    ? { wrote: true, failure: null, latestVersion: outcome.latestVersion }
    : { wrote: false };
}

/**
 * Milliseconds until "Check now" may run again, 0 when it may run now.
 * `checkedAt` null = never checked.
 */
export function releaseCheckCooldownMs(checkedAt: string | null, now: Date): number {
  if (checkedAt === null) return 0;
  const since = now.getTime() - new Date(checkedAt).getTime();
  // A clock that puts the last check in the future still waits one cooldown.
  if (since < 0) return RELEASE_CHECK_COOLDOWN_MS;
  return Math.max(0, RELEASE_CHECK_COOLDOWN_MS - since);
}

/** The sentence a refused "Check now" shows. */
export function releaseCheckCooldownMessage(remainingMs: number): string {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return `Caelo checked for new releases less than a minute ago. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`;
}

/** Result of `checkReleasesNow`. */
export type CheckReleasesNowResult =
  | {
      readonly ok: true;
      readonly latestVersion: string;
      /** #2021 — `registry`: GitHub did not answer, the registry's list did. */
      readonly source: ReleaseListSource;
    }
  | {
      readonly ok: false;
      readonly kind: "cooldown" | "check_failed" | "op_failed";
      readonly message: string;
    };

/** Options for `checkReleasesNow`. */
export interface CheckReleasesNowOpts extends FetchLatestReleaseOpts, RoutePredictionOpts {
  readonly registry: OperationRegistry;
  readonly adapter: DatabaseAdapter;
  /** The human who clicked "Check now". */
  readonly ctx: ExecutionContext;
  /** Clock for the cooldown; defaults to now. */
  readonly now?: Date;
}

function errorMessage(error: QueryError, fallback: string): string {
  if (error.kind === "RateLimited") {
    return releaseCheckCooldownMessage(error.retryAfterMs ?? RELEASE_CHECK_COOLDOWN_MS);
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message !== "" ? message : fallback;
}

/**
 * "Check now" on Settings → Updates: run the release check immediately.
 *
 *   1. read when the last check ran (`platform_updates.status`) and refuse
 *      within the cooldown — before any request goes to GitHub;
 *   2. ask GitHub (the registry's list when GitHub does not answer), and
 *      read the release's manifest for its route, outside any transaction;
 *   3. record the result with `platform_updates.check_now` (permission,
 *      cooldown re-checked in its transaction, audit).
 */
export async function checkReleasesNow(
  opts: CheckReleasesNowOpts,
): Promise<CheckReleasesNowResult> {
  const { registry, adapter, ctx } = opts;
  const status = await execute(registry, adapter, ctx, "platform_updates.status", {});
  if (!status.ok) {
    return {
      ok: false,
      kind: "op_failed",
      message: errorMessage(status.error, "Could not read when Caelo last checked for releases."),
    };
  }
  const { checkedAt } = status.value as { checkedAt: string | null };
  const wait = releaseCheckCooldownMs(checkedAt, opts.now ?? new Date());
  if (wait > 0) return { ok: false, kind: "cooldown", message: releaseCheckCooldownMessage(wait) };

  const outcome = await predictReleaseRoute(await fetchLatestRelease(opts), opts);
  const recorded = await execute(registry, adapter, ctx, "platform_updates.check_now", {
    outcome,
  });
  if (!recorded.ok) {
    return {
      ok: false,
      kind: recorded.error.kind === "RateLimited" ? "cooldown" : "op_failed",
      message: errorMessage(recorded.error, "Could not save the release check."),
    };
  }
  if (!outcome.reached) return { ok: false, kind: "check_failed", message: outcome.message };
  // The registry's list was older than what the install knows (`olderThanKnown`).
  const { failureMessage } = recorded.value as { failureMessage: string | null };
  if (failureMessage !== null) return { ok: false, kind: "check_failed", message: failureMessage };
  return {
    ok: true,
    latestVersion: outcome.latestVersion,
    source: outcome.githubFailure === null ? "github" : "registry",
  };
}
