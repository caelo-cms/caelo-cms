// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — the Owner approves a release's shipped-plugin changes on
 * Settings → Updates BEFORE installing it, against real Postgres:
 *
 *   - what the Updates page and the AI show comes from the release
 *     manifest's own entry (the signed manifest), not from anything the
 *     install has loaded, and an entry whose text does not match its digest
 *     cannot be approved;
 *   - only a human holding the plugin approver permissions approves, for
 *     the exact release and digest on screen;
 *   - the admin's plugin host runs a pre-approved release right after the
 *     update; an admin instance on the release before never reprovisions
 *     it over the newer schema (it waits for the Owner);
 *   - without the approval the plugin stops as before, and the page said so
 *     before the install;
 *   - adversarial: an approval of another digest applies nothing;
 *   - automatic installs wait for the approval and say why.
 *
 * The gateway's side is apps/api-gateway release-preapproval-gate.integration.test.ts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  AWAITING_CAPABILITY_APPROVAL,
  bootstrap,
  loadedPlugins,
  measureShippedRelease,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import { definePlugin, manifestFromDefinition, type PluginDefinition } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  CAELO_VERSION,
  type ExecutionContext,
  parseVersion,
  type ReleasePlugin,
} from "@caelo-cms/shared";
import { SQL } from "bun";
import { formatCaeloUpdate } from "../ai/tools/caelo-updates.js";
import {
  candidatePluginEntry,
  type OfferedPluginChanges,
} from "../ops/plugins/release_preapproval.js";
import { configurePluginUninstallFinalizer } from "../ops/plugins/uninstall.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const P = "t1894";
const SLUG = `${P}-preapproved`;
const OWNER_EMAIL = `${P}-owner@example.com`;
const EDITOR_EMAIL = `${P}-editor@example.com`;
// A release candidate (`0.12.38-rc.1`) parses too: never split a version on ".".
const { major: MAJ, minor: MIN, patch: PAT } = parseVersion(CAELO_VERSION);
const NEXT = `${MAJ}.${MIN}.${PAT + 1}`;

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: `${P}-sys`,
};
const AI: ExecutionContext = { ...SYSTEM, actorKind: "ai", requestId: `${P}-ai` };

/** The release the install runs. */
const installed = definePlugin({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["cms_admin"],
  operations: { noop: async () => ({}) },
});
/** The release the update ships: a new permission and a new operation. */
const offeredRelease = definePlugin({
  slug: SLUG,
  version: "1.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["background_workers", "cms_admin"],
  operations: { noop: async () => ({}), added: async () => ({}) },
});
/** Another build of the same version, with an operation the Owner was never shown. */
const otherBuild = definePlugin({
  slug: SLUG,
  version: "1.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["background_workers", "cms_admin"],
  operations: { noop: async () => ({}), added: async () => ({}), unseen: async () => ({}) },
});

/** #1845 — the update's release with a content feed: its card shows what it reads per page. */
const offeredFed = definePlugin({
  slug: SLUG,
  version: "1.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    page_index: {
      description: "page index.",
      columns: { page_id: "text", title: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"]],
    },
  },
  requestedCapabilities: ["cms_admin", "page_output"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "pages",
        feed: "stage",
        items: "pages",
        ownRows: [{ table: "page_index", key: "page_id" }],
      },
    ],
  },
  operations: { noop: async () => ({}), feed: async () => undefined },
});

/** A release manifest's entry for a definition, as scripts/release-plugins.ts builds it. */
function entryOf(def: PluginDefinition<never>): ReleasePlugin {
  const manifest = JSON.parse(JSON.stringify(manifestFromDefinition(def))) as Record<
    string,
    unknown
  >;
  return {
    slug: def.slug,
    version: def.version,
    manifestDigest: releaseManifestDigest(manifest),
    manifest,
  };
}
const asDef = (d: unknown) => d as PluginDefinition<never>;
const OFFERED_DIGEST = entryOf(asDef(offeredRelease)).manifestDigest;
const INSTALLED_DIGEST = entryOf(asDef(installed)).manifestDigest;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let owner: ExecutionContext;
let editor: ExecutionContext;
let savedCache: { latest_version: string | null; published_at: string | null } | null = null;

async function admin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return (await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await db.end();
  }
}

const run = (ctx: ExecutionContext, op: string, input: unknown) =>
  execute(registry, adapter, ctx, op, input);

async function okValue<T>(ctx: ExecutionContext, op: string, input: unknown): Promise<T> {
  const r = await run(ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

function message(r: Awaited<ReturnType<typeof run>>): string {
  if (r.ok) return "(ok)";
  const e = r.error as { message?: string; kind: string };
  return e.message ?? e.kind;
}

async function createUser(email: string, roleNames: string[]): Promise<ExecutionContext> {
  const r = await okValue<{ userId: string }>(SYSTEM, "users.create", {
    email,
    password: "harbor-lantern-quill-71",
    displayName: email.split("@")[0],
    roleNames,
  });
  return { actorId: r.userId, actorKind: "human", requestId: `${P}-${email}` };
}

async function wipeUsers(): Promise<void> {
  await admin(async (tx) => {
    for (const email of [OWNER_EMAIL, EDITOR_EMAIL]) {
      await tx`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`;
      await tx`DELETE FROM user_roles WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`;
      await tx`DELETE FROM users WHERE email = ${email}`;
    }
  });
}

async function wipePlugin(): Promise<void> {
  resetPluginHost();
  await admin(async (tx) => {
    await tx`DELETE FROM audit_events WHERE entity_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx`DELETE FROM plugin_release_preapprovals WHERE slug = ${SLUG}`;
  });
}

async function resetUpdates(): Promise<void> {
  await admin(async (tx) => {
    await tx`DELETE FROM platform_update_notifications`;
    await tx`DELETE FROM platform_update_requests`;
    await tx`UPDATE platform_update_scheduler SET lease_holder = NULL, last_run_at = NULL,
      last_version = NULL, last_action = NULL, last_reason = NULL, last_wait_until = NULL,
      skipped_version = NULL, skipped_by = NULL, skipped_at = NULL`;
    await tx`UPDATE platform_update_policy SET mode = 'notify', auto_security = false,
      auto_patch = false, auto_minor = false, auto_converge = false, channel = 'stable',
      window_start = NULL, window_end = NULL, window_timezone = 'UTC', soak_hours = 24,
      security_soak_hours = 2, paused = false, paused_reason = NULL, paused_at = NULL,
      paused_until = NULL, paused_by = NULL WHERE id = 1`;
  });
}

/** What the release check stores after reading the newest release's manifest. */
async function offer(version: string | null, plugins: ReleasePlugin[] | null): Promise<void> {
  await admin(
    (tx) => tx`UPDATE release_check_cache SET latest_version = ${version},
      published_at = now() - interval '48 hours',
      latest_plugins = (${plugins === null ? null : JSON.stringify(plugins)}::text)::jsonb,
      recent_releases = NULL
      WHERE id = 1`,
  );
}

async function boot(definition: unknown) {
  return bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: definition as PluginDefinition<never> }],
  });
}

/** The install runs `installed`; the newest release ships `offeredRelease`. */
async function installedAndOffered(entries = [entryOf(asDef(offeredRelease))]): Promise<void> {
  await wipePlugin();
  expect((await boot(installed)).loaded.map((l) => l.slug)).toEqual([SLUG]);
  resetPluginHost();
  await offer(NEXT, entries);
}

const offeredNow = (ctx: ExecutionContext = AI) =>
  okValue<OfferedPluginChanges>(ctx, "plugins.offered_release_changes", {});

const preapprove = (ctx: ExecutionContext, digest = OFFERED_DIGEST, releaseVersion = NEXT) =>
  run(ctx, "plugins.preapprove_releases", {
    releaseVersion,
    plugins: [{ slug: SLUG, manifestDigest: digest }],
  });

async function pluginRow() {
  const rows = await admin(
    (tx) => tx`SELECT approved_manifest_digest, approved_capabilities,
                      approved_manifest_json ->> 'version' AS approved_version
                 FROM plugins WHERE slug = ${SLUG}`,
  );
  return (
    rows as unknown as {
      approved_manifest_digest: string;
      approved_capabilities: string[];
      approved_version: string;
    }[]
  )[0];
}

async function preapprovals() {
  return (await admin(
    (tx) => tx`SELECT manifest_digest, source, plugin_version, release_version,
                      applied_at IS NOT NULL AS applied
                 FROM plugin_release_preapprovals WHERE slug = ${SLUG} ORDER BY source, manifest_digest`,
  )) as unknown as {
    manifest_digest: string;
    source: string;
    plugin_version: string | null;
    release_version: string | null;
    applied: boolean;
  }[];
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  configurePluginUninstallFinalizer({
    dropPublicSchema: (schemaName) => adapter.dropPluginPublicSchema({ schemaName }),
    dropAdminSchema: (schemaName) => adapter.dropPluginAdminSchema({ schemaName }),
  });
  savedCache =
    (
      (await admin(
        (tx) => tx`SELECT latest_version, published_at::text AS published_at
                   FROM release_check_cache WHERE id = 1`,
      )) as unknown as { latest_version: string | null; published_at: string | null }[]
    )[0] ?? null;
  await wipeUsers();
  owner = await createUser(OWNER_EMAIL, ["owner"]);
  editor = await createUser(EDITOR_EMAIL, ["editor"]);
});

beforeEach(async () => {
  await resetUpdates();
});

afterAll(async () => {
  await wipePlugin();
  await resetUpdates();
  await admin(
    (
      tx,
    ) => tx`UPDATE release_check_cache SET latest_version = ${savedCache?.latest_version ?? null},
      published_at = ${savedCache?.published_at ?? null}::timestamptz, latest_plugins = NULL
      WHERE id = 1`,
  );
  await wipeUsers();
  await adapter.close();
});

describe("#1894 — what the Updates page shows comes from the release manifest", () => {
  it("lists the permissions and changes of the manifest the release names", async () => {
    await installedAndOffered();
    const offered = await offeredNow();
    expect(offered.release).toBe(NEXT);
    expect(offered.listed).toBe(true);
    expect(offered.plugins).toHaveLength(1);
    const change = offered.plugins[0];
    // Nothing of 1.1.0 is loaded anywhere: the text can only come from the entry.
    expect(loadedPlugins.bySlug(SLUG)).toBeUndefined();
    expect(change).toMatchObject({
      slug: SLUG,
      version: "1.1.0",
      manifestDigest: OFFERED_DIGEST,
      state: "needs_approval",
      problem: null,
    });
    expect(change?.capabilities.map((c) => c.label)).toEqual(["Background jobs"]);
    expect(change?.changes).toEqual([
      { area: "Internal operations", added: ["added"], removed: [], changed: [] },
      {
        area: "Permissions it asks for",
        added: ["background_workers"],
        removed: [],
        changed: [],
      },
    ]);
    // platform_updates.get carries the same, and get_caelo_update says it.
    const got = await okValue<{ offered: OfferedPluginChanges }>(AI, "platform_updates.get", {});
    expect(got.offered).toEqual(offered);
    const told = formatCaeloUpdate({ request: null, events: [], ...got });
    expect(told).toContain(`- ${SLUG} 1.1.0: not approved yet. new permissions: Background jobs`);
  });

  it("follows the entry's text, and refuses an entry that does not match its own digest", async () => {
    const tampered = entryOf(asDef(offeredRelease));
    tampered.manifest = { ...tampered.manifest, operations: ["noop", "added", "exfiltrate"] };
    await installedAndOffered([tampered]);
    const [change] = (await offeredNow()).plugins;
    expect(change?.state).toBe("broken");
    expect(change?.problem).toContain("does not match the digest");
    // The digest shown is the one of the text shown, not the entry's claim.
    expect(change?.manifestDigest).toBe(releaseManifestDigest(tampered.manifest));
    expect(change?.changes?.[0]?.added).toEqual(["added", "exfiltrate"]);
    expect(message(await preapprove(owner, change?.manifestDigest))).toContain(
      "does not match the digest",
    );
    expect(await preapprovals()).toEqual([]);
  });

  it("names nothing the update does not change, and says when a release names no plugins", async () => {
    const absent = entryOf(asDef({ ...offeredRelease, slug: `${P}-absent` }));
    // Unchanged for this install, and a plugin it does not run.
    await installedAndOffered([entryOf(asDef(installed)), absent]);
    expect((await offeredNow()).plugins).toEqual([]);
    await offer(NEXT, null);
    expect(await offeredNow()).toEqual({ release: NEXT, listed: false, plugins: [] });
    await offer(CAELO_VERSION, [entryOf(asDef(offeredRelease))]);
    expect(await offeredNow()).toEqual({ release: null, listed: false, plugins: [] });
  });
});

describe("#1894 — only the Owner approves, the exact manifest on screen", () => {
  it("refuses the AI, the system and a human without the approver permission", async () => {
    await installedAndOffered();
    expect(message(await preapprove(AI))).toBe("ActorScopeRejected");
    expect(message(await preapprove(SYSTEM))).toBe("ActorScopeRejected");
    expect(message(await preapprove(editor))).toContain("plugins.install");
    expect(await preapprovals()).toEqual([]);
  });

  it("refuses another release or another digest than the one offered", async () => {
    await installedAndOffered();
    expect(message(await preapprove(owner, OFFERED_DIGEST, "9.9.9"))).toContain(
      "approve them again",
    );
    expect(message(await preapprove(owner, "e".repeat(64)))).toContain("changed since you looked");
    // A refusal of the second plugin leaves the first unapproved too.
    const half = await run(owner, "plugins.preapprove_releases", {
      releaseVersion: NEXT,
      plugins: [
        { slug: SLUG, manifestDigest: OFFERED_DIGEST },
        { slug: `${P}-absent`, manifestDigest: OFFERED_DIGEST },
      ],
    });
    expect(message(half)).toContain("there is nothing to approve");
    expect(await preapprovals()).toEqual([]);
  });

  it("#1845: shows what the offered release reads per page, as CI measured it, from the release's own entry", async () => {
    // As scripts/release-plugins.ts builds it: the plugin's feed-cost.json
    // rides in the signed release manifest. Nothing of the release runs here.
    const measured = await measureShippedRelease(asDef(offeredFed));
    await installedAndOffered([{ ...entryOf(asDef(offeredFed)), feedCost: measured ?? undefined }]);
    const [change] = (await offeredNow()).plugins;
    expect(change?.costPerPage[0]).toBe(
      "Measured before activation: what it reads per page does not grow with the site.",
    );
    expect(change?.costPerPage[1]).toContain("feed (pages)");
    // A release entry without its measurement says so, as the card of a waiting release does.
    await installedAndOffered([entryOf(asDef(offeredFed))]);
    expect((await offeredNow()).plugins[0]?.costPerPage[0]).toContain(
      "Not measured: the release names no measurement of it",
    );
  });

  it("records the Owner's approval for the release, version and digest, audited", async () => {
    await installedAndOffered();
    const r = await preapprove(owner);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(await preapprovals()).toEqual([
      {
        manifest_digest: OFFERED_DIGEST,
        source: "owner",
        plugin_version: "1.1.0",
        release_version: NEXT,
        applied: false,
      },
    ]);
    expect((await offeredNow()).plugins[0]?.state).toBe("approved");
    const audit = (await admin(
      (tx) => tx`SELECT actor_id::text AS actor_id FROM audit_events
                  WHERE operation = 'plugins.preapprove_releases' AND succeeded
                    AND request_id = ${owner.requestId}`,
    )) as unknown as { actor_id: string }[];
    expect(audit.map((a) => a.actor_id)).toContain(owner.actorId);
  });
});

describe("#1894 — the plugin host applies the approval when the update loads that manifest", () => {
  it("runs the pre-approved release right after the update; an admin on the release before waits", async () => {
    await installedAndOffered();
    const r = await preapprove(owner);
    if (!r.ok) throw new Error(JSON.stringify(r.error));

    // The update installs 1.1.0: it runs without a second click.
    const updated = await boot(offeredRelease);
    expect(updated.loaded.map((l) => l.slug)).toEqual([SLUG]);
    expect(updated.inactive).toEqual([]);
    const row = await pluginRow();
    expect(row?.approved_manifest_digest).toBe(OFFERED_DIGEST);
    expect([...(row?.approved_capabilities ?? [])].sort()).toEqual([
      "background_workers",
      "cms_admin",
    ]);
    expect(row?.approved_version).toBe("1.1.0");
    expect(await preapprovals()).toEqual([
      {
        manifest_digest: OFFERED_DIGEST,
        source: "owner",
        plugin_version: "1.1.0",
        release_version: NEXT,
        applied: true,
      },
      {
        manifest_digest: INSTALLED_DIGEST,
        source: "replaced",
        plugin_version: "1.0.0",
        release_version: null,
        applied: false,
      },
    ]);
    const applied = (await admin(
      (tx) => tx`SELECT count(*)::int AS n FROM audit_events
                  WHERE operation = 'plugins.apply_release_preapproval'
                    AND entity_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`,
    )) as unknown as { n: number }[];
    expect(applied[0]?.n).toBe(1);
    // Nothing is left to approve for this release.
    expect((await offeredNow()).plugins).toEqual([]);

    // An admin instance on the release before (not rolled yet, or rolled
    // back) does not run 1.0.0: its load would provision 1.0.0's schema over
    // 1.1.0's. It waits for the Owner, and takes nothing back. (The
    // gateways, which provision nothing, keep serving it: the gateway test.)
    resetPluginHost();
    const before = await boot(installed);
    expect(before.loaded).toEqual([]);
    expect(before.inactive).toEqual([
      { slug: SLUG, version: "1.0.0", status: AWAITING_CAPABILITY_APPROVAL },
    ]);
    expect((await pluginRow())?.approved_manifest_digest).toBe(OFFERED_DIGEST);
    expect((await preapprovals()).find((p) => p.source === "replaced")?.applied).toBe(false);
  });

  it("without the approval, stops the plugin after the update as before", async () => {
    await installedAndOffered();
    // What the Updates page said before the install.
    expect((await offeredNow()).plugins[0]?.state).toBe("needs_approval");
    const updated = await boot(offeredRelease);
    expect(updated.loaded).toEqual([]);
    expect(updated.inactive).toEqual([
      { slug: SLUG, version: "1.1.0", status: AWAITING_CAPABILITY_APPROVAL },
    ]);
    expect((await pluginRow())?.approved_manifest_digest).toBe(INSTALLED_DIGEST);
  });

  it("adversarial: an approval of another manifest applies nothing", async () => {
    await installedAndOffered();
    const r = await preapprove(owner);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    // The image carries another build of 1.1.0, whose manifest the Owner never saw.
    const updated = await boot(otherBuild);
    expect(updated.loaded).toEqual([]);
    expect(updated.inactive).toEqual([
      { slug: SLUG, version: "1.1.0", status: AWAITING_CAPABILITY_APPROVAL },
    ]);
    expect((await pluginRow())?.approved_manifest_digest).toBe(INSTALLED_DIGEST);
    expect((await preapprovals()).map((p) => [p.manifest_digest, p.applied])).toEqual([
      [OFFERED_DIGEST, false],
    ]);
  });

  it("uninstalling the plugin drops the approvals given ahead", async () => {
    await installedAndOffered();
    const r = await preapprove(owner);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const proposed = await okValue<{ proposalId: string }>(SYSTEM, "plugins.propose_uninstall", {
      slug: SLUG,
      reason: "test teardown",
    });
    await okValue(SYSTEM, "plugins.execute_proposal", { proposalId: proposed.proposalId });
    expect(await preapprovals()).toEqual([]);
  });
});

describe("#1894 — automatic installs wait for the approval and say why", () => {
  const FACTS = {
    security: false,
    advisories: [],
    contractMigrations: false,
    infraChange: false,
    withdrawn: [],
  };

  /**
   * One tick as the scheduler runs it: it reads the offered release's
   * plugins from the same manifest the release check stored (#1910).
   */
  async function tick() {
    await admin((tx) => tx`UPDATE platform_update_scheduler SET last_run_at = NULL WHERE id = 1`);
    const [cache] = (await admin(
      (tx) => tx`SELECT latest_plugins FROM release_check_cache WHERE id = 1`,
    )) as unknown as { latest_plugins: ReleasePlugin[] | null }[];
    const plugins = cache?.latest_plugins ? cache.latest_plugins.map(candidatePluginEntry) : null;
    return okValue<{
      ran: boolean;
      action: string | null;
      reason: string | null;
      requestId: string | null;
      restartRequestId: string | null;
    }>(SYSTEM, "platform_updates.scheduler_tick", {
      holder: `${P}-instance`,
      intervalSeconds: 900,
      candidates: [{ version: NEXT, facts: FACTS, plugins }],
      upgraderAvailable: true,
      upgraderProblem: null,
      convergeAvailable: true,
    });
  }

  it("waits, emails that the release is available, and installs once approved", async () => {
    await installedAndOffered();
    await admin(
      (tx) => tx`UPDATE platform_update_policy SET mode = 'auto', auto_patch = true WHERE id = 1`,
    );
    const waiting = await tick();
    expect(waiting.action).toBe("wait");
    expect(waiting.reason).toContain(`changes what the plugin ${SLUG} may do`);
    expect(waiting.reason).toContain("Settings → Updates");
    const mails = (await admin(
      (tx) => tx`SELECT kind, dedupe_key FROM platform_update_notifications`,
    )) as unknown as { kind: string; dedupe_key: string }[];
    expect(mails).toEqual([{ kind: "available", dedupe_key: `available:${NEXT}` }]);
    expect(
      (await admin((tx) => tx`SELECT id FROM platform_update_requests`)) as unknown[],
    ).toHaveLength(0);

    const r = await preapprove(owner);
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((await tick()).action).toBe("install");
  });

  it("refuses an automatic install queued before a plugin change waited for the Owner", async () => {
    await installedAndOffered();
    await admin(
      (tx) => tx`UPDATE platform_update_policy SET mode = 'auto', auto_patch = true WHERE id = 1`,
    );
    // Queued while nothing waited (the Owner activated the plugin since,
    // say), and not claimed by the upgrader yet.
    await admin(
      (tx) => tx`INSERT INTO platform_update_requests
                   (target_version, from_version, trigger, auto_basis, route)
                 VALUES (${NEXT}, ${CAELO_VERSION}, 'auto', 'patch', 'app_roll')`,
    );
    const after = await tick();
    expect(after.action).toBe("notify");
    expect(after.reason).toContain("was already tried (refused)");
    const [request] = (await admin(
      (tx) => tx`SELECT status, status_reason, refusal_codes FROM platform_update_requests`,
    )) as unknown as { status: string; status_reason: string; refusal_codes: string[] }[];
    expect(request?.status).toBe("refused");
    expect(request?.refusal_codes).toEqual(["plugin-approval"]);
    expect(request?.status_reason).toContain(`changes the plugin ${SLUG}`);
    expect(request?.status_reason).toContain("would stop on the live site");
    // The Owner hears why (the "failed" email of an ended automatic attempt).
    const mails = (await admin(
      (tx) => tx`SELECT kind FROM platform_update_notifications`,
    )) as unknown as { kind: string }[];
    expect(mails.map((m) => m.kind)).toEqual(["failed"]);
    // Nothing is restarted for the upgrader to claim.
    const restart = await tick();
    expect(restart.ran).toBe(true);
    expect(restart.requestId).toBeNull();
    expect(restart.restartRequestId).toBeNull();
  });

  it("waits while the release's plugins are not read yet (a cache from before the release check read them)", async () => {
    await installedAndOffered();
    await offer(NEXT, null);
    await admin(
      (tx) => tx`UPDATE platform_update_policy SET mode = 'auto', auto_patch = true WHERE id = 1`,
    );
    const waiting = await tick();
    expect(waiting.action).toBe("wait");
    expect(waiting.reason).toContain("once Caelo has read which of the site's plugins it changes");
    expect(
      (await admin((tx) => tx`SELECT id FROM platform_update_requests`)) as unknown[],
    ).toHaveLength(0);
  });
});
