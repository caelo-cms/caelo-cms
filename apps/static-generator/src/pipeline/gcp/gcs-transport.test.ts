// SPDX-License-Identifier: MPL-2.0

/**
 * The render task's `gs` transport and entry point (gcs-transport.ts,
 * render-task.ts) against a fake Cloud Storage that answers as the render
 * job's account: it reads and lists the bucket, creates under a run's
 * `out/`, and replaces nothing.
 *
 * What a shard relies on (docs/dev/stage-pipeline.md, section 3): `null`
 * only for an object that is not there yet, a throw for everything it may
 * not do, and a second write of an output that changes nothing.
 */

import { describe, expect, it } from "bun:test";
import { transportFor } from "../transports.js";
import { type FakeGcsCaller, fakeGcs } from "./fake-gcs.js";
import { GcsError } from "./gcs-objects.js";
import { gcsTransport, PIPELINE_BUCKET_ENV_VAR } from "./gcs-transport.js";
import { renderTaskMain } from "./render-task.js";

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
    expect(caught).toBeInstanceOf(GcsError);
    expect((caught as GcsError).status).toBe(403);
    expect((caught as GcsError).message).toContain("was refused (403)");
    expect(gcs.requests).toHaveLength(1);
  });

  it("creates an output once: a second write is done and changes nothing", async () => {
    const { gcs, transport } = setup();
    const pack = url(`runs/${RUN}/out/chunks/3.pack`);
    await transport.write(pack, bytes("first attempt"));
    await transport.write(pack, bytes("second attempt"));
    expect(text(gcs.objects.get(`${BUCKET}/runs/${RUN}/out/chunks/3.pack`))).toBe("first attempt");
    expect(
      gcs.requests.every((r) => r.method !== "POST" || r.query.ifGenerationMatch === "0"),
    ).toBe(true);
  });

  it("cannot write an input or a kept object", async () => {
    const { gcs, transport } = setup();
    for (const object of [`runs/${RUN}/in/chunks/4.json`, `packs/${RUN}/4.json`]) {
      await expect(transport.write(url(object), bytes("x"))).rejects.toThrow("was refused (403)");
    }
    expect(gcs.objects.size).toBe(0);
  });

  it("takes URLs of its own bucket only", async () => {
    const { gcs, transport } = setup();
    await expect(transport.read("gs://another-bucket/runs/x/in/manifest.json")).rejects.toThrow(
      `this task works in gs://${BUCKET} only`,
    );
    await expect(transport.write("https://example.com/o", bytes("x"))).rejects.toThrow(
      "not a gs://<bucket>/<object> URL",
    );
    expect(gcs.requests).toHaveLength(0);
  });
});

describe("renderTaskMain", () => {
  it("ends with 2 when the job does not name its bucket", async () => {
    expect(await renderTaskMain([], {})).toBe(2);
  });

  it("registers the gs transport, then runs the shard's command line with its refusals", async () => {
    // A database URL in the environment: the shard refuses before it reads
    // anything, so no call leaves the process.
    const code = await renderTaskMain([], {
      [PIPELINE_BUCKET_ENV_VAR]: BUCKET,
      CAELO_SHARD_MANIFEST: url(`runs/${RUN}/in/manifest.json`),
      CLOUD_RUN_TASK_INDEX: "0",
      ADMIN_DATABASE_URL: "postgresql://admin_role@db/cms_admin",
    });
    expect(code).toBe(2);
    expect(transportFor(url("x"))).toBeDefined();
    expect(() => transportFor("s3://bucket/x")).toThrow();
  });
});
