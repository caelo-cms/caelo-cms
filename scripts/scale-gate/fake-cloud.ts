#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — measurement tooling: the far end of the round
 * trips a Google Cloud install's admin makes during a Stage, for the
 * stage-time harness's cloud emulation (`stage-time.yml`, input
 * `cloud_emulation`; the admin side is
 * `packages/admin-core/src/stage/pipeline/cloud-emulation.ts`).
 *
 * It keeps nothing. Each request waits as long as the call it stands for
 * takes from Cloud Run (a Cloud Storage call to the bucket in the install's
 * region, a Firebase Hosting upload), plus its bytes at the bucket's rate,
 * and answers: a read with as many bytes as it asks for, so the admin pays
 * the transfer as it would; anything else with a small JSON body. The
 * admin still keeps its objects on its disk: this only puts the network's
 * wait and the HTTP client's work where the cloud has them.
 *
 *   bun scripts/scale-gate/fake-cloud.ts --port 4399
 *
 * The defaults are what the Stages of 0.12.38-rc.1 on gcp-firebase took
 * (2026-12-18, docs/dev/stage-pipeline.md, section 14): a small object's
 * write about 55 ms (the faces, 256 writes in 13.5 s; a chunk head 61 ms),
 * a read or a stat about 30 ms, a delete about 30 ms, 100 MB/s per stream.
 * Each can be set: `--put-ms`, `--get-ms`, `--stat-ms`, `--delete-ms`,
 * `--upload-ms` (a Hosting or staging-slot file), `--mb-per-s`.
 */

function arg(name: string, fallback: number): number {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? fallback : Number(process.argv[at + 1]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a number ≥ 0`);
  return value;
}

const port = arg("port", 4399);
const waits: Record<string, number> = {
  put: arg("put-ms", 55),
  get: arg("get-ms", 30),
  stat: arg("stat-ms", 30),
  delete: arg("delete-ms", 30),
  upload: arg("upload-ms", 60),
};
const bytesPerMs = (arg("mb-per-s", 100) * 2 ** 20) / 1000;
/** A read's bytes are sent in pieces of this size, so a large one is not held whole. */
const PIECE = 1 << 20;
const zeros = new Uint8Array(PIECE);

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  // A pack of 200 pages is about 13 MB; the limit leaves room for a large one.
  maxRequestBodySize: 512 * 2 ** 20,
  async fetch(req) {
    const url = new URL(req.url);
    const kind = url.pathname.replace(/^\/op\//, "");
    const wait = waits[kind];
    if (wait === undefined) return new Response(`no such call: ${kind}`, { status: 404 });
    const sent = req.body ? (await req.arrayBuffer()).byteLength : 0;
    const asked = Number(url.searchParams.get("bytes") ?? 0);
    const read = kind === "get" && Number.isSafeInteger(asked) && asked > 0 ? asked : 0;
    await Bun.sleep(wait + (sent + read) / bytesPerMs);
    if (read === 0) return Response.json({ ok: true, bytes: sent });
    let left = read;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (left <= 0) {
            controller.close();
            return;
          }
          const n = Math.min(left, PIECE);
          controller.enqueue(n === PIECE ? zeros : zeros.subarray(0, n));
          left -= n;
        },
      }),
      { headers: { "content-type": "application/octet-stream", "content-length": String(read) } },
    );
  },
});

console.log(
  `[fake-cloud] on 127.0.0.1:${server.port}: ${Object.entries(waits)
    .map(([k, v]) => `${k} ${v} ms`)
    .join(", ")}, ${arg("mb-per-s", 100)} MB/s`,
);
