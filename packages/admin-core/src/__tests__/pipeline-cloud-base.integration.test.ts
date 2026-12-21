// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a pipeline Stage on gcp-firebase whose build starts from the
 * one staging serves (`BuildOutput.startFrom` → `BuildUpload.startFrom`):
 * the real pipeline and the real publisher through `deploy.trigger`, a real
 * Postgres, Firebase Hosting and the staging bucket in memory.
 *
 * The pipeline hands such a Stage's upload only the files it wrote and the
 * paths that are gone; the staging slot gets every other file from the
 * served build, and the Stage's Hosting version names only what the Stage
 * changed. This test pins that the sides fit: after each Stage, what the
 * slot holds is, file for file and byte for byte, what the generator writes
 * when it builds every page of the same state into a directory, and every
 * file the version names has those bytes. Publish live, after the first
 * Stage and after several that each changed a little, serves exactly that
 * build too (robots.txt aside: live has its own).
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { type StagedManifest, stagedFileKey, stagedManifestKey } from "@caelo-cms/shared";
import { BUILD_INTERNAL_FILES, type DeployTarget } from "@caelo-cms/static-generator";
// Snapshot the real module so afterAll can undo the process-global
// mock.module below (issue #305).
import * as realGoogleAuth from "google-auth-library";
import { resolveGeneratorCli, runGenerator } from "../deploy/generator-subprocess.js";
import { setBucketWriteRateForTests, setWriteBackoffForTests } from "../deploy/provider-writes.js";
import { setStagingBucketForTests } from "../deploy/staging-slots.js";
import { firebaseHostingPublisher } from "../deploy/static-publisher-firebase.js";
import { setInstallPipelineBackendForTests } from "../stage/pipeline/stage-build.js";
import { FakeFirebase } from "./fixtures/fake-firebase-release.js";
import { type FakeStagingBucket, fakeStagingBucket } from "./fixtures/fake-staging-bucket.js";
import {
  comparable,
  filesOf,
  ORACLE_SYS,
  ORACLE_TARGET_ID,
  OracleSite,
  type OracleStage,
} from "./fixtures/incremental-oracle.js";

const realGoogleAuthExports = { ...realGoogleAuth };
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "test-token" }) };
    }
  },
}));

const PFX = `t1872c-${Date.now().toString(36)}`;
const SITE = "test-site";
const HOSTING_API = "https://firebasehosting.googleapis.com/";
const HOSTING_UPLOAD = "https://upload.test/";

const ENV = {
  CAELO_PROVIDER: "gcp-firebase",
  CAELO_STAGING_GATE_SECRET: "integration-gate-secret",
  CAELO_FIREBASE_SITE: SITE,
  CAELO_GATEWAY_SERVICE: "gateway",
  CAELO_GATEWAY_REGION: "europe-west1",
  CAELO_STAGE_PIPELINE: "1",
  CAELO_PIPELINE_CHUNK_PAGES: "3",
  CAELO_PIPELINE_SHARDS: "2",
  // No sampled pages: a Stage of one page keeps the others, so its build
  // starts from the served one.
  CAELO_STAGE_SAMPLE_PAGES: "0",
} as const;

let site: OracleSite;
let fake: FakeFirebase;
let slots: FakeStagingBucket;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of Object.entries(ENV)) {
    savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
  // Unpaced and quick retries: the pace and the retries have tests of their own.
  setBucketWriteRateForTests(1_000_000);
  setWriteBackoffForTests(1);
  // What is under test is the publisher's delta; the shards render on the
  // admin's own disk, as a self-hosted install's do (the render job has
  // tests of its own).
  setInstallPipelineBackendForTests({ kind: "local" });
  fake = new FakeFirebase(SITE);
  // Everything but Hosting (the shards' own requests, the database) is real.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith(HOSTING_API) || url.startsWith(HOSTING_UPLOAD)
      ? fake.fetch(input, init)
      : realFetch(input, init);
  }) as typeof fetch;
  slots = fakeStagingBucket();
  setStagingBucketForTests(slots);
  site = await OracleSite.open(PFX);
  // The bucket is new: staging serves nothing of it yet.
  await forgetServedBuild();
  await site.seed();
}, 180_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  setStagingBucketForTests(null);
  setBucketWriteRateForTests(null);
  setWriteBackoffForTests(null);
  setInstallPipelineBackendForTests(null);
  mock.module("google-auth-library", () => realGoogleAuthExports);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.sql((tx) => tx`DELETE FROM deploy_runs WHERE target_id = ${ORACLE_TARGET_ID}::uuid`);
  // The slots this file filled are gone with its bucket.
  await forgetServedBuild();
  await site.close();
});

/** Staging serves no build: the settings row survives the per-file reset, the bucket does not. */
async function forgetServedBuild(): Promise<void> {
  await site.sql(
    (tx) => tx`UPDATE staging_access SET origin_url = NULL, origin_run_id = NULL,
                 served_location = NULL WHERE id = 1`,
  );
}

/** What a Stage's publish recorded (its Hosting version, its slot) and the run's timed steps. */
interface Published {
  readonly location: string;
  readonly stagingLocation: string;
  readonly phases: readonly { readonly phase: string }[];
}

/** A Stage through `deploy.trigger`, with what its publish recorded and the site address it rendered. */
async function stage(
  input: Record<string, unknown> = {},
): Promise<OracleStage & { published: Published; siteUrl: string }> {
  const staged = await site.stage(input);
  const [run] = (await site.sql(
    (tx) =>
      tx`SELECT site_url, publish_summary, phase_timings FROM deploy_runs
         WHERE id = ${staged.runId}::uuid`,
  )) as {
    site_url: string;
    publish_summary: Omit<Published, "phases">;
    phase_timings: Published["phases"];
  }[];
  if (!run) throw new Error(`no run ${staged.runId}`);
  return {
    ...staged,
    published: { ...run.publish_summary, phases: run.phase_timings },
    siteUrl: run.site_url,
  };
}

/** A file's text as compared: the routing manifest without what names the run (as `comparable`). */
function comparableText(rel: string, text: string): string {
  if (rel !== "routing-manifest.json") return text;
  const {
    runId: _r,
    builtAt: _b,
    target: _t,
    ...rest
  } = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(rest, null, 2);
}

/** The build of every page from the state now (the generator, into a directory): path → bytes. */
async function everyPageBuilt(staged: {
  publishAt: string;
  siteUrl: string;
}): Promise<Map<string, string>> {
  const runId = crypto.randomUUID();
  const target: DeployTarget = {
    id: ORACLE_TARGET_ID,
    name: "oracle",
    env: "staging",
    outDir: "output/oracle",
    // The address the Stage rendered: on gcp-firebase the live host.
    baseUrl: staged.siteUrl,
    robotsDefault: "noindex",
  };
  await site.sql(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${runId}::uuid, ${ORACLE_TARGET_ID}::uuid, ${ORACLE_SYS.actorId}::uuid, 'running',
              ${staged.publishAt}::timestamptz)`,
  );
  const built = await runGenerator(site.registry, site.adapter, ORACLE_SYS, {
    cliPath: resolveGeneratorCli(),
    runId,
    target,
    repoRoot: site.root,
    publishAt: staged.publishAt,
    syncCurrent: false,
    retainBuilds: 0,
    mediaDelivery: "link",
  });
  // The oracle's run is no Stage of anything: it leaves no row behind.
  await site.sql((tx) => tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`);
  if (!built.ok) throw new Error(`the oracle build failed: ${built.message} ${built.stderr}`);
  const dir = join(site.root, "output/oracle/builds", runId);
  const files = new Map<string, string>();
  for (const rel of await filesOf(dir)) {
    // A build's description is never served: no upload gets it as a file.
    if (BUILD_INTERNAL_FILES.has(rel)) continue;
    files.set(rel, await comparable(dir, rel));
  }
  return files;
}

/** What the staging slot at `location` holds by its manifest: path → bytes. */
/** The manifest of the slot at `location`. */
function slotManifest(location: string): StagedManifest {
  const body = slots.objects.get(stagedManifestKey(location));
  if (!body) throw new Error(`the slot ${location} has no manifest`);
  return JSON.parse(body.toString()) as StagedManifest;
}

function slotFiles(location: string): Map<string, string> {
  const manifestBody = slots.objects.get(stagedManifestKey(location));
  if (!manifestBody) throw new Error(`the slot ${location} has no manifest`);
  const manifest = JSON.parse(manifestBody.toString()) as StagedManifest;
  const files = new Map<string, string>();
  for (const rel of Object.keys(manifest.files).sort()) {
    const body = slots.objects.get(stagedFileKey(location, rel));
    if (!body) throw new Error(`the slot ${location} lists ${rel} and does not hold it`);
    files.set(rel, comparableText(rel, body.toString("utf8")));
  }
  return files;
}

/** What the Hosting version `versionName` names: path → bytes (Hosting holds them gzipped, by hash). */
function versionFiles(versionName: string): Map<string, string> {
  const version = fake.versions.get(versionName.split("/").pop() ?? "");
  if (!version) throw new Error(`no Hosting version ${versionName}`);
  expect(version.status).toBe("FINALIZED");
  const files = new Map<string, string>();
  for (const [path, hash] of Object.entries(version.files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const gz = fake.blobs.get(hash);
    if (!gz) throw new Error(`the version names ${path} and Hosting holds no bytes for it`);
    const rel = path.slice(1);
    files.set(rel, comparableText(rel, gunzipSync(gz).toString("utf8")));
  }
  return files;
}

/**
 * The slot holds exactly the build of every page; the Stage's Hosting
 * version names files of that build only, with its bytes: all of them for a
 * Stage that handed over every file, only what changed for one that started
 * from the served build.
 */
async function expectEveryPageBuild(
  staged: OracleStage & { published: Published; siteUrl: string },
): Promise<Map<string, string>> {
  const oracle = await everyPageBuilt(staged);
  const slot = slotFiles(staged.published.stagingLocation);
  const version = versionFiles(staged.published.location);
  expect([...slot.keys()]).toEqual([...oracle.keys()]);
  for (const [file, bytes] of oracle) {
    expect({ file, in: "slot", bytes: slot.get(file) }).toEqual({ file, in: "slot", bytes });
  }
  for (const [file, bytes] of version) {
    expect({ file, in: "version", bytes }).toEqual({
      file,
      in: "version",
      bytes: oracle.get(file),
    });
  }
  if (staged.plan.kind === "full") expect([...version.keys()]).toEqual([...oracle.keys()]);
  else expect(version.size).toBeLessThan(oracle.size);
  return oracle;
}

const STAGING_TARGET: DeployTarget = {
  id: ORACLE_TARGET_ID,
  name: "staging",
  env: "staging",
  outDir: "output/staging",
  baseUrl: "",
  robotsDefault: "noindex",
};
const PRODUCTION_TARGET: DeployTarget = {
  ...STAGING_TARGET,
  id: "00000000-0000-0000-0000-0000000018a2",
  name: "production",
  env: "production",
  robotsDefault: "index",
};

/**
 * Publish live of `staged` as deploy.promote asks the publisher for it, and
 * the live version against `oracle`, the build of every page: every file
 * with its bytes, robots.txt the live one.
 */
async function expectLiveIsEveryPageBuild(
  staged: OracleStage & { published: Published; siteUrl: string },
  oracle: ReadonlyMap<string, string>,
): Promise<void> {
  const summary = await firebaseHostingPublisher.promoteToProduction({
    sourceRunId: staged.runId,
    sourceBuildDir: "",
    sourceLocation: staged.published.location,
    sourceStagingLocation: staged.published.stagingLocation,
    fromTarget: STAGING_TARGET,
    toTarget: PRODUCTION_TARGET,
    siteBaseUrl: staged.siteUrl,
    robotsRules: [],
  });
  expect(fake.live[0]).toBe(summary.location);
  const live = versionFiles(summary.location);
  expect([...live.keys()]).toEqual([...oracle.keys()]);
  for (const [file, bytes] of oracle) {
    if (file === "robots.txt") continue;
    expect({ file, in: "live", bytes: live.get(file) }).toEqual({ file, in: "live", bytes });
  }
  expect(live.get("robots.txt")).toContain("Allow: /");
}

const phasesOf = (staged: { published: Published }): string[] =>
  staged.published.phases.map((p) => p.phase);

/** The page's file in a build with one directory per page. */
async function pageFile(pageId: string): Promise<string> {
  const [row] = (await site.sql(
    (tx) => tx`SELECT current_path FROM pages WHERE id = ${pageId}::uuid`,
  )) as { current_path: string }[];
  return join((row?.current_path ?? "").replace(/^\//, ""), "index.html");
}

describe("#1872 — a pipeline Stage on gcp-firebase starts from the build staging serves", () => {
  it("the first Stage hands over every file", async () => {
    const first = await stage();
    expect(first.plan.kind).toBe("full");
    expect(first.published.stagingLocation).toBe("_slots/a");
    expect(phasesOf(first)).not.toContain("publish.base-files");
    const oracle = await expectEveryPageBuild(first);
    // Nothing is live yet: Publish live names every file of the build.
    await expectLiveIsEveryPageBuild(first, oracle);
    expect(fake.clones).toEqual([]);
  }, 300_000);

  it("a Stage of one page hands over that page: the Stage before levelled its slot, Hosting gets one page's bytes", async () => {
    const uploadsBefore = fake.uploadCount;
    slots.writes.length = 0;
    slots.copies.length = 0;
    await site.body(site.ids.team as string, "The team, staged from the served build", null);
    const second = await stage();

    expect(second.plan.kind).toBe("incremental");
    expect(second.published.stagingLocation).toBe("_slots/b");
    // The build started from the served one; the version names what changed.
    expect(phasesOf(second)).toContain("publish.base-files");
    await expectEveryPageBuild(second);

    const teamFile = await pageFile(site.ids.team as string);
    const homeFile = await pageFile(site.ids.home as string);
    // The changed page's bytes passed the admin; the kept page's did not,
    // and needed no copy either: epic #1872 — the first Stage levelled
    // slot b with its build once it was recorded.
    expect(slots.writes).toContain(stagedFileKey("_slots/b", teamFile));
    expect(slots.writes).not.toContain(stagedFileKey("_slots/b", homeFile));
    expect(slots.copies.filter((k) => k.startsWith("_slots/b/"))).toEqual([]);
    // This Stage's own tail levelled slot a: the changed page went over, the kept one did not.
    expect(slots.copies).toContain(stagedFileKey("_slots/a", teamFile));
    expect(slots.copies).not.toContain(stagedFileKey("_slots/a", homeFile));
    expect(slotManifest("_slots/a")).toEqual(slotManifest("_slots/b"));
    // Hosting held every kept file already: far fewer uploads than files.
    const files = slotFiles(second.published.stagingLocation).size;
    expect(fake.uploadCount - uploadsBefore).toBeLessThan(files / 2);
  }, 300_000);

  it("the next one finds its slot level: it carries nothing over, and its tail levels the other", async () => {
    slots.writes.length = 0;
    slots.copies.length = 0;
    await site.body(site.ids.n2 as string, "News 2, staged from the served build", null);
    const third = await stage();

    expect(third.published.stagingLocation).toBe("_slots/a");
    expect(phasesOf(third)).toContain("publish.base-files");
    await expectEveryPageBuild(third);

    const teamFile = await pageFile(site.ids.team as string);
    const newsFile = await pageFile(site.ids.n2 as string);
    // Slot a holds the second Stage's build already (its tail): the team
    // page (changed by the Stage before) is no copy any more; the page of
    // this Stage is written, and nothing is copied into slot a.
    expect(slots.copies.filter((k) => k.startsWith("_slots/a/"))).toEqual([]);
    expect(slots.copies).not.toContain(stagedFileKey("_slots/a", teamFile));
    expect(slots.writes).toContain(stagedFileKey("_slots/a", newsFile));
    // Its tail: slot b becomes this build's twin.
    expect(slots.copies).toContain(stagedFileKey("_slots/b", newsFile));
    expect(slotManifest("_slots/b")).toEqual(slotManifest("_slots/a"));
  }, 300_000);

  it("Publish live after two Stages that each changed one page serves exactly the build of every page", async () => {
    await site.body(site.ids.team as string, "The team, staged again", null);
    const fourth = await stage();
    expect(fourth.plan.kind).toBe("incremental");
    expect(phasesOf(fourth)).toContain("publish.base-files");
    const oracle = await expectEveryPageBuild(fourth);
    const clonesBefore = fake.clones.length;
    await expectLiveIsEveryPageBuild(fourth, oracle);
    // Made from the live version: a copy, unfinalized, with no filter.
    expect(fake.clones.slice(clonesBefore)).toEqual([
      { sourceVersion: expect.any(String), finalize: false },
    ]);
  }, 300_000);

  it("a new page and then its deletion: its files come and go in the slot and in the version", async () => {
    const created = await site.page("n7", { parentPageId: site.ids.news });
    await site.body(created, "News 7", null);
    const createdFile = await pageFile(created);
    const added = await stage();
    expect(added.plan.kind).toBe("incremental");
    expect(phasesOf(added)).toContain("publish.base-files");
    await expectLiveIsEveryPageBuild(added, await expectEveryPageBuild(added));
    expect(slotFiles(added.published.stagingLocation).has(createdFile)).toBe(true);

    await site.run("pages.delete", { pageId: created });
    const removed = await stage();
    expect(removed.plan.kind === "incremental" && removed.plan.removed).toBe(1);
    expect(phasesOf(removed)).toContain("publish.base-files");
    const oracle = await expectEveryPageBuild(removed);
    expect(slotFiles(removed.published.stagingLocation).has(createdFile)).toBe(false);
    expect(versionFiles(removed.published.location).has(createdFile)).toBe(false);
    // Live had the page (the Stage before was published): Publish live takes it out.
    await expectLiveIsEveryPageBuild(removed, oracle);
    // The slot object itself is gone, not only its line in the manifest.
    expect(slots.objects.has(stagedFileKey(removed.published.stagingLocation, createdFile))).toBe(
      false,
    );
  }, 600_000);

  it("a Stage without a change starts from the served build too; one of every page hands over every file again", async () => {
    const unchanged = await stage();
    expect(unchanged.plan.kind).toBe("incremental");
    expect(phasesOf(unchanged)).toContain("publish.base-files");
    await expectEveryPageBuild(unchanged);

    // "Build everything again": no base, every file handed over, the same site.
    const rebuilt = await stage({
      rebuildAll: { reason: "the test compares a build of every page" },
    });
    expect(rebuilt.plan.kind).toBe("full");
    expect(phasesOf(rebuilt)).not.toContain("publish.base-files");
    await expectEveryPageBuild(rebuilt);
  }, 600_000);
});
