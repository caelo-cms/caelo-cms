// SPDX-License-Identifier: MPL-2.0

/**
 * The seo plugin's Stage-audit contribution (epic #1751; on the content
 * feed since #1843). Only objective rules are findings, and an `error`
 * blocks Publish live until it is fixed or accepted; rules of thumb are
 * write hints (`../hints/`), never findings (maintainer decision
 * 2026-11-26).
 *
 * Every rule family is one {@link SeoAuditRule} in {@link SEO_AUDIT_RULES}
 * (and the families of the feature folders, `../rule-sets.ts`), each in a
 * file of its own. A family has up to two parts:
 *
 * - `page` — the findings of ONE staged page from what the content feed
 *   hands the plugin: the page's audit facts and output facts, and the
 *   run's inputs (the schema mappings, the vocabularies' topic pages).
 *   Pure, no reads: the feed handler (`../feed.ts`) runs it for every page
 *   a Stage or a full pass delivers, core stores the findings per page,
 *   and the audit reads them without calling the plugin. A page that did
 *   not change keeps its findings.
 * - `site` — findings that span pages or read site settings (titles two
 *   pages share, robots.txt against noindex pages, author pages), in the
 *   ONE whole-site call per Stage audit (`siteAuditOperation`), after the
 *   feed has delivered every page: it reads the plugin's own rows the feed
 *   keeps, or a site-wide read once.
 */

import type {
  PageOutputFacts,
  PluginAuditFinding,
  PluginAuditPageFacts,
  PluginContextTier1,
  PluginSiteAuditArgs,
} from "@caelo-cms/plugin-sdk";
import { FEED_FINDINGS_PER_PAGE, z } from "@caelo-cms/plugin-sdk";
import type { SchemaMapping } from "../schema/mapping.js";

type Ctx = PluginContextTier1;

/** One staged page as core names it. */
export interface StagedPage {
  readonly pageId: string;
  readonly path: string;
}

/** What a rule's `site` part reads: the whole staged build, by id and path. */
export interface SiteAuditInput {
  readonly pages: readonly StagedPage[];
  /** The Stage's deploy run. */
  readonly runId: string;
  /** How the build serves page URLs (a Disallow matches the served spelling). */
  readonly pageUrlStyle: "directory" | "no-extension";
}

/** One page as a rule's `page` part reads it. */
export interface FeedAuditPage {
  /** What the audit reads of its HTML. */
  readonly audit: PluginAuditPageFacts;
  /** Its output facts: page type, terms, noindex, links with their target pages. */
  readonly output: PageOutputFacts;
}

/** A term with its topic page, as the vocabularies of the run name it. */
export interface TopicLink {
  readonly name: string;
  /** The topic page's id (a page reference), or null for a path. */
  readonly pageId: string | null;
  /** The topic page's path, when known (a path link, or the page's own row). */
  readonly path: string | null;
}

/** What a rule's `page` part reads of the run: read once per call by the feed handler. */
export interface FeedRunContext {
  /** Per page type slug, its schema mapping. */
  readonly mappings: ReadonlyMap<string, SchemaMapping>;
  /** Per `<vocabulary slug>/<term id>`, the term's topic page (terms without one are absent). */
  readonly topics: ReadonlyMap<string, TopicLink>;
}

/** One family of objective rules. */
export interface SeoAuditRule {
  /** Names the family in an error (`structured-data`, `topic-pages`). */
  readonly name: string;
  /** Findings across the site, in the one whole-site call per Stage audit. */
  readonly site?: (ctx: Ctx, input: SiteAuditInput) => Promise<readonly PluginAuditFinding[]>;
  /** Findings of one page, from the content feed (pure; each names its page). */
  readonly page?: (page: FeedAuditPage, run: FeedRunContext) => readonly PluginAuditFinding[];
}

/**
 * Every rule family the audit runs, in report order. A new family is a file
 * under `checks/` and one entry here.
 */
export const SEO_AUDIT_RULES: readonly SeoAuditRule[] = [];

/** Most findings one answer may carry (the SDK contract). */
const MAX_FINDINGS_PER_ANSWER = 499;

/**
 * The longest finding message (the SDK contract). A message names paths,
 * texts and module ids the site chose, so a long one is cut here rather
 * than failing the whole answer at core's check.
 */
const MAX_MESSAGE_CHARS = 1000;

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * What core sends to the whole-site call, key for key. Strict, so every
 * key the SDK names is listed here, read or not; `satisfies` stops the
 * build when the SDK gains a key this list lacks (a missing key once
 * failed every Stage audit, #1651).
 */
const siteArgShape = {
  pages: z.array(z.object({ pageId: z.string(), path: z.string() }).strict()),
  runId: z.string(),
  pageUrlStyle: z.enum(["directory", "no-extension"]),
} satisfies Record<keyof PluginSiteAuditArgs, z.ZodType>;

const siteArgs = z.object(siteArgShape).strict();

/** The findings to answer: errors first, at most what one answer holds. */
function capped(findings: readonly PluginAuditFinding[]): PluginAuditFinding[] {
  return [...findings]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_FINDINGS_PER_ANSWER)
    .map((f) => ({ ...f, message: boundedMessage(f.message) }));
}

/** A UTF-16 surrogate with no partner: a text cut between the halves of an emoji. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A message within the SDK's length, cut on a character boundary. A rule
 * that cut a quoted text in the middle of a character (a surrogate pair)
 * left half of it, which Postgres refuses in the jsonb the audit is
 * recorded in: it is dropped here.
 */
export function boundedMessage(message: string): string {
  const whole = message.replace(LONE_SURROGATE, "");
  if (whole.length <= MAX_MESSAGE_CHARS) return whole;
  let cut = whole.slice(0, MAX_MESSAGE_CHARS - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * The `audit` operation (`siteAuditOperation`): every family's `site`
 * part, once per Stage audit.
 */
export async function seoSiteAudit(
  ctx: Ctx,
  rawArgs: unknown,
  rules: readonly SeoAuditRule[] = SEO_AUDIT_RULES,
): Promise<{ findings: PluginAuditFinding[] }> {
  const args = siteArgs.parse(rawArgs);
  const findings: PluginAuditFinding[] = [];
  for (const rule of rules) if (rule.site) findings.push(...(await rule.site(ctx, args)));
  return { findings: capped(findings) };
}

/**
 * Every family's `page` part on one page, each finding naming the page, at
 * most what one page may carry in a feed answer (errors first).
 */
export function pageAuditFindings(
  page: FeedAuditPage,
  run: FeedRunContext,
  rules: readonly SeoAuditRule[],
): PluginAuditFinding[] {
  const out: PluginAuditFinding[] = [];
  for (const rule of rules) if (rule.page) out.push(...rule.page(page, run));
  return [...out]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, FEED_FINDINGS_PER_PAGE)
    .map((f) => ({ ...f, pageId: page.audit.pageId, message: boundedMessage(f.message) }));
}
