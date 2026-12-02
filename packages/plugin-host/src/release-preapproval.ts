// SPDX-License-Identifier: MPL-2.0

/**
 * #1894 — applying an approval the Owner gave on Settings → Updates BEFORE
 * installing the release that changes a shipped plugin's manifest.
 *
 * A release-signed plugin runs only while its manifest's digest is the one
 * the Owner approved (#1332). The signed release manifest carries every
 * shipped plugin's manifest, so the Owner can approve a changed one before
 * the update (`plugins.preapprove_releases`, a row in
 * `plugin_release_preapprovals`). When the plugin host then loads a release
 * whose manifest has exactly that digest, this makes the pre-approval the
 * plugin's approval, in the load's transaction, so the plugin runs right
 * after the update instead of waiting for a second click.
 *
 * Bound to the digest, never to a slug or version: a manifest the Owner did
 * not see (another build of the same version, a tampered image) has another
 * digest, matches no row and applies nothing; the plugin waits as before.
 *
 * The approval it replaces stays approved as a `replaced` row: the Owner
 * approved that manifest and never withdrew it, and an instance the update
 * has not rolled yet, or an install the update rolled back, still runs it
 * (gateway-attach.ts reads both through the published registry). Such a
 * row is ACCEPTED, never applied: a host on the release before runs it
 * without writing the plugin row back, so old and new instances running
 * side by side during a roll never take the approval from each other.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { recordAudit } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";

/** The audit operation name of an applied pre-approval. */
export const APPLY_PREAPPROVAL_OPERATION = "plugins.apply_release_preapproval";

/** What {@link applyReleasePreapproval} needs of the release being loaded. */
export interface PreapprovalLoad {
  readonly slug: string;
  /** `releaseManifestDigest` of the manifest the host verified and loads. */
  readonly manifestDigest: string;
  /** That manifest as JSON, recorded as the approved one (#1420). */
  readonly manifestJson: string;
  /** The capabilities it requests; the digest covers them. */
  readonly requestedCapabilities: readonly string[];
  /** The host's system actor, named in the audit row. */
  readonly systemActorId: string;
}

/**
 * What a load does with the Owner's approvals given besides the current one:
 *   - `applied`: a pre-approval of this manifest became the plugin's
 *     approval (written onto the plugin row);
 *   - `accepted`: this manifest was approved before and never withdrawn
 *     (the approval a pre-approval replaced): it runs, nothing is written.
 */
export type PreapprovalOutcome =
  | {
      readonly kind: "applied";
      readonly approvedCapabilities: string[];
      readonly approvedDigest: string;
    }
  | { readonly kind: "accepted" };

/**
 * Apply or accept the Owner's approval of this exact manifest given
 * besides the plugin's current approval. Returns null when there is none:
 * the manifest is approved already, the plugin is not a release-signed
 * one, or no approval names this digest (the plugin waits for the Owner).
 *
 * Runs in the load's transaction as the system actor; the plugin row is
 * locked first, so two instances loading the same release apply it once.
 */
export async function applyReleasePreapproval(
  tx: TransactionRunner,
  load: PreapprovalLoad,
): Promise<PreapprovalOutcome | null> {
  const plugin = (
    (await tx.execute(sql`
      SELECT id::text AS id, approved_manifest_digest,
             approved_manifest_json ->> 'version' AS approved_version
        FROM plugins
       WHERE slug = ${load.slug} AND tier = 1
       FOR UPDATE
    `)) as unknown as {
      id: string;
      approved_manifest_digest: string | null;
      approved_version: string | null;
    }[]
  )[0];
  if (!plugin || plugin.approved_manifest_digest === load.manifestDigest) return null;
  const preapproval = (
    (await tx.execute(sql`
      SELECT id::text AS id, source, applied_at IS NOT NULL AS applied
        FROM plugin_release_preapprovals
       WHERE slug = ${load.slug} AND manifest_digest = ${load.manifestDigest}
       FOR UPDATE
    `)) as unknown as { id: string; source: "owner" | "replaced"; applied: boolean }[]
  )[0];
  if (!preapproval) return null;
  // Approved earlier and replaced since: run it as it is (see the file comment).
  if (preapproval.source === "replaced" || preapproval.applied) return { kind: "accepted" };
  const previous = plugin.approved_manifest_digest;

  // Keep the set of approved manifests small: what the plugin runs now,
  // the approval this replaces, and pre-approvals the Owner gave later than
  // this one (a newer release they approved while this one installed).
  // Everything else was applied or replaced before and has no reader left.
  await tx.execute(sql`
    DELETE FROM plugin_release_preapprovals
     WHERE slug = ${load.slug}
       AND manifest_digest <> ${load.manifestDigest}
       AND manifest_digest IS DISTINCT FROM ${previous}
       AND (source = 'replaced' OR applied_at IS NOT NULL
            OR approved_at <= (SELECT approved_at FROM plugin_release_preapprovals
                                WHERE id = ${preapproval.id}::uuid))
  `);
  if (previous !== null) {
    await tx.execute(sql`
      INSERT INTO plugin_release_preapprovals (slug, plugin_version, manifest_digest, source)
      VALUES (${load.slug}, ${plugin.approved_version}, ${previous}, 'replaced')
      ON CONFLICT (slug, manifest_digest) DO NOTHING
    `);
  }
  await tx.execute(sql`
    UPDATE plugins
       SET approved_capabilities = ARRAY(
             SELECT jsonb_array_elements_text((${JSON.stringify(load.requestedCapabilities)}::text)::jsonb)),
           approved_manifest_digest = ${load.manifestDigest},
           approved_manifest_json = (${load.manifestJson}::text)::jsonb,
           updated_at = now()
     WHERE id = ${plugin.id}::uuid
  `);
  await tx.execute(sql`
    UPDATE plugin_release_preapprovals SET applied_at = now()
     WHERE id = ${preapproval.id}::uuid
  `);
  // A proposal to approve this plugin's release (#1420) is answered: the
  // Owner approved it before it arrived. SKIP LOCKED for the reason
  // `approveRelease` gives (admin-core release_approval.ts).
  await tx.execute(sql`
    UPDATE plugin_pending_actions
       SET status = 'applied', decided_by = ${load.systemActorId}::uuid, decided_at = now()
     WHERE id IN (
       SELECT id FROM plugin_pending_actions
        WHERE plugin_id = ${plugin.id}::uuid AND kind = 'approve_release' AND status = 'pending'
        FOR UPDATE SKIP LOCKED
     )
  `);
  await recordAudit(tx, {
    actorId: load.systemActorId,
    operation: APPLY_PREAPPROVAL_OPERATION,
    input: { slug: load.slug, manifestDigest: load.manifestDigest },
    succeeded: true,
    entityId: plugin.id,
    resultSummary: `preapproval=${preapproval.id} replaced=${previous ?? "none"}`,
  });
  return {
    kind: "applied",
    approvedCapabilities: [...load.requestedCapabilities],
    approvedDigest: load.manifestDigest,
  };
}
