// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.78 — GCS static publisher.
 *
 * Stage uploads the local build to a private staging bucket
 * (`<project>-caelo-<env>-staging`) under a per-runId prefix.
 * Confirm-publish does cross-bucket server-side object copies into
 * the public static bucket (`<project>-caelo-<env>-static`) — the
 * bytes never round-trip through the admin Cloud Run process, so
 * promote stays fast even at 80k routes.
 *
 * Hash-skip via a manifest at
 * `gs://<static-bucket>/_state/last-build-manifest.json`: every
 * publish reads the manifest, skips files whose CRC32C matches the
 * live state, uploads the rest in parallel batches of 100. Confirm-
 * publish then copies only the changed files (it knows which they
 * are because the staging-bucket prefix only contains them).
 *
 * Copying is additive, so Confirm-publish also deletes every live
 * object the published build no longer contains (a deleted page, the
 * old path of a page now served as `/404.html`, a renamed asset).
 * Without that the bucket keeps answering those URLs with 200 and the
 * stale bytes. Stage records the build's full file list for this,
 * because the staging prefix holds only the changed files.
 *
 * #1271 — the media and fonts a build references stay in their stores
 * (asset-references.ts): a referenced path the live bucket already has is
 * skipped (its name carries its content hash, so equal names are equal
 * bytes), the rest is streamed from the store into the staging prefix. No
 * media byte is read to decide, and none is held in memory to upload.
 *
 * Two env vars drive this adapter — set by the GCP Pulumi stack on
 * the admin Cloud Run service:
 *   - CAELO_STATIC_BUCKET — public-read live origin
 *   - CAELO_STAGING_BUCKET — private staging area
 * Either being unset is a deploy bug (publish errors loudly per
 * CLAUDE.md §2 "no fallbacks pre-1.0").
 */

import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  assertGcpRedirectBudget,
  buildRedirectPlan,
  FEED_FILE,
  GCP_PUBLIC_BASE_PATHS,
  HTML_CACHE_CONTROL,
  IMMUTABLE_CACHE_CONTROL,
  isContentHashedPath,
  parseRedirectsFile,
  parseSiteHeaderSet,
  type RedirectPlan,
  runBatched,
  SECURITY_HEADERS_BUILD_FILE,
  type SiteHeaderSet,
  STAGING_SLOTS,
  type StagedFileEntry,
  stagedFileKey,
  stagingSlotLocation,
} from "@caelo-cms/shared";
import {
  type AssetReferences,
  assetSourcePath,
  type DeployTarget,
  isSitemapPart,
} from "@caelo-cms/static-generator";
import type { Bucket, File as GcsFile, Storage as StorageType } from "@google-cloud/storage";
import { z } from "zod";
import { bytesOfUpload, readBuildFiles, uniqueAssets } from "./build-files.js";
import { crc32cBase64 } from "./crc32c.js";
import { applyGcpSiteHeaders, type GcpBackendBucketApi } from "./gcp-site-headers.js";
import {
  adcComputeApi,
  applyGcpRedirectPlan,
  type GcpComputeApi,
  type GcpRedirectApplyResult,
} from "./gcp-url-map-redirects.js";
import { bucketWrite } from "./provider-writes.js";
import { planRedirectSync } from "./redirect-sync-plan.js";
import {
  GcsSlotSync,
  levelIdleSlot,
  readStagedSlotManifest,
  SLOT_PARALLEL_WRITES,
  stagedSlotFiles,
  stagingSlotObjects,
} from "./staging-slots.js";
import { contentTypeFor, gcsObjectMetadata } from "./static-file-policy.js";
import type {
  BuildUpload,
  BuildUploadFile,
  PromoteSummary,
  PublishSummary,
  StaticPublisher,
} from "./static-publisher.js";

/**
 * Writes to a bucket in flight at once: uploads, server-side copies and
 * deletes. #1877 — 200 (100 before): after a header change every page is a
 * new object, and a bucket takes about 1,000 writes a second at first.
 */
const PARALLEL_WRITES = 200;
const MANIFEST_KEY = "_state/last-build-manifest.json";
/**
 * The hash a referenced media or font file carries in a slot's manifest:
 * its name, which carries its content hash (#1271).
 */
const ASSET_HASH_PREFIX = "name:";
/** #587 — the staged run's redirect plan, in the staging bucket outside the
 *  run's file prefix (promote copies that prefix to the live bucket). */
const redirectPlanKey = (runId: string) => `_redirect-plans/${runId}.json`;
/** Written by promote for the destination target, not copied from staging. */
const PER_TARGET_FILES = ["robots.txt", "routing-manifest.json"] as const;

/**
 * Bump whenever `gcsObjectMetadata` / `cacheControlFor`
 * change what an EXISTING object should carry. The hash-skip below
 * never re-uploads a byte-identical file, so content-hashed files
 * (fonts!) would keep the Cache-Control they were first uploaded with
 * forever. A live manifest stamped with an older policy version is
 * ignored, which makes the next Stage + Confirm-publish re-upload and
 * re-copy every file once with the current metadata.
 *
 *   1 — content-hashed fonts / plugin bundles immutable (Lighthouse
 *       uses-long-cache-ttl); promote keeps the staged Content-Type.
 *   2 — #891: SVGs carry `Content-Disposition: attachment`. The converge
 *       backfills the live bucket and purges the CDN (static-svg-gcp.ts in
 *       @caelo-cms/provisioning); this bump makes the next publish rewrite
 *       every object too, so a converge that could not reach the bucket is
 *       caught up by the first Publish live.
 *   3 — #1877: the manifest names each file's type and CRC32C, written by
 *       Publish live from what Cloud Storage reported for its writes instead
 *       of listed from the bucket, and Publish live copies only what
 *       differs from it.
 */
export const CACHE_POLICY_VERSION = 3;

/**
 * `_state/last-build-manifest.json`: what the live bucket serves, every
 * object but `_state/` with its type and the CRC32C Cloud Storage reported
 * when it was written live (a copy whose CRC32C is not the one the staged
 * slot's manifest names fails the Publish live, so the two agree). Publish
 * live writes it; it is what the next Publish live copies and prunes
 * against, so neither lists the bucket.
 */
interface LiveManifest {
  readonly buildId: string;
  readonly files: Readonly<Record<string, StagedFileEntry>>;
}

const liveManifestSchema = z.object({
  buildId: z.string(),
  files: z.record(z.string(), z.object({ type: z.string(), hash: z.string() })),
  cachePolicyVersion: z.number().optional(),
});

interface BucketHandles {
  storage: StorageType;
  staticBucket: Bucket;
  stagingBucket: Bucket;
  staticBucketName: string;
  stagingBucketName: string;
}

async function bucketHandles(): Promise<BucketHandles> {
  const staticBucketName = process.env.CAELO_STATIC_BUCKET;
  const stagingBucketName = process.env.CAELO_STAGING_BUCKET;
  if (!staticBucketName) {
    throw new Error(
      "static-publisher-gcs: CAELO_STATIC_BUCKET not set. The GCP Pulumi stack must set this env var on the admin Cloud Run service.",
    );
  }
  if (!stagingBucketName) {
    throw new Error(
      "static-publisher-gcs: CAELO_STAGING_BUCKET not set. The GCP Pulumi stack must set this env var on the admin Cloud Run service.",
    );
  }
  // Lazy-import @google-cloud/storage so self-hosted runtimes don't
  // pull it. The Cloud Run service has the SDK in its bundle; ADC
  // (Application Default Credentials) finds the run SA automatically.
  const { Storage } = await import("@google-cloud/storage");
  const storage = new Storage();
  return {
    storage,
    staticBucket: storage.bucket(staticBucketName),
    stagingBucket: storage.bucket(stagingBucketName),
    staticBucketName,
    stagingBucketName,
  };
}

/**
 * The files the live bucket serves: exactly the published build (Publish
 * live and rollback prune everything else), without the publisher's
 * `_state/`.
 */
async function liveBucketFiles(h: BucketHandles): Promise<Set<string>> {
  const [liveFiles] = await h.staticBucket.getFiles();
  return new Set(liveFiles.map((f) => f.name).filter((name) => !name.startsWith("_state/")));
}

/** What the GCS publisher reaches beyond the buckets (tests inject fakes). */
export interface GcsPublisherDeps {
  /** The Compute API the redirect rules and site headers are written through (#587, #1454). */
  readonly computeApi: () => Promise<GcpComputeApi & GcpBackendBucketApi>;
}

/** The GCS publisher; {@link gcsStaticPublisher} is the production one. */
export function createGcsStaticPublisher(
  deps: GcsPublisherDeps = { computeApi: adcComputeApi },
): StaticPublisher {
  return {
    servesCurrentDir: false,
    // #1877 — Publish live copies from the slot the Stage filled.
    promoteReadsStagingSlot: true,
    openBuildUpload: async ({ runId, target, servedStagingLocation }) =>
      GcsBuildUpload.open(runId, target, servedStagingLocation),

    async publishStaging({ buildDir, runId, target, upload, servedStagingLocation }) {
      const filled = await gcsUploadOf(upload, buildDir, runId, target, servedStagingLocation);
      return filled.finish({ pageUrlStyle: target.pageUrlStyle ?? "directory" });
    },

    async promoteToProduction({
      sourceRunId,
      sourceLocation,
      fromTarget,
      toTarget,
      siteBaseUrl,
      robotsRules,
      beforeRelease,
    }) {
      // #1877 review — the copy goes into the live bucket, whatever the
      // destination: only production may be one (deploy.start_promote
      // refuses the rest first, cloudPromoteRefusal).
      if (toTarget.env !== "production") {
        throw new Error(
          `static-publisher-gcs: ${toTarget.name} is a ${toTarget.env} target, and a Publish live writes the live bucket. Publish live from staging to production instead.`,
        );
      }
      const h = await bucketHandles();
      // #1877 — the staged build is the slot it filled (see the class
      // comment of GcsBuildUpload): its manifest names every file with its
      // type and CRC32C, and staging serves exactly these objects.
      const slot = stagedSlotOf(sourceLocation, h, sourceRunId);
      const staged = await readStagedSlotManifest(h.stagingBucket, slot, sourceRunId);
      const stagedFile = (path: string) => h.stagingBucket.file(stagedFileKey(slot, path));
      const {
        buildRobotsTxtWithSitemap,
        envNoindexBuildError,
        extraSitemapFiles,
        manifestBakesEnvNoindex,
      } = await import("@caelo-cms/static-generator");
      const routingManifestBody = staged.files["routing-manifest.json"]
        ? (await stagedFile("routing-manifest.json").download())[0].toString("utf8")
        : null;
      if (
        fromTarget.robotsDefault === "noindex" &&
        toTarget.robotsDefault === "index" &&
        manifestBakesEnvNoindex(parseJsonOrNull(routingManifestBody))
      ) {
        throw envNoindexBuildError(sourceRunId);
      }
      // #587 — read before any file moves: a run staged without a plan
      // fails here with nothing changed.
      const redirectPlan = await readStagedRedirectPlan(h.stagingBucket, sourceRunId);
      const live = await readLiveManifest(h.staticBucket);
      // The copy into the live bucket is the release itself.
      await beforeRelease?.();
      // #1877 / #1884 — only what differs from live: a file live lacks or
      // holds with other bytes or another type. A media or font file is
      // named by its content hash, so one live has is the same file.
      const changed = Object.entries(staged.files).filter(([path, entry]) => {
        if ((PER_TARGET_FILES as readonly string[]).includes(path)) return false;
        const current = live?.files[path];
        if (!current) return true;
        if (entry.hash.startsWith(ASSET_HASH_PREFIX)) return false;
        return current.hash !== entry.hash || current.type !== entry.type;
      });
      // PR #947 review — robots.txt advertises the build's sitemaps and feed:
      // one the manifest says is live but that was deleted outside Caelo is
      // copied again rather than advertised as a 404. #1879 — the sitemap
      // index advertises its parts (up to 256): asked side by side.
      const advertised = [
        "sitemap.xml",
        ...Object.keys(staged.files).filter(isSitemapPart),
        FEED_FILE,
        ...extraSitemapFiles((f) => f in staged.files),
      ];
      const changing = new Set(changed.map(([p]) => p));
      const missing: [string, StagedFileEntry][] = [];
      await runBatched(advertised, 32, async (path) => {
        const entry = staged.files[path];
        if (!entry || changing.has(path)) return;
        if (!(await h.staticBucket.file(path).exists())[0]) missing.push([path, entry]);
      });
      changed.push(...missing.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      // Gone before the first live object changes: a Publish live that stops
      // halfway leaves no manifest, and the next one copies everything and
      // lists the bucket, so whatever this one left behind is pruned then.
      await invalidateLiveManifest(h.staticBucket);
      // What is live after this run, each file with the CRC32C Cloud
      // Storage reports for it: an unchanged file keeps its verified entry.
      const liveNow: Record<string, StagedFileEntry> = {};
      if (live) {
        for (const [path, entry] of Object.entries(live.files)) {
          if (path in staged.files) liveNow[path] = entry;
        }
      }
      let copied = 0;
      await runBatched(changed, PARALLEL_WRITES, async ([path, entry]) => {
        // The type the build gave the file (a bare-slug page's text/html,
        // a static file's declared type), never re-derived from its name.
        const crc32c = await copyVerified(
          h.staticBucketName,
          stagedFile(path),
          h.staticBucket.file(path),
          { contentType: entry.type, metadata: gcsObjectMetadata(entry.type, path) },
          entry.hash.startsWith(ASSET_HASH_PREFIX) ? null : entry.hash,
        );
        liveNow[path] = { type: entry.type, hash: crc32c };
        copied += 1;
      });
      // robots.txt + routing-manifest are per-target: the destination's
      // robots (with the `Sitemap:` line when the build carries a sitemap,
      // #567) and the manifest restamped for it.
      const has = (path: string) => path in staged.files;
      const robotsBody = buildRobotsTxtWithSitemap(
        toTarget.robotsDefault,
        siteBaseUrl,
        {
          sitemap: has("sitemap.xml"),
          feed: has(FEED_FILE),
          extraSitemaps: extraSitemapFiles(has),
        },
        robotsRules,
      );
      liveNow["robots.txt"] = await uploadBytes(
        h.staticBucket,
        "robots.txt",
        Buffer.from(robotsBody, "utf8"),
        "text/plain",
      );
      copied += 1;
      if (routingManifestBody !== null) {
        try {
          const manifest = JSON.parse(routingManifestBody) as Record<string, unknown>;
          manifest.target = toTarget.name;
          manifest.env = toTarget.env;
          liveNow["routing-manifest.json"] = await uploadBytes(
            h.staticBucket,
            "routing-manifest.json",
            Buffer.from(JSON.stringify(manifest, null, 2), "utf8"),
            "application/json",
          );
          copied += 1;
        } catch {
          // Malformed manifest — skip the per-target patch.
        }
      }
      // After every file of the build is live, so no URL the build serves
      // is ever missing in between.
      await pruneStaleObjects(h.staticBucket, live, Object.keys(staged.files));
      // What is live now, as Cloud Storage reported it for every write, and
      // without a listing of the bucket.
      await writeLiveManifest(h.staticBucket, { buildId: sourceRunId, files: liveNow });
      // #587 — after the files: the redirects of the build now live.
      const compute = await deps.computeApi();
      await applyRedirectPlan(redirectPlan, compute);
      // #1454 — and its headers. A run staged before they existed has none:
      // it must not keep the previous build's CSP either.
      await applySiteHeaders(
        has(SECURITY_HEADERS_BUILD_FILE)
          ? parseSiteHeaderSet(
              (await stagedFile(SECURITY_HEADERS_BUILD_FILE).download())[0].toString("utf8"),
            )
          : null,
        compute,
      );
      const summary: PromoteSummary = {
        provider: "gcp",
        uploadedCount: copied,
        skippedUnchangedCount: Object.keys(staged.files).length - changed.length,
        location: `gs://${h.staticBucketName}/`,
        destinationBuildId: sourceRunId,
      };
      return summary;
    },

    async readStagedBuildFiles({ runId, location }) {
      // #1330 — the slot manifest the staging gateway serves the build by.
      return stagedSlotFiles(location, runId);
    },

    async levelStagingSlot({ servedLocation, renew }) {
      // Epic #1872 — the other slot, a twin of the build just staged.
      const h = await bucketHandles();
      return levelIdleSlot(h.stagingBucket, servedLocation, stagingSlotObjects(h.stagingBucket), {
        renew,
      });
    },

    async readServedFiles({ target }) {
      if (target.env !== "production") {
        throw new Error(
          `static-publisher-gcs: ${target.name} (${target.env}) is served by the staging gateway from its slot; read a staged build with readStagedBuildFiles.`,
        );
      }
      const h = await bucketHandles();
      const served = await liveBucketFiles(h);
      return served.size === 0 ? null : served;
    },

    async syncRedirects({ target, rows }) {
      // The URL map routes the site's host only; staging is served by the
      // staging gateway (#1330), which answers the staging view itself
      // (#1550). The staged plan goes live with Publish live.
      if (target.env !== "production") {
        return {
          outcome: "not-served",
          redirectCount: 0,
          goneCount: 0,
          shadowedCount: 0,
          unservedTargets: [],
          location: "the staging gateway (published redirects table)",
        };
      }
      const h = await bucketHandles();
      const served = await liveBucketFiles(h);
      if (served.size === 0) {
        throw new Error(
          `static-publisher-gcs: the live bucket gs://${h.staticBucketName}/ is empty, so the redirects cannot be checked against a published build. Publish live first; the redirects go out with it.`,
        );
      }
      const sync = planRedirectSync(rows, target.pageUrlStyle ?? "directory", served);
      assertGcpRedirectBudget(sync.plan, [{ paths: GCP_PUBLIC_BASE_PATHS }]);
      const applied = await applyRedirectPlan(sync.plan, await deps.computeApi());
      return {
        outcome: applied.changed ? "applied" : "unchanged",
        redirectCount: sync.redirectCount,
        goneCount: sync.goneCount,
        shadowedCount: sync.shadowedCount,
        unservedTargets: sync.unservedTargets,
        location: `urlMaps/${applied.urlMap} (${applied.pathMatcher})`,
      };
    },

    async readLiveFiles({ paths }) {
      const h = await bucketHandles();
      const out = new Map<string, Buffer | null>();
      await runBatched([...paths], PARALLEL_WRITES, async (path) => {
        const file = h.staticBucket.file(path);
        const [exists] = await file.exists();
        out.set(path, exists ? (await file.download())[0] : null);
      });
      return out;
    },

    /**
     * #1155 — overwrite the re-baked objects in the live bucket, keeping
     * each object's Content-Type (and so its cache policy), then restamp
     * the live manifest. Nothing else in the bucket and no redirect rule
     * changes. Refuses when the bucket's live manifest names another build
     * than the live run recorded.
     */
    async publishPluginData({ live, runId, files, beforeRelease }) {
      // The upload into the live bucket is the release itself.
      await beforeRelease?.();
      const h = await bucketHandles();
      const manifest = await readLiveManifest(h.staticBucket);
      if (manifest && manifest.buildId !== live.buildId) {
        throw new Error(
          `static-publisher-gcs: gs://${h.staticBucketName}/ serves build ${manifest.buildId}, but the last recorded production run put ${live.buildId} live — something was published outside Caelo. Publish live again; plugin data is not published on top of an unrecorded build.`,
        );
      }
      // As in Publish live: no manifest while live objects change.
      await invalidateLiveManifest(h.staticBucket);
      const replaced: Record<string, StagedFileEntry> = {};
      await runBatched([...files.entries()], PARALLEL_WRITES, async ([path, body]) => {
        const file = h.staticBucket.file(path);
        const [exists] = await file.exists();
        if (!exists) {
          throw new Error(
            `static-publisher-gcs: ${path} is not a file of the live build — a plugin-data build only replaces files the build has`,
          );
        }
        const [meta] = await file.getMetadata();
        const contentType =
          typeof meta.contentType === "string" ? meta.contentType : contentTypeFor(path);
        const crc32c = crc32cBase64(body);
        await bucketWrite(h.staticBucketName, () =>
          file.save(body, {
            contentType,
            resumable: false,
            validation: false,
            metadata: { ...gcsObjectMetadata(contentType, path), crc32c },
          }),
        );
        replaced[path] = { type: contentType, hash: crc32c };
      });
      // #1884 — the manifest gains the replaced files' new hashes; the
      // bucket is listed only when there is no manifest to update.
      await writeLiveManifest(
        h.staticBucket,
        manifest
          ? { buildId: runId, files: { ...manifest.files, ...replaced } }
          : await listLiveManifest(h.staticBucket, runId),
      );
      return {
        provider: "gcp",
        uploadedCount: files.size,
        skippedUnchangedCount: 0,
        location: `gs://${h.staticBucketName}/`,
        destinationBuildId: runId,
      };
    },

    async rollback({ sourceBuildDir, target, targetBuildId }): Promise<PublishSummary> {
      // Rollback re-uploads the archived build dir to the static bucket
      // root. Because we don't archive cloud builds today (only the
      // _staging/<runId>/ prefix lives in staging bucket), rollback on
      // cloud requires the operator to keep the source build dir on the
      // admin's local /tmp — out of scope for v0.2.78. The Ops dashboard
      // surfaces "rollback is local-disk only" until v0.2.79+ adds a
      // builds/<runId>/ archive prefix to the static bucket.
      if (!sourceBuildDir) {
        throw new Error(
          "static-publisher-gcs.rollback: cloud rollback requires an archived build dir (not yet implemented in v0.2.78). Tracked for v0.2.79+.",
        );
      }
      const h = await bucketHandles();
      const build = await readBuildFiles(sourceBuildDir);
      await invalidateLiveManifest(h.staticBucket);
      const files = build.built;
      // v0.2.85 — same content-type-override pattern as publishStaging
      // so a rollback restores bare-slug pages with the right
      // Content-Type.
      const contentTypeOverrides = await readContentTypeOverrides(sourceBuildDir);
      let uploaded = 0;
      await runBatched(files, PARALLEL_WRITES, async (file) => {
        const contentType =
          contentTypeOverrides[file.relativePath] ?? contentTypeFor(file.relativePath);
        await uploadFile(h.staticBucket, {
          key: file.relativePath,
          sitePath: file.relativePath,
          absolutePath: file.absolutePath,
          contentType,
        });
        uploaded += 1;
      });
      // #1271 — the build's media and fonts: whatever the live bucket lacks.
      const live = new Set((await h.staticBucket.getFiles())[0].map((f) => f.name));
      uploaded += (
        await uploadMissingAssets(h.staticBucket, "", build.references, (path) => live.has(path))
      ).uploaded;
      await pruneStaleObjects(h.staticBucket, null, build.paths);
      // #1884 — what is live now, listed: the next Publish live copies
      // against it.
      await writeLiveManifest(
        h.staticBucket,
        await listLiveManifest(h.staticBucket, targetBuildId),
      );
      // #587 — the rolled-back build's redirects, as on Confirm-publish.
      const compute = await deps.computeApi();
      await applyRedirectPlan(
        await redirectPlanForBuild(sourceBuildDir, target.pageUrlStyle ?? "directory", [
          ...build.paths,
        ]),
        compute,
      );
      // #1454 — and its headers; none for a build older than they are.
      const headers = await readFile(
        join(sourceBuildDir, SECURITY_HEADERS_BUILD_FILE),
        "utf8",
      ).then(parseSiteHeaderSet, (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      await applySiteHeaders(headers, compute);
      return {
        provider: "gcp",
        uploadedCount: uploaded,
        skippedUnchangedCount: 0,
        location: `gs://${h.staticBucketName}/`,
      };
    },
  };
}

export const gcsStaticPublisher: StaticPublisher = createGcsStaticPublisher();

/**
 * #1271 — a build put into the staging bucket while the generator writes it.
 *
 * #1877 — one request per changed file. Every served file goes straight
 * into the staging slot the build fills (staging-slots.ts), named by the
 * CRC32C of the bytes in hand: a file the slot already holds with that hash
 * is only recorded, any other is saved there in one request
 * (`resumable: false`; the CRC32C rides along, so Cloud Storage verifies
 * the bytes and the library does not hash them a second time),
 * {@link SLOT_PARALLEL_WRITES} at a time while the generator composes on.
 * The run keeps no copy of its own: Publish live copies from the slot what
 * differs from live, while it holds the staging publication lease, so no
 * Stage refills the slot meanwhile (`promoteReadsStagingSlot`).
 * {@link finish} adds the referenced media and fonts the slot lacks (copied
 * from live when live has them, else streamed from their store) and the
 * redirect plan.
 *
 * Epic #1872 — a build can start from the one staging serves
 * ({@link startFrom}): it then puts what changed and names what it removed,
 * and the slot carries the rest over (staging-slots.ts), with no call per
 * unchanged file.
 */
class GcsBuildUpload implements BuildUpload {
  readonly #h: BucketHandles;
  readonly #live: LiveManifest | null;
  readonly #slot: GcsSlotSync;
  readonly #runId: string;
  readonly #paths = new Set<string>();
  #redirectsFile: string | null = null;
  #siteHeaders: SiteHeaderSet | null = null;
  #references: AssetReferences | null = null;
  #state: "open" | "finished" | "aborted" = "open";

  private constructor(
    h: BucketHandles,
    live: LiveManifest | null,
    slot: GcsSlotSync,
    runId: string,
  ) {
    this.#h = h;
    this.#live = live;
    this.#slot = slot;
    this.#runId = runId;
  }

  /**
   * Open the sync of the slot `servedStagingLocation` does not name (#1330).
   * Only a Stage writes a staging slot: it holds the staging publication
   * lease that orders the slots. Any other build is refused before it
   * touches one (deploy.trigger refuses it earlier, cloudBuildRefusal).
   */
  static async open(
    runId: string,
    target: DeployTarget,
    servedStagingLocation: string | null,
  ): Promise<GcsBuildUpload> {
    if (target.env !== "staging") {
      throw new Error(
        `static-publisher-gcs: a ${target.env} build of "${target.name}" would write a staging slot it holds no lease for. On gcp only a Stage builds: Stage, then Publish live.`,
      );
    }
    const h = await bucketHandles();
    const live = await readLiveManifest(h.staticBucket);
    const slot = await GcsSlotSync.open(
      h.stagingBucket,
      servedStagingLocation,
      stagingSlotObjects(h.stagingBucket),
    );
    return new GcsBuildUpload(h, live, slot, runId);
  }

  describe(references: AssetReferences): void {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    this.#references = references;
  }

  /** #1881 — the build staging serves now: a kept file is copied from its slot. */
  get keepsFrom(): string | null {
    return this.#slot.servedRunId;
  }

  /** #1883 — the served build's run and a stopped Stage's runs whose files the slot holds. */
  get keepsFromRuns(): readonly string[] {
    const served = this.#slot.servedRunId;
    return [...(served ? [served] : []), ...this.#slot.partialRuns];
  }

  async keep(relPath: string, runId?: string): Promise<void> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    if (this.#paths.has(relPath)) {
      throw new Error(`static-publisher-gcs: ${relPath} was written twice`);
    }
    this.#paths.add(relPath);
    if (runId === undefined || runId === this.#slot.servedRunId) await this.#slot.keep(relPath);
    else await this.#slot.keepTaken(relPath, runId);
  }

  async checkpoint(opts: { readonly final: boolean }): Promise<void> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    await this.#slot.checkpoint(opts);
  }

  /** Epic #1872 — the build is the one staging serves, except what is put, kept or removed. */
  async startFrom(baseRunId: string): Promise<boolean> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    return this.#slot.startFrom(baseRunId);
  }
  async readBase(relPath: string): Promise<Uint8Array | null> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    return this.#slot.readServed(relPath);
  }

  async remove(relPath: string): Promise<void> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    this.#slot.remove(relPath);
  }

  /**
   * A site file the publish reads (`_redirects`, the security headers) that
   * the build did not put: the served slot's, when the build took the file
   * over unchanged from the build it started from; else null.
   */
  async #carriedSiteFile(relPath: string): Promise<string | null> {
    if (this.#paths.has(relPath) || !this.#slot.has(relPath)) return null;
    return (await this.#slot.servedBytes(relPath)).toString("utf8");
  }

  async put(file: BuildUploadFile): Promise<void> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    if (this.#paths.has(file.relPath)) {
      throw new Error(`static-publisher-gcs: ${file.relPath} was written twice`);
    }
    this.#paths.add(file.relPath);
    const body = bytesOfUpload(file.body);
    if (file.relPath === "_redirects") this.#redirectsFile = body.toString("utf8");
    if (file.relPath === SECURITY_HEADERS_BUILD_FILE) {
      this.#siteHeaders = parseSiteHeaderSet(body.toString("utf8"));
    }
    // v0.2.85 — a bare-slug page ('no-extension') says its Content-Type;
    // everything else is typed from its extension. The type rides the
    // slot's manifest (the staging gateway serves by it, and Publish live
    // copies a file whose type alone changed, #1461).
    const type = file.contentType ?? contentTypeFor(file.relPath);
    const crc32c = crc32cBase64(body);
    await this.#slot.takeBytes(
      file.relPath,
      { type, hash: crc32c },
      body,
      { contentType: type, cacheControl: "no-store", crc32c },
      this.#runId,
    );
  }

  async finish(args: { pageUrlStyle: "directory" | "no-extension" }): Promise<PublishSummary> {
    if (this.#state !== "open") throw new Error(`gcs upload is ${this.#state}`);
    const h = this.#h;
    if (this.#references === null) {
      throw new Error(
        "static-publisher-gcs: the build sent no asset references (it writes them on every build). Re-run the build instead of deploying a partial one.",
      );
    }
    const references = this.#references;
    const assets = uniqueAssets(references);
    for (const asset of assets) {
      if (this.#paths.has(asset.path)) {
        throw new Error(
          `static-publisher-gcs: ${asset.path} is both a file of the build and a referenced asset. Re-run the build.`,
        );
      }
    }
    // #1271 — referenced media and fonts carry their content hash in their
    // name: one the slot holds is the same file. The rest is copied from
    // live when live has it (no byte passes the admin), else streamed from
    // its store.
    await runBatched(assets, SLOT_PARALLEL_WRITES, async (asset) => {
      const type = contentTypeFor(asset.path);
      await this.#slot.takeAsset(
        asset.path,
        { type, hash: `${ASSET_HASH_PREFIX}${asset.path}` },
        async (destination) => {
          if (this.#live && asset.path in this.#live.files) {
            try {
              await h.staticBucket.file(asset.path).copy(destination, {
                contentType: type,
                metadata: { cacheControl: "no-store" },
              });
              return;
            } catch (e) {
              // #1877 review — a Publish live that ran meanwhile pruned it
              // from live (the build it shipped no longer uses it): the
              // file is the same in the store, so it is streamed from there.
              if ((e as { code?: unknown }).code !== 404) throw e;
            }
          }
          const absolutePath = assetSourcePath(references, asset);
          try {
            await pipeline(
              createReadStream(absolutePath),
              // Streamed from the store: the library checks its CRC32C.
              destination.createWriteStream({
                contentType: type,
                resumable: false,
                metadata: { cacheControl: "no-store" },
              }),
            );
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
              throw new Error(
                `static-publisher-gcs: the stored file of ${asset.path} is missing (${absolutePath}). Find it with list_missing_media and restore it, or remove it from the pages that use it, then Stage again.`,
              );
            }
            throw e;
          }
        },
      );
    });
    // Epic #1872 — a build that started from the served one: what it neither
    // put nor removed is carried over, after its last file and last asset.
    await this.#slot.carryBaseOver();
    // Every path of the build: what it put or kept, its assets, what it carried over.
    const served = new Set(this.#slot.paths());
    // #587 — the redirects go live with Confirm-publish, as URL-map rules.
    // The plan needs this build's file list (the live page wins), which
    // promote no longer has, so it is computed and checked against the
    // URL-map quota here: an over-quota set fails Stage, not Publish live.
    const redirectsFile = this.#redirectsFile ?? (await this.#carriedSiteFile("_redirects"));
    if (redirectsFile === null) {
      throw new Error(
        "static-publisher-gcs: the build has no _redirects file. The static generator writes it on every build; re-run the build instead of deploying a partial one.",
      );
    }
    const carriedHeaders =
      this.#siteHeaders === null ? await this.#carriedSiteFile(SECURITY_HEADERS_BUILD_FILE) : null;
    const siteHeaders =
      this.#siteHeaders ?? (carriedHeaders === null ? null : parseSiteHeaderSet(carriedHeaders));
    if (siteHeaders === null) {
      throw new Error(
        `static-publisher-gcs: the build has no ${SECURITY_HEADERS_BUILD_FILE}. The static generator writes it on every build; re-run the build instead of deploying a partial one.`,
      );
    }
    const plan = redirectPlanOf(redirectsFile, args.pageUrlStyle, served);
    const slot = await this.#slot.finish({
      runId: this.#runId,
      pageUrlStyle: args.pageUrlStyle,
      siteHeaders,
    });
    await uploadBytes(
      h.stagingBucket,
      redirectPlanKey(this.#runId),
      Buffer.from(JSON.stringify(plan), "utf8"),
      "application/json",
    );
    this.#state = "finished";
    return {
      provider: "gcp",
      uploadedCount: slot.written,
      skippedUnchangedCount: slot.unchanged,
      location: `gs://${h.stagingBucketName}/${slot.location}`,
      stagingLocation: slot.location,
    };
  }

  /**
   * Nothing a given-up upload put into the slot is served: the slot's
   * manifest was deleted when the sync opened, and the next Stage into it
   * writes it anew. Resolves once every slot write in flight ended: the
   * Stage gives its staging publication lease up only after this, so a
   * write of this run cannot land in the next Stage's build.
   */
  async abort(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "aborted";
    await this.#slot.abort();
  }
}

/** The upload of a build: the streamed one, or one fed from a build on disk. */
async function gcsUploadOf(
  upload: BuildUpload | undefined,
  buildDir: string,
  runId: string,
  target: DeployTarget,
  servedStagingLocation: string | null,
): Promise<GcsBuildUpload> {
  if (upload !== undefined) {
    if (!(upload instanceof GcsBuildUpload)) {
      throw new Error("static-publisher-gcs: the build was streamed into another publisher");
    }
    return upload;
  }
  const opened = await GcsBuildUpload.open(runId, target, servedStagingLocation);
  const build = await readBuildFiles(buildDir);
  // v0.2.85 — the per-key Content-Type sidecar of a build on disk.
  const contentTypes = await readContentTypeOverrides(buildDir);
  await runBatched([...build.built], PARALLEL_WRITES, async (f) => {
    const type = contentTypes[f.relativePath];
    await opened.put({
      relPath: f.relativePath,
      body: await readFile(f.absolutePath),
      ...(type ? { contentType: type } : {}),
    });
  });
  opened.describe(build.references);
  return opened;
}

/**
 * The redirect plan of a local build, checked against the URL-map quota.
 * Every build carries `_redirects`; one without it is not a generator build.
 */
async function redirectPlanForBuild(
  buildDir: string,
  pageUrlStyle: "directory" | "no-extension",
  relativePaths: readonly string[],
): Promise<RedirectPlan> {
  let file: string;
  try {
    file = await readFile(join(buildDir, "_redirects"), "utf8");
  } catch (e) {
    throw new Error(
      `static-publisher-gcs: ${join(buildDir, "_redirects")} is missing (${(e as Error).message}). The static generator writes it on every build; re-run the build instead of deploying a partial directory.`,
    );
  }
  return redirectPlanOf(file, pageUrlStyle, new Set(relativePaths));
}

/** The redirect plan of a `_redirects` table against the served files, within the URL-map quota. */
function redirectPlanOf(
  redirectsFile: string,
  pageUrlStyle: "directory" | "no-extension",
  servedFiles: ReadonlySet<string>,
): RedirectPlan {
  const plan = buildRedirectPlan({
    rows: parseRedirectsFile(redirectsFile),
    pageUrlStyle,
    servedFiles,
  });
  assertGcpRedirectBudget(plan, [{ paths: GCP_PUBLIC_BASE_PATHS }]);
  return plan;
}

async function readStagedRedirectPlan(stagingBucket: Bucket, runId: string): Promise<RedirectPlan> {
  const file = stagingBucket.file(redirectPlanKey(runId));
  const [exists] = await file.exists();
  if (!exists) {
    throw new Error(
      `static-publisher-gcs: the redirect plan of run ${runId} (gs://<staging>/${redirectPlanKey(runId)}) is missing — the run was staged by an older release or the object was deleted. Run Stage again, then Confirm-publish.`,
    );
  }
  const plan = JSON.parse((await file.download())[0].toString("utf8")) as RedirectPlan;
  if (!Array.isArray(plan.redirects) || !Array.isArray(plan.gone)) {
    throw new Error(
      `static-publisher-gcs: gs://<staging>/${redirectPlanKey(runId)} is not a redirect plan. Run Stage again, then Confirm-publish.`,
    );
  }
  return plan;
}

/**
 * Delete every live object the published build does not contain, so a
 * removed page or asset stops being served (404 / the site's `/404.html`)
 * instead of keeping its old bytes with status 200. The publisher's own
 * state under `_state/` and the per-target files promote writes itself
 * stay. #1884 — the live manifest names what is live, so the bucket is
 * listed only without one (the first Publish live, or after a rollback).
 */
async function pruneStaleObjects(
  staticBucket: Bucket,
  live: LiveManifest | null,
  buildFiles: Iterable<string>,
): Promise<void> {
  const keep = new Set([...buildFiles, ...PER_TARGET_FILES]);
  const names =
    live !== null ? Object.keys(live.files) : (await staticBucket.getFiles())[0].map((f) => f.name);
  const stale = names.filter((name) => !keep.has(name) && !name.startsWith("_state/"));
  await runBatched(stale, PARALLEL_WRITES, async (name) => {
    await bucketWrite(staticBucket.name, () =>
      staticBucket.file(name).delete({ ignoreNotFound: true }),
    );
  });
}

/** The host the site is served on. */
function siteHost(): string {
  const siteUrl = process.env.CAELO_SITE_URL;
  if (!siteUrl) {
    throw new Error(
      "static-publisher-gcs: CAELO_SITE_URL not set. The GCP Pulumi stack sets it on the admin Cloud Run service; the redirects and headers are served for that host.",
    );
  }
  return new URL(siteUrl).host;
}

/** Put a plan live on the load balancer routing the site's host. */
async function applyRedirectPlan(
  plan: RedirectPlan,
  api: GcpComputeApi,
): Promise<GcpRedirectApplyResult> {
  return applyGcpRedirectPlan({ plan, siteHost: siteHost(), api });
}

/** Put a build's page headers on the static backend bucket (#1454). */
async function applySiteHeaders(
  set: SiteHeaderSet | null,
  api: GcpBackendBucketApi,
): Promise<void> {
  await applyGcpSiteHeaders({ set, siteHost: siteHost(), api });
}

function parseJsonOrNull(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * The live manifest, or null when there is none or it is not one this
 * release can trust: an older cache policy (every file is then copied once
 * with the current metadata, see CACHE_POLICY_VERSION) or a shape this
 * release does not read.
 */
async function readLiveManifest(staticBucket: Bucket): Promise<LiveManifest | null> {
  const file = staticBucket.file(MANIFEST_KEY);
  const [exists] = await file.exists();
  if (!exists) return null;
  const [body] = await file.download();
  const parsed = liveManifestSchema.safeParse(JSON.parse(body.toString("utf8")));
  if (!parsed.success || parsed.data.cachePolicyVersion !== CACHE_POLICY_VERSION) return null;
  return { buildId: parsed.data.buildId, files: parsed.data.files };
}

/**
 * The live manifest rebuilt from a listing of the bucket (its objects' type
 * and CRC32C): the rebuild when there is no manifest to update.
 */
async function listLiveManifest(staticBucket: Bucket, buildId: string): Promise<LiveManifest> {
  const [objects] = await staticBucket.getFiles();
  const files: Record<string, StagedFileEntry> = {};
  for (const o of objects) {
    if (o.name.startsWith("_state/")) continue;
    const meta = (o.metadata ?? {}) as { crc32c?: unknown; contentType?: unknown };
    files[o.name] = {
      type: typeof meta.contentType === "string" ? meta.contentType : contentTypeFor(o.name),
      hash: typeof meta.crc32c === "string" ? meta.crc32c : "",
    };
  }
  return { buildId, files };
}

/**
 * Delete the live manifest before live objects change: the manifest must
 * never claim more than is known about the bucket, or a change that stopped
 * halfway would leave objects no later prune finds.
 */
async function invalidateLiveManifest(staticBucket: Bucket): Promise<void> {
  await bucketWrite(staticBucket.name, () =>
    staticBucket.file(MANIFEST_KEY).delete({ ignoreNotFound: true }),
  );
}

async function writeLiveManifest(staticBucket: Bucket, manifest: LiveManifest): Promise<void> {
  await uploadBytes(
    staticBucket,
    MANIFEST_KEY,
    Buffer.from(JSON.stringify({ ...manifest, cachePolicyVersion: CACHE_POLICY_VERSION }), "utf8"),
    "application/json",
  );
}

/**
 * The staging slot a staged run filled, from its `publish_summary.location`
 * (`gs://<staging bucket>/_slots/a`). A run staged by an older release
 * recorded its own prefix there instead: it has no slot to copy from.
 */
function stagedSlotOf(location: string | null, h: BucketHandles, runId: string): string {
  const prefix = `gs://${h.stagingBucketName}/`;
  const slot = location?.startsWith(prefix) ? location.slice(prefix.length) : null;
  if (slot === null || !STAGING_SLOTS.some((s) => stagingSlotLocation(s) === slot)) {
    throw new Error(
      `static-publisher-gcs: staged run ${runId} recorded no staging slot (${JSON.stringify(location)}) — it was staged by an older Caelo release. Stage again, then Publish live.`,
    );
  }
  return slot;
}

/**
 * #1271 — put the build's referenced media and fonts under `prefix` in
 * `bucket`, skipping every path `present` says the destination already
 * serves. Each upload streams the file from its store.
 */
async function uploadMissingAssets(
  bucket: Bucket,
  prefix: string,
  references: AssetReferences,
  present: (path: string) => boolean,
): Promise<{ uploaded: number; skipped: number; inPrefix: ReadonlySet<string> }> {
  let uploaded = 0;
  let skipped = 0;
  const inPrefix = new Set<string>();
  await runBatched(uniqueAssets(references), PARALLEL_WRITES, async (asset) => {
    if (present(asset.path)) {
      skipped += 1;
      return;
    }
    inPrefix.add(asset.path);
    const absolutePath = assetSourcePath(references, asset);
    try {
      await uploadFile(bucket, {
        key: prefix + asset.path,
        sitePath: asset.path,
        absolutePath,
        contentType: contentTypeFor(asset.path),
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `static-publisher-gcs: the stored file of ${asset.path} is missing (${absolutePath}). Find it with list_missing_media and restore it, or remove it from the pages that use it, then Stage again.`,
        );
      }
      throw e;
    }
    uploaded += 1;
  });
  return { uploaded, skipped, inPrefix };
}

async function uploadFile(
  bucket: Bucket,
  args: {
    /** Object key in `bucket` (staging keys carry the `<runId>/` prefix). */
    key: string;
    /** Build-dir-relative path as the site serves it — drives the policy. */
    sitePath: string;
    absolutePath: string;
    contentType: string;
  },
): Promise<void> {
  await bucketWrite(bucket.name, () =>
    bucket.upload(args.absolutePath, {
      destination: args.key,
      contentType: args.contentType,
      // v0.2.85 — Cache-Control follows the content-type, not the key
      // extension, so bare-slug HTML pages get the same short
      // max-age + SWR as keyed `.html` files. The policy is keyed on the
      // site path, not the object key, so the staging `<runId>/` prefix
      // can't hide a content-hashed path.
      // #891 — and an SVG is served as a download (gcsObjectMetadata).
      metadata: gcsObjectMetadata(args.contentType, args.sitePath),
    }),
  );
}

async function readContentTypeOverrides(buildDir: string): Promise<Record<string, string>> {
  try {
    const body = await readFile(join(buildDir, "_content-types.json"), "utf8");
    return JSON.parse(body) as Record<string, string>;
  } catch {
    // Older generator runs without the sidecar — assume empty map +
    // fall back to extension-based content-type lookup.
    return {};
  }
}

/** Save `body` at `key` in one checked request; returns the entry it is live with. */
async function uploadBytes(
  bucket: Bucket,
  key: string,
  body: Buffer,
  contentType: string,
): Promise<StagedFileEntry> {
  const crc32c = crc32cBase64(body);
  await bucketWrite(bucket.name, () =>
    bucket.file(key).save(body, {
      contentType,
      resumable: false,
      validation: false,
      metadata: { cacheControl: cacheControlFor(key), crc32c },
    }),
  );
  return { type: contentType, hash: crc32c };
}

/**
 * Copy `from` to `to` server-side, at the bucket's pace and with retries,
 * and return the CRC32C Cloud Storage reports for the copy. #1877 — a copy
 * whose bytes are not the ones the staged manifest names (`expected`; null
 * for a media or font file, named by its hash) fails the Publish live: the
 * live manifest records what is live, never what a slot claims.
 */
async function copyVerified(
  bucketName: string,
  from: GcsFile,
  to: GcsFile,
  options: { contentType: string; metadata: Record<string, string> },
  expected: string | null,
): Promise<string> {
  const [, response] = await bucketWrite(bucketName, () => from.copy(to, options));
  const crc32c = (response as { resource?: { crc32c?: unknown } } | undefined)?.resource?.crc32c;
  if (typeof crc32c !== "string") {
    throw new Error(
      `static-publisher-gcs: Cloud Storage reported no CRC32C for the copy of ${from.name} to ${to.name}. Publish live again.`,
    );
  }
  if (expected !== null && crc32c !== expected) {
    throw new Error(
      `static-publisher-gcs: ${from.name} in the staging slot does not hold the bytes its manifest names (CRC32C ${crc32c}, not ${expected}): the slot is damaged. Stage again, then Publish live.`,
    );
  }
  return crc32c;
}

function cacheControlFor(key: string): string {
  if (isContentHashedPath(key)) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  if (key.endsWith(".html") || key === "index.html") {
    return HTML_CACHE_CONTROL;
  }
  if (key === "routing-manifest.json") {
    return "public, max-age=10";
  }
  if (key.endsWith(".json")) {
    return "public, max-age=60";
  }
  if (key === "robots.txt" || key === "sitemap.xml" || isSitemapPart(key)) {
    return "public, max-age=300";
  }
  // The WebSub hub fetches the feed right after the Publish live ping: a
  // cache must ask the bucket every time, or a copy it took just before the
  // publish answers the hub, and the ping is spent on the old feed
  // (docs/dev/search-engine-feed.md).
  if (key === FEED_FILE) {
    return "public, no-cache";
  }
  return "public, max-age=3600";
}
