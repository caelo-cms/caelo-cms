// SPDX-License-Identifier: MPL-2.0

/**
 * The release manifest's shape and where it lives (epic #696) — shared by
 * the provisioning CLI / upgrader job, which verify its Sigstore signature
 * with cosign before trusting it (provisioning release-manifest.ts), and
 * the admin's auto-update scheduler, which only *reads* it to decide when
 * to queue an install (the admin image ships no cosign; the job verifies).
 *
 * The artifact is one OCI manifest with two layers — the JSON manifest and
 * its Sigstore bundle — pushed by `release.yml` on the release tag.
 * {@link fetchReleaseArtifact} fetches both blobs and checks each against
 * its content digest; it does NOT check the signature.
 */

import { z } from "zod";
import { isStableVersion, SEMVER_PATTERN } from "./version.js";

/** Release channels. Pre-release versions name theirs (`0.11.0-rc.1` → `rc`). */
export const RELEASE_CHANNELS = ["stable", "rc", "beta", "alpha"] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

/**
 * The services a release ships images for. Every release cut from now on
 * signs all of them (scripts/release-manifest.ts requires a digest each);
 * `mcp-auth-proxy` (#1328) is the one manifests of older releases lack —
 * see {@link OPTIONAL_RELEASE_IMAGES}.
 */
export const RELEASE_IMAGES = ["admin", "gateway", "ops", "mcp-auth-proxy"] as const;
export type ReleaseImage = (typeof RELEASE_IMAGES)[number];

/**
 * Images a signed manifest may lack because they were added after
 * releases that are still installable or rolled back to: the
 * MCP-Auth-Proxy got its own image in #1328, so every manifest signed
 * before it names none. Optional in the schema (manifestVersion stays 1;
 * readers older than the key strip it as an unknown key), required by the
 * release script for every new release.
 */
export const OPTIONAL_RELEASE_IMAGES: readonly ReleaseImage[] = ["mcp-auth-proxy"];

/** A `sha256:<64 hex>` image / blob digest. */
export const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

const GHSA_ID = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

const digest = z.string().regex(IMAGE_DIGEST, "expected sha256:<64 hex>");

/** The longest `ownerAction` a release may declare: one sentence. */
export const OWNER_ACTION_MAX_CHARS = 300;

/** A shipped plugin's manifest digest (plugin-sandbox `releaseManifestDigest`): 64 hex, no prefix. */
export const PLUGIN_MANIFEST_DIGEST = /^[0-9a-f]{64}$/;

/** At most this many shipped plugins in one release manifest (ten ship today). */
export const RELEASE_PLUGINS_MAX = 100;

/**
 * #1894 — one shipped plugin as the release carries it: its whole manifest
 * (the declarations the Owner approves, as the loader parses them from the
 * image) and the digest the plugin registry binds an approval to.
 *
 * `manifest` stays an open record here: an admin reads the manifests of a
 * NEWER release, whose plugins may declare fields this admin's plugin SDK
 * does not know. The digest is computed over the JSON as it stands
 * (key-order independent), never over a re-parse, so a reader recomputes it
 * without knowing every field — and must recompute it: the admin reads the
 * manifest without checking its signature (admin-core release-plugins.ts).
 */
export const ReleasePluginSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(55)
    .regex(/^[a-z][a-z0-9-]*$/),
  version: z.string().min(1).max(40),
  manifestDigest: z.string().regex(PLUGIN_MANIFEST_DIGEST, "expected 64 hex"),
  manifest: z.record(z.string(), z.unknown()),
  /**
   * #1843 (decision 5), #1845 — for a plugin with a content feed: what its
   * handlers read per page, as CI measured this release (the plugin's
   * `feed-cost.json`, plugin-host cost-measure/shipped.ts). An open
   * record: the admin checks it against the manifest when it shows it on
   * the approval card. Optional, so a reader without it and a release
   * without it read as before.
   */
  feedCost: z.record(z.string(), z.unknown()).optional(),
});
export type ReleasePlugin = z.infer<typeof ReleasePluginSchema>;

/** The longest reason a withdrawal may give: one or two sentences. */
export const WITHDRAWAL_REASON_MAX_CHARS = 300;

/** At most this many withdrawn releases in one manifest. */
export const RELEASE_WITHDRAWN_MAX = 200;

/** #1910 — one release withdrawn from automatic installs, and why. */
export const ReleaseWithdrawalSchema = z.object({
  version: z.string().regex(SEMVER_PATTERN, "expected a SemVer version without a leading v"),
  reason: z.string().min(1).max(WITHDRAWAL_REASON_MAX_CHARS),
});
export type ReleaseWithdrawal = z.infer<typeof ReleaseWithdrawalSchema>;

/** Zod schema of `release-manifest.json` (manifestVersion 1). */
export const ReleaseManifestSchema = z.object({
  manifestVersion: z.literal(1),
  version: z.string().regex(SEMVER_PATTERN, "expected a SemVer version without a leading v"),
  channel: z.enum(RELEASE_CHANNELS),
  digests: z.object({
    admin: digest,
    gateway: digest,
    ops: digest,
    /** Absent on releases before #1328 (see {@link OPTIONAL_RELEASE_IMAGES}). */
    "mcp-auth-proxy": digest.optional(),
  }),
  /**
   * #1025 — the linux/amd64 platform manifest inside each image index of
   * `digests`. The release images are OCI indexes (buildx adds an
   * attestation manifest even to a single-platform build), and Cloud Run
   * records the platform manifest it resolved — not the index a deploy
   * pinned — in a revision's `spec.containers[0].image` and
   * `status.imageDigest`. Signing this form too lets an upgrader tell
   * which release serves without a registry round trip. Absent on
   * releases from before the field: optional, so manifestVersion stays 1
   * and older readers ignore it; readers then list the index itself
   * (content-addressed, so it cannot be forged either).
   */
  platformDigests: z
    .object({
      admin: digest,
      gateway: digest,
      ops: digest,
      /** Absent on releases before #1328 (see {@link OPTIONAL_RELEASE_IMAGES}). */
      "mcp-auth-proxy": digest.optional(),
    })
    .optional(),
  /**
   * The oldest installed release whose update job takes a request for this
   * release at all: below it the job refuses before it hands over. Every
   * job's stage 1 reads this field, including the stage 1 of releases
   * that cannot know {@link directFromVersion}, so it stays as low as the
   * stepping-stone path reaches (provisioning release-contract.ts). Read
   * the direct floor with {@link releaseDirectFromVersion}.
   */
  minFromVersion: z.string().regex(SEMVER_PATTERN),
  /**
   * The oldest installed release this one can be applied to directly. An
   * install between `minFromVersion` and this passes through a stepping
   * stone first: this release's own update job (its stage 2) installs the
   * newest earlier release that applies directly to the install, then this
   * one (provisioning upgrader-assess.ts `assessUpgradePath`). Optional,
   * so manifestVersion stays 1: a manifest without it applies directly
   * from `minFromVersion`, which is what that field meant before.
   */
  directFromVersion: z.string().regex(SEMVER_PATTERN).optional(),
  infraContractVersion: z.number().int().positive(),
  /**
   * #1993 — what the release's roll applies to the services besides their
   * images (roll-config.ts `ROLL_CONFIG_VERSION`). An update job that
   * installs this release as a stepping stone judges by it whether its own
   * roll code configures the services the way this release's would.
   * Optional, so manifestVersion stays 1: a reader without it ignores it,
   * and for a release signed before it `rollConfigVersionOf` reads the
   * legacy record.
   */
  rollConfigVersion: z.number().int().positive().optional(),
  migrations: z.object({
    /** True when the release carries destructive (contract) migrations. */
    contract: z.boolean(),
    /**
     * Newest release up to and including this one that carried contract
     * migrations (null: none known). An install below it that jumps
     * straight here would run those destructive steps while its old image
     * still serves — so it is manual too, even when `contract` is false.
     */
    lastContractVersion: z.string().regex(SEMVER_PATTERN).nullable(),
    /** Newest cms_admin migration in the release, e.g. `0262_tool_approval_branch`. */
    head: z.string().min(1),
  }),
  /** Set only via the release-cut input, backed by published GitHub Security Advisories. */
  security: z.boolean(),
  advisories: z.array(z.string().regex(GHSA_ID, "expected a GHSA id")),
  /**
   * #868 — what the Owner has to do for this release's breaking change, in
   * one sentence (Settings → Updates shows it under "Before you update").
   * Set from the release-cut input; the release checks refuse a release
   * with a breaking commit without it. Absent on releases from before the
   * field and on releases without a breaking change: optional, so
   * manifestVersion stays 1 and older readers ignore it.
   */
  ownerAction: z.string().min(1).max(OWNER_ACTION_MAX_CHARS).optional(),
  /**
   * #1894 — every plugin the release ships, so the Owner can approve a
   * changed plugin manifest in Settings → Updates BEFORE installing and the
   * plugin runs right after the update. Optional, so manifestVersion stays
   * 1: releases before the field carry none, and a reader older than it
   * strips the key and installs as before (the changed plugin then waits
   * for the Owner's approval after the update, #1332). Bumping the version
   * would leave every older install unable to read the release that brings
   * pre-approval at all (docs/dev/release-manifest.md).
   */
  plugins: z.array(ReleasePluginSchema).max(RELEASE_PLUGINS_MAX).optional(),
  /**
   * #1910 — earlier releases that must not install automatically any more
   * (one turned out broken and a later release fixes it). Cumulative: every
   * release carries the whole list from `release-withdrawn.json`, and the
   * auto-update scheduler reads it from the newest release, so a withdrawal
   * reaches every install with the next release. Installing one by hand
   * stays possible. Optional, so manifestVersion stays 1 and older readers
   * strip the key.
   */
  withdrawn: z.array(ReleaseWithdrawalSchema).max(RELEASE_WITHDRAWN_MAX).optional(),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

/**
 * The oldest installed release `m` applies to directly: its
 * `directFromVersion`, or `minFromVersion` for a manifest signed before the
 * field existed (that field was the direct floor then).
 */
export function releaseDirectFromVersion(
  m: Pick<ReleaseManifest, "minFromVersion" | "directFromVersion">,
): string {
  return m.directFromVersion ?? m.minFromVersion;
}

/** Registry the manifests are read from — the public AR mirror Cloud Run pulls from. */
export const RELEASE_MANIFEST_REGISTRY = "europe-west1-docker.pkg.dev";
/** Repository path of the manifest artifact inside {@link RELEASE_MANIFEST_REGISTRY}. */
export const RELEASE_MANIFEST_REPOSITORY = "caelo-website/caelo-cms-images/release-manifest";

/** OCI artifact type + layer media types of the pushed manifest. */
export const RELEASE_MANIFEST_ARTIFACT_TYPE = "application/vnd.caelo.release-manifest.v1";
export const RELEASE_MANIFEST_MEDIA_TYPE = "application/vnd.caelo.release-manifest.v1+json";
export const SIGSTORE_BUNDLE_MEDIA_TYPE = "application/vnd.dev.sigstore.bundle.v0.3+json";

/** Why fetching the artifact failed. */
export type ReleaseArtifactErrorCode = "registry" | "artifact-shape" | "blob-digest";

/** Why {@link fetchReleaseArtifact} failed. */
export interface ReleaseArtifactError {
  readonly code: ReleaseArtifactErrorCode;
  readonly message: string;
  /**
   * Set on `registry` errors a retry may cure: the registry could not be
   * reached, timed out, rate-limited (429) or failed (5xx). Absent when the
   * registry answered that the manifest, tag or blob does not exist (404 and
   * other 4xx) — retrying that changes nothing, so callers that would
   * otherwise "try again later" must treat it as a verdict.
   */
  readonly transient?: true;
}

export type ReleaseArtifactResult =
  | { readonly ok: true; readonly manifestBytes: Uint8Array; readonly bundleBytes: Uint8Array }
  | { readonly ok: false; readonly error: ReleaseArtifactError };

/** Where and how {@link fetchReleaseArtifact} reaches the registry. */
export interface ReleaseArtifactDeps {
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Registry host + repository; default to the fixed public mirror. */
  readonly registry?: string;
  readonly repository?: string;
}

/** An OCI artifact manifest, as far as the release artifacts' readers need it. */
export const OciManifestSchema = z.object({
  artifactType: z.string().optional(),
  layers: z.array(z.object({ mediaType: z.string(), digest: z.string().regex(IMAGE_DIGEST) })),
});

/** The `sha256:<hex>` content digest a registry names a blob by. */
export async function sha256Digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const fail = (code: ReleaseArtifactErrorCode, message: string): ReleaseArtifactResult => ({
  ok: false,
  error: { code, message },
});

/** A `registry` failure a retry may cure (see {@link ReleaseArtifactError.transient}). */
const failTransient = (message: string): ReleaseArtifactResult => ({
  ok: false,
  error: { code: "registry", message, transient: true },
});

/** Whether an HTTP status says "try again" rather than "it does not exist". */
export function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/** A non-OK registry response as a failure, transient or not by its status. */
function failStatus(status: number, message: string): ReleaseArtifactResult {
  return isTransientStatus(status) ? failTransient(message) : fail("registry", message);
}

/**
 * Fetch the release manifest artifact of `version` and both its layers,
 * each checked against its content digest. Verifies NO signature: callers
 * that act on the manifest verify the bundle (provisioning
 * fetchVerifiedReleaseManifest); the admin's scheduler only plans with it.
 *
 * @param version - SemVer without a leading `v` (the caller validates it).
 */
export async function fetchReleaseArtifact(
  version: string,
  deps: ReleaseArtifactDeps,
): Promise<ReleaseArtifactResult> {
  const base = `https://${deps.registry ?? RELEASE_MANIFEST_REGISTRY}/v2/${deps.repository ?? RELEASE_MANIFEST_REPOSITORY}`;
  let artifact: z.infer<typeof OciManifestSchema>;
  try {
    const res = await deps.fetch(`${base}/manifests/${version}`, {
      headers: { Accept: "application/vnd.oci.image.manifest.v1+json" },
    });
    if (!res.ok) {
      if (isTransientStatus(res.status)) {
        return failTransient(
          `the registry at ${base} could not serve the release manifest of v${version} (HTTP ${res.status}); try again later.`,
        );
      }
      return fail(
        "registry",
        `no release manifest for v${version} at ${base} (HTTP ${res.status}). Releases before the signed manifest (epic #696) have none; otherwise check the version exists.`,
      );
    }
    const parsed = OciManifestSchema.safeParse(await res.json());
    if (!parsed.success) {
      return fail("artifact-shape", `not an OCI manifest: ${parsed.error.message}`);
    }
    artifact = parsed.data;
  } catch (e) {
    return failTransient(`registry unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (artifact.artifactType !== RELEASE_MANIFEST_ARTIFACT_TYPE) {
    return fail(
      "artifact-shape",
      `artifactType is ${artifact.artifactType ?? "(none)"}, expected ${RELEASE_MANIFEST_ARTIFACT_TYPE}`,
    );
  }
  const manifestLayers = artifact.layers.filter((l) => l.mediaType === RELEASE_MANIFEST_MEDIA_TYPE);
  const bundleLayers = artifact.layers.filter((l) => l.mediaType === SIGSTORE_BUNDLE_MEDIA_TYPE);
  const [manifestLayer] = manifestLayers;
  const [bundleLayer] = bundleLayers;
  if (manifestLayers.length !== 1 || bundleLayers.length !== 1 || !manifestLayer || !bundleLayer) {
    return fail(
      "artifact-shape",
      "the artifact must hold exactly one release-manifest layer and one Sigstore bundle layer",
    );
  }

  const blob = async (layerDigest: string): Promise<Uint8Array | ReleaseArtifactResult> => {
    const res = await deps.fetch(`${base}/blobs/${layerDigest}`);
    if (!res.ok) return failStatus(res.status, `blob ${layerDigest}: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const actual = await sha256Digest(bytes);
    if (actual !== layerDigest) {
      return fail(
        "blob-digest",
        `blob content does not match its digest (${layerDigest} expected, ${actual} served) — the registry or a proxy altered it`,
      );
    }
    return bytes;
  };
  try {
    const manifestBytes = await blob(manifestLayer.digest);
    if (!(manifestBytes instanceof Uint8Array)) return manifestBytes;
    const bundleBytes = await blob(bundleLayer.digest);
    if (!(bundleBytes instanceof Uint8Array)) return bundleBytes;
    return { ok: true, manifestBytes, bundleBytes };
  } catch (e) {
    return failTransient(`registry unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Pages of the tag list {@link fetchReleaseVersions} reads at most (100 tags each). */
const RELEASE_TAG_PAGES_MAX = 20;
const RELEASE_TAG_PAGE_SIZE = 100;

export type ReleaseVersionsResult =
  | { readonly ok: true; readonly versions: readonly string[] }
  | { readonly ok: false; readonly error: ReleaseArtifactError };

/**
 * The stable releases that have a manifest in the registry: the version
 * tags of the manifest repository (OCI distribution `tags/list`, paged by
 * its `Link` header). Release candidates and their `rc-` marker tags are
 * left out.
 *
 * Discovery only, like the tag a version names: a caller that acts on a
 * release fetches its manifest and verifies the signature. A registry that
 * hides a release can at most make the caller pick another signed one or
 * none; it cannot add one that verifies.
 */
export async function fetchReleaseVersions(
  deps: ReleaseArtifactDeps,
): Promise<ReleaseVersionsResult> {
  const host = deps.registry ?? RELEASE_MANIFEST_REGISTRY;
  const base = `https://${host}/v2/${deps.repository ?? RELEASE_MANIFEST_REPOSITORY}`;
  const versions = new Set<string>();
  let url: string | null = `${base}/tags/list?n=${RELEASE_TAG_PAGE_SIZE}`;
  for (let page = 0; url !== null; page++) {
    if (page === RELEASE_TAG_PAGES_MAX) {
      return {
        ok: false,
        error: {
          code: "registry",
          message: `the registry at ${base} lists more than ${RELEASE_TAG_PAGES_MAX * RELEASE_TAG_PAGE_SIZE} release tags; refusing to read further`,
        },
      };
    }
    let body: unknown;
    let link: string | null;
    try {
      const res = await deps.fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) {
        const message = `the registry at ${base} could not list the releases (HTTP ${res.status})`;
        return {
          ok: false,
          error: isTransientStatus(res.status)
            ? { code: "registry", message: `${message}; try again later.`, transient: true }
            : { code: "registry", message },
        };
      }
      body = await res.json();
      link = res.headers.get("link");
    } catch (e) {
      return {
        ok: false,
        error: {
          code: "registry",
          message: `registry unreachable: ${e instanceof Error ? e.message : String(e)}`,
          transient: true,
        },
      };
    }
    const tags = (body as { tags?: unknown } | null)?.tags;
    if (tags !== null && tags !== undefined && !Array.isArray(tags)) {
      return {
        ok: false,
        error: { code: "artifact-shape", message: "the registry's tag list is not a list" },
      };
    }
    for (const t of (tags ?? []) as unknown[]) {
      if (typeof t === "string" && isStableVersion(t)) versions.add(t);
    }
    // `<…/tags/list?n=100&last=…>; rel="next"`, relative to the registry host.
    // Followed only on the registry itself: the list is read from the fixed
    // mirror, never from wherever an answer points.
    const next = link ? /<([^>]+)>\s*;\s*rel="?next"?/.exec(link)?.[1] : undefined;
    const nextUrl = next ? new URL(next, `https://${host}`) : null;
    url = nextUrl && nextUrl.host === host ? nextUrl.toString() : null;
  }
  return { ok: true, versions: [...versions] };
}

/**
 * Parse manifest bytes against {@link ReleaseManifestSchema} and check they
 * describe `version`.
 *
 * @returns the manifest, or a plain-words problem
 */
export function parseReleaseManifest(
  bytes: Uint8Array,
  version: string,
):
  | { readonly ok: true; readonly manifest: ReleaseManifest }
  | { readonly ok: false; readonly code: "schema" | "version-mismatch"; readonly message: string } {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, code: "schema", message: "the manifest is not valid JSON" };
  }
  const parsed = ReleaseManifestSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      code: "schema",
      message: `the manifest does not match manifestVersion 1 — this Caelo may be too old to read it: ${parsed.error.message}`,
    };
  }
  if (parsed.data.version !== version) {
    return {
      ok: false,
      code: "version-mismatch",
      message: `asked for v${version} but the manifest describes v${parsed.data.version}`,
    };
  }
  return { ok: true, manifest: parsed.data };
}
