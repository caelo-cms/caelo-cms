// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #727 — the findings-check half of an audit: take every page's
 * facts (#1885: kept ones where they hold, the rest read from the staged
 * build, page-facts-pipeline.ts), run every registered findings check over
 * them, and shape the result for `quality_audits.record_result`. The audit
 * worker calls it with the staged origin it resolved for Lighthouse.
 */

import {
  collectStoredFacts,
  type FactsPack,
  type StoredFactsSource,
} from "../stage-facts/stored.js";
import type { StagedBuild } from "./check.js";
import type { ChecksOutcome } from "./outcome.js";
import { collectPageFacts, type FactsStore, type PageToCheck } from "./page-facts-pipeline.js";
import type { RegisteredCheck } from "./registry.js";
import { type CheckDeadline, runFindingChecks } from "./runner.js";
import { stagedBuildAt } from "./staged-build.js";

type FindingsEntry = Extract<RegisteredCheck, { kind: "findings" }>;

/** What the findings checks of one audit read, besides its checks. */
export interface StagedCheckInput {
  /**
   * Every published page with its URL on the staged origin and its file's
   * hash; with `stored`, also where the facts the Stage took of it are kept.
   */
  readonly pages: readonly (PageToCheck & { readonly pack?: FactsPack | null })[];
  /**
   * Epic #1872 — the facts a pipeline Stage took while it rendered
   * (stage-facts/stored.ts). Set: the checks judge from them, no page is
   * read and `store` is not used.
   */
  readonly stored?: StoredFactsSource;
  /**
   * The staged origin the pages live on (and the one shown to operators),
   * with its own answer for a path where it knows its file list
   * (staged-build.ts).
   */
  readonly origin: Parameters<typeof stagedBuildAt>[0];
  /** Where facts are kept; null: every page is read (see page-facts-pipeline.ts). */
  readonly store: FactsStore | null;
  readonly fetcher?: typeof fetch;
  /** When the checks must have ended (quality/audit-time.ts). */
  readonly deadline?: CheckDeadline;
}

/** What one run did besides its outcome (the audit's own log). */
export interface StagedCheckStats {
  /** Pages read from the staged origin, and pages whose facts were kept. */
  readonly read: number;
  readonly kept: number;
  /** Bytes of HTML read, and of kept facts read (records and parts). */
  readonly htmlBytes: number;
  readonly keptBytes: number;
  /** Distinct facts parts the pages share. */
  readonly parts: number;
  /** Where the time went, in milliseconds. */
  readonly timings: {
    /** Taking or loading every page's facts. */
    readonly facts: number;
    /** Each check's `run`, in run order. */
    readonly checks: readonly { readonly checkId: string; readonly ms: number }[];
    /** The checks' questions to the staged build: how many, and their time added up. */
    readonly probes: number;
    readonly probeMs: number;
    readonly texts: number;
    readonly textMs: number;
  };
}

/**
 * `build` answering the text of `files` from memory: the files whose text
 * came with the pages' facts are files of the build named by their
 * content, so the text is what the build serves at that path.
 */
function withFiles(
  build: StagedBuild,
  files: ReadonlyMap<string, string> | undefined,
): StagedBuild {
  if (files === undefined || files.size === 0) return build;
  return { ...build, text: async (path) => files.get(path) ?? build.text(path) };
}

/** `build` with its questions counted and timed. */
function counted(build: StagedBuild): {
  build: StagedBuild;
  counts: { probes: number; probeMs: number; texts: number; textMs: number };
} {
  const counts = { probes: 0, probeMs: 0, texts: 0, textMs: 0 };
  return {
    counts,
    build: {
      ...build,
      async probe(path) {
        const at = performance.now();
        try {
          return await build.probe(path);
        } finally {
          counts.probes += 1;
          counts.probeMs += performance.now() - at;
        }
      },
      async text(path) {
        const at = performance.now();
        try {
          return await build.text(path);
        } finally {
          counts.texts += 1;
          counts.textMs += performance.now() - at;
        }
      },
    },
  };
}

/**
 * Run the findings checks over the staged build.
 *
 * @param checks - the registry's findings entries. None: nothing is read.
 */
export async function runChecksOnStagedBuild(
  checks: readonly FindingsEntry[],
  input: StagedCheckInput,
): Promise<ChecksOutcome & { readonly stats: StagedCheckStats }> {
  const ran = checks.map((c) => ({ id: c.id, title: c.title, scope: c.scope, source: c.source }));
  if (checks.length === 0) {
    return {
      ran,
      pages: [],
      findings: [],
      errors: [],
      stats: {
        read: 0,
        kept: 0,
        htmlBytes: 0,
        keptBytes: 0,
        parts: 0,
        timings: { facts: 0, checks: [], probes: 0, probeMs: 0, texts: 0, textMs: 0 },
      },
    };
  }
  const fetcher = input.fetcher ?? fetch;
  const factsAt = performance.now();
  const collected = input.stored
    ? await collectStoredFacts(
        checks.map((c) => c.check),
        input.pages.map((p) => ({ ...p, pack: p.pack ?? null })),
        input.stored,
        input.deadline ? { deadline: input.deadline } : {},
      )
    : await collectPageFacts(
        checks.map((c) => c.check),
        input.pages,
        {
          store: input.store,
          fetcher,
          ...(input.deadline ? { deadline: input.deadline } : {}),
        },
      );
  // A check whose facts step threw has failed already: it does not run on
  // facts it lacks, and its error names no page, so it measured nothing
  // anywhere (none of its acceptances move, record-checks.ts).
  const factsMs = performance.now() - factsAt;
  const broken = new Set(collected.checkErrors.map((e) => e.checkId));
  // Counted: the questions that reach the staged build, not the ones the
  // facts answered.
  const staged = counted(stagedBuildAt(input.origin, fetcher));
  const result = await runFindingChecks(
    checks.filter((c) => !broken.has(c.id)),
    collected.pages,
    withFiles(staged.build, collected.files),
    input.deadline,
  );
  return {
    ran,
    pages: collected.pages.map((p) => ({ pageId: p.pageId, url: p.url })),
    findings: [...result.findings],
    errors: [
      ...collected.errors.map((e) => ({
        checkId: null,
        ...("pageId" in e ? { pageId: e.pageId, url: e.url } : {}),
        code: e.code,
        message: e.message,
      })),
      ...collected.checkErrors.map((e) => ({
        checkId: e.checkId,
        code: "check-failed",
        message: e.message,
      })),
      ...result.errors.map((e) => ({
        checkId: e.checkId,
        ...(e.pageId ? { pageId: e.pageId } : {}),
        code: "check-failed",
        message: e.message,
      })),
    ],
    stats: {
      read: collected.read,
      kept: collected.kept,
      htmlBytes: collected.htmlBytes,
      keptBytes: collected.keptBytes,
      parts: collected.parts,
      timings: {
        facts: Math.round(factsMs),
        checks: result.timings,
        probes: staged.counts.probes,
        probeMs: Math.round(staged.counts.probeMs),
        texts: staged.counts.texts,
        textMs: Math.round(staged.counts.textMs),
      },
    },
  };
}
