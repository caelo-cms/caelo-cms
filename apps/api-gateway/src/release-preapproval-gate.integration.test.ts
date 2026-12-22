// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — a shipped plugin's release the Owner approved on Settings →
 * Updates BEFORE installing it runs in the gateway as soon as the update
 * rolls the gateway, before any admin has loaded it.
 *
 * The gateway runs the plugin definition from its own image and checks its
 * manifest digest against the published registry (#1332, #1587). The
 * registry carries the digests approved ahead (cms_public 1031); the
 * gateway accepts exactly those. Adversarial: an approval of another digest
 * runs nothing. And once the admin applied the approval, a gateway the
 * update has not rolled yet keeps running the release before.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  drainProjectionOnce,
  publishProjectionOnce,
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import {
  bootstrap,
  bootstrapDispatchOnly,
  resetDispatchOnlyHost,
  resetPluginHost,
  syncDispatchPlugins,
} from "@caelo-cms/plugin-host";
import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import { definePlugin, manifestFromDefinition, z } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { invalidateRateLimitSpecCache } from "./middleware/rate-limit.js";
import {
  GATEWAY_DATABASE_ROLES,
  gatewayDatabaseUrls,
  handleRequest,
  invalidateGatewaySettings,
  setGatewayAdapter,
} from "./server.js";
import { registerTestLiveOrigin, TEST_LIVE_ORIGIN } from "./test-support.js";

const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL) {
  throw new Error(
    "ADMIN_DATABASE_URL, PUBLIC_ADMIN_DATABASE_URL and PUBLIC_DATABASE_URL are required",
  );
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1894-gw";
const SCHEMA = "plugin_t1894_gw";

/** A release of the plugin; `extra` operations make another manifest. */
function release(version: string, extra: Record<string, () => Promise<object>> = {}) {
  return definePlugin({
    slug: SLUG,
    version,
    tier: 1,
    manifestFormat: 2,
    tables: {
      pings: {
        description: "One row per ping.",
        columns: { pinged_at: "timestamp" },
        direction: { collect: { within: "1h" } },
        visitors: { insert: ["pinged_at"] },
        retention: { live: "30d" },
        dailyCap: 1000,
      },
    },
    requestedCapabilities: version === "1.0.0" ? [] : ["list_types"],
    publicOperations: [
      {
        name: "ping",
        kind: "write" as const,
        captcha: "none" as const,
        input: z.looseObject({}),
        reads: [],
        writes: ["pings"],
        run: {
          action: "insert" as const,
          table: "pings",
          values: { pinged_at: { from: "now" as const } },
          answer: { pong: true },
        },
      },
    ],
    operations: extra,
  });
}

/** The release the install runs. */
const INSTALLED = release("1.0.0");
/** The release the update ships: it asks for one more permission. */
const UPDATED = release("1.1.0");
/** Another build of the same version, which the Owner never saw. */
const OTHER_BUILD = release("1.1.0", { unseen: async () => ({}) });
const digestOf = (def: unknown) =>
  releaseManifestDigest(
    JSON.parse(
      JSON.stringify(manifestFromDefinition(def as Parameters<typeof manifestFromDefinition>[0])),
    ),
  );

let adminAdapter: DatabaseAdapter;
let adminRegistry: OperationRegistry;
let gatewayAdapter: DatabaseAdapter;
let gatewayRegistry: OperationRegistry;
let savedCaptcha: { provider: string; prefix: string } | null = null;

async function asAdmin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

/** Pings stored so far: each served ping is one row. */
async function pinged(): Promise<number> {
  const ids = await asAdmin((tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`);
  const pluginId = (ids as unknown as { id: string }[])[0]?.id;
  if (!pluginId) return 0;
  const pub = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    const rows = (await pub.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return tx.unsafe(`SELECT count(*)::int AS n FROM "${SCHEMA}".pings`);
    })) as unknown as { n: number }[];
    return rows[0]?.n ?? 0;
  } finally {
    await pub.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  await asAdmin(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM audit_events WHERE entity_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx`DELETE FROM plugin_release_preapprovals WHERE slug = ${SLUG}`;
  });
  const pub = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    await pub.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  } finally {
    await pub.end();
  }
}

/** What the Owner's Approve on Settings → Updates records (plugins.preapprove_releases). */
async function approveAhead(digest: string): Promise<void> {
  await asAdmin(
    (tx) => tx`INSERT INTO plugin_release_preapprovals
                 (slug, plugin_version, manifest_digest, source, release_version, approved_by)
               VALUES (${SLUG}, '1.1.0', ${digest}, 'owner', '9.9.9', ${SYSTEM_ACTOR_ID}::uuid)`,
  );
}

async function livePointer(): Promise<string | null> {
  return asAdmin(async (tx) => {
    const [row] = (await tx`
      SELECT run_id::text AS id FROM projection_release_pointers WHERE environment = 'live'`) as {
      id: string;
    }[];
    return row?.id ?? null;
  });
}

async function publishedDigests(): Promise<string[]> {
  const pub = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    const rows = (await pub.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return tx`SELECT preapproved_manifest_digests FROM published_plugins WHERE slug = ${SLUG}`;
    })) as { preapproved_manifest_digests: string[] | null }[];
    return [...(rows[0]?.preapproved_manifest_digests ?? [])].sort();
  } finally {
    await pub.end();
  }
}

/** The update rolled this gateway: its image carries `definition`. */
async function gatewayRuns(definition: unknown): Promise<void> {
  resetDispatchOnlyHost();
  const report = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: gatewayRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: definition as typeof INSTALLED }],
  });
  expect(report.failed).toEqual([]);
}

function ping(): Promise<Response> {
  return handleRequest(
    new Request(`http://localhost/api/plugin/${SLUG}/ping`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_LIVE_ORIGIN,
        "X-Forwarded-For": "192.0.2.68",
      },
      body: "{}",
    }),
  );
}

async function expectServed(): Promise<void> {
  const before = await pinged();
  const r = await ping();
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${await r.text()}`);
  expect(await pinged()).toBe(before + 1);
}

async function expectRefused(): Promise<void> {
  const before = await pinged();
  expect((await ping()).status).toBe(404);
  expect(await pinged()).toBe(before);
}

beforeAll(async () => {
  process.env.CAELO_TRUSTED_PROXY_HOPS = "1";
  await cleanup();
  savedCaptcha = await asAdmin(async (tx) => {
    const [row] =
      (await tx`SELECT captcha_provider AS provider, captcha_pow_target_prefix AS prefix FROM site_settings WHERE id = 1`) as {
        provider: string;
        prefix: string;
      }[];
    return row ?? null;
  });
  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  adminRegistry = new OperationRegistry();
  registerAdminOps(adminRegistry);
  const adminReport = await bootstrap({
    infra: { adapter: adminAdapter, registry: adminRegistry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: INSTALLED }],
  });
  expect(adminReport.failed).toEqual([]);
  await asAdmin((tx) => tx`UPDATE site_settings SET captcha_provider = 'off' WHERE id = 1`);
  await registerTestLiveOrigin(ADMIN_URL as string);
  await releaseProjectionForTests(adminAdapter, STAGING_ADAPTER);
  resetPluginHost();

  const urls = gatewayDatabaseUrls({
    PUBLIC_DATABASE_URL: PUBLIC_URL,
    CAELO_GATEWAY_ENVIRONMENT: "live",
  });
  gatewayAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: urls.public,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await gatewayAdapter.verifyRoles();
  gatewayRegistry = new OperationRegistry();
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  invalidateRateLimitSpecCache();
});

afterAll(async () => {
  await asAdmin(async (tx) => {
    await tx`UPDATE site_settings SET captcha_provider = ${savedCaptcha?.provider ?? "pow"},
             captcha_pow_target_prefix = ${savedCaptcha?.prefix ?? "000fff"} WHERE id = 1`;
  });
  await cleanup();
  await publishProjectionOnce(adminAdapter, STAGING_ADAPTER, { declarations: new Map() });
  await gatewayAdapter.close();
  await adminAdapter.close();
});

describe("#1894 — the gateway runs a release the Owner approved before the update", () => {
  it("serves the installed release, and stops the update's release without an approval", async () => {
    await gatewayRuns(INSTALLED);
    await expectServed();
    await gatewayRuns(UPDATED);
    await expectRefused();
  });

  it("adversarial: an approval of another build of the version runs nothing", async () => {
    await approveAhead(digestOf(OTHER_BUILD));
    await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
    expect(await publishedDigests()).toEqual([digestOf(OTHER_BUILD)]);
    await syncDispatchPlugins({ force: true });
    await expectRefused();
  });

  it("runs the approved release right after the update, before any admin loaded it", async () => {
    const pointer = await livePointer();
    await approveAhead(digestOf(UPDATED));
    await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
    // No Stage, no Publish live: the approval reaches the gateway by itself.
    expect(await livePointer()).toBe(pointer);
    expect(await publishedDigests()).toEqual([digestOf(OTHER_BUILD), digestOf(UPDATED)].sort());
    await syncDispatchPlugins({ force: true });
    await expectServed();
  });

  it("keeps serving both releases once the admin applied the approval", async () => {
    // The admin rolls and loads the update: the approval becomes the plugin's.
    const report = await bootstrap({
      infra: { adapter: adminAdapter, registry: adminRegistry },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: [{ definition: UPDATED }],
    });
    expect(report.loaded.map((l) => l.slug)).toEqual([SLUG]);
    resetPluginHost();
    const approved = await asAdmin(
      (tx) => tx`SELECT approved_manifest_digest AS d FROM plugins WHERE slug = ${SLUG}`,
    );
    expect((approved as unknown as { d: string }[])[0]?.d).toBe(digestOf(UPDATED));
    await drainProjectionOnce(adminAdapter, STAGING_ADAPTER);
    // The admin's load took this process's host infra: the gateway that runs
    // the update attaches again on its own identity, where visitor rows live.
    await gatewayRuns(UPDATED);
    await expectServed();
    // A gateway the update has not rolled yet still runs the release before.
    expect(await publishedDigests()).toContain(digestOf(INSTALLED));
    await gatewayRuns(INSTALLED);
    await expectServed();
    // The build the Owner never approved still runs nowhere.
    await gatewayRuns(OTHER_BUILD);
    expect(await publishedDigests()).not.toContain(digestOf(OTHER_BUILD));
    await expectRefused();
  });
});
