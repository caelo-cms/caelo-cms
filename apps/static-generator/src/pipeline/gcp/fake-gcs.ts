// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — Cloud Storage in memory, for the tests of the pipeline's
 * Google Cloud side (`gcs-objects.ts`, the `gs` transport, admin-core's
 * run store): a `fetch` that answers the JSON API calls those make, with
 * the statuses the real service documents.
 *
 * It can answer as two kinds of caller: one that may do everything in the
 * bucket (the admin's account), and one that may read and list everything
 * but create only under names a test allows, and replace or delete nothing
 * (the render job's account, provisioning render-job-setup.ts).
 *
 * Every object has the metadata Cloud Storage keeps (`size`,
 * `timeCreated`, `md5Hash`): its creation time is the fake's clock when it
 * was set, whether by an upload or by a test putting it in `objects`.
 */

import { type GcsDeps, gcsMd5 } from "./gcs-objects.js";

/** One request the fake saw. */
export interface FakeGcsRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly range: string | null;
  readonly authorization: string | null;
}

/** What a caller may do. */
export interface FakeGcsCaller {
  /** May read and list. */
  readonly read: boolean;
  /** May create an object of this name; null: none. */
  readonly create: ((object: string) => boolean) | null;
  /** May replace and delete. */
  readonly replace: boolean;
}

/** A caller that may do everything in the bucket. */
export const FULL_ACCESS: FakeGcsCaller = { read: true, create: () => true, replace: true };

export interface FakeGcs {
  /** The client dependencies that reach this fake: no waits between tries. */
  readonly deps: GcsDeps;
  /** The objects, by `<bucket>/<object>`. Setting one records its creation time. */
  readonly objects: Map<string, Uint8Array>;
  /**
   * Each object's `timeCreated`, by `<bucket>/<object>`. A test sets one to
   * make an object older than it is.
   */
  readonly created: Map<string, Date>;
  readonly requests: FakeGcsRequest[];
  /** Tokens the client asked for (`fresh` asks included). */
  readonly tokenAsks: { fresh: boolean }[];
  /** Change what the caller may do. */
  as(caller: FakeGcsCaller): void;
  /**
   * Answer the next `times` requests that match with `status` (or a network
   * error) instead of serving them.
   */
  failNext(
    match: (req: FakeGcsRequest) => boolean,
    status: number | "network",
    times?: number,
  ): void;
  /** The token the fake accepts from now on; any other is answered 401. */
  rotateToken(): void;
}

/**
 * A fake Cloud Storage.
 *
 * @param opts.pageSize - objects per list page (default 1000), to test paging.
 * @param opts.existingRefusal - what a create-only write of an object that
 *   exists is answered with for a caller that may not replace: 412 (the
 *   precondition) or 403 (the missing delete right). Both are plausible on
 *   the real service; the client must take either.
 * @param opts.now - the clock creation times are taken from.
 */
export function fakeGcs(
  opts: {
    readonly pageSize?: number;
    readonly existingRefusal?: 412 | 403;
    readonly now?: () => Date;
  } = {},
): FakeGcs {
  const now = opts.now ?? (() => new Date());
  const created = new Map<string, Date>();
  /** The objects; whoever sets one, the fake records when. */
  class Objects extends Map<string, Uint8Array> {
    override set(key: string, value: Uint8Array): this {
      created.set(key, now());
      return super.set(key, value);
    }
    override delete(key: string): boolean {
      created.delete(key);
      return super.delete(key);
    }
  }
  const objects: Map<string, Uint8Array> = new Objects();
  const requests: FakeGcsRequest[] = [];
  const tokenAsks: { fresh: boolean }[] = [];
  const failures: {
    match: (req: FakeGcsRequest) => boolean;
    status: number | "network";
    left: number;
  }[] = [];
  let caller: FakeGcsCaller = FULL_ACCESS;
  let generation = 1;
  let token = `token-${generation}`;
  const pageSize = opts.pageSize ?? 1000;
  const origin = "https://storage.test";

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const error = (status: number, message: string) =>
    json(status, { error: { code: status, message } });

  const fetchFake = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = new Headers(init?.headers);
    const req: FakeGcsRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      range: headers.get("range"),
      authorization: headers.get("authorization"),
    };
    requests.push(req);
    const planned = failures.find((f) => f.left > 0 && f.match(req));
    if (planned) {
      planned.left -= 1;
      if (planned.status === "network") throw new TypeError("fetch failed: connection reset");
      return error(planned.status, `planned ${planned.status}`);
    }
    if (req.authorization !== `Bearer ${token}`) return error(401, "Invalid Credentials");

    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(req.path);
    if (upload && req.method === "POST") {
      const bucket = decodeURIComponent(upload[1] as string);
      const name = req.query.name ?? "";
      const key = `${bucket}/${name}`;
      const there = objects.has(key);
      const createOnly = req.query.ifGenerationMatch === "0";
      if (!there && !caller.create?.(name)) {
        return error(403, `caller does not have storage.objects.create access to ${key}`);
      }
      if (there && createOnly) {
        if (!caller.replace && opts.existingRefusal === 403) {
          return error(403, `caller does not have storage.objects.delete access to ${key}`);
        }
        return error(412, "At least one of the pre-conditions you specified did not hold.");
      }
      if (there && !caller.replace) {
        return error(403, `caller does not have storage.objects.delete access to ${key}`);
      }
      const body = init?.body;
      const bytes =
        body instanceof Blob
          ? new Uint8Array(await body.arrayBuffer())
          : new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
      objects.set(key, bytes);
      return json(200, { bucket, name, size: String(bytes.byteLength) });
    }

    const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(req.path);
    if (list && req.method === "GET") {
      if (!caller.read) return error(403, "caller does not have storage.objects.list access");
      const bucket = decodeURIComponent(list[1] as string);
      const prefix = `${bucket}/${req.query.prefix ?? ""}`;
      const names = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(bucket.length + 1))
        .sort();
      const from = req.query.pageToken ? Number(req.query.pageToken) : 0;
      const page = names.slice(from, from + pageSize);
      return json(200, {
        items: page.map((name) => ({ name })),
        ...(from + pageSize < names.length ? { nextPageToken: String(from + pageSize) } : {}),
      });
    }

    const one = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(req.path);
    if (one) {
      const bucket = decodeURIComponent(one[1] as string);
      const name = decodeURIComponent(one[2] as string);
      const key = `${bucket}/${name}`;
      const bytes = objects.get(key);
      if (req.method === "DELETE") {
        if (!caller.replace) {
          return error(403, `caller does not have storage.objects.delete access to ${key}`);
        }
        if (!bytes) return error(404, `No such object: ${key}`);
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET") {
        if (!caller.read) {
          // The real wording: a caller without the right is not told
          // whether the object exists.
          return error(
            403,
            `caller does not have storage.objects.get access to the Google Cloud Storage object. Permission 'storage.objects.get' denied on resource (or it may not exist).`,
          );
        }
        if (!bytes) return error(404, `No such object: ${key}`);
        if (req.query.alt !== "media") {
          const at = created.get(key);
          if (!at) throw new Error(`fake-gcs: ${key} has no creation time`);
          return json(200, {
            bucket,
            name,
            generation: "1",
            // The JSON API's shapes: a uint64 as a decimal string, RFC 3339, base64.
            size: String(bytes.byteLength),
            timeCreated: at.toISOString(),
            md5Hash: gcsMd5(bytes),
          });
        }
        if (req.range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(req.range);
          if (!m) return error(400, "bad range");
          const [start, end] = [Number(m[1]), Number(m[2])];
          if (start >= bytes.byteLength) return error(416, "Requested range not satisfiable");
          return new Response(bytes.slice(start, Math.min(end + 1, bytes.byteLength)), {
            status: 206,
          });
        }
        return new Response(bytes.slice(), { status: 200 });
      }
    }
    return error(400, `the fake does not know ${req.method} ${req.path}`);
  };

  return {
    deps: {
      fetch: fetchFake as unknown as typeof fetch,
      accessToken: async (o) => {
        tokenAsks.push({ fresh: o?.fresh === true });
        return o?.fresh || generation === 1 ? token : `token-${generation - 1}`;
      },
      sleep: async () => {},
      origin,
    },
    objects,
    created,
    requests,
    tokenAsks,
    as(next) {
      caller = next;
    },
    failNext(match, status, times = 1) {
      failures.push({ match, status, left: times });
    },
    rotateToken() {
      generation += 1;
      token = `token-${generation}`;
    },
  };
}
