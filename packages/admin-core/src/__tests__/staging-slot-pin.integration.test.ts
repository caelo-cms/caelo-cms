// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 review — on gcp a Publish live copies the staged build out of its
 * staging slot and pins only that slot (staging-slot-pin.ts):
 *
 *   - while it copies, a Stage into the other slot runs to the end;
 *   - a Stage that would refill the slot being copied waits for it, and
 *     writes nothing into it meanwhile;
 *   - the pin is the Publish live run's while it copies and free after it.
 *
 * And only a Stage builds on gcp: a dev build and an Owner's production
 * build are refused before they write anything (cloudBuildRefusal).
 *
 * Real generator over a real database, through deploy.trigger and
 * deploy.promote; Cloud Storage and the Compute API are in-memory fakes.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import * as realGcsStorage from "@google-cloud/storage";
import { SQL } from "bun";
import * as realGoogleAuth from "google-auth-library";
import { setStagingBucketForTests } from "../deploy/staging-slots.js";
import * as realGcsPublisher from "../deploy/static-publisher-gcs.js";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { type MockBucket, makeBucket } from "./fixtures/fake-gcs-bucket.js";
import { fakeSlotStorage } from "./fixtures/fake-slot-client.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "staging-slot-pin",
};
/** Publish live and a production build are a human's (CLAUDE.md §2). */
const HUMAN: ExecutionContext = { ...SYSTEM, actorKind: "human" };
const SITE_BASE_URL = "https://www.example.com";
const PFX = `pin-${Date.now().toString(36)}`;
const ENV = {
  CAELO_PROVIDER: "gcp",
  CAELO_STATIC_BUCKET: "pin-static",
  CAELO_STAGING_BUCKET: "pin-staging",
  CAELO_SITE_URL: SITE_BASE_URL,
  CAELO_SKIP_STAGING_SERVE_CHECK: "1",
} as const;

const realGcsStorageExports = { ...realGcsStorage };
const realGoogleAuthExports = { ...realGoogleAuth };
const realGcsPublisherExports = { ...realGcsPublisher };
const staticBucket: MockBucket = makeBucket(ENV.CAELO_STATIC_BUCKET);
const stagingBucket: MockBucket = makeBucket(ENV.CAELO_STAGING_BUCKET);
mock.module("@google-cloud/storage", () => ({
  Storage: class {
    bucket(name: string): MockBucket {
      if (name === staticBucket.name) return staticBucket;
      if (name === stagingBucket.name) return stagingBucket;
      throw new Error(`unknown bucket ${name}`);
    }
  },
}));
mock.module("google-auth-library", () => ({
  GoogleAuth: class {
    async getClient() {
      return { getAccessToken: async () => ({ token: "pin-token" }) };
    }
  },
}));
// The admin's gcp publisher, with the Compute API (URL map, backend bucket
// headers) faked.
let urlMap = {
  name: "caelo-production-url-map",
  fingerprint: "fp",
  hostRules: [{ hosts: ["www.example.com"], pathMatcher: "public" }],
  pathMatchers: [
    {
      name: "public",
      defaultService: "https://www.googleapis.com/compute/v1/projects/p/global/backendBuckets/site",
      pathRules: [],
    },
  ],
};
let headers: readonly string[] = [];
mock.module("../deploy/static-publisher-gcs.js", () => ({
  ...realGcsPublisherExports,
  gcsStaticPublisher: realGcsPublisherExports.createGcsStaticPublisher({
    computeApi: async () => ({
      listUrlMaps: async () => [urlMap],
      updateUrlMap: async (name: string, body: unknown) => {
        urlMap = body as typeof urlMap;
        return { name: `op-${name}`, status: "DONE" };
      },
      waitOperation: async (name: string) => ({ name, status: "DONE" }),
      getBackendBucket: async (name: string) => ({ name, customResponseHeaders: headers }),
      patchBackendBucket: async (name: string, body: { customResponseHeaders: string[] }) => {
        headers = body.customResponseHeaders;
        return { name: `op-${name}`, status: "DONE" };
      },
    }),
  }),
}));

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let root: string;
const savedEnv: Record<string, string | undefined> = {};
const restore: (() => Promise<void>)[] = [];

async function withSql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    });
  } finally {
    await sql.end();
  }
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYSTEM, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** A Stage through deploy.trigger; its staged run passes the quality gate (#553). */
async function stage(): Promise<string> {
  const r = await execute(registry, adapter, HUMAN, "deploy.trigger", {
    targetName: "staging",
    repoRoot: root,
  });
  if (!r.ok) throw new Error(`deploy.trigger failed: ${JSON.stringify(r.error)}`);
  const runId = (r.value as { runId: string }).runId;
  await withSql(
    (tx) => tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${runId}::uuid, ${HUMAN.actorId}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`,
  );
  return runId;
}

/** Which slot staging serves now. */
async function served(): Promise<string | null> {
  const rows = (await withSql(
    (tx) => tx`SELECT served_location FROM staging_access WHERE id = 1`,
  )) as { served_location: string | null }[];
  return rows[0]?.served_location ?? null;
}

/** The run holding each lease that is held. */
async function leaseHolders(): Promise<Record<string, string>> {
  const rows = (await withSql(
    (tx) => tx`SELECT name, holder_run_id::text AS run_id FROM deploy_leases
               WHERE holder_run_id IS NOT NULL AND expires_at > clock_timestamp()`,
  )) as { name: string; run_id: string }[];
  return Object.fromEntries(rows.map((r) => [r.name, r.run_id]));
}

/**
 * A Publish live held at its first write to the live bucket: `reached`
 * resolves there, `release()` lets it go on, `done` is its result.
 */
function heldPublishLive(): {
  reached: Promise<void>;
  release: () => void;
  done: Promise<{ toRunId: string }>;
} {
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let arrive!: () => void;
  const reached = new Promise<void>((r) => {
    arrive = r;
  });
  staticBucket.beforeWrite = async () => {
    arrive();
    await released;
  };
  const done = execute(registry, adapter, HUMAN, "deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: root,
  }).then((r) => {
    if (!r.ok) throw new Error(`deploy.promote failed: ${JSON.stringify(r.error)}`);
    return r.value as { toRunId: string };
  });
  return {
    reached,
    release: () => {
      staticBucket.beforeWrite = null;
      release();
    },
    done,
  };
}

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  // The slots' per-file traffic takes the JSON API client, over a fake endpoint.
  setStagingBucketForTests(fakeSlotStorage(stagingBucket));
  restore.push(await pinSiteBaseUrl(ADMIN_URL, SITE_BASE_URL));
  restore.push(await pinSiteLanguage(ADMIN_URL, "en"));
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  root = await mkdtemp(join(tmpdir(), "caelo-staging-slot-pin-"));
  savedEnv.MEDIA_ROOT_DIR = process.env.MEDIA_ROOT_DIR;
  process.env.MEDIA_ROOT_DIR = join(root, "media");
  await withSql(
    (tx) => tx`UPDATE staging_access SET origin_url = NULL, origin_run_id = NULL,
                 served_location = NULL WHERE id = 1`,
  );
  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const { pageId } = await ok<{ pageId: string }>("pages.build_page", {
    page: { slug: `${PFX}-home`, title: "Home", templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} body`,
        description: "Page body text.",
        kind: "content",
        html: "<h1>{{heading}}</h1>",
        fields: [{ name: "heading", kind: "text", label: "Heading" }],
        content: { source: "inline", values: { heading: "Home" } },
      },
    ],
  });
  await ok("pages_seo.autofill_many", {
    items: [{ pageId, metaDescription: "The home page of the slot pin site." }],
  });
  await ok("pages.set_home_page", { pageId });
}, 120_000);

afterAll(async () => {
  setStagingBucketForTests(null);
  staticBucket.beforeWrite = null;
  mock.module("@google-cloud/storage", () => realGcsStorageExports);
  mock.module("google-auth-library", () => realGoogleAuthExports);
  mock.module("../deploy/static-publisher-gcs.js", () => realGcsPublisherExports);
  for (const undo of restore.reverse()) await undo();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true });
  await adapter.close();
});

describe("gcp — a Publish live pins only the staging slot it copies (#1877)", () => {
  it("a Stage into the other slot runs to the end while a Publish live copies; the pin is the copy's, then free", async () => {
    const first = await stage();
    expect(await served()).toBe("_slots/a");
    const publishing = heldPublishLive();
    try {
      await publishing.reached;
      const held = await leaseHolders();
      expect(held["staging-slot-a"]).toBeDefined();
      expect(held["staging-slot-a"]).not.toBe(first);
      expect(held["staging-publication"]).toBeUndefined();
      // The next Stage fills slot b and finishes while the copy is held.
      const second = await stage();
      expect(second).not.toBe(first);
      expect(await served()).toBe("_slots/b");
    } finally {
      publishing.release();
    }
    const promoted = await publishing.done;
    expect(staticBucket.files.has("_state/last-build-manifest.json")).toBe(true);
    const after = await leaseHolders();
    expect(after["staging-slot-a"]).toBeUndefined();
    expect(Object.values(after)).not.toContain(promoted.toRunId);
  }, 180_000);

  it("a Stage that would refill the slot being copied waits for the copy, and writes nothing into it meanwhile", async () => {
    // Staging serves slot b now: a Publish live copies b.
    expect(await served()).toBe("_slots/b");
    const publishing = heldPublishLive();
    let waiting: Promise<string> | null = null;
    try {
      await publishing.reached;
      // This Stage fills slot a, so it does not wait.
      await stage();
      expect(await served()).toBe("_slots/a");
      // The next one would refill slot b, which is being copied: it waits.
      const writesInB = () =>
        [...stagingBucket.files.keys()].filter((k) => k.startsWith("_slots/b/"));
      const before = writesInB().length;
      const uploadsBefore = stagingBucket.requests.upload;
      let settled = false;
      waiting = stage().finally(() => {
        settled = true;
      });
      await Bun.sleep(1_500);
      expect(settled).toBe(false);
      expect(stagingBucket.requests.upload).toBe(uploadsBefore);
      expect(writesInB().length).toBe(before);
      expect(await served()).toBe("_slots/a");
    } finally {
      publishing.release();
    }
    await publishing.done;
    // Once the copy ended, the waiting Stage fills slot b.
    await waiting;
    expect(await served()).toBe("_slots/b");
    expect(await leaseHolders()).toEqual({});
  }, 180_000);
});

describe("gcp — only a Stage builds (#1877, #1923)", () => {
  for (const target of ["dev", "production"] as const) {
    it(`a ${target} build is refused before it writes anything, with the next step`, async () => {
      const uploads = stagingBucket.requests.upload + staticBucket.requests.upload;
      const r = await execute(registry, adapter, HUMAN, "deploy.trigger", {
        targetName: target,
        repoRoot: root,
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error).toMatchObject({ kind: "HandlerError", refusal: true });
      expect((r.error as { message: string }).message).toMatch(/Stage/);
      expect(stagingBucket.requests.upload + staticBucket.requests.upload).toBe(uploads);
    });
  }

  it("a Publish live into the dev target is refused before anything is written live (#1877 review)", async () => {
    const liveWrites = () =>
      staticBucket.requests.upload + staticBucket.requests.copy + staticBucket.requests.delete;
    const before = liveWrites();
    const r = await execute(registry, adapter, HUMAN, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "dev",
      repoRoot: root,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatchObject({ kind: "HandlerError", refusal: true });
    expect((r.error as { message: string }).message).toMatch(
      /production only.*Publish live from staging to production/,
    );
    expect(liveWrites()).toBe(before);
  });
});

describe("gcp — a Stage that lost its slot lease is not recorded (#1877 review)", () => {
  it("staging keeps serving what it served, and the lease is free afterwards", async () => {
    const servedBefore = await served();
    const fills = servedBefore === "_slots/a" ? "b" : "a";
    // Hold the Stage's slot writes, then let its slot lease lapse under it.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let writing!: () => void;
    const reached = new Promise<void>((r) => {
      writing = r;
    });
    stagingBucket.beforeWrite = async () => {
      writing();
      await held;
    };
    const pending = execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "staging",
      repoRoot: root,
    });
    try {
      await reached;
      expect((await leaseHolders())[`staging-slot-${fills}`]).toBeDefined();
      await withSql(
        (tx) => tx`UPDATE deploy_leases SET expires_at = clock_timestamp() - interval '1 second'
                   WHERE name = ${`staging-slot-${fills}`}`,
      );
    } finally {
      stagingBucket.beforeWrite = null;
      release();
    }
    const r = await pending;
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect((r.error as { message: string }).message).toMatch(/lease|lapsed|lost/);
    expect(await served()).toBe(servedBefore);
    expect(await leaseHolders()).toEqual({});
  }, 180_000);
});
