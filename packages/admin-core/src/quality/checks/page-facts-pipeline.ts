// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 (epic #1872, step I) — the pages an audit's checks read, as facts.
 *
 * Every findings check takes what it needs of a page once, in a pure step
 * (`QualityCheck.facts`): its facts are a function of the page's bytes, its
 * address and the dependencies the step noted (a module's template), and
 * of nothing else. So facts taken once hold for as long as all of these
 * do, and the audit keeps them (`quality_page_facts`, migration 1170):
 *
 * - The admin hands each page over with the hash of the file the Stage
 *   wrote for it (the build record's, `stage_page_records.files`). A page
 *   whose facts were taken from a file with that hash, by this Caelo and
 *   these checks, with every noted dependency's digest still the same, is
 *   not read at all: its facts are the ones kept.
 * - Every other page is read from the staged origin, its facts taken and
 *   handed to the admin to keep, and its HTML dropped: at most
 *   {@link PAGE_FETCH_CONCURRENCY} pages' HTML are held at once, whatever
 *   the size of the site.
 * - The checks then judge every page from its facts (`run` never sees
 *   HTML), so a rule across pages judges the whole site as before.
 *
 * Why the findings equal those of an audit that reads every page: a check's
 * `run` reads facts only, and each page's facts are the same whether kept
 * or taken now, because the key holds everything `facts` reads. The record
 * is trusted the way Publish live trusts it (its oracle and the Stage's
 * sample check prove it); each audit still reads a few kept pages again
 * ({@link FACTS_SAMPLE}) and every page it reads anyway, and a file that is
 * not the one the record names fails the audit loudly.
 *
 * Kept only where the origin serves the build's files as they are (the
 * audit's loopback origin, which never redirects): a staging host may
 * answer a page with a redirect or rewrite it, which no kept fact knows.
 */

import { createHash } from "node:crypto";
import { CAELO_VERSION } from "@caelo-cms/shared";
import {
  type AuditPage,
  FACTS_ORIGIN,
  type PreparedFacts,
  type QualityCheck,
  type StagedPage,
} from "./check.js";
import {
  fetchOne,
  fileHash,
  PAGE_FETCH_CONCURRENCY,
  type PageFetchError,
  type PageToFetch,
} from "./fetch-pages.js";
import { factsCodeIdentity } from "./page-facts-code.js";
import { type FactsPart, joinFacts, partDigest, partRefs, splitFacts } from "./page-facts-parts.js";
import { sharePageParse } from "./page-parse.js";
import type { CheckDeadline } from "./runner.js";

/**
 * The manual override: raised only when what a facts step takes changes in
 * a way neither the release nor the digest of the facts code shows (a
 * change in a package the facts code imports by name, between releases).
 * Any change to the facts code itself is in the key already
 * (page-facts-code.ts).
 */
export const AUDIT_FACTS_EPOCH = 1;

/**
 * What kept facts were taken with: the override, Caelo's release (an update
 * takes every page's facts again) and the digest of the facts code as this
 * process runs it (a change to a facts step off a release does too).
 */
export function factsVersion(): string {
  return `${AUDIT_FACTS_EPOCH}/${CAELO_VERSION}/${factsCodeIdentity(import.meta.url)}`;
}

/** Kept pages each audit reads again and compares with the record. */
export const FACTS_SAMPLE = 3;

/** {@link FACTS_SAMPLE}, or `CAELO_AUDIT_FACTS_SAMPLE` in tests that count the pages read. */
function defaultSample(): number {
  const set = process.env.CAELO_AUDIT_FACTS_SAMPLE;
  return set === undefined ? FACTS_SAMPLE : Number(set);
}

/** Pages whose facts are handed to the admin in one report. */
export const FACTS_WRITE_BATCH = 50;

/**
 * Pages whose kept records are asked for in one report, and parts in one
 * report (the reports' limit): every report is a round trip and a few
 * statements of the admin.
 */
export const FACTS_READ_BATCH = 1000;

/** A page of the staged build to check, with the hash of its file. */
export interface PageToCheck extends PageToFetch {
  /**
   * The hash of the file the Stage wrote for the page (the build record's,
   * `fileHash` of the generator); null when the record names none (no
   * record of the audited build): the page is then read.
   */
  readonly outputHash: string | null;
}

/** Facts the admin keeps for one page. */
export interface KeptFacts {
  readonly pageId: string;
  /** Digest of what the facts were taken from ({@link factsKey}). */
  readonly key: string;
  /** `<checkId>/<dependency>` → its digest when the facts were taken (a check id has no `/`). */
  readonly deps: Readonly<Record<string, string>>;
  /**
   * Check id → its facts, each shared field as the digests of its parts
   * (page-facts-parts.ts): the page's record.
   */
  readonly facts: Readonly<Record<string, unknown>>;
  /** Every part the record names. */
  readonly parts: readonly string[];
}

/** Where the audit keeps facts (the admin's `quality_page_facts`, through the job's reports). */
export interface FactsStore {
  /** The kept records of `pages` whose key is the one given; others are absent. */
  read(pages: readonly { readonly pageId: string; readonly key: string }[]): Promise<KeptFacts[]>;
  /** The kept parts among `digests`; a part not kept is absent. */
  readParts(digests: readonly string[]): Promise<FactsPart[]>;
  /** Keep these records (a page's earlier record is replaced) and these parts. */
  write(records: readonly KeptFacts[], parts: readonly FactsPart[]): Promise<void>;
  /** Bytes the store has answered so far (the audit's log). */
  bytesRead?(): number;
}

/**
 * A check's facts step failing (on pages, or before any). The check then
 * does not run at all, so the error names no page: a check that did not
 * run measured nothing anywhere, and none of its acceptances may move
 * (`measuredCheckIdsFor`). The pages it failed on are named in the message.
 */
export interface FactsCheckError {
  readonly checkId: string;
  readonly message: string;
}

/**
 * A page the checks could not judge (`pageId`), or pages they never reached
 * (no `pageId`: the deadline's one error for all of them, which must fail
 * the audit even when the page it names first is deleted meanwhile).
 */
export type FactsPageError = PageFetchError | Omit<PageFetchError, "pageId" | "url">;

/** What {@link collectPageFacts} hands the checks. */
export interface CollectedPages {
  /** Every page the checks judge, in the order given, with its facts. */
  readonly pages: readonly AuditPage[];
  /** Pages that could not be read, and files that are not the record's. */
  readonly errors: readonly FactsPageError[];
  /** Checks whose facts step threw: one entry per check, naming no page. */
  readonly checkErrors: readonly FactsCheckError[];
  /** How many pages were read from the staged origin, and how many kept. */
  readonly read: number;
  readonly kept: number;
  /** Bytes of HTML read, and bytes of kept facts read (records and parts). */
  readonly htmlBytes: number;
  readonly keptBytes: number;
  /** Distinct parts the pages' facts share. */
  readonly parts: number;
  /** Most pages' HTML held at once (tests: never more than the readers). */
  readonly peakHeld: number;
  /**
   * Epic #1872 — files of the build whose text came with the pages' facts
   * (the module scripts a pipeline Stage's pages name), by path: a check
   * that asks the staged build for one is answered from here.
   */
  readonly files?: ReadonlyMap<string, string>;
}

/** The file hash the generator records of `html` written as UTF-8 ({@link fileHash}). */
export function htmlHash(html: string | Uint8Array): string {
  return fileHash(html);
}

/** The URL path a page is served at (what its facts saw of its address). */
function urlPath(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

/**
 * The key of a page's facts: everything they are a function of besides
 * their noted dependencies. Exported for tests.
 */
export function factsKey(
  checkIds: readonly string[],
  page: Pick<PageToFetch, "path" | "url" | "notFoundPage">,
  hash: string,
  version: string = factsVersion(),
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        version,
        [...checkIds].sort(),
        hash,
        page.path,
        urlPath(page.url),
        page.notFoundPage === true,
      ]),
    )
    .digest("hex");
}

/** Fisher-Yates over a copy; `random` is injectable for tests. */
function sampleOf<T>(items: readonly T[], n: number, random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy.slice(0, n);
}

/** Options of {@link collectPageFacts}. */
export interface CollectOptions {
  /** Where facts are kept; null: every page is read and nothing is kept. */
  readonly store: FactsStore | null;
  readonly fetcher?: typeof fetch;
  readonly deadline?: CheckDeadline;
  /** Kept pages read again per audit ({@link FACTS_SAMPLE}). */
  readonly sample?: number;
  readonly random?: () => number;
}

/**
 * The facts of every page `checks` judge: kept where they hold, taken from
 * the staged origin otherwise (see the file comment).
 *
 * @param checks - the findings checks of the audit; those without a facts
 *   step read no page.
 * @param pages - every published page of the staged build, homepage first.
 */
export async function collectPageFacts(
  checks: readonly QualityCheck[],
  pages: readonly PageToCheck[],
  options: CollectOptions,
): Promise<CollectedPages> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.deadline?.now ?? Date.now;
  const checkErrors: FactsCheckError[] = [];
  const prepared = new Map<string, PreparedFacts>();
  for (const c of checks) {
    if (!c.facts) continue;
    try {
      prepared.set(c.id, await c.facts.prepare());
    } catch (e) {
      // A source read failing: the check fails loudly; the others go on.
      checkErrors.push({
        checkId: c.id,
        message: `check '${c.id}' failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  // The key names every check that takes facts, also one that could not
  // prepare: facts kept without its part never stand for a full set.
  const factCheckIds = checks.flatMap((c) => (c.facts ? [c.id] : [])).sort();
  const version = factsVersion();
  const store = options.store;

  const shared = new Map<string, readonly string[]>();
  for (const c of checks)
    if (c.facts?.shared && prepared.has(c.id)) shared.set(c.id, c.facts.shared);
  // Every part the audit holds, once: each page carrying it points at its items.
  const parts = new Map<string, readonly unknown[]>();
  // Parts the store keeps already (read, or written by this audit).
  const stored = new Set<string>();

  // Kept facts by page, where the key and every noted dependency still hold.
  const facts = new Map<string, Readonly<Record<string, unknown>>>();
  const kept = new Set<string>();
  const expected = new Map<string, string>();
  const corrupt: string[] = [];
  if (store !== null && prepared.size > 0 && prepared.size === factCheckIds.length) {
    for (const p of pages) {
      if (p.outputHash !== null)
        expected.set(p.pageId, factsKey(factCheckIds, p, p.outputHash, version));
    }
    const asks = [...expected].map(([pageId, key]) => ({ pageId, key }));
    const records = new Map<string, KeptFacts>();
    for (let i = 0; i < asks.length; i += FACTS_READ_BATCH) {
      for (const k of await store.read(asks.slice(i, i + FACTS_READ_BATCH))) {
        if (expected.get(k.pageId) === k.key && depsHold(k.deps, prepared)) {
          records.set(k.pageId, k);
        }
      }
    }
    const wanted = [...new Set([...records.values()].flatMap((r) => r.parts))];
    for (let i = 0; i < wanted.length; i += FACTS_READ_BATCH) {
      for (const part of await store.readParts(wanted.slice(i, i + FACTS_READ_BATCH))) {
        // The digest a part is kept under vouches for its items: one whose
        // items are not what it names is not used (its pages are read
        // again and write it anew), and fails the audit loudly.
        if (partDigest(part.items) !== part.digest) {
          corrupt.push(part.digest);
          continue;
        }
        parts.set(part.digest, part.items);
        stored.add(part.digest);
      }
    }
    for (const [pageId, record] of records) {
      // A part the store no longer keeps: the page is read again.
      const joined = joinFacts(record.facts, parts, shared);
      if (joined === null) continue;
      facts.set(pageId, joined);
      kept.add(pageId);
    }
  }

  const redirected = new Map<string, string>();
  const verify = new Set(
    sampleOf(
      pages.filter((p) => kept.has(p.pageId)),
      options.sample ?? defaultSample(),
      options.random ?? Math.random,
    ).map((p) => p.pageId),
  );
  const toRead = pages.filter((p) => !kept.has(p.pageId) || verify.has(p.pageId));

  const errors: FactsPageError[] = [];
  const failures = new Map<string, StepFailure>();
  const unread: PageToCheck[] = [];
  let pending: KeptFacts[] = [];
  let pendingParts: FactsPart[] = [];
  let writing: Promise<void> = Promise.resolve();
  const flush = (all: boolean) => {
    if (store === null || pending.length === 0) return;
    if (!all && pending.length < FACTS_WRITE_BATCH) return;
    const batch = pending;
    const batchParts = pendingParts;
    pending = [];
    pendingParts = [];
    writing = writing.then(() => store.write(batch, batchParts));
  };
  let htmlBytes = 0;
  let held = 0;
  let peakHeld = 0;
  let read = 0;
  let next = 0;
  const reader = async (): Promise<void> => {
    for (;;) {
      if (options.deadline && now() >= options.deadline.at) return;
      const page = toRead[next++];
      if (page === undefined) return;
      const got = await fetchOne(page, fetcher);
      read += 1;
      if (!("html" in got)) {
        errors.push(got);
        facts.delete(page.pageId);
        continue;
      }
      held += 1;
      peakHeld = Math.max(peakHeld, held);
      htmlBytes += got.html.length;
      try {
        // Of the bytes staging served, as the record hashed the file.
        const hash = got.hash;
        if (
          page.outputHash !== null &&
          got.redirectedTo === undefined &&
          hash !== page.outputHash
        ) {
          errors.push(mismatch(page, hash));
        } else if (kept.has(page.pageId)) {
          // A kept page read again to check the record: its file is the one
          // its kept facts were taken from.
          continue;
        }
        const taken = takeFacts(got, prepared, failures);
        // The page's runs of shared items, each held once: a part another
        // page carries already gives this page that page's items.
        const split = splitFacts(taken.facts, shared);
        const fresh: FactsPart[] = [];
        for (const part of split.parts) {
          if (!parts.has(part.digest)) parts.set(part.digest, part.items);
          if (!stored.has(part.digest)) {
            stored.add(part.digest);
            fresh.push(part);
          }
        }
        facts.set(page.pageId, joinFacts(split.record, parts, shared) as Record<string, unknown>);
        if (got.redirectedTo !== undefined) redirected.set(page.pageId, got.redirectedTo);
        // Only facts of the file as built are kept: a redirect answers for
        // another document, and a broken step takes it again next time.
        if (
          got.redirectedTo === undefined &&
          !taken.failed &&
          prepared.size === factCheckIds.length &&
          prepared.size > 0
        ) {
          pending.push({
            pageId: page.pageId,
            key: factsKey(factCheckIds, page, hash, version),
            deps: taken.deps,
            facts: split.record,
            parts: partRefs(split.record, shared),
          });
          pendingParts.push(...fresh);
          flush(false);
        }
      } finally {
        held -= 1;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PAGE_FETCH_CONCURRENCY, toRead.length) }, () => reader()),
  );
  flush(true);
  await writing;
  // Readers stop at the deadline: what they never took is not checked.
  for (const p of toRead.slice(next)) if (!facts.has(p.pageId)) unread.push(p);
  const first = unread[0];
  if (first) {
    // One error for all of them, so a site of 50,000 pages cannot swell the
    // audit's report; the pages not read are not checked, and none of their
    // acceptances move. It names no page: an error of a page deleted while
    // the audit ran is dropped, and this one must fail the audit whatever
    // happened to the first page it names.
    errors.push({
      code: "page-fetch-deadline",
      message: `${unread.length} of ${pages.length} pages were not fetched (the first: ${first.path}): the audit's time for its findings checks ran out (its job also keeps room for Lighthouse and its reports). Next step: Stage again; if it happens again, report it with bug_report.`,
    });
  }
  checkErrors.push(...stepErrors(failures));
  const firstCorrupt = corrupt[0];
  if (firstCorrupt !== undefined) {
    errors.push({
      code: "facts-part-mismatch",
      message: `${corrupt.length} kept facts part(s) are not what their digest names (the first: ${firstCorrupt}): the pages that carry them were read again and the parts kept anew, so this audit's findings stand, but the kept facts were altered outside the audit. A Caelo bug: report it with bug_report, then Stage again.`,
    });
  }
  const auditPages: AuditPage[] = [];
  for (const p of pages) {
    const f = facts.get(p.pageId);
    if (f === undefined) continue;
    const redirectedTo = redirected.get(p.pageId);
    auditPages.push({
      pageId: p.pageId,
      path: p.path,
      url: p.url,
      ...(p.notFoundPage ? { notFoundPage: true as const } : {}),
      ...(redirectedTo !== undefined ? { redirectedTo } : {}),
      facts: f,
    });
  }
  return {
    pages: auditPages,
    errors,
    checkErrors,
    read,
    kept: kept.size,
    peakHeld,
    htmlBytes,
    keptBytes: store?.bytesRead?.() ?? 0,
    parts: parts.size,
  };
}

/** Whether every dependency kept facts noted has the digest it had. */
function depsHold(
  deps: Readonly<Record<string, string>>,
  prepared: ReadonlyMap<string, PreparedFacts>,
): boolean {
  for (const [key, digest] of Object.entries(deps)) {
    const at = key.indexOf("/");
    const check = prepared.get(key.slice(0, at));
    if (!check || check.digest(key.slice(at + 1)) !== digest) return false;
  }
  return true;
}

/** A check's facts step failing on pages: how often, and on which page first. */
export interface StepFailure {
  first: string;
  message: string;
  pages: number;
}

/** One error per check whose facts step failed on a page (see {@link FactsCheckError}). */
export function stepErrors(failures: ReadonlyMap<string, StepFailure>): FactsCheckError[] {
  return [...failures].map(([checkId, f]) => ({
    checkId,
    message:
      f.pages === 1
        ? `check '${checkId}' on ${f.first} failed: ${f.message}`
        : `check '${checkId}' failed on ${f.pages} pages (the first: ${f.first}): ${f.message}`,
  }));
}

/**
 * Every check's facts of one page, with the dependencies they noted. A step
 * that throws is counted in `failures` and leaves its check out of the
 * page's facts. The one way facts are taken: by the audit that reads a
 * page from staging and by the Stage pipeline's shard, right behind the
 * render (stage-facts/consumer.ts).
 */
export function takeFacts(
  page: StagedPage,
  prepared: ReadonlyMap<string, PreparedFacts>,
  failures: Map<string, StepFailure>,
): { facts: Record<string, unknown>; deps: Record<string, string>; failed: boolean } {
  const facts: Record<string, unknown> = {};
  const deps: Record<string, string> = {};
  // The facts see the page on a fixed origin: they never hold the audit's.
  const atFactsOrigin: StagedPage = { ...page, url: `${FACTS_ORIGIN}${urlPath(page.url)}` };
  // The steps that read the page alike share one parse of it (page-parse.ts).
  sharePageParse(atFactsOrigin);
  let failed = false;
  for (const [checkId, check] of prepared) {
    try {
      const taken = check.extract(atFactsOrigin, (dep) => {
        deps[`${checkId}/${dep}`] = check.digest(dep);
      });
      // Kept facts come back through JSON: facts that JSON would change (a
      // Set, an undefined field, NaN) would make kept and fresh differ.
      assertPlainJson(taken, `the facts of check '${checkId}'`);
      facts[checkId] = taken;
    } catch (e) {
      failed = true;
      const known = failures.get(checkId);
      if (known) known.pages += 1;
      else
        failures.set(checkId, {
          first: page.path,
          message: e instanceof Error ? e.message : String(e),
          pages: 1,
        });
    }
  }
  return { facts, deps, failed };
}

/**
 * Throws unless `value` is what JSON gives back unchanged: null, a boolean,
 * a string, a finite number, a plain array, or a plain object without an
 * undefined field. Exported for tests.
 */
export function assertPlainJson(value: unknown, where: string): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new Error(`${where} hold ${value}, which JSON keeps as null`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) throw new Error(`${where} hold an array with a hole at ${i}`);
      assertPlainJson(value[i], where);
    }
    return;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(
        `${where} hold a ${proto?.constructor?.name ?? "non-plain object"}, which JSON does not keep`,
      );
    }
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined)
        throw new Error(`${where} hold an undefined field '${k}', which JSON drops`);
      assertPlainJson(v, where);
    }
    return;
  }
  throw new Error(`${where} hold a ${typeof value}, which JSON does not keep`);
}

function mismatch(page: PageToCheck, hash: string): PageFetchError {
  return {
    pageId: page.pageId,
    url: page.url,
    code: "facts-record-mismatch",
    message: `staging serves another file for ${page.path} than the Stage's build record names (${hash}, recorded ${page.outputHash}): the record that decides which pages a Stage builds does not match what it built, so this audit cannot vouch for the pages it keeps. A Caelo bug: report it with bug_report, then Stage with "Build everything again".`,
  };
}

/**
 * The facts of `pages`, taken now with every check's step, in order: what
 * an audit that keeps nothing gives its checks. For tests and callers that
 * hold the HTML already.
 */
export async function auditPagesOf(
  checks: readonly QualityCheck[],
  pages: readonly StagedPage[],
): Promise<AuditPage[]> {
  const prepared = new Map<string, PreparedFacts>();
  for (const c of checks) if (c.facts) prepared.set(c.id, await c.facts.prepare());
  const failures = new Map<string, StepFailure>();
  const out = pages.map(
    (p): AuditPage => ({
      pageId: p.pageId,
      path: p.path,
      url: p.url,
      ...(p.notFoundPage ? { notFoundPage: true as const } : {}),
      ...(p.redirectedTo !== undefined ? { redirectedTo: p.redirectedTo } : {}),
      facts: takeFacts(p, prepared, failures).facts,
    }),
  );
  const firstError = stepErrors(failures)[0];
  if (firstError) throw new Error(firstError.message);
  return out;
}
