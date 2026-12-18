// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 / #1359 — audit one claimed run: resolve where the staged
 * build can be read, run the registered checks (#727,
 * quality/checks/registry.ts) — the cheap findings checks over every page,
 * and Lighthouse when the Stage needs it, followed by the rendered checks
 * (the `layout` check) on the pages its browser measured — and shape the
 * outcome for
 * `quality_audits.record_result`. Every failure path ends in an outcome
 * too: an audit never stays silently unrun.
 *
 * Since #1359 this runs in the quality audit's own job, not in the admin
 * process between requests (quality/audit-job.ts; CLAUDE.md §11.B Tier 5):
 * a Cloud Run job on Google Cloud, the admin's own process on self-hosted
 * and development installs. It reads nothing from the database itself:
 * the check sources come in as functions (the job asks the admin for
 * them), and the outcome goes back as a value the job reports.
 *
 * The Lighthouse runs themselves leave even the job on cloud installs
 * (#875, lighthouse-runner-select.ts): every run gets its own container,
 * in parallel, so no run shares a CPU with another. Self-hosted runs them
 * in the in-process child, one after another.
 */

import { existsSync } from "node:fs";
import type { RenderFailure } from "../deploy/render-failures.js";
import { trimTrailingSlashes, verifyStagedBuildServed } from "../deploy/verify-staged-serve.js";
import { localBuildArchiveDir } from "../ops/deploy-common.js";
import { findingChecksDeadline } from "./audit-time.js";
import type { Finding } from "./checks/findings.js";
import type { CheckRunErrorRecord } from "./checks/outcome.js";
import type { FactsStore } from "./checks/page-facts-pipeline.js";
import type { CheckRegistry, LighthouseRunner } from "./checks/registry.js";
import { runChecksOnStagedBuild } from "./checks/run-staged.js";
import { type MeasuredPage, runRenderedChecks } from "./checks/runner.js";
import type { BrowserOrigin } from "./lighthouse-protocol.js";
import type { AuditedPage, AuditJobResult } from "./lighthouse-runner.js";
import { createLoopbackTls } from "./loopback-tls.js";
import { renderedTextFindings } from "./rendered-text.js";
import type { FactsPack, StoredFactsSource } from "./stage-facts/stored.js";
import type { StagedBuildSource } from "./staged-build-source.js";
import {
  localBuildSource,
  probeStagedSource,
  type StagedFileSource,
  serveStagedBuild,
  stagingSlotSource,
} from "./staged-origin.js";
import { stagedUrlOfPage } from "./staged-url.js";

export { stagedPageUrl, stagedUrlOfPage } from "./staged-url.js";

/** A run as `quality_audits.claim` hands it out. */
export interface ClaimedAuditRun {
  readonly auditRunId: string;
  readonly deployRunId: string;
  readonly performanceRuns: number;
  readonly pageUrlStyle: "directory" | "no-extension";
  /**
   * #1330 — where the run's complete files lie in staging storage
   * (`publish_summary.stagingLocation`: a slot of the staging bucket on
   * gcp / gcp-firebase); null for a run staged before it.
   */
  readonly stagingLocation: string | null;
  /** The origin operators know staging by (`https://<staging host>`); null when no host is set. */
  readonly stagingOrigin: string | null;
  readonly env: string;
  readonly outDir: string;
  /** Lighthouse's pages; empty when the Stage needs no Lighthouse. */
  readonly pages: readonly ClaimedAuditPage[];
  /** #727 — every published page, for the findings checks. */
  readonly checkPages: readonly ClaimedCheckPage[];
  /**
   * #1604 — the content the run's build could not render (the first of
   * them), for the `render` check. Absent in a claim from a release before
   * #1604, whose builds stopped on such a spot instead.
   */
  readonly renderFailures?: readonly RenderFailure[];
  /** How many render failures the run recorded in all. */
  readonly renderFailureCount?: number;
  /**
   * Epic #1872 — set when the Stage was built by the pipeline and its
   * record still describes it: the chunks whose kept facts objects hold
   * the pages' facts (stage-facts/). The audit then judges from them and
   * reads no page.
   */
  readonly factsPacks?: readonly FactsPack[];
  /**
   * Epic #1872 — what the claim names of the pipeline's record (the run
   * holding each segment of its page rows); the admin turns it into
   * `factsPacks` before the job sees the run (audit-job-kind.ts).
   */
  readonly recordSegments?: Readonly<Record<string, string>>;
}

/** A page of a claimed audit run. */
export interface ClaimedAuditPage {
  readonly pageId: string;
  readonly currentPath: string;
  /** #802 — the designated 404 page, built as `/404.html` instead of at its path. */
  readonly isNotFoundPage: boolean;
}

/** A page the findings checks judge. */
export interface ClaimedCheckPage extends ClaimedAuditPage {
  /**
   * #1885 — the hash of the file the audited Stage wrote for the page, from
   * its build record; null (or absent, from an admin before #1885) when the
   * record does not describe that Stage: the page is then read.
   */
  readonly outputHash?: string | null;
  /**
   * Epic #1872 — with `factsPacks`: which of them holds the facts the
   * Stage took of the page; null when the Stage's record holds no such page.
   */
  readonly pack?: number | null;
}

export type StagingOrigin =
  | {
      readonly ok: true;
      /** Where the audit browser loads the build. */
      readonly baseUrl: string;
      /**
       * #650 — the origin operators know staging by, when it differs from
       * `baseUrl`: on gcp and gcp-firebase the audit loads the staged build
       * on a loopback origin (not through the gated staging gateway, whose
       * cold start and streaming rewrite would skew the scores, #875), but
       * the recorded report names `https://<staging host>`.
       */
      readonly displayBaseUrl?: string;
      /** Set for a loopback origin this audit owns: close it afterwards. */
      readonly close?: () => Promise<void>;
      /**
       * #1885 — the origin serves the build's files as they are, never a
       * redirect or a rewrite (the loopback origin): facts kept by a file's
       * hash hold for what it serves. Absent for a staging host.
       */
      readonly servesBuildFiles?: true;
      /**
       * Whether the build serves a path, answered from the build's own
       * file list without a request (staged-origin.ts
       * `probeStagedSource`). Set for a loopback origin: the link check's
       * probes then read no file. Absent: a probe is a HEAD request.
       */
      readonly probe?: (path: string) => Promise<{ found: boolean; status: number }>;
      /**
       * #875 — how a parallel audit task, which cannot open this admin's
       * loopback origin, reaches the same build. Absent when `baseUrl` is
       * reachable from anywhere (self-hosted staging).
       */
      readonly stagedBuild?: StagedBuildSource;
      /**
       * The same loopback build over HTTP/2 and TLS for an audit browser on
       * this machine (staged-origin.ts), with the key it trusts. Absent
       * when a parallel task serves the build (`stagedBuild`) or the origin
       * is a staging host.
       */
      readonly browserOrigin?: BrowserOrigin;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** Provider environment the origin resolution reads. */
export interface OriginEnv {
  readonly provider?: string;
  readonly stagingBaseUrl?: string;
  /** Override the file source of a loopback origin (tests). */
  readonly loopbackSource?: (run: ClaimedAuditRun) => StagedFileSource;
}

/**
 * The file source for providers whose staging the browser cannot open
 * without the gate. gcp / gcp-firebase: the run's staging slot (#1330).
 * self-hosted (the staging host is gated since #1330), aws / azure: the
 * build archive this process wrote, when it is still here.
 */
function loopbackSourceFor(
  provider: string,
  run: ClaimedAuditRun,
): { source: StagedFileSource } | { code: string; message: string } {
  if (provider === "gcp" || provider === "gcp-firebase") {
    if (!run.stagingLocation) {
      return {
        code: "staging-unresolvable",
        message: `deploy run ${run.deployRunId} recorded no staging slot (it was staged by an older release) — Stage again`,
      };
    }
    return { source: stagingSlotSource(run.stagingLocation, run.deployRunId) };
  }
  const dir = localBuildArchiveDir({
    provider,
    env: run.env,
    outDir: run.outDir,
    runId: run.deployRunId,
  });
  if (!existsSync(dir)) {
    return {
      code: "build-unavailable",
      message: `the files of staged build ${run.deployRunId} are not on this admin instance (${dir}) and provider "${provider}" has no staging URL to audit — Stage again and the check runs on the instance that built it`,
    };
  }
  return { source: localBuildSource(dir) };
}

/**
 * Where the audit browser can load THIS deploy run's staged build, per
 * provider. Fails with an operator-actionable reason instead of guessing.
 */
export async function resolveStagingOrigin(
  run: ClaimedAuditRun,
  env: OriginEnv,
): Promise<StagingOrigin> {
  const provider = env.provider ?? "";
  if (provider === "") {
    // A development checkout: its local staging port serves `current/`, the
    // same origin the Stage flow's own serve check and Preview link use.
    const baseUrl = env.stagingBaseUrl ?? "http://localhost:8081";
    const served = await verifyStagedBuildServed({
      stagingBaseUrl: baseUrl,
      runId: run.deployRunId,
    });
    if (!served.served) {
      return {
        ok: false,
        code: "staging-unreachable",
        message: `staging at ${baseUrl} does not serve deploy run ${run.deployRunId}: ${served.reason}`,
      };
    }
    return { ok: true, baseUrl };
  }
  if (
    provider === "gcp" ||
    provider === "gcp-firebase" ||
    provider === "self-hosted" ||
    provider === "aws" ||
    provider === "azure"
  ) {
    // The build on a loopback port, so the measurement never goes through
    // the gated staging gateway (#875). Plugin calls are answered there with
    // the staging stub: an audit writes no visitor data anywhere (#763 N4).
    let source: StagedFileSource;
    if (env.loopbackSource) {
      source = env.loopbackSource(run);
    } else {
      const found = loopbackSourceFor(provider, run);
      if ("code" in found) return { ok: false, code: found.code, message: found.message };
      source = found.source;
    }
    const slotted = (provider === "gcp" || provider === "gcp-firebase") && run.stagingLocation;
    // A slotted build's Lighthouse runs happen in parallel tasks that serve
    // it themselves; otherwise the browser on this machine gets HTTP/2.
    const origin = await serveStagedBuild(
      source,
      slotted ? {} : { browserTls: createLoopbackTls() },
    );
    return {
      ok: true,
      baseUrl: origin.baseUrl,
      ...(origin.browser
        ? {
            browserOrigin: {
              servedAt: origin.baseUrl,
              baseUrl: origin.browser.baseUrl,
              trustSpki: origin.browser.trustSpki,
            },
          }
        : {}),
      ...(run.stagingOrigin ? { displayBaseUrl: run.stagingOrigin } : {}),
      close: origin.close,
      servesBuildFiles: true as const,
      probe: (path) => probeStagedSource(source, path),
      ...(slotted
        ? {
            stagedBuild: {
              kind: "staging-slot" as const,
              location: run.stagingLocation as string,
              runId: run.deployRunId,
              baseUrl: origin.baseUrl,
            },
          }
        : {}),
    };
  }
  return {
    ok: false,
    code: "provider-unsupported",
    message: `quality audits do not know how to reach staging on provider "${provider}" — the audit is recorded as failed so the gap stays visible`,
  };
}

/**
 * `url` on the audited origin re-addressed to the origin operators know
 * staging by (#650). URLs outside `baseUrl` (a redirect away) stay as they
 * are. Pure; exported for tests.
 */
export function toDisplayUrl(url: string, baseUrl: string, displayBaseUrl: string): string {
  const base = trimTrailingSlashes(baseUrl);
  if (url !== base && !url.startsWith(`${base}/`) && !url.startsWith(`${base}?`)) return url;
  return `${trimTrailingSlashes(displayBaseUrl)}${url.slice(base.length)}`;
}

/** What one audit needs besides the run: its checks and how it reaches staging. */
export interface AuditRunDeps {
  /** The checks to run: core's and the active plugins' (audit-job.ts builds them). */
  readonly checks: CheckRegistry;
  /** Override the Lighthouse runner (tests); the registry's otherwise. */
  readonly runJob?: LighthouseRunner;
  /** Override the page fetch of the findings checks (tests). */
  readonly fetchPage?: typeof fetch;
  /**
   * #1885 — where the facts of the pages are kept (the admin, through the
   * job's reports). Absent: every page is read and nothing is kept.
   */
  readonly factsStore?: FactsStore;
  /**
   * Epic #1872 — where the facts a pipeline Stage took while it rendered
   * are read (the admin, through the job's reports). Absent: the pages of
   * such a Stage are read from staging like any other's.
   */
  readonly storedFacts?: StoredFactsSource;
  /** Override provider env (tests). */
  readonly env?: OriginEnv;
  /**
   * #1839 — called after the findings checks, before Lighthouse starts:
   * throws when the attempt is spoiled already, so it does not start
   * minutes of Lighthouse runs whose result it would throw away.
   */
  readonly beforeLighthouse?: () => void;
  /**
   * #1886 — module id → display name, for the findings of the text the
   * audit browser measured. Absent: the findings name the module by id.
   */
  readonly moduleNames?: () => Promise<ReadonlyMap<string, string>>;
  /**
   * When the audit job's run started (epoch ms): the findings checks end by
   * the deadline its other phases leave (audit-time.ts). Absent: now.
   */
  readonly startedAt?: number;
}

/** What one audit ends with: `quality_audits.record_result`'s input without the run id. */
export interface AuditReport {
  /** The staging origin the report names (null when it could not be resolved). */
  readonly baseUrl: string | null;
  readonly outcome:
    | {
        readonly kind: "completed";
        readonly pages: unknown[];
        readonly pageErrors: unknown[];
        readonly checks: unknown;
      }
    | { readonly kind: "failed"; readonly code: string; readonly message: string };
}

function failed(baseUrl: string | null, code: string, message: string): AuditReport {
  return { baseUrl, outcome: { kind: "failed", code, message } };
}

/**
 * Audit one claimed run end to end and return what to record. Throws only
 * on a bug; every expected failure is a `failed` outcome.
 */
export async function auditClaimedRun(
  run: ClaimedAuditRun,
  deps: AuditRunDeps,
): Promise<AuditReport> {
  const env = deps.env ?? {
    provider: process.env.CAELO_PROVIDER,
    stagingBaseUrl: process.env.CAELO_STAGING_BASE_URL,
  };
  if (run.pages.length === 0 && run.checkPages.length === 0) {
    return failed(
      null,
      "no-pages",
      "none of the pages selected for this audit is published on staging any more — Stage again to audit the current pages",
    );
  }
  const { checks } = deps;
  const runLighthouse = deps.runJob ?? checks.lighthouse()?.run;
  if (run.pages.length > 0 && !runLighthouse) {
    return failed(
      null,
      "lighthouse-unavailable",
      "this Stage needs a Lighthouse audit but no Lighthouse check is registered for the audit — a Caelo bug; report it with bug_report",
    );
  }
  const origin = await resolveStagingOrigin(run, env);
  if (!origin.ok) return failed(null, origin.code, origin.message);
  const pageUrl = (page: ClaimedAuditPage) =>
    stagedUrlOfPage(origin.baseUrl, page, run.pageUrlStyle);
  let result: AuditJobResult | null = null;
  let checked: Awaited<ReturnType<typeof runChecksOnStagedBuild>>;
  // Epic #1872 — a pipeline Stage's facts were taken while it rendered:
  // the checks judge from the kept objects and no page is read.
  const packs = deps.storedFacts ? run.factsPacks : undefined;
  try {
    checked = await runChecksOnStagedBuild(checks.findingChecks(), {
      pages: run.checkPages.map((p) => ({
        pageId: p.pageId,
        path: p.currentPath,
        url: pageUrl(p),
        ...(p.isNotFoundPage ? { notFoundPage: true as const } : {}),
        outputHash: p.outputHash ?? null,
        ...(packs ? { pack: p.pack == null ? null : (packs[p.pack] ?? null) } : {}),
      })),
      origin: {
        baseUrl: origin.baseUrl,
        ...(origin.displayBaseUrl ? { displayBaseUrl: origin.displayBaseUrl } : {}),
        ...(origin.probe ? { probe: origin.probe } : {}),
      },
      ...(packs && deps.storedFacts ? { stored: deps.storedFacts } : {}),
      // Facts are kept only where the origin serves the files as built.
      store: origin.servesBuildFiles ? (deps.factsStore ?? null) : null,
      ...(deps.fetchPage ? { fetcher: deps.fetchPage } : {}),
      deadline: {
        at: findingChecksDeadline(
          deps.startedAt ?? Date.now(),
          run.pages.length,
          run.performanceRuns,
        ),
      },
    });
    console.log(
      `[quality-audit] ${run.auditRunId}: the findings checks read ${checked.stats.read} page(s) (${checked.stats.htmlBytes} bytes of HTML) and kept the facts of ${checked.stats.kept} (${checked.stats.keptBytes} bytes read, ${checked.stats.parts} distinct parts)${packs ? ` from ${packs.length} kept object(s) of the Stage's own facts` : ""}; ms ${JSON.stringify(checked.stats.timings)}`,
    );
    if (run.pages.length > 0 && runLighthouse) {
      deps.beforeLighthouse?.();
      result = await runLighthouse({
        pages: run.pages.map((p) => ({ pageId: p.pageId, url: pageUrl(p) })),
        performanceRuns: run.performanceRuns,
        ...(origin.stagedBuild ? { stagedBuild: origin.stagedBuild } : {}),
        ...(origin.browserOrigin ? { browserOrigin: origin.browserOrigin } : {}),
      });
    }
  } finally {
    await origin.close?.();
  }
  // Reports name the staging host, never the internal preview origin.
  const shown = origin.displayBaseUrl ?? origin.baseUrl;
  const display = (url: string) =>
    origin.displayBaseUrl ? toDisplayUrl(url, origin.baseUrl, origin.displayBaseUrl) : url;
  const displayText = (text: string) =>
    origin.displayBaseUrl ? text.split(trimTrailingSlashes(origin.baseUrl)).join(shown) : text;
  if (result && !result.ok) {
    return failed(shown, result.failure.code, displayText(result.failure.message));
  }
  // The rendered checks read what the audit browser measured after each
  // page's Lighthouse runs: no Lighthouse, no rendered check (it is then
  // not among the checks that ran, so nothing of it is ratcheted).
  const pathOf = new Map(run.pages.map((p) => [p.pageId, p.currentPath]));
  const measuredPages: MeasuredPage[] = (result?.pages ?? []).flatMap((p) =>
    p.layout
      ? [{ pageId: p.pageId, path: pathOf.get(p.pageId) ?? p.url, url: p.url, layout: p.layout }]
      : [],
  );
  const rendered =
    measuredPages.length > 0
      ? await runRenderedChecks(checks.renderedChecks(), measuredPages)
      : { ran: [], findings: [], errors: [] };
  // #1886 — the same pass read each page's text after its scripts ran.
  const measured = await measuredTextOutcome(result?.pages ?? [], deps.moduleNames);
  return {
    baseUrl: shown,
    outcome: {
      kind: "completed",
      pages: (result?.pages ?? []).map((p) => ({
        pageId: p.pageId,
        url: display(p.url),
        ...(p.finalUrl ? { finalUrl: display(p.finalUrl) } : {}),
        // #667 — flagged resource URLs move to the shown origin with the page
        // URL, so findings compare and read consistently (a same-site asset on
        // the preview channel must not look third-party next to the page).
        measurement: {
          ...p.measurement,
          failingAudits: p.measurement.failingAudits.map((a) =>
            a.elements
              ? {
                  ...a,
                  elements: a.elements.map((el) => (el.url ? { ...el, url: display(el.url) } : el)),
                }
              : a,
          ),
        },
        performanceRuns: [...p.performanceRuns],
      })),
      pageErrors: (result?.pageErrors ?? []).map((e) => ({
        ...e,
        url: display(e.url),
        message: displayText(e.message),
      })),
      checks: {
        ran: [...checked.ran, ...rendered.ran],
        pages: checked.pages.map((p) => ({ ...p, url: display(p.url) })),
        findings: [...checked.findings, ...rendered.findings, ...measured.findings].map((f) => ({
          ...f,
          message: displayText(f.message),
        })),
        errors: [...checked.errors, ...rendered.errors, ...measured.errors].map((e) => ({
          ...e,
          ...(e.url ? { url: display(e.url) } : {}),
          message: displayText(e.message),
        })),
      },
    },
  };
}

/**
 * #1886 — the findings checks' share of what the audit browser measured:
 * one `structure/rendered-text-differs` error per module whose text
 * changed on an audited page, and a check error for a page whose text
 * could not be read (an unread page is never a clean one).
 */
async function measuredTextOutcome(
  pages: readonly AuditedPage[],
  moduleNames: AuditRunDeps["moduleNames"],
): Promise<{ findings: Finding[]; errors: CheckRunErrorRecord[] }> {
  const findings: Finding[] = [];
  const errors: CheckRunErrorRecord[] = [];
  const differing = pages.filter((p) => p.renderedText.ok && p.renderedText.differences.length > 0);
  const names =
    differing.length > 0 && moduleNames ? await moduleNames() : new Map<string, string>();
  for (const page of pages) {
    const capture = page.renderedText;
    if (capture.ok) {
      findings.push(
        ...renderedTextFindings(page.pageId, capture.differences, (id) => names.get(id)),
      );
    } else {
      errors.push({
        checkId: "structure",
        pageId: page.pageId,
        url: page.url,
        code: "rendered-text-unread",
        message: capture.message,
      });
    }
  }
  return { findings, errors };
}
