// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #650 / #1330 / #1331 — staging behind the staging gateway, end to
 * end on gcp-firebase (real generator, real Postgres, an in-memory fake of
 * the Firebase Hosting REST API and of the private staging bucket — no
 * network, no credentials):
 *
 *   - Stage renders the live host, finalizes a Hosting version it releases
 *     nowhere (no preview channel), fills the staging slot staging does not
 *     serve and points the staging gateway at it through cms_public_staging
 *     (the gate key goes there and only there);
 *   - Publish live releases a copy of that version, rebuilding nothing;
 *   - a Stage takes the staging publish slot before it builds;
 *   - the access settings ops and their §11.A proposals.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  deriveStagingCredential,
  type ExecutionContext,
  stagedManifestKey,
} from "@caelo-cms/shared";
import { SQL } from "bun";
import * as realGoogleAuth from "google-auth-library";
import { DEPLOY_RUN_LOCK_PREFIX } from "../deploy/deploy-run-lock.js";
import {
  LEGACY_LIVE_RELEASE_LOCK_KEY,
  LIVE_RELEASE_LEASE,
  tryLockLiveRelease,
} from "../deploy/live-release-lock.js";
import {
  LEGACY_STAGING_PUBLICATION_LOCK_KEY,
  STAGING_PUBLICATION_LEASE,
} from "../deploy/staging-publication-lock.js";
import { setStagingBucketForTests } from "../deploy/staging-slots.js";
import { setDeployBridge } from "../ops/deploy.js";
import { configureMcpBridge } from "../ops/security/mcp_tokens.js";
import { publishProjectionOnce, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { type FakeStagingBucket, fakeStagingBucket } from "./fixtures/fake-staging-bucket.js";
import { FakeChannelLifetimes } from "./fixtures/firebase-channel-lifetime.js";
import { populateRefusalResponse } from "./fixtures/hosting-populate-limit.js";
import { ensureRoleUser } from "./fixtures/role-user.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const realGoogleAuthExports = { ...realGoogleAuth };
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "test-token" }) };
    }
  },
}));

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_PUBLIC_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_PUBLIC_URL) throw new Error("DB URLs required");

const LIVE = "https://example.com";
const STAGING = "https://staging.example.com";
const GATE_SECRET = "integration-gate-secret";
const SITE = "test-site";
const API = "https://firebasehosting.googleapis.com/v1beta1/";
const UPLOAD = "https://upload.test/";
const _DAY_MS = 24 * 60 * 60 * 1000;

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "staging-domain-test",
};
/** #1154 — production is built and published only for a human. */
const PUBLISHER: ExecutionContext = { ...SYSTEM, actorKind: "human" };

const TPL_SLUG = "stg-domain-tpl";
const MOD_SLUG = "stg-domain-mod";
const PAGE_SLUG = "stg-domain-about";
const DRAFT_SLUG = "stg-domain-draft";
const SLUGS = [PAGE_SLUG, "home", DRAFT_SLUG];
/** #678 — an Owner and an Editor driving the Power-MCP surface. */
const OWNER_ID = "00000000-0000-0000-0000-0000000678a1";
const EDITOR_ID = "00000000-0000-0000-0000-0000000678a2";

/**
 * Just enough Firebase Hosting for Stage, Publish live and pruning. Epic
 * #1872 — Publish live copies the live version (`versions:clone`, an
 * operation done at once here), populates the delta (an empty hash takes a
 * path out) and lists the result; a Stage's earlier versions are deleted.
 */
class FakeFirebase {
  versions = new Map<string, { config: unknown; files: Record<string, string> }>();
  channels = new Map<string, string>(); // channelId → url
  /** When each channel expires, as the live API keeps it (#969). */
  lifetimes = new FakeChannelLifetimes();
  live: string[] = [];
  blobs = new Map<string, Buffer>();
  /** #1003 — runs while a Stage uploads (populateFiles), i.e. mid-run. */
  onPopulate: (() => Promise<void>) | null = null;
  /** #1211 — runs before every Hosting API request (method, route). */
  onRequest: ((method: string, route: string) => Promise<void>) | null = null;
  private seq = 0;

  body(versionName: string, path: string): string {
    const v = this.versions.get(versionName.split("/").pop() ?? "");
    const hash = v?.files[path];
    const gz = hash ? this.blobs.get(hash) : undefined;
    if (!gz) throw new Error(`no ${path} in ${versionName}`);
    return gunzipSync(gz).toString("utf8");
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(API) && !url.startsWith(UPLOAD)) return realFetch(input, init);
    const method = init?.method ?? "GET";
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (url.startsWith(UPLOAD)) {
      this.blobs.set(url.split("/").pop() ?? "", Buffer.from(init?.body as Uint8Array));
      return json({});
    }
    const [route = "", query = ""] = url.slice(API.length).split("?");
    const params = new URLSearchParams(query);
    await this.onRequest?.(method, route);
    if (method === "POST" && route === `sites/${SITE}/versions`) {
      const id = `v${++this.seq}`;
      this.versions.set(id, { config: parsed.config, files: {} });
      return json({ name: `sites/${SITE}/versions/${id}` });
    }
    if (method === "POST" && route === `sites/${SITE}/versions:clone`) {
      if (parsed.include !== undefined || parsed.exclude !== undefined) {
        throw new Error("versions:clone with a filter: never sent (it drops files silently)");
      }
      const source = this.versions.get(String(parsed.sourceVersion).split("/").pop() ?? "");
      if (!source) return new Response("{}", { status: 404 });
      const id = `v${++this.seq}`;
      this.versions.set(id, { config: source.config, files: { ...source.files } });
      return json({
        name: `sites/${SITE}/versions/${id}/operations/op`,
        done: true,
        response: { name: `sites/${SITE}/versions/${id}` },
      });
    }
    if (method === "GET" && route === `sites/${SITE}/channels/live/releases`) {
      return json({ releases: this.live.map((name) => ({ version: { name } })) });
    }
    const populate = route.match(/versions\/([^/:]+):populateFiles$/);
    if (populate) {
      // #2034 — more than 1,000 files in one request: refused, as Hosting does.
      const refused = populateRefusalResponse(parsed.files);
      if (refused) return refused;
      await this.onPopulate?.();
      const v = this.versions.get(populate[1] ?? "");
      if (!v) throw new Error("populate on unknown version");
      for (const [path, hash] of Object.entries(parsed.files as Record<string, string>)) {
        if (hash === "") delete v.files[path];
        else v.files[path] = hash;
      }
      return json({
        uploadRequiredHashes: Object.values(parsed.files as Record<string, string>).filter(
          (h) => h !== "" && !this.blobs.has(h),
        ),
        uploadUrl: `${UPLOAD}${populate[1]}`,
      });
    }
    const versionRoute = route.match(/^sites\/[^/]+\/versions\/([^/:]+)$/);
    if (method === "PATCH" && versionRoute) {
      // #1330 — the config is set when the version is finalized.
      const v = this.versions.get(versionRoute[1] ?? "");
      if (v && (params.get("updateMask") ?? "").includes("config")) v.config = parsed.config;
      return json({});
    }
    if (method === "GET" && versionRoute) {
      const v = this.versions.get(versionRoute[1] ?? "");
      if (!v) return new Response("{}", { status: 404 });
      return json({ name: `sites/${SITE}/versions/${versionRoute[1]}`, config: v.config });
    }
    if (method === "DELETE" && versionRoute) {
      this.versions.delete(versionRoute[1] ?? "");
      return json({});
    }
    const filesRoute = route.match(/^sites\/[^/]+\/versions\/([^/:]+)\/files$/);
    if (method === "GET" && filesRoute) {
      const v = this.versions.get(filesRoute[1] ?? "");
      return json({
        files: Object.entries(v?.files ?? {}).map(([path, hash]) => ({
          path,
          hash,
          status: "ACTIVE",
        })),
      });
    }
    if (method === "POST" && route === `sites/${SITE}/channels`) {
      const id = params.get("channelId") ?? "";
      const channelUrl = `https://${SITE}--${id}-x1y2.web.app`;
      this.channels.set(id, channelUrl);
      this.lifetimes.create(id, parsed.ttl);
      return json({ name: `sites/${SITE}/channels/${id}`, url: channelUrl });
    }
    if (method === "GET" && route === `sites/${SITE}/channels`) {
      return json({
        channels: [...this.channels.keys(), "live"].map((id) => ({
          name: `sites/${SITE}/channels/${id}`,
          expireTime: this.lifetimes.expireTime(id),
        })),
      });
    }
    const channel = route.match(/^sites\/[^/]+\/channels\/([^/]+)$/);
    if (method === "DELETE" && channel) {
      this.channels.delete(channel[1] ?? "");
      this.lifetimes.forget(channel[1] ?? "");
      return new Response("", { status: 200 });
    }
    if (method === "GET" && channel) {
      if (!this.channels.has(channel[1] ?? "")) return new Response("{}", { status: 404 });
      return json({
        name: `sites/${SITE}/channels/${channel[1]}`,
        expireTime: this.lifetimes.expireTime(channel[1] ?? ""),
      });
    }
    if (method === "PATCH" && channel) {
      // The live API would implicitly create a missing channel; Caelo must not.
      if (!this.channels.has(channel[1] ?? "")) throw new Error("patch on unknown channel");
      return this.lifetimes.patch(SITE, channel[1] ?? "", params.get("updateMask"), parsed);
    }
    if (method === "POST" && /channels\/[^/]+\/releases$/.test(route)) return json({});
    if (method === "POST" && route === `sites/${SITE}/releases`) {
      this.live.unshift(params.get("versionName") ?? "");
      return json({});
    }
    throw new Error(`unhandled ${method} ${url}`);
  };
}

const realFetch = globalThis.fetch;
const fake = new FakeFirebase();
let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let slots: FakeStagingBucket;

/** The manifest of staging slot `location` in the fake bucket, parsed. */
function manifestOf(location: string): unknown {
  const body = slots.objects.get(stagedManifestKey(location));
  if (!body) throw new Error(`staging slot ${location} has no manifest`);
  return JSON.parse(body.toString("utf8"));
}
let testRoot: string;
let moduleId = "";
const ENV = {
  CAELO_PROVIDER: "gcp-firebase",
  CAELO_STAGING_GATE_SECRET: GATE_SECRET,
  CAELO_FIREBASE_SITE: SITE,
  CAELO_GATEWAY_SERVICE: "gateway",
  CAELO_GATEWAY_REGION: "europe-west1",
  CAELO_SKIP_STAGING_SERVE_CHECK: "1",
} as const;
const savedEnv: Record<string, string | undefined> = {};
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

async function withSql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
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

async function wipe(): Promise<void> {
  await withSql(async (tx) => {
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM owner_settings_pending_actions`;
    await tx`DELETE FROM mcp_tokens WHERE actor_id IN (${OWNER_ID}::uuid, ${EDITOR_ID}::uuid)`;
    await tx`UPDATE staging_access SET cookie_enabled = true, basic_auth_enabled = false,
               basic_auth_user = 'caelo', basic_auth_nonce = NULL, header_enabled = false,
               header_name = 'X-Caelo-Staging-Key', header_nonce = NULL, ip_allowlist = '{}',
               origin_url = NULL, origin_run_id = NULL, served_location = NULL,
               staging_host = NULL WHERE id = 1`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(SLUGS)})`;
    await tx`DELETE FROM pages WHERE slug IN ${tx(SLUGS)}`;
    await tx`DELETE FROM modules WHERE slug = ${MOD_SLUG}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
  });
}

/** #553 — Publish live is gated on the staged build's audit; record a pass. */
async function markAudited(deployRunId: string): Promise<void> {
  await withSql(
    (tx) => tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${deployRunId}::uuid, ${SYSTEM.actorId}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`,
  );
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYSTEM, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Publish live (staging → production) as a human. */
async function publish<T>(input: Record<string, unknown>): Promise<T> {
  const r = await execute(registry, adapter, PUBLISHER, "deploy.promote", input);
  if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function stagingRow() {
  return withSql(
    (tx) =>
      tx`SELECT origin_url, origin_run_id::text AS origin_run_id, served_location
         FROM staging_access WHERE id = 1`,
  ) as Promise<
    { origin_url: string | null; origin_run_id: string | null; served_location: string | null }[]
  >;
}

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  globalThis.fetch = fake.fetch as typeof fetch;
  slots = fakeStagingBucket();
  setStagingBucketForTests(slots);
  await wipe();
  restoreSiteBaseUrl = await pinSiteBaseUrl(ADMIN_URL!, LIVE);
  restoreSiteLanguage = await pinSiteLanguage(ADMIN_URL!, "en");
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_PUBLIC_URL!);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-staging-domain-"));
  // What the admin does at boot with CAELO_STAGING_HOST (provisioning's
  // staging host setting).
  expect(
    await ok<{ seeded: boolean }>("staging_access.seed_host", { host: "staging.example.com" }),
  ).toEqual({ seeded: true });

  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  moduleId = (
    await ok<{ moduleId: string }>("modules.create", {
      slug: MOD_SLUG,
      displayName: "M",
      html: "<p>staged copy</p>",
      fields: [],
    })
  ).moduleId;
  for (const slug of [PAGE_SLUG, "home"]) {
    const { pageId } = await ok<{ pageId: string }>("pages.create", {
      slug,
      title: slug,
      templateId,
    });
    await ok("pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [moduleId] }],
    });
    await ok("pages.update", { pageId, status: "published" });
    // Builds refuse published pages without a meta description.
    await ok("pages_seo.autofill", { pageId, metaDescription: `The ${slug} page.` });
  }
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  setStagingBucketForTests(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  mock.module("google-auth-library", () => realGoogleAuthExports);
  await wipe();
  await restoreSiteBaseUrl?.();
  await restoreSiteLanguage?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("Stage → Publish live behind the staging gateway (gcp-firebase, #1330, #1331)", () => {
  /** The staging gateway's row, read as the staging gateway's own database holds it. */
  async function stagingSite(url: string) {
    const sql = new SQL(url);
    try {
      return (await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        return tx`SELECT staging_host, gate_secret, served_run_id::text AS served_run_id,
                         served_location, build_origin FROM published_staging_site`;
      })) as {
        staging_host: string | null;
        gate_secret: string | null;
        served_run_id: string | null;
        served_location: string | null;
        build_origin: string | null;
      }[];
    } finally {
      await sql.end();
    }
  }

  it("Stage renders the live host, fills a staging slot and points the staging gateway at it", async () => {
    const first = await ok<{ runId: string; previewUrl?: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    // Operators and the AI are shown the staging host.
    expect(first.previewUrl).toBe(`${STAGING}/`);
    const [run] = (await withSql(
      (tx) => tx`SELECT site_url, publish_summary FROM deploy_runs WHERE id = ${first.runId}::uuid`,
    )) as { site_url: string; publish_summary: { location: string; stagingLocation: string } }[];
    // One build for staging and live: the live host, rewritten by the gateway.
    expect(run?.site_url).toBe(LIVE);
    const page = slots.objects.get(
      `${run!.publish_summary.stagingLocation}/${PAGE_SLUG}/index.html`,
    );
    expect(page?.toString()).toContain(`${LIVE}/${PAGE_SLUG}/`);
    expect(page?.toString()).not.toContain("staging.example.com");
    // The Hosting version is finalized and released nowhere: no preview channel.
    expect(fake.channels.size).toBe(0);
    expect(fake.live).toEqual([]);
    expect(await stagingRow()).toEqual([
      { origin_url: null, origin_run_id: first.runId, served_location: "_slots/a" },
    ]);
    // The drain published it into the staging database, with the gate key —
    // and nothing of it into the live database (#1331).
    await publishProjectionOnce(adapter, stagingAdapter, { declarations: new Map() });
    expect(await stagingSite(STAGING_PUBLIC_URL!)).toEqual([
      {
        staging_host: "staging.example.com",
        gate_secret: GATE_SECRET,
        served_run_id: first.runId,
        served_location: "_slots/a",
        build_origin: LIVE,
      },
    ]);
    expect(await stagingSite(PUBLIC_URL!)).toEqual([]);

    // The next Stage fills the other slot and leaves the served one alone
    // while it builds. Once it is recorded and staging serves slot b, slot a
    // is brought level with it (epic #1872): server-side copies, then its
    // manifest, the one object written there.
    slots.writes.length = 0;
    const second = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    expect(slots.writes.filter((w) => !w.startsWith("_slots/b"))).toEqual([
      stagedManifestKey("_slots/a"),
    ]);
    expect(manifestOf("_slots/a")).toEqual(manifestOf("_slots/b"));
    expect((await stagingRow())[0]).toMatchObject({
      origin_run_id: second.runId,
      served_location: "_slots/b",
    });
  });

  it("Publish live copies the staged version live, nothing rebuilt, and staging keeps its slot", async () => {
    const staged = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    await markAudited(staged.runId);
    const [stagedRun] = (await withSql(
      (tx) => tx`SELECT publish_summary->>'location' AS location FROM deploy_runs
                 WHERE id = ${staged.runId}::uuid`,
    )) as { location: string }[];
    const servedBefore = await stagingRow();
    const promoted = await publish<{ toRunId: string; buildId: string }>({
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    expect(promoted.buildId).toBe(staged.runId);
    const liveVersion = fake.live[0]!;
    // A copy of the staged version: same page bytes, production robots.
    expect(fake.body(liveVersion, `/${PAGE_SLUG}/index.html`)).toBe(
      fake.body(stagedRun!.location, `/${PAGE_SLUG}/index.html`),
    );
    expect(fake.body(liveVersion, "/robots.txt")).toContain(`Sitemap: ${LIVE}/sitemap.xml`);
    const [run] = (await withSql(
      (tx) =>
        tx`SELECT status, phase_timings FROM deploy_runs WHERE id = ${promoted.toRunId}::uuid`,
    )) as { status: string; phase_timings: { phase: string }[] }[];
    expect(run?.status).toBe("succeeded");
    expect(run?.phase_timings.map((p) => p.phase)).not.toContain("generator");
    expect(await stagingRow()).toEqual(servedBefore);
  });

  it("an earlier Stage's Hosting version goes with the next Stage but one; Publish live and rollback still find theirs (#2013)", async () => {
    const id = (location: string) => location.split("/").pop() ?? "";
    const locationOf = async (runId: string): Promise<string> => {
      const [row] = (await withSql(
        (tx) => tx`SELECT publish_summary->>'location' AS location FROM deploy_runs
                   WHERE id = ${runId}::uuid`,
      )) as { location: string }[];
      return row?.location ?? "";
    };
    const stageOnce = async () => {
      const staged = await ok<{ runId: string }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      await markAudited(staged.runId);
      return { runId: staged.runId, location: await locationOf(staged.runId) };
    };
    const first = await stageOnce();
    const second = await stageOnce();
    // Epic #1872 — a Stage retires the versions before the one staging
    // serves at its start, beside its build: the second keeps the first.
    expect(fake.versions.has(id(first.location))).toBe(true);
    expect(fake.versions.has(id(second.location))).toBe(true);
    const published = await publish<{ toRunId: string }>({
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    const liveOfSecond = fake.live[0] ?? "";
    const liveFiles = { ...fake.versions.get(id(liveOfSecond))?.files };
    await stageOnce();
    // The third Stage retired the first's version (the one before what
    // staging served at its start); the recorded second stays, and what
    // went live is another version and stays.
    expect(fake.versions.has(id(first.location))).toBe(false);
    expect(fake.versions.has(id(second.location))).toBe(true);
    expect(fake.versions.has(id(liveOfSecond))).toBe(true);
    await stageOnce();
    // The next one retires the second's too.
    expect(fake.versions.has(id(second.location))).toBe(false);
    expect(fake.versions.has(id(liveOfSecond))).toBe(true);
    await publish({ fromTarget: "staging", toTarget: "production", repoRoot: testRoot });
    expect(fake.live[0]).not.toBe(liveOfSecond);
    // A rollback to the second's Publish live releases its files again.
    const rolled = await execute(registry, adapter, PUBLISHER, "deploy.rollback", {
      targetName: "production",
      runId: published.toRunId,
      repoRoot: testRoot,
    });
    expect(rolled.ok).toBe(true);
    expect(fake.versions.get(id(fake.live[0] ?? ""))?.files).toEqual(liveFiles);
  });

  it("Publish live refuses a build an older release staged for the staging host (Stage again)", async () => {
    const staged = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    await markAudited(staged.runId);
    await withSql(
      (tx) => tx`UPDATE deploy_runs SET site_url = ${STAGING} WHERE id = ${staged.runId}::uuid`,
    );
    const r = await execute(registry, adapter, PUBLISHER, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("Stage again");
  });

  it("a sample check that finds a kept page off its record builds every page through a fresh upload (review of #1927)", async () => {
    await ok("deploy.trigger", { targetName: "staging", repoRoot: testRoot });
    // The record claims every kept page built to other bytes.
    await withSql(
      (tx) => tx`UPDATE stage_page_records SET files = jsonb_set(files, '{0,hash}', '"planted"')
                 WHERE target_id = (SELECT id FROM deploy_targets WHERE name = 'staging') AND built`,
    );
    process.env.CAELO_STAGE_SAMPLE_PAGES = "1000";
    try {
      const out = await ok<{ runId: string; buildPlan: { kind: string; cause?: string } | null }>(
        "deploy.trigger",
        { targetName: "staging", repoRoot: testRoot },
      );
      expect(out.buildPlan?.kind).toBe("full");
      expect(out.buildPlan?.cause).toMatch(/sample check|while the Stage built/);
      const [run] = (await withSql(
        (tx) => tx`SELECT publish_summary FROM deploy_runs WHERE id = ${out.runId}::uuid`,
      )) as { publish_summary: { stagingLocation: string } }[];
      // The second build's upload filled the slot: every page is there.
      expect(
        slots.objects.get(`${run?.publish_summary.stagingLocation}/${PAGE_SLUG}/index.html`),
      ).toBeDefined();
    } finally {
      delete process.env.CAELO_STAGE_SAMPLE_PAGES;
    }
  });

  it("#1003 a Stage and a Publish live record where their time went, step by step", async () => {
    const staged = await ok<{ runId: string; phases: { phase: string; ms: number }[] }>(
      "deploy.trigger",
      { targetName: "staging", repoRoot: testRoot },
    );
    expect(staged.phases.map((p) => p.phase).filter((p) => !p.includes("."))).toEqual([
      // #1873 — the checks before the build (deploy.start_trigger).
      "start",
      "lock-wait",
      // #1878 — the Stage reads the change journal up to now.
      "record-drain",
      // #1926 — and checks the references its changes reach.
      "references",
      "prepare",
      // Epic #1872 — Publish live reads the staged build from its slot, so
      // a Stage holds the slot it fills (#1877, as on gcp).
      "slot-wait",
      "prepare",
      "generator",
      "publish",
      "finish",
      // Epic #1872 — the earlier Stages' Hosting versions go once this one is recorded.
      "retire-staged",
      // Epic #1872 — the other slot is brought level with this build (here
      // inside the trigger; a carried Stage's runs after its order is answered).
      "level-slot",
    ]);
    expect(staged.phases.map((p) => p.phase)).toEqual(
      expect.arrayContaining([
        "start.references",
        "publish.upload-files",
        "publish.finalize",
        "publish.staging-slot",
      ]),
    );
    // Nothing on Firebase serves `<outDir>/current/`, and the uploaded build
    // does not stay in the container (#1003, #1211).
    expect(existsSync(join(testRoot, "output", "staging", "current"))).toBe(false);
    expect(existsSync(join(testRoot, "output", "staging", "builds", staged.runId))).toBe(false);
    await markAudited(staged.runId);
    const promoted = await publish<{ toRunId: string }>({
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    const [liveRun] = (await withSql(
      (tx) => tx`SELECT phase_timings FROM deploy_runs WHERE id = ${promoted.toRunId}::uuid`,
    )) as { phase_timings: { phase: string }[] }[];
    expect(liveRun!.phase_timings.map((p) => p.phase).filter((p) => !p.includes("."))).toEqual([
      "prepare",
      "lock-wait",
      // Epic #1872 — the staged build's slot, pinned while Publish live reads it.
      "slot-wait",
      // #1648 — the plugins' search indexes go live with the build.
      "collections",
      "publish",
      "finish",
    ]);
  });

  it("#1003 a running Stage is visible with its progress, also when the AI started it", async () => {
    type RunRow = { status: string; progress: { pagesDone: number; pagesTotal: number } | null };
    const runRows = (runId?: string) =>
      withSql(
        (tx) =>
          (runId
            ? tx`SELECT status, progress FROM deploy_runs WHERE id = ${runId}::uuid`
            : tx`SELECT status, progress FROM deploy_runs WHERE status = 'running'`) as Promise<
            RunRow[]
          >,
      );
    let midRun: RunRow[] = [];
    let openTransactions: { state: string; query: string }[] = [];
    fake.onPopulate = async () => {
      // Another connection, while the Stage uploads.
      midRun = await runRows();
      // #1211 — and the Stage holds no transaction while it uploads (it
      // used to hold one across the whole build and upload).
      openTransactions = (await withSql(
        (tx) => tx`
          SELECT state, query FROM pg_stat_activity
          WHERE datname = 'cms_admin' AND pid <> pg_backend_pid()
            AND state LIKE 'idle in transaction%'`,
      )) as { state: string; query: string }[];
    };
    try {
      const r = await execute(registry, adapter, { ...SYSTEM, actorKind: "ai" }, "deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      expect(r.ok).toBe(true);
      const { runId, pageCount } = (r.ok ? r.value : null) as { runId: string; pageCount: number };
      // Before #1003 the row was invisible until commit and every progress
      // write matched no row: the deployments page never showed a Stage.
      // #1288 — each write also stamps the database time of the newest and
      // the first write (the run's pace for deploy.stage_status).
      const counts = { pagesDone: pageCount, pagesTotal: pageCount };
      expect(midRun).toHaveLength(1);
      expect(midRun[0]).toMatchObject({ status: "running", progress: counts });
      expect(openTransactions).toEqual([]);
      const [final] = await runRows(runId);
      expect(final).toMatchObject({ status: "succeeded", progress: counts });
      const stamps = final?.progress as unknown as { at: string; firstAt: string };
      expect(Date.parse(stamps.at)).toBeGreaterThanOrEqual(Date.parse(stamps.firstAt));
    } finally {
      fake.onPopulate = null;
    }
  });

  it("#1003 / #1211 a run that died mid-build is marked failed by the next one; one still building is left alone", async () => {
    const { ORPHANED_RUN_MESSAGE } = await import("../ops/deploy-run-lifecycle.js");
    const [{ id: targetId } = { id: "" }] = (await withSql(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`,
    )) as { id: string }[];
    // Runs built inside one transaction (Publish live) carry no lease: the
    // advisory lock tells. Stages carry a lease on their row (#1211).
    const orphan = crypto.randomUUID();
    const alive = crypto.randomUUID();
    const lapsed = crypto.randomUUID();
    const leased = crypto.randomUUID();
    await withSql(
      (tx) => tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, lease_expires_at)
        VALUES (${orphan}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running', NULL),
               (${alive}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running', NULL),
               (${lapsed}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running',
                clock_timestamp() - interval '1 second'),
               (${leased}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running',
                clock_timestamp() + interval '10 minutes')`,
    );
    // The dead Stage still names itself as the staging publisher; its
    // lease lapsed with its heartbeat.
    await withSql(
      (tx) => tx`
        INSERT INTO deploy_leases (name, holder_run_id, acquired_at, expires_at)
        VALUES ('staging-publication', ${lapsed}::uuid, clock_timestamp() - interval '3 minutes',
                clock_timestamp() - interval '1 second')
        ON CONFLICT (name) DO UPDATE SET holder_run_id = EXCLUDED.holder_run_id,
          acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at`,
    );
    // `alive` is still being built elsewhere: another transaction holds its run lock.
    const { DEPLOY_RUN_LOCK_PREFIX } = await import("../deploy/deploy-run-lock.js");
    const holder = new SQL(ADMIN_URL!);
    const conn = await holder.reserve();
    try {
      await conn`BEGIN`;
      await conn`SELECT pg_advisory_xact_lock(hashtext(${DEPLOY_RUN_LOCK_PREFIX} || ${alive}::text))`;
      // The lapsed lease does not hold the Stage up; the run still being
      // built does, until it ends (a Publish live, or a run of the previous
      // release during a rolling update: staging-publication-lock.ts).
      let settled = false;
      const pending = ok("deploy.trigger", { targetName: "staging", repoRoot: testRoot }).finally(
        () => {
          settled = true;
        },
      );
      // The Stage started (it swept the dead runs) and waits for the slot.
      for (let i = 0; i < 400; i++) {
        const swept = (await withSql(
          (tx) => tx`SELECT status FROM deploy_runs WHERE id = ${orphan}::uuid`,
        )) as { status: string }[];
        if (swept[0]?.status === "failed") break;
        await Bun.sleep(25);
      }
      await Bun.sleep(500);
      expect(settled).toBe(false);
      const rows = (await withSql(
        (tx) => tx`SELECT id::text AS id, status, error_message FROM deploy_runs
                   WHERE id IN (${orphan}::uuid, ${alive}::uuid, ${lapsed}::uuid, ${leased}::uuid)`,
      )) as { id: string; status: string; error_message: string | null }[];
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[orphan]).toMatchObject({ status: "failed", error_message: ORPHANED_RUN_MESSAGE });
      expect(byId[lapsed]).toMatchObject({ status: "failed", error_message: ORPHANED_RUN_MESSAGE });
      expect(byId[alive]).toMatchObject({ status: "running", error_message: null });
      expect(byId[leased]).toMatchObject({ status: "running", error_message: null });
      const [lease] = (await withSql(
        (tx) => tx`SELECT holder_run_id FROM deploy_leases WHERE name = 'staging-publication'`,
      )) as { holder_run_id: string | null }[];
      expect(lease?.holder_run_id ?? null).toBeNull();
      await conn`ROLLBACK`;
      await pending;
    } finally {
      await conn`ROLLBACK`.catch(() => undefined);
      conn.release();
      await holder.end();
      await withSql(
        (tx) => tx`DELETE FROM deploy_runs
                   WHERE id IN (${orphan}::uuid, ${alive}::uuid, ${lapsed}::uuid, ${leased}::uuid)`,
      );
    }
  });

  /** A committed `running` Stage holding the staging-publication lease (#1211). */
  async function leaseHeldByAnotherStage(): Promise<{
    runId: string;
    release: () => Promise<void>;
  }> {
    const [{ id: targetId } = { id: "" }] = (await withSql(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`,
    )) as { id: string }[];
    const runId = crypto.randomUUID();
    await withSql(async (tx) => {
      await tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, lease_expires_at)
        VALUES (${runId}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running',
                clock_timestamp() + interval '10 minutes')`;
      await tx`
        INSERT INTO deploy_leases (name, holder_run_id, acquired_at, expires_at)
        VALUES (${STAGING_PUBLICATION_LEASE}, ${runId}::uuid, clock_timestamp(),
                clock_timestamp() + interval '10 minutes')
        ON CONFLICT (name) DO UPDATE SET holder_run_id = EXCLUDED.holder_run_id,
          acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at`;
    });
    return {
      runId,
      release: async () => {
        await withSql(async (tx) => {
          await tx`UPDATE deploy_leases SET holder_run_id = NULL, acquired_at = NULL, expires_at = NULL
                   WHERE holder_run_id = ${runId}::uuid`;
          await tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`;
        });
      },
    };
  }

  /**
   * #1211 rolling update — a transaction of the previous release holding
   * `key` (its staging-publication lock, or its run lock) until released.
   */
  async function previousReleaseHolds(key: string): Promise<{ release: () => Promise<void> }> {
    const holder = new SQL(ADMIN_URL!);
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let held!: () => void;
    const locked = new Promise<void>((r) => {
      held = r;
    });
    const holderTx = holder.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      held();
      await released;
    });
    await locked;
    return {
      release: async () => {
        release();
        await holderTx.catch(() => undefined);
        await holder.end();
      },
    };
  }

  /** #1330 — resolves once a Stage started and is waiting for the staging publish slot. */
  async function waitingForTheSlot(holderRunId: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const rows = (await withSql(
        (tx) => tx`SELECT count(*)::int AS n FROM deploy_runs
                   WHERE status = 'running' AND id <> ${holderRunId}::uuid`,
      )) as { n: number }[];
      if ((rows[0]?.n ?? 0) > 0) break;
      await Bun.sleep(25);
    }
    // A few acquire attempts; a Stage that did not wait would build now.
    await Bun.sleep(500);
  }

  it("#1211 / #1330 a Stage waits for another Stage that holds the publish slot, before it builds and without a transaction", async () => {
    const other = await leaseHeldByAnotherStage();
    try {
      const writesBefore = slots.writes.length;
      let settled = false;
      const pending = ok<{ runId: string }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      }).finally(() => {
        settled = true;
      });
      await waitingForTheSlot(other.runId);
      expect(settled).toBe(false);
      // Nothing was written into a slot while another Stage holds them.
      expect(slots.writes.length).toBe(writesBefore);
      const open = (await withSql(
        (tx) => tx`SELECT count(*)::int AS n FROM pg_stat_activity
                   WHERE datname = 'cms_admin' AND pid <> pg_backend_pid()
                     AND state LIKE 'idle in transaction%'`,
      )) as { n: number }[];
      expect(open[0]?.n).toBe(0);
      await other.release();
      const staged = await pending;
      expect((await stagingRow())[0]?.origin_run_id).toBe(staged.runId);
      const [lease] = (await withSql(
        (tx) =>
          tx`SELECT holder_run_id FROM deploy_leases WHERE name = ${STAGING_PUBLICATION_LEASE}`,
      )) as { holder_run_id: string | null }[];
      expect(lease?.holder_run_id ?? null).toBeNull();
    } finally {
      await other.release();
    }
  });

  it("#1211 rolling update: a Stage waits while the previous release holds its staging-publication lock", async () => {
    const hold = await previousReleaseHolds(LEGACY_STAGING_PUBLICATION_LOCK_KEY);
    try {
      let settled = false;
      const pending = ok<{ runId: string }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      }).finally(() => {
        settled = true;
      });
      await waitingForTheSlot("00000000-0000-0000-0000-000000000000");
      expect(settled).toBe(false);
      await hold.release();
      const staged = await pending;
      expect((await stagingRow())[0]?.origin_run_id).toBe(staged.runId);
    } finally {
      await hold.release();
    }
  });

  /** Transactions open longer than a short op's gap between statements. */
  async function longIdleTransactions(): Promise<{ n: number; q: string | null }> {
    const rows = (await withSql(
      (tx) => tx`SELECT count(*)::int AS n, string_agg(query, ' | ') AS q FROM pg_stat_activity
                 WHERE datname = 'cms_admin' AND pid <> pg_backend_pid()
                   AND state LIKE 'idle in transaction%'
                   AND clock_timestamp() - state_change > interval '300 milliseconds'`,
    )) as { n: number; q: string | null }[];
    return rows[0] ?? { n: 0, q: null };
  }

  async function liveReleaseHolder(): Promise<string | null> {
    const rows = (await withSql(
      (tx) => tx`SELECT holder_run_id::text AS run_id FROM deploy_leases
                 WHERE name = ${LIVE_RELEASE_LEASE} AND expires_at > clock_timestamp()`,
    )) as { run_id: string | null }[];
    return rows[0]?.run_id ?? null;
  }

  /** A committed `running` production run holding the live-release lease (a Publish live or plugin-data build). */
  async function liveLeaseHeldByAnotherRun(
    opts: { lapsed?: boolean } = {},
  ): Promise<{ runId: string; release: () => Promise<void> }> {
    const [{ id: targetId } = { id: "" }] = (await withSql(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'production'`,
    )) as { id: string }[];
    const runId = crypto.randomUUID();
    const expiry = opts.lapsed ? "-1 second" : "10 minutes";
    await withSql(async (tx) => {
      await tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, lease_expires_at)
        VALUES (${runId}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running',
                clock_timestamp() + ${expiry}::interval)`;
      await tx`
        INSERT INTO deploy_leases (name, holder_run_id, acquired_at, expires_at)
        VALUES (${LIVE_RELEASE_LEASE}, ${runId}::uuid, clock_timestamp(),
                clock_timestamp() + ${expiry}::interval)
        ON CONFLICT (name) DO UPDATE SET holder_run_id = EXCLUDED.holder_run_id,
          acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at`;
    });
    return {
      runId,
      release: async () => {
        await withSql(async (tx) => {
          await tx`UPDATE deploy_leases SET holder_run_id = NULL, acquired_at = NULL, expires_at = NULL
                   WHERE holder_run_id = ${runId}::uuid`;
          await tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`;
        });
      },
    };
  }

  /** Stage + audit, then Publish live in the background; resolves to its result. */
  async function publishInBackground(opts: { staged?: boolean } = {}): Promise<{
    pending: Promise<Awaited<ReturnType<typeof execute>>>;
    settled: () => boolean;
  }> {
    if (!opts.staged) await stageAudited();
    let done = false;
    const pending = execute(registry, adapter, PUBLISHER, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    }).finally(() => {
      done = true;
    });
    return { pending, settled: () => done };
  }

  async function stageAudited(): Promise<void> {
    const staged = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    await markAudited(staged.runId);
  }

  it("#1225 Publish live holds no transaction while it uploads, and holds the live-release lease as its run", async () => {
    let resume!: () => void;
    const resumed = new Promise<void>((r) => {
      resume = r;
    });
    let uploading!: () => void;
    const reached = new Promise<void>((r) => {
      uploading = r;
    });
    const liveBefore = fake.live.length;
    const { pending } = await publishInBackground();
    // The live rebuild's upload (populateFiles), mid-run.
    fake.onPopulate = async () => {
      uploading();
      await resumed;
    };
    try {
      await reached;
      await Bun.sleep(400);
      expect(await longIdleTransactions()).toEqual({ n: 0, q: null });
      const holder = await liveReleaseHolder();
      expect(holder).not.toBeNull();
      const run = (await withSql(
        (tx) => tx`SELECT status FROM deploy_runs WHERE id = ${holder}::uuid`,
      )) as { status: string }[];
      expect(run[0]?.status).toBe("running");
      // A rollback cannot release in between: the lease is held by a run.
      const locked = await adapter.withAdminTransaction(SYSTEM, (tx) =>
        tryLockLiveRelease(tx, { skipLocked: true }),
      );
      expect(locked).toMatchObject({ locked: false, heldBy: { runId: holder } });
    } finally {
      fake.onPopulate = null;
      resume();
    }
    const r = await pending;
    if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
    expect(fake.live.length).toBe(liveBefore + 1);
    expect(await liveReleaseHolder()).toBeNull();
  });

  it("#1225 Publish live waits outside any transaction while another run releases live; redirects and plugin data step aside", async () => {
    const other = await liveLeaseHeldByAnotherRun();
    try {
      const liveBefore = fake.live.length;
      const { pending, settled } = await publishInBackground();
      await Bun.sleep(1_000);
      expect(settled()).toBe(false);
      expect(fake.live.length).toBe(liveBefore);
      expect(await longIdleTransactions()).toEqual({ n: 0, q: null });
      // The redirect sync leaves production behind while a run releases it
      // (that run syncs it when it finishes); it never waits for minutes.
      const synced = await ok<{ targets: { env: string }[] }>("redirects.sync_provider", {
        trigger: "manual",
        repoRoot: testRoot,
      });
      expect(synced.targets.map((t) => t.env)).not.toContain("production");
      await other.release();
      const r = await pending;
      if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
      expect(fake.live.length).toBe(liveBefore + 1);
    } finally {
      await other.release();
    }
  });

  it("#1225 a Publish live whose heartbeat stopped is taken over once its lease lapsed, and marked failed", async () => {
    const { ORPHANED_RUN_MESSAGE } = await import("../ops/deploy-run-lifecycle.js");
    const dead = await liveLeaseHeldByAnotherRun({ lapsed: true });
    try {
      const { pending } = await publishInBackground();
      const r = await pending;
      if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
      const row = (await withSql(
        (tx) => tx`SELECT status, error_message, lease_expires_at FROM deploy_runs
                   WHERE id = ${dead.runId}::uuid`,
      )) as { status: string; error_message: string | null; lease_expires_at: string | null }[];
      expect(row[0]).toMatchObject({
        status: "failed",
        error_message: ORPHANED_RUN_MESSAGE,
        lease_expires_at: null,
      });
      expect(await liveReleaseHolder()).toBeNull();
    } finally {
      await dead.release();
    }
  });

  it("#1225 a Publish live that lost its lease mid-run releases nothing and ends failed", async () => {
    const liveBefore = fake.live.length;
    let lapsed = false;
    // The first Hosting call of Publish live is the served preview's
    // selection, after the first proof: let the leases lapse there, as if
    // the heartbeat had stopped for longer than the TTL.
    fake.onRequest = async () => {
      if (lapsed) return;
      const holder = await liveReleaseHolder();
      if (holder === null) return;
      lapsed = true;
      await withSql(async (tx) => {
        await tx`UPDATE deploy_leases SET expires_at = clock_timestamp() - interval '1 second'
                 WHERE holder_run_id = ${holder}::uuid`;
        await tx`UPDATE deploy_runs SET lease_expires_at = clock_timestamp() - interval '1 second'
                 WHERE id = ${holder}::uuid`;
      });
    };
    try {
      const { pending } = await publishInBackground();
      const r = await pending;
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r.ok ? null : r.error)).toContain(
        "lost its place in the publish order",
      );
    } finally {
      fake.onRequest = null;
    }
    expect(lapsed).toBe(true);
    expect(fake.live.length).toBe(liveBefore);
    expect(await liveReleaseHolder()).toBeNull();
  });

  it("#1225 a Publish live whose lease lapses during its upload does not release it", async () => {
    const liveBefore = fake.live.length;
    let lapsed = false;
    // The upload of the live rebuild (populateFiles) changes nothing that is
    // served; the leases lapse there, as if the heartbeat had failed for
    // longer than the TTL while a large upload ran (review on #1251).
    const { pending } = await publishInBackground();
    fake.onPopulate = async () => {
      if (lapsed) return;
      const holder = await liveReleaseHolder();
      if (holder === null) return;
      lapsed = true;
      await withSql(async (tx) => {
        await tx`UPDATE deploy_leases SET expires_at = clock_timestamp() - interval '1 second'
                 WHERE holder_run_id = ${holder}::uuid`;
        await tx`UPDATE deploy_runs SET lease_expires_at = clock_timestamp() - interval '1 second'
                 WHERE id = ${holder}::uuid`;
      });
    };
    try {
      const r = await pending;
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r.ok ? null : r.error)).toContain(
        "lost its place in the publish order",
      );
    } finally {
      fake.onPopulate = null;
    }
    expect(lapsed).toBe(true);
    expect(fake.live.length).toBe(liveBefore);
    expect(await liveReleaseHolder()).toBeNull();
  });

  it("#1225 rolling update: Publish live waits while the previous release releases live", async () => {
    const [{ id: targetId } = { id: "" }] = (await withSql(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'production'`,
    )) as { id: string }[];
    const legacyRun = crypto.randomUUID();
    // Its advisory live-release lock (a Publish live, rollback, purge or
    // plugin-data build of the previous release), then its run lock alone
    // (a Publish live that committed its lease-less run but has not taken
    // the advisory lock yet).
    for (const key of [LEGACY_LIVE_RELEASE_LOCK_KEY, `${DEPLOY_RUN_LOCK_PREFIX}${legacyRun}`]) {
      const runLock = key !== LEGACY_LIVE_RELEASE_LOCK_KEY;
      // Staged first: a Stage waits for the previous release's site builds too.
      await stageAudited();
      if (runLock) {
        await withSql(
          (tx) => tx`INSERT INTO deploy_runs (id, target_id, actor_id, status)
                     VALUES (${legacyRun}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running')`,
        );
      }
      const hold = await previousReleaseHolds(key);
      try {
        const liveBefore = fake.live.length;
        const { pending, settled } = await publishInBackground({ staged: true });
        await Bun.sleep(1_000);
        expect(settled()).toBe(false);
        expect(fake.live.length).toBe(liveBefore);
        await hold.release();
        const r = await pending;
        if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
        expect(fake.live.length).toBe(liveBefore + 1);
      } finally {
        await hold.release();
        if (runLock) {
          await withSql((tx) => tx`DELETE FROM deploy_runs WHERE id = ${legacyRun}::uuid`);
        }
      }
    }
  });
});

describe("the staging host setting", () => {
  it("seeding never overwrites; set_host validates and the gateway-facing row follows", async () => {
    expect(
      await ok<{ seeded: boolean }>("staging_access.seed_host", { host: "other.example.com" }),
    ).toEqual({ seeded: false });
    for (const bad of ["example.com", "https://x.example.com", "nodot"]) {
      const r = await execute(registry, adapter, SYSTEM, "staging_access.set_host", { host: bad });
      expect(r.ok).toBe(false);
    }
    const proposal = await ok<{ proposalId: string; preview: { summary: string } }>(
      "owner_settings.propose_set_staging_host",
      { host: "Preview.Other-Domain.de" },
    );
    expect(proposal.preview.summary).toBe(
      "staging host: staging.example.com → preview.other-domain.de",
    );
    await ok("owner_settings.execute_proposal", { proposalId: proposal.proposalId });
    const v = await ok<{ stagingUrl: string; stagingHost: string }>("staging_access.get", {});
    expect(v).toMatchObject({
      stagingUrl: "https://preview.other-domain.de",
      stagingHost: "preview.other-domain.de",
    });
    const again = await execute(registry, adapter, SYSTEM, "staging_access.set_host", {
      host: "preview.other-domain.de",
    });
    expect(again.ok).toBe(false);
    const back = await ok<{ host: string; nextSteps: string }>("staging_access.set_host", {
      host: "staging.example.com",
    });
    expect(back.nextSteps).toContain(
      "cms-provision staging-domain enable --staging-domain staging.example.com",
    );
  });
});

describe("staging access settings", () => {
  it("get reports the staging URL and modes; credentials are for humans with settings.write only", async () => {
    const v = await ok<{ stagingUrl: string; settings: { cookieEnabled: boolean } }>(
      "staging_access.get",
      {},
    );
    expect(v.stagingUrl).toBe(STAGING);
    expect(v.settings.cookieEnabled).toBe(true);
    const r = await execute(registry, adapter, SYSTEM, "staging_access.get", {
      includeCredentials: true,
    });
    expect(r.ok).toBe(false);
  });

  it("get with includeCredentials answers on a provider without a gate (no gate key needed — codex review on #652)", async () => {
    const saved = {
      provider: process.env.CAELO_PROVIDER,
      secret: process.env.CAELO_STAGING_GATE_SECRET,
    };
    process.env.CAELO_PROVIDER = "aws";
    delete process.env.CAELO_STAGING_GATE_SECRET;
    try {
      const v = await ok<{ stagingDomainSupported: boolean; credentials?: unknown }>(
        "staging_access.get",
        { includeCredentials: true },
      );
      expect(v.stagingDomainSupported).toBe(false);
      expect(v.credentials).toBeUndefined();
    } finally {
      process.env.CAELO_PROVIDER = saved.provider;
      process.env.CAELO_STAGING_GATE_SECRET = saved.secret;
    }
  });

  it("get with includeCredentials answers in a development checkout (no CAELO_PROVIDER, no gate key) — it is not self-hosted (#1330)", async () => {
    const saved = {
      provider: process.env.CAELO_PROVIDER,
      secret: process.env.CAELO_STAGING_GATE_SECRET,
    };
    delete process.env.CAELO_PROVIDER;
    delete process.env.CAELO_STAGING_GATE_SECRET;
    try {
      const v = await ok<{
        stagingDomainSupported: boolean;
        provider: string;
        credentials?: unknown;
      }>("staging_access.get", { includeCredentials: true });
      expect(v.stagingDomainSupported).toBe(false);
      expect(v.provider).toBe("development checkout");
      expect(v.credentials).toBeUndefined();
    } finally {
      process.env.CAELO_PROVIDER = saved.provider;
      process.env.CAELO_STAGING_GATE_SECRET = saved.secret;
    }
  });

  it("set generates a credential on first enable, keeps it, validates, and rotate replaces it", async () => {
    // #1325 — an IP allowlist only where a client address can be trusted.
    const refused = await execute(registry, adapter, SYSTEM, "staging_access.set", {
      cookieEnabled: true,
      basicAuthEnabled: false,
      basicAuthUser: "caelo",
      headerEnabled: false,
      headerName: "X-Caelo-Staging-Key",
      ipAllowlist: ["198.51.100.0/24"],
    });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain("IP allowlist cannot protect staging");
    process.env.CAELO_PROVIDER = "gcp";
    try {
      await ok("staging_access.set", {
        cookieEnabled: true,
        basicAuthEnabled: true,
        basicAuthUser: "searchviu",
        headerEnabled: false,
        headerName: "X-Caelo-Staging-Key",
        ipAllowlist: ["198.51.100.0/24", " 2001:db8::/48 "],
      });
      const nonce = async () =>
        (
          (await withSql(
            (tx) => tx`SELECT basic_auth_nonce, header_nonce, ip_allowlist FROM staging_access`,
          )) as {
            basic_auth_nonce: string | null;
            header_nonce: string | null;
            ip_allowlist: string[];
          }[]
        )[0]!;
      const first = await nonce();
      expect(first.basic_auth_nonce).not.toBeNull();
      expect(first.header_nonce).toBeNull();
      expect(first.ip_allowlist).toEqual(["198.51.100.0/24", "2001:db8::/48"]);

      await ok("staging_access.set", {
        cookieEnabled: false,
        basicAuthEnabled: true,
        basicAuthUser: "searchviu",
        headerEnabled: false,
        headerName: "X-Caelo-Staging-Key",
        ipAllowlist: [],
      });
      expect((await nonce()).basic_auth_nonce).toBe(first.basic_auth_nonce);

      const bad = await execute(registry, adapter, SYSTEM, "staging_access.set", {
        cookieEnabled: false,
        basicAuthEnabled: false,
        basicAuthUser: "x",
        headerEnabled: false,
        headerName: "Authorization",
        ipAllowlist: ["not-an-ip"],
      });
      expect(bad.ok).toBe(false);
      expect(JSON.stringify(bad.ok ? null : bad.error)).toContain("not an IPv4/IPv6 address");

      await ok("staging_access.rotate_credentials", { which: "basic-auth" });
      const rotated = await nonce();
      expect(rotated.basic_auth_nonce).not.toBe(first.basic_auth_nonce);
      expect(
        await deriveStagingCredential(GATE_SECRET, "basic-auth", rotated.basic_auth_nonce!),
      ).not.toBe(await deriveStagingCredential(GATE_SECRET, "basic-auth", first.basic_auth_nonce!));
    } finally {
      process.env.CAELO_PROVIDER = "gcp-firebase";
    }
  });

  it("issue_open_link signs a short-lived link on the staging host — only while the cookie mode is on", async () => {
    const off = await execute(registry, adapter, SYSTEM, "staging_access.issue_open_link", {
      path: "/about/",
    });
    expect(off.ok).toBe(false);
    await ok("owner_settings.execute_proposal", {
      proposalId: (
        await ok<{ proposalId: string }>("owner_settings.propose_set_staging_access", {
          cookieEnabled: true,
        })
      ).proposalId,
    });
    const link = await ok<{ url: string }>("staging_access.issue_open_link", {
      path: "/about/",
    });
    expect(link.url.startsWith(`${STAGING}/_caelo/staging-access?t=open.`)).toBe(true);
    expect(link.url).toContain(`next=${encodeURIComponent("/about/")}`);
  });

  it("the §11.A proposals refuse no-op patches and apply rotations through execute_proposal", async () => {
    const noop = await execute(
      registry,
      adapter,
      SYSTEM,
      "owner_settings.propose_set_staging_access",
      { cookieEnabled: true },
    );
    expect(noop.ok).toBe(false);
    const before = (
      (await withSql((tx) => tx`SELECT header_nonce FROM staging_access`)) as {
        header_nonce: string | null;
      }[]
    )[0]?.header_nonce;
    const p = await ok<{ proposalId: string; preview: { summary: string } }>(
      "owner_settings.propose_rotate_staging_credentials",
      { which: "header", reason: "shared with a former contractor" },
    );
    expect(p.preview.summary).toContain("secret header");
    await ok("owner_settings.execute_proposal", { proposalId: p.proposalId });
    const after = (
      (await withSql((tx) => tx`SELECT header_nonce FROM staging_access`)) as {
        header_nonce: string | null;
      }[]
    )[0]?.header_nonce;
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("keeps one staging credential rotation pending at a time, whichever credential (Codex review on #652)", async () => {
    const first = await ok<{ proposalId: string }>(
      "owner_settings.propose_rotate_staging_credentials",
      { which: "basic-auth", reason: "the crawler vendor changed" },
    );
    // A different reason (payload hash differs) and an overlapping kind.
    for (const which of ["basic-auth", "both", "header"] as const) {
      const again = await execute(
        registry,
        adapter,
        SYSTEM,
        "owner_settings.propose_rotate_staging_credentials",
        { which, reason: `another reason for ${which}` },
      );
      expect(again.ok).toBe(false);
      expect(JSON.stringify(again.ok ? null : again.error)).toContain(first.proposalId);
    }
    // The index holds it even past the op's read (a racing insert).
    let raced: unknown = null;
    try {
      await withSql(
        (
          tx,
        ) => tx`INSERT INTO owner_settings_pending_actions (kind, proposed_by, payload, preview, status, payload_hash)
                   VALUES ('rotate_staging_credentials', ${SYSTEM.actorId}::uuid,
                           '{"which":"header","reason":"raced past the read"}'::jsonb, '{}'::jsonb,
                           'pending', 'race-hash')`,
      );
    } catch (e) {
      raced = e;
    }
    expect(String(raced)).toContain("one_staging_rotation_uniq");
    await withSql(
      (tx) => tx`DELETE FROM owner_settings_pending_actions WHERE id = ${first.proposalId}::uuid`,
    );
  });
});

describe("cms-provision staging-domain enable → staging_access.provision (#678)", () => {
  const SOURCE = "cms-provision staging-domain enable";
  // Nothing staged: a new host serves nothing until the next Stage. (A
  // changed host with a staged build needs none — the staging gateway
  // rewrites every build to the current host, #1330.)
  beforeAll(() =>
    withSql(
      (tx) =>
        tx`UPDATE staging_access SET origin_run_id = NULL, served_location = NULL WHERE id = 1`,
    ),
  );
  const row = async () =>
    (
      (await withSql(
        (tx) => tx`SELECT staging_host, basic_auth_enabled, basic_auth_user, basic_auth_nonce
                   FROM staging_access WHERE id = 1`,
      )) as {
        staging_host: string;
        basic_auth_enabled: boolean;
        basic_auth_user: string;
        basic_auth_nonce: string | null;
      }[]
    )[0]!;
  interface Provisioned {
    host: string;
    previousHost: string | null;
    hostChanged: boolean;
    basicAuth: { status: string; enabled: boolean; user: string; password: string | null };
    stageNeeded: string | null;
    stageNote: string | null;
    draftPages: { count: number; pages: { title: string; path: string }[] };
  }

  beforeAll(async () => {
    // A fresh gate: no basic-auth credential was ever generated.
    await withSql(
      (tx) => tx`UPDATE staging_access SET basic_auth_enabled = false, basic_auth_user = 'caelo',
                 basic_auth_nonce = NULL, staging_host = 'staging.example.com' WHERE id = 1`,
    );
    const tpl = (
      (await withSql(
        (tx) => tx`SELECT id::text AS id FROM templates WHERE slug = ${TPL_SLUG}`,
      )) as {
        id: string;
      }[]
    )[0]!;
    await ok("pages.create", { slug: DRAFT_SLUG, title: "Draft pricing", templateId: tpl.id });
  });

  it("sets the CLI's host authoritatively, turns on basic auth once and returns the password only then", async () => {
    const first = await ok<Provisioned>("staging_access.provision", {
      host: "Preview.Example.org",
      source: SOURCE,
    });
    const r1 = await row();
    expect(first).toMatchObject({
      host: "preview.example.org",
      previousHost: "staging.example.com",
      hostChanged: true,
      basicAuth: { status: "generated", enabled: true, user: "example" },
    });
    expect(r1.staging_host).toBe("preview.example.org");
    expect(first.basicAuth.password).toBe(
      await deriveStagingCredential(GATE_SECRET, "basic-auth", r1.basic_auth_nonce!),
    );
    // The new host serves nothing of its own until the next Stage, and the
    // draft page is named as missing.
    expect(first.stageNeeded).not.toBeNull();
    expect(first.stageNote).toContain("Stage");
    expect(first.draftPages.pages.map((p) => p.title)).toContain("Draft pricing");

    const again = await ok<Provisioned>("staging_access.provision", { source: SOURCE });
    expect(again).toMatchObject({
      host: "preview.example.org",
      hostChanged: false,
      basicAuth: { status: "unchanged-enabled", enabled: true, password: null },
    });
    expect((await row()).basic_auth_nonce).toBe(r1.basic_auth_nonce);

    const audits = (await withSql(
      (tx) => tx`SELECT operation, result_summary FROM audit_events
                 WHERE operation IN ('staging_access.provision', 'staging_access.reveal_credentials')
                 ORDER BY created_at DESC LIMIT 5`,
    )) as { operation: string; result_summary: string }[];
    expect(audits.some((a) => a.result_summary.includes(`via ${SOURCE}`))).toBe(true);
    expect(audits.some((a) => a.operation === "staging_access.reveal_credentials")).toBe(true);
    expect(JSON.stringify(audits)).not.toContain(first.basicAuth.password!);
  });

  it("an upgrade's seed never overwrites the host the CLI set", async () => {
    expect(
      await ok<{ seeded: boolean }>("staging_access.seed_host", { host: "staging.example.com" }),
    ).toEqual({ seeded: false });
    expect((await row()).staging_host).toBe("preview.example.org");
  });

  it("keeps an Owner's switched-off basic auth off; rotates and reveals only on request", async () => {
    await ok("staging_access.set", {
      cookieEnabled: true,
      basicAuthEnabled: false,
      basicAuthUser: "example",
      headerEnabled: false,
      headerName: "X-Caelo-Staging-Key",
      ipAllowlist: [],
    });
    const off = await ok<Provisioned>("staging_access.provision", { source: SOURCE });
    expect(off.basicAuth).toMatchObject({ status: "unchanged-disabled", enabled: false });
    expect((await row()).basic_auth_enabled).toBe(false);

    const before = (await row()).basic_auth_nonce;
    const rotated = await ok<Provisioned>("staging_access.provision", {
      rotateBasicAuth: true,
      source: SOURCE,
    });
    const after = await row();
    expect(rotated.basicAuth.status).toBe("rotated");
    expect(after.basic_auth_enabled).toBe(true);
    expect(after.basic_auth_nonce).not.toBe(before);
    const revealed = await ok<Provisioned>("staging_access.provision", {
      revealBasicAuth: true,
      source: SOURCE,
    });
    expect(revealed.basicAuth.password).toBe(rotated.basicAuth.password);
  });

  it("is system-only: the AI reaches the host only through the gated proposal", async () => {
    const ai = await execute(
      registry,
      adapter,
      { ...SYSTEM, actorKind: "ai", requestId: "staging-provision-ai" },
      "staging_access.provision",
      { host: "evil.example.net", source: "ai" },
    );
    expect(ai.ok).toBe(false);
  });

  it("get reports the stage-needed note and draft pages; approving a host change names the next step", async () => {
    const v = await ok<{
      stageNeeded: string | null;
      stageNote: string | null;
      draftPages: { count: number };
    }>("staging_access.get", {});
    expect(v.stageNeeded).not.toBeNull();
    expect(v.stageNote).toContain("stage_changes");
    expect(v.draftPages.count).toBeGreaterThan(0);

    const p = await ok<{ proposalId: string }>("owner_settings.propose_set_staging_host", {
      host: "review.example.org",
    });
    const applied = await ok<{ nextStep?: string }>("owner_settings.execute_proposal", {
      proposalId: p.proposalId,
    });
    expect(applied.nextStep).toContain("stage_changes");
    expect(applied.nextStep).toContain("Nothing is served at https://review.example.org/");

    // An access change while the served build has another host: the apply
    // result says so, and the row keeps it for an external agent's poll
    // (mcp_approval_handoffs reads preview.appliedNextStep).
    const access = await ok<{ proposalId: string }>("owner_settings.propose_set_staging_access", {
      headerEnabled: true,
    });
    const accessApplied = await ok<{ nextStep?: string }>("owner_settings.execute_proposal", {
      proposalId: access.proposalId,
    });
    // #971 — where the operator finds the new credential, never via the AI.
    expect(accessApplied.nextStep).toContain("/settings/staging");
    expect(accessApplied.nextStep).not.toContain("includeCredentials");
    expect(accessApplied.nextStep).toContain("stage_changes");
    const [stored] = (await withSql(
      (tx) => tx`SELECT preview->>'appliedNextStep' AS next FROM owner_settings_pending_actions
                 WHERE id = ${access.proposalId}::uuid`,
    )) as { next: string | null }[];
    expect(stored?.next).toBe(accessApplied.nextStep ?? null);
  });

  it("Stage reports the draft pages it left out", async () => {
    const staged = await ok<{ draftPages: { count: number; pages: { title: string }[] } }>(
      "deploy.trigger",
      { targetName: "staging", repoRoot: testRoot },
    );
    expect(staged.draftPages.pages.map((p) => p.title)).toContain("Draft pricing");
    const v = await ok<{ stageNeeded: string | null }>("staging_access.get", {});
    expect(v.stageNeeded).toBeNull();
  });

  it("Power-MCP: no admin token reads the password, not even an Owner's (#971)", async () => {
    configureMcpBridge({ adapter, registry, resolveProvider: async () => null });
    const reveal = async (actorId: string, args: Record<string, unknown>) => {
      const human: ExecutionContext = { actorId, actorKind: "human", requestId: "mcp-reveal" };
      const minted = await execute(registry, adapter, human, "mcp_tokens.create", {
        displayName: `staging-reveal-${actorId.slice(-2)}`,
        scope: "power",
      });
      if (!minted.ok) throw new Error(JSON.stringify(minted.error));
      const token = (minted.value as { plaintextToken: string }).plaintextToken;
      const session = await ok<{ chatSessionId: string }>("mcp.open_session", {
        plaintextToken: token,
        title: "staging reveal",
      });
      return ok<{ ok: boolean; content: string }>("mcp.execute_tool", {
        plaintextToken: token,
        chatSessionId: session.chatSessionId,
        toolName: "get_staging_access",
        args,
      });
    };
    await ensureRoleUser(ADMIN_URL!, OWNER_ID, "owner");
    await ensureRoleUser(ADMIN_URL!, EDITOR_ID, "editor");
    const password = (
      await ok<Provisioned>("staging_access.provision", { revealBasicAuth: true, source: SOURCE })
    ).basicAuth.password!;
    // The model behind an MCP token may be a third party's: the credential
    // stays in the admin (Settings → Staging access), the result says so.
    const owner = await reveal(OWNER_ID, {});
    expect(owner.ok).toBe(true);
    expect(owner.content).not.toContain(password);
    expect(owner.content).toContain("/settings/staging");
    for (const actorId of [OWNER_ID, EDITOR_ID]) {
      const asked = await reveal(actorId, { includeCredentials: true });
      expect(asked.ok).toBe(false);
      expect(asked.content).not.toContain(password);
    }
  });
});
