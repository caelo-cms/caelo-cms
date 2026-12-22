// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — approving a release's shipped-plugin changes BEFORE installing it.
 *
 * An update that changes a shipped plugin's manifest stops that plugin in
 * the admin and the gateways until the Owner approves the new release
 * (#1332). The signed release manifest carries every shipped plugin's
 * manifest (`ReleaseManifestSchema.plugins`), the release check stores the
 * newest release's entries (`release_check_cache.latest_plugins`), and
 * Settings → Updates shows, per plugin the release changes, the same
 * dialog as a stopped release (#1420): the permissions it asks for and what
 * it declares differently. The Owner's Approve records a pre-approval for
 * (slug, version, manifest digest); the plugin host applies it when it
 * loads a release with exactly that digest (plugin-host
 * release-preapproval.ts), and the gateways accept it through the published
 * registry. The plugin runs right after the update.
 *
 *   plugins.offered_release_changes   read: the offered release's plugin
 *                                     changes and which are approved
 *   plugins.preapprove_releases       the Owner's Approve (human-only)
 *
 * The admin reads release manifests without checking their signature (its
 * image ships no cosign; the upgrader job verifies before it installs). So
 * the digest an approval binds to is never taken from the manifest's own
 * `manifestDigest` field: it is recomputed from the manifest text the
 * Owner is shown. Text altered on the way therefore approves a manifest no
 * signed image carries, and applies nothing. An entry whose text does not
 * match its own digest is shown as broken and cannot be approved.
 */

import { releaseEntryCost } from "@caelo-cms/plugin-host";
import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import { defineOperation, textArray } from "@caelo-cms/query-api";
import {
  type AutoUpdatePluginChanges,
  CAELO_VERSION,
  err,
  isNewerVersion,
  ok,
  PLUGIN_MANIFEST_DIGEST,
  type ReleasePlugin,
  ReleasePluginSchema,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { requiresApproverPermission } from "../_approver-permission.js";
import { unmetHostRequirement } from "./registry.js";
import {
  describeReleaseForApproval,
  PLUGIN_APPROVER_PERMISSIONS,
  releaseApproval,
} from "./release_approval.js";

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

/** Where an offered plugin change stands. */
export const OFFERED_PLUGIN_STATES = ["needs_approval", "approved", "broken"] as const;

const offeredPluginChange = releaseApproval.extend({
  /**
   * needs_approval: the plugin stops after the update until the Owner
   * approves; approved: the Owner pre-approved exactly this manifest;
   * broken: the release's entry does not match its own digest, so it cannot
   * be approved before the install.
   */
  state: z.enum(OFFERED_PLUGIN_STATES),
  /** Why a broken entry cannot be approved, and what to do; null otherwise. */
  problem: z.string().nullable(),
});
export type OfferedPluginChange = z.infer<typeof offeredPluginChange>;

/** What the offered release changes of the shipped plugins this install runs. */
export const offeredPluginChanges = z.object({
  /** The release Settings → Updates offers; null: nothing newer to install. */
  release: z.string().nullable(),
  /**
   * The release check has read the release's plugins from its manifest.
   * False: not yet (the cache predates it, or the manifest could not be
   * read). A release newer than one that runs this code always names its
   * plugins, so false never means "changes none".
   */
  listed: z.boolean(),
  /** Each active shipped plugin whose manifest the release changes. */
  plugins: z.array(offeredPluginChange),
});
export type OfferedPluginChanges = z.infer<typeof offeredPluginChanges>;

/** One offered change with the release entry it was read from (never leaves this module's ops). */
interface OfferedEntry {
  readonly change: OfferedPluginChange;
  readonly entry: ReleasePlugin;
}

interface Offered {
  readonly release: string | null;
  readonly listed: boolean;
  readonly entries: readonly OfferedEntry[];
}

const latestPluginsSchema = z.array(ReleasePluginSchema);

const BROKEN_ENTRY =
  "The release's description of this plugin does not match the digest it names, so it cannot be approved before the update. Install the update and approve the plugin afterwards (Settings → Plugins), or wait for a corrected release.";

/**
 * Whether an entry describes its manifest consistently: the digest it
 * names is the digest of its manifest, and so is the version.
 */
function brokenEntry(entry: ReleasePlugin, digest: string): boolean {
  return (
    digest !== entry.manifestDigest ||
    entry.manifest.version !== entry.version ||
    entry.manifest.slug !== entry.slug
  );
}

/**
 * #1910 — one shipped plugin of a release the auto-update scheduler weighs,
 * reduced to what the decision needs: the digest recomputed from the
 * manifest text (never the entry's own field) and whether the entry is
 * consistent. Computed outside the transaction from the manifest the
 * scheduler read (`candidatePluginEntry`).
 */
export const candidatePluginEntrySchema = z
  .object({
    slug: z.string().min(1).max(55),
    digest: z.string().regex(PLUGIN_MANIFEST_DIGEST),
    broken: z.boolean(),
  })
  .strict();
export type CandidatePluginEntry = z.infer<typeof candidatePluginEntrySchema>;

/** Reduce a release manifest's plugin entry to a {@link CandidatePluginEntry}. */
export function candidatePluginEntry(entry: ReleasePlugin): CandidatePluginEntry {
  const digest = releaseManifestDigest(entry.manifest);
  return { slug: entry.slug, digest, broken: brokenEntry(entry, digest) };
}

/**
 * #1910 — what one release changes of the shipped plugins this install
 * runs, as the scheduler weighs it: the same rules as the offered release
 * (an inactive plugin stops nothing, an unchanged manifest needs nothing,
 * a pre-approved digest is approved). `entries` null: the release's
 * manifest names no plugins, so its changes are not known.
 */
export async function pluginChangesForCandidate(
  tx: Tx,
  entries: readonly CandidatePluginEntry[] | null,
): Promise<AutoUpdatePluginChanges> {
  if (entries === null) return { known: false, awaitingApproval: [], unapprovable: [] };
  const slugs = entries.map((e) => e.slug);
  if (slugs.length === 0) return { known: true, awaitingApproval: [], unapprovable: [] };
  const approved = new Map(
    (
      (await tx.execute(sql`
        SELECT slug, approved_manifest_digest FROM plugins
         WHERE tier = 1 AND status = 'active' AND slug = ANY(${textArray(slugs)})
      `)) as unknown as { slug: string; approved_manifest_digest: string | null }[]
    ).map((r) => [r.slug, r.approved_manifest_digest]),
  );
  const preapproved = new Set(
    (
      (await tx.execute(sql`
        SELECT slug, manifest_digest FROM plugin_release_preapprovals
         WHERE slug = ANY(${textArray(slugs)})
      `)) as unknown as { slug: string; manifest_digest: string }[]
    ).map((r) => `${r.slug}\n${r.manifest_digest}`),
  );
  const awaitingApproval: string[] = [];
  const unapprovable: string[] = [];
  for (const e of [...entries].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (!approved.has(e.slug) || approved.get(e.slug) === e.digest) continue;
    if (e.broken) unapprovable.push(e.slug);
    else if (!preapproved.has(`${e.slug}\n${e.digest}`)) awaitingApproval.push(e.slug);
  }
  return { known: true, awaitingApproval, unapprovable };
}

async function readOffered(tx: Tx): Promise<Offered> {
  const cache = (
    (await tx.execute(sql`
      SELECT latest_version, latest_plugins FROM release_check_cache WHERE id = 1
    `)) as unknown as { latest_version: string | null; latest_plugins: unknown }[]
  )[0];
  if (!cache) {
    throw new Error(
      "release_check_cache has no row (id = 1); migration 0053 seeds it — re-run the database migrations.",
    );
  }
  const release = cache.latest_version;
  if (release === null || !isNewerVersion(release, CAELO_VERSION)) {
    return { release: null, listed: false, entries: [] };
  }
  if (cache.latest_plugins === null) return { release, listed: false, entries: [] };
  // Written by the release check from the manifest; a row that does not
  // parse is a bug or a broken migration, never "no plugins".
  const parsed = latestPluginsSchema.safeParse(cache.latest_plugins);
  if (!parsed.success) {
    throw new Error(
      `release_check_cache.latest_plugins does not parse (${parsed.error.issues[0]?.message ?? "invalid"}); "Check now" on Settings → Updates rewrites it.`,
    );
  }
  const releaseEntries = parsed.data;
  const slugs = releaseEntries.map((e) => e.slug);
  if (slugs.length === 0) return { release, listed: true, entries: [] };
  const rows = (await tx.execute(sql`
    SELECT slug, approved_capabilities, approved_manifest_digest, approved_manifest_json
      FROM plugins
     WHERE tier = 1 AND status = 'active' AND slug = ANY(${textArray(slugs)})
  `)) as unknown as {
    slug: string;
    approved_capabilities: string[] | null;
    approved_manifest_digest: string | null;
    approved_manifest_json: unknown;
  }[];
  const preapproved = new Set(
    (
      (await tx.execute(sql`
        SELECT slug, manifest_digest FROM plugin_release_preapprovals
         WHERE slug = ANY(${textArray(slugs)})
      `)) as unknown as { slug: string; manifest_digest: string }[]
    ).map((r) => `${r.slug}\n${r.manifest_digest}`),
  );
  const installed = new Map(rows.map((r) => [r.slug, r]));
  const entries = releaseEntries.flatMap((entry): OfferedEntry[] => {
    const row = installed.get(entry.slug);
    // Not running here: the update stops nothing (activating it later is
    // the Owner's decision on the manifest it then has).
    if (!row) return [];
    const digest = releaseManifestDigest(entry.manifest);
    if (digest === row.approved_manifest_digest) return [];
    const broken = brokenEntry(entry, digest);
    const change: OfferedPluginChange = {
      ...describeReleaseForApproval({
        slug: entry.slug,
        version: entry.version,
        manifest: entry.manifest,
        manifestDigest: digest,
        approvedCapabilities: row.approved_capabilities,
        approvedManifest: row.approved_manifest_json,
        // The measurement the signed release names for it (#1845): the
        // release is not on this install yet, nothing of it runs to tell.
        costPerPage: releaseEntryCost(entry),
      }),
      state: broken
        ? "broken"
        : preapproved.has(`${entry.slug}\n${digest}`)
          ? "approved"
          : "needs_approval",
      problem: broken ? BROKEN_ENTRY : null,
    };
    return [{ change, entry }];
  });
  entries.sort((a, b) => a.change.slug.localeCompare(b.change.slug));
  return { release, listed: true, entries };
}

/**
 * The offered release's changes to the shipped plugins this install runs,
 * with what is approved. Settings → Updates and the AI (`get_caelo_update`)
 * read this; the auto-update scheduler weighs every release it may install
 * with {@link pluginChangesForCandidate} under the same rules.
 */
export async function readOfferedPluginChanges(tx: Tx): Promise<OfferedPluginChanges> {
  const offered = await readOffered(tx);
  return {
    release: offered.release,
    listed: offered.listed,
    plugins: offered.entries.map((e) => e.change),
  };
}

export const offeredReleaseChangesOp = defineOperation({
  name: "plugins.offered_release_changes",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: offeredPluginChanges,
  handler: async (_ctx, _input, tx) => ok(await readOfferedPluginChanges(tx)),
});

const PREAPPROVE = "plugins.preapprove_releases";

const preapproveInput = z
  .object({
    /** The release the Owner was shown; a newer one found since is refused. */
    releaseVersion: z.string().min(1).max(64),
    plugins: z
      .array(
        z
          .object({
            slug: z.string().min(1).max(55),
            /** The digest of the manifest the Owner was shown. */
            manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

const fail = (message: string) =>
  err({ kind: "HandlerError" as const, operation: PREAPPROVE, message });

export const preapproveReleasesOp = requiresApproverPermission(
  PLUGIN_APPROVER_PERMISSIONS,
  defineOperation({
    name: "plugins.preapprove_releases",
    readScope: "request",
    // Why human-only: approving a plugin's manifest is an Owner grant
    // (CLAUDE.md §2, one plugin model), and installing a release is
    // human-only (§11.A). The AI informs (`get_caelo_update`); it has no
    // propose path for this, and the system never approves on its own.
    actorScope: ["human"],
    database: "cms_admin",
    input: preapproveInput,
    output: z.object({
      releaseVersion: z.string(),
      approved: z.array(
        z.object({ slug: z.string(), version: z.string(), manifestDigest: z.string() }),
      ),
    }),
    handler: async (ctx, input, tx) => {
      const offered = await readOffered(tx);
      if (offered.release === null) {
        return fail("No newer Caelo release is offered, so there is nothing to approve ahead.");
      }
      if (offered.release !== input.releaseVersion) {
        return fail(
          `Caelo found v${offered.release} since you looked at v${input.releaseVersion}: review its plugin changes on Settings → Updates and approve them again.`,
        );
      }
      const bySlug = new Map(offered.entries.map((e) => [e.change.slug, e]));
      // Every plugin is checked before anything is written: an error Result
      // commits the transaction, so a refusal half way must find nothing.
      const accepted: OfferedPluginChange[] = [];
      for (const want of input.plugins) {
        if (accepted.some((a) => a.slug === want.slug)) {
          return fail(`"${want.slug}" is named twice; approve each plugin once.`);
        }
        const offeredEntry = bySlug.get(want.slug);
        if (!offeredEntry) {
          return fail(
            `v${offered.release} does not change "${want.slug}" on this install (or it is not running here); there is nothing to approve for it.`,
          );
        }
        const { change, entry } = offeredEntry;
        if (change.manifestDigest !== want.manifestDigest) {
          return fail(
            `The release information for "${want.slug}" changed since you looked: review it on Settings → Updates again.`,
          );
        }
        if (change.state === "broken") return fail(`"${want.slug}": ${BROKEN_ENTRY}`);
        // #1334 — what approving a release refuses (approveRelease), refused
        // before the update: the plugin would run half broken after it.
        const unmet = await unmetHostRequirement(tx, want.slug, entry.manifest);
        if (unmet) return fail(unmet);
        accepted.push(change);
      }
      const approved: { slug: string; version: string; manifestDigest: string }[] = [];
      for (const change of accepted) {
        await tx.execute(sql`
          INSERT INTO plugin_release_preapprovals
            (slug, plugin_version, manifest_digest, source, release_version, approved_by)
          VALUES (${change.slug}, ${change.version}, ${change.manifestDigest}, 'owner',
                  ${offered.release}, ${ctx.actorId}::uuid)
          ON CONFLICT (slug, manifest_digest) DO UPDATE
            SET source = 'owner',
                plugin_version = EXCLUDED.plugin_version,
                release_version = EXCLUDED.release_version,
                approved_by = EXCLUDED.approved_by,
                approved_at = now(),
                applied_at = NULL
        `);
        await recordAudit(tx, {
          actorId: ctx.actorId,
          requestId: ctx.requestId,
          operation: PREAPPROVE,
          input: {
            releaseVersion: offered.release,
            slug: change.slug,
            manifestDigest: change.manifestDigest,
          },
          succeeded: true,
          resultSummary: `preapproved ${change.slug} ${change.version} for v${offered.release}`,
        });
        approved.push({
          slug: change.slug,
          version: change.version,
          manifestDigest: change.manifestDigest,
        });
      }
      return ok({ releaseVersion: offered.release, approved });
    },
  }),
);
