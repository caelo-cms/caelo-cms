// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — one lease per staging slot (`deploy_leases` 'staging-slot-a' /
 * 'staging-slot-b', migration 1120; the row mechanics are in
 * deploy-lease.ts).
 *
 * On gcp a Publish live copies the staged build out of the slot it was
 * staged in (`promoteReadsStagingSlot`), and on gcp-firebase it reads its
 * files, config and any bytes Hosting lacks from there (epic #1872: a
 * Stage's Hosting version names only what it changed), while a Stage fills the slot
 * staging does not serve. The two meet only when a Stage would refill the
 * slot a Publish live is copying: staging serves the other slot because a
 * later Stage finished meanwhile. So each holds the lease of its slot, and
 * only that one:
 *
 *   - a Stage takes the lease of the slot it fills, after the
 *     staging-publication lease (which orders the Stages and decides the
 *     slot) and before its upload opens, and holds it until its run is
 *     recorded. It waits only for a Publish live copying that slot;
 *   - a Publish live takes the lease of its run's slot, after the
 *     live-release lease, and never waits for it: a Stage holding it is
 *     refilling the slot, so the staged build is being replaced and cannot
 *     be published any more.
 *
 * Lock order: staging-publication → slot (a Stage), live-release → slot (a
 * Publish live). A Stage never takes the live-release lease and a Publish
 * live never the staging-publication lease, and a Publish live never waits
 * for a slot, so no two runs wait for each other.
 *
 * Rolling update: the previous release's Stage takes no slot lease. It
 * still holds the staging-publication lease, and a Publish live copy of an
 * object that changed underneath fails on its CRC32C check
 * (static-publisher-gcs.ts), so nothing mixed goes live.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { STAGING_SLOTS, type StagingSlot } from "@caelo-cms/shared";
import {
  claimLease,
  type DeployLeaseHolder,
  type DeployLeaseName,
  releaseLease,
  renewLease,
} from "./deploy-lease.js";

/**
 * How long a Publish live tries for its slot. A Stage holding it is
 * replacing the build, so the Publish live does not wait for it; the few
 * seconds only cover a Stage's claim transaction that has the row locked
 * this instant.
 */
export const SLOT_PIN_PROMOTE_WAIT_MS = 2_000;

/** The lease row of `slot`. */
export function stagingSlotLease(slot: StagingSlot): DeployLeaseName {
  return slot === "a" ? "staging-slot-a" : "staging-slot-b";
}

/** The slot a staged location (`gs://<staging bucket>/_slots/a`, `_slots/b`) names, or null. */
export function slotOfStagedLocation(location: string | null): StagingSlot | null {
  const m = location === null ? null : /(?:^|\/)_slots\/([ab])$/.exec(location);
  return (m?.[1] as StagingSlot | undefined) ?? null;
}

/**
 * Take the lease of `slot` for `runId` when it is free, lapsed or already
 * this run's. Never waits (deploy-lease.ts `claimLease`).
 */
export function acquireStagingSlotPin(
  tx: TransactionRunner,
  args: { readonly runId: string; readonly ttlMs: number; readonly slot: StagingSlot },
): Promise<
  | { readonly acquired: true }
  | { readonly acquired: false; readonly heldBy: DeployLeaseHolder | null }
> {
  return claimLease(tx, stagingSlotLease(args.slot), args);
}

/**
 * Renew whichever slot lease `runId` holds: "renewed" when it holds one
 * unexpired, "lost" when one it held lapsed, "not-held" otherwise.
 */
export async function renewStagingSlotPin(
  tx: TransactionRunner,
  args: { readonly runId: string; readonly ttlMs: number },
): Promise<"renewed" | "lost" | "not-held"> {
  const states = [];
  for (const slot of STAGING_SLOTS) states.push(await renewLease(tx, stagingSlotLease(slot), args));
  if (states.includes("renewed")) return "renewed";
  return states.includes("lost") ? "lost" : "not-held";
}

/**
 * Release every slot lease `runId` holds.
 *
 * @returns whether it held one unexpired, or null when it held none.
 */
export async function releaseStagingSlotPin(
  tx: TransactionRunner,
  runId: string,
): Promise<boolean | null> {
  let held: boolean | null = null;
  for (const slot of STAGING_SLOTS) {
    const r = await releaseLease(tx, stagingSlotLease(slot), runId);
    if (r !== null) held = (held ?? false) || r;
  }
  return held;
}

/**
 * Epic #1872 — renew the lease of `slot` alone while `runId` still holds it
 * unexpired: the renewal of a Stage's levelling of the other slot, which
 * must never take back a lease that lapsed (another run may have filled
 * the slot meanwhile; `claimLease` would accept the lapsed row).
 */
export function renewOneStagingSlotPin(
  tx: TransactionRunner,
  args: { readonly runId: string; readonly ttlMs: number; readonly slot: StagingSlot },
): Promise<"renewed" | "lost" | "not-held"> {
  return renewLease(tx, stagingSlotLease(args.slot), args);
}

/**
 * Epic #1872 — give up the lease of `slot` alone, held by `runId`: the end
 * of a Stage's levelling of the other slot (deploy-trigger.ts), which
 * holds that slot's lease after its run was recorded.
 *
 * @returns whether `runId` held it; null when the row does not exist.
 */
export function releaseOneStagingSlotPin(
  tx: TransactionRunner,
  runId: string,
  slot: StagingSlot,
): Promise<boolean | null> {
  return releaseLease(tx, stagingSlotLease(slot), runId);
}
