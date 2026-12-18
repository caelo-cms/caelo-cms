// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — how a build's upload keeps up with the build, per provider.
 * Not part of the suite (no `.test.` in the name); it needs no database:
 *
 *   BENCH_PROVIDER=firebase|gcs BENCH_PAGES=3620 BENCH_COMPOSE_MS=1 \
 *   BENCH_LATENCY_MS=100 bun test ./packages/admin-core/src/__tests__/upload-stream.bench.ts
 *
 * A stub generator streams BENCH_PAGES pages of ~66 KB (varied markup and
 * copy, every page different, as after a header change; random words gzip
 * worse than a real page, so the gzip's share of the CPU reads high)
 * through the real `StreamOutput`, spending BENCH_COMPOSE_MS of CPU on each
 * page first, in chunks as generate.ts composes them. The real intake
 * (`runGenerator`) hands them to the real Firebase or GCS upload, with the
 * publisher fakes standing in for Hosting and Cloud Storage: each Hosting
 * request takes BENCH_LATENCY_MS, each bucket write half of it. It prints
 * when the last page was composed and when the upload was done (the tail),
 * the requests per kind and the most in flight, the admin's resident peak,
 * and the CPU per page the write, compress and upload cost in both processes
 * (the stub's compose excluded; the fakes' own work included).
 */

import { expect, it, mock } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeSiteHeaders,
  DEFAULT_SITE_SECURITY_POLICY,
  EMPTY_CSP_FACTS,
  type ExecutionContext,
  SECURITY_HEADERS_BUILD_FILE,
} from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
import { FakeFirebaseHosting } from "./fixtures/fake-firebase-hosting.js";
import { makeBucket } from "./fixtures/fake-gcs-bucket.js";
import { fakeSlotStorage } from "./fixtures/fake-slot-client.js";
import { fakeStagingBucket } from "./fixtures/fake-staging-bucket.js";

const PAGES = Number(process.env.BENCH_PAGES ?? 3620);
const COMPOSE_MS = Number(process.env.BENCH_COMPOSE_MS ?? 1);
const LATENCY_MS = Number(process.env.BENCH_LATENCY_MS ?? 100);
const PROVIDER = process.env.BENCH_PROVIDER === "gcs" ? "gcs" : "firebase";

const buckets = new Map<string, ReturnType<typeof makeBucket>>();
mock.module("@google-cloud/storage", () => ({
  Storage: class {
    bucket(name: string) {
      const bucket = buckets.get(name);
      if (!bucket) throw new Error(`unknown bucket ${name}`);
      return bucket;
    }
  },
}));
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "bench" }) };
    }
  },
}));

const OUTPUT = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "apps/static-generator/src/build-output.ts",
);

/** The stub generator; see the file comment. Reports its timings in its last event. */
const STUB = `
import { createInterface } from "node:readline";
const { StreamOutput, fileEventLine } = await import(${JSON.stringify(OUTPUT)});
const N = Number(process.env.STUB_PAGES);
const composeMs = Number(process.env.STUB_COMPOSE_MS);
const site = JSON.parse(process.env.STUB_SITE);
// ~66 KB of varied markup and copy (a repeated sentence would gzip to
// almost nothing and cost no CPU).
const words = "site page module build stage publish staging content menu footer header news product docs search language image media editor visitor theme layout template plugin redirect upload version slot manifest bucket hosting request window batch chunk compose write flush gateway release live draft chat agent review quality audit check link anchor title description".split(" ");
let seed = 0x2545f491;
const rnd = (n) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
let body = "";
while (body.length < 66 * 1024) {
  const n = 8 + rnd(24);
  const text = Array.from({ length: n }, () => words[rnd(words.length)]).join(" ");
  body += rnd(5) === 0
    ? '<a class="link link-' + rnd(9) + '" href="/' + words[rnd(words.length)] + "/" + rnd(5000) + '/">' + text + "</a>"
    : '<p class="copy c' + rnd(7) + '">' + text + ".</p>";
}
const base = "<!doctype html><html><head><title>p</title></head><body>" + body + "</body></html>";
const output = new StreamOutput((e) => process.stdout.write(fileEventLine(e)));
const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
let configured = false;
lines.on("line", (line) => {
  if (!configured) { configured = true; void main(); return; }
  const msg = JSON.parse(line);
  if (msg.kind === "file-ack") output.acknowledge(msg.id, msg.ok ? null : msg.message);
});
function busy(ms) { const end = performance.now() + ms; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); return x; }
async function main() {
  const t0 = performance.now();
  const cpu0 = process.cpuUsage();
  let composeUs = 0, composedAt = 0, i = 0;
  while (i < N) {
    const chunk = []; let chars = 0;
    const c0 = process.cpuUsage();
    while (i < N && chars < 8 * 1024 * 1024) {
      busy(composeMs);
      const html = base.replace("<body>", '<body data-page="' + i + '">');
      chunk.push({ relPath: "p" + i + "/index.html", content: html });
      chars += html.length; i += 1;
    }
    const c = process.cpuUsage(c0); composeUs += c.user + c.system;
    composedAt = performance.now() - t0;
    for (const f of chunk) await output.write(f);
  }
  for (const [relPath, content] of site) await output.write({ relPath, content });
  await output.flush();
  const cpu = process.cpuUsage(cpu0);
  const report = { composedAt, flushedAt: performance.now() - t0, outputCpuUs: cpu.user + cpu.system - composeUs };
  process.stdout.write(JSON.stringify({ kind: "error", message: "BENCH " + JSON.stringify(report) }) + "\\n", () => process.exit(0));
}
`;

const TARGET: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "https://example.com",
  robotsDefault: "noindex",
};
const CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "upload-stream-bench",
};

it(`#1877 upload of ${PAGES} pages, ${PROVIDER}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "caelo-upload-bench-"));
  const stub = join(dir, "stub.ts");
  await writeFile(stub, STUB);
  Object.assign(process.env, {
    CAELO_FIREBASE_SITE: "bench-site",
    CAELO_GATEWAY_SERVICE: "gateway",
    CAELO_GATEWAY_REGION: "europe-west1",
    CAELO_STATIC_BUCKET: "bench-static",
    CAELO_STAGING_BUCKET: "bench-staging",
    CAELO_SITE_URL: "https://example.com",
    STUB_PAGES: String(PAGES),
    STUB_COMPOSE_MS: String(COMPOSE_MS),
    STUB_SITE: JSON.stringify([
      ["_redirects", "# generated\n"],
      ["_static-files.json", JSON.stringify({ version: 1, files: [] })],
      [
        SECURITY_HEADERS_BUILD_FILE,
        JSON.stringify(composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, EMPTY_CSP_FACTS)),
      ],
      [
        "_caelo-asset-references.json",
        JSON.stringify({ version: 1, mediaRoot: dir, fontsCacheDir: dir, assets: [] }),
      ],
    ]),
  });
  // runGenerator hands the generator the database URLs; the stub reads none.
  process.env.ADMIN_DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
  process.env.PUBLIC_DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
  const realFetch = globalThis.fetch;
  const hosting = new FakeFirebaseHosting("bench-site", realFetch);
  hosting.latencyMs = LATENCY_MS;
  const slots = fakeStagingBucket({ keepBodies: false, latencyMs: LATENCY_MS / 2 });
  const { setStagingBucketForTests } = await import("../deploy/staging-slots.js");
  let publisher: import("../deploy/static-publisher.js").StaticPublisher;
  if (PROVIDER === "firebase") {
    globalThis.fetch = hosting.fetch as typeof fetch;
    setStagingBucketForTests(slots);
    publisher = (await import("../deploy/static-publisher-firebase.js")).firebaseHostingPublisher;
  } else {
    buckets.set("bench-static", makeBucket("bench-static", { latencyMs: LATENCY_MS / 2 }));
    const benchStaging = makeBucket("bench-staging", { latencyMs: LATENCY_MS / 2 });
    buckets.set("bench-staging", benchStaging);
    // The slots' per-file traffic takes the JSON API client, over a fake endpoint.
    setStagingBucketForTests(fakeSlotStorage(benchStaging));
    publisher = (await import("../deploy/static-publisher-gcs.js")).createGcsStaticPublisher({
      computeApi: async () => {
        throw new Error("the bench publishes nothing live");
      },
    });
  }
  const { runGenerator } = await import("../deploy/generator-subprocess.js");
  const rss: number[] = [];
  Bun.gc(true);
  const sampler = setInterval(() => rss.push(process.memoryUsage.rss()), 50);
  const runId = crypto.randomUUID();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  try {
    const upload = await publisher.openBuildUpload!({
      runId,
      target: TARGET,
      servedStagingLocation: null,
    });
    // The registry and adapter answer progress and plugin calls; the stub makes none.
    const generated = await runGenerator({} as never, {} as never, CTX, {
      cliPath: stub,
      runId,
      target: TARGET,
      repoRoot: dir,
      publishAt: new Date(0).toISOString(),
      syncCurrent: false,
      retainBuilds: 0,
      mediaDelivery: "reference",
      upload,
    });
    const message = generated.ok ? "" : generated.message;
    if (!message.startsWith("BENCH ")) throw new Error(`the stub failed: ${message}`);
    const stubReport = JSON.parse(message.slice("BENCH ".length)) as {
      composedAt: number;
      flushedAt: number;
      outputCpuUs: number;
    };
    const summary = await publisher.publishStaging({
      buildDir: dir,
      runId,
      target: TARGET,
      upload,
      servedStagingLocation: null,
    });
    const doneAt = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const staging = buckets.get("bench-staging");
    console.log(
      JSON.stringify(
        {
          provider: PROVIDER,
          pages: PAGES,
          composeMsPerPage: COMPOSE_MS,
          latencyMs: LATENCY_MS,
          lastPageComposedMs: Math.round(stubReport.composedAt),
          generatorFlushedMs: Math.round(stubReport.flushedAt),
          uploadDoneMs: Math.round(doneAt),
          tailAfterLastPageMs: Math.round(doneAt - stubReport.composedAt),
          uploaded: summary.uploadedCount,
          requests:
            PROVIDER === "firebase"
              ? {
                  populateCalls: hosting.populateSizes.length,
                  populateMaxEntries: Math.max(...hosting.populateSizes),
                  uploads: hosting.uploaded.length,
                  peakUploads: hosting.peakUploads,
                  peakPopulates: hosting.peakPopulates,
                  slotWrites: slots.writes.length,
                  slotPeakWrites: slots.peak.writes,
                }
              : { staging: staging?.requests, stagingPeakWrites: staging?.peakWrites },
          adminPeakRssMb: Math.round(Math.max(...rss) / 2 ** 20),
          adminRssGrowthMb: Math.round((Math.max(...rss) - (rss[0] ?? 0)) / 2 ** 20),
          cpuMsPerPage: {
            admin: +((cpu.user + cpu.system) / 1000 / PAGES).toFixed(3),
            generatorOutput: +(stubReport.outputCpuUs / 1000 / PAGES).toFixed(3),
          },
        },
        null,
        2,
      ),
    );
    expect(summary.uploadedCount).toBeGreaterThanOrEqual(PAGES);
  } finally {
    clearInterval(sampler);
    globalThis.fetch = realFetch;
    setStagingBucketForTests(null);
    await rm(dir, { recursive: true, force: true });
  }
}, 600_000);
