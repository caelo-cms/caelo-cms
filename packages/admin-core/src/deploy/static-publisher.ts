// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.78 — provider-portable static-publisher adapter.
 *
 * Triggered by deploy.trigger (Stage) and deploy.promote (Confirm
 * publish). One interface, four implementations:
 *
 *   self-hosted → packages/admin-core/src/deploy/static-publisher-self-hosted.ts
 *                 (extracts the existing local-disk + current/ sync logic
 *                 from deploy.ts so behaviour is unchanged for self-hosted
 *                 installs)
 *   gcp         → static-publisher-gcs.ts
 *                 (uploads build dir to a private staging bucket; promote
 *                 = cross-bucket server-side copy to the public static
 *                 bucket)
 *   aws         → static-publisher-aws.ts (stub — throws NotImplemented)
 *   azure       → static-publisher-azure.ts (stub — throws NotImplemented)
 *
 * Mirrors the loadCdnCopyAdapter pattern at
 * packages/provisioning/src/cdn-copy.ts: lazy-loaded per-provider so
 * self-hosted installs don't pull cloud SDKs as static deps.
 *
 * The generator subprocess writes its output to a local buildDir
 * (`<outDir>/builds/<runId>/`) AND syncs into `<outDir>/current/` —
 * publishStaging is the next step that takes the local artifact and
 * makes it reachable as the staged version. For self-hosted that sync
 * is what the generator already did, so publishStaging is effectively
 * a no-op. For cloud providers it uploads the artifact to durable
 * object storage.
 */

import type { PhaseTiming, RedirectTableRow, RobotsRules } from "@caelo-cms/shared";
import type { AssetReferences, DeployTarget } from "@caelo-cms/static-generator";
import type { UnservedRedirectTarget } from "./redirect-sync-plan.js";

/**
 * Per-provider summary of a publish step. Persisted into
 * deploy_runs.publish_summary so the Ops dashboard can render a
 * provider-native location string.
 */
export interface PublishSummary {
  provider: "self-hosted" | "gcp" | "gcp-firebase" | "aws" | "azure";
  /** How many files were uploaded / synced in this step. May be < the
   *  total file count if the publisher skipped unchanged files via a
   *  hash manifest. */
  uploadedCount: number;
  /** How many files were skipped because their hash matched the live
   *  manifest. 0 for self-hosted (no hash check); cloud publishers
   *  use this to make "skipped 79,000 unchanged of 80,000" visible. */
  skippedUnchangedCount: number;
  /** Provider-native location string for the Ops dashboard.
   *  Examples: 'gs://bucket/_staging/<runId>/' (cloud),
   *  'output/staging/builds/<runId>/' (self-hosted). */
  location: string;
  /**
   * #1330 — where the staging gateway finds this build complete in staging
   * storage (`_slots/a` of the staging bucket, `builds/<runId>` of a
   * self-hosted staging target). Set by publishStaging only; the Stage
   * records it as served in the transaction that records the run.
   */
  stagingLocation?: string;
  /**
   * Where the publish spent its time, step by step (hashing, upload,
   * channel …). The Stage records them with its own steps in
   * deploy_runs.phase_timings and leaves them out of publish_summary.
   */
  phases?: readonly PhaseTiming[];
}

export interface PromoteSummary extends PublishSummary {
  /** Build id assigned to the destination's deploy_runs row. */
  destinationBuildId: string;
}

/**
 * #1155 — the build that is live on a target, as its deploy run recorded it:
 * what a plugin-data build reads its files from and publishes on top of.
 */
export interface LiveBuildRef {
  /** The deploy run that put it live (a Publish live, rollback or plugin-data build). */
  readonly runId: string;
  /** Its `build_id`. */
  readonly buildId: string;
  /** Its `publish_summary.location` (Firebase: the Hosting version); null when none. */
  readonly location: string | null;
  /** `<outDir>/builds/<buildId>` on this process — the self-hosted archive. */
  readonly localBuildDir: string;
}

/**
 * One adapter per CAELO_PROVIDER. The deploy ops load the active
 * adapter at handler time (NOT at module load time) so a single
 * admin-core build can be reused across providers without static
 * dependency graphs pulling in @google-cloud/storage on self-hosted.
 */
export interface StaticPublisher {
  /**
   * True when this provider's serving layer reads `<outDir>/current/`
   * (self-hosted Caddy bind-mounts it): the generator then mirrors every
   * build into it. Cloud publishers upload the build directory itself and
   * nothing reads `current/`, so the mirror is skipped (#1003 — it was the
   * largest step of a Stage, and on Cloud Run `/tmp` is memory).
   */
  readonly servesCurrentDir: boolean;

  /**
   * #1877 — true when Publish live copies the staged build from the staging
   * slot the Stage filled (GCS). The promote then holds the staging
   * publication lease while it copies, so no Stage refills that slot
   * meanwhile. Absent: the staged build lives where no Stage writes (a
   * Hosting version, a self-hosted build directory).
   */
  readonly promoteReadsStagingSlot?: true;

  /**
   * #1271 — start putting a build into the provider while the generator
   * writes it: each served file goes to the provider's staging version as it
   * is written, so no build ever lands on the admin's disk (`/tmp` is memory
   * on Cloud Run). Present on the uploading publishers (Firebase, GCS);
   * absent where the serving layer reads the build directory (self-hosted).
   * The upload is finished by {@link publishStaging} or
   * {@link publishLiveBuild}, or given up with {@link BuildUpload.abort}.
   */
  openBuildUpload?(args: {
    runId: string;
    target: DeployTarget;
    /** #1330 — see {@link StaticPublisher.publishStaging}'s `servedStagingLocation`. */
    servedStagingLocation: string | null;
  }): Promise<BuildUpload>;

  /**
   * Publish the build at `buildDir` so the staged version becomes
   * reachable. For self-hosted this is the generator's own
   * `current/` sync; for cloud this uploads to the staging bucket
   * under a per-runId prefix. Idempotent — re-publishing the same
   * runId overwrites.
   */
  publishStaging(args: {
    buildDir: string;
    runId: string;
    target: DeployTarget;
    /**
     * #1330 — the build location staging serves now
     * (`staging_access.served_location`). The publisher fills the OTHER
     * one, so staging keeps serving the previous build until this one is
     * complete and recorded.
     */
    servedStagingLocation: string | null;
    /**
     * #1271 — the upload the generator streamed the build into
     * ({@link openBuildUpload}); `buildDir` then holds only the build's
     * description. Omitted: the publisher reads the files from `buildDir`.
     */
    upload?: BuildUpload;
    /**
     * Epic #1872 — every file of `buildDir` by path, when the builder
     * knows them (a pipeline Stage, `AssembledSite.files`). A publisher
     * that serves the directory takes the list and does not walk a
     * directory of every page. Omitted: the publisher walks.
     */
    files?: readonly string[];
  }): Promise<PublishSummary>;

  /**
   * Promote the staged build into the destination target. For
   * self-hosted an overlay of hard links to the staged build, mirrored
   * into `<dst.outDir>/current/` by links (#1884: nothing is copied). For
   * GCS a server-side copy of what differs from the live manifest, out of
   * the staging slot (#1877); for Firebase a release of a copy of the staged
   * Hosting version. Per-target overrides
   * (robots.txt, routing-manifest.json) are applied so production's
   * robots reads `index` — with the `Sitemap:` line when the build
   * carries a sitemap.xml — even when promoting a `noindex` staging
   * artifact. Env-level response headers (staging's
   * `X-Robots-Tag: noindex`) follow the DESTINATION target, never the
   * source. The page HTML and sitemap.xml ship verbatim: the generator
   * renders them env-independently (apps/static-generator/src/seo-pass.ts).
   * A source build whose manifest says its pages carry the source
   * env's noindex is refused (`manifestBakesEnvNoindex`).
   */
  promoteToProduction(args: {
    sourceRunId: string;
    sourceBuildDir: string;
    /**
     * The staged run's `publish_summary.location` — where its artefact
     * lives on publishers that keep it remotely (GCS: its staging slot;
     * Firebase: the Stage's Hosting version, which names only what that
     * Stage changed). Null when it recorded none.
     */
    sourceLocation: string | null;
    /**
     * Epic #1872 — the staged run's staging slot (`publish_summary.stagingLocation`,
     * `_slots/a`): the full staged build, which Firebase's Publish live
     * reads its files and config from. Null when it recorded none (a run
     * staged before slots existed).
     */
    sourceStagingLocation?: string | null;
    fromTarget: DeployTarget;
    toTarget: DeployTarget;
    /** site_defaults.site_base_url — the absolute base of the
     *  destination robots.txt `Sitemap:` line. */
    siteBaseUrl: string;
    /**
     * #1706 — the Owner's robots.txt rules the staged build was made with
     * (its run's `robots_rules`): the destination robots.txt carries them.
     */
    robotsRules: RobotsRules;
    /**
     * #1225 — called right before the new version goes live (after any
     * upload that does not change what is served). It throws when the run
     * no longer holds its place in the publish order; the publisher then
     * releases nothing. A publisher whose upload IS the release calls it
     * before the upload.
     */
    beforeRelease?: () => Promise<void>;
  }): Promise<PromoteSummary>;

  /**
   * Epic #1872 — bring the staging slot `servedLocation` does not name level
   * with the build at `servedLocation` (staging-slots.ts `levelIdleSlot`),
   * right after a Stage recorded that build: the next Stage then carries
   * nothing over. `renew` keeps the slot's lease while it runs. Present on
   * the publishers whose Stages fill staging slots (GCS, Firebase).
   */
  levelStagingSlot?(args: {
    readonly servedLocation: string;
    readonly renew: () => Promise<void>;
  }): Promise<{ readonly written: number; readonly unchanged: number; readonly deleted: number }>;

  /**
   * Epic #1872 — called once a Stage is recorded: delete what the provider
   * keeps of the staged builds in `locations` (earlier Stages' recorded
   * `publish_summary.location`s) that nothing reads any more. Never
   * `keepLocation` (the recorded Stage: Publish live ships it), never what
   * is live. A location already gone counts as done; one that fails is
   * reported, and the next Stage tries it again. Present where a Stage
   * leaves something behind that is not overwritten (Firebase: a Hosting
   * version per Stage).
   */
  retireStagedBuilds?(args: { keepLocation: string; locations: readonly string[] }): Promise<{
    readonly retired: readonly string[];
    readonly failed: readonly { readonly location: string; readonly error: string }[];
  }>;

  /**
   * Sync a prior succeeded build's artifact into the destination's
   * live position — the rollback path. Self-hosted re-syncs the
   * archived build dir into `current/`; cloud copies the archived
   * objects (or re-uploads from a build dir if still on disk) into
   * the public static bucket.
   */
  rollback(args: {
    targetBuildId: string;
    sourceBuildDir: string;
    target: DeployTarget;
    /** site_defaults.site_base_url — publishers that re-derive the
     *  target's robots.txt on rollback (Firebase) need it for the
     *  `Sitemap:` line. */
    siteBaseUrl: string;
    /**
     * #1706 — the robots.txt rules the restored build was made with, for a
     * publisher that re-derives the target's robots.txt (Firebase); the
     * others restore the build's own file, written with them.
     */
    robotsRules: RobotsRules;
    /** The rolled-back run's `publish_summary.location` — where that run's
     *  artefact lives on publishers that keep it remotely (Firebase: the
     *  Hosting version). Null when the run recorded none. */
    sourceLocation: string | null;
  }): Promise<PublishSummary>;

  /**
   * #1157 — put the redirects table live on `target` WITHOUT a build: compute
   * the redirect plan against the files of the build the target serves now
   * (the live page wins) and write it where this provider answers redirects
   * (Firebase: a new Hosting release of the served version with the new
   * `config.redirects`; GCP: the URL map's redirect rules; self-hosted: the
   * `_redirects.caddy` snippet Caddy reloads). A plan the provider already
   * answers is not written again (`unchanged`). A target this provider serves
   * no redirects for answers `not-served`. Throws when the plan cannot be
   * built (a loop) or written — the caller records the failure and retries.
   */
  syncRedirects(args: RedirectSyncArgs): Promise<RedirectSyncResult>;

  /**
   * #1550 — the files of the staged build `runId` at `location` (its staged
   * manifest, which the staging gateway serves by): what Publish live of it
   * ships, so the Staged redirect changes that wait for their target are
   * told apart before anything is released. Relative paths, no leading
   * slash. Throws when the manifest is missing or names another run (a
   * later Stage replaced it): the next step is a new Stage.
   */
  readStagedBuildFiles(args: {
    target: DeployTarget;
    runId: string;
    location: string;
    outputRoot: string;
  }): Promise<ReadonlySet<string>>;

  /**
   * #1550 — the files `target` serves right now (production: the live
   * build), or null when it serves none yet. What Go live now and an Owner's
   * production build check redirect targets and sources against. Relative
   * paths, no leading slash.
   */
  readServedFiles(args: {
    target: DeployTarget;
    outputRoot: string;
  }): Promise<ReadonlySet<string> | null>;

  /**
   * #1155 — read files of the build that is live on `target`, as visitors
   * get them. A path the build does not contain maps to null.
   */
  readLiveFiles(args: {
    target: DeployTarget;
    live: LiveBuildRef;
    paths: readonly string[];
  }): Promise<Map<string, Buffer | null>>;

  /**
   * #1155 — the plugin-data build's release: the live build exactly as it
   * is, with `files` (existing build paths) replaced, released as a new
   * live version under `runId`. Every other file, header, redirect and
   * setting of the live release is kept as it is. Refuses when the live
   * release is not `live` (someone released outside Caelo), so it never
   * publishes on top of something no deploy run recorded.
   */
  publishPluginData(args: {
    target: DeployTarget;
    live: LiveBuildRef;
    runId: string;
    files: ReadonlyMap<string, Buffer>;
    /**
     * Archives of older plugin-data builds to drop once this one is live
     * (never the live one). Only a publisher that keeps a full archive per
     * build (self-hosted) has anything to drop; the others ignore it.
     */
    pruneBuildIds: readonly string[];
    /**
     * #1225 — called right before the new version goes live (after any
     * upload that does not change what is served). It throws when the run
     * no longer holds its place in the publish order; the publisher then
     * releases nothing. A publisher whose upload IS the release calls it
     * before the upload.
     */
    beforeRelease?: () => Promise<void>;
  }): Promise<PromoteSummary>;
}

/**
 * Lazy-load the per-provider implementation. Self-hosted is the
 * default (also the only one bundled in admin-core directly — the
 * cloud impls dynamic-import their cloud SDK so the self-hosted
 * runtime never pays for unused deps).
 *
 * Per CLAUDE.md §2 (no fallbacks pre-1.0): an unrecognised provider
 * name throws loudly rather than silently degrading to self-hosted.
 */
export async function loadStaticPublisher(provider?: string): Promise<StaticPublisher> {
  switch (provider) {
    case "gcp":
      return (await import("./static-publisher-gcs.js")).gcsStaticPublisher;
    case "gcp-firebase":
      return (await import("./static-publisher-firebase.js")).firebaseHostingPublisher;
    case "aws":
      return (await import("./static-publisher-aws.js")).s3StaticPublisher;
    case "azure":
      return (await import("./static-publisher-azure.js")).azureStaticPublisher;
    case undefined:
    case "":
    case "self-hosted":
      return (await import("./static-publisher-self-hosted.js")).selfHostedStaticPublisher;
    default:
      throw new Error(
        `loadStaticPublisher: unknown CAELO_PROVIDER='${provider}'. Expected one of: self-hosted | gcp | gcp-firebase | aws | azure.`,
      );
  }
}

// #1357 / #1330 — in @caelo-cms/shared now: the staging gateway answers a
// gone row with the status the live provider would.
export { goneStatusOnProvider } from "@caelo-cms/shared";

/** One served file the generator hands to an upload. */
export interface BuildUploadFile {
  /** Build-relative, `/`-separated — the served path. */
  readonly relPath: string;
  readonly body: Uint8Array;
  /**
   * `body`'s Hosting gzip, checked to inflate to `body` (`BuildFileWrite.gzip`):
   * a publisher that keeps files gzipped takes it and hashes it itself.
   */
  readonly gzip?: Uint8Array;
  /** Set when the extension does not say (a bare-slug page) or a static file declares it. */
  readonly contentType?: string;
  /**
   * Upload even when the bytes equal the live file's: the Content-Type may be
   * what changed (#1461, a static file's type), and a hash cannot tell.
   */
  readonly alwaysUpload?: true;
}

/**
 * A build being put into the provider as it is written (#1271).
 *
 * #1877 — `put` takes a file into the upload's bounded window and returns;
 * the uploads run behind it, many at once, while the generator composes
 * the next pages. A failed upload fails the next `put` and the publish.
 */
export interface BuildUpload {
  /**
   * Take one served file. Resolves once the upload holds it within its
   * bounded window of uploads in flight, not once the provider has it —
   * never after holding more than that window. Rejects with the first
   * failure of an earlier file.
   */
  put(file: BuildUploadFile): Promise<void>;
  /**
   * #1877 — the build's description, streamed with its files instead of
   * written to disk: the media and fonts it references, which the publish
   * delivers from their stores.
   */
  describe(references: AssetReferences): void;
  /** Give the upload up (the build failed); nothing it took is served. */
  abort(): Promise<void>;
  /**
   * Epic #1872 — resolves once the upload is open, for an upload still
   * being opened (deferred-upload.ts): {@link keepsFrom} and
   * {@link keepsFromRuns} are read after it. Absent: it is open.
   */
  ready?(): Promise<void>;
  /**
   * Epic #1872 (#1881) — the run whose files this upload can take over
   * unread ({@link keep}): the build staging serves now, which an
   * incremental Stage plans from. Null or absent: none (a Stage then builds
   * every page).
   */
  readonly keepsFrom?: string | null;
  /**
   * #1883 — every run whose files this upload can take over: the build
   * staging serves ({@link keepsFrom}) and the runs of a stopped Stage whose
   * files the slot being filled still holds.
   */
  readonly keepsFromRuns?: readonly string[];
  /**
   * Take `relPath` over from the build {@link keepsFrom} names (or, #1883,
   * from the stopped run `runId`), byte for byte, without its bytes passing
   * the admin: a server-side copy in the staging bucket (nothing when the
   * slot holds it already), and the provider's own hash where it addresses
   * files by one.
   */
  keep?(relPath: string, runId?: string): Promise<void>;
  /**
   * #1883 — at each chunk's end of the build: record in the slot the files
   * of the chunks before it (their writes done), while the chunk's own
   * writes run on; `final` records every file. Should the Stage stop, the
   * next one keeps what was recorded.
   */
  checkpoint?(opts: { readonly final: boolean }): Promise<void>;
  /**
   * Epic #1872 — make this build the build of run `baseRunId` (the one
   * staging serves), except for what is put, kept from another run or
   * removed after this call: the build hands over only what changed, not a
   * call per file of the site. Before the first file. False: the upload has
   * no such base, and the build hands over every file.
   */
  startFrom?(baseRunId: string): Promise<boolean>;
  /**
   * With a base ({@link startFrom}): the bytes the served build has at
   * `relPath`, null when it has none (the Stage patches its routing
   * manifest). Every upload with {@link startFrom} has it.
   */
  readBase?(relPath: string): Promise<Uint8Array | null>;
  /** With a base ({@link startFrom}): `relPath` is not part of this build. */
  remove?(relPath: string): Promise<void>;
}

/** Input of {@link StaticPublisher.syncRedirects}. */
export interface RedirectSyncArgs {
  readonly target: DeployTarget;
  /** Every row of the redirects table. */
  readonly rows: readonly RedirectTableRow[];
  /** The deploy run whose build the target serves (staging: the run staging serves). */
  readonly servedRunId: string;
  /** The directory relative `target.outDir` values resolve against (self-hosted). */
  readonly outputRoot: string;
}

/** What {@link StaticPublisher.syncRedirects} did. */
export interface RedirectSyncResult {
  /**
   * `applied`: the provider now answers the plan; `unchanged`: it already
   * did; `not-served`: this provider serves no redirects on this target.
   */
  readonly outcome: "applied" | "unchanged" | "not-served";
  readonly redirectCount: number;
  readonly goneCount: number;
  /** Rows left out because a file of the served build answers their path. */
  readonly shadowedCount: number;
  /** Redirects whose target the served build does not have (draft pages, until Publish live). */
  readonly unservedTargets: readonly UnservedRedirectTarget[];
  /** Provider-native location of what serves the plan (Hosting version, URL map, file). */
  readonly location: string;
  /**
   * Set when the sync moved the served build itself to a new location (a
   * new Firebase Hosting version with the same files): the deploy run whose
   * `publish_summary.location` is `from` moves to `to`, so a rollback to
   * that run still finds its build after older versions age out.
   */
  readonly movedServedBuild?: { readonly from: string; readonly to: string };
}
