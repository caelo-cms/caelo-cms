// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the request an external source's run makes, as the host process
 * provides it (`PluginHostInfra.fetchSourceDocument`). plugin-host names
 * the contract; the admin implements it on its SSRF guard (admin-core
 * external-sources/fetch.ts), so this package needs no HTTP client and the
 * gateway, which runs no source, carries none.
 */

/** One request for a source's document. */
export interface SourceFetchRequest {
  /** The declared address: `https`, checked with `externalSourceUrlProblem`. */
  readonly url: string;
  /** The declared size limit; a larger answer fails. */
  readonly maxBytes: number;
  /**
   * The validator of the document the caller already knows (`If-None-Match`),
   * or null to get the body whatever it is.
   */
  readonly etag: string | null;
}

/** The answer: the document, or that the caller's copy is still the one. */
export type SourceFetchResult =
  | {
      readonly kind: "document";
      readonly bytes: Uint8Array;
      /** The media type, lowercase and without parameters; null when the server named none. */
      readonly contentType: string | null;
      /** The validator the server sent with it; null when it sent none. */
      readonly etag: string | null;
    }
  | { readonly kind: "not-modified" };

/**
 * Fetch a source's document. Rejects with a message a person can act on
 * when the address is not allowed, does not answer 200 (or 304 to a
 * validator), answers a redirect, or sends more than `maxBytes`.
 */
export type SourceFetcher = (request: SourceFetchRequest) => Promise<SourceFetchResult>;
