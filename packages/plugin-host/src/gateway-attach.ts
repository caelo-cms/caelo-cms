// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-host/gateway-attach — the API gateway's dispatch-only
 * plugin host (issue #613).
 *
 * The admin owns the plugin registry: it records discovered plugins, an
 * Owner activates them, and it provisions their schemas, registers their
 * tools/skills and runs their workers (loader.ts `bootstrap`). The gateway
 * used to run that same bootstrap, which is why it needed admin_role: every
 * boot upserted `plugins`/`actors`/`skills` rows, ran schema DDL and
 * `onActivate`, and scheduled a second copy of every worker.
 *
 * The gateway only MIRRORS the registry, read-only. Since #635 it has no
 * cms_admin login at all: it reads the registry the admin PUBLISHES into
 * cms_public (published-state.ts), never the authoring database:
 *
 *   - At boot it verifies every plugin it can run — disk plugins against
 *     the trust root, exactly as the admin does (`verifyDiskPlugin`) — but
 *     registers nothing.
 *   - {@link syncDispatchPlugins} reads the registry (one query, at most
 *     every {@link SYNC_TTL_MS}) and attaches each plugin the admin marks
 *     `active` under the admin's plugin id and actor, and detaches any that
 *     is no longer active. So an Owner's activation or disable reaches the
 *     gateway within seconds, without a gateway restart, and a gateway
 *     that booted before migrations (a fresh install) picks plugins up as
 *     soon as the registry exists.
 *
 * Nothing here reads or writes cms_admin; attached plugins answer visitor calls only
 * (dispatch.ts enforces `publicOperations`).
 *
 * #1340 (epic #763 E2-B) — and no plugin code runs here: a plugin is
 * attached as its manifest (manifest-definition.ts), the signed one in the
 * image for a release-signed plugin and the approved, published one for an
 * installed plugin. Its definition has no code operation; visitor calls
 * run their declarations with core code. The image carries no dist, no
 * Deno and no plugin validator.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { externalArtifactDigest, releaseManifestDigest } from "@caelo-cms/plugin-sandbox/artifact";
import {
  manifestFromDefinition,
  type PluginContext,
  type PluginContextTier1,
  type PluginDefinition,
  type PluginManifest,
  pluginManifest,
} from "@caelo-cms/plugin-sdk";
import { makePluginContext } from "./capabilities.js";
import {
  type LoadedPlugin,
  loadedPlugins,
  type PluginHostInfra,
  setContextFactory,
  setHostInfra,
  setHostSystemActorId,
} from "./dispatch.js";
import { readExternalApproval } from "./external-authorization.js";
import {
  declarativeDefinition,
  resolveTrustRoot,
  unapprovedCapabilities,
  verifyDiskManifest,
} from "./manifest-definition.js";
import {
  ProjectionNotPublishedError,
  readPublishedArtifact,
  readPublishedRegistry,
  setUnpublishedRegistry,
} from "./published-state.js";
import { withoutRemovedDeclarations } from "./removed-declarations.js";

/** How stale the gateway's view of the registry may get. Matches the gateway's settings TTL. */
export const SYNC_TTL_MS = 5_000;

export interface DispatchOnlyBootstrapOpts {
  /** The gateway's infra: a public-only adapter (no cms_admin pool, #635). */
  readonly infra: PluginHostInfra;
  /** Absolute path to `packages/plugins`. */
  readonly pluginsRoot: string;
  readonly systemActorId: string;
  /** Trust root override (same precedence as the admin host's bootstrap). */
  readonly publicKeyHex?: string;
  /**
   * Tests: plugins given as definitions; the gateway still attaches only
   * their manifests (`manifestFromDefinition`), never their code.
   */
  readonly testPlugins?: ReadonlyArray<{
    readonly definition: PluginDefinition<PluginContext> | PluginDefinition<PluginContextTier1>;
  }>;
}

/** What a dispatch-only bootstrap reports. */
export interface DispatchOnlyLoadReport {
  readonly loaded: ReadonlyArray<{ slug: string; version: string; tier: number }>;
  readonly inactive: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{ slug: string; reason: string }>;
}

/** A release-signed plugin's manifest this gateway verified, with its digest (#1332). */
interface VerifiedRelease {
  readonly manifest: PluginManifest;
  readonly manifestDigest: string;
}

function verifiedRelease(manifest: PluginManifest): VerifiedRelease {
  return { manifest, manifestDigest: releaseManifestDigest(manifest) };
}

/**
 * Why the Owner's approval does not cover the release this gateway would
 * run, or null when it does: a capability it asks for beyond the approved
 * set (#1267), or a manifest other than the approved one (#1332). The
 * registry carries the Owner's current approval, not the one frozen with
 * the last Stage (#1587): that one names the release this image replaced.
 *
 * #1894 — a manifest whose digest the Owner approved besides the current
 * approval runs as it is: a release pre-approved on Settings → Updates
 * before the admin has loaded it, or the release a pre-approval replaced
 * while the update still rolls this gateway. The digest covers the whole
 * manifest, its requested capabilities included, so there is no separate
 * capability check for it.
 */
function releaseApprovalProblem(
  row: Pick<
    RegistryRow,
    "approved_capabilities" | "approved_manifest_digest" | "preapproved_manifest_digests"
  >,
  release: VerifiedRelease | undefined,
): string | null {
  if (!release) return null;
  if (
    row.approved_manifest_digest !== release.manifestDigest &&
    row.preapproved_manifest_digests.includes(release.manifestDigest)
  ) {
    return null;
  }
  const unapproved = unapprovedCapabilities(
    release.manifest.requestedCapabilities ?? [],
    row.approved_capabilities,
  );
  if (unapproved.length > 0) {
    return `it waits for the Owner to approve ${unapproved.join(", ")} at /settings/plugins`;
  }
  if (row.approved_manifest_digest !== release.manifestDigest) {
    return "its release changes what it declares and waits for the Owner's approval at /settings/plugins";
  }
  return null;
}

interface RegistryRow {
  readonly id: string;
  readonly slug: string;
  readonly tier: number;
  readonly status: string;
  readonly version: string;
  readonly actor_id: string | null;
  readonly approved_capabilities: readonly string[] | null;
  readonly approved_manifest_digest: string | null;
  readonly preapproved_manifest_digests: readonly string[];
}

let state: {
  readonly opts: DispatchOnlyBootstrapOpts;
  /** Release-signed definitions this gateway verified, by slug. */
  readonly verified: Map<string, VerifiedRelease>;
  syncedAt: number;
  inFlight: Promise<void> | null;
  lastError: string | null;
  /**
   * Bumped by {@link markDispatchRegistryStale}. A sync that started under
   * an older generation read a registry the admin has since republished, so
   * it does not count as current (syncedAt stays 0).
   */
  generation: number;
  /**
   * Active plugins the last sync could not attach (a missing actor row, an
   * artifact or approval read that failed). While any exist, whether the
   * gateway serves visitors is not known ({@link servesVisitorOperations}).
   */
  unattached: number;
} | null = null;

/**
 * Verify every plugin this gateway can run and attach the ones the admin
 * marks active. A registry that cannot be read yet (the database is still
 * being migrated, the role has no password yet) is not fatal: the report
 * says so and the next {@link syncDispatchPlugins} retries.
 */
export async function bootstrapDispatchOnly(
  opts: DispatchOnlyBootstrapOpts,
): Promise<DispatchOnlyLoadReport> {
  setHostInfra(opts.infra);
  setHostSystemActorId(opts.systemActorId);
  setContextFactory(makePluginContext);
  loadedPlugins.reset();

  const verified = new Map<string, VerifiedRelease>();
  const failed: Array<{ slug: string; reason: string }> = [];
  if (opts.testPlugins) {
    for (const tp of opts.testPlugins) {
      try {
        verified.set(tp.definition.slug, verifiedRelease(manifestFromDefinition(tp.definition)));
      } catch (e) {
        failed.push({ slug: tp.definition.slug, reason: (e as Error).message });
      }
    }
  } else {
    const publicKeyHex = resolveTrustRoot(opts);
    for (const disk of diskPlugins(opts.pluginsRoot, failed)) {
      try {
        const manifest = await verifyDiskManifest({ ...disk, publicKeyHex });
        verified.set(manifest.slug, verifiedRelease(manifest));
      } catch (e) {
        failed.push({ slug: disk.slug, reason: (e as Error).message });
      }
    }
  }

  state = {
    opts,
    verified,
    syncedAt: 0,
    inFlight: null,
    lastError: null,
    generation: 0,
    unattached: 0,
  };
  await syncDispatchPlugins({ force: true });
  if (state.lastError) failed.push({ slug: "<registry>", reason: state.lastError });
  return {
    loaded: loadedPlugins.all().map((p) => ({ slug: p.slug, version: p.version, tier: p.tier })),
    inactive: [],
    failed,
  };
}

/** The `packages/plugins/<slug>` directories that carry a manifest. */
function diskPlugins(
  pluginsRoot: string,
  failed: Array<{ slug: string; reason: string }>,
): Array<{ slug: string; pluginDir: string; rawManifest: unknown }> {
  let entries: string[];
  try {
    entries = readdirSync(pluginsRoot);
  } catch (e) {
    failed.push({ slug: "<root>", reason: (e as Error).message });
    return [];
  }
  const out: Array<{ slug: string; pluginDir: string; rawManifest: unknown }> = [];
  for (const entry of entries) {
    const pluginDir = resolvePath(pluginsRoot, entry);
    const manifestPath = resolvePath(pluginDir, "manifest.json");
    try {
      if (!statSync(pluginDir).isDirectory() || !existsSync(manifestPath)) continue;
    } catch {
      continue;
    }
    try {
      const rawManifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
      const slug = (rawManifest as { slug?: unknown }).slug;
      out.push({ slug: typeof slug === "string" ? slug : entry, pluginDir, rawManifest });
    } catch (e) {
      failed.push({ slug: entry, reason: `manifest JSON parse: ${(e as Error).message}` });
    }
  }
  return out;
}

/**
 * Bring the attached plugins in line with the admin's registry. Cheap when
 * the last sync is younger than {@link SYNC_TTL_MS}; concurrent callers share
 * one read. A failed read keeps the current attachments (a database blip
 * must not take every plugin endpoint down) and is retried next time.
 */
export async function syncDispatchPlugins(opts: { force?: boolean } = {}): Promise<void> {
  const s = state;
  if (!s) return;
  if (s.inFlight) return s.inFlight;
  if (!opts.force && s.syncedAt > 0 && Date.now() - s.syncedAt < SYNC_TTL_MS) return;
  const startedUnder = s.generation;
  s.inFlight = (async () => {
    try {
      s.unattached = await reconcile(s.opts, s.verified, await readRegistry(s.opts));
      s.lastError = null;
      setUnpublishedRegistry(null);
    } catch (e) {
      // #635 — "the admin has not published the registry" is not a blip:
      // until it is, every plugin request answers 503 ProjectionNotPublished.
      if (e instanceof ProjectionNotPublishedError) setUnpublishedRegistry(e);
      s.lastError = (e as Error).message;
      console.error(`[plugin-host] gateway registry sync failed: ${s.lastError}`);
    } finally {
      s.syncedAt = s.generation === startedUnder ? Date.now() : 0;
      s.inFlight = null;
    }
  })();
  return s.inFlight;
}

/**
 * The admin republished the registry (its NOTIFY reached the gateway,
 * api-gateway published-changes.ts): the next {@link syncDispatchPlugins}
 * reads it again, whatever the TTL says, and a sync already in flight no
 * longer counts as current.
 */
export function markDispatchRegistryStale(): void {
  if (!state) return;
  state.generation += 1;
  state.syncedAt = 0;
}

/**
 * Epic #763 E14 a — whether an attached plugin serves at least one
 * operation to visitors (`publicOperations`), from the last sync that is
 * still current. null when that is not known: the host is not
 * bootstrapped, the last read failed (a database blip, an unpublished
 * registry), an active plugin could not be attached (it may serve
 * visitors once the next sync attaches it) or the registry changed since.
 * The gateway answers its fixed 404 only on `false`, never on a guess, so
 * an unknown state keeps the TTL retry of the full pipeline.
 */
export function servesVisitorOperations(): boolean | null {
  const s = state;
  if (!s || s.syncedAt === 0 || s.lastError !== null || s.inFlight || s.unattached > 0) {
    return null;
  }
  // #1649 — a declared collection operation (search, suggest, read) is a
  // visitor operation too, though no plugin code answers it; so (#1654) is
  // a declared conversation.
  return loadedPlugins
    .all()
    .some(
      (p) =>
        (p.definition.publicOperations ?? []).length > 0 ||
        (p.definition.collectionOperations ?? []).length > 0 ||
        (p.definition.aiChatOperations ?? []).length > 0,
    );
}

async function readRegistry(opts: DispatchOnlyBootstrapOpts): Promise<RegistryRow[]> {
  // #635 — the registry the admin PUBLISHED into cms_public; the gateway
  // has no cms_admin login.
  return readPublishedRegistry(opts.infra, opts.systemActorId);
}

/** Attach the active rows; returns how many could not be attached because of an error. */
async function reconcile(
  opts: DispatchOnlyBootstrapOpts,
  verified: ReadonlyMap<string, VerifiedRelease>,
  rows: readonly RegistryRow[],
): Promise<number> {
  let unattached = 0;
  const active = new Map(rows.map((r) => [r.slug, r]));
  for (const p of loadedPlugins.all()) {
    const row = active.get(p.slug);
    // A runtime-authored plugin's version names the reviewed artifact, so
    // a new one is re-attached from its new source. A release-signed one
    // runs the definition shipped in this image whatever version the
    // admin's image registered — during an upgrade the admin rolls first,
    // and detaching would take its endpoints down until the gateway rolls.
    const stale =
      !row ||
      row.id !== p.pluginId ||
      (p.tier === 2 && row.version !== p.version) ||
      // #1267 / #1332 — an approval withdrawn, narrowed or not given for
      // this release's manifest detaches it.
      (p.tier === 1 && releaseApprovalProblem(row, verified.get(p.slug)) !== null);
    if (stale) loadedPlugins.unload(p.slug);
  }
  for (const row of rows) {
    if (loadedPlugins.bySlug(row.slug)) continue;
    if (!row.actor_id) {
      console.error(`[plugin-host] ${row.slug} is active but has no actor row; not attached`);
      unattached++;
      continue;
    }
    try {
      const plugin =
        row.tier === 1
          ? attachReleaseSigned(row, verified.get(row.slug))
          : await attachRuntimeAuthored(opts, row);
      if (plugin) loadedPlugins.set(plugin);
    } catch (e) {
      console.error(`[plugin-host] ${row.slug} not attached: ${(e as Error).message}`);
      unattached++;
    }
  }
  return unattached;
}

/**
 * A release-signed plugin runs from the definition THIS gateway verified;
 * the registry only says whether it runs, under which id and actor, and
 * which capabilities the Owner approved for it.
 */
function attachReleaseSigned(
  row: RegistryRow,
  release: VerifiedRelease | undefined,
): LoadedPlugin | null {
  if (!release) return null; // active in the admin, not shipped in this image
  const definition = declarativeDefinition(release.manifest);
  // #1267 / #1332 — the admin host's gate (loader.ts), applied to the
  // release this gateway runs: a plugin waiting for the Owner's approval
  // runs no visitor-facing operation either.
  const problem = releaseApprovalProblem(row, release);
  if (problem) {
    console.warn(`[plugin-host] ${row.slug} is not attached: ${problem}`);
    return null;
  }
  return {
    pluginId: row.id,
    slug: row.slug,
    version: definition.version,
    tier: 1,
    provenance: "release-signed",
    definition,
    pluginActorId: row.actor_id as string,
  };
}

/** A runtime-authored plugin runs its Owner-approved source from the registry. */
async function attachRuntimeAuthored(
  opts: DispatchOnlyBootstrapOpts,
  row: RegistryRow,
): Promise<LoadedPlugin> {
  const artifact = await readPublishedArtifact(opts.infra, opts.systemActorId, row.id);
  const source = artifact?.source_code;
  if (!source) throw new Error("ExternalPluginSourceMissing");
  const approval = await readExternalApproval({
    pluginId: row.id,
    manifest: artifact?.manifest_json,
    infra: opts.infra,
    systemActorId: opts.systemActorId,
  });
  // The approved artifact is the manifest and its source: the source is
  // hashed to prove the manifest is the approved one, never run here.
  if (externalArtifactDigest(artifact?.manifest_json, source) !== approval.artifactDigest) {
    throw new Error("ExternalPluginArtifactMismatch");
  }
  // #1845 — a release that still declares a field #1843 removed runs
  // without it: its visitor operations keep answering (removed-declarations.ts).
  const manifest = pluginManifest.parse(withoutRemovedDeclarations(artifact?.manifest_json));
  if (manifest.tier !== 2) throw new Error("ExternalPluginRejected: not a tier-2 manifest");
  const definition = declarativeDefinition(manifest);
  if (definition.slug !== row.slug || definition.version !== row.version) {
    throw new Error("ExternalPluginIdentityMismatch");
  }
  return {
    pluginId: row.id,
    slug: row.slug,
    version: row.version,
    tier: 2,
    provenance: "runtime-authored",
    pluginActorId: row.actor_id as string,
    externalApproval: approval,
    definition,
  };
}

/** Test-only: forget the dispatch-only host's state. */
export function resetDispatchOnlyHost(): void {
  state = null;
  loadedPlugins.reset();
}
