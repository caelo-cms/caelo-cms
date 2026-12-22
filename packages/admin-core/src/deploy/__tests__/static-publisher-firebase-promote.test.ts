// SPDX-License-Identifier: MPL-2.0

/**
 * Regression: "Publish live" on gcp-firebase must not ship staging's
 * robots semantics. The live release is a copy of the staging Hosting
 * version, so everything env-level that lives in the version — the
 * robots.txt file and the version-config response headers — has to be
 * rewritten for the destination target, and staging has to stay
 * non-indexable through exactly those artefacts (its page HTML no
 * longer carries an env-level noindex meta).
 *
 * Runs the real publisher against an in-memory fake of the Firebase
 * Hosting REST surface it calls (versions, populateFiles, upload,
 * channels, releases) — no network, no credentials.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  composeSiteHeaders,
  DEFAULT_SITE_SECURITY_POLICY,
  EMPTY_CSP_FACTS,
  parseSiteHeaderSet,
  SECURITY_HEADERS_BUILD_FILE,
} from "@caelo-cms/shared";
import type { DeployTarget } from "@caelo-cms/static-generator";
// Snapshot the real module so afterAll can undo the process-global
// mock.module below (issue #305 — same pattern as the GCS test).
import * as realGoogleAuth from "google-auth-library";
import {
  assetReferences,
  storedMediaReference,
  writeAssetReferences,
} from "../../__tests__/fixtures/asset-references.js";
import {
  FakeFirebase,
  type HeaderEntry,
  type VersionConfig,
} from "../../__tests__/fixtures/fake-firebase-release.js";
import {
  type FakeStagingBucket,
  fakeStagingBucket,
} from "../../__tests__/fixtures/fake-staging-bucket.js";
import {
  SECURITY_HEADER_ENTRIES,
  VERSION_CONFIG_HEADERS,
  withCurrentFixedHeaders,
} from "../firebase-version-headers.js";
import { setBucketWriteRateForTests, setWriteBackoffForTests } from "../provider-writes.js";
import { setStagingBucketForTests } from "../staging-slots.js";

/** The build's page headers, as the generator writes them on every build (#1454). */
const SITE_HEADERS_FILE = JSON.stringify(
  composeSiteHeaders(DEFAULT_SITE_SECURITY_POLICY, EMPTY_CSP_FACTS),
);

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
const SITE_BASE_URL = "https://www.example.com";
const _DAY_MS = 24 * 60 * 60 * 1000;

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

const PAGE_HTML = "<html><head><title>About</title></head><body>about</body></html>";

let fake: FakeFirebase;
let buildDir: string;
let slots: FakeStagingBucket;
const realFetch = globalThis.fetch;
const ENV_KEYS = ["CAELO_FIREBASE_SITE", "CAELO_GATEWAY_SERVICE", "CAELO_GATEWAY_REGION"] as const;
const savedEnv: Record<string, string | undefined> = {};

/** Header entries in a fixed order, for configs whose order carries no meaning. */
function unordered(entries: readonly unknown[] | undefined): string[] {
  return (entries ?? []).map((e) => JSON.stringify(e)).sort();
}

function robotsHeaders(config: VersionConfig): HeaderEntry[] {
  return (config.headers ?? []).filter((e) =>
    Object.keys(e.headers).some((k) => k.toLowerCase() === "x-robots-tag"),
  );
}

beforeEach(async () => {
  // Unpaced and quick retries: the pace and the retries have tests of their own.
  setBucketWriteRateForTests(1_000_000);
  setWriteBackoffForTests(1);
  fake = new FakeFirebase(SITE);
  // #1330 — a Stage mirrors its build into the private staging bucket.
  slots = fakeStagingBucket();
  setStagingBucketForTests(slots.bucket);
  globalThis.fetch = fake.fetch as typeof fetch;
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.CAELO_FIREBASE_SITE = SITE;
  process.env.CAELO_GATEWAY_SERVICE = "gateway";
  process.env.CAELO_GATEWAY_REGION = "europe-west1";
  // A staging build as the generator writes it: env-independent page
  // HTML + sitemap, staging robots.txt, manifest with the promote flag.
  buildDir = await mkdtemp(join(tmpdir(), "caelo-fb-"));
  await mkdir(join(buildDir, "about"), { recursive: true });
  await writeFile(join(buildDir, "about", "index.html"), PAGE_HTML, "utf8");
  await writeFile(join(buildDir, "index.html"), PAGE_HTML, "utf8");
  await writeFile(join(buildDir, "sitemap.xml"), "<urlset></urlset>", "utf8");
  await writeFile(join(buildDir, "robots.txt"), "User-agent: *\nDisallow: /\n", "utf8");
  await writeFile(join(buildDir, "_redirects"), "# generated\n/de / 301\n", "utf8");
  await writeFile(
    join(buildDir, "_static-files.json"),
    JSON.stringify({ version: 1, files: [] }),
    "utf8",
  );
  await writeFile(join(buildDir, SECURITY_HEADERS_BUILD_FILE), SITE_HEADERS_FILE, "utf8");
  await writeAssetReferences(buildDir);
  await writeFile(
    join(buildDir, "routing-manifest.json"),
    JSON.stringify({ env: "staging", envNoindexInHtml: false }),
    "utf8",
  );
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
  await rm(buildDir, { recursive: true, force: true });
});

describe("firebaseHostingPublisher — env-level robots per target", () => {
  it("staging versions send X-Robots-Tag: noindex; production versions do not", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-a",
      target: STAGING,
      servedStagingLocation: null,
    });
    const staged = fake.versions.get("v1");
    const { siteHeaderEntry } = await import("../static-publisher-firebase.js");
    // #555's cache entries, the page headers (#1454) and the staging-only
    // robots entry, nothing else.
    expect(staged!.config.headers).toEqual([
      ...VERSION_CONFIG_HEADERS,
      siteHeaderEntry(parseSiteHeaderSet(SITE_HEADERS_FILE)),
      { glob: "**", headers: { "X-Robots-Tag": "noindex" } },
    ]);

    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-b",
      target: PRODUCTION,
      servedStagingLocation: null,
    });
    const direct = [...fake.versions.values()].at(-1);
    expect(direct!.config.headers).toEqual([
      ...VERSION_CONFIG_HEADERS,
      siteHeaderEntry(parseSiteHeaderSet(SITE_HEADERS_FILE)),
    ]);
  });

  it("#1877 review: refuses a destination other than production; nothing is released", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-to-dev",
      target: STAGING,
      servedStagingLocation: null,
    });
    const versionsBefore = fake.versions.size;
    await expect(
      firebaseHostingPublisher.promoteToProduction({
        sourceLocation: fake.lastFinalized,
        sourceRunId: "run-to-dev",
        sourceBuildDir: buildDir,
        fromTarget: STAGING,
        toTarget: { ...PRODUCTION, name: "dev", env: "dev", robotsDefault: "noindex" },
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
      }),
    ).rejects.toThrow(/dev target.*Publish live from staging to production/);
    expect(fake.live).toEqual([]);
    expect(fake.versions.size).toBe(versionsBefore);
  });

  it("Publish live drops the noindex header, keeps content, and serves production robots + sitemap", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-1",
      target: STAGING,
      servedStagingLocation: null,
    });
    const staged = fake.versions.get("v1")!;

    const summary = await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "run-1",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    const live = fake.liveVersion();
    expect(summary.location).toBe(fake.live[0]!);
    expect(live.status).toBe("FINALIZED");

    // No staging noindex header reaches the live release; the rest of
    // the config (gateway rewrite, cache headers) carries over.
    expect(robotsHeaders(live.config)).toEqual([]);
    expect(live.config.rewrites).toEqual(staged.config.rewrites);
    // The redirects table ships as Hosting redirect rules and survives
    // the promote (gcp-firebase serves no `_redirects` file).
    expect(staged.config.redirects).toEqual([{ regex: "^/de/?$", location: "/", statusCode: 301 }]);
    expect(live.config.redirects).toEqual(staged.config.redirects);
    // #555 — the live release keeps exactly the immutable (content-hashed)
    // and short-cache (pages, robots, sitemap) entries.
    const { siteHeaderEntry } = await import("../static-publisher-firebase.js");
    // Promote moves the security entries last; the patterns are disjoint, so
    // the order does not matter to Hosting.
    expect(unordered(live.config.headers)).toEqual(
      unordered([
        ...VERSION_CONFIG_HEADERS,
        siteHeaderEntry(parseSiteHeaderSet(SITE_HEADERS_FILE)),
      ]),
    );

    // What staging shows is what production gets: every file but
    // robots.txt is the very same content hash.
    for (const [path, hash] of Object.entries(staged.files)) {
      if (path === "/robots.txt") continue;
      expect(live.files[path]).toBe(hash);
    }
    expect(fake.fileBody(live, "/about/index.html")).not.toContain('name="robots"');
    expect(live.files["/sitemap.xml"]).toBeDefined();
    expect(fake.fileBody(live, "/robots.txt")).toBe(
      `User-agent: *\nAllow: /\n\nSitemap: ${SITE_BASE_URL}/sitemap.xml\n`,
    );
    // Staging itself is untouched — still Disallow + noindex header.
    expect(fake.fileBody(staged, "/robots.txt")).toContain("Disallow: /");
    expect(robotsHeaders(staged.config).length).toBe(1);
  });

  it("refuses to promote a legacy staging version (env noindex baked into its HTML)", async () => {
    // Pre-fix staging versions carried no robots header in their config
    // — their pages carried `<meta name="robots" content="noindex">`.
    fake.seedVersion("runid-legacy", { headers: [] }, { "/index.html": "abc" });
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.promoteToProduction({
        sourceLocation: fake.lastFinalized,
        sourceRunId: "legacy",
        sourceBuildDir: buildDir,
        fromTarget: STAGING,
        toTarget: PRODUCTION,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
      }),
    ).rejects.toThrow("run Stage again");
    expect(fake.live).toEqual([]);
  });

  it("rollback to a promoted build re-derives the production release instead of re-releasing staging", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const staged = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-2",
      target: STAGING,
      servedStagingLocation: null,
    });
    await firebaseHostingPublisher.rollback({
      targetBuildId: "run-2",
      sourceBuildDir: buildDir,
      target: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
      sourceLocation: staged.location,
    });
    const live = fake.liveVersion();
    expect(robotsHeaders(live.config)).toEqual([]);
    const { siteHeaderEntry } = await import("../static-publisher-firebase.js");
    // Promote moves the security entries last; the patterns are disjoint, so
    // the order does not matter to Hosting.
    expect(unordered(live.config.headers)).toEqual(
      unordered([
        ...VERSION_CONFIG_HEADERS,
        siteHeaderEntry(parseSiteHeaderSet(SITE_HEADERS_FILE)),
      ]),
    );
    expect(fake.fileBody(live, "/robots.txt")).toContain("Allow: /");
    expect(fake.fileBody(live, "/robots.txt")).toContain("Sitemap:");
  });
});

describe("firebaseHostingPublisher — staging behind the staging gateway (#1330, #1331)", () => {
  it("rollback without a recorded Hosting version fails loudly", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.rollback({
        targetBuildId: "run-x",
        sourceBuildDir: buildDir,
        target: PRODUCTION,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
        sourceLocation: null,
      }),
    ).rejects.toThrow("no recorded Hosting version");
    expect(fake.live).toEqual([]);
  });

  it("a Stage finalizes its version, releases it nowhere and creates no preview channel", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const staged = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-s",
      target: STAGING,
      servedStagingLocation: null,
    });
    expect(fake.versions.get("v1")?.status).toBe("FINALIZED");
    expect(staged.location).toBe(fake.versionName("v1"));
    expect(fake.channels.size).toBe(0);
    expect(fake.live).toEqual([]);
  });

  it("a Stage mirrors the whole build into the slot staging does not serve", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const first = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "0b7c0d6e-1111-4111-8111-111111111111",
      target: STAGING,
      servedStagingLocation: null,
    });
    expect(first.stagingLocation).toBe("_slots/a");
    expect(slots.objects.get("_slots/a/about/index.html")?.toString()).toBe(PAGE_HTML);
    const manifest = JSON.parse(slots.objects.get("_slots/a.manifest.json")?.toString() ?? "{}");
    expect(manifest.runId).toBe("0b7c0d6e-1111-4111-8111-111111111111");
    expect(Object.keys(manifest.files)).toContain("sitemap.xml");
    // The next Stage fills b and writes only what changed against b.
    slots.writes.length = 0;
    const second = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "0b7c0d6e-2222-4222-8222-222222222222",
      target: STAGING,
      servedStagingLocation: "_slots/a",
    });
    expect(second.stagingLocation).toBe("_slots/b");
    expect(slots.writes.every((w) => w.startsWith("_slots/b"))).toBe(true);
    // A production build fills no slot.
    slots.writes.length = 0;
    const prod = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-p",
      target: PRODUCTION,
      servedStagingLocation: null,
    });
    expect(prod.stagingLocation).toBeUndefined();
    expect(slots.writes).toEqual([]);
  });

  it("#1003 publishStaging reports its steps in order", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const staged = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-timed",
      target: STAGING,
      servedStagingLocation: null,
    });
    expect(staged.phases?.map((p) => p.phase)).toEqual([
      "upload-files",
      "populate",
      "upload-assets",
      "finalize",
      "staging-slot",
      "retire-previews",
    ]);
    for (const p of staged.phases ?? []) expect(p.ms).toBeGreaterThanOrEqual(0);
  });

  it("#1331 a Stage deletes every preview channel an older release staged to, never live", async () => {
    fake.seedVersion("runid-old-1", { headers: [] }, { "/index.html": "abc" });
    fake.seedVersion("runid-old-2", { headers: [] }, { "/index.html": "abc" });
    const { firebaseHostingPublisher, retireLegacyPreviewChannels } = await import(
      "../static-publisher-firebase.js"
    );
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-new",
      target: STAGING,
      servedStagingLocation: null,
    });
    expect(fake.deletedChannels.sort()).toEqual(["runid-old-1", "runid-old-2"]);
    expect(fake.channels.size).toBe(0);
    expect(await retireLegacyPreviewChannels()).toEqual([]);
  });

  it("#1331 a preview channel that cannot be deleted yet is reported, not thrown", async () => {
    fake.seedVersion("runid-stuck", { headers: [] }, { "/index.html": "abc" });
    fake.failDelete.add("runid-stuck");
    const { firebaseHostingPublisher, retireLegacyPreviewChannels } = await import(
      "../static-publisher-firebase.js"
    );
    const left = await retireLegacyPreviewChannels();
    expect(left.map((l) => l.channel)).toEqual(["runid-stuck"]);
    // A Stage does not succeed while a public preview is still there.
    await expect(
      firebaseHostingPublisher.publishStaging({
        buildDir,
        runId: "run-stuck",
        target: STAGING,
        servedStagingLocation: null,
      }),
    ).rejects.toThrow("could not be deleted");
  });

  it("promote without a recorded Hosting version fails loudly", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.promoteToProduction({
        sourceRunId: "run-x",
        sourceBuildDir: buildDir,
        sourceLocation: null,
        fromTarget: STAGING,
        toTarget: PRODUCTION,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
      }),
    ).rejects.toThrow("recorded no Hosting version");
    expect(fake.live).toEqual([]);
  });

  it("the staging target's redirects are the staging gateway's, not Hosting's", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const r = await firebaseHostingPublisher.syncRedirects({
      target: STAGING,
      rows: [{ fromPath: "/x", toPath: "/", statusCode: 301 }],
      servedRunId: "run-s",
      outputRoot: buildDir,
    });
    expect(r.outcome).toBe("not-served");
  });
});

describe("withTargetRobotsHeader", () => {
  it("replaces any X-Robots-Tag entry (case-insensitive) and leaves the rest alone", async () => {
    const { withTargetRobotsHeader } = await import("../static-publisher-firebase.js");
    const config = {
      rewrites: [{ glob: "/api/**" }],
      headers: [
        { glob: "/**/*.html", headers: { "Cache-Control": "public, max-age=60" } },
        { glob: "**", headers: { "x-robots-tag": "noindex, nofollow" } },
      ],
    };
    expect(withTargetRobotsHeader(config, "index")).toEqual({
      rewrites: [{ glob: "/api/**" }],
      headers: [{ glob: "/**/*.html", headers: { "Cache-Control": "public, max-age=60" } }],
    });
    expect(withTargetRobotsHeader(config, "noindex").headers).toEqual([
      { glob: "/**/*.html", headers: { "Cache-Control": "public, max-age=60" } },
      { glob: "**", headers: { "X-Robots-Tag": "noindex" } },
    ]);
  });
});

describe("firebaseHostingPublisher — security headers (#891)", () => {
  it("Publish live of a version staged before #891 goes live with the SVG CSP + nosniff", async () => {
    // A pre-#891 staging version: cache entries + staging robots, no
    // security entries.
    fake.seedVersion(
      "runid-pre-891",
      {
        headers: [
          { regex: "^/_assets/", headers: { "Cache-Control": "public, max-age=3600" } },
          { glob: "**", headers: { "X-Robots-Tag": "noindex" } },
        ],
      },
      { "/index.html": "abc" },
    );
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "pre-891",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    expect(fake.liveVersion().config.headers).toEqual([
      { regex: "^/_assets/", headers: { "Cache-Control": "public, max-age=3600" } },
      VERSION_CONFIG_HEADERS[2],
      ...SECURITY_HEADER_ENTRIES,
    ]);
  });

  // The fixed entries of a v0.12.1 version as Hosting stored them: the
  // unanchored patterns anchored at both ends, so nosniff reached only `/`
  // and the SVG CSP no path.
  const V0121_HEADERS = [
    { regex: "^\\.ico$", headers: { "Content-Type": "image/x-icon" } },
    { regex: "^/$", headers: { "X-Content-Type-Options": "nosniff" } },
    {
      regex: "^\\.[sS][vV][gG]$",
      headers: { "Content-Security-Policy": "default-src 'none'; sandbox" },
    },
  ];

  it("Publish live of a version staged with the v0.12.1 patterns goes live with the whole-path ones", async () => {
    fake.seedVersion(
      "runid-v0121",
      { headers: [...V0121_HEADERS, { glob: "**", headers: { "X-Robots-Tag": "noindex" } }] },
      { "/index.html": "abc" },
    );
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "v0121",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    expect(fake.liveVersion().config.headers).toEqual([
      VERSION_CONFIG_HEADERS[2],
      ...SECURITY_HEADER_ENTRIES,
    ]);
  });

  it("rollback to a version released with the v0.12.1 patterns goes live with the whole-path ones", async () => {
    fake.seedVersion("runid-v0121-live", { headers: V0121_HEADERS }, { "/index.html": "abc" });
    const sourceLocation = fake.channels.get("runid-v0121-live")?.[0];
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.rollback({
      targetBuildId: "v0121-live",
      sourceBuildDir: buildDir,
      target: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
      ...(sourceLocation ? { sourceLocation } : {}),
    });
    expect(fake.liveVersion().config.headers).toEqual([
      VERSION_CONFIG_HEADERS[2],
      ...SECURITY_HEADER_ENTRIES,
    ]);
  });

  it("the plugin-data release of a v0.12.1 live version carries the whole-path ones", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-1",
      target: STAGING,
      servedStagingLocation: null,
    });
    const promoted = await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "run-1",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    // The live version as v0.12.1 left it.
    const before = fake.liveVersion();
    const current = before.config.headers ?? [];
    const fixedRegexes = new Set<string | undefined>(
      [VERSION_CONFIG_HEADERS[2], ...SECURITY_HEADER_ENTRIES].map((e) => e.regex),
    );
    before.config = {
      ...before.config,
      headers: [...current.filter((e) => !fixedRegexes.has(e.regex)), ...V0121_HEADERS],
    };
    await firebaseHostingPublisher.publishPluginData({
      target: PRODUCTION,
      live: { runId: "p1", buildId: "run-1", location: promoted.location, localBuildDir: "" },
      runId: "pd-1",
      files: new Map([["about/index.html", Buffer.from("<html>baked</html>")]]),
    });
    expect(unordered(fake.liveVersion().config.headers)).toEqual(unordered(current));
  });
});

describe("withCurrentFixedHeaders", () => {
  it("replaces stale fixed entries (case-insensitive) and keeps everything else", () => {
    const cache = { glob: "/**/*.html", headers: { "Cache-Control": "public, max-age=60" } };
    const config = {
      rewrites: [{ glob: "/api/**" }],
      headers: [
        cache,
        { glob: "**/*.svg", headers: { "content-security-policy": "default-src *" } },
        { glob: "**", headers: { "x-content-type-options": "nosniff" } },
        { glob: "**/*.ico", headers: { "content-type": "image/x-icon" } },
      ],
    };
    expect(withCurrentFixedHeaders(config)).toEqual({
      rewrites: [{ glob: "/api/**" }],
      headers: [cache, VERSION_CONFIG_HEADERS[2], ...SECURITY_HEADER_ENTRIES],
    });
    // Idempotent: a config that already has them is left as it is.
    const once = withCurrentFixedHeaders(config);
    expect(withCurrentFixedHeaders(once)).toEqual(once);
  });
});

describe("firebaseHostingPublisher — clones name the current gateway (#1328)", () => {
  // A version released before the converge moved the gateway: its rewrite
  // names the service that is now the MCP-Auth-Proxy, which the admin may
  // no longer read, so Hosting would refuse a verbatim copy.
  const OLD_REWRITE = {
    glob: "/api/**",
    run: { serviceId: "old-gateway", region: "europe-west1" },
  };
  const CURRENT_REWRITE = {
    glob: "/api/**",
    run: { serviceId: "gateway", region: "europe-west1" },
  };

  it("Publish live of a version staged before the move rewrites /api/** to the current gateway", async () => {
    fake.seedVersion(
      "runid-pre-1328",
      {
        headers: [{ glob: "**", headers: { "X-Robots-Tag": "noindex" } }],
        rewrites: [OLD_REWRITE],
      },
      { "/index.html": "abc" },
    );
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "pre-1328",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    expect(fake.liveVersion().config.rewrites).toEqual([CURRENT_REWRITE]);
  });

  it("rollback to a version released before the move rewrites /api/** to the current gateway", async () => {
    fake.seedVersion(
      "runid-old",
      { headers: [], rewrites: [OLD_REWRITE] },
      { "/index.html": "abc" },
    );
    const sourceLocation = fake.channels.get("runid-old")?.[0];
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.rollback({
      targetBuildId: "old",
      sourceBuildDir: buildDir,
      target: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
      ...(sourceLocation ? { sourceLocation } : {}),
    });
    expect(fake.liveVersion().config.rewrites).toEqual([CURRENT_REWRITE]);
  });

  it("the plugin-data release of a live version from before the move rewrites /api/** to the current gateway", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-1",
      target: STAGING,
      servedStagingLocation: null,
    });
    const promoted = await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "run-1",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    // The live version as an earlier gateway left it.
    const before = fake.liveVersion();
    before.config = { ...before.config, rewrites: [OLD_REWRITE] };
    await firebaseHostingPublisher.publishPluginData({
      target: PRODUCTION,
      live: { runId: "p1", buildId: "run-1", location: promoted.location, localBuildDir: "" },
      runId: "pd-1",
      files: new Map([["about/index.html", Buffer.from("<html>baked</html>")]]),
    });
    const after = fake.liveVersion();
    expect(after.config.rewrites).toEqual([CURRENT_REWRITE]);
    // Only the rewrite changed.
    expect({ ...after.config, rewrites: [] }).toEqual({ ...before.config, rewrites: [] });
  });

  it("a clone fails loudly, releasing nothing, when the gateway env is missing", async () => {
    fake.seedVersion(
      "runid-noenv",
      { headers: [], rewrites: [OLD_REWRITE] },
      { "/index.html": "abc" },
    );
    const sourceLocation = fake.channels.get("runid-noenv")?.[0];
    delete process.env.CAELO_GATEWAY_SERVICE;
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.rollback({
        targetBuildId: "noenv",
        sourceBuildDir: buildDir,
        target: PRODUCTION,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
        ...(sourceLocation ? { sourceLocation } : {}),
      }),
    ).rejects.toThrow(/CAELO_GATEWAY_SERVICE/);
    expect(fake.live).toEqual([]);
  });
});

describe("firebaseHostingPublisher — plugin-data release (#1155)", () => {
  async function publishLive() {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-1",
      target: STAGING,
      servedStagingLocation: null,
    });
    const promoted = await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: fake.lastFinalized,
      sourceRunId: "run-1",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    const live = { runId: "p1", buildId: "run-1", location: promoted.location, localBuildDir: "" };
    return { publisher: firebaseHostingPublisher, live };
  }

  it("reads the live files and releases the live version with only the given files replaced", async () => {
    const { publisher, live } = await publishLive();
    const before = fake.liveVersion();
    const read = await publisher.readLiveFiles({
      target: PRODUCTION,
      live,
      paths: ["about/index.html", "missing.html"],
    });
    expect(read.get("about/index.html")?.toString("utf8")).toBe(PAGE_HTML);
    expect(read.get("missing.html")).toBeNull();

    const baked = "<html><body>about + a new comment</body></html>";
    const summary = await publisher.publishPluginData({
      target: PRODUCTION,
      live,
      runId: "pd-1",
      files: new Map([["about/index.html", Buffer.from(baked)]]),
    });
    const after = fake.liveVersion();
    expect(summary.location).toBe(fake.live[0]!);
    expect(summary.destinationBuildId).toBe("pd-1");
    expect(summary.uploadedCount).toBe(1);
    expect(after.status).toBe("FINALIZED");
    // Config verbatim: headers, rewrites, redirects.
    expect(after.config).toEqual(before.config);
    // Every file by the same hash, except the replaced one.
    const { "/about/index.html": changed, ...rest } = after.files;
    const { "/about/index.html": was, ...restBefore } = before.files;
    expect(rest).toEqual(restBefore);
    expect(changed).not.toBe(was);
    expect(fake.fileBody(after, "/about/index.html")).toBe(baked);
  });

  it("refuses a file the live version does not have", async () => {
    const { publisher, live } = await publishLive();
    await expect(
      publisher.publishPluginData({
        target: PRODUCTION,
        live,
        runId: "pd-1",
        files: new Map([["new-page/index.html", Buffer.from("x")]]),
      }),
    ).rejects.toThrow(/not a file of the live version/);
  });

  it("refuses when the live channel serves a release no run recorded", async () => {
    const { publisher, live } = await publishLive();
    fake.live.unshift(fake.versionName("released-elsewhere"));
    await expect(
      publisher.publishPluginData({
        target: PRODUCTION,
        live,
        runId: "pd-1",
        files: new Map([["about/index.html", Buffer.from("x")]]),
      }),
    ).rejects.toThrow(/released outside Caelo/);
    await expect(
      publisher.readLiveFiles({ target: PRODUCTION, live, paths: ["about/index.html"] }),
    ).rejects.toThrow(/released outside Caelo/);
  });

  it("a transient read failure throws instead of reading as an absent page", async () => {
    const { publisher, live } = await publishLive();
    fake.failLiveReads.add("/about/index.html");
    await expect(
      publisher.readLiveFiles({ target: PRODUCTION, live, paths: ["about/index.html"] }),
    ).rejects.toThrow(/HTTP 503/);
  });
});

describe("firebaseHostingPublisher — referenced media (#1271)", () => {
  const LOGO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const PATH = "_assets/logo.0123456789abcdef.png";

  async function withLogo(): Promise<{ file: string; gzipSha256: string }> {
    const mediaRoot = await mkdtemp(join(tmpdir(), "caelo-fb-media-"));
    const ref = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/orig.png",
      path: PATH,
      bytes: LOGO,
    });
    await writeAssetReferences(buildDir, { mediaRoot, assets: [ref] });
    return { file: join(mediaRoot, "abc", "orig.png"), gzipSha256: ref.gzipSha256 };
  }

  it("names a referenced file by its stored gzip hash and streams it only when Hosting lacks it", async () => {
    const { gzipSha256 } = await withLogo();
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const summary = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-media",
      target: STAGING,
      servedStagingLocation: null,
    });
    const version = fake.versions.get("v1");
    expect(version?.files[`/${PATH}`]).toBe(gzipSha256);
    // The build's own description is never part of the site.
    expect(Object.keys(version?.files ?? {})).not.toContain("/_caelo-asset-references.json");
    expect(new Uint8Array(gunzipSync(fake.blobs.get(gzipSha256) as Buffer))).toEqual(LOGO);
    expect(summary.uploadedCount).toBeGreaterThan(0);
  });

  it("reads no byte of a referenced file Hosting already has", async () => {
    const { file, gzipSha256 } = await withLogo();
    fake.blobs.set(gzipSha256, Buffer.from("already there"));
    // Unreadable: a publisher that opened it would fail.
    await chmod(file, 0o000);
    try {
      const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
      // A production build: a Stage's slot mirror (#1330) would read the
      // file once to fill an empty slot; Hosting itself needs no byte.
      await firebaseHostingPublisher.publishStaging({
        buildDir,
        runId: "run-have",
        target: PRODUCTION,
        servedStagingLocation: null,
      });
    } finally {
      await chmod(file, 0o644);
    }
    expect(fake.versions.get("v1")?.files[`/${PATH}`]).toBe(gzipSha256);
    expect(fake.blobs.get(gzipSha256)?.toString()).toBe("already there");
  });

  it("refuses a file whose bytes no longer match its stored digest, naming the repair", async () => {
    const { file } = await withLogo();
    await writeFile(file, new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.publishStaging({
        buildDir,
        runId: "run-changed",
        target: STAGING,
        servedStagingLocation: null,
      }),
    ).rejects.toThrow("restore the original file");
  });

  it("refuses digests of another gzip instead of uploading what Hosting would reject", async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), "caelo-fb-media-"));
    const ref = await storedMediaReference({
      mediaRoot,
      storageKey: "abc/orig.png",
      path: PATH,
      bytes: LOGO,
    });
    await writeAssetReferences(buildDir, {
      mediaRoot,
      assets: [{ ...ref, digestProfile: "gzip9-from-another-zlib" }],
    });
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    await expect(
      firebaseHostingPublisher.publishStaging({
        buildDir,
        runId: "run-profile",
        target: STAGING,
        servedStagingLocation: null,
      }),
    ).rejects.toThrow("digests of another gzip");
  });
});

describe("firebaseHostingPublisher — a build streamed into the version (#1271)", () => {
  it("takes each file as it is written, populates in batches, and needs no file on disk", async () => {
    const { firebaseHostingPublisher, POPULATE_BATCH } = await import(
      "../static-publisher-firebase.js"
    );
    // #1877 — not even the build's description is on disk: it is streamed.
    const dir = join(tmpdir(), `caelo-fb-stream-never-written-${process.pid}`);
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-stream",
      target: STAGING,
    });
    upload.describe(assetReferences(dir));
    await upload.put({ relPath: "_redirects", body: Buffer.from("# generated\n/old / 301\n") });
    await upload.put({
      relPath: "_static-files.json",
      body: Buffer.from(
        JSON.stringify({
          version: 1,
          files: [{ path: "p0.txt", contentType: "text/plain; charset=utf-8" }],
        }),
      ),
    });
    await upload.put({
      relPath: SECURITY_HEADERS_BUILD_FILE,
      body: Buffer.from(SITE_HEADERS_FILE),
    });
    await upload.put({ relPath: "robots.txt", body: Buffer.from("User-agent: *\nDisallow: /\n") });
    for (let i = 0; i < 2_400; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>page ${i}</p>`) });
    }
    const summary = await firebaseHostingPublisher.publishStaging({
      buildDir: dir,
      runId: "run-stream",
      target: STAGING,
      upload,
      servedStagingLocation: null,
    });
    const version = fake.versions.get(summary.location.split("/").pop() ?? "");
    expect(version?.status).toBe("FINALIZED");
    // 2,400 pages, the static-files manifest, robots.txt and the page headers.
    expect(Object.keys(version?.files ?? {})).toHaveLength(2_404);
    // #1461 — a static file's Content-Type rides the config too.
    expect(JSON.stringify(version?.config)).toContain("text/plain; charset=utf-8");
    // #1877 — batches of at most Hosting's 1,000 entries, each file told once.
    expect(fake.populateCalls).toBe(3);
    expect(Math.max(...fake.populateSizes)).toBeLessThanOrEqual(POPULATE_BATCH);
    expect(fake.populateSizes.reduce((a, b) => a + b, 0)).toBe(2_404);
    expect(fake.fileBody(version!, "/p2399/index.html")).toBe("<p>page 2399</p>");
    // The redirects ride the config set at finalize.
    expect(version?.config.redirects).toEqual([
      expect.objectContaining({ regex: "^/old/?$", statusCode: 301 }),
    ]);
    expect(existsSync(dir)).toBe(false);
  });

  it("#1877 keeps up to 200 uploads and several populate calls in flight while files arrive", async () => {
    const { firebaseHostingPublisher, PARALLEL_UPLOADS, PARALLEL_POPULATES, POPULATE_BATCH } =
      await import("../static-publisher-firebase.js");
    // Hosting answers nothing until the test lets it: what the publisher
    // keeps in flight is counted, not timed.
    const releasePopulates = fake.hold("populate");
    const releaseUploads = fake.hold("upload");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-lanes",
      target: STAGING,
    });
    upload.describe(assetReferences(buildDir));
    for (const [relPath, body] of [
      ["_redirects", "# generated\n"],
      ["_static-files.json", JSON.stringify({ version: 1, files: [] })],
      [SECURITY_HEADERS_BUILD_FILE, SITE_HEADERS_FILE],
    ] as const) {
      await upload.put({ relPath, body: Buffer.from(body) });
    }
    // Every `put` returns once the file is in a batch: all 6,000 pages are
    // taken (well within the held-bytes window) while Hosting has answered
    // no populateFiles call and taken no upload.
    for (let i = 0; i < 6_000; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>page ${i}</p>`) });
    }
    expect(fake.uploadCount).toBe(0);
    // Six full batches of 1,000 wait for their answer, never more than 10 at once.
    while (fake.populatesInFlight < 6) await Bun.sleep(1);
    expect(fake.populatesInFlight).toBe(6);
    expect(fake.populateSizes.every((n) => n === POPULATE_BATCH)).toBe(true);
    // Their answers start the uploads: exactly 200 in flight, the rest wait for a lane.
    releasePopulates();
    while (fake.uploadsInFlight < PARALLEL_UPLOADS) await Bun.sleep(1);
    for (let i = 0; i < 20; i += 1) await Bun.sleep(0);
    expect(fake.uploadsInFlight).toBe(PARALLEL_UPLOADS);
    expect(fake.peakUploads).toBe(PARALLEL_UPLOADS);
    releaseUploads();
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-lanes",
      target: STAGING,
      upload,
      servedStagingLocation: null,
    });
    // One upload per page Hosting lacked, never more than 200 at once.
    expect(fake.uploadCount).toBe(6_003);
    expect(fake.peakUploads).toBe(PARALLEL_UPLOADS);
    expect(fake.peakPopulates).toBeLessThanOrEqual(PARALLEL_POPULATES);
    expect(Math.max(...fake.populateSizes)).toBeLessThanOrEqual(POPULATE_BATCH);
  });

  it("hands the staging slot the bytes it was given, not a copy of them", async () => {
    // A copy held every streamed file twice while it was taken, and a few
    // build files grow with the site (the routing manifest, the sitemap).
    const handed: Uint8Array[] = [];
    setStagingBucketForTests(
      fakeStagingBucket({
        onSave: (_name, body) => {
          if (typeof body !== "string") handed.push(body);
        },
      }).bucket,
    );
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-bytes",
      target: STAGING,
    });
    // Larger than any buffer pool, so a copy would land in memory of its own.
    const bytes = Buffer.alloc(256 * 1024, '{"pageId":"p","outputPath":"p/index.html"},');
    await upload.put({ relPath: "routing-manifest.json", body: bytes });
    expect(handed).toHaveLength(1);
    // The same memory (a copy would be equal bytes elsewhere).
    expect(handed[0]?.buffer === bytes.buffer).toBe(true);
    expect(handed[0]?.byteOffset).toBe(bytes.byteOffset);
    await upload.abort();
  });

  it("an aborted upload deletes its unfinished version", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-abort",
      target: STAGING,
    });
    await upload.put({ relPath: "index.html", body: Buffer.from("<p>x</p>") });
    expect(fake.versions.size).toBe(1);
    await upload.abort();
    expect(fake.versions.size).toBe(0);
  });
});

describe("firebaseHostingPublisher — Publish live and rollback in batches (#1884)", () => {
  /** A staged version of `n` pages, as a Stage finalized it. */
  function stagedVersion(channel: string, n: number, label: string): string {
    const files: Record<string, string> = { "/robots.txt": "staging-robots" };
    for (let i = 0; i < n; i += 1) files[`/p${i}/index.html`] = `${label}-${i}`;
    fake.seedVersion(
      channel,
      { headers: [{ glob: "**", headers: { "X-Robots-Tag": "noindex" } }] },
      files,
    );
    return fake.lastFinalized as string;
  }

  it("no populateFiles request carries more than 1,000 entries; several run at once", async () => {
    const { firebaseHostingPublisher, POPULATE_BATCH, PARALLEL_POPULATES } = await import(
      "../static-publisher-firebase.js"
    );
    fake.latencyMs = 10;
    const staged = stagedVersion("runid-big", 2_500, "a");
    await firebaseHostingPublisher.promoteToProduction({
      sourceLocation: staged,
      sourceRunId: "run-big",
      sourceBuildDir: buildDir,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
    });
    expect(fake.populateSizes).toHaveLength(3);
    expect(Math.max(...fake.populateSizes)).toBeLessThanOrEqual(POPULATE_BATCH);
    expect(fake.peakPopulates).toBeGreaterThan(1);
    expect(fake.peakPopulates).toBeLessThanOrEqual(PARALLEL_POPULATES);
    // Every page is in the live version, robots.txt replaced.
    const live = fake.liveVersion();
    expect(Object.keys(live.files)).toHaveLength(2_501);
    expect(live.files["/p2499/index.html"]).toBe("a-2499");
    expect(live.files["/robots.txt"]).not.toBe("staging-robots");
  });

  it("a rollback after a later Publish live restores the earlier live files", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const promote = (sourceLocation: string, runId: string) =>
      firebaseHostingPublisher.promoteToProduction({
        sourceLocation,
        sourceRunId: runId,
        sourceBuildDir: buildDir,
        fromTarget: STAGING,
        toTarget: PRODUCTION,
        siteBaseUrl: SITE_BASE_URL,
        robotsRules: [],
      });
    const first = await promote(stagedVersion("runid-a", 1_200, "a"), "run-a");
    const firstFiles = { ...fake.liveVersion().files };
    await promote(stagedVersion("runid-b", 1_200, "b"), "run-b");
    expect(fake.liveVersion().files["/p0/index.html"]).toBe("b-0");
    await firebaseHostingPublisher.rollback({
      targetBuildId: "run-a",
      sourceBuildDir: buildDir,
      target: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: [],
      sourceLocation: first.location,
    });
    expect(fake.liveVersion().files).toEqual(firstFiles);
    expect(Math.max(...fake.populateSizes)).toBeLessThanOrEqual(1_000);
  });
});

describe("firebaseHostingPublisher — the streamed upload's bounds (#1877 review)", () => {
  it("uploads a body two pages share once", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-dupes",
      target: STAGING,
      servedStagingLocation: null,
    });
    upload.describe(assetReferences(buildDir));
    for (const [relPath, body] of [
      ["_redirects", "# generated\n"],
      ["_static-files.json", JSON.stringify({ version: 1, files: [] })],
      [SECURITY_HEADERS_BUILD_FILE, SITE_HEADERS_FILE],
    ] as const) {
      await upload.put({ relPath, body: Buffer.from(body) });
    }
    for (let i = 0; i < 50; i += 1) {
      await upload.put({ relPath: `same${i}/index.html`, body: Buffer.from("<p>one body</p>") });
    }
    await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-dupes",
      target: STAGING,
      upload,
      servedStagingLocation: null,
    });
    // Three site files and one page body.
    expect(fake.uploadCount).toBe(4);
  });

  it("abort waits for the staging slot's writes in flight", async () => {
    const slow = fakeStagingBucket({ latencyMs: 40 });
    setStagingBucketForTests(slow.bucket);
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-abort-slot",
      target: STAGING,
      servedStagingLocation: null,
    });
    for (let i = 0; i < 10; i += 1) {
      await upload.put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) });
    }
    // Each slot save is one request with the body's CRC32C for the server to check.
    for (const o of slow.writeOptions) {
      expect(o).toMatchObject({ resumable: false, validation: false });
      expect((o.metadata as { crc32c?: string } | undefined)?.crc32c).toMatch(
        /^[A-Za-z0-9+/]{6}==$/,
      );
    }
    await upload.abort();
    expect(slow.writes.filter((w) => w.startsWith("_slots/a/p"))).toHaveLength(10);
    expect(fake.versions.size).toBe(0);
  });
});

describe("firebaseHostingPublisher — 429s and a given-up upload (#1877 review)", () => {
  it("retries uploads and populateFiles calls Hosting answers with 429 or 503", async () => {
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    fake.faults.push(429, 503, 429);
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-busy",
      target: STAGING,
      servedStagingLocation: null,
    });
    upload.describe(assetReferences(buildDir));
    for (const [relPath, body] of [
      ["_redirects", "# generated\n"],
      ["_static-files.json", JSON.stringify({ version: 1, files: [] })],
      [SECURITY_HEADERS_BUILD_FILE, SITE_HEADERS_FILE],
      ["index.html", "<p>home</p>"],
    ] as const) {
      await upload.put({ relPath, body: Buffer.from(body) });
    }
    const summary = await firebaseHostingPublisher.publishStaging({
      buildDir,
      runId: "run-busy",
      target: STAGING,
      upload,
      servedStagingLocation: null,
    });
    const version = fake.versions.get(summary.location.split("/").pop() ?? "");
    expect(version?.status).toBe("FINALIZED");
    expect(fake.fileBody(version!, "/index.html")).toBe("<p>home</p>");
    expect(fake.faults).toHaveLength(0);
  });

  it("abort resolves only after every slot write, those waiting for room included", async () => {
    const slow = fakeStagingBucket({ latencyMs: 30 });
    setStagingBucketForTests(slow.bucket);
    const { firebaseHostingPublisher } = await import("../static-publisher-firebase.js");
    const { SLOT_PARALLEL_WRITES } = await import("../staging-slots.js");
    const upload = await firebaseHostingPublisher.openBuildUpload!({
      runId: "run-waiting",
      target: STAGING,
      servedStagingLocation: null,
    });
    const puts = Array.from({ length: SLOT_PARALLEL_WRITES + 40 }, (_, i) =>
      upload
        .put({ relPath: `p${i}/index.html`, body: Buffer.from(`<p>${i}</p>`) })
        .catch(() => "refused"),
    );
    await Bun.sleep(5);
    await upload.abort();
    const atAbort = slow.writes.length;
    await Promise.all(puts);
    await Bun.sleep(80);
    expect(slow.writes.length).toBe(atAbort);
    expect((await Promise.all(puts)).filter((r) => r === "refused").length).toBeGreaterThan(0);
  });
});
