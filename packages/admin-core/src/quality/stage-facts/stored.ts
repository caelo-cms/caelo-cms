// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pages an audit's checks judge, from
 * the facts the Stage took while it rendered them
 * (`docs/quality-checks.md`, "Facts taken while the page is rendered").
 *
 * The audit of a pipeline Stage reads no page. The admin hands each page
 * over with the run and chunk it was last rendered in and the hash of its
 * file, from the pipeline's record; this asks for the kept object of every
 * such chunk once (chunk-facts.ts), takes each page's facts from the
 * object its row names, and hands the checks every page with its facts, as
 * the audit that reads pages does (checks/page-facts-pipeline.ts). `run`
 * never sees HTML either way, so the rules across pages judge the whole
 * site as before.
 *
 * Why the findings equal those of an audit that reads every page: the
 * facts were taken by the same steps from the same bytes. That the bytes
 * are the same is held here, page by page: the hash the facts were taken
 * from is the hash the record keeps of the page's file, which the
 * coordinator took from the bytes it published. So is the address: a page
 * whose path, URL or 404 role is not the one its facts saw is not judged
 * from them. `stage-facts-parity.integration.test.ts` proves the equality.
 *
 * Nothing here falls back to reading a page: a kept object that is gone,
 * unreadable, of another Caelo or not of the page's file is an error that
 * fails the audit and names the next step (CLAUDE.md §2, no fallbacks).
 */

import type { AuditPage, QualityCheck } from "../checks/check.js";
import type { PageToFetch } from "../checks/fetch-pages.js";
import { joinFacts, type SharedFields } from "../checks/page-facts-parts.js";
import {
  type CollectedPages,
  type FactsPageError,
  type StepFailure,
  stepErrors,
} from "../checks/page-facts-pipeline.js";
import type { CheckDeadline } from "../checks/runner.js";
import { decodeChunkFacts, type FactsStamp } from "./chunk-facts.js";
import { stageFactsStamp } from "./consumer.js";
import { stampText } from "./host.js";

/** The chunk of a run a page was last rendered in: where its facts are kept. */
export interface FactsPack {
  readonly runId: string;
  readonly chunk: number;
}

/** A page of a pipeline Stage to judge, as the admin hands it over. */
export interface StoredFactsPage extends PageToFetch {
  /** The hash the record keeps of the page's file; null when it names none. */
  readonly outputHash: string | null;
  /** Where the page's facts are kept; null: the record holds no such page. */
  readonly pack: FactsPack | null;
}

/** Where kept facts are read (the admin, through the job's reports). */
export interface StoredFactsSource {
  /**
   * The kept objects of the first of `packs`, as kept: at least one
   * answer, in order, `bytes` null where the store holds none. What is not
   * answered is asked for again.
   */
  read(
    packs: readonly FactsPack[],
  ): Promise<readonly (FactsPack & { readonly bytes: Uint8Array | null })[]>;
}

/** Kept objects asked for in one report. */
export const STORED_FACTS_READ_BATCH = 16;

const packKey = (p: FactsPack): string => `${p.runId}/${p.chunk}`;

/** The path and query a URL is served at. */
function urlPathOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

const REBUILD =
  'Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll); if it happens again, report it with bug_report.';

/** One error for pages that share a cause, naming how many and the first: never one per page of a site. */
function groupError(
  code: string,
  pages: readonly StoredFactsPage[],
  what: string,
): FactsPageError | null {
  const first = pages[0];
  if (first === undefined) return null;
  return {
    code,
    message: `${pages.length} page(s) could not be checked (the first: ${first.path}): ${what}`,
  };
}

/**
 * The facts of every page `checks` judge, from the kept objects of a
 * pipeline Stage.
 *
 * @param checks - the findings checks of the audit; those without a facts
 *   step read no page.
 * @param pages - every published page of the staged build, homepage first.
 */
export async function collectStoredFacts(
  checks: readonly QualityCheck[],
  pages: readonly StoredFactsPage[],
  source: StoredFactsSource,
  options: { readonly deadline?: CheckDeadline; readonly stamp?: FactsStamp } = {},
): Promise<CollectedPages> {
  const now = options.deadline?.now ?? Date.now;
  const mine = options.stamp ?? stageFactsStamp();
  const factCheckIds = checks.flatMap((c) => (c.facts ? [c.id] : []));
  const shared: SharedFields = new Map(
    checks.flatMap((c) => (c.facts?.shared ? [[c.id, c.facts.shared] as const] : [])),
  );
  const errors: FactsPageError[] = [];
  const push = (e: FactsPageError | null) => {
    if (e !== null) errors.push(e);
  };
  // The checks of this audit that take facts must be the ones the objects
  // hold facts of: a check without its facts would read as "no findings".
  const stampChecks = new Set(mine.checks);
  const unknown = factCheckIds.filter((id) => !stampChecks.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `check(s) ${unknown.join(", ")} take facts of a page, and the Stage pipeline's facts consumer takes none for them: a Caelo bug; report it with bug_report`,
    );
  }

  const byPack = new Map<string, { pack: FactsPack; pages: StoredFactsPage[] }>();
  const unrecorded: StoredFactsPage[] = [];
  for (const p of pages) {
    if (p.pack === null) {
      unrecorded.push(p);
      continue;
    }
    const key = packKey(p.pack);
    const group = byPack.get(key) ?? { pack: p.pack, pages: [] };
    group.pages.push(p);
    byPack.set(key, group);
  }
  // A page the build's record does not hold was published after the Stage
  // was built: the staged build has no such page (an audit that reads
  // pages gets a 404 for it).
  push(
    groupError(
      "page-status",
      unrecorded,
      "the staged build does not hold them (published after the Stage was built). Next step: Stage again.",
    ),
  );

  // Every part the audit holds, once: each page carrying it points at its items.
  const parts = new Map<string, readonly unknown[]>();
  // The module scripts the pages name, by path: named by their content, so
  // one path is one text in whichever chunk's object it lies.
  const files = new Map<string, string>();
  const facts = new Map<string, Readonly<Record<string, unknown>>>();
  const failures = new Map<string, StepFailure>();
  const gone: StoredFactsPage[] = [];
  const stale: StoredFactsPage[] = [];
  const unread: StoredFactsPage[] = [];
  let keptBytes = 0;
  let unreadable: { pages: StoredFactsPage[]; why: string } | null = null;

  const take = (group: { pages: StoredFactsPage[] }, bytes: Uint8Array | null): void => {
    if (bytes === null) {
      gone.push(...group.pages);
      return;
    }
    keptBytes += bytes.length;
    let decoded: ReturnType<typeof decodeChunkFacts>;
    try {
      decoded = decodeChunkFacts(bytes);
    } catch (e) {
      unreadable ??= { pages: [], why: e instanceof Error ? e.message : String(e) };
      unreadable.pages.push(...group.pages);
      return;
    }
    const { header, body } = decoded;
    if (
      header.taken.epoch !== mine.epoch ||
      header.taken.release !== mine.release ||
      factCheckIds.some((id) => !header.taken.checks.includes(id))
    ) {
      stale.push(...group.pages);
      return;
    }
    for (const [digest, items] of Object.entries(body.parts)) {
      if (!parts.has(digest)) parts.set(digest, items);
    }
    for (const [path, text] of Object.entries(body.scripts ?? {})) {
      if (!files.has(path)) files.set(path, text);
    }
    for (const page of group.pages) {
      const kept = body.pages[page.pageId];
      if (kept === undefined) {
        gone.push(page);
        continue;
      }
      if (page.outputHash !== null && kept.hash !== page.outputHash) {
        errors.push({
          pageId: page.pageId,
          url: page.url,
          code: "facts-record-mismatch",
          message: `the facts kept for ${page.path} were taken from another file than the Stage's build record names (${kept.hash}, recorded ${page.outputHash}): the record that decides which pages a Stage builds does not match what it built, so this audit cannot vouch for the pages it keeps. A Caelo bug: report it with bug_report, then Stage with "Build everything again".`,
        });
        continue;
      }
      if (
        kept.path !== page.path ||
        kept.urlPath !== urlPathOf(page.url) ||
        kept.notFound !== (page.notFoundPage === true)
      ) {
        errors.push({
          pageId: page.pageId,
          url: page.url,
          code: "page-status",
          message: `${page.path} is not where the staged build holds it (${kept.urlPath}): the page moved after the Stage was built. Next step: Stage again.`,
        });
        continue;
      }
      const joined = joinFacts(kept.facts, parts, shared);
      if (joined === null) {
        unreadable ??= { pages: [], why: "a part its facts name is not in its chunk's object" };
        unreadable.pages.push(page);
        continue;
      }
      facts.set(page.pageId, joined);
      for (const [checkId, message] of Object.entries(kept.failed ?? {})) {
        const known = failures.get(checkId);
        if (known) known.pages += 1;
        else failures.set(checkId, { first: page.path, message, pages: 1 });
      }
    }
  };

  let asked = [...byPack.values()];
  while (asked.length > 0) {
    if (options.deadline && now() >= options.deadline.at) {
      for (const group of asked) unread.push(...group.pages);
      break;
    }
    const batch = asked.slice(0, STORED_FACTS_READ_BATCH);
    const answers = await source.read(batch.map((g) => g.pack));
    if (answers.length === 0 || answers.length > batch.length) {
      throw new Error(
        `the admin answered ${answers.length} of ${batch.length} kept facts objects asked for: a Caelo bug`,
      );
    }
    for (const [i, answer] of answers.entries()) {
      const group = batch[i];
      if (group === undefined || packKey(answer) !== packKey(group.pack)) {
        throw new Error("the admin answered another kept facts object than the one asked for");
      }
      take(group, answer.bytes);
    }
    asked = asked.slice(answers.length);
  }

  push(
    groupError(
      "facts-missing",
      gone,
      `the facts the Stage took of them are not kept any more. A Caelo bug. ${REBUILD}`,
    ),
  );
  push(
    groupError(
      "facts-stale",
      stale,
      `their facts were taken by another Caelo or other checks than this audit runs (${stampText(mine)}). ${REBUILD}`,
    ),
  );
  const broken = unreadable as { pages: StoredFactsPage[]; why: string } | null;
  if (broken !== null) {
    push(
      groupError(
        "facts-unreadable",
        broken.pages,
        `their kept facts cannot be read (${broken.why}). A Caelo bug. ${REBUILD}`,
      ),
    );
  }
  push(
    groupError(
      "page-fetch-deadline",
      unread,
      "the audit's time for its findings checks ran out before their facts were read (its job also keeps room for Lighthouse and its reports). Next step: Stage again; if it happens again, report it with bug_report.",
    ),
  );

  const auditPages: AuditPage[] = [];
  for (const p of pages) {
    const f = facts.get(p.pageId);
    if (f === undefined) continue;
    auditPages.push({
      pageId: p.pageId,
      path: p.path,
      url: p.url,
      ...(p.notFoundPage ? { notFoundPage: true as const } : {}),
      facts: f,
    });
  }
  return {
    pages: auditPages,
    errors,
    checkErrors: stepErrors(failures),
    read: 0,
    kept: auditPages.length,
    peakHeld: 0,
    htmlBytes: 0,
    keptBytes,
    parts: parts.size,
    files,
  };
}
