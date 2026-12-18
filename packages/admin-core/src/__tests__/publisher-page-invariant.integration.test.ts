// SPDX-License-Identifier: MPL-2.0

/**
 * #1812 — no publisher serves fewer pages than the site publishes, and none
 * serves a page the site no longer publishes.
 *
 * Every publisher makes what it serves equal to the build's file list: a
 * file the build does not list is deleted (self-hosted mirrors the build
 * into `current/`, GCS prunes the live bucket, Firebase releases a version
 * holding exactly the build). So a build of some pages took every other page
 * offline, and the only guard against that is that a build is never partial.
 * This test pins it for every publisher, with the real generator over a real
 * database and the publishers' own fakes for the cloud (no network):
 *
 *   1. a first build of the site, staged and published live;
 *   2. a build after a change of ONE page — the build #1812 was about;
 *   3. a build after a page was unpublished, one deleted and a draft
 *      published.
 *
 * After each, three things are equal: the site's published pages (read
 * from the database, the truth), the build's page record (its
 * `routing-manifest.json`), and the page files the publisher serves, on
 * staging (the staged build) and live (production).
 *
 * These builds call `generateSite` and the publishers directly, set up the
 * way `deploy.trigger` and `deploy.promote` set them up for each publisher:
 * written to disk and mirrored into `current/` for self-hosted, streamed
 * into the publisher's upload with media by reference for the cloud ones.
 * The ops add gates and records, not files. The last describe runs the same
 * check through the ops themselves, on the self-hosted publisher: Stage
 * with `deploy.trigger`, Publish live with `deploy.promote`.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBuildPluginServices } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, stagedFileKey } from "@caelo-cms/shared";
import {
  BuildStopped,
  type DeployTarget,
  type GenerateResult,
  generateSite,
  NOT_FOUND_PAGE_FILE,
  pageOutputPath,
  withChunkTransactions,
} from "@caelo-cms/static-generator";
// Snapshot the real modules so afterAll can undo the process-global
// mock.module calls below (issue #305).
import * as realGcsStorage from "@google-cloud/storage";
import { SQL } from "bun";
import * as realGoogleAuth from "google-auth-library";
import { mediaDeliveryFor, retainedBuildsFor } from "../deploy/build-cleanup.js";
import { uploadOutput } from "../deploy/build-upload-intake.js";
import { type StagingSlotStorage, setStagingBucketForTests } from "../deploy/staging-slots.js";
import type { BuildUpload, StaticPublisher } from "../deploy/static-publisher.js";
import { firebaseHostingPublisher } from "../deploy/static-publisher-firebase.js";
import { createGcsStaticPublisher } from "../deploy/static-publisher-gcs.js";
import { selfHostedStaticPublisher } from "../deploy/static-publisher-self-hosted.js";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { applyBuildRecord } from "../stage/build-record.js";
import { FakeFirebase } from "./fixtures/fake-firebase-release.js";
import { type MockBucket, makeBucket } from "./fixtures/fake-gcs-bucket.js";
import { fakeSlotStorage } from "./fixtures/fake-slot-client.js";
import { type FakeStagingBucket, fakeStagingBucket } from "./fixtures/fake-staging-bucket.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "publisher-page-invariant",
};
/** Publish live is a human's click (CLAUDE.md §2). */
const HUMAN: ExecutionContext = { ...SYSTEM, actorKind: "human" };
const SITE_BASE_URL = "https://www.example.com";
const PFX = `inv-${Date.now().toString(36)}`;

const STAGING: DeployTarget = {
  id: "00000000-0000-0000-0000-000000001811",
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: SITE_BASE_URL,
  robotsDefault: "noindex",
};
const PRODUCTION: DeployTarget = {
  ...STAGING,
  id: "00000000-0000-0000-0000-000000001812",
  name: "production",
  env: "production",
  outDir: "output/production",
  robotsDefault: "index",
};

const realGcsStorageExports = { ...realGcsStorage };
const realGoogleAuthExports = { ...realGoogleAuth };
const gcsBuckets = new Map<string, MockBucket>();
mock.module("@google-cloud/storage", () => ({
  Storage: class {
    bucket(name: string): MockBucket {
      const bucket = gcsBuckets.get(name);
      if (!bucket) throw new Error(`unknown bucket ${name}`);
      return bucket;
    }
  },
}));
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "invariant-token" }) };
    }
  },
}));

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let root: string;
let templateId = "";
const restore: (() => Promise<void>)[] = [];

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYSTEM, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx as unknown as SQL);
    });
  } finally {
    await sql.end();
  }
}

/** A page with one body module, published unless `status` says otherwise. */
async function page(name: string, status: "draft" | "published" = "published"): Promise<string> {
  const { pageId } = await ok<{ pageId: string }>("pages.build_page", {
    page: { slug: `${PFX}-${name}`, title: name, templateId, status },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} ${name}`,
        description: "Page body text.",
        kind: "content",
        html: "<h1>{{heading}}</h1>",
        fields: [{ name: "heading", kind: "text", label: "Heading" }],
        content: { source: "inline", values: { heading: name } },
      },
    ],
  });
  await ok("pages_seo.autofill_many", {
    items: [{ pageId, metaDescription: `The ${name} page of the invariant site.` }],
  });
  return pageId;
}

/**
 * The truth: the page files of every page the site publishes, as the
 * generator names them (`pages.current_path`, the 404 page at /404.html).
 */
async function publishedPageFiles(): Promise<string[]> {
  const rows = (await asSystem(
    (tx) => tx`
      SELECT p.id::text AS id, p.current_path,
             (SELECT not_found_page_id::text FROM site_defaults WHERE id = 1) AS not_found
      FROM pages p
      WHERE p.status = 'published' AND p.deleted_at IS NULL AND p.chat_branch_id IS NULL`,
  )) as { id: string; current_path: string; not_found: string | null }[];
  return rows
    .map((r) => (r.id === r.not_found ? NOT_FOUND_PAGE_FILE : pageOutputPath(r.current_path)))
    .sort();
}

/** The build's page record: every page file its routing manifest names. */
function recordedPageFiles(manifestJson: string): string[] {
  const manifest = JSON.parse(manifestJson) as {
    pages: { outputPath: string; followUpOutputPaths?: string[] }[];
    notFoundPage: string | null;
  };
  return [
    ...manifest.pages.flatMap((p) => [p.outputPath, ...(p.followUpOutputPaths ?? [])]),
    ...(manifest.notFoundPage ? [manifest.notFoundPage] : []),
  ].sort();
}

/** The page files among served files: every HTML file (static files are never HTML). */
function pageFilesOf(files: ReadonlySet<string> | null): string[] {
  return [...(files ?? [])]
    .map((f) => f.replace(/^\//, ""))
    .filter((f) => f.endsWith(".html"))
    .sort();
}

/** What one Stage + Publish live through a publisher leaves behind. */
interface Published {
  /** The build's `routing-manifest.json`, as staged. */
  readonly manifest: string;
  /** The files of the staged build (what the staging gateway serves). */
  readonly staged: ReadonlySet<string>;
  /** The files production serves after Publish live. */
  readonly served: ReadonlySet<string> | null;
}

/** One publisher, wired as its provider's admin wires it, with its fakes. */
interface Harness {
  readonly name: string;
  readonly publisher: StaticPublisher;
  /** Run `fn` with this publisher's environment, test seams and fetch in place. */
  inEnv<T>(fn: () => Promise<T>): Promise<T>;
  /** A file of the staged build, as its staging storage holds it. */
  readStaged(location: string, path: string): Promise<string>;
  /** The staging location staging serves now (`staging_access.served_location`). */
  servedStagingLocation: string | null;
}

/**
 * Stage (build for staging, publish the staged build) and Publish live
 * (promote it to production) through `h`, the way deploy.trigger and
 * deploy.promote drive the publisher.
 */
async function stageAndPublish(
  h: Harness,
  /** #1881 — a Stage with a build record: planned, keeping what its changes do not reach. */
  incremental?: { readonly targetId: string },
): Promise<Published & { readonly built: GenerateResult }> {
  const runId = crypto.randomUUID();
  const { publisher } = h;
  if (incremental) {
    await asSystem(
      (tx) => tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, plugin_problems)
        VALUES (${runId}::uuid, ${incremental.targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running', now(),
                '[]'::jsonb)`,
    );
    // As deploy.trigger does with the staging publication held.
    await ok("stage_build.drain_changes", { targetId: incremental.targetId });
  }
  const upload: BuildUpload | null = publisher.openBuildUpload
    ? await h.inEnv(async () =>
        (publisher.openBuildUpload as NonNullable<StaticPublisher["openBuildUpload"]>)({
          runId,
          target: STAGING,
          servedStagingLocation: h.servedStagingLocation,
        }),
      )
    : null;
  const built: GenerateResult = await adapter.withAdminTransaction(SYSTEM, (tx) =>
    generateSite({
      tx,
      plugins: localBuildPluginServices,
      target: STAGING,
      runId,
      repoRoot: root,
      publishAt: new Date().toISOString(),
      syncCurrent: publisher.servesCurrentDir,
      retainBuilds: retainedBuildsFor(publisher),
      mediaDelivery: mediaDeliveryFor(publisher),
      // The admin side of the generator's file stream (generator-subprocess.ts).
      ...(upload ? { output: uploadOutput(upload, h.inEnv) } : {}),
      ...(incremental ? { record: { targetId: incremental.targetId, force: null } } : {}),
    }),
  );
  // #1877 — an uploading publisher's build writes nothing to the local
  // disk (memory on Cloud Run): not a page, not its description.
  if (upload) expect(existsSync(built.buildDir)).toBe(false);
  return h.inEnv(async () => {
    const staged = await publisher.publishStaging({
      buildDir: built.buildDir,
      runId,
      target: STAGING,
      servedStagingLocation: h.servedStagingLocation,
      ...(upload ? { upload } : {}),
    });
    const location = staged.stagingLocation;
    if (!location) throw new Error(`${h.name}: the Stage named no staging location`);
    h.servedStagingLocation = location;
    // #1881 — what deploy.finish_trigger does with a Stage's record, and
    // the run it ends (a record row of a run that did not end is unknown).
    if (incremental && built.record) {
      const summary = built.record;
      await adapter.withAdminTransaction(SYSTEM, (tx) =>
        applyBuildRecord(tx, { runId, summary, pluginReads: {} }),
      );
      await asSystem(
        (tx) => tx`UPDATE deploy_runs SET status = 'succeeded', finished_at = now()
                   WHERE id = ${runId}::uuid`,
      );
    }
    await publisher.promoteToProduction({
      sourceRunId: runId,
      sourceBuildDir: built.buildDir,
      sourceLocation: staged.location,
      sourceStagingLocation: location,
      fromTarget: STAGING,
      toTarget: PRODUCTION,
      siteBaseUrl: SITE_BASE_URL,
      robotsRules: built.robotsRules,
    });
    return {
      manifest: await h.readStaged(location, "routing-manifest.json"),
      staged: await publisher.readStagedBuildFiles({
        target: STAGING,
        runId,
        location,
        outputRoot: root,
      }),
      served: await publisher.readServedFiles({ target: PRODUCTION, outputRoot: root }),
      built,
    };
  });
}

/**
 * #1883 — a Stage of every page of `targetId` that stops once its first
 * page batch committed (as one asked to stop between chunks does): its
 * upload is given up, as deploy.trigger gives up a failed Stage's. With
 * `force: null` it plans as a Stage does (and continues a stopped build).
 */
async function stageThatStops(
  h: Harness,
  targetId: string,
  opts: { readonly force: string | null } = { force: "a build that stops" },
): Promise<void> {
  const runId = crypto.randomUUID();
  const { publisher } = h;
  await asSystem(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, plugin_problems)
      VALUES (${runId}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running', now(), '[]'::jsonb)`,
  );
  await ok("stage_build.drain_changes", { targetId });
  const upload: BuildUpload | null = publisher.openBuildUpload
    ? await h.inEnv(async () =>
        (publisher.openBuildUpload as NonNullable<StaticPublisher["openBuildUpload"]>)({
          runId,
          target: STAGING,
          servedStagingLocation: h.servedStagingLocation,
        }),
      )
    : null;
  const stopped = await withChunkTransactions(
    (fn) => adapter.withAdminTransaction(SYSTEM, fn),
    (chunks) =>
      generateSite({
        tx: chunks.tx,
        chunkBoundary: () => chunks.next(),
        // Once the first batch's rows committed (with the second batch's end).
        shouldStop: () => chunks.count >= 4,
        plugins: localBuildPluginServices,
        target: STAGING,
        runId,
        repoRoot: root,
        publishAt: new Date().toISOString(),
        syncCurrent: false,
        retainBuilds: retainedBuildsFor(publisher),
        mediaDelivery: mediaDeliveryFor(publisher),
        ...(upload ? { output: uploadOutput(upload, h.inEnv) } : {}),
        record: { targetId, force: opts.force },
      }),
  ).then(
    () => null,
    (e: unknown) => e,
  );
  expect(stopped).toBeInstanceOf(BuildStopped);
  await h.inEnv(async () => upload?.abort());
  await asSystem((tx) => tx`UPDATE deploy_runs SET status = 'failed' WHERE id = ${runId}::uuid`);
}

function selfHosted(): Harness {
  return {
    name: "self-hosted",
    publisher: selfHostedStaticPublisher,
    inEnv: (fn) => fn(),
    readStaged: (location, path) => readFile(join(root, STAGING.outDir, location, path), "utf8"),
    servedStagingLocation: null,
  };
}

function gcs(): Harness {
  const env = {
    CAELO_STATIC_BUCKET: "inv-static",
    CAELO_STAGING_BUCKET: "inv-staging",
    CAELO_SITE_URL: SITE_BASE_URL,
  };
  gcsBuckets.set(env.CAELO_STATIC_BUCKET, makeBucket(env.CAELO_STATIC_BUCKET));
  const stagingBucket = makeBucket(env.CAELO_STAGING_BUCKET);
  gcsBuckets.set(env.CAELO_STAGING_BUCKET, stagingBucket);
  let urlMap = {
    name: "caelo-production-url-map",
    fingerprint: "fp",
    hostRules: [{ hosts: ["www.example.com"], pathMatcher: "public" }],
    pathMatchers: [
      {
        name: "public",
        defaultService:
          "https://www.googleapis.com/compute/v1/projects/p/global/backendBuckets/site",
        pathRules: [],
      },
    ],
  };
  let headers: readonly string[] = [];
  const publisher = createGcsStaticPublisher({
    computeApi: async () => ({
      listUrlMaps: async () => [urlMap],
      updateUrlMap: async (name, body) => {
        urlMap = body as typeof urlMap;
        return { name: `op-${name}`, status: "DONE" };
      },
      waitOperation: async (name) => ({ name, status: "DONE" }),
      getBackendBucket: async (name) => ({ name, customResponseHeaders: headers }),
      patchBackendBucket: async (name, body) => {
        headers = body.customResponseHeaders;
        return { name: `op-${name}`, status: "DONE" };
      },
    }),
  });
  return {
    name: "gcp",
    publisher,
    // The staging slots live in the staging bucket the env names; their
    // per-file traffic takes the JSON API client, over a fake endpoint.
    inEnv: (fn) => withEnv(env, () => withStagingBucket(fakeSlotStorage(stagingBucket), fn)),
    readStaged: async (location, path) => {
      const body = stagingBucket.files.get(stagedFileKey(location, path))?.body;
      if (!body) throw new Error(`gcp: ${path} is not in staging slot ${location}`);
      return body.toString("utf8");
    },
    servedStagingLocation: null,
  };
}

function firebase(): Harness {
  const site = "inv-site";
  const hosting = new FakeFirebase(site);
  const slots: FakeStagingBucket = fakeStagingBucket();
  const env = {
    CAELO_FIREBASE_SITE: site,
    CAELO_GATEWAY_SERVICE: "gateway",
    CAELO_GATEWAY_REGION: "europe-west1",
  };
  return {
    name: "gcp-firebase",
    publisher: firebaseHostingPublisher,
    inEnv: (fn) =>
      withEnv(env, () =>
        withStagingBucket(slots, async () => {
          const realFetch = globalThis.fetch;
          globalThis.fetch = hosting.fetch as typeof fetch;
          try {
            return await fn();
          } finally {
            globalThis.fetch = realFetch;
          }
        }),
      ),
    readStaged: async (location, path) => {
      const body = slots.objects.get(stagedFileKey(location, path));
      if (!body) throw new Error(`gcp-firebase: ${path} is not in staging slot ${location}`);
      return body.toString("utf8");
    },
    servedStagingLocation: null,
  };
}

/** Set `name` to `value` for the file; the returned function puts the previous value back. */
function withRestoredEnv(name: string, value: string): () => Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  return async () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

/** Run `fn` with `vars` set in the environment, then put the previous values back. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Run `fn` with the staging-slot seam set to `storage` (null: the env's bucket). */
async function withStagingBucket<T>(
  storage: StagingSlotStorage | null,
  fn: () => Promise<T>,
): Promise<T> {
  setStagingBucketForTests(storage);
  try {
    return await fn();
  } finally {
    setStagingBucketForTests(null);
  }
}

let harnesses: Harness[] = [];
const ids = { home: "", alpha: "", beta: "", gamma: "", draft: "" };

beforeAll(async () => {
  restore.push(await pinSiteBaseUrl(ADMIN_URL, SITE_BASE_URL));
  restore.push(await pinSiteLanguage(ADMIN_URL, "en"));
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  root = await mkdtemp(join(tmpdir(), "caelo-publisher-invariant-"));
  restore.push(withRestoredEnv("MEDIA_ROOT_DIR", join(root, "media")));
  // No staging vhost in this harness (deploy.trigger's serve check).
  restore.push(withRestoredEnv("CAELO_SKIP_STAGING_SERVE_CHECK", "1"));
  setDeployBridge({ registry, adapter });
  ({ templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  }));
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  ids.home = await page("home");
  await ok("pages.set_home_page", { pageId: ids.home });
  ids.alpha = await page("alpha");
  ids.beta = await page("beta");
  ids.gamma = await page("gamma");
  ids.draft = await page("draft", "draft");
  harnesses = [selfHosted(), gcs(), firebase()];
}, 120_000);

afterAll(async () => {
  mock.module("@google-cloud/storage", () => realGcsStorageExports);
  mock.module("google-auth-library", () => realGoogleAuthExports);
  for (const undo of restore.reverse()) await undo();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
});

/** Stage and publish through every publisher; each serves exactly the published pages. */
async function expectEveryPublisherServesThePublishedPages(): Promise<string[]> {
  const expected = await publishedPageFiles();
  for (const h of harnesses) {
    const out = await stageAndPublish(h);
    expect({ publisher: h.name, record: recordedPageFiles(out.manifest) }).toEqual({
      publisher: h.name,
      record: expected,
    });
    expect({ publisher: h.name, staged: pageFilesOf(out.staged) }).toEqual({
      publisher: h.name,
      staged: expected,
    });
    expect({ publisher: h.name, served: pageFilesOf(out.served) }).toEqual({
      publisher: h.name,
      served: expected,
    });
  }
  return expected;
}

describe("#1812 — every publisher serves exactly the published pages, after any build", () => {
  it("after the first build", async () => {
    const files = await expectEveryPublisherServesThePublishedPages();
    expect(files).toEqual(
      ["index.html", ...["alpha", "beta", "gamma"].map((n) => `${PFX}-${n}/index.html`)].sort(),
    );
  }, 120_000);

  it("after a build that follows a change of one page: no other page goes offline", async () => {
    await ok("pages.update", { pageId: ids.alpha, title: "Alpha, changed" });
    const files = await expectEveryPublisherServesThePublishedPages();
    expect(files).toHaveLength(4);
  }, 120_000);

  it("after an unpublish, a delete and a publish: exactly the pages published now", async () => {
    await ok("pages.update", { pageId: ids.beta, status: "draft" });
    await ok("pages.delete", { pageId: ids.gamma });
    await ok("pages.update", { pageId: ids.draft, status: "published" });
    const files = await expectEveryPublisherServesThePublishedPages();
    expect(files).toEqual(
      ["index.html", ...["alpha", "draft"].map((n) => `${PFX}-${n}/index.html`)].sort(),
    );
  }, 120_000);
});

/** A passed quality check for the staged run, so Publish live may ship it (#553). */
async function markAudited(deployRunId: string): Promise<void> {
  await asSystem(
    (tx) => tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${deployRunId}::uuid, ${HUMAN.actorId}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`,
  );
}

/** A Stage (`deploy.trigger` on staging) and a Publish live (`deploy.promote`), as the ops run them. */
async function stageAndPublishThroughTheOps(): Promise<ReadonlySet<string> | null> {
  const staged = await execute(registry, adapter, HUMAN, "deploy.trigger", {
    targetName: "staging",
    repoRoot: root,
  });
  if (!staged.ok) throw new Error(`deploy.trigger: ${JSON.stringify(staged.error)}`);
  await markAudited((staged.value as { runId: string }).runId);
  const promoted = await execute(registry, adapter, HUMAN, "deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: root,
  });
  if (!promoted.ok) throw new Error(`deploy.promote: ${JSON.stringify(promoted.error)}`);
  return selfHostedStaticPublisher.readServedFiles({ target: PRODUCTION, outputRoot: root });
}

describe("#1812 — through deploy.trigger and deploy.promote (self-hosted)", () => {
  it("a Stage and Publish live after a change of one page serve every published page", async () => {
    expect(pageFilesOf(await stageAndPublishThroughTheOps())).toEqual(await publishedPageFiles());
    await ok("pages.update", { pageId: ids.alpha, title: "Alpha, changed again" });
    const files = await publishedPageFiles();
    expect(files.length).toBeGreaterThan(1);
    expect(pageFilesOf(await stageAndPublishThroughTheOps())).toEqual(files);
  }, 180_000);
});

describe("#1881 — an incremental Stage keeps every page it does not build, on every publisher", () => {
  /** Each publisher plans from its own record. */
  const targetOf = (i: number): string => `00000000-0000-4000-8000-00000000188${i}`;

  // These targets are no staging targets of the site: other files must not find them.
  afterAll(async () => {
    const ids = harnesses.map((_, i) => targetOf(i));
    await asSystem(async (tx) => {
      await tx`DELETE FROM deploy_runs WHERE target_id = ANY(${ids}::uuid[])`;
      await tx`DELETE FROM deploy_targets WHERE id = ANY(${ids}::uuid[])`;
    });
  });

  it("the first Stage with a record builds every page; the next one builds the changed page and keeps the rest", async () => {
    for (const i of harnesses.keys()) {
      await asSystem(
        (tx) => tx`
          INSERT INTO deploy_targets (id, name, env, out_dir, base_url, robots_default)
          VALUES (${targetOf(i)}::uuid, ${`${PFX}-rec-${i}`}, 'staging', 'output/staging',
                  ${SITE_BASE_URL}, 'noindex')
          ON CONFLICT (id) DO NOTHING`,
      );
    }
    for (const [i, h] of harnesses.entries()) {
      const first = await stageAndPublish(h, { targetId: targetOf(i) });
      expect({ publisher: h.name, plan: first.built.record?.plan.kind }).toEqual({
        publisher: h.name,
        plan: "full",
      });
    }
    await ok("pages.update", { pageId: ids.alpha, title: "Alpha, changed once more" });
    const expected = await publishedPageFiles();
    for (const [i, h] of harnesses.entries()) {
      const before = gcsBuckets.get("inv-staging")?.requests.upload ?? 0;
      const out = await stageAndPublish(h, { targetId: targetOf(i) });
      const plan = out.built.record?.plan;
      expect({ publisher: h.name, plan: plan?.kind === "full" ? plan.cause : plan?.kind }).toEqual({
        publisher: h.name,
        plan: "incremental",
      });
      expect(plan?.kind === "incremental" && plan.rendered).toBe(1);
      expect({ publisher: h.name, staged: pageFilesOf(out.staged) }).toEqual({
        publisher: h.name,
        staged: expected,
      });
      expect({ publisher: h.name, served: pageFilesOf(out.served) }).toEqual({
        publisher: h.name,
        served: expected,
      });
      // gcp: no kept page's bytes went into the staging bucket (they were
      // copied there, or the slot held them already): at most every file
      // but the kept pages was uploaded.
      if (h.name === "gcp") {
        const uploads = (gcsBuckets.get("inv-staging")?.requests.upload ?? 0) - before;
        const kept = expected.length - 1;
        expect(uploads).toBeLessThanOrEqual(out.staged.size - kept);
      }
    }
  }, 240_000);

  it("a Stage of every page that stopped after its first batch is continued by the next one, which keeps what it built (#1883)", async () => {
    const expected = await publishedPageFiles();
    for (const [i, h] of harnesses.entries()) {
      process.env.CAELO_PAGE_BATCH = "2";
      try {
        await stageThatStops(h, targetOf(i));
      } finally {
        delete process.env.CAELO_PAGE_BATCH;
      }
      const out = await stageAndPublish(h, { targetId: targetOf(i) });
      const plan = out.built.record?.plan;
      expect({ publisher: h.name, plan: plan?.kind === "full" ? plan.cause : plan?.kind }).toEqual({
        publisher: h.name,
        plan: "incremental",
      });
      // The pages the stopped Stage built are kept from its files (or built
      // again by the sample check and found as recorded).
      expect(plan?.kind === "incremental" && plan.kept + plan.sampled).toBeGreaterThan(0);
      expect({ publisher: h.name, staged: pageFilesOf(out.staged) }).toEqual({
        publisher: h.name,
        staged: expected,
      });
      expect({ publisher: h.name, served: pageFilesOf(out.served) }).toEqual({
        publisher: h.name,
        served: expected,
      });
    }
  }, 240_000);

  /** Second review of #1883 — pages whose module runs the same script (one file, by its hash). */
  const SCRIPT =
    "document.querySelectorAll('.t').forEach((b)=>b.addEventListener('click',()=>b.classList.toggle('on')));";
  async function scriptedPage(name: string): Promise<void> {
    const { pageId } = await ok<{ pageId: string }>("pages.build_page", {
      page: { slug: `${PFX}-${name}`, title: name, templateId, status: "published" },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} ${name}`,
          description: "A page with a toggle.",
          kind: "content",
          html: '<button class="t">{{label}}</button>',
          js: SCRIPT,
          fields: [{ name: "label", kind: "text", label: "Label" }],
          content: { source: "inline", values: { label: name } },
        },
      ],
    });
    await ok("pages_seo.autofill_many", {
      items: [{ pageId, metaDescription: `The ${name} page of the invariant site.` }],
    });
  }

  /**
   * Every published page with another first publication, which no page
   * shows: an incremental Stage builds them all (their faces changed), and
   * builds them as they were. Content that changed would make them pages
   * whose state changed at this Stage, built again at every Stage in this
   * harness: it publishes through the publisher, not deploy.promote, so the
   * live record does not catch up.
   */
  async function touchEveryPage(minutes: number): Promise<void> {
    await asSystem(
      (tx) => tx`UPDATE pages
                 SET first_published_at = now() - interval '2 days' - ${minutes} * interval '1 minute'
                 WHERE slug LIKE ${`${PFX}-%`} AND status = 'published' AND deleted_at IS NULL`,
    );
  }

  /** Stage through `h` with `vars` set; the build stops after its first batch (see stageThatStops). */
  const stopsWith = (h: Harness, i: number, vars: Record<string, string>) =>
    withEnv(vars, () => stageThatStops(h, targetOf(i), { force: null }));

  it("three runs of a build that began incremental: the second builds the first's pages again unchanged, the third keeps them (second review of #1883)", async () => {
    // The sorted-first pages run one script: each run writes it again.
    for (const n of ["a0-s1", "a1-s2", "a2-s3", "a3-s4"]) await scriptedPage(n);
    await touchEveryPage(0);
    // Live through the ops, so the live record holds them: a page whose
    // content differs from it is built again at every Stage.
    await stageAndPublishThroughTheOps();
    for (const [i, h] of harnesses.entries()) await stageAndPublish(h, { targetId: targetOf(i) });
    await touchEveryPage(1);
    const expected = await publishedPageFiles();
    for (const [i, h] of harnesses.entries()) {
      await stopsWith(h, i, { CAELO_PAGE_BATCH: "2" });
      // The second run's sample check builds every page the first wrote,
      // which it writes to the slot unchanged; it stops after its own first
      // batch, so its checkpoint names them too.
      await stopsWith(h, i, { CAELO_PAGE_BATCH: "2", CAELO_STAGE_SAMPLE_PAGES: "1000" });
      const out = await stageAndPublish(h, { targetId: targetOf(i) });
      const plan = out.built.record?.plan;
      expect({ publisher: h.name, plan: plan?.kind }).toEqual({
        publisher: h.name,
        plan: "incremental",
      });
      expect(plan?.kind === "incremental" && plan.kept + plan.sampled).toBeGreaterThan(0);
      expect({ publisher: h.name, staged: pageFilesOf(out.staged) }).toEqual({
        publisher: h.name,
        staged: expected,
      });
      expect({ publisher: h.name, served: pageFilesOf(out.served) }).toEqual({
        publisher: h.name,
        served: expected,
      });
      expect([...(out.staged ?? [])].some((f) => f.endsWith(".js"))).toBe(true);
    }
  }, 300_000);

  it("three runs of a build whose pages share a script: the third keeps it from either run that wrote it (second review of #1883)", async () => {
    for (const [i, h] of harnesses.entries()) await stageAndPublish(h, { targetId: targetOf(i) });
    await touchEveryPage(2);
    const expected = await publishedPageFiles();
    for (const [i, h] of harnesses.entries()) {
      // One page a batch: the first run builds scripted pages, the second the
      // next ones (no sample), and both write the script.
      const vars = { CAELO_PAGE_BATCH: "1", CAELO_STAGE_SAMPLE_PAGES: "0" };
      await stopsWith(h, i, vars);
      await stopsWith(h, i, vars);
      const out = await withEnv({ CAELO_STAGE_SAMPLE_PAGES: "0" }, () =>
        stageAndPublish(h, { targetId: targetOf(i) }),
      );
      const plan = out.built.record?.plan;
      expect({ publisher: h.name, plan: plan?.kind }).toEqual({
        publisher: h.name,
        plan: "incremental",
      });
      expect(plan?.kind === "incremental" && plan.kept).toBeGreaterThan(0);
      expect({ publisher: h.name, staged: pageFilesOf(out.staged) }).toEqual({
        publisher: h.name,
        staged: expected,
      });
      expect([...(out.staged ?? [])].some((f) => f.endsWith(".js"))).toBe(true);
    }
  }, 300_000);
});
