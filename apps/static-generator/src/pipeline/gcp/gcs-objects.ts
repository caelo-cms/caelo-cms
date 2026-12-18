// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the objects of a Google Cloud Storage
 * bucket, as the pipeline's two sides use them on a Google Cloud install:
 * the admin's run store (admin-core `stage/pipeline/gcs-pipeline-store.ts`,
 * as the admin's account) and a render task's `gs` transport
 * (`gcs-transport.ts`, as the render job's account).
 *
 * One small client for both, so the admin and a shard read every status the
 * same way. It is plain `fetch` against the JSON API with the access token
 * of the process's own service account (the metadata server): no SDK, no
 * key, and nothing here imports the admin or a database, because a shard
 * loads it.
 *
 * What the statuses mean here:
 *
 *   404 on a read or stat  the object is not there (yet): `null`.
 *   412 on a create-only   the object exists already: `"exists"`. A write
 *   write                  tried again after its answer was lost meets
 *                          this; the first bytes stay.
 *   401, 403               not allowed: thrown at once as a
 *                          {@link GcsError} that names the grant, never
 *                          waited out and never retried.
 *   408, 429, 5xx,         a passing failure: tried again a few times, then
 *   a network error        thrown.
 *
 * "Not there yet" and "not allowed" must stay apart: a shard waits for an
 * input the admin has not written, and a missing grant must fail it at once
 * instead. That is why the render job's account may list its bucket
 * (provisioning render-job-setup.ts): Cloud Storage answers 404 for a
 * missing object to a caller that may read and list.
 */

import { createHash, randomBytes } from "node:crypto";

/** A call to Cloud Storage that failed, with the HTTP status when there was one. */
export class GcsError extends Error {
  override readonly name = "GcsError";
  constructor(
    message: string,
    /** The HTTP status; undefined for a network error. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** What the client needs from its process. */
export interface GcsDeps {
  readonly fetch: typeof fetch;
  /**
   * An OAuth access token of the process's own service account. Called with
   * `fresh: true` after a 401, to drop a cached token.
   */
  readonly accessToken: (opts?: { readonly fresh?: boolean }) => Promise<string>;
  /** Test seam: the wait between two tries. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Test seam: the API's origin. */
  readonly origin?: string;
}

/** A range of an object's bytes. */
export interface ByteRange {
  readonly start: number;
  readonly length: number;
}

/** What Cloud Storage keeps about an object, without its bytes. */
export interface GcsObjectMeta {
  /** Its size. */
  readonly bytes: number;
  /** When it was created (`timeCreated`): set by Cloud Storage, not by the writer. */
  readonly createdAt: Date;
  /**
   * The base64 MD5 of its bytes (`md5Hash`), as Cloud Storage computed it;
   * null for an object that has none (a composed one).
   */
  readonly md5Hash: string | null;
}

/**
 * What a write sets on the object besides its bytes. Cloud Storage checks
 * the bytes against `crc32c` (base64 of the big-endian CRC32C) and refuses
 * the write when they differ.
 */
export interface GcsWriteMetadata {
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly crc32c?: string;
}

/** The objects of buckets, by name. */
export interface GcsObjects {
  /** The object's bytes (or `range` of them), or null when it is not there. */
  read(bucket: string, object: string, range?: ByteRange): Promise<Uint8Array | null>;
  /** The object's size, creation time and MD5, or null when it is not there. */
  stat(bucket: string, object: string): Promise<GcsObjectMeta | null>;
  /**
   * Write the object whole. With `createOnly` an object that exists is left
   * as it is and the answer is `"exists"`; without it the object is replaced.
   * With `metadata` the write is one multipart request that sets it (and
   * has Cloud Storage check `crc32c`); without, one media upload.
   */
  write(
    bucket: string,
    object: string,
    bytes: Uint8Array,
    opts?: { readonly createOnly?: boolean; readonly metadata?: GcsWriteMetadata },
  ): Promise<"written" | "exists">;
  /**
   * Copy an object server-side (`rewriteTo`), its bytes and metadata, over
   * whatever the destination holds; no byte passes this process. Rewrite
   * calls repeat until Cloud Storage says it is done (one call within a
   * location and storage class).
   *
   * @returns the copy's CRC32C as Cloud Storage reports it (null when it
   *   reported none).
   * @throws GcsError with status 404 when the source is not there.
   */
  copy(
    from: { readonly bucket: string; readonly object: string },
    to: { readonly bucket: string; readonly object: string },
  ): Promise<{ readonly crc32c: string | null }>;
  /** Delete the object; one that is not there is fine. */
  remove(bucket: string, object: string): Promise<void>;
  /** The names of every object under `prefix`. */
  list(bucket: string, prefix: string): Promise<string[]>;
}

const ORIGIN = "https://storage.googleapis.com";
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/** Statuses that pass by themselves. */
const PASSING = new Set([408, 429, 500, 502, 503, 504]);

/** Tries per call: the first and three more, after 0.2 s, 0.8 s and 2 s. */
const BACKOFF_MS = [200, 800, 2000] as const;

/** A token is fetched again this long before it runs out. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

/**
 * The access token of the process's own service account, from the metadata
 * server, kept until shortly before it runs out. Concurrent callers share
 * one fetch.
 */
export function metadataAccessToken(
  deps: { readonly fetch?: typeof fetch; readonly now?: () => number } = {},
): GcsDeps["accessToken"] {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let held: { readonly token: string; readonly until: number } | null = null;
  let pending: Promise<string> | null = null;
  const load = async (): Promise<string> => {
    let res: Response;
    try {
      res = await fetchImpl(METADATA_TOKEN_URL, { headers: { "Metadata-Flavor": "Google" } });
    } catch (e) {
      throw new GcsError(
        `the metadata server did not answer (${e instanceof Error ? e.message : String(e)}); this process does not run as a Google Cloud service account`,
      );
    }
    if (!res.ok) {
      throw new GcsError(`the metadata server answered ${res.status} for a token`, res.status);
    }
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string" || body.access_token === "") {
      throw new GcsError("the metadata server returned no access token");
    }
    const seconds = typeof body.expires_in === "number" ? body.expires_in : 0;
    held = { token: body.access_token, until: now() + seconds * 1000 - TOKEN_MARGIN_MS };
    return body.access_token;
  };
  return async (opts) => {
    if (opts?.fresh) held = null;
    if (held && now() < held.until) return held.token;
    pending ??= load().finally(() => {
      pending = null;
    });
    return pending;
  };
}

/** The base64 MD5 of `bytes`, as Cloud Storage writes an object's `md5Hash`. */
export function gcsMd5(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

/** The client's dependencies in a process on Google Cloud. */
export function defaultGcsDeps(): GcsDeps {
  return { fetch, accessToken: metadataAccessToken() };
}

/**
 * A `gs://<bucket>/<object>` URL's parts.
 *
 * @throws GcsError for anything else.
 */
export function parseGsUrl(url: string): { readonly bucket: string; readonly object: string } {
  const m = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220}[a-z0-9])\/(.+)$/.exec(url);
  if (!m?.[1] || !m[2])
    throw new GcsError(`not a gs://<bucket>/<object> URL: ${url.slice(0, 200)}`);
  return { bucket: m[1], object: m[2] };
}

/** The `gs://` URL of an object. */
export function gsUrl(bucket: string, object: string): string {
  return `gs://${bucket}/${object}`;
}

function notAllowed(doing: string, bucket: string, object: string, status: number): string {
  return `${doing} ${gsUrl(bucket, object)} was refused (${status}): this process's service account lacks the grant on the bucket. \`cms-provision upgrade\` sets the grants; a new one can take a minute to apply`;
}

/**
 * One multipart upload's body (the JSON API's `uploadType=multipart`): the
 * object's metadata as JSON, then its bytes. The boundary is random per
 * request, so no file's bytes can end a part.
 */
function multipartBody(
  object: string,
  bytes: Uint8Array,
  metadata: GcsWriteMetadata,
): { readonly contentType: string; readonly body: Uint8Array } {
  const boundary = `caelo-${randomBytes(12).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({
      name: object,
      ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
      ...(metadata.cacheControl ? { cacheControl: metadata.cacheControl } : {}),
      ...(metadata.crc32c ? { crc32c: metadata.crc32c } : {}),
    })}\r\n--${boundary}\r\ncontent-type: ${metadata.contentType ?? "application/octet-stream"}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--`, "utf8");
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([head, bytes, tail]),
  };
}

/** The objects client over `deps`. */
export function gcsObjects(deps: GcsDeps = defaultGcsDeps()): GcsObjects {
  const origin = deps.origin ?? ORIGIN;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const objectUrl = (bucket: string, object: string) =>
    `${origin}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}`;

  /**
   * One call, tried again on a passing failure and once with a fresh token
   * on a 401. Resolves with the response of the last try; a network error
   * on the last try is thrown.
   */
  async function call(
    doing: string,
    url: string,
    init: () => { method: string; headers?: Record<string, string>; body?: Uint8Array },
  ): Promise<Response> {
    let tries = 0;
    let freshToken = false;
    let refreshed = false;
    for (;;) {
      const token = await deps.accessToken(freshToken ? { fresh: true } : undefined);
      freshToken = false;
      const { method, headers, body } = init();
      const wait = BACKOFF_MS[tries];
      let res: Response;
      try {
        res = await deps.fetch(url, {
          method,
          headers: { ...headers, authorization: `Bearer ${token}` },
          ...(body === undefined ? {} : { body: new Blob([body as Uint8Array<ArrayBuffer>]) }),
        });
      } catch (e) {
        if (wait === undefined) {
          throw new GcsError(
            `${doing}: Cloud Storage did not answer after ${tries + 1} tries (${e instanceof Error ? e.message : String(e)})`,
          );
        }
        tries += 1;
        await sleep(wait);
        continue;
      }
      if (res.status === 401 && !refreshed) {
        // A token that ran out between the cache's check and the call.
        refreshed = true;
        freshToken = true;
        await res.arrayBuffer();
        continue;
      }
      if (PASSING.has(res.status) && wait !== undefined) {
        await res.arrayBuffer();
        tries += 1;
        await sleep(wait);
        continue;
      }
      return res;
    }
  }

  async function failure(doing: string, res: Response): Promise<GcsError> {
    const text = (await res.text()).slice(0, 300);
    return new GcsError(`${doing} answered ${res.status}: ${text}`, res.status);
  }

  /** Whether the object is there, for a caller that may read it. */
  async function exists(bucket: string, object: string): Promise<boolean> {
    const res = await call(
      `looking for ${gsUrl(bucket, object)}`,
      `${objectUrl(bucket, object)}?fields=generation`,
      () => ({ method: "GET" }),
    );
    await res.arrayBuffer();
    return res.status === 200;
  }

  return {
    async read(bucket, object, range) {
      if (range && range.length === 0) return new Uint8Array(0);
      const doing = `reading ${gsUrl(bucket, object)}`;
      const res = await call(doing, `${objectUrl(bucket, object)}?alt=media`, () => ({
        method: "GET",
        ...(range
          ? { headers: { range: `bytes=${range.start}-${range.start + range.length - 1}` } }
          : {}),
      }));
      if (res.status === 404) {
        await res.arrayBuffer();
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        await res.arrayBuffer();
        throw new GcsError(notAllowed("reading", bucket, object, res.status), res.status);
      }
      if (res.status !== 200 && res.status !== 206) throw await failure(doing, res);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (range && bytes.byteLength !== range.length) {
        throw new GcsError(
          `${doing}: asked for ${range.length} bytes from ${range.start}, got ${bytes.byteLength} (the object is shorter than its index says)`,
          res.status,
        );
      }
      return bytes;
    },

    async stat(bucket, object) {
      const doing = `reading the metadata of ${gsUrl(bucket, object)}`;
      const res = await call(
        doing,
        `${objectUrl(bucket, object)}?fields=size,timeCreated,md5Hash`,
        () => ({ method: "GET" }),
      );
      if (res.status === 404) {
        await res.arrayBuffer();
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        await res.arrayBuffer();
        throw new GcsError(notAllowed("reading", bucket, object, res.status), res.status);
      }
      if (res.status !== 200) throw await failure(doing, res);
      const body = (await res.json()) as {
        size?: unknown;
        timeCreated?: unknown;
        md5Hash?: unknown;
      };
      // The JSON API sends the size as a decimal string (it is a uint64).
      const size =
        typeof body.size === "string" && /^\d+$/.test(body.size) ? Number(body.size) : NaN;
      const created = typeof body.timeCreated === "string" ? new Date(body.timeCreated) : null;
      if (!Number.isSafeInteger(size) || created === null || Number.isNaN(created.getTime())) {
        throw new GcsError(
          `${doing}: Cloud Storage answered without a size and creation time (${JSON.stringify(body).slice(0, 200)})`,
          res.status,
        );
      }
      return {
        bytes: size,
        createdAt: created,
        md5Hash: typeof body.md5Hash === "string" && body.md5Hash !== "" ? body.md5Hash : null,
      };
    },

    async write(bucket, object, bytes, opts) {
      const doing = `writing ${gsUrl(bucket, object)}`;
      const metadata = opts?.metadata;
      const query = new URLSearchParams(
        metadata
          ? // Only what tells the write went through: the object's whole
            // metadata would be read for nothing on every file.
            { uploadType: "multipart", fields: "generation" }
          : { uploadType: "media", name: object },
      );
      if (opts?.createOnly) query.set("ifGenerationMatch", "0");
      const request = metadata ? multipartBody(object, bytes, metadata) : null;
      const res = await call(
        doing,
        `${origin}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query.toString()}`,
        () =>
          request
            ? {
                method: "POST",
                headers: { "content-type": request.contentType },
                body: request.body,
              }
            : {
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: bytes,
              },
      );
      if (res.status === 200) {
        await res.arrayBuffer();
        return "written";
      }
      if (opts?.createOnly && res.status === 412) {
        await res.arrayBuffer();
        return "exists";
      }
      if (res.status === 401 || res.status === 403) {
        await res.arrayBuffer();
        // An account that may create but not replace can be refused for an
        // object that exists, before the precondition is looked at. An
        // object that is there was written; one that is not was refused.
        if (opts?.createOnly && res.status === 403 && (await exists(bucket, object))) {
          return "exists";
        }
        throw new GcsError(notAllowed("writing", bucket, object, res.status), res.status);
      }
      throw await failure(doing, res);
    },

    async copy(from, to) {
      const doing = `copying ${gsUrl(from.bucket, from.object)} to ${gsUrl(to.bucket, to.object)}`;
      const base = `${objectUrl(from.bucket, from.object)}/rewriteTo/b/${encodeURIComponent(to.bucket)}/o/${encodeURIComponent(to.object)}`;
      let rewriteToken: string | null = null;
      for (;;) {
        const query = new URLSearchParams({ fields: "done,rewriteToken,resource/crc32c" });
        if (rewriteToken !== null) query.set("rewriteToken", rewriteToken);
        const res = await call(doing, `${base}?${query.toString()}`, () => ({ method: "POST" }));
        if (res.status === 404) {
          await res.arrayBuffer();
          throw new GcsError(`${doing}: the source is not there (404)`, 404);
        }
        if (res.status === 401 || res.status === 403) {
          await res.arrayBuffer();
          throw new GcsError(
            notAllowed("copying to", to.bucket, to.object, res.status),
            res.status,
          );
        }
        if (res.status !== 200) throw await failure(doing, res);
        const body = (await res.json()) as {
          done?: unknown;
          rewriteToken?: unknown;
          resource?: { crc32c?: unknown };
        };
        if (body.done === true) {
          const crc = body.resource?.crc32c;
          return { crc32c: typeof crc === "string" && crc !== "" ? crc : null };
        }
        if (typeof body.rewriteToken !== "string" || body.rewriteToken === "") {
          throw new GcsError(
            `${doing}: Cloud Storage answered a rewrite that is not done without a token to continue it`,
            res.status,
          );
        }
        rewriteToken = body.rewriteToken;
      }
    },

    async remove(bucket, object) {
      const doing = `deleting ${gsUrl(bucket, object)}`;
      const res = await call(doing, objectUrl(bucket, object), () => ({ method: "DELETE" }));
      if (res.status === 204 || res.status === 200 || res.status === 404) {
        await res.arrayBuffer();
        return;
      }
      if (res.status === 401 || res.status === 403) {
        await res.arrayBuffer();
        throw new GcsError(notAllowed("deleting", bucket, object, res.status), res.status);
      }
      throw await failure(doing, res);
    },

    async list(bucket, prefix) {
      const doing = `listing ${gsUrl(bucket, prefix)}`;
      const names: string[] = [];
      for (let pageToken: string | undefined; ; ) {
        const query = new URLSearchParams({
          prefix,
          fields: "items(name),nextPageToken",
          maxResults: "1000",
        });
        if (pageToken) query.set("pageToken", pageToken);
        const res = await call(
          doing,
          `${origin}/storage/v1/b/${encodeURIComponent(bucket)}/o?${query.toString()}`,
          () => ({ method: "GET" }),
        );
        if (res.status === 401 || res.status === 403) {
          await res.arrayBuffer();
          throw new GcsError(notAllowed("listing", bucket, prefix, res.status), res.status);
        }
        if (res.status !== 200) throw await failure(doing, res);
        const page = (await res.json()) as {
          items?: { name?: unknown }[];
          nextPageToken?: unknown;
        };
        for (const item of page.items ?? []) {
          if (typeof item.name === "string") names.push(item.name);
        }
        if (typeof page.nextPageToken !== "string" || page.nextPageToken === "") return names;
        pageToken = page.nextPageToken;
      }
    },
  };
}
