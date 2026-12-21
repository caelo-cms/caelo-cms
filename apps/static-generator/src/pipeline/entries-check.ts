// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a page's entries, held to the plan
 * before they reach a file of the whole site.
 *
 * A shard's output is untrusted (`docs/dev/stage-pipeline.md`, section 8).
 * What a page's entries give the site files is put next to what every
 * other page gives: its sitemap entries go into a part with other pages',
 * its URL into the routing manifest, its state into the feed and the
 * changes Publish live ships. So none of it is taken on trust where it can
 * reach beyond the page:
 *
 * - its slug and URL are the plan's (the URL resolved as the render
 *   resolves it, with the page's canonical override);
 * - each sitemap entry reads back as an entry the SEO pass writes, byte for
 *   byte (`sitemap-entry.ts`): page 1's at the page's URL, a follow-up
 *   page's at that follow-up's, no alternates (no plugin runs on the
 *   pipeline), images only of the site's own published media, dated as the
 *   page's state;
 * - no news or video entry: only a plugin makes those, and no plugin runs
 *   on the pipeline;
 * - llms.txt's URL is the page's own;
 * - its state names the page and its URL, and its change is one the live
 *   record allows (an unknown page is added, a moved one names where live
 *   has it);
 * - its CSP facts name its own files and have the form a scan gives them
 *   (no origin that could end a header string or add a directive), and
 *   every script it names is in its chunk's pack.
 *
 * What the page shows (titles, descriptions, the CSP facts themselves) is
 * the shard's to render; section 8 says what bounds that.
 */

import {
  FINGERPRINT_VERSION,
  type PageUrlStyle,
  pagedUrl,
  resolveCanonicalUrl,
} from "@caelo-cms/shared";
import { z } from "zod";
import type { LiveState } from "../content-states.js";
import { cspPageFactsSchema } from "../security-headers-pass.js";
import { parseSitemapUrlBlock } from "../sitemap-entry.js";
import { isPublishedAssetUrl } from "../sitemap-images.js";
import type { PackPage } from "./formats.js";

/** One page as the plan put it into a chunk, with what its entries are held to. */
export interface PlannedEntriesPage {
  readonly pageId: string;
  readonly slug: string;
  /** `pages.current_path`. */
  readonly currentPath: string;
  /** `pages_seo.canonical_url`, or null. */
  readonly canonicalOverride: string | null;
  /** What live holds of it; null: never live. */
  readonly live: LiveState | null;
}

/** What the site gives every page's entries. */
export interface EntriesRules {
  readonly siteBaseUrl: string;
  readonly pageUrlStyle: PageUrlStyle;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const date = z.string().regex(ISO);

const stateSchema = z
  .object({
    page: z
      .object({
        pageId: z.string(),
        url: z.string(),
        fingerprint: z.string(),
        legacyFingerprints: z.record(z.string(), z.string()),
        // No plugin runs on the pipeline: nothing baked a region.
        pluginFingerprint: z.null(),
        title: z.string(),
        summary: z.string(),
        firstPublishedAt: date.nullable(),
        updatedAt: date,
        contentUpdatedAt: date,
      })
      .strict(),
    changedAt: date,
    change: z
      .object({
        pageId: z.string(),
        kind: z.enum(["added", "changed", "moved", "baseline", "rehashed"]),
        url: z.string(),
        fingerprint: z.string(),
        fingerprintVersion: z.literal(FINGERPRINT_VERSION),
        pluginFingerprint: z.null(),
        title: z.string(),
        summary: z.string(),
        prevUrl: z.string().nullable(),
        changedAt: date,
      })
      .strict()
      .nullable(),
  })
  .strict();

/** The URLs the plan gives a page: its canonical, and its own (what its follow-up pages go by). */
export function plannedUrlsOf(
  page: PlannedEntriesPage,
  rules: EntriesRules,
): { readonly url: string; readonly ownUrl: string } {
  const at = (override: string | null): string =>
    resolveCanonicalUrl({
      siteBaseUrl: rules.siteBaseUrl,
      pagePath: page.currentPath,
      override,
      pageUrlStyle: rules.pageUrlStyle,
      host: null,
    });
  return { url: at(page.canonicalOverride), ownUrl: at(null) };
}

/** Which change a page's state may carry against what live holds of it. */
function changeIssue(
  change: NonNullable<z.infer<typeof stateSchema>["change"]> | null,
  live: LiveState | null,
  url: string,
): string | null {
  if (live === null || live.url === null) {
    if (change === null) return "names no change though live does not show it";
    if (change.kind !== "added" && !(live === null && change.kind === "baseline")) {
      return `is a ${change.kind} change though live does not show it`;
    }
    return change.prevUrl === null ? null : "names where live had it though live does not show it";
  }
  if (change === null) {
    return live.url === url ? null : "names no change though live shows it elsewhere";
  }
  if (change.prevUrl !== live.url) return "names another URL than live shows it at";
  if (live.url === url) {
    return change.kind === "changed" || change.kind === "rehashed"
      ? null
      : `is a ${change.kind} change at the URL live shows it at`;
  }
  return change.kind === "moved" ? null : `is a ${change.kind} change though it moved`;
}

const MAX_ISSUES = 5;

/**
 * Where a rendered page's entries leave what the plan gives the page, in
 * words; empty when they hold. The caller has checked the page's files and
 * the paths its entries name (`pack-check.ts`).
 *
 * @param scripts the page scripts the page's chunk carries.
 */
export function pageEntriesIssues(
  page: PackPage,
  plan: PlannedEntriesPage,
  scripts: ReadonlySet<string>,
  rules: EntriesRules,
): string[] {
  const issues: string[] = [];
  const add = (text: string): void => {
    if (issues.length < MAX_ISSUES) issues.push(`page ${plan.currentPath}: ${text}`);
  };
  const e = page.entries;
  const { url, ownUrl } = plannedUrlsOf(plan, rules);
  if (e.slug !== plan.slug) add(`its entries name the slug "${e.slug}"`);
  if (e.url !== url) add(`its entries name the URL ${e.url}, not ${url}`);
  // Its CSP facts, one per file, by the file's own path, in the shape a
  // scan writes them.
  if (
    e.csp.length !== page.files.length ||
    e.csp.some((c, i) => c.path !== `/${page.files[i]?.path ?? ""}`)
  ) {
    add("its CSP facts name other files than it writes");
  }
  if (e.csp.some((c) => !cspPageFactsSchema.safeParse(c.facts).success)) {
    add("its CSP facts are not what a scan of a page gives");
  }
  for (const s of e.scripts) {
    if (!scripts.has(s)) add(`it names the script ${s}, which its chunk does not carry`);
  }

  // Its state: the page, its URL, and a change live allows.
  let changedAt: string | null = null;
  if (e.state !== undefined) {
    const parsed = stateSchema.safeParse(e.state);
    if (!parsed.success) add("its state does not have the shape a render gives it");
    else {
      const { page: p, change } = parsed.data;
      changedAt = parsed.data.changedAt;
      if (p.pageId !== plan.pageId || p.url !== url) add("its state names another page or URL");
      if (
        change !== null &&
        (change.pageId !== plan.pageId ||
          change.url !== url ||
          change.changedAt !== parsed.data.changedAt ||
          change.fingerprint !== p.fingerprint ||
          change.title !== p.title ||
          change.summary !== p.summary)
      ) {
        add("its change is not the one its state records");
      }
      const issue = changeIssue(change, plan.live, url);
      if (issue !== null) add(`its state ${issue}`);
    }
  }

  // Its sitemap entries: page 1's at its URL, then follow-up pages' at theirs.
  if (e.sitemap !== undefined && e.sitemap.length > 0) {
    if (changedAt === null) add("it has sitemap entries but no state");
    const followUps = page.files.length - 1;
    let next = 2;
    for (const [i, block] of e.sitemap.entries()) {
      const entry = parseSitemapUrlBlock(block);
      if (entry === null) {
        add(`its sitemap entry ${i + 1} is not one the SEO pass writes`);
        continue;
      }
      if (entry.alternates.length > 0) add("a sitemap entry carries alternates no plugin made");
      if (changedAt !== null && entry.lastmod !== changedAt) {
        add("a sitemap entry is dated otherwise than its state");
      }
      if (i === 0) {
        if (entry.loc !== url) add(`its sitemap entry names ${entry.loc}`);
        for (const image of entry.images) {
          if (!isPublishedAssetUrl(image, rules.siteBaseUrl)) {
            add(
              `its sitemap entry lists the image ${image}, which is no published file of the site`,
            );
          }
        }
        if ((e.sitemapImages === true) !== entry.images.length > 0) {
          add("it says otherwise than its sitemap entry whether it lists an image");
        }
        continue;
      }
      // A follow-up page's entry: the next of its follow-ups that is listed.
      let found = false;
      while (next <= followUps + 1 && !found) {
        found = entry.loc === pagedUrl(ownUrl, next, rules.pageUrlStyle);
        next += 1;
      }
      if (!found || entry.images.length > 0) {
        add(`a sitemap entry names ${entry.loc}, which is not one of its follow-up pages`);
      }
    }
  } else if (e.sitemapImages === true || changedAt !== null) {
    add("it has a state or lists images but no sitemap entry");
  }

  if (e.llms !== undefined && (e.llms.url !== url || url !== ownUrl)) {
    add(`its llms.txt entry names ${e.llms.url}`);
  }
  // Only a plugin contributes news and video entries, and no plugin runs on
  // the pipeline (`docs/dev/stage-pipeline.md`, section 1).
  if (e.news !== undefined || e.video !== undefined) {
    add("it has a news or video sitemap entry, which only a plugin makes");
  }
  return issues;
}
