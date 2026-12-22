// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the request an external source's run makes: what it asks the
 * SSRF guard for, how it reads each answer, and that an address the guard
 * refuses never yields a document. No test reaches the network: the guarded
 * request is a fake, and the one test on the real guard answers its DNS.
 */

import { describe, expect, it } from "bun:test";
import {
  ExternalUrlBlockedError,
  type SafeFetchBinaryResponse,
  type SafeFetchOptions,
} from "@caelo-cms/site-importer";
import { createSourceFetcher, SOURCE_FETCH_USER_AGENT } from "./fetch.js";

const URL = "https://feed.example.org/updates.json";
const request = { url: URL, maxBytes: 4096, etag: null };

function answering(
  answer: Partial<SafeFetchBinaryResponse> | Error,
  seen: { url?: string; opts?: SafeFetchOptions } = {},
) {
  return createSourceFetcher({}, async (url, opts) => {
    seen.url = url;
    if (opts) seen.opts = opts;
    if (answer instanceof Error) throw answer;
    return {
      ok: true,
      status: 200,
      contentType: "",
      bodyBytes: new Uint8Array(),
      finalUrl: url,
      ...answer,
    };
  });
}

describe("the source fetcher (#1990)", () => {
  it("asks for the declared address only: no redirect, the size limit, nothing of this install", async () => {
    const seen: { url?: string; opts?: SafeFetchOptions } = {};
    await answering({}, seen)(request);
    expect(seen.url).toBe(URL);
    expect(seen.opts?.maxRedirects).toBe(0);
    expect(seen.opts?.maxBytes).toBe(4096);
    expect(seen.opts?.headers).toEqual({ "User-Agent": SOURCE_FETCH_USER_AGENT, Accept: "*/*" });
  });

  it("sends the validator it was given and reads 304 as 'not modified'", async () => {
    const seen: { opts?: SafeFetchOptions } = {};
    const r = await answering({ ok: false, status: 304 }, seen)({ ...request, etag: '"v1"' });
    expect(r).toEqual({ kind: "not-modified" });
    expect(seen.opts?.headers?.["If-None-Match"]).toBe('"v1"');
    // A 304 nobody asked for is no document.
    await expect(answering({ ok: false, status: 304 })(request)).rejects.toThrow("HTTP 304");
  });

  it("returns the document with its media type and validator", async () => {
    const bytes = new TextEncoder().encode("{}");
    const r = await answering({
      bodyBytes: bytes,
      contentType: "Application/JSON; charset=utf-8",
      etag: '"v2"',
    })(request);
    expect(r).toEqual({ kind: "document", bytes, contentType: "application/json", etag: '"v2"' });
    expect(await answering({ bodyBytes: bytes })(request)).toMatchObject({
      contentType: null,
      etag: null,
    });
  });

  it("refuses every answer that is not the document, and says what to do", async () => {
    await expect(answering({ ok: false, status: 404 })(request)).rejects.toThrow(
      "answered HTTP 404",
    );
    await expect(answering({ ok: false, status: 500 })(request)).rejects.toThrow(
      "answered HTTP 500",
    );
    await expect(
      answering(new ExternalUrlBlockedError(URL, "more than 0 redirects"))(request),
    ).rejects.toThrow("answered with a redirect, which a source does not follow");
    await expect(
      answering(new Error(`response for ${URL} exceeds the 4096-byte cap; aborted`))(request),
    ).rejects.toThrow("larger than the source's maxBytes (4096)");
    await expect(
      answering(new Error(`safeExternalFetch timed out fetching ${URL}`))(request),
    ).rejects.toThrow("did not send the document within 30 seconds");
    await expect(answering(new Error("ECONNREFUSED"))(request)).rejects.toThrow(
      "could not be reached (ECONNREFUSED)",
    );
  });

  it("never asks for an address that is not public https", async () => {
    let asked = false;
    const fetcher = createSourceFetcher({}, async () => {
      asked = true;
      throw new Error("must not be reached");
    });
    for (const url of [
      "http://feed.example.org/updates.json",
      "https://10.0.0.5/updates.json",
      "https://feed.example.org:8443/updates.json",
      "https://user:pw@feed.example.org/updates.json",
      "https://localhost/updates.json",
    ]) {
      await expect(fetcher({ ...request, url })).rejects.toThrow("the address");
    }
    expect(asked).toBe(false);
  });

  it("is refused by the guard when the name resolves to a private address (adversarial)", async () => {
    // The real guard, with its DNS answered here: a public name that points
    // at a private network (set up so after approval, or rebound).
    for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.10"]) {
      const fetcher = createSourceFetcher({ lookupFn: async () => [{ address, family: 4 }] });
      await expect(fetcher(request)).rejects.toThrow("was not fetched");
    }
    const v6 = createSourceFetcher({ lookupFn: async () => [{ address: "::1", family: 6 }] });
    await expect(v6(request)).rejects.toThrow("was not fetched");
  });
});
