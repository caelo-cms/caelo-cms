// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #727 — read the rendered HTML of a page of the staged build, for
 * the findings checks' facts (#1885: page-facts-pipeline.ts reads only the
 * pages whose facts it does not hold). Fetched from the same staged origin Lighthouse
 * audits (audit-run.ts `resolveStagingOrigin`), so the checks see
 * exactly what Publish live would ship.
 *
 * A page that cannot be read is an error, never "no findings": a published
 * page staging does not serve is itself broken, and a check that silently
 * skipped it would pass the build.
 */

import { createHash } from "node:crypto";
import type { StagedPage } from "./check.js";
import { pathKey } from "./links-analysis.js";

/** Pages fetched at once — the staged origin may be a small loopback server. */
export const PAGE_FETCH_CONCURRENCY = 6;

/** Per-page fetch budget. */
export const PAGE_FETCH_TIMEOUT_MS = 20_000;

/** Larger pages are refused instead of being parsed (and stored) in full. */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;

export interface PageToFetch {
  readonly pageId: string;
  readonly path: string;
  readonly url: string;
  /** #849 — the designated 404 page (served at `/404.html`). */
  readonly notFoundPage?: true;
}

export interface PageFetchError {
  readonly pageId: string;
  readonly url: string;
  readonly code: string;
  readonly message: string;
}

/**
 * The path staging's redirects led `page` to, or null. The host's own hop to
 * the slash form (`/about` to `/about/`) is the same page, not a redirect.
 */
function redirectedAway(page: PageToFetch, res: Response): string | null {
  if (!res.redirected || res.url === "") return null;
  const final = new URL(res.url).pathname;
  return pathKey(final) === pathKey(new URL(page.url).pathname) ? null : final;
}

/** The file hash the generator records (`fileHash`, generate.ts): of the bytes as written. */
export function fileHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("base64url").slice(0, 32);
}

/**
 * Read one page from the staged origin: the page with the hash of the bytes
 * staging served, or why it could not be read (a page staging does not
 * serve is itself broken).
 */
export async function fetchOne(
  page: PageToFetch,
  fetcher: typeof fetch,
): Promise<(StagedPage & { readonly hash: string }) | PageFetchError> {
  try {
    const res = await fetcher(page.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS),
    });
    const redirectedTo = redirectedAway(page, res);
    if (!res.ok) {
      return {
        pageId: page.pageId,
        url: page.url,
        code: "page-status",
        message:
          redirectedTo !== null
            ? `staging redirects ${page.path} to ${redirectedTo}, which answered ${res.status} — a redirect is answering this page's URL; find it with find_redirects and remove it with bulk_delete_redirects`
            : `staging answered ${res.status} for ${page.path} — a published page the staged build does not serve; Stage again, and if it persists check the page's template and path`,
      };
    }
    // #1885 review — the bytes as served: the build record hashes the file
    // as written, a leading byte-order mark included, which decoding drops.
    const bytes = new Uint8Array(await res.arrayBuffer());
    const html = new TextDecoder().decode(bytes);
    if (html.length > MAX_PAGE_BYTES) {
      return {
        pageId: page.pageId,
        url: page.url,
        code: "page-too-large",
        message: `${page.path} is ${html.length} bytes of HTML, more than the ${MAX_PAGE_BYTES} the checks read — shrink the page's inline content`,
      };
    }
    return {
      pageId: page.pageId,
      path: page.path,
      url: page.url,
      html,
      hash: fileHash(bytes),
      ...(page.notFoundPage ? { notFoundPage: true as const } : {}),
      ...(redirectedTo !== null ? { redirectedTo } : {}),
    };
  } catch (e) {
    return {
      pageId: page.pageId,
      url: page.url,
      code: "page-unreachable",
      message: `could not read ${page.path} from staging: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
