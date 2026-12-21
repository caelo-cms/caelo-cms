// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #696 Phase 0 — what this install runs and what the newest Caelo
 * release is, for Settings → Updates, the bell's release notice and the
 * AI's `get_caelo_version` tool.
 *
 * Read-only and open to the AI: the AI may *tell* the operator an update
 * exists and where to install it, never install one (CLAUDE.md §2, #696
 * maintainer decision 3). Installing happens outside the Query API today
 * (the Owner runs the provisioning CLI); the Phase 2 install ops will be
 * human-only.
 *
 * The newest release comes from `release_check_cache`, which the
 * release-check worker fills once an hour, from GitHub or, when GitHub does
 * not answer, from the release list in the registry (#2021) — no network
 * inside this op's transaction (see release-check-worker.ts for why). "Check
 * now" on the page asks first, outside any transaction, and records the
 * answer with `platform_updates.check_now` (platform-updates/release-check.ts).
 */

import { defineOperation } from "@caelo-cms/query-api";
import { CAELO_VERSION, err, isNewerVersion, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAuditFromCtx } from "../audit.js";
import {
  RELEASE_CHECK_COOLDOWN_MS,
  RELEASE_CHECK_PROBLEMS,
  recentReleasesSchema,
  releaseCheckCooldownMessage,
  releaseCheckOutcomeSchema,
  updatePathSchema,
  writeReleaseCheck,
} from "../platform-updates/release-check.js";
import { missingPermissions } from "./_approver-permission.js";

/** Where the Owner installs updates. One constant so the bell, the op and the AI agree. */
export const UPDATES_PATH = "/settings/updates";

const platformUpdateStatus = z.object({
  /** The release this admin runs. */
  installedVersion: z.string(),
  /**
   * The newest stable release the last answered check found, or null when
   * no check has got an answer yet. A check that fails keeps it (#2021):
   * `checkFailure` says so, `listedAt` how old it is.
   */
  latestVersion: z.string().nullable(),
  upgradeAvailable: z.boolean(),
  releaseUrl: z.string().nullable(),
  /** The newest release's notes (GitHub Markdown, as published), or null. */
  releaseNotes: z.string().nullable(),
  publishedAt: z.string().nullable(),
  /** When the release check last ran (answered or not); null when it has never run since the admin was installed. */
  checkedAt: z.string().nullable(),
  /**
   * #2021 — when the release above and the list below were read: the last
   * check that got an answer. null when none has, or when its time is not
   * recorded (a list an older release stored).
   */
  listedAt: z.string().nullable(),
  /**
   * #2021 — the last check failed: when, why as a code, and the sentence for
   * the page. null when it got an answer, or none ran. While it is set,
   * "no newer release" is not known, only "none as of `listedAt`".
   */
  checkFailure: z
    .object({
      at: z.string(),
      problem: z.enum(RELEASE_CHECK_PROBLEMS),
      message: z.string(),
    })
    .nullable(),
  /**
   * #1910 — the stable releases the last answered check listed, newest
   * first, with their publish dates; null when none has, or it predates the
   * list. The auto-update scheduler weighs those newer than this install,
   * and only while the last check got an answer (`autoInstallList`).
   */
  recentReleases: recentReleasesSchema.nullable(),
  /**
   * The newest release raises the infrastructure contract over the running
   * release, so the in-admin upgrader cannot install it (#817; read from the
   * release manifests by the release check). null = not known, or no newer
   * release. Display only: the upgrader job decides from the signed manifest.
   */
  infraChange: z.boolean().nullable(),
  /**
   * #868 — what the Owner has to do for the newest release's breaking
   * change, from its release manifest (`ownerAction`); null when it
   * declares none, it is not known, or there is no newer release.
   */
  ownerAction: z.string().nullable(),
  /**
   * #1993 — the way from the running release to the newest one: the
   * stepping stones the update installs first (`via`, empty when it applies
   * directly), or why there is none (`blocked`). null = not known, or no
   * newer release. Display only: the update job decides from the signed
   * manifests.
   */
  updatePath: updatePathSchema.nullable(),
  /** Admin path where the Owner installs updates. */
  updatesPath: z.literal(UPDATES_PATH),
});

/** Output of `platform_updates.status`. */
export type PlatformUpdateStatus = z.infer<typeof platformUpdateStatus>;

export const platformUpdateStatusOp = defineOperation({
  name: "platform_updates.status",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: platformUpdateStatus,
  handler: async (_ctx, _input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT latest_version,
             release_url,
             release_notes,
             to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
             -- The migration seeds the singleton with the epoch: "never checked".
             CASE WHEN fetched_at > 'epoch'::timestamptz
                  THEN to_char(fetched_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
             END AS checked_at,
             -- A failure counts while no later check got an answer: an
             -- older release's answered check stamps fetched_at alone.
             (failed_at IS NOT NULL AND failed_at >= fetched_at) AS check_failed,
             to_char(failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS failed_at,
             failed_problem,
             failed_message,
             -- When the stored release was read: by the last answered
             -- check, which is the last attempt unless that one failed.
             to_char((CASE WHEN latest_version IS NULL THEN NULL
                           WHEN failed_at IS NOT NULL AND failed_at >= fetched_at THEN listed_at
                           ELSE fetched_at END) AT TIME ZONE 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS listed_at,
             latest_infra_change,
             infra_change_from,
             latest_owner_action,
             recent_releases,
             latest_update_path
        FROM release_check_cache
       WHERE id = 1
    `)) as unknown as {
      latest_version: string | null;
      release_url: string | null;
      release_notes: string | null;
      published_at: string | null;
      checked_at: string | null;
      check_failed: boolean;
      failed_at: string | null;
      failed_problem: (typeof RELEASE_CHECK_PROBLEMS)[number] | null;
      failed_message: string | null;
      listed_at: string | null;
      latest_infra_change: boolean | null;
      infra_change_from: string | null;
      latest_owner_action: string | null;
      recent_releases: unknown;
      latest_update_path: unknown;
    }[];
    const r = rows[0];
    if (!r) {
      // Migration 0053 seeds the row; without it the release check has
      // nowhere to write, which is a broken install, not "no update".
      return err({
        kind: "HandlerError",
        operation: "platform_updates.status",
        message:
          "release_check_cache has no row (id = 1); migration 0053 seeds it — re-run the database migrations.",
      });
    }
    const upgradeAvailable =
      r.latest_version !== null && isNewerVersion(r.latest_version, CAELO_VERSION);
    const recent =
      r.recent_releases === null ? null : recentReleasesSchema.safeParse(r.recent_releases);
    if (recent !== null && !recent.success) {
      return err({
        kind: "HandlerError",
        operation: "platform_updates.status",
        message: `release_check_cache.recent_releases does not parse (${recent.error.issues[0]?.message ?? "invalid"}); "Check now" on Settings → Updates rewrites it.`,
      });
    }
    const path =
      r.latest_update_path === null ? null : updatePathSchema.safeParse(r.latest_update_path);
    if (path !== null && !path.success) {
      return err({
        kind: "HandlerError",
        operation: "platform_updates.status",
        message: `release_check_cache.latest_update_path does not parse (${path.error.issues[0]?.message ?? "invalid"}); "Check now" on Settings → Updates rewrites it.`,
      });
    }
    return ok({
      installedVersion: CAELO_VERSION,
      latestVersion: r.latest_version,
      upgradeAvailable,
      releaseUrl: r.release_url,
      releaseNotes: r.release_notes,
      publishedAt: r.published_at,
      checkedAt: r.checked_at,
      listedAt: r.listed_at,
      checkFailure:
        r.check_failed && r.failed_at && r.failed_problem && r.failed_message
          ? { at: r.failed_at, problem: r.failed_problem, message: r.failed_message }
          : null,
      recentReleases: recent === null ? null : recent.data,
      // Decided against another release (the install was upgraded since the
      // check): not known for this one until the next check.
      infraChange:
        upgradeAvailable && r.infra_change_from === CAELO_VERSION ? r.latest_infra_change : null,
      ownerAction: upgradeAvailable ? r.latest_owner_action : null,
      // Judged from another release (the install was upgraded since the
      // check): not known for this one until the next check.
      updatePath:
        upgradeAvailable && r.infra_change_from === CAELO_VERSION && path !== null
          ? path.data
          : null,
      updatesPath: UPDATES_PATH,
    });
  },
});

export const platformUpdatesCheckNowOp = defineOperation({
  name: "platform_updates.check_now",
  readScope: "request",
  // Why human-only: the "Check now" button on Settings → Updates. The AI
  // already reads the cached answer through get_caelo_version, and the
  // hourly release-check worker keeps that cache fresh; an AI-triggered
  // check would only spend this server's 60-an-hour GitHub API quota.
  actorScope: ["human"],
  database: "cms_admin",
  input: z.object({ outcome: releaseCheckOutcomeSchema }).strict(),
  output: z.object({
    recorded: z.literal(true),
    /** The newest release the check stored; null when it stored a failure. */
    latestVersion: z.string().nullable(),
    /** Why the check counts as failed, as stored; null when it got an answer. */
    failureMessage: z.string().nullable(),
  }),
  handler: async (ctx, input, tx) => {
    const op = "platform_updates.check_now";
    const { outcome } = input;
    // `source` (#2021): GitHub, or the registry's list because GitHub did
    // not answer.
    const fromList = outcome.reached && outcome.githubFailure !== null;
    const auditInput = outcome.reached
      ? {
          reached: true,
          latestVersion: outcome.latestVersion,
          source: fromList ? "registry" : "github",
        }
      : { reached: false, problem: outcome.problem };
    // Whoever may open Settings → Updates may refresh what it shows: the
    // check changes nothing but the cache (the page guards the same).
    const missing = await missingPermissions(tx, ctx.actorId, ["settings.read"]);
    if (missing.length > 0) {
      const message =
        "permission_denied: checking for Caelo releases needs the settings.read permission; your role does not have it.";
      await recordAuditFromCtx(tx, ctx, {
        operation: op,
        input: auditInput,
        succeeded: false,
        resultSummary: message,
      });
      return err({ kind: "HandlerError" as const, operation: op, message });
    }
    const write = await writeReleaseCheck(tx, outcome, RELEASE_CHECK_COOLDOWN_MS);
    if (!write.wrote) {
      // Another check (a second click, another Owner, the hourly worker)
      // landed inside the cooldown since the caller looked.
      const rows = (await tx.execute(sql`
        SELECT GREATEST(0, ${RELEASE_CHECK_COOLDOWN_MS}::int
                 - (EXTRACT(EPOCH FROM (now() - fetched_at)) * 1000)::int) AS remaining_ms
          FROM release_check_cache WHERE id = 1
      `)) as unknown as { remaining_ms: number }[];
      const row = rows[0];
      if (!row) {
        return err({
          kind: "HandlerError" as const,
          operation: op,
          message:
            "release_check_cache has no row (id = 1); migration 0053 seeds it — re-run the database migrations.",
        });
      }
      const retryAfterMs = Number(row.remaining_ms) || RELEASE_CHECK_COOLDOWN_MS;
      await recordAuditFromCtx(tx, ctx, {
        operation: op,
        input: auditInput,
        succeeded: false,
        resultSummary: releaseCheckCooldownMessage(retryAfterMs),
      });
      return err({ kind: "RateLimited" as const, operation: op, retryAfterMs });
    }
    await recordAuditFromCtx(tx, ctx, {
      operation: op,
      input: auditInput,
      succeeded: true,
      // A failure is the check's own, or the registry's list being older
      // than the release the cache holds (#2021).
      resultSummary:
        write.failure !== null
          ? `check failed (${write.failure.problem}): ${write.failure.message}`.slice(0, 200)
          : fromList
            ? `newest release v${write.latestVersion} (from the registry's release list; GitHub did not answer)`
            : `newest release v${write.latestVersion}`,
    });
    return ok({
      recorded: true as const,
      latestVersion: write.latestVersion,
      failureMessage: write.failure?.message ?? null,
    });
  },
});
