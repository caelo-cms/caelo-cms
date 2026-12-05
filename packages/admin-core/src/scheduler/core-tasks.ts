// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1140 category B — the core maintenance tasks of the scheduler
 * tick, with their cadences (the maintainer's due-table defaults of
 * 2026-10-26, kept as they were on the in-process timers):
 *
 * | Task                         | Cadence     |
 * |------------------------------|-------------|
 * | projection outbox backstop   | every tick  |
 * | redirect sync retry          | every tick  |
 * | bug forwarding (send)        | every tick  |
 * | reporting jobs (#1359)       | every tick  |
 * | search engine notify retry   | every tick  |
 * | content-feed full passes     | every tick  |
 * | plugin collect (#1893)       | 5 minutes   |
 * | plugin-data build (#1155)    | 5 minutes   |
 * | update scheduler             | 15 minutes  |
 * | release check                | hourly      |
 * | login rate-limit GC          | hourly      |
 * | change journal GC            | hourly      |
 * | bug forwarding (status)      | 6 hours     |
 * | plugin retention (#1893)     | daily       |
 * | proposal + staging-bucket GC | daily       |
 * | chat-image GC                | daily       |
 * | reporting-job rows GC        | daily       |
 * | audit facts parts GC (#1885) | daily       |
 *
 * Every-tick tasks come first: they are cheap, and the order decides which
 * tasks wait when a tick's budget runs out.
 *
 * None of these builds or publishes production (CLAUDE.md §2, one path to
 * live; scripts/no-automatic-production-deploy.test.ts pins it). The
 * plugin-data build republishes the live build with fresher plugin-owned
 * regions only (#1155).
 */

import {
  type PassSlice,
  pluginHostBootstrapped,
  runContentFeedPasses,
  runPluginCollect,
  runPluginRetention,
} from "@caelo-cms/plugin-host";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { BugIntakeClient } from "../bug-forwarding/client.js";
import {
  BUG_STATUS_REFRESH_SECONDS,
  forwardDueReports,
  refreshClusterStatus,
} from "../bug-forwarding/worker.js";
import { sweepChangeJournal } from "../change-journal-gc-worker.js";
import { sweepChatImagesOnce } from "../chat-image-gc-worker.js";
import { runCollectionsGc } from "../collections/gc.js";
import { sweepExpiredDataUploads } from "../data-imports/uploads-gc.js";
import {
  AUTO_UPDATE_TICK_MS,
  type AutoUpdateSchedulerOpts,
  runAutoUpdateTick,
} from "../platform-updates/scheduler.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { sweepStaleProposals } from "../proposal-gc-worker.js";
import type { PublicProjectionPublisher } from "../public-projection.js";
import { sweepFactParts } from "../quality/fact-parts-gc.js";
import { sweepExpiredRateLimitBuckets } from "../rate-limit-gc-worker.js";
import { retryRedirectSync } from "../redirect-sync-worker.js";
import { type ReleaseCheckOpts, runReleaseCheck } from "../release-check-worker.js";
import { runReportingJobBackstop, sweepFinishedReportingJobs } from "../reporting-jobs/backstop.js";
import { startReportingJob } from "../reporting-jobs/launcher.js";
import { sendSearchNotifications } from "../search-feed/notify.js";
import { drainAllStageChanges } from "../stage/build-record.js";
import { DEFAULT_TASK_LEASE_SECONDS, type ScheduledTask } from "./task.js";

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** What the core tasks need from the admin process. */
export interface CoreTaskDeps {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
  /** The process's projection publisher; null until the plugin host booted it. */
  readonly projectionPublisher: () => PublicProjectionPublisher | null;
  readonly bugIntake: BugIntakeClient;
  /**
   * The release check's manifest reader and provider; null leaves the task
   * out (`CAELO_RELEASE_CHECK=off`: test runs seed the cache themselves).
   */
  readonly releaseCheck: Omit<ReleaseCheckOpts, "adapter"> | null;
  /**
   * The update scheduler's upgrader, converge job and manifest reader; null
   * leaves the task out (`CAELO_UPDATE_SCHEDULER=off` for test runs).
   */
  readonly autoUpdate: Omit<AutoUpdateSchedulerOpts, "adapter" | "registry"> | null;
}

/** Epic #1893 — how long one tick collects visitor rows (and prunes them, daily). */
export const PLUGIN_COLLECT_SLICE_MS = 90_000;

/** #1843 — how long one tick works on the content feed's full passes. */
export const CONTENT_FEED_SLICE_MS = 90_000;

/** One line for the tick's answer; throws when a handler failed (the task row says so). */
function describePassSlice(r: PassSlice): string | undefined {
  const parts = [
    ...Object.entries(r.delivered).map(([slug, n]) => `${slug}: ${n} page(s)`),
    ...r.finished.map((slug) => `${slug}: caught up`),
  ];
  if (r.waitingForStage) parts.push("waiting for the next Stage to read the pages");
  const failed = Object.entries(r.failed);
  if (failed.length > 0)
    throw new Error(
      `${failed.map(([slug, e]) => `${slug}: ${e}`).join("; ")}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`,
    );
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** Build a task, defaulting its lease. */
function task(
  name: string,
  everySeconds: number,
  run: () => Promise<string | undefined>,
  leaseSeconds = DEFAULT_TASK_LEASE_SECONDS,
): ScheduledTask {
  return { key: `core:${name}`, cadence: { everySeconds }, leaseSeconds, run };
}

/** The core maintenance tasks, in tick order. */
export function coreScheduledTasks(deps: CoreTaskDeps): ScheduledTask[] {
  const { adapter, registry } = deps;
  const bug = { adapter, registry, client: deps.bugIntake };
  const tasks: ScheduledTask[] = [
    task("projection-backstop", 0, async () => {
      const publisher = deps.projectionPublisher();
      // The plugin host boots the publisher before any request runs (the
      // tick's request waits for it); none means that boot failed, which
      // the boot logged. Reported here too so the task row says so.
      if (!publisher)
        throw new Error(
          "the projection publisher did not start (see [hooks] plugin host boot errors)",
        );
      const report = await publisher.backstop();
      if (report.drained === 0) return undefined;
      // #1329 — per public database. The backstop republishes what the
      // outbox marks; it never freezes or points a release (only a Stage or
      // Publish live does, scripts/no-automatic-production-deploy.test.ts).
      const parts = Object.entries(report.sections)
        .filter(([, sections]) => sections.length > 0)
        .map(([target, sections]) => `${target}: ${sections.join(", ")}`);
      return `published ${parts.length > 0 ? parts.join("; ") : "nothing"}`;
    }),
    task("redirect-sync-retry", 0, async () => {
      const behind = await retryRedirectSync({ adapter, registry });
      if (behind > 0)
        throw new Error(`${behind} target(s) still not live (Settings → Redirects shows why)`);
      return undefined;
    }),
    task("bug-forwarding-send", 0, async () => {
      const sent = await forwardDueReports(bug);
      return sent > 0 ? `${sent} report(s) handled` : undefined;
    }),
    // #1843 — the content feed's full passes ("all pages again"), a slice
    // per tick; a pass interrupted goes on from its cursor next tick. Before
    // the backstop below: an audit that waited for a pass this slice ended
    // starts in the same tick.
    task("content-feed", 0, async () => {
      if (!pluginHostBootstrapped()) return undefined;
      const r = await runContentFeedPasses({ deadline: Date.now() + CONTENT_FEED_SLICE_MS });
      // A Stage's search index that waited for a pass this slice ended
      // starts now (#1843); a start that fails is the backstop's
      // (collections.unstarted_runs).
      for (const runId of r.indexRuns) {
        const started = await startReportingJob({ adapter, registry }, "collection_index", runId);
        if (started.outcome === "launch-failed" || started.outcome === "given-up")
          console.error(`[content-feed] run ${runId}: ${started.outcome}: ${started.message}`);
      }
      return describePassSlice(r);
    }),
    // #1359 — restart a reporting job (the quality audit's) whose lease ran
    // out, start one for work that has none. Every tick: an audit waits.
    task("reporting-jobs", 0, () => runReportingJobBackstop({ adapter, registry })),
    // The WebSub pings and IndexNow submissions a Publish live could not
    // send at once (docs/dev/search-engine-feed.md). It announces what is
    // already live; it publishes nothing.
    task("search-notify", 0, async () => {
      const r = await sendSearchNotifications({ adapter, registry });
      const total = r.sent + r.retrying + r.failed;
      return total > 0
        ? `${r.sent} sent, ${r.retrying} waiting for a retry, ${r.failed} failed`
        : undefined;
    }),
    // Epic #1893 — visitor rows of collect and both tables into the admin
    // (each due at its `within` less 15 minutes), the publish-now backstop
    // and the check values whose time ran out (docs/plugin-tables.md).
    task("plugin-collect", 5 * MINUTE, async () => {
      const host = pluginHostBootstrapped();
      if (!host) return undefined;
      const r = await runPluginCollect(
        {
          adapter,
          registry,
          ...(host.infra.stagingAdapter ? { stagingAdapter: host.infra.stagingAdapter } : {}),
        },
        { deadline: Date.now() + PLUGIN_COLLECT_SLICE_MS },
      );
      if (r.failures.length > 0) throw new Error(r.failures.join("; "));
      return r.lines.length > 0 ? r.lines.join("; ") : undefined;
    }),
    // #1878 — the Stage's change consumers read the journal between Stages
    // too, so its clean-up never waits on a site that stages rarely. Every
    // Stage drains its own first; this only bounds the backlog.
    task("stage-build-changes", 15 * MINUTE, async () => {
      const v = await drainAllStageChanges({ adapter, registry });
      return v.rows > 0 ? `${v.rows} journal rows over ${v.targets} staging target(s)` : undefined;
    }),
    task("plugin-data-build", 5 * MINUTE, async () => {
      // The due-table spaces the runs; the op's own spacing would only
      // skip a run the tick already decided is due.
      const r = await runPluginDataBuildIfDue({ adapter, registry, minIntervalSeconds: 0 });
      if (r.outcome === "blocked") throw new Error(`not built: ${r.message ?? "blocked"}`);
      return `${r.outcome}${r.markedPages > 0 ? `, ${r.markedPages} page(s) marked` : ""}`;
    }),
  ];
  if (deps.autoUpdate) {
    const autoUpdate = deps.autoUpdate;
    tasks.push(
      task("update-scheduler", AUTO_UPDATE_TICK_MS / 1000, async () => {
        const r = await runAutoUpdateTick({ ...autoUpdate, adapter, registry });
        return r.ran ? `decided: ${r.action ?? "none"}` : undefined;
      }),
    );
  }
  if (deps.releaseCheck) {
    const releaseCheck = deps.releaseCheck;
    tasks.push(
      task("release-check", HOUR, async () => {
        await runReleaseCheck({ ...releaseCheck, adapter });
        return undefined;
      }),
    );
  }
  tasks.push(
    task("rate-limit-gc", HOUR, async () => {
      await sweepExpiredRateLimitBuckets(adapter);
      return undefined;
    }),
    task("change-journal-gc", HOUR, async () => {
      await sweepChangeJournal({ adapter, registry });
      return undefined;
    }),
    task("bug-forwarding-status", BUG_STATUS_REFRESH_SECONDS, async () => {
      const refreshed = await refreshClusterStatus(bug);
      return refreshed > 0 ? `${refreshed} cluster(s) refreshed` : undefined;
    }),
    // Epic #1893 — live rows past `retention.live`, staging rows after 7
    // days, soft-deleted rows after a day, and the door counts of past days.
    task("plugin-retention", 24 * HOUR, async () => {
      const host = pluginHostBootstrapped();
      if (!host) return undefined;
      const r = await runPluginRetention(
        {
          adapter,
          registry,
          ...(host.infra.stagingAdapter ? { stagingAdapter: host.infra.stagingAdapter } : {}),
        },
        { deadline: Date.now() + PLUGIN_COLLECT_SLICE_MS },
      );
      if (r.failures.length > 0) throw new Error(r.failures.join("; "));
      return r.lines.length > 0 ? r.lines.join("; ") : undefined;
    }),
    task("proposal-gc", 24 * HOUR, async () => {
      const r = await sweepStaleProposals({ adapter });
      return r.totalMarked + r.deletedObjects > 0
        ? `${r.totalMarked} proposal(s) superseded, ${r.deletedObjects} staging object(s) deleted`
        : undefined;
    }),
    // Data imports — uploaded files past their 7 days.
    task("data-upload-gc", 24 * HOUR, async () => {
      const r = await sweepExpiredDataUploads({ adapter, registry });
      return r.deleted > 0 ? `${r.deleted} upload(s) deleted` : undefined;
    }),
    task("chat-image-gc", 24 * HOUR, async () => {
      const r = await sweepChatImagesOnce({ adapter });
      return r.deletedObjects + r.clearedRows > 0
        ? `${r.deletedObjects} image(s) deleted, ${r.clearedRows} message(s) cleared`
        : undefined;
    }),
    // #1648 — index files no servable release names, applied change files.
    task("collections-gc", 24 * HOUR, async () => {
      const r = await runCollectionsGc({ adapter, registry });
      return r.deletedFiles + r.deletedChanges > 0
        ? `${r.deletedFiles} index file(s) and ${r.deletedChanges} change file(s) deleted, ${r.collectedReleases} release(s) cleaned up`
        : undefined;
    }),
    task("reporting-jobs-gc", 24 * HOUR, async () => {
      const deleted = await sweepFinishedReportingJobs({ adapter, registry });
      return deleted > 0 ? `${deleted} finished job row(s) and build order(s) deleted` : undefined;
    }),
    // #1885 — parts of the audit's kept page facts no record names any more.
    task("quality-fact-parts-gc", 24 * HOUR, async () => {
      const removed = await sweepFactParts({ adapter, registry });
      return removed > 0 ? `${removed} unused facts part(s) deleted` : undefined;
    }),
  );
  return tasks;
}
