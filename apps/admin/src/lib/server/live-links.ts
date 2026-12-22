// SPDX-License-Identifier: MPL-2.0

/**
 * "View live" for the live editor's Publish live menu: where the shown page
 * and the site are live.
 *
 * The page link is offered only when it is known to be right. Pages reach
 * main with a Stage, and production with the next Publish live, so main's
 * page is what production serves only while production matches the latest
 * staging build. Otherwise (a newer Stage waits, or nothing was published
 * live) the menu says why there is no link instead of pointing at a URL
 * that may not exist yet. The URL comes from core's public URL builder
 * (`resolvePublicPageUrls`, the same as canonical and the sitemap), so a
 * plugin-owned host (international-site's domain and subdomain languages)
 * and the target's trailing-slash style are respected.
 */

import { describeError } from "@caelo-cms/admin-core";
import { MAIN_RENDER, resolvePublicPageUrls } from "@caelo-cms/plugin-host";
import type { QueryError } from "@caelo-cms/query-api";
import type { PageUrlStyle, Result } from "@caelo-cms/shared";

/** What the Publish live menu shows. */
export interface LiveLinks {
  /** Why the links could not be built; shown instead of them. */
  readonly error: string | null;
  /** The site's address, or null before it is set (#551). */
  readonly siteUrl: string | null;
  /** The shown page live, or null with `pageNote` saying why not. */
  readonly pageUrl: string | null;
  readonly pageNote: string | null;
}

/** The shown page as main has it, or null when main does not have it. */
export interface MainPage {
  readonly id: string;
  readonly slug: string;
  readonly status: "draft" | "published";
  readonly currentPath: string;
}

/**
 * Whether the page can be linked live, and the reason when it cannot.
 * Pure, so the rule is unit-tested.
 */
export function livePageAvailability(
  mainPage: MainPage | null,
  productionMatchesStaging: boolean | null,
): { live: true } | { live: false; note: string } {
  if (mainPage === null || mainPage.status !== "published") {
    return { live: false, note: "This page is not live: it is a draft or new in this chat." };
  }
  if (productionMatchesStaging === null) {
    return { live: false, note: "Nothing of the current staging is live yet." };
  }
  if (!productionMatchesStaging) {
    return {
      live: false,
      note: "A newer staged build is not live yet, so this page's live address may differ until Publish live.",
    };
  }
  return { live: true };
}

/**
 * "View live" for the shown page, from the reads `editor.read_parts` made
 * (#1853: the site's SEO defaults and the deploy targets, read in the
 * editor's one streamed transaction): the site's address, and the page's
 * live address when live carries it.
 */
export async function liveLinksFrom(
  siteSeoR: Result<unknown, QueryError>,
  targetsR: Result<unknown, QueryError>,
  mainPage: MainPage | null,
  productionMatchesStaging: boolean | null,
): Promise<LiveLinks> {
  if (!siteSeoR.ok) {
    return { error: describeError(siteSeoR.error), siteUrl: null, pageUrl: null, pageNote: null };
  }
  const siteUrl = (siteSeoR.value as { siteBaseUrl: string | null }).siteBaseUrl;
  if (siteUrl === null) return { error: null, siteUrl: null, pageUrl: null, pageNote: null };

  const availability = livePageAvailability(mainPage, productionMatchesStaging);
  if (!availability.live || mainPage === null) {
    const note = availability.live ? null : availability.note;
    return { error: null, siteUrl, pageUrl: null, pageNote: note };
  }

  if (!targetsR.ok) {
    return { error: describeError(targetsR.error), siteUrl, pageUrl: null, pageNote: null };
  }
  const target = (
    targetsR.value as { targets: { isDefault: boolean; pageUrlStyle: PageUrlStyle }[] }
  ).targets.find((t) => t.isDefault);
  if (!target) {
    return {
      error: "No deploy target is marked as the default, so the live address is unknown.",
      siteUrl,
      pageUrl: null,
      pageNote: null,
    };
  }
  return settleLiveUrl(siteUrl, async () => {
    const urls = await resolvePublicPageUrls(
      [
        {
          id: mainPage.id,
          slug: mainPage.slug,
          currentPath: mainPage.currentPath,
          canonicalOverride: null,
        },
      ],
      { siteBaseUrl: siteUrl, pageUrlStyle: target.pageUrlStyle },
      MAIN_RENDER,
    );
    return urls.get(mainPage.id) ?? null;
  });
}

/**
 * The live links once the page URL is built by `build`. A failing host
 * contribution (a plugin's URL annotations or encoder) throws there by
 * design; it becomes the menu's error, so an optional link never takes the
 * whole editor down.
 */
export async function settleLiveUrl(
  siteUrl: string,
  build: () => Promise<string | null>,
): Promise<LiveLinks> {
  try {
    return { error: null, siteUrl, pageUrl: await build(), pageNote: null };
  } catch (e) {
    return {
      error: `The page's live address could not be built: ${e instanceof Error ? e.message : String(e)}`,
      siteUrl,
      pageUrl: null,
      pageNote: null,
    };
  }
}
