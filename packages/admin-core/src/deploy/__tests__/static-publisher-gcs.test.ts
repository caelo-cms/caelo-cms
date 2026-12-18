// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.78 — unit-tests for the GCS static publisher.
 *
 * Mocks @google-cloud/storage's Storage / Bucket / File so we can
 * assert the publisher's behaviour against a tmp build dir without
 * touching real GCS:
 *   - #1877 publishStaging saves every file into the staging slot it
 *     fills, in one request each, and only what the slot does not hold
 *   - promoteToProduction copies from the slot what differs from the live
 *     manifest via server-side .copy(), and lists no bucket
 *   - per-target robots.txt (with the Sitemap: line) + routing-manifest
 *     patches applied; a legacy staging build with env noindex baked
 *     into its HTML is refused
 *   - live objects the published build no longer contains are deleted
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeSiteHeaders,
  DEFAULT_SITE_SECURITY_POLICY,
  EMPTY_CSP_FACTS,
  GCP_PUBLIC_BASE_PATHS,
  HTML_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  SECURITY_HEADERS_BUILD_FILE,
  type StagedManifest,
} from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
// Imported for real up front so afterAll can restore the genuine module
// after the mock.module() below — bun's mock.module is process-global and
// would otherwise leak into every later test file in a multi-file run
// (issue #305). Snapshot the exports BEFORE mock.module patches the
// namespace's live bindings.
import * as realGcsStorage from "@google-cloud/storage";
import {
  assetReferences,
  storedMediaReference,
  writeAssetReferences,
} from "../../__tests__/fixtures/asset-references.js";
import {
  type MockBucket,
  makeBucket,
  makeFile,
  writesInFlight,
} from "../../__tests__/fixtures/fake-gcs-bucket.js";
import { fakeSlotClient } from "../../__tests__/fixtures/fake-slot-client.js";
import { crc32cBase64 } from "../crc32c.js";
import type { GcpUrlMap } from "../gcp-url-map-redirects.js";
import { setBucketWriteRateForTests, setWriteBackoffForTests } from "../provider-writes.js";
import {
  SLOT_PARALLEL_WRITES,
  type StagingSlotStorage,
  setStagingBucketForTests,
} from "../staging-slots.js";
import type { BuildUpload, PublishSummary, StaticPublisher } from "../static-publisher.js";
import { CACHE_POLICY_VERSION } from "../static-publisher-gcs.js";

/** The build's page headers, as the generator writes them on every build (#1454). */
const SITE_HEADERS_FILE = JSON.stringify(
  composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, EMPTY_CSP_FACTS),
);

const realGcsStorageExports = { ...realGcsStorage };

let staticBucket: MockBucket;
let stagingBucket: MockBucket;

/**
 * Epic #1872 — the staging slots' bucket and JSON API client (over a fake
 * endpoint), on whichever fake staging bucket the test holds now: the
 * slot's per-file writes and copies take the client an install runs.
 */
const stagingSlots: StagingSlotStorage = {
  get bucket() {
    return stagingBucket as unknown as realGcsStorage.Bucket;
  },
  slotClient: {
    write: (...args) => fakeSlotClient(stagingSlots.bucket, slotWrites).write(...args),
    copy: (...args) => fakeSlotClient(stagingSlots.bucket).copy(...args),
  },
};

/** The bytes each slot write was handed, by object, before its request was built. */
const handedToSlot = new Map<string, Uint8Array>();
const slotWrites = { onWrite: (name: string, bytes: Uint8Array) => handedToSlot.set(name, bytes) };

mock.module("@google-cloud/storage", () => ({
  Storage: class {
    bucket(name: string): MockBucket {
      if (name === "test-static") return staticBucket;
      if (name === "test-staging") return stagingBucket;
      throw new Error(`unknown bucket ${name}`);
    }
  },
}));

// NOTE: no mock.module("@caelo-cms/static-generator") here. The publisher
// only uses pure robots/manifest helpers from it —
// mocking the whole package used to clobber its other exports
// (resolveThemeFonts, generateSite, …) for every test file that ran after
// this one in a shared-process run (issue #305).

afterAll(() => {
  // Undo the process-global module mock so later test files see real GCS
  // exports again (proposal-gc-worker, inspect-built-page, and
  // static-publisher all import @google-cloud/storage).
  mock.module("@google-cloud/storage", () => realGcsStorageExports);
});

let buildDir: string;

/** URL-map writes the publisher made through its Compute API (#587). */
let urlMapUpdates: GcpUrlMap[];
let bucketHeaders: readonly string[];
const SITE_MAP: GcpUrlMap = {
  name: "caelo-production-url-map-x",
  fingerprint: "fp",
  hostRules: [{ hosts: ["example.com"], pathMatcher: "public" }],
  pathMatchers: [
    {
      name: "public",
      defaultService: "https://www.googleapis.com/compute/v1/projects/p/global/backendBuckets/site",
      pathRules: [{ paths: ["/api/*"], service: "gw" }],
    },
  ],
};

async function publisher() {
  const { createGcsStaticPublisher } = await import("../static-publisher-gcs.js");
  return createGcsStaticPublisher({
    computeApi: async () => ({
      listUrlMaps: async () => [urlMapUpdates.at(-1) ?? SITE_MAP],
      updateUrlMap: async (name, body) => {
        urlMapUpdates.push(body);
        return { name: `op-${name}`, status: "DONE" };
      },
      waitOperation: async (name) => ({ name, status: "DONE" }),
      getBackendBucket: async (name) => ({ name, customResponseHeaders: bucketHeaders }),
      patchBackendBucket: async (name, body) => {
        bucketHeaders = body.customResponseHeaders;
        return { name: `op-${name}`, status: "DONE" };
      },
    }),
  });
}

beforeEach(async () => {
  // Unpaced and quick retries: the pace and the retries have tests of their own.
  setBucketWriteRateForTests(1_000_000);
  setWriteBackoffForTests(1);
  staticBucket = makeBucket("test-static");
  stagingBucket = makeBucket("test-staging");
  setStagingBucketForTests(stagingSlots);
  handedToSlot.clear();
  process.env.CAELO_STATIC_BUCKET = "test-static";
  process.env.CAELO_STAGING_BUCKET = "test-staging";
  process.env.CAELO_SITE_URL = "https://example.com";
  urlMapUpdates = [];
  bucketHeaders = [];
  buildDir = await mkdtemp(join(tmpdir(), "caelo-pub-"));
  await writeFile(join(buildDir, "_redirects"), "# generated\n/old /en/about 301\n", "utf8");
  await writeFile(join(buildDir, SECURITY_HEADERS_BUILD_FILE), SITE_HEADERS_FILE, "utf8");
  await writeAssetReferences(buildDir);
  await mkdir(join(buildDir, "en", "about"), { recursive: true });
  await writeFile(join(buildDir, "en", "about", "index.html"), "<html>about</html>", "utf8");
  await writeFile(join(buildDir, "robots.txt"), "default robots", "utf8");
  await mkdir(join(buildDir, "_app", "immutable", "chunks"), { recursive: true });
  await writeFile(
    join(buildDir, "_app", "immutable", "chunks", "abc.js"),
    "console.log(1)",
    "utf8",
  );
});

afterEach(async () => {
  setStagingBucketForTests(null);
  setBucketWriteRateForTests(null);
  setWriteBackoffForTests(null);
  await rm(buildDir, { recursive: true, force: true });
  delete process.env.CAELO_STATIC_BUCKET;
  delete process.env.CAELO_STAGING_BUCKET;
  delete process.env.CAELO_SITE_URL;
});

const TARGET: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "/tmp/caelo-builds/staging",
  baseUrl: "https://example.com",
  robotsDefault: "noindex",
  isDefault: false,
};

const PROD_TARGET: DeployTarget = {
  ...TARGET,
  name: "production",
  env: "production",
  robotsDefault: "index",
  isDefault: true,
};

/** The run id a test names `label`: a staged build's manifest names its run by UUID. */
function run(label: string): string {
  const hex = Buffer.from(new Bun.CryptoHasher("sha256").update(label).digest()).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Stage the build in `buildDir` (or `upload`) into the slot `served` does not name. */
async function stage(
  pub: StaticPublisher,
  runId: string,
  served: string | null = null,
): Promise<PublishSummary> {
  return pub.publishStaging({
    buildDir,
    runId: run(runId),
    target: TARGET,
    servedStagingLocation: served,
  });
}

/** Publish live the run `staged` describes, as deploy.promote hands it over. */
async function promote(pub: StaticPublisher, runId: string, staged: PublishSummary) {
  return pub.promoteToProduction({
    sourceRunId: run(runId),
    sourceBuildDir: buildDir,
    sourceLocation: staged.location,
    fromTarget: TARGET,
    toTarget: PROD_TARGET,
    siteBaseUrl: "https://example.com",
    robotsRules: [],
  });
}

/** The manifest of slot `location` in the staging bucket. */
function slotManifest(location = "_slots/a"): StagedManifest {
  const body = stagingBucket.files.get(`${location}.manifest.json`)?.body;
  if (!body) throw new Error(`no manifest at ${location}`);
  return JSON.parse(body.toString("utf8")) as StagedManifest;
}

/** A live manifest as Publish live writes it (#1877: each file's type and CRC32C). */
function seedLiveManifest(files: Record<string, { type: string; body: string }>): void {
  const entries = Object.fromEntries(
    Object.entries(files).map(([path, f]) => [
      path,
      { type: f.type, hash: crc32cBase64(Buffer.from(f.body)) },
    ]),
  );
  staticBucket.files.set("_state/last-build-manifest.json", {
    ...makeFile(staticBucket, "_state/last-build-manifest.json"),
    body: Buffer.from(
      JSON.stringify({ buildId: "prev", files: entries, cachePolicyVersion: CACHE_POLICY_VERSION }),
    ),
  });
}

/** A live object as an earlier Publish live left it. */
function seedLive(key: string, body: string, contentType = "text/html; charset=utf-8"): void {
  staticBucket.files.set(key, {
    ...makeFile(staticBucket, key),
    body: Buffer.from(body),
    metadata: { contentType, crc32c: crc32cBase64(Buffer.from(body)) },
  });
}

/** A post-#561 staging build: promote refuses manifests without the env-independent SEO flag. */
async function writePromotableManifest(): Promise<void> {
  await writeFile(
    join(buildDir, "routing-manifest.json"),
    JSON.stringify({ env: "staging", envNoindexInHtml: false }),
    "utf8",
  );
}

describe("gcsStaticPublisher.publishStaging — into the staging slot (#1877)", () => {
  it("saves every file into the slot, one single-request upload each, no copy of its own", async () => {
    const pub = await publisher();
    const summary = await stage(pub, "run-1");
    expect(summary.provider).toBe("gcp");
    expect(summary.uploadedCount).toBe(5);
    expect(summary.skippedUnchangedCount).toBe(0);
    expect(summary.stagingLocation).toBe("_slots/a");
    expect(summary.location).toBe("gs://test-staging/_slots/a");
    expect(stagingBucket.files.get("_slots/a/en/about/index.html")?.body?.toString()).toBe(
      "<html>about</html>",
    );
    // The run keeps no prefix of its own: the slot is the staged build.
    expect([...stagingBucket.files.keys()].some((k) => k.startsWith(`${run("run-1")}/`))).toBe(
      false,
    );
    // One request per file (a JSON API multipart upload, epic #1872), typed,
    // with the CRC32C Cloud Storage checks the bytes against.
    expect(stagingBucket.requests.upload).toBe(5 + 2); // + the redirect plan and the manifest
    const fileUploads = stagingBucket.uploadOptions.filter(
      (o) => o.metadata?.crc32c && o.metadata.cacheControl === "no-store",
    );
    expect(fileUploads).toHaveLength(5);
    for (const o of fileUploads) expect(typeof o.contentType).toBe("string");
    expect(stagingBucket.files.get("_slots/a/en/about/index.html")?.metadata?.crc32c).toBe(
      crc32cBase64(Buffer.from("<html>about</html>")),
    );
    const manifest = slotManifest();
    expect(manifest.runId).toBe(run("run-1"));
    expect(manifest.files["en/about/index.html"]).toEqual({
      type: "text/html; charset=utf-8",
      hash: crc32cBase64(Buffer.from("<html>about</html>")),
    });
  });

  it("v0.2.85 — a bare-slug page is staged as text/html (the slot's manifest carries the type)", async () => {
    await rm(buildDir, { recursive: true, force: true });
    buildDir = await mkdtemp(join(tmpdir(), "caelo-pub-noext-"));
    await writeAssetReferences(buildDir);
    await writeFile(join(buildDir, "_redirects"), "# generated\n", "utf8");
    await writeFile(join(buildDir, SECURITY_HEADERS_BUILD_FILE), SITE_HEADERS_FILE, "utf8");
    await mkdir(join(buildDir, "en"), { recursive: true });
    await writeFile(join(buildDir, "en", "about"), "<html>about</html>", "utf8");
    await writeFile(
      join(buildDir, "_content-types.json"),
      JSON.stringify({ "en/about": "text/html; charset=utf-8" }),
      "utf8",
    );
    const pub = await publisher();
    await stage(pub, "run-noext");
    expect(slotManifest().files["en/about"]?.type).toBe("text/html; charset=utf-8");
  });

  it("writes only what the slot does not hold, and deletes what the build dropped without listing the slot", async () => {
    const pub = await publisher();
    // Two Stages fill both slots; the third refills slot a, two Stages later.
    await stage(pub, "run-1");
    await stage(pub, "run-2", "_slots/a");
    await writeFile(join(buildDir, "en", "about", "index.html"), "<html>about v2</html>", "utf8");
    await rm(join(buildDir, "_app"), { recursive: true });
    const uploadsBefore = stagingBucket.requests.upload;
    const listsBefore = stagingBucket.requests.list;
    const summary = await stage(pub, "run-3", "_slots/b");
    expect(summary.stagingLocation).toBe("_slots/a");
    // The changed page only (plus the run's redirect plan and the manifest).
    expect(summary.uploadedCount).toBe(1);
    expect(summary.skippedUnchangedCount).toBe(3);
    expect(stagingBucket.requests.upload - uploadsBefore).toBe(1 + 2);
    expect(stagingBucket.files.has("_slots/a/_app/immutable/chunks/abc.js")).toBe(false);
    expect(stagingBucket.requests.list - listsBefore).toBe(0);
  });

  it("#1877 keeps up to 200 writes in flight, and a put waits only for room", async () => {
    // Cloud Storage answers no write until the test lets it: the window is
    // counted, not timed.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    stagingBucket.beforeWrite = () => held;
    const pub = await publisher();
    const upload = await pub.openBuildUpload!({
      runId: run("run-many"),
      target: TARGET,
      servedStagingLocation: null,
    });
    upload.describe(assetReferences(buildDir));
    await upload.put({ relPath: "_redirects", body: Buffer.from("# generated\n") });
    await upload.put({
      relPath: SECURITY_HEADERS_BUILD_FILE,
      body: Buffer.from(SITE_HEADERS_FILE),
    });
    // Every put within the window returns while all the writes still wait.
    for (let i = 0; i < SLOT_PARALLEL_WRITES - 2; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) });
    }
    while (stagingBucket.peakWrites < SLOT_PARALLEL_WRITES) await Bun.sleep(1);
    // The next one waits for room, and no write beyond the window starts.
    let returned = false;
    const beyond = upload
      .put({ relPath: "beyond/index.html", body: Buffer.from("<p>beyond</p>") })
      .then(() => {
        returned = true;
      });
    for (let i = 0; i < 20; i += 1) await Bun.sleep(0);
    expect(returned).toBe(false);
    expect(stagingBucket.peakWrites).toBe(SLOT_PARALLEL_WRITES);
    stagingBucket.beforeWrite = null;
    release();
    await beyond;
    for (let i = SLOT_PARALLEL_WRITES; i < 2_000; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) });
    }
    await pub.publishStaging({
      buildDir,
      runId: run("run-many"),
      target: TARGET,
      upload,
      servedStagingLocation: null,
    });
    expect(stagingBucket.peakWrites).toBe(SLOT_PARALLEL_WRITES);
    // Every file once, plus the slot manifest and the redirect plan.
    expect(stagingBucket.requests.upload).toBe(
      2 + (SLOT_PARALLEL_WRITES - 2) + 1 + (2_000 - SLOT_PARALLEL_WRITES) + 2,
    );
  });
});

describe("gcsStaticPublisher — a build's page headers (#1454)", () => {
  it("Publish live puts them on the backend bucket, after the files", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-headers", await stage(pub, "run-headers"));
    expect(bucketHeaders[0]).toBe("X-Content-Type-Options: nosniff");
    expect(bucketHeaders).toContain("X-Frame-Options: SAMEORIGIN");
    expect(staticBucket.files.has(SECURITY_HEADERS_BUILD_FILE)).toBe(true);
  });
});

describe("gcsStaticPublisher.promoteToProduction — from the staging slot (#1877)", () => {
  async function writeGeneratorArtefacts(manifest: Record<string, unknown>): Promise<void> {
    await writeFile(join(buildDir, "sitemap.xml"), "<urlset></urlset>", "utf8");
    await writeFile(join(buildDir, "routing-manifest.json"), JSON.stringify(manifest), "utf8");
  }

  it("Publish live serves production robots.txt with the Sitemap line and the staged sitemap", async () => {
    await writeGeneratorArtefacts({ env: "staging", envNoindexInHtml: false });
    const pub = await publisher();
    const staged = await stage(pub, "run-seo");
    await pub.promoteToProduction({
      sourceRunId: run("run-seo"),
      sourceBuildDir: buildDir,
      sourceLocation: staged.location,
      fromTarget: TARGET,
      toTarget: PROD_TARGET,
      siteBaseUrl: "https://www.example.com/",
      robotsRules: [],
    });
    expect(staticBucket.files.get("sitemap.xml")?.body?.toString("utf8")).toBe("<urlset></urlset>");
    expect(staticBucket.files.get("robots.txt")?.body?.toString("utf8")).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://www.example.com/sitemap.xml\n",
    );
    const manifest = JSON.parse(
      staticBucket.files.get("routing-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { env?: string };
    expect(manifest.env).toBe("production");
  });

  it("refuses a legacy staging build whose pages carry staging's noindex", async () => {
    await writeGeneratorArtefacts({ env: "staging" });
    const pub = await publisher();
    await expect(promote(pub, "run-legacy", await stage(pub, "run-legacy"))).rejects.toThrow(
      "run Stage again",
    );
    expect(staticBucket.files.has("en/about/index.html")).toBe(false);
  });

  it("copies only what differs from live and lists no bucket", async () => {
    await writeGeneratorArtefacts({ env: "staging", envNoindexInHtml: false });
    const pub = await publisher();
    const first = await promote(pub, "run-a", await stage(pub, "run-a"));
    expect(first.provider).toBe("gcp");
    expect(first.location).toBe("gs://test-static/");
    expect(staticBucket.files.has("en/about/index.html")).toBe(true);
    expect(staticBucket.files.get("robots.txt")?.body?.toString("utf8")).toContain("Allow: /");
    // One page changes: Publish live copies it and the per-target files.
    await writeFile(join(buildDir, "en", "about", "index.html"), "<html>about v2</html>", "utf8");
    const staged = await stage(pub, "run-b", "_slots/a");
    const copiesBefore = staticBucket.requests.copy;
    const listsBefore = staticBucket.requests.list + stagingBucket.requests.list;
    const second = await promote(pub, "run-b", staged);
    expect(staticBucket.requests.copy - copiesBefore).toBe(1);
    expect(staticBucket.requests.list + stagingBucket.requests.list - listsBefore).toBe(0);
    expect(second.uploadedCount).toBe(1 + 2); // the page, robots.txt, the routing manifest
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about v2</html>",
    );
    const live = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { buildId: string; files: Record<string, { hash: string }> };
    expect(live.buildId).toBe(run("run-b"));
    expect(live.files["en/about/index.html"]?.hash).toBe(
      crc32cBase64(Buffer.from("<html>about v2</html>")),
    );
  });

  it("copies a static file whose bytes are unchanged but whose type changed (#1461)", async () => {
    await writePromotableManifest();
    const body = "same bytes";
    await mkdir(join(buildDir, ".well-known"), { recursive: true });
    await writeFile(join(buildDir, ".well-known", "thing"), body, "utf8");
    await writeFile(
      join(buildDir, "_content-types.json"),
      JSON.stringify({ ".well-known/thing": "application/json; charset=utf-8" }),
      "utf8",
    );
    seedLive(".well-known/thing", body, "text/plain; charset=utf-8");
    seedLiveManifest({ ".well-known/thing": { type: "text/plain; charset=utf-8", body } });
    const pub = await publisher();
    await promote(pub, "run-static", await stage(pub, "run-static"));
    const meta = staticBucket.files.get(".well-known/thing")?.metadata as { contentType?: string };
    expect(meta.contentType).toBe("application/json; charset=utf-8");
  });

  // #567 — turning the sitemap off: the build has no sitemap.xml, but the
  // previous live build's copy is still in the bucket until the prune.
  // robots.txt must follow the build, not that leftover.
  it("drops the Sitemap line and the old sitemap when the build has none", async () => {
    seedLive("sitemap.xml", "<urlset>old</urlset>", "application/xml");
    seedLiveManifest({ "sitemap.xml": { type: "application/xml", body: "<urlset>old</urlset>" } });
    await writePromotableManifest();
    const pub = await publisher();
    await pub.promoteToProduction({
      sourceRunId: run("run-nositemap"),
      sourceBuildDir: buildDir,
      sourceLocation: (await stage(pub, "run-nositemap")).location,
      fromTarget: TARGET,
      toTarget: PROD_TARGET,
      siteBaseUrl: "https://www.example.com",
      robotsRules: [],
    });
    expect(staticBucket.files.get("robots.txt")?.body?.toString("utf8")).toBe(
      "User-agent: *\nAllow: /\n",
    );
    expect(staticBucket.files.has("sitemap.xml")).toBe(false);
  });

  // PR #947 review — robots.txt advertises the sitemap; one the live
  // manifest names but that was deleted outside Caelo is copied again.
  it("copies an unchanged sitemap again when it vanished from the live bucket", async () => {
    await writeGeneratorArtefacts({ env: "staging", envNoindexInHtml: false });
    const pub = await publisher();
    await promote(pub, "run-sm1", await stage(pub, "run-sm1"));
    staticBucket.files.delete("sitemap.xml");
    await promote(pub, "run-sm2", await stage(pub, "run-sm2", "_slots/a"));
    expect(staticBucket.files.get("sitemap.xml")?.body?.toString()).toBe("<urlset></urlset>");
  });

  it("refuses a run a later Stage replaced in its slot, before copying anything", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-old");
    await stage(pub, "run-mid", "_slots/a");
    await stage(pub, "run-new", "_slots/b"); // refills slot a
    await expect(promote(pub, "run-old", staged)).rejects.toThrow(
      new RegExp(`holds build ${run("run-new")}, not ${run("run-old")}.*Stage again`),
    );
    expect(staticBucket.files.has("en/about/index.html")).toBe(false);
  });

  it("refuses a run staged by an older release (its own prefix, no slot) with the next step", async () => {
    const pub = await publisher();
    await expect(
      pub.promoteToProduction({
        sourceRunId: run("run-pre"),
        sourceBuildDir: buildDir,
        sourceLocation: `gs://test-staging/${run("run-pre")}/`,
        fromTarget: TARGET,
        toTarget: PROD_TARGET,
        siteBaseUrl: "https://example.com",
        robotsRules: [],
      }),
    ).rejects.toThrow(/recorded no staging slot.*Stage again, then Publish live/);
  });
});

describe("gcsStaticPublisher — Cache-Control per path class", () => {
  const FONT = "_assets/fonts/inter/29ede7bd4be32ab0.woff2";
  const PINNED_FONT = `_assets/fonts/pinned/${"d".repeat(64)}.0123456789ab.latin.0123456789ab.woff2`;
  const PLUGIN_JS = "_caelo/plugin/consent-manager/runtime.0123456789ab.js";
  const MEDIA = "_assets/searchviu-logo.png";
  const MEDIA_VARIANT = "_assets/hero/w800.webp";

  async function seedAssets(): Promise<void> {
    for (const rel of [FONT, PINNED_FONT, PLUGIN_JS, MEDIA, MEDIA_VARIANT]) {
      await mkdir(join(buildDir, rel, ".."), { recursive: true });
      await writeFile(join(buildDir, rel), `bytes of ${rel}`, "utf8");
    }
    await writeFile(join(buildDir, "sitemap.xml"), "<urlset/>", "utf8");
    await writePromotableManifest();
  }

  function cacheControlOf(bucket: MockBucket, key: string): string | undefined {
    return (bucket.files.get(key)?.metadata as { cacheControl?: string } | undefined)?.cacheControl;
  }

  it("content-hashed fonts + plugin bundles are immutable after promote", async () => {
    await seedAssets();
    const pub = await publisher();
    await promote(pub, "run-cc", await stage(pub, "run-cc"));
    for (const rel of [FONT, PINNED_FONT, PLUGIN_JS]) {
      expect(cacheControlOf(staticBucket, rel)).toBe(IMMUTABLE_CACHE_CONTROL);
    }
    // Pages stay short + revalidating; slug media / sitemap never immutable.
    expect(cacheControlOf(staticBucket, "en/about/index.html")).toBe(HTML_CACHE_CONTROL);
    expect(cacheControlOf(staticBucket, MEDIA)).toBe("public, max-age=3600");
    expect(cacheControlOf(staticBucket, MEDIA_VARIANT)).toBe("public, max-age=3600");
    expect(cacheControlOf(staticBucket, "sitemap.xml")).toBe("public, max-age=300");
    expect(cacheControlOf(staticBucket, "robots.txt")).toBe("public, max-age=300");
    // Staging never caches: the gateway serves the slot by its manifest.
    expect(cacheControlOf(stagingBucket, `_slots/a/${FONT}`)).toBe("no-store");
  });

  it("a theme favicon .ico ships as image/x-icon on staging AND after promote", async () => {
    const ICO = "_assets/brand-favicon.ico";
    await mkdir(join(buildDir, "_assets"), { recursive: true });
    await writeFile(join(buildDir, ICO), new Uint8Array([0, 0, 1, 0, 1, 0]));
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-ico");
    expect(slotManifest().files[ICO]?.type).toBe("image/x-icon");
    await promote(pub, "run-ico", staged);
    const meta = staticBucket.files.get(ICO)?.metadata as { contentType?: string };
    expect(meta.contentType).toBe("image/x-icon");
    // Slug-addressed media: replaceable bytes, never immutable.
    expect(cacheControlOf(staticBucket, ICO)).toBe("public, max-age=3600");
  });

  it("promote keeps a bare-slug page's staged text/html Content-Type + HTML policy", async () => {
    await rm(buildDir, { recursive: true, force: true });
    buildDir = await mkdtemp(join(tmpdir(), "caelo-pub-noext-promote-"));
    await writeAssetReferences(buildDir);
    await writeFile(join(buildDir, "_redirects"), "# generated\n", "utf8");
    await writeFile(join(buildDir, SECURITY_HEADERS_BUILD_FILE), SITE_HEADERS_FILE, "utf8");
    await mkdir(join(buildDir, "en"), { recursive: true });
    await writeFile(join(buildDir, "en", "about"), "<html>about</html>", "utf8");
    await writeFile(
      join(buildDir, "_content-types.json"),
      JSON.stringify({ "en/about": "text/html; charset=utf-8" }),
      "utf8",
    );
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-ne", await stage(pub, "run-ne"));
    const meta = staticBucket.files.get("en/about")?.metadata as {
      contentType?: string;
      cacheControl?: string;
    };
    expect(meta.contentType).toContain("text/html");
    expect(meta.cacheControl).toBe(HTML_CACHE_CONTROL);
  });

  it("a live manifest from an older cache policy is ignored so unchanged files get new metadata", async () => {
    await seedAssets();
    seedLive(FONT, `bytes of ${FONT}`, "font/woff2");
    staticBucket.files.set("_state/last-build-manifest.json", {
      ...makeFile(staticBucket, "_state/last-build-manifest.json"),
      // Policy 2 (path → CRC32C): without the bump the byte-identical font
      // would not be copied again and would keep its old metadata.
      body: Buffer.from(
        JSON.stringify({
          buildId: "prev",
          files: { [FONT]: crc32cBase64(Buffer.from(`bytes of ${FONT}`)) },
          cachePolicyVersion: 2,
        }),
      ),
    });
    const pub = await publisher();
    await promote(pub, "run-pv", await stage(pub, "run-pv"));
    expect(cacheControlOf(staticBucket, FONT)).toBe(IMMUTABLE_CACHE_CONTROL);
    // And the manifest written by promote carries the current version, so
    // the NEXT Publish live copies only what changed.
    const written = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { cachePolicyVersion?: number };
    expect(written.cachePolicyVersion).toBe(CACHE_POLICY_VERSION);
  });

  // #891 regression: GCS serves only a fixed set of metadata headers, so an
  // uploaded SVG went live with nothing stopping it from running as a
  // document on the site's origin when opened directly.
  it("an SVG is stored as a download (Content-Disposition: attachment) after promote", async () => {
    const SVG = "_assets/logo.0123456789abcdef.svg";
    const PNG = "_assets/hero.0123456789abcdef.png";
    await mkdir(join(buildDir, "_assets"), { recursive: true });
    await writeFile(join(buildDir, SVG), "<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8");
    await writeFile(join(buildDir, PNG), new Uint8Array([137, 80, 78, 71]));
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-svg", await stage(pub, "run-svg"));
    const metaOf = (key: string) =>
      staticBucket.files.get(key)?.metadata as
        | { contentType?: string; contentDisposition?: string; cacheControl?: string }
        | undefined;
    expect(metaOf(SVG)).toMatchObject({
      contentType: "image/svg+xml",
      contentDisposition: "attachment",
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    });
    // Rasters and pages stay inline.
    expect(metaOf(PNG)?.contentDisposition).toBeUndefined();
    expect(metaOf("en/about/index.html")?.contentDisposition).toBeUndefined();
  });
});

describe("gcsStaticPublisher — redirects on the load balancer (#587)", () => {
  it("Stage stores the build's plan; Publish live writes it into the URL map", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-r");
    const stored = JSON.parse(
      stagingBucket.files.get(`_redirect-plans/${run("run-r")}.json`)?.body?.toString("utf8") ??
        "{}",
    ) as { redirects: { fromPath: string; location: string }[] };
    expect(stored.redirects.map((r) => [r.fromPath, r.location])).toEqual([["/old", "/en/about/"]]);
    expect(urlMapUpdates).toEqual([]);

    await promote(pub, "run-r", staged);
    // The plan is not a site file.
    expect(staticBucket.files.has(`_redirect-plans/${run("run-r")}.json`)).toBe(false);
    expect(urlMapUpdates).toHaveLength(1);
    expect(urlMapUpdates[0]?.pathMatchers?.[0]?.pathRules).toEqual([
      { paths: ["/api/*"], service: "gw" },
      {
        paths: ["/old", "/old/"],
        urlRedirect: {
          pathRedirect: "/en/about/",
          redirectResponseCode: "MOVED_PERMANENTLY_DEFAULT",
          stripQuery: false,
        },
      },
    ]);
  });

  it("leaves out a redirect whose old path the build serves", async () => {
    await writeFile(join(buildDir, "_redirects"), "/en/about /x 301\n", "utf8");
    const pub = await publisher();
    await stage(pub, "run-s");
    const stored = JSON.parse(
      stagingBucket.files.get(`_redirect-plans/${run("run-s")}.json`)?.body?.toString("utf8") ??
        "{}",
    ) as { redirects: unknown[]; shadowedByBuild: string[] };
    expect(stored.redirects).toEqual([]);
    expect(stored.shadowedByBuild).toEqual(["/en/about"]);
  });

  it("Stage refuses a redirect set over the URL-map quota", async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `/p${i} /en/about 301`).join("\n");
    await writeFile(join(buildDir, "_redirects"), `${lines}\n`, "utf8");
    const pub = await publisher();
    await expect(stage(pub, "run-big")).rejects.toThrow(
      // Two paths per redirect (with and without the trailing slash) plus the
      // site's own routing to the gateway.
      new RegExp(`500 redirect\\(s\\) need ${1000 + GCP_PUBLIC_BASE_PATHS.length} paths`),
    );
  });

  it("Stage fails loudly on a build without _redirects", async () => {
    await rm(join(buildDir, "_redirects"));
    const pub = await publisher();
    await expect(stage(pub, "run-x")).rejects.toThrow(/has no _redirects file/);
  });

  it("Publish live refuses a run staged without a plan (older release) before copying anything", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-old");
    stagingBucket.files.delete(`_redirect-plans/${run("run-old")}.json`);
    await expect(promote(pub, "run-old", staged)).rejects.toThrow(/Run Stage again/);
    expect(staticBucket.files.has("en/about/index.html")).toBe(false);
  });
});

describe("gcsStaticPublisher — live objects the build no longer contains", () => {
  it("Publish live deletes a removed page and a page now shipped as /404.html, keeps the rest", async () => {
    // Live from the previous publish: about (unchanged), a deleted page,
    // and the page that became the 404 page, at its old path.
    const aboutBody = "<html>about</html>";
    seedLive("en/about/index.html", aboutBody);
    seedLive("en/deleted/index.html", "<html>gone</html>");
    seedLive("en/not-found/index.html", "<html>not found</html>");
    seedLiveManifest({
      "en/about/index.html": { type: "text/html; charset=utf-8", body: aboutBody },
      "en/deleted/index.html": { type: "text/html; charset=utf-8", body: "<html>gone</html>" },
      "en/not-found/index.html": {
        type: "text/html; charset=utf-8",
        body: "<html>not found</html>",
      },
    });
    await writeFile(join(buildDir, "404.html"), "<html>not found</html>", "utf8");
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-p");
    const copiesBefore = staticBucket.requests.copy;
    await promote(pub, "run-p", staged);
    expect(staticBucket.files.has("en/deleted/index.html")).toBe(false);
    expect(staticBucket.files.has("en/not-found/index.html")).toBe(false);
    expect(staticBucket.files.has("404.html")).toBe(true);
    // Unchanged from live: not copied again, and still live.
    expect(staticBucket.files.has("en/about/index.html")).toBe(true);
    // _redirects, the page headers, the bundle and 404.html.
    expect(staticBucket.requests.copy - copiesBefore).toBe(4);
    expect(staticBucket.files.has("robots.txt")).toBe(true);
    expect(staticBucket.files.has("routing-manifest.json")).toBe(true);
    const manifest = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { files: Record<string, unknown> };
    expect(Object.keys(manifest.files)).not.toContain("en/deleted/index.html");
    expect(Object.keys(manifest.files)).toContain("404.html");
  });

  it("without a live manifest (the first Publish live) the bucket is listed to prune", async () => {
    seedLive("en/deleted/index.html", "<html>gone</html>");
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-first", await stage(pub, "run-first"));
    expect(staticBucket.files.has("en/deleted/index.html")).toBe(false);
    expect(staticBucket.requests.list).toBe(1);
  });
});

describe("gcsStaticPublisher.syncRedirects — on save, no build (#1157)", () => {
  async function seedLive(files: Record<string, string>): Promise<void> {
    for (const [key, body] of Object.entries(files)) {
      await staticBucket.file(key).save(Buffer.from(body), { contentType: "text/html" });
    }
  }

  it("writes the table into the URL map against the live bucket's files", async () => {
    await seedLive({
      "index.html": "home",
      "en/about/index.html": "about",
      "_state/last-build-manifest.json": "{}",
    });
    const gcsStaticPublisher = await publisher();
    const result = await gcsStaticPublisher.syncRedirects({
      target: PROD_TARGET,
      rows: [
        { fromPath: "/old", toPath: "/en/about", statusCode: 301 },
        // The live build serves this path: the live page wins.
        { fromPath: "/en/about", toPath: "/elsewhere", statusCode: 301 },
        { fromPath: "/promo", toPath: "/not-yet-published", statusCode: 302 },
      ],
      servedRunId: "run-live",
      outputRoot: "/unused",
    });
    expect(result).toMatchObject({
      outcome: "applied",
      redirectCount: 2,
      shadowedCount: 1,
      unservedTargets: [{ fromPath: "/promo", location: "/not-yet-published/" }],
    });
    expect(urlMapUpdates).toHaveLength(1);
    const paths = urlMapUpdates[0]?.pathMatchers?.[0]?.pathRules?.map((r) => r.paths);
    expect(paths).toEqual([["/api/*"], ["/old", "/old/"], ["/promo", "/promo/"]]);

    // The same table again writes nothing.
    const again = await gcsStaticPublisher.syncRedirects({
      target: PROD_TARGET,
      rows: [
        { fromPath: "/old", toPath: "/en/about", statusCode: 301 },
        { fromPath: "/en/about", toPath: "/elsewhere", statusCode: 301 },
        { fromPath: "/promo", toPath: "/not-yet-published", statusCode: 302 },
      ],
      servedRunId: "run-live",
      outputRoot: "/unused",
    });
    expect(again.outcome).toBe("unchanged");
    expect(urlMapUpdates).toHaveLength(1);
  });

  it("staging serves no redirects on gcp; an empty live bucket fails loudly", async () => {
    const gcsStaticPublisher = await publisher();
    const staging = await gcsStaticPublisher.syncRedirects({
      target: TARGET,
      rows: [{ fromPath: "/old", toPath: "/new", statusCode: 301 }],
      servedRunId: "run-s",
      outputRoot: "/unused",
    });
    expect(staging.outcome).toBe("not-served");
    await expect(
      gcsStaticPublisher.syncRedirects({
        target: PROD_TARGET,
        rows: [{ fromPath: "/old", toPath: "/new", statusCode: 301 }],
        servedRunId: "run-live",
        outputRoot: "/unused",
      }),
    ).rejects.toThrow(/live bucket .* is empty.*Publish live first/);
    expect(urlMapUpdates).toEqual([]);
  });
});

describe("gcsStaticPublisher — plugin-data release (#1155)", () => {
  async function publishLive() {
    await writePromotableManifest();
    const gcs = await publisher();
    await promote(gcs, "run-1", await stage(gcs, "run-1"));
    return {
      gcs,
      live: {
        runId: "p1",
        buildId: run("run-1"),
        location: "gs://test-static/",
        localBuildDir: "",
      },
    };
  }

  it("overwrites only the given objects, keeps their type, and restamps the live manifest", async () => {
    const { gcs, live } = await publishLive();
    const robotsBefore = staticBucket.files.get("robots.txt")?.body?.toString("utf8");
    const read = await gcs.readLiveFiles({
      target: PROD_TARGET,
      live,
      paths: ["en/about/index.html", "nope.html"],
    });
    expect(read.get("en/about/index.html")?.toString("utf8")).toBe("<html>about</html>");
    expect(read.get("nope.html")).toBeNull();

    const listsBefore = staticBucket.requests.list;
    const summary = await gcs.publishPluginData({
      target: PROD_TARGET,
      live,
      runId: "pd-1",
      files: new Map([["en/about/index.html", Buffer.from("<html>about + comment</html>")]]),
    });
    expect(summary.destinationBuildId).toBe("pd-1");
    const page = staticBucket.files.get("en/about/index.html");
    expect(page?.body?.toString("utf8")).toBe("<html>about + comment</html>");
    expect(page?.metadata?.contentType).toBe("text/html; charset=utf-8");
    expect(staticBucket.files.get("robots.txt")?.body?.toString("utf8")).toBe(robotsBefore);
    const manifest = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { buildId?: string; files: Record<string, { hash: string }> };
    expect(manifest.buildId).toBe("pd-1");
    // #1884 — the manifest gains the new hash; the bucket is not listed.
    expect(manifest.files["en/about/index.html"]?.hash).toBe(
      crc32cBase64(Buffer.from("<html>about + comment</html>")),
    );
    expect(staticBucket.requests.list).toBe(listsBefore);
  });

  it("refuses a bucket that serves another build than the live run recorded, or a new file", async () => {
    const { gcs, live } = await publishLive();
    const files = new Map([["en/about/index.html", Buffer.from("x")]]);
    await expect(
      gcs.publishPluginData({
        target: PROD_TARGET,
        live: { ...live, buildId: "other" },
        runId: "pd-1",
        files,
      }),
    ).rejects.toThrow(/published outside Caelo/);
    await expect(
      gcs.publishPluginData({
        target: PROD_TARGET,
        live,
        runId: "pd-1",
        files: new Map([["new/index.html", Buffer.from("x")]]),
      }),
    ).rejects.toThrow(/not a file of the live build/);
  });
});

describe("gcsStaticPublisher — referenced media (#1271)", () => {
  const PATH = "_assets/logo.0123456789abcdef.png";
  const LOGO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7]);

  async function withLogo(): Promise<void> {
    const mediaRoot = await mkdtemp(join(tmpdir(), "caelo-gcs-media-"));
    const ref = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/orig.png",
      path: PATH,
      bytes: LOGO,
    });
    await writeAssetReferences(buildDir, { mediaRoot, assets: [ref] });
  }

  it("streams a referenced file the live bucket lacks into the slot, in one request", async () => {
    await withLogo();
    await writePromotableManifest();
    const gcs = await publisher();
    const staged = await stage(gcs, "run-media");
    const inSlot = stagingBucket.files.get(`_slots/a/${PATH}`);
    expect(new Uint8Array(inSlot?.body ?? [])).toEqual(LOGO);
    const streamed = stagingBucket.uploadOptions.find(
      (o) => o.contentType === "image/png" && !o.metadata?.crc32c,
    );
    // One request; streamed from the store, so the library checks its CRC32C.
    expect(streamed?.resumable).toBe(false);
    expect(streamed?.validation).toBeUndefined();
    // The slot's manifest (what Publish live keeps live) carries it, named
    // by its path; the build's description does not reach the slot.
    expect(slotManifest().files[PATH]?.hash).toBe(`name:${PATH}`);
    expect(Object.keys(slotManifest().files)).not.toContain("_caelo-asset-references.json");
    await promote(gcs, "run-media", staged);
    expect(new Uint8Array(staticBucket.files.get(PATH)?.body ?? [])).toEqual(LOGO);
    expect(
      (staticBucket.files.get(PATH)?.metadata as { cacheControl?: string })?.cacheControl,
    ).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  it("#1877 review: streams a referenced file from the store when a Publish live pruned it from live meanwhile", async () => {
    await withLogo();
    await writePromotableManifest();
    // The live manifest still names it, but the object is gone: a Publish
    // live that ran after the Stage read the manifest pruned it.
    seedLiveManifest({ [PATH]: { type: "image/png", body: Buffer.from(LOGO).toString("latin1") } });
    staticBucket.files.delete(PATH);
    const gcs = await publisher();
    await stage(gcs, "run-pruned");
    expect(new Uint8Array(stagingBucket.files.get(`_slots/a/${PATH}`)?.body ?? [])).toEqual(LOGO);
  });

  it("copies a referenced file live already has into the slot, and Publish live leaves it", async () => {
    await withLogo();
    await writePromotableManifest();
    seedLive(PATH, Buffer.from(LOGO).toString("latin1"), "image/png");
    seedLiveManifest({ [PATH]: { type: "image/png", body: Buffer.from(LOGO).toString("latin1") } });
    const gcs = await publisher();
    const staged = await stage(gcs, "run-have");
    // No byte of it passes the admin: a server-side copy from live.
    expect(stagingBucket.uploadOptions.some((o) => o.contentType === "image/png")).toBe(false);
    expect(stagingBucket.files.has(`_slots/a/${PATH}`)).toBe(true);
    const copiesBefore = staticBucket.requests.copy;
    await promote(gcs, "run-have", staged);
    // Its name is its hash: what live has is the same file.
    const copied = staticBucket.requests.copy - copiesBefore;
    expect(copied).toBe(4); // _redirects, the page headers, the page, the bundle
  });
});

describe("gcsStaticPublisher — a build streamed into the slot (#1271, #1877)", () => {
  it("saves each file as it is written and needs no file on disk", async () => {
    const dir = join(tmpdir(), `caelo-gcs-stream-never-written-${process.pid}`);
    const gcs = await publisher();
    const upload = await gcs.openBuildUpload!({
      runId: run("run-stream"),
      target: TARGET,
      servedStagingLocation: null,
    });
    upload.describe(assetReferences(dir));
    await upload.put({ relPath: "_redirects", body: Buffer.from("# generated\n") });
    await upload.put({
      relPath: SECURITY_HEADERS_BUILD_FILE,
      body: Buffer.from(SITE_HEADERS_FILE),
    });
    await upload.put({
      relPath: "en/about",
      body: Buffer.from("<html>about</html>"),
      contentType: "text/html; charset=utf-8",
    });
    const summary = await gcs.publishStaging({
      buildDir: dir,
      runId: run("run-stream"),
      target: TARGET,
      upload,
      servedStagingLocation: null,
    });
    expect(summary.uploadedCount).toBe(3);
    expect(stagingBucket.files.get("_slots/a/en/about")?.body?.toString()).toBe(
      "<html>about</html>",
    );
    expect(Object.keys(slotManifest().files).sort()).toEqual(
      ["_redirects", SECURITY_HEADERS_BUILD_FILE, "en/about"].sort(),
    );
    expect(slotManifest().files["en/about"]?.type).toContain("text/html");
    expect(existsSync(dir)).toBe(false);
  });

  it("hands the slot's write the bytes it was given, not a copy of them", async () => {
    // A copy held every streamed file twice while it was taken, and a few
    // build files grow with the site (the routing manifest, the sitemap).
    const gcs = await publisher();
    const upload = await gcs.openBuildUpload!({
      runId: run("run-bytes"),
      target: TARGET,
      servedStagingLocation: null,
    });
    // Larger than any buffer pool, so a copy would land in memory of its own.
    const bytes = Buffer.alloc(256 * 1024, '{"pageId":"p","outputPath":"p/index.html"},');
    await upload.put({ relPath: "routing-manifest.json", body: bytes });
    await upload.abort();
    // The write runs behind the put; wait for it.
    for (let i = 0; i < 100 && !stagingBucket.files.has("_slots/a/routing-manifest.json"); i++) {
      await Bun.sleep(5);
    }
    expect(stagingBucket.files.get("_slots/a/routing-manifest.json")?.body).toEqual(bytes);
    // The same memory reached the client's write (a copy would be equal
    // bytes elsewhere); its request is the only copy, built per try.
    const handed = handedToSlot.get("_slots/a/routing-manifest.json");
    expect(handed?.buffer === bytes.buffer).toBe(true);
    expect(handed?.byteOffset).toBe(bytes.byteOffset);
  });
});

describe("gcsStaticPublisher — a build that starts from the one staging serves (epic #1872)", () => {
  const LOGO_PATH = "_assets/logo.0123456789abcdef.png";
  const EVERY_FILE = [
    "_app/immutable/chunks/abc.js",
    "_redirects",
    SECURITY_HEADERS_BUILD_FILE,
    "en/about/index.html",
    "robots.txt",
  ].sort();

  /** Two Stages of the build directory, every file handed over: slot a, then slot b. */
  async function twoStages(gcs: StaticPublisher): Promise<string> {
    const first = await stage(gcs, "base-1");
    const second = await stage(gcs, "base-2", first.stagingLocation ?? null);
    if (second.stagingLocation !== "_slots/b") throw new Error("the second Stage fills slot b");
    return second.stagingLocation;
  }

  /** The third Stage's upload: it fills slot a again, one Stage behind. */
  async function thirdUpload(gcs: StaticPublisher, served: string) {
    const upload = await gcs.openBuildUpload!({
      runId: run("base-3"),
      target: TARGET,
      servedStagingLocation: served,
    });
    return upload;
  }

  const publishThird = (gcs: StaticPublisher, upload: BuildUpload, served: string) =>
    gcs.publishStaging({
      buildDir,
      runId: run("base-3"),
      target: TARGET,
      upload,
      servedStagingLocation: served,
    });

  it("takes the changed page and names every other file of the served build without a request for it", async () => {
    const gcs = await publisher();
    const served = await twoStages(gcs);
    const before = { ...stagingBucket.requests };
    const upload = await thirdUpload(gcs, served);
    expect(await upload.startFrom?.(run("base-2"))).toBe(true);
    upload.describe(assetReferences(buildDir));
    await upload.put({
      relPath: "en/about/index.html",
      body: Buffer.from("<html>about, edited</html>"),
    });
    const summary = await publishThird(gcs, upload, served);

    expect(summary.stagingLocation).toBe("_slots/a");
    expect(summary.uploadedCount).toBe(1);
    expect(summary.skippedUnchangedCount).toBe(4);
    expect(Object.keys(slotManifest("_slots/a").files).sort()).toEqual(EVERY_FILE);
    expect(slotManifest("_slots/a").runId).toBe(run("base-3"));
    expect(stagingBucket.files.get("_slots/a/en/about/index.html")?.body?.toString()).toBe(
      "<html>about, edited</html>",
    );
    expect(stagingBucket.files.get("_slots/a/robots.txt")?.body?.toString()).toBe("default robots");
    const after = stagingBucket.requests;
    // The page, the slot's manifest and the redirect plan.
    expect(after.upload - before.upload).toBe(3);
    // The two manifests, and the two site files the redirect plan and the
    // manifest's headers are made from, read from the served slot.
    expect(after.download - before.download).toBe(4);
    expect(after.copy - before.copy).toBe(0);
    expect(after.list - before.list).toBe(0);
    // The served build is untouched.
    expect(stagingBucket.files.get("_slots/b/en/about/index.html")?.body?.toString()).toBe(
      "<html>about</html>",
    );
  });

  it("makes the redirect plan and the page headers from the served build's files when the build left them alone", async () => {
    await writeFile(
      join(buildDir, "_redirects"),
      "/old /en/about 301\n/robots.txt /x 301\n",
      "utf8",
    );
    const gcs = await publisher();
    const served = await twoStages(gcs);
    const upload = await thirdUpload(gcs, served);
    await upload.startFrom?.(run("base-2"));
    upload.describe(assetReferences(buildDir));
    await publishThird(gcs, upload, served);

    const plan = JSON.parse(
      stagingBucket.files.get(`_redirect-plans/${run("base-3")}.json`)?.body?.toString("utf8") ??
        "{}",
    ) as { redirects: { fromPath: string; location: string }[]; shadowedByBuild: string[] };
    expect(plan.redirects.map((r) => [r.fromPath, r.location])).toEqual([["/old", "/en/about/"]]);
    // A file the build took over unchanged still wins over a redirect from its path.
    expect(plan.shadowedByBuild).toEqual(["/robots.txt"]);
    expect(slotManifest("_slots/a").securityHeaders).toEqual(
      slotManifest("_slots/b").securityHeaders,
    );
    expect(slotManifest("_slots/a").securityHeaders).not.toBeUndefined();
  });

  it("drops a removed file from the slot and from what Publish live ships", async () => {
    await writePromotableManifest();
    const gcs = await publisher();
    const served = await twoStages(gcs);
    const upload = await thirdUpload(gcs, served);
    await upload.startFrom?.(run("base-2"));
    upload.describe(assetReferences(buildDir));
    await upload.remove?.("_app/immutable/chunks/abc.js");
    const staged = await publishThird(gcs, upload, served);

    // The promotable build also has its routing manifest.
    expect(Object.keys(slotManifest("_slots/a").files).sort()).toEqual(
      [...EVERY_FILE, "routing-manifest.json"]
        .filter((f) => f !== "_app/immutable/chunks/abc.js")
        .sort(),
    );
    expect(stagingBucket.files.has("_slots/a/_app/immutable/chunks/abc.js")).toBe(false);
    // The slot is a whole build: Publish live ships every carried file.
    await promote(gcs, "base-3", staged);
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about</html>",
    );
    expect(staticBucket.files.has("_app/immutable/chunks/abc.js")).toBe(false);
  });

  it("carries no media over: a file the build no longer references is gone from the slot", async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), "caelo-gcs-media-"));
    const ref = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/orig.png",
      path: LOGO_PATH,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7]),
    });
    await writeAssetReferences(buildDir, { mediaRoot, assets: [ref] });
    const gcs = await publisher();
    const served = await twoStages(gcs);
    expect(slotManifest("_slots/b").assets).toEqual([LOGO_PATH]);
    expect(stagingBucket.files.has(`_slots/a/${LOGO_PATH}`)).toBe(true);

    // The third build references it still: nothing is written for it.
    const uploadsBefore = stagingBucket.requests.upload;
    const keeps = await thirdUpload(gcs, served);
    await keeps.startFrom?.(run("base-2"));
    keeps.describe(assetReferences(buildDir, { mediaRoot, assets: [ref] }));
    const third = await publishThird(gcs, keeps, served);
    expect(slotManifest("_slots/a").assets).toEqual([LOGO_PATH]);
    expect(stagingBucket.requests.upload - uploadsBefore).toBe(2); // manifest, redirect plan

    // The fourth references no media: the file goes without a removal.
    const drops = await gcs.openBuildUpload!({
      runId: run("base-4"),
      target: TARGET,
      servedStagingLocation: third.stagingLocation ?? null,
    });
    expect(await drops.startFrom?.(run("base-3"))).toBe(true);
    drops.describe(assetReferences(buildDir));
    await gcs.publishStaging({
      buildDir,
      runId: run("base-4"),
      target: TARGET,
      upload: drops,
      servedStagingLocation: third.stagingLocation ?? null,
    });
    expect(slotManifest("_slots/b").assets).toEqual([]);
    expect(Object.keys(slotManifest("_slots/b").files).sort()).toEqual(EVERY_FILE);
    expect(stagingBucket.files.has(`_slots/b/${LOGO_PATH}`)).toBe(false);
  });

  it("has no base for another run than the one staging serves: the build hands over every file", async () => {
    const gcs = await publisher();
    const served = await twoStages(gcs);
    const upload = await thirdUpload(gcs, served);
    expect(await upload.startFrom?.(run("base-1"))).toBe(false);
    await expect(upload.remove?.("robots.txt")).rejects.toThrow(/names no base/);
    upload.describe(assetReferences(buildDir));
    await upload.put({ relPath: "_redirects", body: Buffer.from("# generated\n") });
    await upload.put({
      relPath: SECURITY_HEADERS_BUILD_FILE,
      body: Buffer.from(SITE_HEADERS_FILE),
    });
    await upload.put({ relPath: "only/index.html", body: Buffer.from("<html>only</html>") });
    await publishThird(gcs, upload, served);
    expect(Object.keys(slotManifest("_slots/a").files).sort()).toEqual(
      ["_redirects", SECURITY_HEADERS_BUILD_FILE, "only/index.html"].sort(),
    );
  });
});

describe("gcsStaticPublisher — Publish live by manifest difference (#1884)", () => {
  /** `n` pages more in the build, page 0 reading `first`. */
  async function writePages(n: number, first: string): Promise<void> {
    for (let i = 0; i < n; i += 1) {
      await mkdir(join(buildDir, "p", String(i)), { recursive: true });
      await writeFile(
        join(buildDir, "p", String(i), "index.html"),
        i === 0 ? first : `<p>${i}</p>`,
      );
    }
  }

  /** Every request both buckets answered so far, summed per kind. */
  function requests(): Record<string, number> {
    const sum: Record<string, number> = {};
    for (const bucket of [staticBucket, stagingBucket]) {
      for (const [kind, n] of Object.entries(bucket.requests)) sum[kind] = (sum[kind] ?? 0) + n;
    }
    return sum;
  }

  /** The requests one Publish live of a one-page change makes on a site of `n` pages. */
  async function onePageChange(n: number): Promise<Record<string, number>> {
    staticBucket = makeBucket("test-static");
    stagingBucket = makeBucket("test-staging");
    await writePromotableManifest();
    await writePages(n, "<p>v1</p>");
    const pub = await publisher();
    await promote(pub, `run-${n}-a`, await stage(pub, `run-${n}-a`));
    await writeFile(join(buildDir, "p", "0", "index.html"), "<p>v2</p>");
    const staged = await stage(pub, `run-${n}-b`, "_slots/a");
    const before = requests();
    await promote(pub, `run-${n}-b`, staged);
    const after = requests();
    expect(staticBucket.files.get("p/0/index.html")?.body?.toString()).toBe("<p>v2</p>");
    return Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]));
  }

  it("a one-page change makes the same provider calls at 362 and 3,620 pages", async () => {
    const small = await onePageChange(362);
    await rm(join(buildDir, "p"), { recursive: true, force: true });
    const large = await onePageChange(3_620);
    expect(large).toEqual(small);
    expect(small.copy).toBe(1);
    expect(small.list).toBe(0);
  }, 60_000);

  it("a rollback after a Publish live by difference restores the earlier files; the next one copies against it", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-a", await stage(pub, "run-a"));
    const archived = await mkdtemp(join(tmpdir(), "caelo-gcs-archive-"));
    await Bun.$`cp -R ${buildDir}/. ${archived}`.quiet();
    await writeFile(join(buildDir, "en", "about", "index.html"), "<html>about v2</html>", "utf8");
    await promote(pub, "run-b", await stage(pub, "run-b", "_slots/a"));
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about v2</html>",
    );
    await pub.rollback({
      targetBuildId: run("run-a"),
      sourceBuildDir: archived,
      target: PROD_TARGET,
      siteBaseUrl: "https://example.com",
      robotsRules: [],
      sourceLocation: null,
    });
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about</html>",
    );
    const manifest = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { buildId: string; files: Record<string, { hash: string }> };
    expect(manifest.buildId).toBe(run("run-a"));
    expect(manifest.files["en/about/index.html"]?.hash).toBe(
      crc32cBase64(Buffer.from("<html>about</html>")),
    );
    // The staged build b again: its page differs from what is live now.
    await promote(pub, "run-c", await stage(pub, "run-c", "_slots/b"));
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about v2</html>",
    );
    await rm(archived, { recursive: true, force: true });
  });
});

describe("gcsStaticPublisher — a given-up Stage (#1877 review)", () => {
  it("abort waits for the slot writes in flight, and the upload takes nothing after it", async () => {
    stagingBucket.latencyMs = 40;
    const pub = await publisher();
    const upload = await pub.openBuildUpload!({
      runId: run("run-gone"),
      target: TARGET,
      servedStagingLocation: null,
    });
    for (let i = 0; i < 20; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) });
    }
    await upload.abort();
    // Every write it started has landed: none can land in the next Stage's slot.
    expect(stagingBucket.files.has("_slots/a/p19/index.html")).toBe(true);
    const written = stagingBucket.requests.upload;
    await expect(upload.put({ relPath: "late.html", body: Buffer.from("x") })).rejects.toThrow(
      /aborted/,
    );
    await Bun.sleep(60);
    expect(stagingBucket.requests.upload).toBe(written);
  });
});

describe("gcsStaticPublisher — a Publish live that stops halfway (#1877 review)", () => {
  it("leaves no live manifest, so the next one lists the bucket and prunes what it left", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-1", await stage(pub, "run-1"));
    // Build 2 adds a page; its Publish live dies after copying it.
    await mkdir(join(buildDir, "en", "added"), { recursive: true });
    await writeFile(join(buildDir, "en", "added", "index.html"), "<html>added</html>", "utf8");
    const staged = await stage(pub, "run-2", "_slots/a");
    let copies = 0;
    const added = stagingBucket.files.get("_slots/b/en/added/index.html");
    if (!added) throw new Error("the added page is not in slot b");
    const copy = added.copy;
    added.copy = async (dest, opts) => {
      await copy(dest, opts);
      copies += 1;
      throw new Error("the copy service went away");
    };
    await expect(promote(pub, "run-2", staged)).rejects.toThrow(/went away/);
    expect(copies).toBe(1);
    expect(staticBucket.files.has("en/added/index.html")).toBe(true);
    expect(staticBucket.files.has("_state/last-build-manifest.json")).toBe(false);
    // Build 3 drops the page again: the leftover goes with its Publish live.
    await rm(join(buildDir, "en", "added"), { recursive: true });
    const listsBefore = staticBucket.requests.list;
    await promote(pub, "run-3", await stage(pub, "run-3", "_slots/b"));
    expect(staticBucket.files.has("en/added/index.html")).toBe(false);
    expect(staticBucket.requests.list).toBe(listsBefore + 1);
  });
});

describe("gcsStaticPublisher — 429s, checksums and a given-up upload (#1877 review)", () => {
  it("retries slot writes and live copies Cloud Storage answers with 429 or 503", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    stagingBucket.faults.push(429, 503, 429);
    const staged = await stage(pub, "run-busy");
    expect(slotManifest().runId).toBe(run("run-busy"));
    staticBucket.faults.push(429, 429);
    await promote(pub, "run-busy", staged);
    expect(staticBucket.files.get("en/about/index.html")?.body?.toString()).toBe(
      "<html>about</html>",
    );
  });

  it("fails a Publish live whose copy does not hold the bytes the slot's manifest names, and records nothing live", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-damaged");
    // The slot object changed after the Stage recorded its CRC32C.
    const object = stagingBucket.files.get("_slots/a/en/about/index.html");
    if (!object) throw new Error("the page is not in the slot");
    object.body = Buffer.from("<html>not what was staged</html>");
    await expect(promote(pub, "run-damaged", staged)).rejects.toThrow(
      /does not hold the bytes its manifest names.*Stage again, then Publish live/,
    );
    expect(staticBucket.files.has("_state/last-build-manifest.json")).toBe(false);
  });

  it("records in the live manifest the CRC32C Cloud Storage reports for each copy", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-crc", await stage(pub, "run-crc"));
    const manifest = JSON.parse(
      staticBucket.files.get("_state/last-build-manifest.json")?.body?.toString("utf8") ?? "{}",
    ) as { files: Record<string, { hash: string }> };
    for (const [path, entry] of Object.entries(manifest.files)) {
      const body = staticBucket.files.get(path)?.body;
      if (!body) throw new Error(`${path} is in the manifest but not live`);
      expect(entry.hash).toBe(crc32cBase64(body));
    }
  });

  it("abort resolves only after every slot write, those waiting for room included", async () => {
    stagingBucket.latencyMs = 30;
    const pub = await publisher();
    const upload = await pub.openBuildUpload!({
      runId: run("run-waiting"),
      target: TARGET,
      servedStagingLocation: null,
    });
    // More files than the window, handed over at once as the intake does.
    const puts = Array.from({ length: SLOT_PARALLEL_WRITES + 40 }, (_, i) =>
      upload
        .put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) })
        .catch(() => "refused"),
    );
    await Bun.sleep(5);
    await upload.abort();
    const atAbort = stagingBucket.requests.upload;
    await Promise.all(puts);
    await Bun.sleep(80);
    expect(stagingBucket.requests.upload).toBe(atAbort);
    expect((await Promise.all(puts)).filter((r) => r === "refused").length).toBeGreaterThan(0);
  });
});

describe("gcsStaticPublisher.openBuildUpload — only a Stage writes a staging slot (#1877 review)", () => {
  it("refuses a dev or production build before it writes anything", async () => {
    const pub = await publisher();
    for (const env of ["dev", "production"] as const) {
      await expect(
        pub.openBuildUpload!({
          runId: run(`run-${env}`),
          target: { ...TARGET, name: env, env },
          servedStagingLocation: null,
        }),
      ).rejects.toThrow(/On gcp only a Stage builds: Stage, then Publish live/);
    }
    expect(stagingBucket.requests.upload + stagingBucket.requests.delete).toBe(0);
  });
});

describe("gcsStaticPublisher — a failed Publish live leaves no write behind (#1877 review)", () => {
  /**
   * Hold every write of the live bucket after the `pass` first ones, and fail
   * the one after those with a refusal that is not retried (403).
   */
  function failOneHoldTheRest(pass: number): () => void {
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    staticBucket.beforeWrite = async () => {
      calls += 1;
      if (calls <= pass) return;
      if (calls === pass + 1) {
        throw Object.assign(new Error("HTTP 403 (test)"), { code: 403 });
      }
      await held;
    };
    return () => {
      staticBucket.beforeWrite = null;
      release();
    };
  }

  /** Settles `p` into a flag the test can read without awaiting it. */
  function watch(p: Promise<unknown>): { settled: () => boolean; done: Promise<unknown> } {
    let settled = false;
    const done = p.then(
      (v) => v,
      (e: unknown) => e,
    );
    void done.finally(() => {
      settled = true;
    });
    return { settled: () => settled, done };
  }

  it("a copy that fails: Publish live rejects only once the other copies ended", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-failing");
    // The manifest's invalidation passes; the first copy fails; the rest wait.
    const release = failOneHoldTheRest(1);
    const call = watch(promote(pub, "run-failing", staged));
    while (writesInFlight(staticBucket) === 0) await Bun.sleep(1);
    for (let i = 0; i < 20; i += 1) await Bun.sleep(0);
    expect(call.settled()).toBe(false);
    release();
    expect(String(await call.done)).toContain("HTTP 403");
    expect(writesInFlight(staticBucket)).toBe(0);
  });

  it("a plugin-data write that fails: the release rejects only once the other writes ended", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    await promote(pub, "run-live", await stage(pub, "run-live"));
    const release = failOneHoldTheRest(1);
    const call = watch(
      pub.publishPluginData({
        target: PROD_TARGET,
        live: {
          runId: "p1",
          buildId: run("run-live"),
          location: "gs://test-static/",
          localBuildDir: "",
        },
        runId: "pd-failing",
        files: new Map([
          ["en/about/index.html", Buffer.from("<html>about + 1</html>")],
          ["_app/immutable/chunks/abc.js", Buffer.from("console.log(2)")],
        ]),
      }),
    );
    while (writesInFlight(staticBucket) === 0) await Bun.sleep(1);
    for (let i = 0; i < 20; i += 1) await Bun.sleep(0);
    expect(call.settled()).toBe(false);
    release();
    expect(String(await call.done)).toContain("HTTP 403");
    expect(writesInFlight(staticBucket)).toBe(0);
  });

  it("refuses a destination other than production before it writes anything", async () => {
    await writePromotableManifest();
    const pub = await publisher();
    const staged = await stage(pub, "run-to-dev");
    const writes = staticBucket.requests.upload + staticBucket.requests.copy;
    await expect(
      pub.promoteToProduction({
        sourceRunId: run("run-to-dev"),
        sourceBuildDir: buildDir,
        sourceLocation: staged.location,
        fromTarget: TARGET,
        toTarget: { ...PROD_TARGET, name: "dev", env: "dev", robotsDefault: "noindex" },
        siteBaseUrl: "https://example.com",
        robotsRules: [],
      }),
    ).rejects.toThrow(/dev target.*Publish live from staging to production/);
    expect(staticBucket.requests.upload + staticBucket.requests.copy).toBe(writes);
  });
});
