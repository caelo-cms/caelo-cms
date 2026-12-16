// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #849 — the core `links` check: every same-site URL a page of the
 * staged build references must be served by that build (#727 rollout D;
 * maintainer decision: link integrity is a core check like Lighthouse and
 * `structure`, not a plugin add-on).
 *
 * The staged build is the ground truth. The DB-level scan
 * (ops/content/link-integrity.ts) reads stored values and misses layouts,
 * field defaults and plugin output (#724, #846); here the
 * question is only "does a visitor following this URL get a 404?".
 *
 * Rules:
 * - `links/broken-internal` (error): a link to a page (`a`, `area`,
 *   canonical / hreflang `link`) that nothing in the build serves —
 *   directly or at the end of its redirects.
 * - `links/broken-asset` (error): an image, stylesheet, script, media or
 *   other file reference the build does not contain.
 * - `links/redirect-loop` (error): the URL runs into a redirect cycle.
 * - `links/redirect-chain` (warning): the URL works only through the
 *   redirect table — link the final URL directly.
 * - `links/redirect-shadows-page` (error, #1447): a redirect rule sits on the
 *   URL of a page that has been live before, or staging really answered the
 *   page's URL with a redirect. The first is a contradiction to settle: a
 *   build's page wins, so the rule does nothing here, yet it answers again
 *   whenever the page leaves the build. The second is the outage itself,
 *   and the fetched HTML is not this page's.
 * - `links/redirect-taken-over` (info, #1517): a redirect rule sits on the
 *   URL of a page that was never live. It keeps answering on the live site
 *   until Publish live ships the page, which deletes it (the page takes
 *   its URL over); nothing to settle unless the rule should keep the URL.
 * - `links/orphan-page` (warning): no other page links to this one, the
 *   navigation included.
 * - `links/limit-reached` (info): the bounds below cut the check short;
 *   says what was not verified, never silently.
 *
 * How a URL is resolved (links-analysis.ts): pages of the build first (a
 * live page beats a redirect, #575), then the redirect table, then a probe
 * of the staged origin for everything else (assets, media, generated
 * files). `/api/*` belongs to the gateway and is never checked.
 */

import { truncateKeepingIds } from "@caelo-cms/shared";
import {
  type AuditPage,
  factsOf,
  type PreparedFacts,
  type SiteCheck,
  type StagedBuild,
  type StagedPage,
} from "./check.js";
import type { Finding } from "./findings.js";
import {
  type ExtractedLink,
  extractLinks,
  followRedirects,
  indexRedirects,
  isUnpublishedMediaUrl,
  type LinkKind,
  type LinkRegion,
  pathKey,
  type RedirectHop,
  type RedirectRow,
  resolveLink,
  type SameSiteUrl,
  siteHostsOf,
} from "./links-analysis.js";
import {
  describeOrigin,
  fixFor,
  type LinkLayout,
  type LinkModule,
  type OriginContext,
  pluginRowsOf,
} from "./links-fix.js";
import { pageParseOf } from "./page-parse.js";
import { MAX_FINDINGS_PER_CALL } from "./runner.js";

export const LINKS_CHECK_ID = "links";

/** A rule on a page's URL, or staging redirecting a page away (#1447). */
const REDIRECT_SHADOWS_PAGE = "links/redirect-shadows-page";
/** A rule on a never-live page's URL, which Publish live takes over (#1517). */
const REDIRECT_TAKEN_OVER = "links/redirect-taken-over";

/** One call may probe this long: hundreds of asset URLs over the network. */
export const LINKS_CHECK_TIMEOUT_MS = 240_000;
/** Most distinct same-site paths probed on the staged origin per audit. */
export const MAX_PROBES = 5_000;
/** Probes in flight at once. */
export const PROBE_CONCURRENCY = 8;

/** Where the check reads what the build was rendered from (main = staged). */
export interface LinkSources {
  modules(): Promise<readonly LinkModule[]>;
  layouts(): Promise<readonly LinkLayout[]>;
  redirects(): Promise<readonly RedirectRow[]>;
  /** The site base URL and the public domains: absolute links there are same-site. */
  siteUrls(): Promise<readonly string[]>;
  /**
   * #724 (rollout F) — the stored links to unpublished pages the
   * `references` check reports (a draft target blocks Publish live there).
   * A rendered link this check can trace to one of them is skipped, so one
   * defect is one finding; every other link to a draft page — plugin
   * output, a literal whose redirects end at a draft — stays
   * `links/broken-internal`, because nothing else blocks on it.
   */
  reportedDraftLinks(): Promise<readonly ReportedDraftLink[]>;
  /**
   * #1517 — which of `pageIds` were never live (no Publish live shipped
   * them yet, `first_published_at` unset). Publish live takes a rule on
   * such a page's URL over, so the pair is no contradiction.
   */
  neverLivePageIds(pageIds: readonly string[]): Promise<ReadonlySet<string>>;
}

/** One stored link to a draft page, as the `references` check reports it. */
export interface ReportedDraftLink {
  /** The draft page's path. */
  readonly targetPath: string;
  /** Pages the link renders on; empty = every page (site-wide chrome). */
  readonly pageIds: readonly string[];
  /** What renders it, matched against the rendered link's module and page-data region. */
  readonly origin: ReportedDraftLinkOrigin;
}

export type ReportedDraftLinkOrigin =
  /** A module's HTML, field value or field default. */
  | { readonly kind: "module"; readonly moduleId: string }
  /** Plugin data named through the link-locations hook. */
  | { readonly kind: "plugin"; readonly pluginSlug: string }
  /** Layout or template markup: outside every module. */
  | { readonly kind: "chrome" }
  /**
   * Shared list entries, list type sources or page properties (epic
   * #1107): data any module on the page may render, so inside some module.
   */
  | { readonly kind: "list-data" };

/** What one same-site URL resolved to. */
type Resolution =
  | { readonly kind: "page"; readonly pageId: string; readonly hops: readonly RedirectHop[] }
  | { readonly kind: "file"; readonly hops: readonly RedirectHop[] }
  | { readonly kind: "off-site"; readonly hops: readonly RedirectHop[] }
  | {
      readonly kind: "missing";
      readonly path: string;
      readonly gone: boolean;
      readonly hops: readonly RedirectHop[];
    }
  | { readonly kind: "loop"; readonly hops: readonly RedirectHop[] }
  | { readonly kind: "unverified" };

/**
 * #1885 — what the check takes of a page: the URLs it references, each
 * distinct one once in the order first seen, with how often it repeats
 * (`n`, absent for once) — chrome repeats the same links on every page.
 * Resolving them waits for `run`: it needs the audit's origin.
 */
export interface LinkFacts {
  readonly links: readonly (ExtractedLink & { readonly n?: number })[];
  readonly baseHref: string | null;
  readonly truncated: boolean;
}

/** The facts of one page (pure in its HTML). */
export function linkFacts(page: StagedPage): LinkFacts {
  const extracted = pageParseOf(page)?.links() ?? extractLinks(page.html);
  const at = new Map<string, number>();
  const links: (ExtractedLink & { n?: number })[] = [];
  for (const l of extracted.links) {
    const key = JSON.stringify([
      l.raw,
      l.where,
      l.kind,
      l.navigational,
      l.moduleId,
      l.region,
      l.listItem,
    ]);
    const i = at.get(key);
    if (i === undefined) {
      at.set(key, links.length);
      links.push({ ...l });
    } else {
      const seen = links[i] as ExtractedLink & { n?: number };
      seen.n = (seen.n ?? 1) + 1;
    }
  }
  return { links, baseHref: extracted.baseHref, truncated: extracted.truncated };
}

/** The array fields of the link facts kept as parts (`PageFactsExtractor.shared`). */
export const LINKS_FACTS_SHARED: readonly string[] = ["links"];

/**
 * The check's facts step: the same for the audit that reads pages and for
 * the Stage pipeline's shard. It notes no dependency.
 */
export function linksFactsStep(): PreparedFacts {
  return { extract: (page) => linkFacts(page), digest: () => "" };
}

interface Occurrence {
  readonly page: AuditPage;
  /** How often the page carries this very link. */
  readonly count: number;
  readonly raw: string;
  readonly where: string;
  readonly kind: LinkKind;
  readonly navigational: boolean;
  readonly moduleId: string | null;
  readonly region: LinkRegion | null;
  readonly listItem: string | null;
  readonly target: SameSiteUrl;
}

/** Build the core links check over the given sources. */
export function createLinksCheck(sources: LinkSources): SiteCheck {
  return {
    id: LINKS_CHECK_ID,
    title: "Links",
    scope: "site",
    timeoutMs: LINKS_CHECK_TIMEOUT_MS,
    facts: {
      prepare: async () => linksFactsStep(),
      shared: LINKS_FACTS_SHARED,
    },
    async run({ pages, build }) {
      const [modules, layouts, redirects, siteUrls, reportedDraftLinks] = await Promise.all([
        sources.modules(),
        sources.layouts(),
        sources.redirects(),
        sources.siteUrls(),
        sources.reportedDraftLinks(),
      ]);
      const ruled = pageIdsUnderRules(pages, redirects);
      const neverLivePageIds =
        ruled.length > 0 ? await sources.neverLivePageIds(ruled) : new Set<string>();
      return linkFindingsOf(pages, build, {
        modules,
        layouts,
        redirects,
        siteUrls,
        reportedDraftLinks,
        neverLivePageIds,
      });
    },
  };
}

/** What the link rules read besides the pages: the check's sources' answers. */
export interface LinkInput {
  readonly modules: readonly LinkModule[];
  readonly layouts: readonly LinkLayout[];
  readonly redirects: readonly RedirectRow[];
  readonly siteUrls: readonly string[];
  readonly reportedDraftLinks: readonly ReportedDraftLink[];
  /** Staged pages never live yet ({@link LinkSources.neverLivePageIds}). */
  readonly neverLivePageIds: ReadonlySet<string>;
}

/**
 * The findings of one staged build, from its pages' HTML: the facts taken
 * now, then judged as an audit judges them. For tests.
 */
export function linkFindings(
  pages: readonly StagedPage[],
  build: StagedBuild,
  input: LinkInput,
): Promise<Finding[]> {
  return linkFindingsOf(
    pages.map((p) => ({ ...p, facts: { [LINKS_CHECK_ID]: linkFacts(p) } })),
    build,
    input,
  );
}

/** The findings of one staged build, from its pages' facts. */
async function linkFindingsOf(
  pages: readonly AuditPage[],
  build: StagedBuild,
  input: LinkInput,
): Promise<Finding[]> {
  const hosts = siteHostsOf([build.baseUrl, build.displayBaseUrl, ...input.siteUrls]);
  const pageByKey = new Map(pages.map((p) => [pathKey(new URL(p.url).pathname), p]));
  const redirects = indexRedirects(input.redirects);
  const limits: string[] = [];
  const links = new LinkWalk(pages, hosts);

  // #1885 — two passes over the pages' links, never one object per link and
  // page: the first collects each distinct target in the order first seen
  // (the probes' order), the second judges every link against its target.
  const targets = new Map<string, SameSiteUrl>();
  for (const page of pages) {
    if (factsOf<LinkFacts>(page, LINKS_CHECK_ID).truncated) {
      limits.push(`${page.path} has more URLs than the check reads`);
    }
  }
  links.each((_link, _page, target) => {
    if (!targets.has(target.requestPath)) targets.set(target.requestPath, target);
  });
  const resolutions = await resolveAll(
    [...targets.values()],
    { pageByKey, redirects, base: build.baseUrl, hosts },
    build,
  );
  const unverified = [...resolutions.values()].filter((r) => r.kind === "unverified").length;
  if (unverified > 0) {
    limits.push(`${unverified} same-site URL(s) beyond the first ${MAX_PROBES} were not probed`);
  }

  const ctx: OriginContext = {
    modules: new Map(input.modules.map((m) => [m.id, m])),
    layouts: input.layouts,
  };
  const judged = linkProblems(links, resolutions, ctx, input.reportedDraftLinks);
  const findings = [
    ...redirectsOnPages(pages, input.redirects, input.neverLivePageIds),
    ...judged.problems,
    ...orphanPages(pages, judged.linked),
  ];
  if (limits.length > 0) {
    findings.push({
      ruleId: "links/limit-reached",
      severity: "info",
      message: clip(
        `Links not fully checked: ${limits.join("; ")}. Those URLs were not verified on this Stage.`,
      ),
    });
  }
  return capped(findings);
}

/** A link of a page's facts with how often the page carries it. */
type CountedLink = ExtractedLink & { readonly n?: number };

/**
 * A link that resolves the same against every page of an origin: rooted at
 * `/` (a `//host` one included) or absolute (`scheme://`). Not `http:foo`:
 * with the base's scheme it is relative to the page's own path.
 */
const ROOTED = /^(?:\/|[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/;

/**
 * #1885 — every same-site link of every page, in page and document order.
 * A rooted link (the chrome's links on every page) is resolved once per
 * origin and audit, not once per page. Any other link is resolved against
 * its page and not kept: kept per page, a table of contents of twenty
 * anchors on 50,000 pages would hold a million entries for nothing.
 */
export class LinkWalk {
  /**
   * Origin → a rooted link as written → where it leads, and the target the
   * walk visits for it (none for a link that resolves to nothing, or to a
   * media URL the render check reports). By origin first, so a visit looks
   * a link up by the string it already holds and builds no key: the menu's
   * links are a million lookups on a large site.
   */
  readonly #resolved = new Map<string, Map<string, SameSiteUrl | null>>();

  constructor(
    readonly pages: readonly AuditPage[],
    readonly hosts: ReadonlySet<string>,
  ) {}

  each(visit: (link: CountedLink, page: AuditPage, target: SameSiteUrl) => void): void {
    for (const page of this.pages) {
      const facts = factsOf<LinkFacts>(page, LINKS_CHECK_ID);
      const base = documentBase(page.url, facts.baseHref);
      const origin = new URL(base).origin;
      let rooted = this.#resolved.get(origin);
      if (rooted === undefined) {
        rooted = new Map();
        this.#resolved.set(origin, rooted);
      }
      for (const link of facts.links) {
        let target = rooted.get(link.raw);
        if (target === undefined) {
          const value = link.raw.trim();
          // The page itself, or nothing: resolveLink skips both.
          if (value === "" || value.startsWith("#")) continue;
          target = this.#resolve(link.raw, base);
          // #1600 — the render check reports it, with the URL to write instead.
          // The media pass reads the composed page, page-data regions included;
          // the plugin client assets the build adds after it are no media.
          if (target !== null && isUnpublishedMediaUrl(link.raw, target.requestPath)) target = null;
          // A rooted link leads to the same place from every page of an
          // origin; any other is resolved against its own page each time.
          if (ROOTED.test(value)) rooted.set(link.raw, target);
        }
        if (target !== null) visit(link, page, target);
      }
    }
  }

  /** How many links are kept resolved (tests: only rooted ones are). */
  get cached(): number {
    let n = 0;
    for (const rooted of this.#resolved.values()) n += rooted.size;
    return n;
  }

  #resolve(raw: string, base: string): SameSiteUrl | null {
    const t = resolveLink(raw, base, this.hosts);
    return t.kind === "skip" ? null : t;
  }
}

function documentBase(pageUrl: string, baseHref: string | null): string {
  if (baseHref === null) return pageUrl;
  try {
    return new URL(baseHref, pageUrl).href;
  } catch {
    return pageUrl;
  }
}

interface ResolveCtx {
  readonly pageByKey: ReadonlyMap<string, AuditPage>;
  readonly redirects: ReadonlyMap<string, RedirectRow>;
  readonly base: string;
  readonly hosts: ReadonlySet<string>;
}

/** Resolve every distinct request path; probes run bounded and in parallel. */
async function resolveAll(
  targets: readonly SameSiteUrl[],
  ctx: ResolveCtx,
  build: StagedBuild,
): Promise<Map<string, Resolution>> {
  const out = new Map<string, Resolution>();
  // request path → the path to probe and the hops that led there.
  const toProbe = new Map<string, { path: string; hops: readonly RedirectHop[] }>();
  const isPage = (key: string) => ctx.pageByKey.has(key);
  for (const t of targets) {
    if (out.has(t.requestPath) || toProbe.has(t.requestPath)) continue;
    const page = ctx.pageByKey.get(t.key);
    if (page) {
      out.set(t.requestPath, { kind: "page", pageId: page.pageId, hops: [] });
      continue;
    }
    const r = followRedirects(t.key, ctx.redirects, isPage, ctx.base, ctx.hosts);
    if (r.kind === "none") {
      toProbe.set(t.requestPath, { path: t.requestPath, hops: [] });
    } else if (r.kind === "loop") {
      out.set(t.requestPath, { kind: "loop", hops: r.hops });
    } else if (r.end.kind === "gone") {
      out.set(t.requestPath, { kind: "missing", path: t.requestPath, gone: true, hops: r.hops });
    } else if (r.end.kind === "off-site") {
      out.set(t.requestPath, { kind: "off-site", hops: r.hops });
    } else {
      const end = ctx.pageByKey.get(r.end.key);
      if (end) out.set(t.requestPath, { kind: "page", pageId: end.pageId, hops: r.hops });
      else toProbe.set(t.requestPath, { path: r.end.requestPath, hops: r.hops });
    }
  }

  const entries = [...toProbe];
  const probed = new Map<string, boolean>();
  const paths = [...new Set(entries.map(([, v]) => v.path))];
  const budget = paths.slice(0, MAX_PROBES);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const path = budget[next++];
      if (path === undefined) return;
      probed.set(path, (await build.probe(path)).found);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROBE_CONCURRENCY, budget.length) }, () => worker()),
  );
  for (const [requestPath, { path, hops }] of entries) {
    const found = probed.get(path);
    if (found === undefined) out.set(requestPath, { kind: "unverified" });
    else if (found) out.set(requestPath, { kind: "file", hops });
    else out.set(requestPath, { kind: "missing", path, gone: false, hops });
  }
  return out;
}

/**
 * One finding per page, rule and URL; repeats on the page are counted. Also
 * the pages a navigational link of another page reaches (the orphan rule's).
 */
function linkProblems(
  links: LinkWalk,
  resolutions: ReadonlyMap<string, Resolution>,
  ctx: OriginContext,
  reported: readonly ReportedDraftLink[],
): { problems: Finding[]; linked: Set<string> } {
  const reportedByPath = new Map<string, ReportedDraftLink[]>();
  for (const d of reported) {
    const key = pathKey(d.targetPath);
    reportedByPath.set(key, [...(reportedByPath.get(key) ?? []), d]);
  }
  const linked = new Set<string>();
  // Groups of one page at a time: a page's findings in the order first met.
  const groups = new Map<string, { first: Occurrence; ruleId: string; count: number }>();
  let groupsOf: string | null = null;
  const problems: Finding[] = [];
  const emit = () => {
    for (const { first: o, ruleId, count } of groups.values()) {
      const r = resolutions.get(o.target.requestPath) as Resolution;
      const ref = `${o.where} "${o.raw}" ${describeOrigin(o, ctx)}${count > 1 ? ` (${count}× on this page)` : ""}`;
      problems.push({
        ruleId,
        severity: ruleId === "links/redirect-chain" ? "warning" : "error",
        pageId: o.page.pageId,
        message: clip(messageOf(ruleId, ref, r)),
        fix: fixFor(ruleId, o, ctx, finalTarget(r)),
      });
    }
    groups.clear();
  };
  links.each((link, page, target) => {
    if (groupsOf !== page.pageId) {
      emit();
      groupsOf = page.pageId;
    }
    const r = resolutions.get(target.requestPath);
    if (link.navigational && r?.kind === "page" && r.pageId !== page.pageId) linked.add(r.pageId);
    const ruleId = r ? ruleOf(link.kind, r) : null;
    if (!ruleId) return;
    const { n, ...fields } = link;
    const o: Occurrence = { ...fields, page, target, count: n ?? 1 };
    // A stored link to a draft page is the `references` check's finding
    // (#724 F) — but only that one: anything else ending at a draft page
    // ships a 404 that only this finding blocks.
    if (
      ruleId === "links/broken-internal" &&
      r?.kind === "missing" &&
      (reportedByPath.get(pathKey(r.path)) ?? []).some((d) => reportedHere(d, o, ctx))
    ) {
      return;
    }
    const key = `${ruleId}\u0000${target.requestPath}`;
    const g = groups.get(key);
    if (g) g.count += o.count;
    else groups.set(key, { first: o, ruleId, count: o.count });
  });
  emit();
  return { problems, linked };
}

/** True when the rendered link `o` is the stored draft link `d` renders. */
function reportedHere(d: ReportedDraftLink, o: Occurrence, ctx: OriginContext): boolean {
  if (d.pageIds.length > 0 && !d.pageIds.includes(o.page.pageId)) return false;
  const rows = pluginRowsOf(o, ctx);
  switch (d.origin.kind) {
    case "plugin":
      return rows?.slug === d.origin.pluginSlug;
    case "module":
      return rows === null && o.moduleId === d.origin.moduleId;
    case "chrome":
      return rows === null && o.moduleId === null;
    case "list-data":
      return rows === null && o.moduleId !== null;
  }
}

function ruleOf(kind: LinkKind, r: Resolution): string | null {
  switch (r.kind) {
    case "missing":
      return kind === "page" ? "links/broken-internal" : "links/broken-asset";
    case "loop":
      return "links/redirect-loop";
    case "page":
    case "file":
    case "off-site":
      return r.hops.length > 0 ? "links/redirect-chain" : null;
    case "unverified":
      return null;
  }
}

function chain(hops: readonly RedirectHop[]): string {
  if (hops.length === 0) return "";
  const first = hops[0] as RedirectHop;
  return [first.from, ...hops.map((h) => `${h.to} (${h.status})`)].join(" → ");
}

function finalTarget(r: Resolution): string | null {
  const last = "hops" in r ? r.hops[r.hops.length - 1] : undefined;
  return r.kind === "missing" || r.kind === "loop" ? null : (last?.to ?? null);
}

function messageOf(ruleId: string, ref: string, r: Resolution): string {
  const hops = "hops" in r ? r.hops : [];
  if (r.kind === "loop") {
    return `Redirect loop: ${ref} runs into the redirect cycle ${chain(hops)} → … — visitors get "too many redirects".`;
  }
  if (r.kind === "missing") {
    const label = ruleId === "links/broken-asset" ? "Missing file" : "Broken link";
    const via = hops.length > 0 ? ` It redirects ${chain(hops)}, and` : "";
    const what = r.gone
      ? `the redirect table answers 410 Gone for ${r.path}`
      : `nothing is served at ${r.path} on the staged build (no published page, file or redirect)`;
    return `${label}: ${ref} leads to a 404.${via} ${what}.`;
  }
  const label = hops.length > 1 ? "Link through a redirect chain" : "Link through a redirect";
  return `${label}: ${ref} goes ${chain(hops)}. Link the final URL directly — every hop costs visitors a round-trip and crawlers link equity.`;
}

/** Every stored rule per path key: `/x` and `/x/` can both be stored. */
function rulesByKey(redirects: readonly RedirectRow[]): Map<string, RedirectRow[]> {
  const rowsByKey = new Map<string, RedirectRow[]>();
  for (const r of redirects) {
    const key = pathKey(r.fromPath);
    rowsByKey.set(key, [...(rowsByKey.get(key) ?? []), r]);
  }
  return rowsByKey;
}

/** The staged pages (404 page aside) with a redirect rule on their URL. */
function pageIdsUnderRules(
  pages: readonly AuditPage[],
  redirects: readonly RedirectRow[],
): string[] {
  const rowsByKey = rulesByKey(redirects);
  return pages
    .filter((p) => !p.notFoundPage && rowsByKey.has(pathKey(p.path)))
    .map((p) => p.pageId);
}

/**
 * Rules on a page's URL, and pages staging answered with a redirect
 * (#1447). One finding per page. The 404 page is left out: it is served at
 * `/404.html`, so its own path is free for a rule. A rule on the URL of a
 * page that was never live is Publish live's to take over (#1517): reported
 * as info, so the writer sees it, and never blocking.
 */
function redirectsOnPages(
  pages: readonly AuditPage[],
  redirects: readonly RedirectRow[],
  neverLivePageIds: ReadonlySet<string>,
): Finding[] {
  // Every row per key: deleting one spelling would leave the same finding
  // on the next Stage.
  const rowsByKey = rulesByKey(redirects);
  return pages.flatMap((page): Finding[] => {
    if (page.notFoundPage) return [];
    const rules = rowsByKey.get(pathKey(page.path)) ?? [];
    if (rules.length === 0 && page.redirectedTo === undefined) return [];
    const ruleText = rules
      .map((r) => `"${r.fromPath}" → "${r.toPath}" (${r.statusCode})`)
      .join(", ");
    if (page.redirectedTo === undefined && neverLivePageIds.has(page.pageId)) {
      return [
        {
          ruleId: REDIRECT_TAKEN_OVER,
          severity: "info",
          pageId: page.pageId,
          message: clip(
            `Redirect on this new page's URL: ${ruleText} sits on ${page.path}. The staged page wins here; on the live site the rule keeps answering until Publish live ships the page, and that Publish live deletes the rule.`,
          ),
          fix: {
            tool: "move_pages",
            hint: "nothing to do if the page takes this URL over; if the rule should keep the URL, give the page another slug (update_pages_many) or set it to draft (set_pages_status_many) before Publish live",
          },
        },
      ];
    }
    const message =
      page.redirectedTo !== undefined
        ? `Redirect instead of this page: staging answers ${page.path} with a redirect to ${page.redirectedTo}, so visitors never reach it${ruleText ? ` (${ruleText})` : ""}.`
        : `Redirect on this page's URL: ${ruleText} sits on ${page.path}. The staged page wins, so the rule does nothing here, but it still answers on the live site until Publish live and again whenever this page leaves the build.`;
    return [
      {
        ruleId: REDIRECT_SHADOWS_PAGE,
        severity: "error",
        pageId: page.pageId,
        message: clip(message),
        fix:
          rules.length > 0
            ? {
                tool: "bulk_delete_redirects",
                hint: `if the page stays at this URL, delete the rule with fromPaths ${JSON.stringify(rules.map((r) => r.fromPath))}; if the URL should redirect, set the page to draft (set_pages_status_many) or move it (move_pages)`,
              }
            : {
                tool: "stage_changes",
                hint: "no rule of the redirects table answers this URL, so the hosting is behind the table: Stage again; if it stays, check Settings → Redirects for a failed push",
              },
      },
    ];
  });
}

/** Pages no other page links to (homepage and 404 page excepted). */
function orphanPages(pages: readonly AuditPage[], linked: ReadonlySet<string>): Finding[] {
  return pages
    .filter((p) => !p.notFoundPage && pathKey(p.path) !== "/" && !linked.has(p.pageId))
    .map((p) => ({
      ruleId: "links/orphan-page",
      severity: "warning" as const,
      pageId: p.pageId,
      message:
        "Orphan page: no other page of the staged build links here (navigation included), so visitors cannot reach it and crawlers find it only through the sitemap.",
      fix: {
        tool: "set_page_module_content_many",
        hint: "link the page from a menu list or from a related page's content (set_page_module_content_many); a page meant to stay unlinked (an ad landing page) can keep this warning",
      },
    }));
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/** Errors first; past the runner's limit, the rest is summarised, not dropped silently. */
function capped(findings: Finding[]): Finding[] {
  const sorted = [...findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
  if (sorted.length <= MAX_FINDINGS_PER_CALL) return sorted;
  const kept = sorted.slice(0, MAX_FINDINGS_PER_CALL - 1);
  const rest = sorted.length - kept.length;
  kept.push({
    ruleId: "links/limit-reached",
    severity: "info",
    message: `More link findings: ${rest} further finding(s) are not listed on this Stage. Fix the listed ones (a shared link is often one fix for many pages) and Stage again to see the rest.`,
  });
  return kept;
}

function clip(message: string): string {
  return truncateKeepingIds(message, 1000);
}
