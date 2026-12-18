// SPDX-License-Identifier: MPL-2.0

/**
 * v0.3.0 — Firebase Hosting static publisher.
 *
 * Used on `CAELO_PROVIDER=gcp-firebase` installs. Static site lives
 * on Firebase Hosting; admin + gateway stay on Cloud Run (no LB).
 * The Firebase Hosting REST API handles:
 *
 *   - Versioning: each Stage creates an immutable Hosting version
 *     containing the full file set.
 *   - Deduplication: Firebase's populateFiles API only requests
 *     uploads for files NOT already content-addressed in the site
 *     (sha256 of gzipped body). No manual CRC32C-manifest needed.
 *   - Staging (#1330): a Stage's version is finalized and never released —
 *     an unreleased version is served nowhere. The staging gateway serves
 *     the build behind the gate from a full mirror in the private staging
 *     bucket (staging-slots.ts), which the upload fills file by file as
 *     the generator writes it (only files that differ from the slot).
 *     There are no preview channels any more (#1331); those an older
 *     release left are deleted ({@link retireLegacyPreviewChannels}).
 *   - Epic #1872 — a Stage's version names only the files that Stage
 *     changed against the build staging served: it parks their bytes in
 *     Hosting, nothing else (the staging slot is the full build). Once a
 *     later Stage is recorded, it is deleted (retireStagedBuilds); Hosting
 *     keeps a deleted version's hashes reusable.
 *   - Publish live: the full version, made from the one the live channel
 *     serves — cloned, the delta to the staged build populated, checked and
 *     finalized with the live robots, security headers and gateway rewrite
 *     (firebase-live-version.ts, #1003: nothing is rebuilt). Its files and
 *     config come from the staged build's slot. Rollback re-releases the
 *     Hosting version a production run recorded.
 *
 * Auth: ADC via the Cloud Run service identity. The runSa needs
 * roles/firebasehosting.admin on the Firebase project — provisioned
 * by the gcp-firebase Pulumi stack.
 *
 * Env vars expected on the admin Cloud Run service (set by stack):
 *   - CAELO_FIREBASE_SITE — Firebase Hosting site ID
 *     (typically `<namePrefix>-site` e.g. `caelo-production-site`)
 *   - GOOGLE_CLOUD_PROJECT or CAELO_PROVIDER_PROJECT — GCP project id
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  FEED_FILE,
  PhaseTimer,
  parseSiteHeaderSet,
  parseStaticFilesManifest,
  type RobotsRules,
  runBatched,
  SECURITY_HEADERS_BUILD_FILE,
  SITE_DOCUMENT_PATH_PATTERN,
  type SiteHeaderSet,
  STATIC_FILES_MANIFEST_FILE,
  type StagedManifest,
  type StaticFileManifestEntry,
  stagedFileKey,
} from "@caelo-cms/shared";
import {
  type AssetReference,
  type AssetReferences,
  assetSourcePath,
  chunkedFileStream,
  chunkedStream,
  type DeployTarget,
  digestProfile,
  gzipHostingBytes,
  hostingGzipOf,
} from "@caelo-cms/static-generator";
import { bytesOfUpload, CPU_PARALLELISM, readBuildFiles, uniqueAssets } from "./build-files.js";
import { readFirebaseBuiltFile } from "./firebase-channel-file.js";
import {
  currentGatewayRewrite,
  hasCurrentGatewayRewrite,
  withCurrentGatewayRewrite,
} from "./firebase-gateway-rewrite.js";
import { buildFullVersion, listVersionFileMap } from "./firebase-live-version.js";
import {
  assertNotHostingReserved,
  type FirebaseCall,
  PARALLEL_POPULATES,
  POPULATE_BATCH,
  type PopulateFilesResponse,
  populateVersionFiles,
} from "./firebase-populate.js";
import { servedChannelFiles, syncFirebaseRedirects } from "./firebase-redirect-sync.js";
import { firebaseRedirectsFromFile } from "./firebase-redirects.js";
import {
  type FirebaseHeaderEntry,
  type FirebaseVersionConfig,
  hasCurrentFixedHeaders,
  VERSION_CONFIG_HEADERS,
  withCurrentFixedHeaders,
} from "./firebase-version-headers.js";
import { retryingWrite } from "./provider-writes.js";
import {
  type CarriedFile,
  GcsSlotSync,
  readStagedSlotManifest,
  stagedSlotFiles,
  stagingBucket,
  stagingSlotObjects,
} from "./staging-slots.js";
import { contentTypeFor } from "./static-file-policy.js";
import type {
  BuildUpload,
  BuildUploadFile,
  PromoteSummary,
  PublishSummary,
  StaticPublisher,
} from "./static-publisher.js";
import { UploadLanes } from "./upload-lanes.js";

const FIREBASE_HOSTING_API = "https://firebasehosting.googleapis.com/v1beta1";
/**
 * Uploads to Hosting in flight at once, across every batch of a build.
 * #1877 — firebase-tools' number (50 before): after a header change every
 * page is a new file, one POST each, so this is what bounds the upload.
 */
export const PARALLEL_UPLOADS = 200;
/** Files of the live channel read at once (a plugin-data build). */
const PARALLEL_LIVE_READS = 50;
export function siteName(): string {
  const site = process.env.CAELO_FIREBASE_SITE;
  if (!site) {
    throw new Error(
      "static-publisher-firebase: CAELO_FIREBASE_SITE not set. The gcp-firebase Pulumi stack must set this env var on the admin Cloud Run service.",
    );
  }
  return site;
}

/**
 * An ADC access token for a run of requests, asked for before each one.
 *
 * A token taken once and kept for a whole build expired mid-upload: the
 * metadata server hands out the token it caches, which can be minutes
 * from its expiry, and a six-minute build then failed in `populateFiles`
 * with 401 ACCESS_TOKEN_EXPIRED (#1632). One client serves the run, and
 * google-auth-library returns its cached token until it is within its
 * eager-refresh threshold of expiring (five minutes by default), then
 * fetches a new one — so a token handed out is never close to expiry.
 * Calls while a fetch is in flight share it: when the refresh is due,
 * fifty parallel uploads ask the metadata server once.
 *
 * Every run of requests that can take minutes holds one: the build upload,
 * Publish live and rollback (a full file listing, `populateFiles`, the
 * lease fence, the release) and the plugin-data release.
 */
export type AccessToken = () => Promise<string>;

/** The {@link AccessToken} of the admin's service identity for `scopes`. */
export async function googleAccessToken(
  scopes: readonly string[] = ["https://www.googleapis.com/auth/firebase.hosting"],
): Promise<AccessToken> {
  // On Cloud Run ADC picks up the service account identity automatically.
  // Lazy-import so self-hosted installs don't pull the dep.
  const { GoogleAuth } = await import("google-auth-library");
  const client = await new GoogleAuth({ scopes: [...scopes] }).getClient();
  let inFlight: Promise<string> | null = null;
  return () => {
    inFlight ??= client
      .getAccessToken()
      .then((t) => {
        if (!t.token) {
          throw new Error("static-publisher-firebase: failed to obtain ADC access token");
        }
        return t.token;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}

/**
 * One ADC access token, for a call that ends within seconds (one request,
 * or a custom-domain change and its one-minute operation poll). A run that
 * can take minutes holds a {@link googleAccessToken} instead (#1632).
 */
export async function googleAuthToken(
  scopes: readonly string[] = ["https://www.googleapis.com/auth/firebase.hosting"],
): Promise<string> {
  return (await googleAccessToken(scopes))();
}

/**
 * Response header that keeps a non-indexable target (staging) out of
 * search engines at the serving layer — CMS_REQUIREMENTS §16.5, same
 * rule as the Caddy staging vhost. The generator no longer bakes the
 * env's `noindex` into page HTML (a staging build is what production
 * gets), so on Firebase this version-config header is what marks a
 * staging version non-indexable — together with its robots.txt.
 */
const ROBOTS_HEADER = "X-Robots-Tag";

function isRobotsHeaderEntry(entry: FirebaseHeaderEntry): boolean {
  return Object.keys(entry.headers ?? {}).some(
    (k) => k.toLowerCase() === ROBOTS_HEADER.toLowerCase(),
  );
}

/**
 * Return `config` with its env-level robots header set for `robots`:
 * every X-Robots-Tag entry is dropped, and a `noindex` target gets one
 * covering every path. Promote and rollback pass the SOURCE version's
 * config through this with the DESTINATION target — that is how a
 * staging version's `noindex` header stays out of the live release
 * while its rewrites + cache headers carry over unchanged.
 */
export function withTargetRobotsHeader(
  config: FirebaseVersionConfig,
  robots: "index" | "noindex",
): FirebaseVersionConfig {
  const kept = (config.headers ?? []).filter((e) => !isRobotsHeaderEntry(e));
  const headers =
    robots === "noindex"
      ? [...kept, { glob: "**", headers: { [ROBOTS_HEADER]: "noindex" } }]
      : kept;
  return { ...config, headers };
}

/**
 * #1454 — the entry with a build's page headers. It belongs to the build (a
 * CSP names what that build ships), so a promote or rollback keeps it from
 * the version it copies, and a version from before it simply has none.
 */
export function siteHeaderEntry(set: SiteHeaderSet): FirebaseHeaderEntry {
  return { regex: SITE_DOCUMENT_PATH_PATTERN, headers: set.headers };
}

/**
 * Gzip in-memory bytes the way Hosting stores them and hash the result:
 * Hosting keys every file by the sha256 of its gzipped body. Every file of a
 * build passes here (#1271), and `releaseAsTarget` patches robots.txt with
 * it. #1875 — one call at the hosting level (`gzipHostingBytes`), whose one
 * result is both hashed and uploaded.
 */
function gzipAndHashBytes(input: Buffer): { body: Buffer; sha256: string } {
  const gz = gzipHostingBytes(input);
  const body = Buffer.from(gz.buffer, gz.byteOffset, gz.byteLength);
  const sha256 = createHash("sha256").update(body).digest("hex");
  return { body, sha256 };
}

interface CreateVersionResponse {
  name: string; // "sites/<site>/versions/<versionId>"
}
/**
 * A non-2xx answer from the Firebase Hosting REST API. Carries the HTTP
 * status so callers can branch on it (the custom-domain reconnect treats
 * 404 on DELETE as "already gone" and 409 on create as "soft-deleted —
 * undelete instead").
 */
export class FirebaseHostingHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "FirebaseHostingHttpError";
  }
}

export async function firebaseFetch<T>(
  path: string,
  init: RequestInit & { body?: BodyInit; token?: string } = {},
): Promise<T> {
  const token = init.token ?? (await googleAuthToken());
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (!headers["Content-Type"] && init.body && typeof init.body === "string") {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${FIREBASE_HOSTING_API}/${path.replace(/^\/+/, "")}`, {
    ...init,
    headers,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new FirebaseHostingHttpError(
      res.status,
      `firebase-hosting ${path} → ${res.status} ${res.statusText}: ${detail}`,
    );
  }
  // DELETE answers may carry an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Upload a single gzipped file to the version's signed upload URL.
 * Firebase Hosting's upload endpoint accepts the gzipped body
 * keyed by the sha256 hash returned from populateFiles. #1877 — retried
 * when Hosting answers 429, 408 or 5xx or the connection drops
 * (firebase-tools retries 5 times), with a token asked for per attempt.
 */
async function uploadGzippedFile(
  uploadUrlBase: string,
  sha256: string,
  body: Buffer,
  token: AccessToken,
): Promise<void> {
  await retryingWrite(async () => {
    const res = await fetch(`${uploadUrlBase}/${sha256}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await token()}`,
        "Content-Type": "application/octet-stream",
      },
      // Convert Buffer → Uint8Array to satisfy the fetch BodyInit shape.
      body: new Uint8Array(body),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new FirebaseHostingHttpError(
        res.status,
        `firebase-hosting upload ${sha256} → ${res.status}: ${detail}`,
      );
    }
  });
}

/**
 * Epic #1872 — the files of a build the version config is made from: every
 * Stage's version names them, whether the Stage changed them or not.
 */
const SITE_FILES = ["_redirects", STATIC_FILES_MANIFEST_FILE, SECURITY_HEADERS_BUILD_FILE] as const;

/** Every channel an older Stage created is named `runid-<runId>`; nothing else is. */
const RUN_CHANNEL_PREFIX = "runid-";

async function versionConfig(
  site: string,
  versionName: string,
  token: AccessToken,
): Promise<FirebaseVersionConfig> {
  const versionId = versionName.split("/").pop() ?? "";
  const version = await firebaseFetch<{ config?: FirebaseVersionConfig }>(
    `sites/${site}/versions/${versionId}`,
    { token: await token() },
  );
  return version.config ?? {};
}

/** The URL of the site's live channel (what visitors are served). */
export async function firebaseLiveChannelUrl(): Promise<string> {
  const channel = await firebaseFetch<{ url?: string }>(`sites/${siteName()}/channels/live`);
  if (!channel.url) {
    throw new Error(
      `firebase-hosting: the live channel of site ${siteName()} reported no url — nothing has been published live yet`,
    );
  }
  return channel.url;
}

/** One file of a Hosting version: its path (`/about/index.html`) and content hash. */
interface VersionFileEntry {
  readonly path: string;
  readonly hash: string;
}

/**
 * A version's files as Caelo named them: {@link listVersionFileMap}, the one
 * listing every comparison and copy reads, which leaves Hosting's reserved
 * `/__/` paths out (a rollback or a plugin-data release that named them
 * again would be refused, firebase-populate.ts).
 */
async function listVersionFiles(
  site: string,
  versionId: string,
  token: AccessToken,
): Promise<VersionFileEntry[]> {
  const files = await listVersionFileMap(
    async (path, init) => firebaseFetch(path, { ...init, token: await token() }),
    site,
    `sites/${site}/versions/${versionId}`,
  );
  return [...files].map(([path, hash]) => ({ path, hash }));
}

/** The version the live channel's latest release points at, or null. */
async function liveChannelVersion(site: string, token: AccessToken): Promise<string | null> {
  type Release = { type?: string; version?: { name?: string } };
  const r = await firebaseFetch<{ releases?: Release[] }>(
    `sites/${site}/channels/live/releases?pageSize=1`,
    { token: await token() },
  );
  const head = r.releases?.[0];
  if (!head || head.type === "SITE_DISABLE") return null;
  return head.version?.name ?? null;
}

/**
 * Whether the live release's config is what this release writes: its
 * `/api/**` rewrite names the gateway the admin's env names now
 * (`CAELO_GATEWAY_SERVICE`, #1380) and it carries the current fixed headers
 * (hasCurrentFixedHeaders — a release before the whole-path patterns sent
 * nosniff only on `/` and no SVG CSP). Null when nothing is live. One
 * channel read and one version read.
 */
export async function liveReleaseConfigIsCurrent(): Promise<boolean | null> {
  const site = siteName();
  const token = await googleAccessToken();
  const live = await liveChannelVersion(site, token);
  if (live === null) return null;
  const config = await versionConfig(site, live, token);
  return hasCurrentGatewayRewrite(config) && hasCurrentFixedHeaders(config);
}

/**
 * #1155 — release `liveVersionName` again with `files` replaced: same
 * config (headers, redirects, rewrites) verbatim except the `/api/**`
 * rewrite, which names the current gateway (withCurrentGatewayRewrite,
 * #1328), and the fixed headers, which are the current ones
 * (withCurrentFixedHeaders); same files by hash except the replaced ones,
 * which are the only uploads.
 */
async function releasePluginDataVersion(args: {
  site: string;
  token: AccessToken;
  liveVersionName: string;
  files: ReadonlyMap<string, Buffer>;
  /** See StaticPublisher.publishPluginData. */
  beforeRelease?: () => Promise<void>;
}): Promise<{ versionName: string; uploadedCount: number; skippedUnchangedCount: number }> {
  const { site, token } = args;
  const liveVersionId = args.liveVersionName.split("/").pop() ?? "";
  const allFiles = await listVersionFiles(site, liveVersionId, token);
  const filesMap: Record<string, string> = {};
  for (const f of allFiles) filesMap[f.path] = f.hash;
  const replaced = new Map<string, Buffer>();
  for (const [path, body] of args.files) {
    const key = `/${path}`;
    if (!(key in filesMap)) {
      throw new Error(
        `firebase publisher: ${path} is not a file of the live version ${args.liveVersionName} — a plugin-data build only replaces files the build has`,
      );
    }
    const { body: gzipped, sha256 } = gzipAndHashBytes(body);
    filesMap[key] = sha256;
    replaced.set(sha256, gzipped);
  }
  const created = await firebaseFetch<CreateVersionResponse>(`sites/${site}/versions`, {
    method: "POST",
    body: JSON.stringify({
      config: withCurrentGatewayRewrite(
        withCurrentFixedHeaders(await versionConfig(site, args.liveVersionName, token)),
      ),
    }),
    token: await token(),
  });
  const versionName = created.name;
  const versionId = versionName.split("/").pop() ?? "";
  const populate = await populateAll(site, versionId, filesMap, token);
  const toUpload = [...replaced.entries()].filter(([hash]) => populate.required.has(hash));
  await runBatched(toUpload, PARALLEL_UPLOADS, async ([hash, gzipped]) => {
    await uploadGzippedFile(populate.uploadUrl, hash, gzipped, token);
  });
  await firebaseFetch(`sites/${site}/versions/${versionId}?updateMask=status`, {
    method: "PATCH",
    body: JSON.stringify({ status: "FINALIZED" }),
    token: await token(),
  });
  await args.beforeRelease?.();
  await firebaseFetch(`sites/${site}/releases?versionName=${versionName}`, {
    method: "POST",
    body: JSON.stringify({ message: "Caelo: plugin data (#1155)" }),
    token: await token(),
  });
  return {
    versionName,
    uploadedCount: toUpload.length,
    skippedUnchangedCount: Object.keys(filesMap).length - toUpload.length,
  };
}

/**
 * Release a copy of `sourceVersionName` on the live channel, rewritten
 * for `target`: same files except robots.txt (the target's policy, with
 * the `Sitemap:` line when the version carries a sitemap.xml), same
 * config except the env-level robots header (see
 * withTargetRobotsHeader) and the current fixed headers (see
 * withCurrentFixedHeaders — a version from before #891 lacks the SVG CSP,
 * one from before the whole-path patterns has entries Hosting matched only
 * on `/` or never) and
 * the `/api/**` rewrite to the current gateway (withCurrentGatewayRewrite —
 * a version from before #1328 names the service that is now the
 * MCP-Auth-Proxy). Page HTML + sitemap.xml are reused by hash —
 * the generator renders them env-independently.
 */
async function releaseAsTarget(args: {
  site: string;
  token: AccessToken;
  sourceVersionName: string;
  sourceConfig: FirebaseVersionConfig;
  target: DeployTarget;
  siteBaseUrl: string;
  /** #1706 — the robots.txt rules of the build being released. */
  robotsRules: RobotsRules;
  /** See StaticPublisher.promoteToProduction. */
  beforeRelease?: () => Promise<void>;
}): Promise<{ versionName: string; uploadedCount: number; skippedUnchangedCount: number }> {
  const { site, token } = args;
  const sourceVersionId = args.sourceVersionName.split("/").pop() ?? "";

  // Every path is needed so the new version is identical except for the
  // patched robots.txt.
  const allFiles = await listVersionFiles(site, sourceVersionId, token);

  const { buildRobotsTxtWithSitemap, extraSitemapFiles } = await import(
    "@caelo-cms/static-generator"
  );
  const robotsBody = buildRobotsTxtWithSitemap(
    args.target.robotsDefault,
    args.siteBaseUrl,
    {
      sitemap: allFiles.some((f) => f.path === "/sitemap.xml"),
      feed: allFiles.some((f) => f.path === `/${FEED_FILE}`),
      extraSitemaps: extraSitemapFiles((rel) => allFiles.some((f) => f.path === `/${rel}`)),
    },
    args.robotsRules,
  );
  const { body: robotsGzipped, sha256: robotsSha256 } = gzipAndHashBytes(
    Buffer.from(robotsBody, "utf-8"),
  );
  const filesMap: Record<string, string> = {};
  for (const f of allFiles) filesMap[f.path] = f.hash;
  filesMap["/robots.txt"] = robotsSha256;

  const created = await firebaseFetch<CreateVersionResponse>(`sites/${site}/versions`, {
    method: "POST",
    body: JSON.stringify({
      config: withCurrentGatewayRewrite(
        withCurrentFixedHeaders(
          withTargetRobotsHeader(args.sourceConfig, args.target.robotsDefault),
        ),
      ),
    }),
    token: await token(),
  });
  const versionName = created.name;
  const versionId = versionName.split("/").pop() ?? "";

  // populateFiles — the server returns which hashes still need upload.
  // That is at most the patched robots.txt: every other file is already
  // content-addressed in the site's storage from the staging upload.
  const populate = await populateAll(site, versionId, filesMap, token);
  const required = populate.required;
  if (required.has(robotsSha256)) {
    await uploadGzippedFile(populate.uploadUrl, robotsSha256, robotsGzipped, token);
  }

  await firebaseFetch(`sites/${site}/versions/${versionId}?updateMask=status`, {
    method: "PATCH",
    body: JSON.stringify({ status: "FINALIZED" }),
    token: await token(),
  });
  await args.beforeRelease?.();
  await firebaseFetch(`sites/${site}/releases?versionName=${versionName}`, {
    method: "POST",
    body: JSON.stringify({}),
    token: await token(),
  });
  return {
    versionName,
    uploadedCount: required.size,
    skippedUnchangedCount: Object.keys(filesMap).length - required.size,
  };
}

export { PARALLEL_POPULATES, POPULATE_BATCH };

/**
 * Gzipped bytes a batch reaches before it is told to Hosting even with
 * fewer than {@link POPULATE_BATCH} files, so a batch of large pages starts
 * uploading early instead of waiting for a thousand of them.
 */
const POPULATE_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * #1884 — tell Hosting every file of a new version that copies files it
 * already stores (rollback, a plugin-data release), in batches (see
 * {@link populateVersionFiles}, which the redirect sync uses too). Returns
 * the upload URL and every hash Hosting still needs.
 *
 * Still one entry per file: a one-page change at 50,000 pages is 50 calls.
 * Publish live makes its version by clone and delta instead
 * (firebase-live-version.ts); a rollback and a plugin-data release are rare
 * enough to keep this.
 */
async function populateAll(
  site: string,
  versionId: string,
  filesMap: Readonly<Record<string, string>>,
  token: AccessToken,
): Promise<{ uploadUrl: string; required: ReadonlySet<string> }> {
  const { uploadUrl, required } = await populateVersionFiles({
    call: async (path, init) => firebaseFetch(path, { ...init, token: await token() }),
    site,
    versionId,
    files: Object.entries(filesMap),
  });
  if (uploadUrl === null) {
    throw new Error(
      `static-publisher-firebase: version ${versionId} was populated with no file. A build always has files: Stage again.`,
    );
  }
  return { uploadUrl, required };
}

/**
 * Gzipped bytes the upload holds at once: the batch being filled, the
 * batches waiting for their `populateFiles` answer and the files waiting to
 * be uploaded. `put` waits while the upload holds more, so its memory is
 * bounded whatever the size of the site, and the generator (whose files the
 * upload acknowledges once it holds them) composes ahead by at most this.
 */
const HELD_BYTES = 32 * 1024 * 1024;

/** A built file gzipped and waiting for its batch's `populateFiles`. */
interface PendingFile {
  readonly path: string;
  readonly sha256: string;
  /**
   * The gzipped bytes; null for a file kept from the build staging serves
   * (#1881): Hosting knows it by its hash, and the bytes are read from the
   * served slot only when Hosting says it lacks them.
   */
  readonly gzipped: Buffer | null;
}

/**
 * #1271 — a Hosting version filled while the generator writes the build.
 *
 * Created at the start without config (as firebase-tools does); every
 * served file is gzipped + hashed as it arrives and told to Hosting in
 * batches of up to {@link POPULATE_BATCH} (`populateFiles`). The files of a
 * batch Hosting lacks are uploaded as soon as its answer is in. The media
 * and fonts the build references are named by their stored gzip hash and
 * streamed from their store only when Hosting lacks them. {@link finish}
 * sets the site config — the redirects need every served path — and
 * finalizes the version.
 *
 * #1877 — nothing waits for a batch. `put` returns once the file is in a
 * batch; batches are told to Hosting {@link PARALLEL_POPULATES} at a time
 * and their uploads run {@link PARALLEL_UPLOADS} at a time across all
 * batches, while the generator composes the next pages. Memory: at most
 * {@link HELD_BYTES} of gzipped files, plus the staging slot's writes in
 * flight, whatever the site's size. The first failure fails the next `put`
 * and {@link finish}.
 *
 * Epic #1872 — a Stage's build can start from the one staging serves
 * ({@link startFrom}): it then puts what changed and names what it removed.
 * The staging slot carries the rest over without a call per file
 * (staging-slots.ts). A Stage's version names only what the Stage changed
 * against the build staging serves: what it put, what it kept from a
 * stopped Stage, the media and fonts that build did not have, and the three
 * site files the config is made from ({@link #nameSiteFiles}). A file kept
 * or carried from the served build is not named: the version only parks
 * new bytes in Hosting, and Publish live makes the full version from the
 * live one and the staging slot (firebase-live-version.ts). Any other
 * target's version (a dev build) names every file it was given.
 */
class FirebaseBuildUpload implements BuildUpload {
  readonly #site: string;
  /** Asked before every request: a build outlasts one token (#1632). */
  readonly #token: AccessToken;
  readonly #versionName: string;
  readonly #versionId: string;
  readonly #paths = new Set<string>();
  /** Epic #1872 — the paths this version names (a Stage's: only what it changed). */
  readonly #named = new Set<string>();
  /** #1883 — files kept from a stopped Stage: their bytes are in the slot being filled. */
  readonly #keptHere = new Set<string>();
  /** Hashes this version uploads, uploaded, or Hosting said it has. */
  readonly #claimed = new Set<string>();
  #batch: PendingFile[] = [];
  /** Gzipped bytes of the batch being filled. */
  #batchBytes = 0;
  /** Gzipped bytes held: see {@link HELD_BYTES}. */
  #heldBytes = 0;
  /** Callers of `put` waiting for held bytes to go. */
  readonly #waitingForRoom: (() => void)[] = [];
  /** Every batch told to Hosting and not yet uploaded. */
  readonly #inFlight = new Set<Promise<void>>();
  readonly #populates = new UploadLanes(PARALLEL_POPULATES);
  readonly #uploads = new UploadLanes(PARALLEL_UPLOADS);
  #failure: Error | null = null;
  #uploaded = 0;
  #redirectsFile: string | null = null;
  /** #1461 — the build's static files; their Content-Types ride the version config. */
  #staticFiles: readonly StaticFileManifestEntry[] | null = null;
  #siteHeaders: SiteHeaderSet | null = null;
  #references: AssetReferences | null = null;
  #state: "open" | "finished" | "aborted" = "open";
  /** #1330 — a Stage's mirror into the staging slot it fills; null for other targets. */
  readonly #slot: GcsSlotSync | null;
  /** #1883 — the run whose build this is: the slot's checkpoints name it for its files. */
  readonly #runId: string;
  /**
   * Epic #1872 — a Stage's deletion of the preview channels older releases
   * left (#1331), started when the upload opens so it runs beside the
   * build: {@link legacyPreviewsLeft} waits for it before the Stage counts.
   */
  #previews: Promise<readonly { readonly channel: string; readonly error: string }[]> | null = null;

  private constructor(
    site: string,
    token: AccessToken,
    versionName: string,
    slot: GcsSlotSync | null,
    runId: string,
  ) {
    this.#runId = runId;
    this.#site = site;
    this.#token = token;
    this.#versionName = versionName;
    this.#versionId = versionName.split("/").pop() ?? "";
    this.#slot = slot;
  }

  /**
   * Create the (empty) version the build goes into. A staging build also
   * opens the sync of the staging slot `servedStagingLocation` does not name.
   */
  static async open(args: {
    runId: string;
    target: DeployTarget;
    servedStagingLocation: string | null;
  }): Promise<FirebaseBuildUpload> {
    const site = siteName();
    const token = await googleAccessToken();
    const bucket = args.target.env === "staging" ? await stagingBucket() : null;
    const slot = bucket
      ? await GcsSlotSync.open(bucket, args.servedStagingLocation, stagingSlotObjects(bucket))
      : null;
    const created = await firebaseFetch<CreateVersionResponse>(`sites/${site}/versions`, {
      method: "POST",
      body: JSON.stringify({}),
      token: await token(),
    });
    const upload = new FirebaseBuildUpload(site, token, created.name, slot, args.runId);
    if (args.target.env === "staging") upload.#startRetiringPreviews();
    return upload;
  }

  #startRetiringPreviews(): void {
    const retiring = retireLegacyPreviewChannels();
    // Told where it is awaited (legacyPreviewsLeft); never as an unhandled rejection.
    retiring.catch(() => undefined);
    this.#previews = retiring;
  }

  /**
   * #1331 — the preview channels of older releases still there after this
   * Stage deleted them: waits for the deletion started when the upload
   * opened, or starts it now. Rejects when the channels could not be listed.
   */
  legacyPreviewsLeft(): Promise<readonly { readonly channel: string; readonly error: string }[]> {
    if (this.#previews === null) this.#startRetiringPreviews();
    return this.#previews as Promise<
      readonly { readonly channel: string; readonly error: string }[]
    >;
  }

  describe(references: AssetReferences): void {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    this.#references = references;
  }

  /** #1881 — the build staging serves now: a kept file is named by its hash, its slot copy copied. */
  get keepsFrom(): string | null {
    return this.#slot?.servedRunId ?? null;
  }

  /**
   * #1881 — take `relPath` over from the build staging serves: its slot
   * copy server-side, and the version names it by the hash the served
   * manifest holds (Hosting's own key, the SHA-256 of its gzip), so neither
   * its bytes nor a gzip pass the admin unless Hosting lacks them.
   */
  /** #1883 — the served build's run and a stopped Stage's runs whose files the slot holds. */
  get keepsFromRuns(): readonly string[] {
    const served = this.#slot?.servedRunId;
    return [...(served ? [served] : []), ...(this.#slot?.partialRuns ?? [])];
  }

  async checkpoint(opts: { readonly final: boolean }): Promise<void> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    await this.#slot?.checkpoint(opts);
  }

  /**
   * Epic #1872 — the build is the one staging serves, except what is put,
   * kept or removed. Only a Stage has such a build: the staging slots hold
   * its file list and its bytes.
   */
  async startFrom(baseRunId: string): Promise<boolean> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    return this.#slot?.startFrom(baseRunId) ?? false;
  }

  async readBase(relPath: string): Promise<Uint8Array | null> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    const slot = this.#slot;
    if (!slot) {
      throw new Error("static-publisher-firebase: only a Stage starts from a build and reads it");
    }
    return slot.readServed(relPath);
  }

  async remove(relPath: string): Promise<void> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    const slot = this.#slot;
    if (!slot) {
      throw new Error(
        "static-publisher-firebase: only a Stage starts from a build and removes files from it",
      );
    }
    slot.remove(relPath);
  }

  /**
   * Epic #1872 — name the site files the version config is made from
   * (`_redirects`, the static files' manifest, the security headers) when
   * the build took them over unchanged: the version then says which files
   * its config came from, and is never a version of no file. Each by the
   * hash the served manifest holds; Hosting has their bytes, and one it
   * lost is read from the served slot. Three entries at most, whatever the
   * site's size.
   */
  async #nameSiteFiles(carried: readonly CarriedFile[]): Promise<void> {
    const slot = this.#slot;
    if (!slot) return;
    const carriedHash = new Map(carried.map(([path, entry]) => [path, entry.hash]));
    for (const path of SITE_FILES) {
      if (this.#named.has(path) || !slot.has(path)) continue;
      const hash = carriedHash.get(path) ?? slot.servedEntry(path).hash;
      this.#name({ path, sha256: hash, gzipped: null });
    }
    await this.#drain();
  }

  /** Put `file` into the batch being filled, as a file this version names. */
  #name(file: PendingFile): void {
    this.#named.add(file.path);
    this.#batch.push(file);
    this.#batchBytes += file.gzipped?.byteLength ?? 0;
    if (this.#batch.length >= POPULATE_BATCH || this.#batchBytes >= POPULATE_BATCH_BYTES) {
      this.#launch();
    }
  }

  /**
   * A site file the version config is made from (`_redirects`, the static
   * files' manifest, the security headers): what the build put, or, when it
   * took the file over unchanged from the build it started from, the served
   * slot's copy; null when the build has no such file.
   */
  async #siteFile<T>(
    put: T | null,
    relPath: string,
    parse: (text: string) => T,
  ): Promise<T | null> {
    if (put !== null) return put;
    const slot = this.#slot;
    if (!slot || this.#paths.has(relPath) || !slot.has(relPath)) return null;
    return parse((await slot.servedBytes(relPath)).toString("utf8"));
  }

  async keep(relPath: string, runId?: string): Promise<void> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    const slot = this.#slot;
    if (!slot) throw new Error("static-publisher-firebase: only a Stage keeps files");
    if (this.#paths.has(relPath)) {
      throw new Error(`static-publisher-firebase: ${relPath} was written twice`);
    }
    this.#paths.add(relPath);
    // #1883 — a file of a stopped Stage is in the slot being filled already.
    const fromStopped = runId !== undefined && runId !== slot.servedRunId;
    if (fromStopped) this.#keptHere.add(relPath);
    const entry =
      fromStopped && runId !== undefined
        ? await slot.keepTaken(relPath, runId)
        : await slot.keep(relPath);
    // Epic #1872 — a file of the served build is not a change: the version
    // does not name it. A stopped Stage's file is one (its bytes may be new
    // to Hosting).
    if (fromStopped) this.#name({ path: relPath, sha256: entry.hash, gzipped: null });
  }

  async put(file: BuildUploadFile): Promise<void> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    if (this.#paths.has(file.relPath)) {
      throw new Error(`static-publisher-firebase: ${file.relPath} was written twice`);
    }
    this.#paths.add(file.relPath);
    const raw = bytesOfUpload(file.body);
    // The redirects ride the version config, built at finish().
    if (file.relPath === "_redirects") this.#redirectsFile = raw.toString("utf8");
    if (file.relPath === STATIC_FILES_MANIFEST_FILE) {
      this.#staticFiles = parseStaticFilesManifest(raw.toString("utf8"));
    }
    if (file.relPath === SECURITY_HEADERS_BUILD_FILE) {
      this.#siteHeaders = parseSiteHeaderSet(raw.toString("utf8"));
    }
    const { body, sha256 } = gzipAndHashBytes(raw);
    // #1330 — the slot keeps the plain bytes; the gzip hash names them.
    // #1877 — saved in one request with their CRC32C, which Cloud Storage
    // checks; the storage library does not hash them a second time.
    const type = file.contentType ?? contentTypeFor(file.relPath);
    await this.#slot?.takeBytes(
      file.relPath,
      { type, hash: sha256 },
      raw,
      { contentType: type },
      this.#runId,
    );
    await this.#room(body.byteLength);
    this.#heldBytes += body.byteLength;
    this.#name({ path: file.relPath, sha256, gzipped: body });
  }

  /**
   * Wait until `size` more gzipped bytes fit in {@link HELD_BYTES}. The batch
   * being filled is told to Hosting first when it is all that stands in
   * the way: only a batch on its way frees bytes.
   */
  async #room(size: number): Promise<void> {
    while (this.#failure === null && this.#heldBytes > 0 && this.#heldBytes + size > HELD_BYTES) {
      if (this.#batch.length > 0) this.#launch();
      await new Promise<void>((r) => this.#waitingForRoom.push(r));
    }
    if (this.#failure) throw this.#failure;
  }

  /** `size` gzipped bytes are no longer held. */
  #release(size: number): void {
    this.#heldBytes -= size;
    for (const w of this.#waitingForRoom.splice(0)) w();
  }

  #fail(e: unknown): void {
    this.#failure ??= e instanceof Error ? e : new Error(String(e));
    for (const w of this.#waitingForRoom.splice(0)) w();
  }

  /** Tell Hosting about the batch being filled and upload what it lacks, without waiting. */
  #launch(): void {
    const batch = this.#batch;
    this.#batch = [];
    this.#batchBytes = 0;
    if (batch.length === 0) return;
    const job: Promise<void> = this.#sendBatch(batch)
      .catch((e: unknown) => this.#fail(e))
      .finally(() => this.#inFlight.delete(job));
    this.#inFlight.add(job);
  }

  /**
   * Tell Hosting about `batch` and upload what it lacks. This owns `batch`
   * ({@link #launch} handed it over) and takes each file out of it when it
   * releases the file's bytes, so {@link HELD_BYTES} counts every gzipped
   * body still referenced, not only those still uploading.
   */
  async #sendBatch(batch: PendingFile[]): Promise<void> {
    let populated: { required: Set<string>; uploadUrl: string };
    try {
      populated = await this.#populates.run(() =>
        this.#populate(batch.map((f) => [f.path, f.sha256])),
      );
    } catch (e) {
      // A failed batch lets its bytes go too: the upload is failed anyway.
      for (const f of batch.splice(0)) this.#release(f.gzipped?.byteLength ?? 0);
      throw e;
    }
    // One upload per distinct hash Hosting lacks (two pages can be the same
    // bytes); every other file's bytes go now.
    const toUpload = new Map<string, PendingFile>();
    for (const f of batch.splice(0)) {
      if (populated.required.has(f.sha256) && !toUpload.has(f.sha256)) {
        toUpload.set(f.sha256, f);
      } else this.#release(f.gzipped?.byteLength ?? 0);
    }
    await Promise.all(
      [...toUpload.values()].map((f) =>
        this.#uploads
          .run(async () => {
            if (this.#failure) throw this.#failure;
            // #1881 — a kept file Hosting no longer has: its bytes from the
            // served slot, gzipped as when it was built.
            const gzipped = f.gzipped ?? (await this.#keptBytes(f));
            await uploadGzippedFile(populated.uploadUrl, f.sha256, gzipped, this.#token);
            this.#uploaded += 1;
          })
          .finally(() => this.#release(f.gzipped?.byteLength ?? 0)),
      ),
    );
  }

  /** #1881 — a kept file's gzipped bytes, read from the served slot; checked against its hash. */
  async #keptBytes(f: PendingFile): Promise<Buffer> {
    const slot = this.#slot;
    if (!slot) throw new Error("static-publisher-firebase: only a Stage keeps files");
    const { body, sha256 } = gzipAndHashBytes(
      this.#keptHere.has(f.path) ? await slot.bytesHere(f.path) : await slot.servedBytes(f.path),
    );
    if (sha256 !== f.sha256) {
      throw new Error(
        `static-publisher-firebase: the served copy of ${f.path} no longer hashes to what its manifest says. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
      );
    }
    return body;
  }

  /**
   * One `populateFiles` call; returns the hashes Hosting still needs that
   * no other batch of this version uploads, and the upload URL this call
   * answered with (the batch's uploads go there). Calls run concurrently;
   * each answer is claimed in one synchronous step after its await, so a
   * hash two batches carry is uploaded by the first answer only.
   */
  async #populate(
    files: readonly (readonly [string, string])[],
  ): Promise<{ required: Set<string>; uploadUrl: string }> {
    if (files.length > POPULATE_BATCH) {
      throw new Error(
        `static-publisher-firebase: a populateFiles call of ${files.length} files exceeds Hosting's ${POPULATE_BATCH}`,
      );
    }
    const filesMap: Record<string, string> = {};
    // Firebase expects paths to start with `/` (e.g. "/about"). Never one of
    // Hosting's own `/__/` paths: the listing Publish live compares leaves
    // them out (firebase-populate.ts).
    for (const [path, sha] of files) {
      assertNotHostingReserved(`/${path}`);
      filesMap[`/${path}`] = sha;
    }
    // #1877 — retried like an upload: Hosting answers 429 under load.
    const populate = await retryingWrite(async () =>
      firebaseFetch<PopulateFilesResponse>(
        `sites/${this.#site}/versions/${this.#versionId}:populateFiles`,
        { method: "POST", body: JSON.stringify({ files: filesMap }), token: await this.#token() },
      ),
    );
    if (!populate.uploadUrl) {
      throw new Error("static-publisher-firebase: populateFiles returned no upload URL");
    }
    const required = new Set<string>();
    for (const h of populate.uploadRequiredHashes ?? []) {
      if (!this.#claimed.has(h)) required.add(h);
    }
    for (const [, sha] of files) this.#claimed.add(sha);
    return { required, uploadUrl: populate.uploadUrl };
  }

  /** Every batch told to Hosting and uploaded; throws the first failure. */
  async #drain(): Promise<void> {
    this.#launch();
    while (this.#inFlight.size > 0) await Promise.all(this.#inFlight);
    if (this.#failure) throw this.#failure;
  }

  /** The build's description, from the stream or from the build on disk. */
  #describedReferences(): AssetReferences {
    if (this.#references === null) {
      throw new Error(
        "static-publisher-firebase: the build sent no asset references (it writes them on every build). Re-run the build instead of deploying a partial one.",
      );
    }
    return this.#references;
  }

  /**
   * Put the referenced media and fonts, set the site config for `target`
   * and finalize the version. Laps `populate`, `upload-assets`, `finalize`.
   */
  async finish(args: { target: DeployTarget; timer: PhaseTimer; runId: string }): Promise<{
    versionName: string;
    uploadedCount: number;
    skippedUnchangedCount: number;
    /** The staging slot this upload filled; null for other targets. */
    stagingLocation: string | null;
  }> {
    if (this.#state !== "open") throw new Error(`firebase upload is ${this.#state}`);
    const { target, timer } = args;
    const references = this.#describedReferences();
    await this.#drain();
    timer.lap("populate");
    const profile = await digestProfile();
    const assets = uniqueAssets(references);
    for (const asset of assets) {
      if (asset.digestProfile !== profile) {
        throw new Error(
          `static-publisher-firebase: ${asset.path} carries gzip digests of another gzip (${asset.digestProfile}; this Caelo gzips as ${profile}), so Hosting could not match the upload. Stage again: every Stage first digests such media anew (media.rebuild_digests).`,
        );
      }
      if (this.#paths.has(asset.path)) {
        throw new Error(
          `static-publisher-firebase: ${asset.path} is both a file of the build and a referenced asset. Re-run the build.`,
        );
      }
    }
    let assetUploads = 0;
    // Epic #1872 — a Stage names the media and fonts the served build did
    // not have with these bytes; the rest Hosting holds already.
    const newAssets = this.#slot
      ? assets.filter((a) => this.#slot?.servedHash(a.path) !== a.gzipSha256)
      : assets;
    for (const a of newAssets) this.#named.add(a.path);
    const batches: AssetReference[][] = [];
    for (let at = 0; at < newAssets.length; at += POPULATE_BATCH) {
      batches.push(newAssets.slice(at, at + POPULATE_BATCH));
    }
    await Promise.all(
      batches.map(async (batch) => {
        const populated = await this.#populates.run(() =>
          this.#populate(batch.map((a) => [a.path, a.gzipSha256])),
        );
        const toUpload = new Map<string, AssetReference>();
        for (const a of batch) {
          if (populated.required.has(a.gzipSha256) && !toUpload.has(a.gzipSha256)) {
            toUpload.set(a.gzipSha256, a);
          }
        }
        await Promise.all(
          [...toUpload.values()].map((a) =>
            this.#uploads.run(async () => {
              // The stream is opened anew on every attempt.
              await retryingWrite(async () =>
                uploadAsset(
                  populated.uploadUrl,
                  a,
                  assetSourcePath(references, a),
                  await this.#token(),
                ),
              );
            }),
          ),
        );
        assetUploads += toUpload.size;
      }),
    );
    timer.lap("upload-assets");
    // #1330 — the slot gets every asset it lacks, streamed from its store.
    if (this.#slot) {
      const slot = this.#slot;
      for (const asset of assets) {
        const type = contentTypeFor(asset.path);
        await slot.takeAsset(asset.path, { type, hash: asset.gzipSha256 }, (destination) =>
          pipeline(
            createReadStream(assetSourcePath(references, asset)),
            // Streamed from the store: the library checks its CRC32C.
            destination.createWriteStream({ contentType: type, resumable: false }),
          ),
        );
      }
    }

    // Epic #1872 — a build that started from the served one: what it neither
    // put nor removed is carried over in the slot, after its last file and
    // last asset. The version names none of it but the site files.
    const carried = (await this.#slot?.carryBaseOver()) ?? [];
    await this.#nameSiteFiles(carried);
    if (carried.length > 0) timer.lap("base-files");

    // The redirects table rides the version config — Hosting ignores the
    // `_redirects` file the generator writes. Every build carries that
    // file; a build without it is not one the generator produced.
    const redirectsFile = await this.#siteFile(this.#redirectsFile, "_redirects", (text) => text);
    const staticFiles = await this.#siteFile(
      this.#staticFiles,
      STATIC_FILES_MANIFEST_FILE,
      parseStaticFilesManifest,
    );
    const siteHeaders = await this.#siteFile(
      this.#siteHeaders,
      SECURITY_HEADERS_BUILD_FILE,
      parseSiteHeaderSet,
    );
    if (redirectsFile === null) {
      throw new Error(
        "static-publisher-firebase: the build has no _redirects file. The static generator writes it on every build; re-run the build instead of deploying a partial one.",
      );
    }
    if (staticFiles === null) {
      throw new Error(
        `static-publisher-firebase: the build has no ${STATIC_FILES_MANIFEST_FILE}. The static generator writes it on every build; re-run the build instead of deploying a partial one.`,
      );
    }
    if (siteHeaders === null) {
      throw new Error(
        `static-publisher-firebase: the build has no ${SECURITY_HEADERS_BUILD_FILE}. The static generator writes it on every build; re-run the build instead of deploying a partial one.`,
      );
    }
    const served = new Set([
      ...this.#paths,
      ...assets.map((a) => a.path),
      ...carried.map(([path]) => path),
    ]);
    const config = siteConfig(
      target,
      firebaseRedirectsFromFile(redirectsFile, target.pageUrlStyle ?? "directory", served),
      staticFiles,
      siteHeaders,
    );
    // Config and status in one update, as firebase-tools finalizes.
    await firebaseFetch(
      `sites/${this.#site}/versions/${this.#versionId}?updateMask=status,config`,
      {
        method: "PATCH",
        body: JSON.stringify({ status: "FINALIZED", config }),
        token: await this.#token(),
      },
    );
    timer.lap("finalize");
    const slot = this.#slot
      ? await this.#slot.finish({
          runId: args.runId,
          pageUrlStyle: target.pageUrlStyle ?? "directory",
          siteHeaders,
        })
      : null;
    if (slot) timer.lap("staging-slot");
    this.#state = "finished";
    const uploadedCount = this.#uploaded + assetUploads;
    return {
      versionName: this.#versionName,
      uploadedCount,
      skippedUnchangedCount: served.size - uploadedCount,
      stagingLocation: slot?.location ?? null,
    };
  }

  /**
   * Give the upload up: no new request starts, and this resolves only once
   * every request in flight ended, the staging slot's writes included. The
   * Stage gives its staging publication lease up after this, and a later
   * Stage refills the same slot: a write of this one landing after that
   * would mix the two builds.
   */
  async abort(): Promise<void> {
    if (this.#state !== "open") return;
    this.#state = "aborted";
    this.#fail(new Error("the upload was given up"));
    await this.#slot?.abort();
    while (this.#inFlight.size > 0) await Promise.all(this.#inFlight);
    try {
      await firebaseFetch(`sites/${this.#site}/versions/${this.#versionId}`, {
        method: "DELETE",
        token: await this.#token(),
      });
    } catch (e) {
      // An unfinalized version is never served; one left behind is only clutter.
      console.error("[deploy] could not delete an abandoned Hosting version", {
        version: this.#versionName,
        error: messageOf(e),
      });
    }
  }

  get site(): string {
    return this.#site;
  }
}

/**
 * The Hosting config of a build for `target`: the redirects, the `/api/**`
 * rewrite to the gateway, the cache headers and the env-level robots header.
 *
 * Gateway service name + region come from env vars set by the gcp-firebase
 * Pulumi stack on the admin Cloud Run service (currentGatewayRewrite). No
 * fallback per CLAUDE.md §2 — failing to set these env vars means the stack
 * is misconfigured. Without the rewrites `/api/**` (visitor forms,
 * comments, ratings) would 404 against the static site (the v0.3.0 launch
 * blocker the v0.3.1 audit found).
 */
function siteConfig(
  target: DeployTarget,
  redirects: unknown,
  staticFiles: readonly StaticFileManifestEntry[],
  siteHeaders: SiteHeaderSet,
): FirebaseVersionConfig {
  return withTargetRobotsHeader(
    {
      redirects,
      rewrites: [currentGatewayRewrite()],
      headers: [
        ...VERSION_CONFIG_HEADERS,
        ...staticFileHeaderEntries(staticFiles),
        siteHeaderEntry(siteHeaders),
      ],
    },
    target.robotsDefault,
  );
}

/**
 * #1461 — one Content-Type entry per static file. Hosting types a file by
 * its name, which says nothing for `/.well-known/apple-app-site-association`
 * and cannot tell `text/xml` from `application/xml`. The path rules refuse
 * `.ico`, so no file meets the other Content-Type entry.
 */
export function staticFileHeaderEntries(
  files: readonly StaticFileManifestEntry[],
): { regex: string; headers: { "Content-Type": string } }[] {
  return files.map((f) => ({
    regex: `^/${f.path.replace(/[.+*?^$()[\]{}|\\]/g, "\\$&")}$`,
    headers: { "Content-Type": f.contentType },
  }));
}

/**
 * The upload of a build: the one the generator streamed into, or — for a
 * build on disk (a test, a build made before the upload existed) — a new
 * one fed from `buildDir`, {@link CPU_PARALLELISM} files at a time.
 */
async function uploadOf(
  upload: BuildUpload | undefined,
  buildDir: string,
  open: { runId: string; target: DeployTarget; servedStagingLocation: string | null },
): Promise<FirebaseBuildUpload> {
  if (upload !== undefined) {
    if (!(upload instanceof FirebaseBuildUpload)) {
      throw new Error("static-publisher-firebase: the build was streamed into another publisher");
    }
    return upload;
  }
  const opened = await FirebaseBuildUpload.open(open);
  try {
    const build = await readBuildFiles(buildDir);
    await runBatched([...build.built], CPU_PARALLELISM, async (f) => {
      await opened.put({ relPath: f.relativePath, body: await readFile(f.absolutePath) });
    });
    opened.describe(build.references);
  } catch (e) {
    await opened.abort();
    throw e;
  }
  return opened;
}

/**
 * Stream one referenced media / font file to Hosting, gzipped on the way,
 * with the stored gzip length as Content-Length — never buffered whole.
 * The bytes are hashed as they pass: a file that no longer matches its
 * stored digest (replaced outside Caelo) fails with the repair, not with
 * Hosting's bare hash mismatch.
 */
async function uploadAsset(
  uploadUrlBase: string,
  asset: AssetReference,
  absolutePath: string,
  token: string,
): Promise<void> {
  const hash = createHash("sha256");
  let sentBytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      sentBytes += chunk.byteLength;
      done(null, chunk);
    },
  });
  const source = chunkedFileStream(absolutePath);
  // Re-cut to the chunks its stored digest was gzipped from (#1875 review).
  const gzipped = hostingGzipOf(source).pipe(tap);
  let readError: NodeJS.ErrnoException | null = null;
  source.on("error", (e: NodeJS.ErrnoException) => {
    readError = e;
    gzipped.destroy(e);
  });
  let res: Response;
  try {
    res = await fetch(`${uploadUrlBase}/${asset.gzipSha256}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(asset.gzipSize),
      },
      // node:stream/web and the DOM lib name the same stream type differently.
      body: Readable.toWeb(gzipped) as unknown as BodyInit,
      duplex: "half",
    } as RequestInit);
  } catch (e) {
    const code = (readError as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      throw new Error(
        `static-publisher-firebase: the stored file of ${asset.path} is missing (${absolutePath}). Find it with list_missing_media and restore it, or remove it from the pages that use it, then Stage again.`,
      );
    }
    // More bytes than the stored length declared: the file changed.
    if (sentBytes > asset.gzipSize) throw changedOutsideCaelo(asset);
    throw e;
  }
  // Every byte passed the tap once the stream ended (or, with the length
  // declared up front, once that many bytes went out).
  const sent = tap.readableEnded || sentBytes === asset.gzipSize;
  // Hosting refuses a body whose hash is not the one named in the URL; say
  // why, with the repair, instead of passing on its bare refusal.
  if (sent && hash.digest("hex") !== asset.gzipSha256) throw changedOutsideCaelo(asset);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new FirebaseHostingHttpError(
      res.status,
      `firebase-hosting upload ${asset.path} (${asset.gzipSha256}) → ${res.status}: ${detail}`,
    );
  }
  if (!sent) {
    throw new Error(
      `firebase-hosting upload ${asset.path} (${asset.gzipSha256}): Hosting answered before the whole file was sent. Stage again.`,
    );
  }
}

/** The refusal for a stored file that no longer matches its stored digest. */
function changedOutsideCaelo(asset: AssetReference): Error {
  return new Error(
    `static-publisher-firebase: the stored file of ${asset.path} no longer matches its stored digest (it was changed outside Caelo, in the media store). Next step: restore the original file in the media store (or re-upload the image as a new asset and point the pages at it), then Stage again.`,
  );
}

/** `text` as JSON, or null when it is none (or absent). */
function parseJsonOrNull(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Epic #1872 — the staged build a Publish live ships, as its staging slot holds it. */
interface StagedBuild {
  /** Every file and medium of the build, with its type and Hosting's hash. */
  readonly manifest: StagedManifest;
  /** A file of the build as text; throws when the build has none. */
  text(rel: string): Promise<string>;
  /** A file of the build as text, or null when the build has none. */
  optionalText(rel: string): Promise<string | null>;
  /** A file's gzipped bytes as Hosting keys them, checked against the manifest's hash. */
  gzipped(rel: string): Promise<Buffer>;
}

/**
 * Epic #1872 — the staged build of run `runId` in its slot `location` of the
 * private staging bucket: the full build, which the Stage's own Hosting
 * version is not. Publish live pins the slot while it reads (the staging
 * slot pin, `promoteReadsStagingSlot`), so no Stage refills it meanwhile.
 * Throws, with "Stage again", when the slot holds another run.
 */
async function stagedBuild(location: string, runId: string): Promise<StagedBuild> {
  const bucket = await stagingBucket();
  const manifest = await readStagedSlotManifest(bucket, location, runId);
  const assets = new Set(manifest.assets ?? []);
  const bytes = async (rel: string): Promise<Buffer> =>
    (await bucket.file(stagedFileKey(location, rel)).download())[0];
  const has = (rel: string) => Object.hasOwn(manifest.files, rel);
  return {
    manifest,
    async text(rel) {
      if (!has(rel)) {
        throw new Error(
          `firebase publisher promote: staged build ${runId} has no ${rel}. The static generator writes it on every build; Stage again, then Publish live.`,
        );
      }
      return (await bytes(rel)).toString("utf8");
    },
    async optionalText(rel) {
      return has(rel) ? (await bytes(rel)).toString("utf8") : null;
    },
    async gzipped(rel) {
      const entry = manifest.files[rel];
      if (!has(rel) || entry === undefined) {
        throw new Error(
          `firebase publisher promote: Hosting asked for ${rel}, which staged build ${runId} does not list. Stage again, then Publish live.`,
        );
      }
      const plain = await bytes(rel);
      // A medium or font was gzipped as a stream, in the chunks its stored
      // digest was made from (#1875); a file of the build in one call.
      let body: Buffer;
      if (assets.has(rel)) {
        const parts: Buffer[] = [];
        for await (const part of hostingGzipOf(chunkedStream(plain))) parts.push(part as Buffer);
        body = Buffer.concat(parts);
      } else {
        body = gzipAndHashBytes(plain).body;
      }
      if (createHash("sha256").update(body).digest("hex") !== entry.hash) {
        throw new Error(
          `firebase publisher promote: the staged copy of ${rel} no longer hashes to what its manifest says, so it cannot be put live. Nothing was released; Stage again, then Publish live.`,
        );
      }
      return body;
    },
  };
}

/** Every `runid-*` preview channel an older release's Stage created on the site. */
async function listRunPreviewChannels(site: string, token: AccessToken): Promise<string[]> {
  type ListChannelsResponse = { channels?: { name: string }[]; nextPageToken?: string };
  const found: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await firebaseFetch<ListChannelsResponse>(
      `sites/${site}/channels?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
      { token: await token() },
    );
    for (const c of page.channels ?? []) {
      const id = c.name.split("/").pop() ?? "";
      if (id.startsWith(RUN_CHANNEL_PREFIX)) found.push(id);
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return found;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * #1331 — delete the preview channels older releases staged to. A preview
 * channel is public to anyone with its URL, so one left behind would be a
 * second, ungated path to staged pages. Run at the admin's boot and by every
 * Stage; already gone counts as deleted. Returns the channels that are still
 * there, each with why.
 */
export async function retireLegacyPreviewChannels(): Promise<
  readonly { readonly channel: string; readonly error: string }[]
> {
  const site = siteName();
  const token = await googleAccessToken();
  const left: { channel: string; error: string }[] = [];
  for (const channel of await listRunPreviewChannels(site, token)) {
    try {
      await firebaseFetch(`sites/${site}/channels/${channel}`, {
        method: "DELETE",
        token: await token(),
      });
    } catch (e) {
      if (e instanceof FirebaseHostingHttpError && e.status === 404) continue;
      left.push({ channel, error: messageOf(e) });
    }
  }
  return left;
}

export const firebaseHostingPublisher: StaticPublisher = {
  servesCurrentDir: false,
  // Epic #1872 — Publish live reads the staged build from its slot.
  promoteReadsStagingSlot: true,
  openBuildUpload: ({ runId, target, servedStagingLocation }) =>
    FirebaseBuildUpload.open({ runId, target, servedStagingLocation }),

  async publishStaging({ buildDir, runId, target, upload, servedStagingLocation }) {
    const timer = PhaseTimer.withMemory();
    try {
      const filled = await uploadOf(upload, buildDir, { runId, target, servedStagingLocation });
      timer.lap("upload-files");
      // Finalized, never released: an unreleased version is served nowhere.
      // Publish live releases exactly this version (promoteToProduction).
      const version = await filled.finish({ target, timer, runId });
      // #1331 — no preview channel of an older release stays reachable.
      // A channel left behind is a public, ungated path to staged pages, so
      // the Stage does not succeed while one is still there.
      if (target.env === "staging") {
        // Epic #1872 — deleted beside the build since the upload opened.
        const left = await filled.legacyPreviewsLeft();
        timer.lap("retire-previews");
        if (left.length > 0) {
          throw new Error(
            `${left.length} preview channel(s) an older Caelo release staged to could not be deleted (${left.map((l) => `${l.channel}: ${l.error}`).join("; ")}). They are public by URL, so this Stage is not recorded; staging keeps the previous build. Stage again; if it persists, delete the channels under Firebase Hosting → preview channels.`,
          );
        }
      }
      const summary: PublishSummary = {
        provider: "gcp-firebase",
        uploadedCount: version.uploadedCount,
        skippedUnchangedCount: version.skippedUnchangedCount,
        location: version.versionName,
        ...(version.stagingLocation ? { stagingLocation: version.stagingLocation } : {}),
        phases: timer.phases(),
      };
      return summary;
    } finally {
      timer.close();
    }
  },

  async promoteToProduction({
    sourceRunId,
    sourceStagingLocation,
    fromTarget,
    toTarget,
    siteBaseUrl,
    robotsRules,
    beforeRelease,
  }) {
    // #1877 review — the release goes to the live channel, whatever the
    // destination: only production may be one (deploy.start_promote
    // refuses the rest first, cloudPromoteRefusal).
    if (toTarget.env !== "production") {
      throw new Error(
        `firebase publisher promote: ${toTarget.name} is a ${toTarget.env} target, and a release goes to the live site. Publish live from staging to production instead.`,
      );
    }
    // Epic #1872 — the staged build is its staging slot: the Stage's own
    // Hosting version names only what that Stage changed.
    if (!sourceStagingLocation) {
      throw new Error(
        `firebase publisher promote: staged run ${sourceRunId} recorded no staging slot (publish_summary.stagingLocation), so there is no full build to put live; it was staged by an older Caelo release. Stage again, then Publish live.`,
      );
    }
    const timer = PhaseTimer.withMemory();
    try {
      const site = siteName();
      const token = await googleAccessToken();
      const staged = await stagedBuild(sourceStagingLocation, sourceRunId);
      timer.lap("read-staged");
      const {
        buildRobotsTxtWithSitemap,
        envNoindexBuildError,
        extraSitemapFiles,
        manifestBakesEnvNoindex,
      } = await import("@caelo-cms/static-generator");
      if (
        fromTarget.robotsDefault === "noindex" &&
        toTarget.robotsDefault === "index" &&
        manifestBakesEnvNoindex(parseJsonOrNull(await staged.optionalText("routing-manifest.json")))
      ) {
        throw envNoindexBuildError(sourceRunId);
      }
      const paths = Object.keys(staged.manifest.files);
      const has = (rel: string) => Object.hasOwn(staged.manifest.files, rel);
      const robots = gzipAndHashBytes(
        Buffer.from(
          buildRobotsTxtWithSitemap(
            toTarget.robotsDefault,
            siteBaseUrl,
            {
              sitemap: has("sitemap.xml"),
              feed: has(FEED_FILE),
              extraSitemaps: extraSitemapFiles(has),
            },
            robotsRules,
          ),
          "utf-8",
        ),
      );
      const files = new Map<string, string>();
      for (const [rel, entry] of Object.entries(staged.manifest.files)) {
        files.set(`/${rel}`, entry.hash);
      }
      files.set("/robots.txt", robots.sha256);
      // The live config, made from the staged build's site files as the
      // Stage made staging's, for the destination target. In the shape every
      // later release of the live version keeps (the fixed entries last), so
      // a plugin-data release or a redirect sync changes nothing else of it.
      const config = withCurrentGatewayRewrite(
        withCurrentFixedHeaders(
          siteConfig(
            toTarget,
            firebaseRedirectsFromFile(
              await staged.text("_redirects"),
              fromTarget.pageUrlStyle ?? "directory",
              new Set(paths),
            ),
            parseStaticFilesManifest(await staged.text(STATIC_FILES_MANIFEST_FILE)),
            parseSiteHeaderSet(await staged.text(SECURITY_HEADERS_BUILD_FILE)),
          ),
        ),
      );
      timer.lap("prepare");
      const call: FirebaseCall = async (path, init) =>
        firebaseFetch(path, { ...init, token: await token() });
      const built = await buildFullVersion(
        {
          call,
          upload: (uploadUrl, sha256, gzipped) =>
            uploadGzippedFile(uploadUrl, sha256, gzipped, token),
          sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
          now: Date.now,
          lap: (phase) => timer.lap(phase),
        },
        {
          site,
          liveVersion: await liveChannelVersion(site, token),
          files,
          config,
          gzippedBytes: async (path) =>
            path === "/robots.txt" ? robots.body : staged.gzipped(path.slice(1)),
        },
      );
      await beforeRelease?.();
      await firebaseFetch(`sites/${site}/releases?versionName=${built.versionName}`, {
        method: "POST",
        body: JSON.stringify({}),
        token: await token(),
      });
      timer.lap("release");
      const summary: PromoteSummary = {
        provider: "gcp-firebase",
        uploadedCount: built.uploaded,
        skippedUnchangedCount: files.size - built.uploaded,
        location: built.versionName,
        destinationBuildId: sourceRunId,
        phases: timer.phases(),
      };
      return summary;
    } finally {
      timer.close();
    }
  },

  async retireStagedBuilds({ keepLocation, locations }) {
    const site = siteName();
    const token = await googleAccessToken();
    const live = await liveChannelVersion(site, token);
    const retired: string[] = [];
    const failed: { location: string; error: string }[] = [];
    for (const location of new Set(locations)) {
      // Only a Stage's version, never the one kept, never the live one.
      if (location === keepLocation || location === live) continue;
      if (!/^sites\/[^/]+\/versions\/[^/]+$/.test(location)) continue;
      try {
        const versionId = location.split("/").pop() ?? "";
        const version = await firebaseFetch<{ status?: string }>(
          `sites/${site}/versions/${versionId}`,
          { token: await token() },
        ).catch((e: unknown) => {
          if (e instanceof FirebaseHostingHttpError && e.status === 404)
            return { status: "DELETED" };
          throw e;
        });
        if (version.status === "DELETED") continue;
        await firebaseFetch(`sites/${site}/versions/${versionId}`, {
          method: "DELETE",
          token: await token(),
        });
        retired.push(location);
      } catch (e) {
        failed.push({ location, error: messageOf(e) });
      }
    }
    return { retired, failed };
  },

  async readStagedBuildFiles({ runId, location }) {
    // #1330 — the slot manifest the staging gateway serves the build by.
    return stagedSlotFiles(location, runId);
  },

  async readServedFiles({ target }) {
    if (target.env !== "production") {
      throw new Error(
        `static-publisher-firebase: ${target.name} (${target.env}) is served by the staging gateway from its slot; read a staged build with readStagedBuildFiles.`,
      );
    }
    const site = siteName();
    const token = await googleAccessToken();
    return servedChannelFiles({
      call: async (path, init) => firebaseFetch(path, { ...init, token: await token() }),
      site,
      channelId: "live",
    });
  },

  async syncRedirects({ target, rows }) {
    // #1330 — staging's redirects are answered by the staging gateway, from
    // the table the admin publishes into the staging database.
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
    const site = siteName();
    const token = await googleAccessToken();
    return syncFirebaseRedirects({
      call: async (path, init) => firebaseFetch(path, { ...init, token: await token() }),
      site,
      channelId: "live",
      target,
      rows,
    });
  },

  async readLiveFiles({ live, paths }) {
    const site = siteName();
    await assertLiveIs(site, await googleAccessToken(), live.location);
    const origin = await firebaseLiveChannelUrl();
    const out = new Map<string, Buffer | null>();
    await runBatched([...paths], PARALLEL_LIVE_READS, async (path) => {
      const file = await readFirebaseBuiltFile(origin, path);
      // Only "not there" means absent (a 404, or the redirect Hosting
      // answers for a path the build lacks). Anything else — a 429, a 5xx —
      // is a failed read: thrown, so the build fails and its marks stay
      // pending for the next tick instead of being consumed unbaked.
      if (!file.found && file.status !== 404 && !(file.status >= 300 && file.status < 400)) {
        throw new Error(
          `firebase publisher: reading ${path} from the live channel answered HTTP ${file.status}; try again on the next tick`,
        );
      }
      out.set(path, file.found ? file.body : null);
    });
    return out;
  },

  async publishPluginData({ live, runId, files, beforeRelease }) {
    const site = siteName();
    const token = await googleAccessToken();
    const liveVersionName = await assertLiveIs(site, token, live.location);
    const released = await releasePluginDataVersion({
      site,
      token,
      liveVersionName,
      files,
      ...(beforeRelease ? { beforeRelease } : {}),
    });
    return {
      provider: "gcp-firebase",
      uploadedCount: released.uploadedCount,
      skippedUnchangedCount: released.skippedUnchangedCount,
      location: released.versionName,
      destinationBuildId: runId,
    };
  },

  async rollback({
    targetBuildId,
    target,
    siteBaseUrl,
    robotsRules,
    sourceLocation,
  }): Promise<PublishSummary> {
    // The release goes to the live channel: only production's builds are
    // full versions to go back to. A Stage's version names only what that
    // Stage changed (epic #1872), and a staging target is served from its
    // slot, not from Hosting.
    if (target.env !== "production") {
      throw new Error(
        `firebase publisher rollback: ${target.name} is a ${target.env} target, and a rollback releases on the live site. Roll back production to a build that was live, or Stage the change again.`,
      );
    }
    const site = siteName();
    const token = await googleAccessToken();
    // The Hosting version the run released, as its publish summary recorded
    // it — not the run's preview channel, which #650 deletes once a newer
    // Stage succeeds. A promoted run's version is
    // already production-shaped; a staging run's carries staging's robots,
    // so the release is re-derived for the rollback target either way —
    // a no-op rewrite for a version that already matches it.
    if (!sourceLocation || !/^sites\/[^/]+\/versions\/[^/]+$/.test(sourceLocation)) {
      throw new Error(
        `firebase publisher rollback: deploy run ${targetBuildId} has no recorded Hosting version (publish_summary.location = ${JSON.stringify(sourceLocation ?? null)}), so there is nothing to re-release. Pick a run published since v0.3.0, or Stage and Publish live again.`,
      );
    }
    const released = await releaseAsTarget({
      site,
      token,
      sourceVersionName: sourceLocation,
      sourceConfig: await versionConfig(site, sourceLocation, token),
      target,
      siteBaseUrl,
      robotsRules,
    });
    return {
      provider: "gcp-firebase",
      uploadedCount: released.uploadedCount,
      skippedUnchangedCount: released.skippedUnchangedCount,
      location: released.versionName,
    };
  },
};

/**
 * #1155 — the live channel serves the version the live run recorded, or
 * throw: plugin data is never published on top of a release no deploy run
 * recorded. Returns that version's name.
 */
async function assertLiveIs(
  site: string,
  token: AccessToken,
  recorded: string | null,
): Promise<string> {
  if (!recorded || !/^sites\/[^/]+\/versions\/[^/]+$/.test(recorded)) {
    throw new Error(
      `firebase publisher: the live production run recorded no Hosting version (${JSON.stringify(recorded)}), so plugin data cannot be published on top of it. Publish live again.`,
    );
  }
  const served = await liveChannelVersion(site, token);
  if (served !== recorded) {
    throw new Error(
      `firebase publisher: the live channel serves ${served ?? "nothing"}, but the last recorded production run released ${recorded} — something was released outside Caelo. Publish live again; plugin data is not published on top of an unrecorded release.`,
    );
  }
  return recorded;
}
