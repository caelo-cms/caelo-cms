// SPDX-License-Identifier: MPL-2.0

/**
 * The Cloud Storage client of the pipeline's Google Cloud side
 * (gcs-objects.ts) against a fake service. The load-bearing part is how it
 * reads statuses: "not there yet" (404) is `null`, "not allowed" (401, 403)
 * throws at once and is never retried or waited out, a passing failure is
 * tried again, and a create-only write of an object that exists is done.
 */

import { describe, expect, it } from "bun:test";
import { type FakeGcsCaller, fakeCrc32c, fakeGcs } from "./fake-gcs.js";
import {
  GcsError,
  gcsMd5,
  gcsObjects,
  gsUrl,
  metadataAccessToken,
  parseGsUrl,
} from "./gcs-objects.js";

const BUCKET = "acme-caelo-production-pipeline";
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (b: Uint8Array | null) => (b === null ? null : new TextDecoder().decode(b));

/** The render job's account: reads and lists, creates under a run's out/, replaces nothing. */
const RENDER_JOB: FakeGcsCaller = {
  read: true,
  create: (object) => /^runs\/[^/]+\/out\//.test(object),
  replace: false,
};

async function thrown(p: Promise<unknown>): Promise<GcsError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GcsError) return e;
    throw e;
  }
  throw new Error("expected a GcsError");
}

describe("gcsObjects: stat", () => {
  it("answers an object's size, Cloud Storage's creation time and MD5, without its bytes", async () => {
    const at = new Date("2026-12-16T21:00:00.123Z");
    const gcs = fakeGcs({ now: () => at });
    gcs.objects.set(`${BUCKET}/runs/r/out/chunks/0.pack`, bytes("0123456789"));
    gcs.as(RENDER_JOB);
    const objects = gcsObjects(gcs.deps);
    expect(await objects.stat(BUCKET, "runs/r/out/chunks/0.pack")).toEqual({
      bytes: 10,
      createdAt: at,
      md5Hash: gcsMd5(bytes("0123456789")),
    });
    expect(gcs.requests[0]?.query).toEqual({ fields: "size,timeCreated,md5Hash" });
    expect(await objects.stat(BUCKET, "runs/r/out/chunks/1.pack")).toBeNull();
  });

  it("throws at once when the account may not read the metadata", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/o`, bytes("x"));
    gcs.as({ read: false, create: null, replace: false });
    const e = await thrown(gcsObjects(gcs.deps).stat(BUCKET, "o"));
    expect(e.status).toBe(403);
    expect(gcs.requests).toHaveLength(1);
  });

  it("refuses an answer without a size or a creation time instead of guessing one", async () => {
    for (const body of [
      { timeCreated: "2026-12-16T21:00:00Z" },
      { size: "10" },
      { size: "ten", timeCreated: "2026-12-16T21:00:00Z" },
      { size: "10", timeCreated: "not a time" },
    ]) {
      const objects = gcsObjects({
        fetch: (async () =>
          new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
        accessToken: async () => "t",
        sleep: async () => {},
      });
      const e = await thrown(objects.stat(BUCKET, "o"));
      expect(e.message).toContain("without a size and creation time");
    }
  });

  it("computes an MD5 the way Cloud Storage writes md5Hash: base64 of the digest", () => {
    // RFC 1321's test vector for "abc".
    expect(gcsMd5(bytes("abc"))).toBe(
      Buffer.from("900150983cd24fb0d6963f7d28e17f72", "hex").toString("base64"),
    );
  });
});

describe("gcsObjects: read", () => {
  it("returns the bytes, a range of them, and null for an object that is not there", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/runs/r/in/chunks/0.json`, bytes("0123456789"));
    const objects = gcsObjects(gcs.deps);
    expect(text(await objects.read(BUCKET, "runs/r/in/chunks/0.json"))).toBe("0123456789");
    expect(
      text(await objects.read(BUCKET, "runs/r/in/chunks/0.json", { start: 2, length: 3 })),
    ).toBe("234");
    expect(await objects.read(BUCKET, "runs/r/in/chunks/1.json")).toBeNull();
    // The object's name travels as one path segment.
    expect(gcs.requests[0]?.path).toBe(
      `/storage/v1/b/${BUCKET}/o/${encodeURIComponent("runs/r/in/chunks/0.json")}`,
    );
    expect(gcs.requests[1]?.range).toBe("bytes=2-4");
  });

  it("asks nothing for an empty range, and refuses a range the object does not hold", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/p`, bytes("abc"));
    const objects = gcsObjects(gcs.deps);
    expect((await objects.read(BUCKET, "p", { start: 7, length: 0 }))?.byteLength).toBe(0);
    expect(gcs.requests).toHaveLength(0);
    const e = await thrown(objects.read(BUCKET, "p", { start: 1, length: 10 }));
    expect(e.message).toContain("asked for 10 bytes from 1, got 2");
  });

  it("throws at once on a refusal: one request, the grant named, never null", async () => {
    const gcs = fakeGcs();
    gcs.as({ read: false, create: null, replace: false });
    const e = await thrown(gcsObjects(gcs.deps).read(BUCKET, "runs/r/in/chunks/0.json"));
    expect(e.status).toBe(403);
    expect(e.message).toContain(`reading gs://${BUCKET}/runs/r/in/chunks/0.json was refused (403)`);
    expect(e.message).toContain("cms-provision upgrade");
    expect(gcs.requests).toHaveLength(1);
  });

  it("answers a missing object with null for the render job's account, which may list", async () => {
    const gcs = fakeGcs();
    gcs.as(RENDER_JOB);
    expect(await gcsObjects(gcs.deps).read(BUCKET, "runs/r/in/chunks/9.json")).toBeNull();
  });
});

describe("gcsObjects: passing failures", () => {
  it("tries again on 503, 429 and a network error, then returns the answer", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/o`, bytes("ok"));
    gcs.failNext(() => true, 503);
    gcs.failNext(() => true, 429);
    gcs.failNext(() => true, "network");
    expect(text(await gcsObjects(gcs.deps).read(BUCKET, "o"))).toBe("ok");
    expect(gcs.requests).toHaveLength(4);
  });

  it("gives up after four tries and says what it was doing", async () => {
    const gcs = fakeGcs();
    gcs.failNext(() => true, 503, 10);
    const e = await thrown(gcsObjects(gcs.deps).read(BUCKET, "o"));
    expect(e.status).toBe(503);
    expect(e.message).toContain(`reading gs://${BUCKET}/o answered 503`);
    expect(gcs.requests).toHaveLength(4);

    const down = fakeGcs();
    down.failNext(() => true, "network", 10);
    const n = await thrown(gcsObjects(down.deps).write(BUCKET, "o", bytes("x")));
    expect(n.status).toBeUndefined();
    expect(n.message).toContain("did not answer after 4 tries");
  });

  it("takes a fresh token once after a 401, and reports a second 401 as a refusal", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/o`, bytes("ok"));
    gcs.rotateToken();
    expect(text(await gcsObjects(gcs.deps).read(BUCKET, "o"))).toBe("ok");
    expect(gcs.tokenAsks).toEqual([{ fresh: false }, { fresh: true }]);

    const refused = fakeGcs();
    refused.failNext(() => true, 401, 10);
    const e = await thrown(gcsObjects(refused.deps).read(BUCKET, "o"));
    expect(e.status).toBe(401);
    expect(refused.requests).toHaveLength(2);
  });
});

describe("gcsObjects: write", () => {
  it("replaces an object unless asked to create only", async () => {
    const gcs = fakeGcs();
    const objects = gcsObjects(gcs.deps);
    expect(await objects.write(BUCKET, "runs/r/in/manifest.json", bytes("one"))).toBe("written");
    expect(await objects.write(BUCKET, "runs/r/in/manifest.json", bytes("two"))).toBe("written");
    expect(text(gcs.objects.get(`${BUCKET}/runs/r/in/manifest.json`) ?? null)).toBe("two");
    expect(gcs.requests[0]?.query).toEqual({
      uploadType: "media",
      name: "runs/r/in/manifest.json",
    });
  });

  for (const existingRefusal of [412, 403] as const) {
    it(`create-only leaves an object that exists as it is (the service answers ${existingRefusal})`, async () => {
      const gcs = fakeGcs({ existingRefusal });
      gcs.as(RENDER_JOB);
      const objects = gcsObjects(gcs.deps);
      const name = "runs/r/out/chunks/3.pack";
      expect(await objects.write(BUCKET, name, bytes("first"), { createOnly: true })).toBe(
        "written",
      );
      expect(await objects.write(BUCKET, name, bytes("second"), { createOnly: true })).toBe(
        "exists",
      );
      expect(text(gcs.objects.get(`${BUCKET}/${name}`) ?? null)).toBe("first");
      expect(gcs.requests[0]?.query.ifGenerationMatch).toBe("0");
    });
  }

  it("a create the account may not make is a refusal, not 'exists'", async () => {
    const gcs = fakeGcs({ existingRefusal: 403 });
    gcs.as(RENDER_JOB);
    const e = await thrown(
      gcsObjects(gcs.deps).write(BUCKET, "runs/r/in/chunks/0.json", bytes("x"), {
        createOnly: true,
      }),
    );
    expect(e.status).toBe(403);
    expect(e.message).toContain(`writing gs://${BUCKET}/runs/r/in/chunks/0.json was refused`);
    expect(gcs.objects.size).toBe(0);
  });

  it("the render job's account cannot replace or delete, even its own output", async () => {
    const gcs = fakeGcs();
    gcs.as(RENDER_JOB);
    const objects = gcsObjects(gcs.deps);
    await objects.write(BUCKET, "runs/r/out/shards/0.json", bytes("a"), { createOnly: true });
    expect(
      (await thrown(objects.write(BUCKET, "runs/r/out/shards/0.json", bytes("b")))).status,
    ).toBe(403);
    expect((await thrown(objects.remove(BUCKET, "runs/r/out/shards/0.json"))).status).toBe(403);
    expect(text(gcs.objects.get(`${BUCKET}/runs/r/out/shards/0.json`) ?? null)).toBe("a");
  });
});

describe("gcsObjects: a write with metadata, and a server-side copy (the staging slot's files)", () => {
  const SLOT = "acme-caelo-production-staging";

  it("writes the bytes with their type and cache control in one request, which Cloud Storage checks against the CRC32C", async () => {
    const gcs = fakeGcs();
    const objects = gcsObjects(gcs.deps);
    const page = bytes("<!doctype html><p>a page</p>");
    const answer = await objects.write(SLOT, "_slots/a/about/index.html", page, {
      metadata: {
        contentType: "text/html; charset=utf-8",
        cacheControl: "no-store",
        crc32c: fakeCrc32c(page),
      },
    });
    expect(answer).toBe("written");
    expect(text(gcs.objects.get(`${SLOT}/_slots/a/about/index.html`) ?? null)).toBe(
      "<!doctype html><p>a page</p>",
    );
    expect(gcs.metadata.get(`${SLOT}/_slots/a/about/index.html`)).toEqual({
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store",
      crc32c: fakeCrc32c(page),
    });
    expect(gcs.requests.map((r) => [r.method, r.query.uploadType])).toEqual([
      ["POST", "multipart"],
    ]);
  });

  it("refuses bytes that do not match the CRC32C they were sent with", async () => {
    const gcs = fakeGcs();
    const err = await thrown(
      gcsObjects(gcs.deps).write(SLOT, "_slots/a/x.html", bytes("these bytes"), {
        metadata: { contentType: "text/html", crc32c: fakeCrc32c(bytes("other bytes")) },
      }),
    );
    expect(err.status).toBe(400);
    expect(err.message).toContain("CRC32C");
    expect(gcs.objects.size).toBe(0);
  });

  it("copies an object server-side, bytes and metadata, over what the destination holds", async () => {
    const gcs = fakeGcs();
    const objects = gcsObjects(gcs.deps);
    const page = bytes("served page");
    await objects.write(SLOT, "_slots/b/index.html", page, {
      metadata: { contentType: "text/html", cacheControl: "no-store", crc32c: fakeCrc32c(page) },
    });
    gcs.objects.set(`${SLOT}/_slots/a/index.html`, bytes("older page"));
    const copied = await objects.copy(
      { bucket: SLOT, object: "_slots/b/index.html" },
      { bucket: SLOT, object: "_slots/a/index.html" },
    );
    expect(copied.crc32c).toBe(fakeCrc32c(page));
    expect(text(gcs.objects.get(`${SLOT}/_slots/a/index.html`) ?? null)).toBe("served page");
    expect(gcs.metadata.get(`${SLOT}/_slots/a/index.html`)?.contentType).toBe("text/html");
    const rewrite = gcs.requests.at(-1);
    expect(rewrite?.path).toBe(
      `/storage/v1/b/${SLOT}/o/${encodeURIComponent("_slots/b/index.html")}/rewriteTo/b/${SLOT}/o/${encodeURIComponent("_slots/a/index.html")}`,
    );
  });

  it("says when the source of a copy is gone (404), and tries a passing failure again", async () => {
    const gcs = fakeGcs();
    const objects = gcsObjects(gcs.deps);
    const gone = await thrown(
      objects.copy(
        { bucket: SLOT, object: "_slots/b/gone.html" },
        { bucket: SLOT, object: "_slots/a/gone.html" },
      ),
    );
    expect(gone.status).toBe(404);
    gcs.objects.set(`${SLOT}/_slots/b/x.html`, bytes("x"));
    gcs.failNext((r) => r.path.includes("/rewriteTo/"), 503);
    await objects.copy(
      { bucket: SLOT, object: "_slots/b/x.html" },
      { bucket: SLOT, object: "_slots/a/x.html" },
    );
    expect(text(gcs.objects.get(`${SLOT}/_slots/a/x.html`) ?? null)).toBe("x");
  });
});

describe("gcsObjects: remove and list", () => {
  it("deletes an object and takes a missing one as done", async () => {
    const gcs = fakeGcs();
    gcs.objects.set(`${BUCKET}/a`, bytes("a"));
    const objects = gcsObjects(gcs.deps);
    await objects.remove(BUCKET, "a");
    await objects.remove(BUCKET, "a");
    expect(gcs.objects.size).toBe(0);
  });

  it("lists every name under a prefix across pages", async () => {
    const gcs = fakeGcs({ pageSize: 2 });
    for (const n of [
      "runs/r/in/a",
      "runs/r/in/b",
      "runs/r/out/c",
      "runs/s/in/a",
      "packs/r/0.json",
    ]) {
      gcs.objects.set(`${BUCKET}/${n}`, bytes(n));
    }
    gcs.objects.set("other-bucket/runs/r/in/z", bytes("z"));
    expect(await gcsObjects(gcs.deps).list(BUCKET, "runs/r/")).toEqual([
      "runs/r/in/a",
      "runs/r/in/b",
      "runs/r/out/c",
    ]);
    expect(gcs.requests).toHaveLength(2);
    expect(await gcsObjects(gcs.deps).list(BUCKET, "runs/none/")).toEqual([]);
  });
});

describe("metadataAccessToken", () => {
  function metadata(expiresIn: number) {
    const calls: string[] = [];
    let n = 0;
    const fetchFake = (async (url: string, init?: RequestInit) => {
      calls.push(`${url} ${new Headers(init?.headers).get("metadata-flavor")}`);
      n += 1;
      return new Response(JSON.stringify({ access_token: `t${n}`, expires_in: expiresIn }));
    }) as unknown as typeof fetch;
    return { calls, fetchFake };
  }

  it("asks the metadata server once and keeps the token until shortly before it runs out", async () => {
    const { calls, fetchFake } = metadata(3600);
    let now = 1_000_000;
    const token = metadataAccessToken({ fetch: fetchFake, now: () => now });
    expect(await Promise.all([token(), token(), token()])).toEqual(["t1", "t1", "t1"]);
    expect(calls).toEqual([
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token Google",
    ]);
    now += 54 * 60 * 1000;
    expect(await token()).toBe("t1");
    now += 2 * 60 * 1000;
    expect(await token()).toBe("t2");
    expect(await token({ fresh: true })).toBe("t3");
  });

  it("says when there is no metadata server or no token", async () => {
    const none = metadataAccessToken({
      fetch: (async () => {
        throw new TypeError("getaddrinfo ENOTFOUND metadata.google.internal");
      }) as unknown as typeof fetch,
    });
    expect((await thrown(none())).message).toContain(
      "does not run as a Google Cloud service account",
    );
    const empty = metadataAccessToken({
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
    });
    expect((await thrown(empty())).message).toContain("no access token");
  });
});

describe("gs:// URLs", () => {
  it("parses and builds them, and refuses anything else", () => {
    expect(parseGsUrl(`gs://${BUCKET}/runs/r/out/chunks/1.pack`)).toEqual({
      bucket: BUCKET,
      object: "runs/r/out/chunks/1.pack",
    });
    expect(gsUrl(BUCKET, "a/b")).toBe(`gs://${BUCKET}/a/b`);
    for (const bad of [
      "https://storage.googleapis.com/b/o",
      `gs://${BUCKET}`,
      `gs://${BUCKET}/`,
      "gs:///o",
    ]) {
      expect(() => parseGsUrl(bad)).toThrow(GcsError);
    }
  });
});
