// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the one request an external source's run makes
 * (docs/plugin-external-sources.md), on the admin's SSRF guard
 * (site-importer safe-fetch.ts).
 *
 * The address is the one the Owner approved with the plugin: `https`, a
 * public host on the default port (checked again here, and at connect time
 * for every address the name resolves to, so a name that points at a
 * private network after approval is refused). A redirect is not followed:
 * the document would then come from an address nobody approved. The answer
 * is read up to the source's `maxBytes` and no further.
 *
 * The request carries nothing of this install: no cookie, no credential,
 * a fixed client name.
 */

import type { SourceFetcher } from "@caelo-cms/plugin-host";
import { externalSourceUrlProblem } from "@caelo-cms/plugin-sdk";
import {
  isExternalUrlBlockedError,
  type SafeFetchBinaryResponse,
  type SafeFetchOptions,
  safeExternalFetchBinary,
} from "@caelo-cms/site-importer";

/** How long the server has to send the whole document. */
export const SOURCE_FETCH_TIMEOUT_MS = 30_000;

/** The client name every source request carries. */
export const SOURCE_FETCH_USER_AGENT = "Caelo-CMS external-data (+https://caelo-cms.com)";

/** The media type of a `Content-Type` header: lowercase, without parameters. */
function mediaType(header: string): string | null {
  const type = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "" ? null : type.slice(0, 120);
}

/**
 * The fetcher the plugin host runs sources with.
 *
 * @param guard test seams of the SSRF guard (a DNS answer, a fixture host);
 *   production passes none.
 * @param request the guarded request; tests pass a fake to check what is
 *   asked and how each answer is read.
 */
export function createSourceFetcher(
  guard: Pick<SafeFetchOptions, "lookupFn" | "allowedHosts"> = {},
  guarded: typeof safeExternalFetchBinary = safeExternalFetchBinary,
): SourceFetcher {
  return async (request) => {
    const problem = externalSourceUrlProblem(request.url);
    if (problem) throw new Error(`the address ${problem}`);
    let res: SafeFetchBinaryResponse;
    try {
      res = await guarded(request.url, {
        ...guard,
        maxRedirects: 0,
        maxBytes: request.maxBytes,
        timeoutMs: SOURCE_FETCH_TIMEOUT_MS,
        headers: {
          "User-Agent": SOURCE_FETCH_USER_AGENT,
          Accept: "*/*",
          ...(request.etag !== null ? { "If-None-Match": request.etag } : {}),
        },
      });
    } catch (e) {
      if (isExternalUrlBlockedError(e)) {
        if (e.reason.includes("redirects"))
          throw new Error(
            `${request.url} answered with a redirect, which a source does not follow: the plugin has to name the address the document is served from`,
          );
        throw new Error(`${request.url} was not fetched: ${e.reason}`);
      }
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("byte cap"))
        throw new Error(
          `the document at ${request.url} is larger than the source's maxBytes (${request.maxBytes}); nothing was read`,
        );
      if (message.includes("timed out"))
        throw new Error(
          `${request.url} did not send the document within ${SOURCE_FETCH_TIMEOUT_MS / 1000} seconds; the next run tries again`,
        );
      throw new Error(`${request.url} could not be reached (${message}); the next run tries again`);
    }
    if (res.status === 304 && request.etag !== null) return { kind: "not-modified" };
    if (res.status !== 200)
      throw new Error(
        `${request.url} answered HTTP ${res.status}; a source needs the document itself (200). The next run tries again`,
      );
    return {
      kind: "document",
      bytes: res.bodyBytes,
      contentType: mediaType(res.contentType),
      etag: res.etag ?? null,
    };
  };
}
