// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a pipeline Stage on gcp-firebase whose build starts from the
 * one staging serves (`BuildOutput.startFrom` → `BuildUpload.startFrom`):
 * the real pipeline and the real publisher through `deploy.trigger`, a real
 * Postgres, Firebase Hosting and the staging bucket in memory.
 *
 * The pipeline hands such a Stage's upload only the files it wrote and the
 * paths that are gone; the staging slot and the Hosting version get every
 * other file from the served build. This test pins that the two sides fit:
 * after each Stage, what the slot holds and what the Hosting version names
 * is, file for file and byte for byte, what the generator writes when it
 * builds every page of the same state into a directory.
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
  fake = new FakeFirebase(SITE);
  // Everything but Hosting (the shards' own requests, the database) is real.
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith(HOSTING_API) || url.startsWith(HOSTING_UPLOAD)
      ? fake.fetch(input, init)
      : realFetch(input, init);
  }) as typeof fetch;
  slots = fakeStagingBucket();
  setStagingBucketForTests(slots.bucket);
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

/** Both destinations of the Stage hold exactly the build of every page. */
async function expectEveryPageBuild(
  staged: OracleStage & { published: Published; siteUrl: string },
): Promise<void> {
  const oracle = await everyPageBuilt(staged);
  const slot = slotFiles(staged.published.stagingLocation);
  const version = versionFiles(staged.published.location);
  expect([...slot.keys()]).toEqual([...oracle.keys()]);
  expect([...version.keys()]).toEqual([...oracle.keys()]);
  for (const [file, bytes] of oracle) {
    expect({ file, in: "slot", bytes: slot.get(file) }).toEqual({ file, in: "slot", bytes });
    expect({ file, in: "version", bytes: version.get(file) }).toEqual({
      file,
      in: "version",
      bytes,
    });
  }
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
    await expectEveryPageBuild(first);
  }, 300_000);

  it("a Stage of one page hands over that page: the empty slot takes the rest as copies, Hosting gets one page's bytes", async () => {
    const uploadsBefore = fake.uploadCount;
    slots.writes.length = 0;
    slots.copies.length = 0;
    await site.body(site.ids.team as string, "The team, staged from the served build", null);
    const second = await stage();

    expect(second.plan.kind).toBe("incremental");
    expect(second.published.stagingLocation).toBe("_slots/b");
    // The build started from the served one, and the version named the rest.
    expect(phasesOf(second)).toContain("publish.base-files");
    await expectEveryPageBuild(second);

    const teamFile = await pageFile(site.ids.team as string);
    const homeFile = await pageFile(site.ids.home as string);
    // The changed page's bytes passed the admin; the kept page's did not:
    // slot b was empty, so it came over as a server-side copy.
    expect(slots.writes).toContain(stagedFileKey("_slots/b", teamFile));
    expect(slots.writes).not.toContain(stagedFileKey("_slots/b", homeFile));
    expect(slots.copies).toContain(stagedFileKey("_slots/b", homeFile));
    // Hosting held every kept file already: far fewer uploads than files.
    const files = Object.keys(
      fake.versions.get(second.published.location.split("/").pop() ?? "")?.files ?? {},
    ).length;
    expect(fake.uploadCount - uploadsBefore).toBeLessThan(files / 2);
  }, 300_000);

  it("the next one finds the slot one Stage behind: it copies what the Stage before changed", async () => {
    slots.writes.length = 0;
    slots.copies.length = 0;
    await site.body(site.ids.n2 as string, "News 2, staged from the served build", null);
    const third = await stage();

    expect(third.published.stagingLocation).toBe("_slots/a");
    expect(phasesOf(third)).toContain("publish.base-files");
    await expectEveryPageBuild(third);

    const teamFile = await pageFile(site.ids.team as string);
    const homeFile = await pageFile(site.ids.home as string);
    const newsFile = await pageFile(site.ids.n2 as string);
    // Slot a holds the first Stage's build: the team page (changed by the
    // Stage before) is copied, the page of this Stage written, the home
    // page untouched.
    expect(slots.copies).toContain(stagedFileKey("_slots/a", teamFile));
    expect(slots.writes).toContain(stagedFileKey("_slots/a", newsFile));
    expect(slots.copies).not.toContain(stagedFileKey("_slots/a", homeFile));
    expect(slots.writes).not.toContain(stagedFileKey("_slots/a", homeFile));
  }, 300_000);

  it("a new page and then its deletion: its files come and go in the slot and in the version", async () => {
    const created = await site.page("n7", { parentPageId: site.ids.news });
    await site.body(created, "News 7", null);
    const createdFile = await pageFile(created);
    const added = await stage();
    expect(added.plan.kind).toBe("incremental");
    expect(phasesOf(added)).toContain("publish.base-files");
    await expectEveryPageBuild(added);
    expect(slotFiles(added.published.stagingLocation).has(createdFile)).toBe(true);

    await site.run("pages.delete", { pageId: created });
    const removed = await stage();
    expect(removed.plan.kind === "incremental" && removed.plan.removed).toBe(1);
    expect(phasesOf(removed)).toContain("publish.base-files");
    await expectEveryPageBuild(removed);
    expect(slotFiles(removed.published.stagingLocation).has(createdFile)).toBe(false);
    expect(versionFiles(removed.published.location).has(createdFile)).toBe(false);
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
