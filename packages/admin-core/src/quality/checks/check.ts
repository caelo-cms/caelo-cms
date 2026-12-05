// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #727 — the check interface. A check looks at the STAGED build (the
 * one Publish live would ship; maintainer decision: never the live site)
 * and reports findings. It has no write access: fixes stay with the AI's
 * tools, reached through the chat's fix offer.
 *
 * Two scopes:
 * - `page`: `run` is called once per page of the staged build with that
 *   page's rendered HTML. Every finding belongs to that page.
 * - `site`: `run` is called once with every page, for rules that need the
 *   whole set (duplicate titles, orphan pages, …). A finding names the page
 *   it is on, or no page when it is about the site as a whole.
 *
 * The context is deliberately an object so later PRs extend it without
 * reshaping checks: #727 adds the site context (locales, redirects,
 * sitemap.xml, robots.txt) for plugin-contributed checks. #849 adds
 * `build`, so a site check can ask whether the staged build serves a path
 * (the link check resolves every same-site URL against it).
 *
 * #1885 — a check never reads a page's HTML in `run`. What it needs of a
 * page it takes in `facts`: a pure function of the page's bytes, its
 * address and the dependencies it notes (a module's template), run once
 * when the page is first read. The audit keeps those facts by the page's
 * bytes, so a Stage that changed one page reads that page only, and every
 * check still judges the whole site (checks/page-facts-pipeline.ts).
 */

import type { PageLayout } from "../layout-measure.js";
import type { Finding } from "./findings.js";

/** One page of the staged build, as checks read it. */
export interface StagedPage {
  readonly pageId: string;
  /** The page's path on the site (`/`, `/about`). */
  readonly path: string;
  /** The URL it was fetched from on the staged origin. */
  readonly url: string;
  /** The rendered HTML exactly as staging serves it. */
  readonly html: string;
  /**
   * #849 — the site's designated 404 page (#802). It is served at
   * `/404.html` (its `url`), never at its own path, and nothing links to
   * it on purpose.
   */
  readonly notFoundPage?: true;
  /**
   * #1447 — set when staging answered the page's own URL with a redirect to
   * another path: `html` is then that target's document, not this page.
   */
  readonly redirectedTo?: string;
}

/** What the staged build answers for one path (see {@link StagedBuild}). */
export interface StagedProbe {
  /** True when staging serves the path (2xx after its own redirects). */
  readonly found: boolean;
  /** The final HTTP status staging answered. */
  readonly status: number;
}

/**
 * #849 — read access to the staged build beyond its pages: the origin the
 * pages were fetched from, and a probe for any other path (assets, media,
 * files the generator wrote). Read-only, like every check input.
 */
export interface StagedBuild {
  /** The origin the audit reads the build from (`page.url` lives here). */
  readonly baseUrl: string;
  /**
   * The origin operators know staging by, when it differs from `baseUrl`
   * (gcp-firebase: the preview channel is read, `staging.<domain>` shown).
   */
  readonly displayBaseUrl?: string;
  /**
   * Does the staged build serve `path` (root-relative, percent-encoded as in
   * a URL, no query)? A missing file is `found: false`; staging failing to
   * answer at all throws (the check then fails loudly, never "no findings").
   */
  probe(path: string): Promise<StagedProbe>;
  /**
   * The text of the file the staged build serves at `path` (root-relative,
   * as for {@link probe}), or null when it serves none (404/410). Staging
   * failing to answer throws, as for a probe.
   */
  text(path: string): Promise<string | null>;
}

/**
 * #1885 — one page of the staged build as a check's `run` reads it: where
 * it is and the facts each check took of it, never its HTML.
 */
export interface AuditPage {
  readonly pageId: string;
  /** The page's path on the site (`/`, `/about`). */
  readonly path: string;
  /** Its URL on the staged origin of this audit. */
  readonly url: string;
  /** The designated 404 page (see {@link StagedPage.notFoundPage}). */
  readonly notFoundPage?: true;
  /** See {@link StagedPage.redirectedTo}. */
  readonly redirectedTo?: string;
  /**
   * Check id → what that check's {@link PageFactsExtractor} took of the
   * page. Read it with `factsOf`: a check without its facts fails loudly.
   */
  readonly facts?: Readonly<Record<string, unknown>>;
}

/**
 * #1885 — the facts a check takes of each page. `prepare` runs once per
 * audit and reads what extracting needs (module templates); `extract` then
 * runs once per page the audit reads.
 */
export interface PageFactsExtractor {
  prepare(): Promise<PreparedFacts>;
  /**
   * Array fields of the facts whose items carry the module they sit in
   * (`moduleId`): kept as runs of one module each, once per site by their
   * content (page-facts-parts.ts), so the chrome's items are held once.
   */
  readonly shared?: readonly string[];
}

/** A {@link PageFactsExtractor} ready for one audit's pages. */
export interface PreparedFacts {
  /**
   * The facts of one page, as JSON. A pure function of the page's HTML, its
   * path and URL path, whether it is the 404 page, and the dependencies it
   * passes to `note` (`module:<id>`): the audit keeps them by those, and a
   * read of anything else would make a kept page's facts stale. `page.url`
   * is on a fixed origin ({@link FACTS_ORIGIN}), never the audit's.
   */
  extract(page: StagedPage, note: (dependency: string) => void): unknown;
  /** The dependency's digest now: kept facts that noted another are taken again. */
  digest(dependency: string): string;
}

/**
 * #1885 — the origin a page's URL has while its facts are taken. The
 * audit's own origin differs per audit (a loopback port), so facts that
 * resolve a link against it could not be kept; a check maps this origin
 * to the audit's where it compares hosts.
 */
export const FACTS_ORIGIN = "https://staged.caelo.invalid";

export interface PageCheckContext {
  readonly page: AuditPage;
}

export interface SiteCheckContext {
  /** Every published page of the staged build, homepage first. */
  readonly pages: readonly AuditPage[];
  /** #849 — the staged build itself, for paths that are not pages. */
  readonly build: StagedBuild;
}

interface CheckBase {
  /** Stable id; prefixes every rule id it reports (see findings.ts). */
  readonly id: string;
  /** Short operator-readable name ("Page meta tags"). */
  readonly title: string;
  /**
   * #849 — how long one call may take before it counts as hung; the
   * runner's default when absent, never more than its ceiling
   * (runner.ts `MAX_CHECK_CALL_TIMEOUT_MS`). A site check that probes the
   * staged build needs more than a pure one.
   */
  readonly timeoutMs?: number;
  /** #1885 — what the check takes of each page; absent: it reads no page. */
  readonly facts?: PageFactsExtractor;
}

export interface PageCheck extends CheckBase {
  readonly scope: "page";
  run(ctx: PageCheckContext): readonly Finding[] | Promise<readonly Finding[]>;
}

export interface SiteCheck extends CheckBase {
  readonly scope: "site";
  run(ctx: SiteCheckContext): readonly Finding[] | Promise<readonly Finding[]>;
}

/** A findings check: cheap, runs on every Stage and every page. */
export type QualityCheck = PageCheck | SiteCheck;

/**
 * One page the audit browser rendered and measured, after its Lighthouse
 * runs (the page's `layout`, quality/layout-measure.ts).
 */
export interface RenderedPage {
  readonly pageId: string;
  /** The page's path on the site. */
  readonly path: string;
  /** The URL the browser loaded on the staged origin. */
  readonly url: string;
  readonly layout: Extract<PageLayout, { kind: "measured" }>;
}

export interface RenderedCheckContext {
  /** Every page the audit browser measured; findings may name only these. */
  readonly pages: readonly RenderedPage[];
}

/**
 * A rendered check reads what only a browser knows (text cut off in its
 * box). It runs on the pages the audit browser loads, which are
 * Lighthouse's pages: the audit's own job runs no browser (CLAUDE.md §11.B,
 * Tier 5), so a rendered check runs when the Stage runs Lighthouse, after
 * it, never on an SEO-only Stage.
 */
export interface RenderedCheck extends CheckBase {
  readonly scope: "rendered";
  run(ctx: RenderedCheckContext): readonly Finding[] | Promise<readonly Finding[]>;
}

/**
 * #1885 — the facts check `checkId` took of `page`. Throws when there are
 * none: a check that silently saw no page would read as "no findings".
 */
export function factsOf<T>(page: AuditPage, checkId: string): T {
  const facts = page.facts?.[checkId];
  if (facts === undefined) {
    throw new Error(
      `the audit holds no facts of check '${checkId}' for ${page.path}: a Caelo bug; report it with bug_report`,
    );
  }
  return facts as T;
}
