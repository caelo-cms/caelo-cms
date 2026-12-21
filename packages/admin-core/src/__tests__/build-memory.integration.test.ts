// SPDX-License-Identifier: MPL-2.0

/**
 * #1271 — Stage memory does not grow with the site.
 *
 * On 2026-10-30 a 2 GiB admin was OOM-killed staging 122 pages: the build
 * held every page, copied every image into the build (memory on Cloud Run)
 * and the Firebase publisher gzipped every file into the heap at once. This
 * test stages the same site at 1,000 and at 10,000 pages, every page with
 * images, through the real generator subprocess and the Firebase Hosting
 * publisher (in-memory Hosting, no network), and asserts:
 *
 *   - the generator's peak resident memory stays flat (it holds a page
 *     batch and a small record per page, never every page);
 *   - the admin side's live memory during the Stage stays flat (bounded
 *     hashing, uploads streamed, media referenced by stored digest);
 *   - not one media file goes through the build: after the first Stage
 *     uploaded the media, a Stage of ten times the pages uploads no media.
 *
 * Pages are bulk-inserted with SQL (clones of one page built through the
 * ops), so the 10k fixture takes seconds, not minutes.
 *
 * The admin is this test runner, so its resident set is the runner's: what
 * it allocated before, and the garbage the collector has not returned yet.
 * On unchanged code that read 53–128 MB of growth (#1441). The admin side
 * is therefore measured as what stays alive: a full collection before each
 * sample, then the engine's heap size, held to a budget per page. A
 * whole-site buffer is alive by definition; garbage is not. The collections
 * also keep the resident peak near the live set, so its check stays, for
 * memory outside the engine's accounting.
 *
 * The comparison is the same Stage at two sizes. Two warm-up Stages put the
 * media on Hosting and into both staging slots first, so neither measured
 * Stage moves a media byte. The media's first upload, in the 1k Stage only,
 * read as up to 14 MB while it ran, and a sample that hit it took that much
 * off the growth (CI read the 1k peak anywhere from 0 to 18 MB).
 *
 * #1971 — two more things made the growth swing, between 20 and 45 MB in
 * CI against the 35 MB allowed. The clones' media were paths the link check
 * reports, two findings on every page that the Stage's link check holds for
 * the whole site (see `mediaIds`); and the staging slot's write window raced
 * every write in flight on every file, leaving up to 13 MB of promise
 * reactions alive for a moment of the build (deploy/staging-slots.ts). With
 * both gone the growth reads 8–12 MB, the link check's chunk of 4,000 pages
 * at 10k; the log line gives the peak of each part of both Stages.
 *
 * #2023 — the generator was held to its peak resident set, which grew by
 * 110–130 MB from 1k to 10k pages on unchanged code against the 128 MB
 * allowed. Measured: 52 MB of it is what the generator keeps alive, a record
 * of about 6.1 KB per page; the rest is garbage awaiting a collection and the
 * pages the allocators keep after one, which follow the collector's timing.
 * And the peak itself was a sample a second: the generator read the
 * high-water mark it inherited from the admin (process-memory.ts). The
 * generator is now held to what it keeps alive per page, read after full
 * collections in its measuring mode (`CAELO_GENERATOR_LIVE_HEAP`), and its
 * own peak to a coarse bar; the log line gives its live heap per phase.
 */

import { heapStats } from "bun:jsc";
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext, PhaseTiming } from "@caelo-cms/shared";
import { SQL } from "bun";
import * as realGoogleAuth from "google-auth-library";
import sharp from "sharp";
import { buildDirOf } from "../deploy/build-cleanup.js";
import { setStagingBucketForTests } from "../deploy/staging-slots.js";
import { runMediaPipeline } from "../media/pipeline.js";
import { LocalVolumeAdapter, setMediaStorage } from "../media/storage.js";
import { effectiveOutDir, setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import {
  type CloudEmulation,
  emulatedCloudStore,
  pollingLauncher,
} from "../stage/pipeline/cloud-emulation.js";
import { childProcessLauncher } from "../stage/pipeline/launcher.js";
import { setInstallPipelineBackendForTests } from "../stage/pipeline/stage-build.js";
import { DirectoryStore } from "../stage/pipeline/store.js";
import { FakeFirebaseHosting } from "./fixtures/fake-firebase-hosting.js";
import { fakeStagingBucket } from "./fixtures/fake-staging-bucket.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const realGoogleAuthExports = { ...realGoogleAuth };
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "memory-test-token" }) };
    }
  },
}));

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SITE = "memory-site";
const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "build-memory-test",
};
const MEDIA = 24;
const SIZES = [1_000, 10_000] as const;
/**
 * The warm-up Stages' site: page g shows photos g and g + 7 (mod
 * {@link MEDIA}), so these pages show every photo.
 */
const WARM_UP_PAGES = 100;
/**
 * #2023 — what the generator may keep alive per page the site grows by. It
 * keeps a record per page by design (docs/dev/build-memory.md, "What still
 * grows with the site"): the page rows, list and link data, SEO rows and
 * URLs, the build plan's faces, the site files' entries (sitemap lines,
 * routing, CSP facts) and the check verdicts' keys. Measured from 1k to 10k
 * pages: 6,082–6,128 B per page in 18 CI runs (52.2–52.6 MB), read in the
 * generator's measuring mode, after a full collection at the end of every
 * phase and after every chunk. The bar leaves about 1 KB a page (9 MB at
 * 10k) for a record a change adds; more is a decision to take with the
 * numbers. A build that holds every page's HTML read 11,476–11,488 B per
 * page when tried on purpose.
 */
const MAX_GENERATOR_LIVE_BYTES_PER_PAGE = 7 * 1024;
/**
 * #2023 — how much the generator's peak resident set may grow from 1k to 10k
 * pages: a coarse guard for memory the live check cannot see (allocations
 * outside the engine's accounting). Of the growth, the live heap is 52 MB;
 * the rest is garbage awaiting a collection and the pages the allocators
 * keep after one. With the measuring mode's collections at the phase ends
 * the growth read 87–106 MB in 18 CI runs, the generator's own peak
 * (process-memory.ts); without them, and with the peak a sample a second,
 * it read 110–130 MB. The bar leaves 54 MB above the highest reading, 30
 * above the highest without the collections. It is not what catches a
 * record per page: the build that holds every page's HTML grew 141–156 MB.
 */
const MAX_GENERATOR_RSS_GROWTH_MB = 160;
/**
 * How much the upload's peak in the admin may grow from 1k to 10k pages,
 * against where its Stage started. What grew before #1271 was the site
 * itself (generator 385 → 886 MB, admin 1,471 → 3,461 MB on the same fixture
 * shape); the admin's live memory below is the finer check.
 */
const MAX_ADMIN_RSS_GROWTH_MB = 128;
/**
 * What the admin may keep alive per page the site grows by: the records of
 * docs/dev/build-memory.md, 1.1–1.7 KB per page measured (the link check's
 * model is the largest). An upload that keeps every page's bytes and gzip
 * read ~8 KB per page when tried on purpose.
 */
const MAX_ADMIN_LIVE_BYTES_PER_PAGE = 4096;
/**
 * The same for a Stage the pipeline builds, whose coordinator does in the
 * admin what the generator does in a process of its own: it keeps every
 * page's recorded state and sitemap entry until the site files are
 * written. #2053 spilled the entries and record lines to the run store and
 * cut the per-page maps: 4.9–5.4 KB per page measured in the cloud model
 * (43.4–46.1 MB from 1k to 10k pages; 7.3 KB before). The rest is what the
 * site assembly needs at its end; moving that out of memory as well would
 * add a pass of range reads to every full Stage's finish, and the
 * trade-off is in docs/dev/stage-pipeline.md, section 2.
 */
const PIPELINE_LIVE_BYTES_PER_PAGE = 6 * 1024;
/**
 * How far apart the admin's live memory is sampled. Dense: a Stage's largest
 * moment is a short read, and sparse samples hit or miss it (250 ms read
 * 4–22 MB of growth on unchanged code).
 */
const LIVE_SAMPLE_MS = 40;

const realFetch = globalThis.fetch;
const hosting = new FakeFirebaseHosting(SITE, realFetch);
const slots = fakeStagingBucket({ keepBodies: false });
/** A media file in the staging slot (`_slots/a/_assets/memory-photo-3/…webp`). */
const SLOT_MEDIA_FILE = /\/_assets\/.+\.(?:jpe?g|png|webp|avif|gif)$/;
let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let root: string;
let templateId = "";
let heroId = "";
let headerId = "";
let headerContent = "";
/**
 * The media library's ids. The pages reference them as `caelo:media/<id>`,
 * which is what the write ops store (#724): a cloned page must hold what
 * its op-built original holds. #1971 — the clones held `/_caelo/media/<slug>`
 * paths, which the link check reports as literal links: two findings on
 * every page, which the Stage's link check (#1882, #1926) keeps in memory
 * for the whole site, about 3.7 KB per page, and which made the growth read
 * up to 37 MB against the 35 MB this test allows.
 */
const mediaIds: string[] = [];
const restore: (() => Promise<void>)[] = [];
let seeded = 0;

async function ok<T>(op: string, input: unknown, ctx = SYSTEM): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function system<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL!);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx);
    });
  } finally {
    await sql.end();
  }
}

/** This fixture's rows (templates survive the per-file reset: seed data). */
async function wipe(): Promise<void> {
  await system(async (tx) => {
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE template_id IN (SELECT id FROM templates WHERE slug = 'memory-tpl'))`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE template_id IN (SELECT id FROM templates WHERE slug = 'memory-tpl'))`;
    await tx`DELETE FROM pages WHERE template_id IN (SELECT id FROM templates WHERE slug = 'memory-tpl')`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE 'memory-%')`;
    await tx`DELETE FROM modules WHERE slug LIKE 'memory-%'`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = 'memory-tpl')`;
    await tx`DELETE FROM templates WHERE slug = 'memory-tpl'`;
    await tx`DELETE FROM media_assets WHERE slug LIKE 'memory-photo-%'`;
  });
}

/**
 * The cloned pages and their rows, and the runs: the next Stage starts from
 * the seed page alone, with no record (the pipeline's measurement after the
 * generator's).
 */
async function removePages(): Promise<void> {
  await system(async (tx) => {
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE 'mem-%')`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE 'mem-%')`;
    await tx`DELETE FROM pages WHERE slug LIKE 'mem-%'`;
    await tx`DELETE FROM content_instances WHERE module_id = ${heroId}::uuid`;
  });
  seeded = 0;
}

/**
 * The far end of a bucket's round trips (scripts/scale-gate/fake-cloud.ts,
 * the stage-time harness's): each call waits as long as it does from Cloud
 * Run. Stopped by the returned function.
 */
async function startFakeCloud(): Promise<[CloudEmulation, () => void]> {
  const script = join(import.meta.dir, "../../../../scripts/scale-gate/fake-cloud.ts");
  const child = Bun.spawn(["bun", script, "--port", "0"], { stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`fake-cloud ended before it listened: ${text}`);
    text += new TextDecoder().decode(value);
    const port = /on 127\.0\.0\.1:(\d+)/.exec(text)?.[1];
    if (port !== undefined) {
      reader.releaseLock();
      return [{ origin: `http://127.0.0.1:${port}` }, () => child.kill()];
    }
  }
}

/** A small photo-like PNG: smoothed noise, so its variants are real files. */
async function photo(seed: number): Promise<Uint8Array> {
  const w = 60;
  const h = 40;
  const raw = Buffer.alloc(w * h * 3);
  let x = seed * 2654435761;
  for (let k = 0; k < raw.length; k += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    raw[k] = x >>> 24;
  }
  return new Uint8Array(
    await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .resize(900, 600)
      .jpeg({ quality: 80 })
      .toBuffer(),
  );
}

/** Clone the seed page `n` times (pages, SEO rows, content, placements). */
async function seedTo(n: number): Promise<void> {
  const from = seeded + 1;
  if (n < from) return;
  const ids = JSON.stringify(mediaIds);
  await system(async (tx) => {
    await tx`
      INSERT INTO pages (slug, title, template_id, status)
      SELECT 'mem-' || g, 'Memory page ' || g, ${templateId}::uuid, 'published'
      FROM generate_series(${from}::int, ${n}::int) g`;
    await tx`
      INSERT INTO pages_seo (page_id, meta_description)
      SELECT p.id, 'A page of the build-memory fixture.' FROM pages p
      WHERE p.slug LIKE 'mem-%' AND NOT EXISTS (SELECT 1 FROM pages_seo s WHERE s.page_id = p.id)`;
    await tx`
      INSERT INTO content_instances (module_id, slug, values)
      SELECT ${heroId}::uuid, 'mem-hero-' || g,
             jsonb_build_object(
               'hero_title', 'Memory page ' || g,
               'hero_image', 'caelo:media/' || ((${ids}::text)::jsonb ->> (g % ${MEDIA})),
               'inline_image', 'caelo:media/' || ((${ids}::text)::jsonb ->> ((g + 7) % ${MEDIA})),
               'body', repeat('Copy of page ' || g || ' about crawling, rendering and indexing. ', 40))
      FROM generate_series(${from}::int, ${n}::int) g`;
    await tx`
      INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
      SELECT p.id, 'content', 0, ${headerId}::uuid, ${headerContent}::uuid, 'synced'
      FROM pages p
      WHERE p.slug LIKE 'mem-%' AND NOT EXISTS (SELECT 1 FROM page_modules pm WHERE pm.page_id = p.id)`;
    await tx`
      INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
      SELECT p.id, 'content', 1, ${heroId}::uuid, ci.id, 'unsynced'
      FROM pages p JOIN content_instances ci ON ci.slug = 'mem-hero-' || substr(p.slug, 5)
      WHERE p.slug LIKE 'mem-%'
        AND NOT EXISTS (SELECT 1 FROM page_modules pm WHERE pm.page_id = p.id AND pm.position = 1)`;
  });
  seeded = n;
}

/** The stored gzip hash of every media file (what Hosting knows them by). */
async function mediaHashes(): Promise<string[]> {
  const rows = (await system((tx) => tx`SELECT gzip_sha256 FROM media_variants`)) as {
    gzip_sha256: string;
  }[];
  return rows.map((r) => r.gzip_sha256);
}

interface StageResult {
  generatorPeakMb: number;
  /** #2023 — the most the generator kept alive, read after a full collection. */
  generatorLiveMb: number;
  /** The generator's phase that left {@link generatorLiveMb}. */
  generatorLivePeakIn: string;
  /** What each generator phase left alive, in MiB (`generator.gc`: the most after a chunk). */
  generatorLiveByPhase: Readonly<Record<string, number>>;
  uploadPeakMb: number;
  /** The admin's resident memory as the Stage started. */
  startMb: number;
  /** What the Stage added to the admin's live memory at its peak. */
  adminLivePeakMb: number;
  /** Samples behind {@link adminLivePeakMb}: a handful would miss the peak. */
  adminLiveSamples: number;
  /** Where in the Stage the peak was read ({@link stagePart}). */
  adminLivePeakIn: string;
  /** #1971 — the peak of each part of the Stage, so a failure says which part grew. */
  adminLiveByPart: Readonly<Record<string, number>>;
  /** Media files (by gzip hash) this Stage uploaded. */
  mediaUploaded: number;
  /** Media files this Stage wrote into the staging slot (#1330). */
  slotMediaWrites: number;
  /**
   * The most bytes the build ever had on the admin's disk. On Cloud Run that
   * disk is memory (tmpfs), so it counts like RSS (#1271: only the build's
   * description may be there; the files stream to the provider).
   */
  localPeakBytes: number;
  /** Bytes the build uploaded to Hosting (its pages, bundles, manifests). */
  uploadedPages: number;
}

/** The largest total size the build directories under `dir` reached while `run` ran. */
async function peakDiskBytes<T>(dir: string, run: () => Promise<T>): Promise<[T, number]> {
  let peak = 0;
  let running = true;
  const size = async (d: string): Promise<number> => {
    let total = 0;
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const path = join(d, e.name);
      if (e.isDirectory()) total += await size(path);
      else total += (await stat(path).catch(() => ({ size: 0 }))).size;
    }
    return total;
  };
  const loop = (async () => {
    while (running) {
      peak = Math.max(peak, await size(dir));
      await Bun.sleep(100);
    }
  })();
  try {
    const out = await run();
    return [out, peak];
  } finally {
    running = false;
    await loop;
    peak = Math.max(peak, await size(dir));
  }
}

/**
 * This process's live memory, in MiB, after a full collection: the engine's
 * heap size, which counts its objects and the memory outside them it was
 * told about (buffers, string contents). `extraMemorySize` is part of it
 * already; adding it again counted every buffer and every string twice, so
 * a Stage's buffer-heavy moments read double (#1271).
 */
function liveMb(): number {
  Bun.gc(true);
  return heapStats().heapSize / 1048576;
}

/** The most a run added to this process's live memory, and when. */
interface LivePeak {
  readonly mb: number;
  /** `performance.now()` of the sample that read it. */
  readonly at: number;
  readonly samples: number;
  /** #1971 — the most it added in each part of the Stage ({@link stagePart}). */
  readonly byPart: Readonly<Record<string, number>>;
}

/**
 * The most `run` added to this process's live memory ({@link liveMb}). The
 * sample stops the world, so it is taken {@link LIVE_SAMPLE_MS} apart, not
 * back to back; a buffer that grows with the site lives for many samples.
 */
async function peakLive<T>(run: () => Promise<T>): Promise<[T, LivePeak]> {
  const start = liveMb();
  let peak = start;
  let at = performance.now();
  let samples = 0;
  const byPart: Record<string, number> = {};
  let running = true;
  const loop = (async () => {
    while (running) {
      await Bun.sleep(LIVE_SAMPLE_MS);
      const mb = liveMb();
      const now = performance.now();
      const part = stagePart(now);
      byPart[part] = Math.max(byPart[part] ?? 0, mb - start);
      if (mb > peak) {
        peak = mb;
        at = now;
      }
      samples += 1;
    }
  })();
  try {
    const out = await run();
    return [out, { mb: peak - start, at, samples, byPart }];
  } finally {
    running = false;
    await loop;
  }
}

/**
 * When the running Stage opened its Hosting version (its checks are done and
 * the generator starts) and finalized it (the build is uploaded), read off
 * the publisher's calls, so a reading can be placed without a hook in the
 * Stage itself.
 */
const stageMarks = { opened: Number.POSITIVE_INFINITY, finalized: Number.POSITIVE_INFINITY };

const markingFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (init?.method === "POST" && url.endsWith(`/sites/${SITE}/versions`)) {
    stageMarks.opened = performance.now();
  }
  if (init?.method === "PATCH" && url.includes("updateMask=status,config")) {
    stageMarks.finalized = performance.now();
  }
  return hosting.fetch(input, init);
};

/** Which part of the Stage a moment at `at` fell in (see {@link stageMarks}). */
function stagePart(at: number): string {
  if (at < stageMarks.opened) return "the checks before the build (link references, SEO, plugins)";
  if (at < stageMarks.finalized) return "the build streaming into the upload";
  return "the publish and the run's record";
}

async function stage(): Promise<StageResult> {
  const before = hosting.uploaded.length;
  const pagesBefore = hosting.uploadedBytes;
  const slotWritesBefore = slots.writes.length;
  stageMarks.opened = Number.POSITIVE_INFINITY;
  stageMarks.finalized = Number.POSITIVE_INFINITY;
  // #1877 — where this run's build would be on disk (tmpfs on Cloud Run).
  const runId = crypto.randomUUID();
  const buildDir = buildDirOf(
    root,
    effectiveOutDir("gcp-firebase", "staging", "output/staging"),
    runId,
  );
  const [[staged, adminLive], localPeakBytes] = await peakDiskBytes(buildDir, () =>
    peakLive(() =>
      ok<{ runId: string; phases: PhaseTiming[] }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: root,
        runId,
      }),
    ),
  );
  expect(existsSync(buildDir)).toBe(false);
  console.info(
    "[build-memory] phases",
    staged.phases
      .map(
        (p) =>
          `${p.phase}:${p.ms}ms/${p.cpuMs ?? "-"}cpu/${p.peakRssMb ?? "-"}MB${p.liveHeapMb === undefined ? "" : `/${p.liveHeapMb}MB-live`}`,
      )
      .join(" "),
  );
  const peak = (prefix: string) =>
    Math.max(
      0,
      ...staged.phases.filter((p) => p.phase.startsWith(prefix)).map((p) => p.peakRssMb ?? 0),
    );
  // #2023 — in the measuring mode every lap of the generator reads its live
  // heap, and the collection after each chunk its own (`gc`). A pipeline
  // Stage has no generator process: its coordinator runs in the admin, whose
  // live memory is `adminLive`, and its shards apart.
  const singleBuild = process.env.CAELO_STAGE_PIPELINE !== "1";
  const live = singleBuild
    ? staged.phases.filter((p) => p.phase.startsWith("generator.") && p.liveHeapMb !== undefined)
    : [];
  if (singleBuild) {
    expect(live.map((p) => p.phase)).toEqual(
      expect.arrayContaining([
        "generator.load-content",
        "generator.gc",
        "generator.batches",
        "generator.manifests",
      ]),
    );
  }
  const livePeak = live.reduce<PhaseTiming | null>(
    (a, b) => (a === null || (b.liveHeapMb ?? 0) > (a.liveHeapMb ?? 0) ? b : a),
    null,
  );
  return {
    generatorPeakMb: peak("generator."),
    generatorLiveMb: livePeak?.liveHeapMb ?? 0,
    generatorLivePeakIn: livePeak?.phase ?? "no generator process (a pipeline Stage)",
    generatorLiveByPhase: Object.fromEntries(
      live.map((p) => [p.phase.slice("generator.".length), p.liveHeapMb ?? 0]),
    ),
    uploadPeakMb: peak("publish."),
    startMb: staged.phases.find((p) => p.phase === "prepare")?.peakRssMb ?? 0,
    adminLivePeakMb: adminLive.mb,
    adminLiveSamples: adminLive.samples,
    adminLivePeakIn: stagePart(adminLive.at),
    adminLiveByPart: adminLive.byPart,
    mediaUploaded: (await mediaHashes()).filter((h) => hosting.uploaded.slice(before).includes(h))
      .length,
    slotMediaWrites: slots.writes
      .slice(slotWritesBefore)
      .filter((name) => SLOT_MEDIA_FILE.test(name)).length,
    localPeakBytes,
    uploadedPages: hosting.uploadedBytes - pagesBefore,
  };
}

beforeAll(async () => {
  Object.assign(process.env, {
    CAELO_PROVIDER: "gcp-firebase",
    CAELO_STAGING_GATE_SECRET: "memory-gate-secret",
    CAELO_FIREBASE_SITE: SITE,
    CAELO_GATEWAY_SERVICE: "gateway",
    CAELO_GATEWAY_REGION: "europe-west1",
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    // #2023 — the generator records its live heap at every phase's end.
    CAELO_GENERATOR_LIVE_HEAP: "1",
  });
  globalThis.fetch = markingFetch as typeof fetch;
  // #1330 — a Stage mirrors its build into the private staging bucket; the
  // fake keeps no page bytes, so it adds nothing to the measured memory.
  setStagingBucketForTests(slots);
  restore.push(async () => setStagingBucketForTests(null));
  restore.push(await pinSiteBaseUrl(ADMIN_URL!, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL!, "en"));
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await wipe();
  root = await mkdtemp(join(tmpdir(), "caelo-build-memory-"));
  process.env.MEDIA_ROOT_DIR = join(root, "media");
  const storage = new LocalVolumeAdapter(join(root, "media"));
  setMediaStorage(storage);
  await ok("staging_access.seed_host", { host: "staging.example.com" });

  for (let i = 0; i < MEDIA; i += 1) {
    const body = await photo(i + 1);
    const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    const result = await runMediaPipeline(sha, "image/jpeg", body);
    for (const v of result.variants) await storage.put(v.storageKey, v.body, v.contentType);
    const up = await ok<{ assetId: string }>("media.upload", {
      sha256: sha,
      originalName: `memory-${i}.jpg`,
      name: `memory-photo-${i}`,
      mime: "image/jpeg",
      sizeBytes: body.byteLength,
      width: result.width,
      height: result.height,
      alt: `Memory photo ${i}`,
      storageKey: result.variants[0]?.storageKey ?? `${sha}/orig`,
      variants: result.variants.map((v) => ({
        variant: v.variant,
        format: v.format,
        width: v.width,
        height: v.height,
        sizeBytes: v.sizeBytes,
        storageKey: v.storageKey,
        digest: v.digest,
      })),
    });
    mediaIds.push(up.assetId);
  }

  templateId = (
    await ok<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: "memory-tpl",
      displayName: "Memory",
      html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
      css: "body{margin:0}",
    })
  ).templateId;
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const mod = async (slug: string, html: string, fields: string[]) =>
    (
      await ok<{ moduleId: string }>("modules.create", {
        slug,
        displayName: slug,
        html,
        css: `.${slug}{padding:1rem}`,
        fields: fields.map((name) => ({ name, kind: "text", label: name })),
      })
    ).moduleId;
  headerId = await mod("memory-header", `<header class="memory-header">{{brand}}</header>`, [
    "brand",
  ]);
  heroId = await mod(
    "memory-hero",
    `<section class="memory-hero"><img src="{{hero_image}}" alt="{{hero_title}}"><h1>{{hero_title}}</h1><p>{{body}}</p><img src="{{inline_image}}" alt="inline"></section>`,
    ["hero_title", "hero_image", "inline_image", "body"],
  );
  headerContent = (
    await ok<{ contentInstanceId: string }>("content_instances.create", {
      moduleId: headerId,
      slug: "memory-header-content",
      displayName: "Memory header",
      purpose: "Site-wide chrome of the build-memory fixture.",
      values: { brand: "Memory" },
    })
  ).contentInstanceId;
  // The home page, through the ops; every other page is its SQL clone.
  const { pageId } = await ok<{ pageId: string }>("pages.build_page", {
    page: { slug: "home", title: "Home", templateId },
    modules: [
      {
        blockName: "content",
        moduleId: headerId,
        content: { source: "existing", contentInstanceId: headerContent },
      },
    ],
  });
  await ok("pages.update", { pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId, metaDescription: "Home of the build-memory fixture." });
}, 300_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  mock.module("google-auth-library", () => realGoogleAuthExports);
  for (const undo of restore.reverse()) await undo();
  await wipe();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
});

describe("#1271 Stage memory is flat in the site's size", () => {
  it(
    "1k vs 10k pages with media: flat live memory and peak RSS, and no media byte in a Stage that needs none",
    async () => {
      // The warm-up: the first Stage puts the media on Hosting and into one
      // staging slot; epic #1872 — its levelling then copies them into the
      // other one, server-side, so the second Stage writes none.
      await seedTo(WARM_UP_PAGES);
      const firstWarmUp = await stage();
      const secondWarmUp = await stage();
      expect(firstWarmUp.mediaUploaded).toBe((await mediaHashes()).length);
      expect(firstWarmUp.slotMediaWrites).toBeGreaterThan(0);
      expect(secondWarmUp.mediaUploaded).toBe(0);
      expect(secondWarmUp.slotMediaWrites).toBe(0);

      const results = new Map<number, StageResult>();
      for (const n of SIZES) {
        await seedTo(n);
        results.set(n, await stage());
      }
      const small = results.get(SIZES[0]) as StageResult;
      const large = results.get(SIZES[1]) as StageResult;
      console.info("[build-memory]", JSON.stringify(Object.fromEntries(results)));

      // Hosting and both slots have the media; ten times the pages reference
      // the same files, so not one is sent again, to either.
      for (const r of [small, large]) {
        expect(r.mediaUploaded).toBe(0);
        expect(r.slotMediaWrites).toBe(0);
      }

      // #2023 — what the generator keeps alive grows by its records per page;
      // its resident set, by those plus garbage and allocator pages.
      const generatorLiveGrowthMb = large.generatorLiveMb - small.generatorLiveMb;
      const livePhases = Object.keys(large.generatorLiveByPhase)
        .map(
          (phase) =>
            `${phase} ${small.generatorLiveByPhase[phase] ?? "-"} / ${large.generatorLiveByPhase[phase]}`,
        )
        .join("; ");
      console.info(
        `[build-memory] generator live growth ${generatorLiveGrowthMb.toFixed(1)} MB, ${((generatorLiveGrowthMb * 1048576) / (SIZES[1] - SIZES[0])).toFixed(0)} B a page; peaks: 1k ${small.generatorLiveMb} MB in ${small.generatorLivePeakIn}, 10k ${large.generatorLiveMb} MB in ${large.generatorLivePeakIn}; peak RSS: 1k ${small.generatorPeakMb} MB, 10k ${large.generatorPeakMb} MB; live by phase, 1k / 10k MB: ${livePhases}`,
      );
      expect(generatorLiveGrowthMb * 1048576).toBeLessThan(
        (SIZES[1] - SIZES[0]) * MAX_GENERATOR_LIVE_BYTES_PER_PAGE,
      );
      expect(large.generatorPeakMb - small.generatorPeakMb).toBeLessThan(
        MAX_GENERATOR_RSS_GROWTH_MB,
      );
      // tmpfs: the HTML went to Hosting as it was written, and since #1877
      // the build's description went over the stream too: nothing is on disk.
      expect(large.uploadedPages).toBeGreaterThan(0);
      expect(small.localPeakBytes).toBe(0);
      expect(large.localPeakBytes).toBe(0);
      // The admin process is this test runner; compare what the upload
      // added to where the Stage started.
      expect(
        large.uploadPeakMb - large.startMb - (small.uploadPeakMb - small.startMb),
      ).toBeLessThan(MAX_ADMIN_RSS_GROWTH_MB);
      // What the admin keeps alive grows by a small record per page.
      const liveGrowthMb = large.adminLivePeakMb - small.adminLivePeakMb;
      const parts = [
        ...new Set([...Object.keys(small.adminLiveByPart), ...Object.keys(large.adminLiveByPart)]),
      ]
        .map(
          (part) =>
            `${part} ${(small.adminLiveByPart[part] ?? 0).toFixed(1)} / ${(large.adminLiveByPart[part] ?? 0).toFixed(1)} MB`,
        )
        .join("; ");
      console.info(
        `[build-memory] admin live growth ${liveGrowthMb.toFixed(1)} MB; peaks: 1k ${small.adminLivePeakMb.toFixed(1)} MB in ${small.adminLivePeakIn}, 10k ${large.adminLivePeakMb.toFixed(1)} MB in ${large.adminLivePeakIn}; by part, 1k / 10k: ${parts}`,
      );
      expect(large.adminLiveSamples).toBeGreaterThan(10);
      expect(liveGrowthMb * 1048576).toBeLessThan(
        (SIZES[1] - SIZES[0]) * MAX_ADMIN_LIVE_BYTES_PER_PAGE,
      );
    },
    { timeout: 900_000 },
  );

  // perf/stage-cloud-bounds — the same measurement for a Stage the pipeline
  // builds as a Google Cloud install does: the Firebase upload, a run store
  // whose every call waits a bucket's round trip (fake-cloud.ts) and shards
  // that report nothing, so the coordinator polls. Results pile up only
  // where the round trips are as slow as the cloud's: there the coordinator
  // reads ahead, writes ahead and lets a statement group run beside its
  // intake, each window bounded in bytes (INTAKE_BYTES, STREAM_BYTES), so
  // what it holds must not grow with the site. On Cloud Run the admin
  // peaked at 1.45 GB of its 2 GiB before any of them (0.12.38-rc.1).
  it(
    "the pipeline's coordinator: 1k vs 10k pages, flat live memory",
    async () => {
      await removePages();
      process.env.CAELO_STAGE_PIPELINE = "1";
      process.env.CAELO_PIPELINE_SHARD_VERDICTS = "0";
      const [cloud, stopCloud] = await startFakeCloud();
      setInstallPipelineBackendForTests({
        kind: "job",
        backend: {
          store: emulatedCloudStore(new DirectoryStore(join(root, "pipeline-store")), cloud),
          launcher: pollingLauncher(childProcessLauncher()),
        },
      });
      try {
        await seedTo(WARM_UP_PAGES);
        await stage();
        const results = new Map<number, StageResult>();
        for (const n of SIZES) {
          await seedTo(n);
          results.set(n, await stage());
        }
        const small = results.get(SIZES[0]) as StageResult;
        const large = results.get(SIZES[1]) as StageResult;
        const liveGrowthMb = large.adminLivePeakMb - small.adminLivePeakMb;
        console.info(
          `[build-memory] pipeline: admin live growth ${liveGrowthMb.toFixed(1)} MB; peaks: 1k ${small.adminLivePeakMb.toFixed(1)} MB in ${small.adminLivePeakIn}, 10k ${large.adminLivePeakMb.toFixed(1)} MB in ${large.adminLivePeakIn}`,
        );
        expect(large.uploadedPages).toBeGreaterThan(0);
        expect(large.adminLiveSamples).toBeGreaterThan(10);
        expect(liveGrowthMb * 1048576).toBeLessThan(
          (SIZES[1] - SIZES[0]) * PIPELINE_LIVE_BYTES_PER_PAGE,
        );
      } finally {
        stopCloud();
        setInstallPipelineBackendForTests(null);
        delete process.env.CAELO_STAGE_PIPELINE;
        delete process.env.CAELO_PIPELINE_SHARD_VERDICTS;
      }
    },
    { timeout: 900_000 },
  );
});
