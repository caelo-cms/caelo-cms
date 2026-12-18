// SPDX-License-Identifier: MPL-2.0

/**
 * The render task's `gs` transport (gcs-transport.ts) against a fake Cloud
 * Storage that answers as the render job's account: it reads and lists the
 * bucket, creates under a run's `out/`, and replaces nothing.
 *
 * What a shard relies on (docs/dev/stage-pipeline.md, section 3): `null`
 * only for an object that is not there yet, a throw for everything it may
 * not do, a second write of the same output that changes nothing, and a
 * write that fails when someone else put other bytes there first.
 */

import { describe, expect, it } from "bun:test";
import { ObjectAccessRefusedError } from "../transports.js";
import { type FakeGcsCaller, fakeGcs } from "./fake-gcs.js";
import { GcsError } from "./gcs-objects.js";
import { gcsTransport } from "./gcs-transport.js";

const BUCKET = "acme-caelo-production-pipeline";
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
const url = (object: string) => `gs://${BUCKET}/${object}`;
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (b: Uint8Array | null | undefined) =>
  b === null || b === undefined ? null : new TextDecoder().decode(b);

const RENDER_JOB: FakeGcsCaller = {
  read: true,
  create: (object) => /^runs\/[^/]+\/out\//.test(object),
  replace: false,
};

function setup() {
  const gcs = fakeGcs();
  gcs.as(RENDER_JOB);
  return { gcs, transport: gcsTransport({ bucket: BUCKET, deps: gcs.deps }) };
}

describe("gcsTransport", () => {
  it("reads an input, and answers null while the admin has not written it", async () => {
    const { gcs, transport } = setup();
    expect(await transport.read(url(`runs/${RUN}/in/chunks/3.json`))).toBeNull();
    gcs.objects.set(`${BUCKET}/runs/${RUN}/in/chunks/3.json`, bytes('{"chunk":3}'));
    expect(text(await transport.read(url(`runs/${RUN}/in/chunks/3.json`)))).toBe('{"chunk":3}');
  });

  it("throws at once when the account may not read: a shard must not wait for it", async () => {
    const { gcs, transport } = setup();
    gcs.as({ read: false, create: null, replace: false });
    let caught: unknown;
    try {
      await transport.read(url(`runs/${RUN}/in/chunks/3.json`));
    } catch (e) {
      caught = e;
    }
    // The shard's "could not start" (exit 2), with Cloud Storage's words and the step.
    expect(caught).toBeInstanceOf(ObjectAccessRefusedError);
    expect((caught as Error).message).toContain("was refused (403)");
    expect((caught as Error).message).toContain("`cms-provision upgrade` sets the grants");
    expect(gcs.requests).toHaveLength(1);
  });

  it("creates an output once: the same write tried again is done and changes nothing", async () => {
    for (const existingRefusal of [412, 403] as const) {
      const gcs = fakeGcs({ existingRefusal });
      gcs.as(RENDER_JOB);
      const transport = gcsTransport({ bucket: BUCKET, deps: gcs.deps });
      const pack = url(`runs/${RUN}/out/chunks/3.pack`);
      await transport.write(pack, bytes("the chunk's pack"));
      // The answer to the first write was lost; the shard writes again.
      await transport.write(pack, bytes("the chunk's pack"));
      expect(text(gcs.objects.get(`${BUCKET}/runs/${RUN}/out/chunks/3.pack`))).toBe(
        "the chunk's pack",
      );
      expect(
        gcs.requests.every((r) => r.method !== "POST" || r.query.ifGenerationMatch === "0"),
      ).toBe(true);
    }
  });

  it("fails a write over an object someone else put there first, and leaves that object alone", async () => {
    for (const existingRefusal of [412, 403] as const) {
      const gcs = fakeGcs({ existingRefusal });
      gcs.as(RENDER_JOB);
      const transport = gcsTransport({ bucket: BUCKET, deps: gcs.deps });
      const key = `${BUCKET}/runs/${RUN}/out/chunks/3.pack`;
      // Created ahead of the shard, by anyone holding the job's token.
      gcs.objects.set(key, bytes("planted"));
      let caught: unknown;
      try {
        await transport.write(url(`runs/${RUN}/out/chunks/3.pack`), bytes("the chunk's pack"));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(GcsError);
      expect((caught as GcsError).message).toContain(
        "is there already with other bytes (7 bytes, created",
      );
      expect((caught as GcsError).message).toContain("does not take it for its own");
      expect(text(gcs.objects.get(key))).toBe("planted");
    }
  });

  it("fails a write over an object of the same size and other bytes: the MD5 decides", async () => {
    const { gcs, transport } = setup();
    gcs.objects.set(`${BUCKET}/runs/${RUN}/out/chunks/3.pack`, bytes("AAAA"));
    await expect(
      transport.write(url(`runs/${RUN}/out/chunks/3.pack`), bytes("BBBB")),
    ).rejects.toThrow("does not take it for its own");
  });

  it("cannot write an input or a kept object", async () => {
    const { gcs, transport } = setup();
    for (const object of [`runs/${RUN}/in/chunks/4.json`, `packs/${RUN}/4.json`]) {
      await expect(transport.write(url(object), bytes("x"))).rejects.toBeInstanceOf(
        ObjectAccessRefusedError,
      );
      await expect(transport.write(url(object), bytes("x"))).rejects.toThrow("was refused (403)");
    }
    expect(gcs.objects.size).toBe(0);
  });

  it("takes URLs of its own bucket only", async () => {
    const { gcs, transport } = setup();
    await expect(transport.read("gs://another-bucket/runs/x/in/manifest.json")).rejects.toThrow(
      `this task works in gs://${BUCKET} only`,
    );
    await expect(
      transport.read("gs://another-bucket/runs/x/in/manifest.json"),
    ).rejects.toBeInstanceOf(ObjectAccessRefusedError);
    await expect(transport.write("https://example.com/o", bytes("x"))).rejects.toThrow(
      "not a gs://<bucket>/<object> URL",
    );
    expect(gcs.requests).toHaveLength(0);
  });
});
