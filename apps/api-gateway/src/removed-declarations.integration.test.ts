// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 — an update does not stop an installed plugin's visitor operations.
 *
 * #1843 removed `changeConsumer`, `pageOutputObserver` and
 * `auditFindingsOperation` from the plugin manifest. A runtime-installed plugin whose release an Owner
 * approved before that still declares them; the SDK refuses both, and the
 * gateway used to parse the published manifest with it, so after the update
 * it no longer attached the plugin and every visitor call of it failed.
 *
 * This starts from that state: the admin stages, approves and activates an
 * installed plugin with a visitor operation, its approved artifact (and the
 * receipts bound to it) is made the one main approved, with both fields,
 * and an admin process of this release publishes it. The gateway, with its
 * real identity, attaches it and serves the visitor's call.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerAdminOps,
  releaseProjectionForTests,
  stagingPublicAdapter,
} from "@caelo-cms/admin-core";
import {
  activateApprovedExternalPlugin,
  bootstrap,
  bootstrapDispatchOnly,
  externalArtifactDigest,
  loadedPlugins,
  pluginsRunningWithout,
  resetDispatchOnlyHost,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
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

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL || !STAGING_ADMIN_URL) {
  throw new Error("the admin, public and staging database URLs are required");
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1845-pinger";
const SCHEMA = "plugin_t1845_pinger";
const system = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1845-gw" };

/** The artifact as this release stages it: no removed field. */
const manifest = {
  slug: SLUG,
  version: "1.0.0",
  tier: 2,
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
  requestedCapabilities: ["change_journal"],
  capabilityReasons: { change_journal: "Follow page changes" },
  publicOperations: [
    {
      name: "ping",
      kind: "write",
      captcha: "none",
      inputJsonSchema: { type: "object", additionalProperties: false, properties: {} },
      reads: [],
      writes: ["pings"],
      run: {
        action: "insert",
        table: "pings",
        values: { pinged_at: { from: "now" } },
        answer: { pong: true },
      },
    },
  ],
  operations: ["onChanges", "rebuild", "findings"],
};
const source = `export default {slug:"${SLUG}",version:"1.0.0",tier:2,operations:{
  onChanges: async () => ({}), rebuild: async () => ({}), findings: async () => ({ findings: [] }),
}};`;
/** What the release before #1843 let it declare besides. */
const REMOVED = {
  changeConsumer: {
    operationName: "onChanges",
    rebuildOperationName: "rebuild",
    kinds: ["page"],
    lines: "main",
  },
  auditFindingsOperation: "findings",
  pageOutputObserver: { operation: "onChanges" },
};

let adminAdapter: DatabaseAdapter;
let gatewayAdapter: DatabaseAdapter;
let pluginsRoot = "";
const stagingAdapter = stagingPublicAdapter(STAGING_ADMIN_URL);
const registry = new OperationRegistry();

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

async function call(name: string, input: unknown, ctx: Parameters<typeof execute>[2] = system) {
  const r = await execute(registry, adminAdapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value;
}

/** The superuser: approved artifacts and their receipts are immutable by trigger. */
function superuserUrl(): string {
  const u = new URL("postgres://localhost/cms_admin");
  u.hostname = process.env.PGHOST ?? "localhost";
  u.port = process.env.POSTGRES_PORT as string;
  u.username = process.env.POSTGRES_USER as string;
  if (process.env.POSTGRES_PASSWORD) u.password = process.env.POSTGRES_PASSWORD;
  return u.toString();
}

/** Makes the active artifact of `pluginId` the one main approved: both fields, receipts on its digest. */
async function asApprovedBeforeTheUpdate(pluginId: string): Promise<void> {
  const su = new SQL(superuserUrl());
  try {
    await su.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      const [before] = (await tx`
        SELECT manifest_json, source_code FROM plugins WHERE id = ${pluginId}::uuid`) as {
        manifest_json: unknown;
        source_code: string;
      }[];
      if (!before) throw new Error("plugin row missing");
      await tx`UPDATE plugins SET manifest_json = manifest_json || ${JSON.stringify(REMOVED)}::text::jsonb
               WHERE id = ${pluginId}::uuid`;
      const [after] =
        (await tx`SELECT manifest_json FROM plugins WHERE id = ${pluginId}::uuid`) as {
          manifest_json: unknown;
        }[];
      const from = externalArtifactDigest(before.manifest_json, before.source_code);
      const to = externalArtifactDigest(after?.manifest_json, before.source_code);
      await tx`UPDATE plugin_installation_versions
               SET manifest_json = ${JSON.stringify(after?.manifest_json)}::text::jsonb, artifact_digest = ${to}
               WHERE plugin_id = ${pluginId}::uuid AND artifact_digest = ${from}`;
      await tx`UPDATE plugin_capability_grants SET artifact_digest = ${to}
               WHERE plugin_id = ${pluginId}::uuid AND artifact_digest = ${from}`;
    });
  } finally {
    await su.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  resetDispatchOnlyHost();
  for (const url of [ADMIN_URL, PUBLIC_ADMIN_URL] as string[]) {
    await onDb(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`));
  }
}

beforeAll(async () => {
  process.env.CAELO_TRUSTED_PROXY_HOPS = "2";
  await cleanup();
  pluginsRoot = await mkdtemp(join(tmpdir(), "caelo-t1845-gw-"));
  adminAdapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registerAdminOps(registry);
  const admin = { infra: { adapter: adminAdapter, registry }, pluginsRoot };
  expect((await bootstrap({ ...admin, systemActorId: SYSTEM_ACTOR_ID })).failed).toEqual([]);
  const ownerId = crypto.randomUUID();
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${ownerId}::uuid, 'human', 'owner')`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${ownerId}::uuid, ${`${ownerId}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${ownerId}::uuid, id FROM roles WHERE name = 'owner'`;
  });
  const staged = (await call("plugins.stage_installation", { manifest, source })) as {
    installationId: string;
    pluginId: string;
    artifactDigest: string;
  };
  const review = (await call("plugins.list_installations", {})) as {
    installations: { id: string; currentStateDigest: string }[];
  };
  const item = review.installations.find((row) => row.id === staged.installationId);
  await call(
    "plugins.approve_installation",
    {
      installationId: staged.installationId,
      artifactDigest: staged.artifactDigest,
      expectedStateDigest: item?.currentStateDigest,
      capabilities: ["change_journal"],
    },
    { ...system, actorId: ownerId, actorKind: "human" },
  );
  expect(await activateApprovedExternalPlugin(staged.installationId)).toEqual({ loaded: true });
  await asApprovedBeforeTheUpdate(staged.pluginId);
  // The update: an admin process of this release loads it and publishes.
  resetPluginHost();
  expect((await bootstrap({ ...admin, systemActorId: SYSTEM_ACTOR_ID })).failed).toEqual([]);
  expect(pluginsRunningWithout().map((p) => p.slug)).toEqual([SLUG]);
  await registerTestLiveOrigin(ADMIN_URL as string);
  await releaseProjectionForTests(adminAdapter, stagingAdapter, new Map([[SLUG, {}]]));
  resetPluginHost();
  // --- Gateway side: its real identity, dispatch-only host. ---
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
  setGatewayAdapter(gatewayAdapter);
  invalidateGatewaySettings();
  invalidateRateLimitSpecCache();
  const report = await bootstrapDispatchOnly({
    infra: { adapter: gatewayAdapter, registry: new OperationRegistry() },
    pluginsRoot,
    systemActorId: SYSTEM_ACTOR_ID,
  });
  expect(report.failed).toEqual([]);
  expect(report.loaded.map((p) => p.slug)).toContain(SLUG);
}, 120_000);

afterAll(async () => {
  await cleanup();
  await gatewayAdapter.close();
  await adminAdapter.close();
  await rm(pluginsRoot, { recursive: true, force: true });
});

describe("#1845 — an installed plugin approved before #1843, after the update", () => {
  it("still serves its visitor operation on the gateway", async () => {
    expect(loadedPlugins.bySlug(SLUG)?.provenance).toBe("runtime-authored");
    const r = await handleRequest(
      new Request(`http://localhost/api/plugin/${SLUG}/ping`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_LIVE_ORIGIN,
          "X-Forwarded-For": "203.0.113.18, 34.120.0.1",
        },
        body: JSON.stringify({}),
      }),
    );
    expect({ status: r.status, body: await r.json() }).toEqual({
      status: 200,
      body: { ok: true, data: { pong: true } },
    });
    const pings = await onDb(PUBLIC_ADMIN_URL as string, async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${loadedPlugins.bySlug(SLUG)?.pluginId ?? ""}, true)`;
      return tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.pings`);
    });
    expect(pings).toEqual([{ n: 1 }]);
  });
});
