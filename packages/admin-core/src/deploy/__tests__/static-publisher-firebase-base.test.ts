// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a gcp-firebase Stage whose build starts from the one staging
 * serves. The build hands over what it changed and names what it removed;
 * the staging slot carries the rest over without a request per file, and
 * only the changed files' bytes reach Hosting. The Stage's Hosting version
 * names only what the Stage changed (and the three site files its config is
 * made from): it parks new bytes, nothing more. Publish live then makes the
 * full version from the live one (firebase-live-version.ts): a clone, the
 * delta to the staged build, a check of the result.
 *
 * The real publisher against Hosting and the staging bucket in memory.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeSiteHeaders,
  DEFAULT_SITE_SECURITY_POLICY,
  EMPTY_CSP_FACTS,
  SECURITY_HEADERS_BUILD_FILE,
  STATIC_FILES_MANIFEST_FILE,
  type StagedManifest,
  stagedManifestKey,
} from "@caelo-cms/shared";
import {
  type AssetReference,
  type DeployTarget,
  gzipHostingBytes,
} from "@caelo-cms/static-generator";
// Snapshot the real module so afterAll can undo the process-global
// mock.module below (issue #305 — same pattern as the promote test).
import * as realGoogleAuth from "google-auth-library";
import {
  assetReferences,
  storedMediaReference,
} from "../../__tests__/fixtures/asset-references.js";
import { FakeFirebase, type FakeVersion } from "../../__tests__/fixtures/fake-firebase-release.js";
import {
  type FakeStagingBucket,
  fakeStagingBucket,
} from "../../__tests__/fixtures/fake-staging-bucket.js";
import { setBucketWriteRateForTests, setWriteBackoffForTests } from "../provider-writes.js";
import { setStagingBucketForTests } from "../staging-slots.js";
import type { BuildUpload, PublishSummary } from "../static-publisher.js";

const realGoogleAuthExports = { ...realGoogleAuth };

mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "test-token" }) };
    }
  },
}));

afterAll(() => {
  mock.module("google-auth-library", () => realGoogleAuthExports);
});

const SITE = "test-site";
const RUN_1 = "0b7c0d6e-1111-4111-8111-111111111111";
const RUN_2 = "0b7c0d6e-2222-4222-8222-222222222222";
const RUN_3 = "0b7c0d6e-3333-4333-8333-333333333333";

const STAGING: DeployTarget = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "",
  robotsDefault: "noindex",
  isDefault: false,
};
const PRODUCTION: DeployTarget = {
  ...STAGING,
  id: "00000000-0000-0000-0000-000000000002",
  name: "production",
  env: "production",
  robotsDefault: "index",
  isDefault: true,
};

/** The files the generator writes on every build, besides the pages. */
const SITE_FILES: Record<string, string> = {
  _redirects: "# generated\n/old /p0/ 301\n",
  [STATIC_FILES_MANIFEST_FILE]: JSON.stringify({
    version: 1,
    files: [{ path: "llms.txt", contentType: "text/plain; charset=utf-8" }],
  }),
  [SECURITY_HEADERS_BUILD_FILE]: JSON.stringify(
    composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, EMPTY_CSP_FACTS),
  ),
  "robots.txt": "User-agent: *\nDisallow: /\n",
  // The generator's own record: its pages carry no environment-level noindex.
  "routing-manifest.json": JSON.stringify({ env: "staging", envNoindexInHtml: false }),
};

/** The site files every Stage's version names: its config is made from them. */
const SITE_CONFIG_FILES = ["_redirects", STATIC_FILES_MANIFEST_FILE, SECURITY_HEADERS_BUILD_FILE];

/** `n` pages, `p0/index.html` … */
function pages(n: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`p${i}/index.html`, `<p>page ${i}</p>`]),
  );
}

let fake: FakeFirebase;
let slots: FakeStagingBucket;
/** A directory that is never written: every build here is streamed. */
let buildDir: string;
let mediaRoot: string;
const realFetch = globalThis.fetch;
const ENV_KEYS = ["CAELO_FIREBASE_SITE", "CAELO_GATEWAY_SERVICE", "CAELO_GATEWAY_REGION"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  // Unpaced and quick retries: the pace and the retries have tests of their own.
  setBucketWriteRateForTests(1_000_000);
  setWriteBackoffForTests(1);
  fake = new FakeFirebase(SITE);
  slots = fakeStagingBucket();
  setStagingBucketForTests(slots.bucket);
  globalThis.fetch = fake.fetch as typeof fetch;
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.CAELO_FIREBASE_SITE = SITE;
  process.env.CAELO_GATEWAY_SERVICE = "gateway";
  process.env.CAELO_GATEWAY_REGION = "europe-west1";
  mediaRoot = await mkdtemp(join(tmpdir(), "caelo-fb-base-media-"));
  buildDir = join(mediaRoot, "never-written");
});

afterEach(async () => {
  setBucketWriteRateForTests(null);
  setWriteBackoffForTests(null);
  globalThis.fetch = realFetch;
  setStagingBucketForTests(null);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await rm(mediaRoot, { recursive: true, force: true });
});

async function publisher() {
  return (await import("../static-publisher-firebase.js")).firebaseHostingPublisher;
}

/** Open the upload of a Stage of run `runId` while staging serves `served`. */
async function open(runId: string, served: string | null): Promise<BuildUpload> {
  const firebase = await publisher();
  return firebase.openBuildUpload!({ runId, target: STAGING, servedStagingLocation: served });
}

async function publish(
  upload: BuildUpload,
  runId: string,
  served: string | null,
): Promise<PublishSummary> {
  const firebase = await publisher();
  return firebase.publishStaging({
    buildDir,
    runId,
    target: STAGING,
    upload,
    servedStagingLocation: served,
  });
}

/** A Stage that hands over every file. */
async function stageAll(
  runId: string,
  served: string | null,
  files: Record<string, string>,
  assets: readonly AssetReference[] = [],
): Promise<PublishSummary> {
  const upload = await open(runId, served);
  upload.describe(assetReferences(buildDir, { mediaRoot, assets }));
  for (const [relPath, body] of Object.entries(files)) {
    await upload.put({ relPath, body: Buffer.from(body) });
  }
  return publish(upload, runId, served);
}

/** Two Stages that hand over every file: slot a, then slot b, which staging then serves. */
async function twoStages(
  files: Record<string, string>,
  assets: readonly AssetReference[] = [],
): Promise<string> {
  const first = await stageAll(RUN_1, null, files, assets);
  const second = await stageAll(RUN_2, first.stagingLocation ?? null, files, assets);
  if (second.stagingLocation !== "_slots/b") throw new Error("the second Stage fills slot b");
  return second.stagingLocation;
}

function versionOf(summary: PublishSummary): FakeVersion {
  const version = fake.versions.get(summary.location.split("/").pop() ?? "");
  if (!version) throw new Error(`no version ${summary.location}`);
  return version;
}

function slotManifest(slot: "a" | "b"): StagedManifest {
  const body = slots.objects.get(stagedManifestKey(`_slots/${slot}`));
  if (!body) throw new Error(`slot ${slot} has no manifest`);
  return JSON.parse(body.toString()) as StagedManifest;
}

/** What Stage 3 asked of Hosting and the staging bucket, counted from `mark()`. */
function counters() {
  const at = () => ({
    uploads: fake.uploadCount,
    populates: fake.populateSizes.length,
    slotWrites: slots.writes.length,
    slotCopies: slots.copies.length,
  });
  const from = at();
  return {
    since: () => {
      const now = at();
      return {
        uploads: now.uploads - from.uploads,
        populateSizes: fake.populateSizes.slice(from.populates).sort((a, b) => a - b),
        slotWrites: slots.writes.slice(from.slotWrites),
        slotCopies: now.slotCopies - from.slotCopies,
      };
    },
  };
}

describe("firebaseHostingPublisher — a build that starts from the one staging serves (epic #1872)", () => {
  it("sends Hosting only the changed page, and its version names only that page and the site files", async () => {
    const all = { ...SITE_FILES, ...pages(30) };
    const served = await twoStages(all);
    const counted = counters();

    const upload = await open(RUN_3, served);
    expect(await upload.startFrom?.(RUN_2)).toBe(true);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    await upload.put({ relPath: "p7/index.html", body: Buffer.from("<p>page 7, edited</p>") });
    const summary = await publish(upload, RUN_3, served);

    const version = versionOf(summary);
    expect(version.status).toBe("FINALIZED");
    expect(Object.keys(version.files).sort()).toEqual(
      ["/p7/index.html", ...SITE_CONFIG_FILES.map((p) => `/${p}`)].sort(),
    );
    expect(fake.fileBody(version, "/p7/index.html")).toBe("<p>page 7, edited</p>");
    const asked = counted.since();
    // One upload. Two populateFiles calls: the page the build put, and the
    // three site files its config is made from. None per file of the site.
    expect(asked.uploads).toBe(1);
    expect(asked.populateSizes).toEqual([1, 3]);
    // The slot: the page and its manifest, no copy (it holds the rest already).
    expect(asked.slotWrites).toEqual(["_slots/a/p7/index.html", stagedManifestKey("_slots/a")]);
    expect(asked.slotCopies).toBe(0);
    expect(summary.uploadedCount).toBe(1);
    expect(summary.skippedUnchangedCount).toBe(34);
    expect(summary.stagingLocation).toBe("_slots/a");
    expect(Object.keys(slotManifest("a").files)).toHaveLength(35);
    expect(summary.phases?.map((p) => p.phase)).toContain("base-files");
  });

  it("makes the version config from the served build's site files when the build left them alone", async () => {
    const served = await twoStages({ ...SITE_FILES, ...pages(3) });
    const upload = await open(RUN_3, served);
    await upload.startFrom?.(RUN_2);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    const summary = await publish(upload, RUN_3, served);

    const config = versionOf(summary).config;
    // The redirects, the static files' types and the page headers ride the config.
    expect(config.redirects).toEqual([
      expect.objectContaining({ regex: "^/old/?$", statusCode: 301 }),
    ]);
    expect(JSON.stringify(config)).toContain("text/plain; charset=utf-8");
    const second = [...fake.versions.values()].at(-2);
    expect(config).toEqual(second?.config as typeof config);
    expect(slotManifest("a").securityHeaders).toEqual(slotManifest("b").securityHeaders);
  });

  it("a site file the build put again replaces the served build's", async () => {
    const served = await twoStages({ ...SITE_FILES, ...pages(3) });
    const upload = await open(RUN_3, served);
    await upload.startFrom?.(RUN_2);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    await upload.put({ relPath: "_redirects", body: Buffer.from("/moved /p1/ 302\n") });
    const summary = await publish(upload, RUN_3, served);
    expect(versionOf(summary).config.redirects).toEqual([
      expect.objectContaining({ regex: "^/moved/?$", statusCode: 302 }),
    ]);
  });

  it("a one-page Stage asks the same of Hosting at any site size", async () => {
    const all = { ...SITE_FILES, ...pages(2_100) };
    const served = await twoStages(all);
    const counted = counters();
    const upload = await open(RUN_3, served);
    await upload.startFrom?.(RUN_2);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    await upload.put({ relPath: "p7/index.html", body: Buffer.from("<p>page 7, edited</p>") });
    const summary = await publish(upload, RUN_3, served);

    const asked = counted.since();
    expect(asked.uploads).toBe(1);
    expect(asked.populateSizes).toEqual([1, 3]);
    expect(asked.slotWrites).toHaveLength(2);
    expect(Object.keys(versionOf(summary).files)).toHaveLength(4);
    // The slot holds the whole build: it is what staging serves and Publish live ships.
    expect(Object.keys(slotManifest("a").files)).toHaveLength(2_105);
  });

  it("uploads a site file it took over from the served slot when Hosting no longer holds it", async () => {
    const served = await twoStages({ ...SITE_FILES, ...pages(6) });
    const lost = versionOf({ location: fake.lastFinalized ?? "" } as PublishSummary).files[
      "/_redirects"
    ] as string;
    fake.blobs.delete(lost);
    const counted = counters();
    slots.reads.length = 0;

    const upload = await open(RUN_3, served);
    await upload.startFrom?.(RUN_2);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    const summary = await publish(upload, RUN_3, served);

    expect(counted.since().uploads).toBe(1);
    expect(slots.reads).toContain("_slots/b/_redirects");
    expect(fake.fileBody(versionOf(summary), "/_redirects")).toBe(SITE_FILES._redirects);
    // A page it took over is no change: the version does not name it.
    expect(versionOf(summary).files["/p3/index.html"]).toBeUndefined();
  });

  it("drops a removed page from the version and the slot, and Publish live releases the whole site", async () => {
    const served = await twoStages({ ...SITE_FILES, ...pages(5), "sitemap.xml": "<urlset/>" });
    const upload = await open(RUN_3, served);
    await upload.startFrom?.(RUN_2);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    await upload.remove?.("p1/index.html");
    const summary = await publish(upload, RUN_3, served);

    const version = versionOf(summary);
    expect(version.files["/p1/index.html"]).toBeUndefined();
    expect(Object.keys(version.files)).toHaveLength(SITE_CONFIG_FILES.length);
    expect(slotManifest("a").files["p1/index.html"]).toBeUndefined();
    expect(slots.objects.has("_slots/a/p1/index.html")).toBe(false);

    const firebase = await publisher();
    await firebase.promoteToProduction({
      sourceLocation: summary.location,
      sourceStagingLocation: summary.stagingLocation ?? null,
      sourceRunId: RUN_3,
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: "https://www.example.com",
      robotsRules: [],
    });
    const live = fake.liveVersion();
    expect(live.files["/p1/index.html"]).toBeUndefined();
    expect(fake.fileBody(live, "/p4/index.html")).toBe("<p>page 4</p>");
    expect(fake.fileBody(live, "/p0/index.html")).toBe("<p>page 0</p>");
  });

  it("names no media the served build had with the same bytes, and none it no longer references", async () => {
    const kept = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/kept.png",
      path: "_assets/kept.0123456789abcdef.png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]),
    });
    const dropped = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/dropped.png",
      path: "_assets/dropped.fedcba9876543210.png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]),
    });
    const served = await twoStages({ ...SITE_FILES, ...pages(3) }, [kept, dropped]);
    expect(slotManifest("b").assets).toEqual([dropped.path, kept.path]);
    const counted = counters();

    const upload = await open(RUN_3, served);
    expect(await upload.startFrom?.(RUN_2)).toBe(true);
    upload.describe(assetReferences(buildDir, { mediaRoot, assets: [kept] }));
    const summary = await publish(upload, RUN_3, served);

    const version = versionOf(summary);
    expect(version.files[`/${kept.path}`]).toBeUndefined();
    expect(version.files[`/${dropped.path}`]).toBeUndefined();
    expect(slotManifest("a").files[kept.path]?.hash).toBe(kept.gzipSha256);
    expect(slotManifest("a").assets).toEqual([kept.path]);
    expect(slotManifest("a").files[dropped.path]).toBeUndefined();
    expect(slots.objects.has(`_slots/a/${dropped.path}`)).toBe(false);
    // Nothing is sent again: Hosting and the slot hold the kept file.
    const asked = counted.since();
    expect(asked.uploads).toBe(0);
    expect(asked.slotWrites).toEqual([stagedManifestKey("_slots/a")]);
  });

  it("has no base for another run than the one staging serves: the build hands over every file", async () => {
    const served = await twoStages({ ...SITE_FILES, ...pages(3) });
    const upload = await open(RUN_3, served);
    expect(await upload.startFrom?.(RUN_1)).toBe(false);
    await expect(upload.remove?.("p0/index.html")).rejects.toThrow(/names no base/);
    upload.describe(assetReferences(buildDir, { mediaRoot }));
    for (const [relPath, body] of Object.entries({ ...SITE_FILES, "only/index.html": "only" })) {
      await upload.put({ relPath, body: Buffer.from(body) });
    }
    const summary = await publish(upload, RUN_3, served);
    expect(Object.keys(versionOf(summary).files)).toHaveLength(Object.keys(SITE_FILES).length + 1);
    expect(summary.phases?.map((p) => p.phase)).not.toContain("base-files");
  });

  it("a build of another target than staging has no served build to start from", async () => {
    const firebase = await publisher();
    const upload = await firebase.openBuildUpload!({
      runId: RUN_1,
      target: PRODUCTION,
      servedStagingLocation: null,
    });
    expect(await upload.startFrom?.(RUN_2)).toBe(false);
    await expect(upload.remove?.("p0/index.html")).rejects.toThrow(
      /only a Stage starts from a build/,
    );
    await upload.abort?.();
  });
});

describe("firebaseHostingPublisher — Publish live makes the full version from the live one (epic #1872)", () => {
  const SITE_BASE_URL = "https://www.example.com";

  /** A Stage that starts from `base`, puts `puts` and removes `removes`. */
  async function stageDelta(
    runId: string,
    base: string,
    served: string | null,
    puts: Record<string, string>,
    removes: readonly string[] = [],
    assets: readonly AssetReference[] = [],
  ): Promise<PublishSummary> {
    const upload = await open(runId, served);
    expect(await upload.startFrom?.(base)).toBe(true);
    upload.describe(assetReferences(buildDir, { mediaRoot, assets }));
    for (const path of removes) await upload.remove?.(path);
    for (const [relPath, body] of Object.entries(puts)) {
      await upload.put({ relPath, body: Buffer.from(body) });
    }
    return publish(upload, runId, served);
  }

  async function publishLive(staged: PublishSummary, runId: string) {
    const firebase = await publisher();
    return firebase.promoteToProduction({
      sourceLocation: staged.location,
      sourceStagingLocation: staged.stagingLocation ?? null,
      sourceRunId: runId,
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
  }

  /** Hosting's hash of each file of a build, robots.txt aside (live has its own). */
  function hashesOf(files: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(files)
        .filter(([path]) => path !== "robots.txt")
        .map(([path, body]) => [
          `/${path}`,
          createHash("sha256")
            .update(gzipHostingBytes(Buffer.from(body)))
            .digest("hex"),
        ]),
    );
  }

  /** The live version's files, robots.txt aside, which must be there. */
  function liveWithoutRobots(): Record<string, string> {
    const { "/robots.txt": robots, ...rest } = fake.liveVersion().files;
    expect(robots).toBeDefined();
    return rest;
  }

  it("after several Stages that each changed a little, Publish live serves exactly the full build", async () => {
    const site: Record<string, string> = { ...SITE_FILES, ...pages(40) };
    const first = await stageAll(RUN_1, null, site);
    // Nothing is live yet: the first version names every file.
    const firstLive = await publishLive(first, RUN_1);
    expect(fake.clones).toEqual([]);
    expect(liveWithoutRobots()).toEqual(hashesOf(site));

    // Stage 2: an edit, a removal, a new page. Stage 3: an edit and new redirects.
    const second = await stageDelta(
      RUN_2,
      RUN_1,
      first.stagingLocation ?? null,
      { "p2/index.html": "<p>page 2, edited</p>", "new/index.html": "<p>new</p>" },
      ["p1/index.html"],
    );
    const third = await stageDelta(RUN_3, RUN_2, second.stagingLocation ?? null, {
      "p3/index.html": "<p>page 3, edited</p>",
      _redirects: "/gone /p0/ 301\n",
    });
    delete site["p1/index.html"];
    Object.assign(site, {
      "p2/index.html": "<p>page 2, edited</p>",
      "new/index.html": "<p>new</p>",
      "p3/index.html": "<p>page 3, edited</p>",
      _redirects: "/gone /p0/ 301\n",
    });
    const populatesBefore = fake.populateSizes.length;
    const summary = await publishLive(third, RUN_3);

    // A copy of the live version, unfinalized (the fake refuses any filter).
    expect(fake.clones).toEqual([{ sourceVersion: firstLive.location, finalize: false }]);
    expect(liveWithoutRobots()).toEqual(hashesOf(site));
    expect(fake.liveVersion().status).toBe("FINALIZED");
    expect(fake.fileBody(fake.liveVersion(), "/p3/index.html")).toBe("<p>page 3, edited</p>");
    expect(fake.fileBody(fake.liveVersion(), "/robots.txt")).toContain("Allow: /");
    expect(fake.liveVersion().config.redirects).toEqual([
      expect.objectContaining({ regex: "^/gone/?$", statusCode: 301 }),
    ]);
    // One populateFiles: the three changed pages, the new redirects, and
    // the removed page as an empty hash. None per file of the site.
    expect(fake.populateSizes.slice(populatesBefore)).toEqual([5]);
    // Every listing in pages of 10,000.
    expect(new Set(fake.listPageSizes)).toEqual(new Set([10_000]));
    expect(summary.location).toBe(fake.live[0] as string);
    expect(summary.phases?.map((p) => p.phase)).toEqual([
      "read-staged",
      "prepare",
      "list-live",
      "clone",
      "populate-delta",
      "check",
      "finalize",
      "release",
    ]);
  });

  it("gives up a copy that is not the build and names every file instead", async () => {
    const site: Record<string, string> = { ...SITE_FILES, ...pages(20) };
    const first = await stageAll(RUN_1, null, site);
    await publishLive(first, RUN_1);
    const second = await stageDelta(RUN_2, RUN_1, first.stagingLocation ?? null, {
      "p5/index.html": "<p>page 5, edited</p>",
    });
    // Hosting cuts the copy short; the publisher's check finds it.
    fake.cloneDropsFiles = 3;
    const populatesBefore = fake.populateSizes.length;
    const summary = await publishLive(second, RUN_2);

    expect(liveWithoutRobots()).toEqual(
      hashesOf({ ...site, "p5/index.html": "<p>page 5, edited</p>" }),
    );
    // The copy is deleted; a new version named every file (robots.txt included).
    expect(fake.deletedVersions.size).toBe(1);
    expect(fake.populateSizes.slice(populatesBefore)).toEqual([1, Object.keys(site).length]);
    expect(summary.phases?.map((p) => p.phase)).toContain("populate-all");
  });

  it("uploads from the staging slot what Hosting no longer holds, pages and media alike", async () => {
    const logo = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/logo.png",
      path: "_assets/logo.0123456789abcdef.png",
      bytes: new Uint8Array(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 251)),
    });
    const site = { ...SITE_FILES, ...pages(6) };
    const first = await stageAll(RUN_1, null, site, [logo]);
    await publishLive(first, RUN_1);
    const second = await stageDelta(
      RUN_2,
      RUN_1,
      first.stagingLocation ?? null,
      { "p5/index.html": "<p>page 5, edited</p>" },
      [],
      [logo],
    );
    // Hosting lost the bytes of the changed page and of the medium.
    fake.blobs.delete(versionOf(second).files["/p5/index.html"] as string);
    fake.blobs.delete(logo.gzipSha256);
    fake.live.length = 0;
    const uploadsBefore = fake.uploadCount;
    slots.reads.length = 0;
    await publishLive(second, RUN_2);

    expect(fake.uploadCount - uploadsBefore).toBe(2);
    expect(slots.reads).toContain(`${second.stagingLocation}/p5/index.html`);
    expect(slots.reads).toContain(`${second.stagingLocation}/${logo.path}`);
    expect(fake.fileBody(fake.liveVersion(), "/p5/index.html")).toBe("<p>page 5, edited</p>");
    expect(fake.liveVersion().files[`/${logo.path}`]).toBe(logo.gzipSha256);
  });

  it("refuses a staged build its slot no longer holds: a later Stage replaced it", async () => {
    const site = { ...SITE_FILES, ...pages(3) };
    const first = await stageAll(RUN_1, null, site);
    const second = await stageDelta(RUN_2, RUN_1, first.stagingLocation ?? null, {
      "p0/index.html": "<p>x</p>",
    });
    await stageDelta(RUN_3, RUN_2, second.stagingLocation ?? null, { "p1/index.html": "<p>y</p>" });
    await expect(publishLive(first, RUN_1)).rejects.toThrow(/a later Stage replaced it/);
    expect(fake.live).toEqual([]);
  });

  it("refuses a staged run that recorded no staging slot", async () => {
    const first = await stageAll(RUN_1, null, { ...SITE_FILES, ...pages(2) });
    await expect(
      publishLive({ ...first, stagingLocation: undefined } as PublishSummary, RUN_1),
    ).rejects.toThrow(/recorded no staging slot/);
    expect(fake.live).toEqual([]);
  });

  it("retires earlier Stages' versions, never the recorded one or the live one, and tries a failed one again", async () => {
    const site = { ...SITE_FILES, ...pages(3) };
    const first = await stageAll(RUN_1, null, site);
    const live = await publishLive(first, RUN_1);
    const second = await stageDelta(RUN_2, RUN_1, first.stagingLocation ?? null, {
      "p0/index.html": "<p>x</p>",
    });
    const third = await stageDelta(RUN_3, RUN_2, second.stagingLocation ?? null, {
      "p1/index.html": "<p>y</p>",
    });
    const firebase = await publisher();
    const id = (location: string) => location.split("/").pop() as string;
    fake.failVersionDelete.add(id(second.location));
    const once = await firebase.retireStagedBuilds?.({
      keepLocation: third.location,
      locations: [second.location, first.location, live.location, third.location, "elsewhere"],
    });
    expect(once?.retired).toEqual([first.location]);
    expect(once?.failed.map((f) => f.location)).toEqual([second.location]);
    expect(fake.versions.has(id(third.location))).toBe(true);
    expect(fake.versions.has(id(live.location))).toBe(true);

    fake.failVersionDelete.clear();
    const again = await firebase.retireStagedBuilds?.({
      keepLocation: third.location,
      locations: [second.location, first.location],
    });
    expect(again).toEqual({ retired: [second.location], failed: [] });

    // Hosting keeps a deleted version's hashes: Publish live uploads nothing.
    const uploadsBefore = fake.uploadCount;
    await publishLive(third, RUN_3);
    expect(fake.uploadCount).toBe(uploadsBefore);
    expect(fake.fileBody(fake.liveVersion(), "/p0/index.html")).toBe("<p>x</p>");
  });

  it("rolls back only production: a Stage's version is not a whole build", async () => {
    const firebase = await publisher();
    const first = await stageAll(RUN_1, null, { ...SITE_FILES, ...pages(2) });
    await expect(
      firebase.rollback({
        targetBuildId: RUN_1,
        sourceBuildDir: buildDir,
        target: STAGING,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
        sourceLocation: first.location,
      }),
    ).rejects.toThrow(/staging target, and a rollback releases on the live site/);
    expect(fake.live).toEqual([]);
  });
});
