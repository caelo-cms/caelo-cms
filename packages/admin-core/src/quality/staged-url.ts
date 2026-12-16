// SPDX-License-Identifier: MPL-2.0

/**
 * Where a staged build serves a page: the URL the quality audit reads it
 * at (audit-run.ts), and the address the Stage pipeline's shard takes a
 * page's facts under (stage-facts/consumer.ts). One function for both, so
 * facts taken while a page is rendered are the facts an audit that reads
 * the page from staging would take.
 */

import { trimTrailingSlashes } from "@caelo-cms/shared";
import { NOT_FOUND_PAGE_FILE } from "@caelo-cms/static-generator";

/** URL of a page on the staged origin, matching the generator's output
 *  layout (directory style ends in `/`, so no redirect is audited). */
export function stagedPageUrl(
  baseUrl: string,
  currentPath: string,
  style: "directory" | "no-extension",
): string {
  const base = trimTrailingSlashes(baseUrl);
  const path = currentPath.startsWith("/") ? currentPath : `/${currentPath}`;
  if (path === "/") return `${base}/`;
  const trimmed = trimTrailingSlashes(path);
  return style === "directory" ? `${base}${trimmed}/` : `${base}${trimmed}`;
}

/**
 * #802 — where the staged build serves a page: the designated 404 page is
 * written to `/404.html` and nowhere else (its own path answers 404 by
 * design), every other page at {@link stagedPageUrl}.
 */
export function stagedUrlOfPage(
  baseUrl: string,
  page: { readonly currentPath: string; readonly isNotFoundPage: boolean },
  style: "directory" | "no-extension",
): string {
  if (page.isNotFoundPage) return `${trimTrailingSlashes(baseUrl)}/${NOT_FOUND_PAGE_FILE}`;
  return stagedPageUrl(baseUrl, page.currentPath, style);
}
