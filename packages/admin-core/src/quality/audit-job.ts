// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1359 (#1140 category A) — the quality audit as a reporting job:
 * the whole audit of one Stage, run in its own container (Google Cloud: one
 * execution of the Cloud Run job `caelo-<env>-audit-run`) or, on
 * self-hosted and development installs, inside the admin's process — the
 * same function behind the same reports either way.
 *
 *   1. `start`: the admin claims the run and answers what to audit (the
 *      pages, the staged build's slot) or that there is nothing to do.
 *   2. The findings checks over every page and, when the Stage needs it,
 *      the Lighthouse fan-out to the audit task job (#875) — both read the
 *      staged build, never the database: what a check needs from the
 *      database it asks for with `source`, a plugin's contribution with
 *      `plugin-findings`.
 *   3. `result`: the outcome, which the admin records.
 *
 * Nothing here publishes or builds anything (CLAUDE.md §2, one path to
 * live): the admin records the result, and what follows an audit (the
 * chat's card, the gate of Publish live) reads that record.
 */

import { gunzipSync, gzipSync } from "node:zlib";
import type { JobReporter } from "../reporting-jobs/job-reporter.js";
import {
  deferAttempt,
  faultWatchingReporter,
  isPassingReportFault,
  JobStoppedError,
} from "../reporting-jobs/job-reporter.js";
import {
  type AuditStart,
  FACTS_WRITE_MAX_CHARS,
  FACTS_WRITE_MAX_PAGES,
  FACTS_WRITE_MAX_PARTS,
  type PageIndexWire,
  pageIndexFromWire,
  pluginCallDigest,
  type SiteAuditCallArgs,
  STORED_FACTS_MAX_PACKS,
  type WireFactsPart,
  type WireKeptFacts,
  type WireStoredFacts,
} from "./audit-job-wire.js";
import {
  type AuditReport,
  auditClaimedRun,
  type ClaimedAuditRun,
  type OriginEnv,
} from "./audit-run.js";
import type { LinkSources } from "./checks/links.js";
import type { FactsPart } from "./checks/page-facts-parts.js";
import type { FactsStore, KeptFacts } from "./checks/page-facts-pipeline.js";
import {
  type FeedAuditContributor,
  type FeedAuditSource,
  type FeedFindingsAnswer,
  type PluginAuditAnswer,
  withPluginAuditChecks,
} from "./checks/plugin-findings.js";
import type { ModuleContractSources } from "./checks/plugin-module-contract.js";
import type { ReferenceSources } from "./checks/references.js";
import {
  type CheckRegistry,
  createCoreCheckRegistry,
  type LighthouseRunner,
} from "./checks/registry.js";
import type { RenderSources } from "./checks/render.js";
import type { StructureSources } from "./checks/structure.js";
import type { LighthouseReserve } from "./gcp-audit-launcher.js";
import { lighthouseRunnerFromEnv } from "./lighthouse-runner-select.js";
import type { StoredFactsSource } from "./stage-facts/stored.js";

/** What a test hands the audit instead of its defaults. */
export interface AuditJobDeps {
  /**
   * The checks; core's (sources asked from the admin) plus the active
   * plugins' when omitted. A function gets the reporter its reads go
   * through, and the lane its plugin calls go through.
   */
  readonly checks?:
    | CheckRegistry
    | ((reporter: JobReporter, plugins: PluginCallLane) => CheckRegistry);
  readonly runJob?: LighthouseRunner;
  readonly fetchPage?: typeof fetch;
  readonly env?: OriginEnv;
  /**
   * Epic #1872 — read every page from staging and keep nothing, also for a
   * pipeline Stage whose facts are kept: the oracle a test holds the
   * audit from kept facts to.
   */
  readonly readEveryPage?: boolean;
}

/**
 * The check sources, each read asked from the admin once per audit: the
 * structure and link checks read the same modules and layouts, and the
 * job holds nothing it could read them with.
 */
export function reportedCheckSources(reporter: JobReporter): {
  readonly structure: StructureSources;
  readonly links: LinkSources;
  readonly references: ReferenceSources;
  readonly moduleContract: ModuleContractSources;
} {
  const memo = new Map<string, Promise<unknown>>();
  const source = <T>(request: { readonly name: string } & Record<string, unknown>): Promise<T> => {
    const key = JSON.stringify(request);
    let answer = memo.get(key);
    if (!answer) {
      answer = reporter.call("source", request);
      memo.set(key, answer);
      // A failed read is asked again by the next check that needs it.
      answer.catch(() => memo.delete(key));
    }
    return answer as Promise<T>;
  };
  const structure: StructureSources = {
    modules: () => source({ name: "modules" }),
    layouts: () => source({ name: "layouts" }),
    pageIndex: async () => pageIndexFromWire(await source<PageIndexWire>({ name: "pageIndex" })),
  };
  return {
    structure,
    links: {
      modules: () => source({ name: "modules" }),
      layouts: () => source({ name: "layouts" }),
      redirects: () => source({ name: "redirects" }),
      siteUrls: () => source({ name: "siteUrls" }),
      reportedDraftLinks: () => source({ name: "reportedDraftLinks" }),
      neverLivePageIds: async (pageIds) =>
        new Set(await source<string[]>({ name: "neverLivePageIds", pageIds: [...pageIds] })),
    },
    references: {
      issues: (limit) => source({ name: "referenceIssues", limit }),
    },
    moduleContract: {
      copies: () => source({ name: "moduleContract" }),
    },
  };
}

/**
 * #1885 — the pages' facts kept by the admin (`quality_page_facts`,
 * `quality_fact_parts`): read and written through the job's reports. Records
 * and parts travel as the gzip of their JSON: the admin keeps them without
 * reading them. Counts the bytes it was answered (the audit's log).
 */
export function reportedFactsStore(reporter: JobReporter): FactsStore {
  let bytes = 0;
  return {
    async read(pages) {
      const wire = await reporter.call<WireKeptFacts[]>("facts-read", { pages });
      return wire.map((w): KeptFacts => {
        bytes += w.facts.length;
        return {
          pageId: w.pageId,
          key: w.key,
          deps: w.deps,
          facts: parseFacts(w.facts, `page ${w.pageId}`) as Record<string, unknown>,
          parts: w.parts,
        };
      });
    },
    async readParts(digests) {
      const wire = await reporter.call<WireFactsPart[]>("facts-parts-read", { digests });
      return wire.map((w): FactsPart => {
        bytes += w.items.length;
        const items = parseFacts(w.items, `part ${w.digest}`);
        if (!Array.isArray(items))
          throw new Error(`the kept part ${w.digest} is no list: a Caelo bug`);
        return { digest: w.digest, items };
      });
    },
    async write(records, parts) {
      const wireParts = parts.map(
        (p): WireFactsPart => ({
          digest: p.digest,
          items: gzipSync(JSON.stringify(p.items)).toString("base64"),
        }),
      );
      const wirePages = records.map(
        (f): WireKeptFacts => ({
          pageId: f.pageId,
          key: f.key,
          deps: { ...f.deps },
          facts: gzipSync(JSON.stringify(f.facts)).toString("base64"),
          parts: [...f.parts],
        }),
      );
      // #1885 review — what a batch of pages carries is bounded neither in
      // parts (a page of many modules has many runs) nor in size: reports
      // are packed under the report's caps, parts first and the records
      // that name them after (one report in the usual case).
      let report: { pages: WireKeptFacts[]; parts: WireFactsPart[]; chars: number } = {
        pages: [],
        parts: [],
        chars: 0,
      };
      const send = async () => {
        if (report.pages.length + report.parts.length === 0) return;
        const { pages, parts } = report;
        report = { pages: [], parts: [], chars: 0 };
        await reporter.call("facts-write", { pages, parts });
      };
      for (const p of wireParts) {
        const chars = p.items.length + p.digest.length;
        if (
          report.parts.length >= FACTS_WRITE_MAX_PARTS ||
          report.chars + chars > FACTS_WRITE_MAX_CHARS
        ) {
          await send();
        }
        report.parts.push(p);
        report.chars += chars;
      }
      for (const r of wirePages) {
        const chars = r.facts.length + r.parts.length * 24 + JSON.stringify(r.deps).length;
        if (
          report.pages.length >= FACTS_WRITE_MAX_PAGES ||
          report.chars + chars > FACTS_WRITE_MAX_CHARS
        ) {
          await send();
        }
        report.pages.push(r);
        report.chars += chars;
      }
      await send();
    },
    bytesRead: () => bytes,
  };
}

/**
 * Epic #1872 — the facts a pipeline Stage took while it rendered, one kept
 * object per chunk, asked from the admin as kept (`stored-facts`). Counts
 * nothing itself: the reader counts the bytes it was answered.
 */
export function reportedStoredFacts(reporter: JobReporter): StoredFactsSource {
  return {
    async read(packs) {
      const wire = await reporter.call<WireStoredFacts[]>("stored-facts", {
        packs: packs.slice(0, STORED_FACTS_MAX_PACKS).map((p) => ({
          runId: p.runId,
          chunk: p.chunk,
        })),
      });
      return wire.map((w) => ({
        runId: w.runId,
        chunk: w.chunk,
        bytes: w.facts === null ? null : new Uint8Array(Buffer.from(w.facts, "base64")),
      }));
    },
  };
}

/** Kept facts or a part back from their wire form; a record must be an object, a part a list. */
function parseFacts(wire: string, what: string): unknown {
  const value: unknown = JSON.parse(gunzipSync(Buffer.from(wire, "base64")).toString("utf8"));
  if (value === null || typeof value !== "object") {
    throw new Error(`the kept facts of ${what} are not an object: a Caelo bug`);
  }
  return value;
}

/**
 * #1839 — how many plugin calls of one attempt are in flight at once (one
 * whole-site call per plugin, #1843). More only queue in the admin and on
 * the database (a db-f1-micro has a fifth of a core), next to the editors
 * and agents a Stage does not stop.
 */
export const PLUGIN_CALLS_AT_ONCE = 4;

/**
 * #1839 — the plugin calls of one attempt, each a `plugin-findings` report:
 * at most {@link PLUGIN_CALLS_AT_ONCE} in flight. A call its check stopped waiting for keeps its
 * place until the admin answers it, because the admin keeps running it: a
 * timed-out call no longer frees room for the next plugin's calls to pile
 * onto a database that is already too slow (searchVIU, 2026-12-01). A call
 * whose check gave up before it got a place is never sent. On a later
 * attempt a call first asks for the answer an earlier attempt left.
 */
export interface PluginCallLane {
  call(
    slug: string,
    label: string,
    args: SiteAuditCallArgs,
    signal: AbortSignal,
  ): Promise<PluginAuditAnswer>;
  /** The calls a check stopped waiting for (`international-site: site`). */
  abandoned(): string[];
  /** The calls sent and not answered yet. */
  inFlight(): string[];
}

/** What the admin answers about a call another admin process runs (#1839). */
interface RunningElsewhere {
  readonly runningElsewhere: { readonly retryAfterSeconds: number };
}

/** What `plugin-findings-recorded` answers. */
type Recorded =
  | { readonly state: "answered"; readonly answer: PluginAuditAnswer }
  | { readonly state: "running"; readonly retryAfterSeconds: number }
  | { readonly state: "unknown" };

/** How a lane waits before it asks about a running call again (tests shorten it). */
export interface PluginCallLaneOptions {
  /** Reports at once ({@link PLUGIN_CALLS_AT_ONCE}). */
  readonly limit?: number;
  /** Waits `ms` or until `signal` aborts. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** `ms`, or less when `signal` aborts first. */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A {@link PluginCallLane} over `reporter`. */
export function pluginCallLane(
  reporter: JobReporter,
  options: PluginCallLaneOptions = {},
): PluginCallLane {
  const limit = options.limit ?? PLUGIN_CALLS_AT_ONCE;
  const wait = options.wait ?? abortableWait;
  const sent = new Set<string>();
  const abandoned: string[] = [];
  const queue: { grant: () => void; signal: AbortSignal }[] = [];
  let free = limit;
  const release = () => {
    // The next caller still waiting; one that gave up meanwhile is skipped.
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (next.signal.aborted) continue;
      next.grant();
      return;
    }
    free += 1;
  };
  const place = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (free > 0) {
        free -= 1;
        resolve();
        return;
      }
      const waiting = { grant: () => resolve(), signal };
      queue.push(waiting);
      signal.addEventListener(
        "abort",
        () => {
          const at = queue.indexOf(waiting);
          if (at < 0) return;
          queue.splice(at, 1);
          reject(new Error("the check stopped waiting before the call was sent"));
        },
        { once: true },
      );
    });
  return {
    async call(slug, label, args, signal) {
      await place(signal);
      if (signal.aborted) {
        release();
        throw new Error("the check stopped waiting before the call was sent");
      }
      const name = `${slug}: ${label}`;
      const waitOrGiveUp = async (seconds: number) => {
        await wait(seconds * 1000, signal);
        if (signal.aborted) {
          throw new Error(`plugin "${slug}" (${label}) runs elsewhere; the check stopped waiting`);
        }
      };
      sent.add(name);
      signal.addEventListener("abort", () => sent.has(name) && abandoned.push(name), {
        once: true,
      });
      try {
        // An earlier attempt may have left the answer: ask for it first,
        // without the call's arguments (every staged page). While another admin process runs the call, wait on its record
        // instead of sending the arguments again. Once the check gave up,
        // stop asking: the attempt gives itself back.
        let ask = reporter.attempt > 1;
        for (;;) {
          if (ask) {
            const recorded = await reporter.call<Recorded>("plugin-findings-recorded", {
              slug,
              label,
              digest: pluginCallDigest(args),
            });
            if (recorded.state === "answered") return recorded.answer;
            if (recorded.state === "running") {
              await waitOrGiveUp(recorded.retryAfterSeconds);
              continue;
            }
          }
          const answer = await reporter.call<PluginAuditAnswer | RunningElsewhere>(
            "plugin-findings",
            { slug, label, args },
          );
          if (!("runningElsewhere" in answer)) return answer;
          ask = true;
          await waitOrGiveUp(answer.runningElsewhere.retryAfterSeconds);
        }
      } finally {
        sent.delete(name);
        release();
      }
    },
    abandoned: () => [...new Set(abandoned)],
    inFlight: () => [...sent],
  };
}

/**
 * #1843 — the content-feed plugins' checks: each one's stored page
 * findings asked from the admin (`feed-findings`, no plugin call), and its
 * one whole-site call through `lane` (label `site`, the call ledger's).
 * `options` shorten the call's budget (tests).
 */
export function reportedFeedAudit(
  reporter: JobReporter,
  lane: PluginCallLane,
  contributors: readonly FeedAuditContributor[],
  pageUrlStyle: "directory" | "no-extension",
  options: { readonly callTimeoutMs?: number } = {},
): FeedAuditSource {
  return {
    contributors,
    storedFindings: (slug) => reporter.call<FeedFindingsAnswer>("feed-findings", { slug }),
    call: (slug) => (args, label, signal) => lane.call(slug, label, args, signal),
    pageUrlStyle,
    ...options,
  };
}

/**
 * #1604 — the content the audited run's build could not render, as the
 * claim handed it over. A claim from a release before #1604 carries none
 * (its builds stopped on such a spot instead), so there is nothing to report.
 */
export function claimedRenderSources(run: ClaimedAuditRun): RenderSources {
  return {
    failures: async () => ({
      failures: run.renderFailures ?? [],
      total: run.renderFailureCount ?? 0,
    }),
  };
}

/**
 * #1776 — each Lighthouse batch books its width with the admin, which
 * weighs it against every other job, and gives it back at its end.
 */
export function reportedLighthouseReserve(reporter: JobReporter): LighthouseReserve {
  return async (wanted, leaseSeconds) => {
    const { bookingId, tasks } = await reporter.call<{ bookingId: string; tasks: number }>(
      "lighthouse-reserve",
      { wanted, leaseSeconds },
    );
    return {
      tasks,
      release: async () => {
        await reporter.call("lighthouse-release", { bookingId });
      },
    };
  };
}

/** Core's checks over reported sources, plus one check per contributing plugin. */
function auditChecks(
  reporter: JobReporter,
  sources: ReturnType<typeof reportedCheckSources>,
  lane: PluginCallLane,
  run: ClaimedAuditRun,
  feedContributors: readonly FeedAuditContributor[],
): CheckRegistry {
  const core = createCoreCheckRegistry({
    lighthouse: lighthouseRunnerFromEnv(process.env, reportedLighthouseReserve(reporter)),
    structure: sources.structure,
    links: sources.links,
    references: sources.references,
    render: claimedRenderSources(run),
    moduleContract: sources.moduleContract,
  });
  return withPluginAuditChecks(
    core,
    reportedFeedAudit(reporter, lane, feedContributors, run.pageUrlStyle),
  );
}

/**
 * #1839 — thrown before Lighthouse when the attempt is spoiled already (a
 * read faulted or a check stopped waiting for one): it will give the
 * attempt back whatever Lighthouse measures, so it does not start the runs.
 */
class SpoiledAttempt extends Error {
  constructor() {
    super("the attempt is given back before Lighthouse runs");
    this.name = "SpoiledAttempt";
  }
}

/** One attempt of a Stage's quality audit (see the file comment). */
export async function runQualityAuditJob(
  reporter: JobReporter,
  deps: AuditJobDeps = {},
): Promise<void> {
  // The run's clock starts with the execution: every phase fits its hours.
  const startedAt = Date.now();
  const start = await reporter.call<AuditStart>("start");
  if (start.kind === "stop") {
    console.log(`[quality-audit-job] ${reporter.subjectId}: nothing to audit (${start.reason})`);
    return;
  }
  // Every read goes through a reporter that remembers a passing fault, so a
  // read the admin could not answer in time spoils the attempt even when a
  // check turned it into a check error.
  const watched = faultWatchingReporter(reporter);
  const lane = pluginCallLane(watched.reporter);
  // A read still in flight means a check stopped waiting for it (it timed
  // out first); a plugin call the lane saw its check give up on raced too,
  // also when its answer came before the end (#1839: the admin recorded
  // it, and the next attempt gets it at once).
  const racedNow = () => [
    ...lane.abandoned().map((call) => `plugin-findings (${call})`),
    ...lane
      .inFlight()
      .filter((call) => !lane.abandoned().includes(call))
      .map((call) => `plugin-findings (${call})`),
    // The lane names its own reports (a later attempt's probe included).
    ...watched.inFlight().filter((action) => !action.startsWith("plugin-findings")),
  ];
  let report: AuditReport | null = null;
  let failure: unknown = null;
  // Why the attempt skipped Lighthouse: it defers for that, also when the
  // raced read ends before the end of the attempt.
  const spoiled: { by: string | null } = { by: null };
  try {
    const sources = reportedCheckSources(watched.reporter);
    const checks =
      typeof deps.checks === "function"
        ? deps.checks(watched.reporter, lane)
        : (deps.checks ??
          auditChecks(watched.reporter, sources, lane, start.run, start.feedContributors));
    report = await auditClaimedRun(start.run, {
      checks,
      startedAt,
      ...(deps.readEveryPage
        ? {}
        : {
            factsStore: reportedFactsStore(watched.reporter),
            storedFacts: reportedStoredFacts(watched.reporter),
          }),
      // #1886 — names for the measured text findings; the structure check
      // read the same modules already, so this is answered from its memo.
      moduleNames: async () =>
        new Map((await sources.structure.modules()).map((m) => [m.id, m.displayName])),
      ...(deps.runJob ? { runJob: deps.runJob } : {}),
      ...(deps.fetchPage ? { fetchPage: deps.fetchPage } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      // #1839 — a spoiled attempt gives itself back without the minutes of
      // Lighthouse runs it would throw away.
      beforeLighthouse: () => {
        if (reporter.stopped) throw new JobStoppedError("stopped", "the admin ended this attempt");
        const fault = watched.fault();
        const raced = racedNow();
        if (fault !== null || raced.length > 0) {
          spoiled.by =
            fault !== null
              ? fault instanceof Error
                ? fault.message
                : String(fault)
              : `a check stopped waiting for the admin's answer to ${[...new Set(raced)].join(", ")}`;
          throw new SpoiledAttempt();
        }
      },
    });
  } catch (e) {
    if (e instanceof JobStoppedError) throw e;
    if (!(e instanceof SpoiledAttempt)) failure = e;
  }
  if (reporter.stopped) throw new JobStoppedError("stopped", "the admin ended this attempt");
  // The outcome raced the admin, whatever the read ends with. Let every
  // read end, so a fault it ends with is seen (and the admin records the
  // plugin answers for the next attempt), then give the attempt back.
  const raced = racedNow();
  if (raced.length > 0) await watched.settled();
  const fault = watched.fault() ?? (isPassingReportFault(failure) ? failure : null);
  if (fault !== null || raced.length > 0 || spoiled.by !== null) {
    // The admin was starting, busy, unreachable or slower than a check for
    // one of the audit's reads: another attempt may get the answer in time.
    // Give this one back with the reason; the next tick starts the next
    // attempt, and after the last one the audit fails with that reason.
    // Nothing spoiled is recorded.
    await deferAttempt(
      reporter,
      fault !== null
        ? fault instanceof Error
          ? fault.message
          : String(fault)
        : raced.length > 0
          ? `a check stopped waiting for the admin's answer to ${[...new Set(raced)].join(", ")}`
          : `${spoiled.by}`,
    );
  }
  await reporter.call(
    "result",
    report ?? {
      // A bug in the audit itself: recorded as the audit's failure, never
      // left to the backstop's retries (it would fail the same way again).
      baseUrl: null,
      outcome: {
        kind: "failed",
        code: "worker-crashed",
        message: failure instanceof Error ? failure.message : String(failure),
      },
    },
  );
}
