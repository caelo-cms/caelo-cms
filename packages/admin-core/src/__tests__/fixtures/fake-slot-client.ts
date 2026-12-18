// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the staging slots' JSON API client, as an install runs it
 * (`gcsObjects` of `@caelo-cms/static-generator/gcs`), over a fake endpoint
 * that answers its two calls from a test's in-memory bucket: a multipart
 * upload (`uploadType=multipart`) becomes the bucket file's `save`, a
 * `rewriteTo` its `copy`. So a test runs the client's requests, retries and
 * integrity check, never a path an install does not take.
 *
 * A failure the bucket throws with a `code` is answered with that HTTP
 * status (a 429 the test queued, a 400 for a CRC32C that does not match, a
 * 404 for a copy whose source is gone); the client then does what it does
 * against Cloud Storage. Its waits between tries are skipped.
 */

import type { SlotClient, StagingSlotStorage } from "../../deploy/staging-slots.js";
import { gcsObjects } from "@caelo-cms/static-generator/gcs";
import { parseMultipart } from "@caelo-cms/static-generator/testing/fake-gcs";
import type { Bucket } from "@google-cloud/storage";

/** The fake endpoint's origin (never resolved: the client is handed its `fetch`). */
const FAKE_ORIGIN = "https://storage.fake-slots.test";

/** The JSON answer of a failed call, with the status the bucket's error carries. */
function failed(e: unknown): Response {
  const code = (e as { code?: unknown }).code;
  const status = typeof code === "number" && code >= 400 && code < 600 ? code : 500;
  return Response.json(
    { error: { code: status, message: e instanceof Error ? e.message : String(e) } },
    { status },
  );
}

/** The fake endpoint's `fetch` over `bucket`. */
function endpoint(bucket: Bucket): typeof fetch {
  const serve = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    const method = init?.method ?? "GET";
    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    if (upload && method === "POST" && url.searchParams.get("uploadType") === "multipart") {
      const headers = new Headers(init?.headers);
      const body = new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());
      const part = parseMultipart(headers.get("content-type") ?? "", body);
      if (part === null) return failed(Object.assign(new Error("malformed multipart"), { code: 400 }));
      const name = String(part.meta.name ?? "");
      const metadata = {
        ...(typeof part.meta.crc32c === "string" ? { crc32c: part.meta.crc32c } : {}),
        ...(typeof part.meta.cacheControl === "string"
          ? { cacheControl: part.meta.cacheControl }
          : {}),
      };
      try {
        await bucket.file(name).save(Buffer.from(part.bytes), {
          ...(typeof part.meta.contentType === "string"
            ? { contentType: part.meta.contentType }
            : {}),
          metadata,
        });
      } catch (e) {
        return failed(e);
      }
      return Response.json({ generation: "1" });
    }
    const rewrite = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)\/rewriteTo\/b\/([^/]+)\/o\/([^/]+)$/.exec(
      url.pathname,
    );
    if (rewrite && method === "POST") {
      const from = decodeURIComponent(rewrite[2] as string);
      const to = decodeURIComponent(rewrite[4] as string);
      let copied: unknown;
      try {
        copied = await bucket.file(from).copy(bucket.file(to));
      } catch (e) {
        return failed(e);
      }
      // The copy's CRC32C, where the bucket reports one (`[file, { resource }]`).
      const crc32c = (copied as [unknown, { resource?: { crc32c?: unknown } }?] | undefined)?.[1]
        ?.resource?.crc32c;
      return Response.json({ done: true, resource: typeof crc32c === "string" ? { crc32c } : {} });
    }
    return failed(
      Object.assign(new Error(`the fake slot endpoint does not serve ${method} ${url.pathname}`), {
        code: 501,
      }),
    );
  };
  return serve as typeof fetch;
}

/**
 * The slots' client over `bucket`. `onWrite` sees the bytes each write is
 * handed, before the client builds its request (the memory test of #1571:
 * the slot passes on the bytes it was given, not a copy).
 */
export function fakeSlotClient(
  bucket: Bucket,
  opts: { readonly onWrite?: (name: string, bytes: Uint8Array) => void } = {},
): SlotClient {
  const client = gcsObjects({
    fetch: endpoint(bucket),
    accessToken: async () => "fake-slot-token",
    sleep: async () => undefined,
    origin: FAKE_ORIGIN,
  });
  return {
    write(b, object, bytes, writeOpts) {
      opts.onWrite?.(object, bytes);
      return client.write(b, object, bytes, writeOpts);
    },
    copy: (from, to) => client.copy(from, to),
  };
}

/**
 * A staging bucket and the slots' client over it, for
 * `setStagingBucketForTests`: `bucket` is any in-memory bucket with the
 * library's file calls (fake-staging-bucket.ts, fake-gcs-bucket.ts).
 */
export function fakeSlotStorage(bucket: unknown): StagingSlotStorage {
  const asBucket = bucket as Bucket;
  return { bucket: asBucket, slotClient: fakeSlotClient(asBucket) };
}
