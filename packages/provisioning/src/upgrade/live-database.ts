// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — the install's Cloud SQL instance as the connection budget needs
 * it: its tier (whose memory the budget counts) and its `max_connections`
 * flag. An upgrade reads no stack config, so it reads the server itself.
 *
 * Read-only, and within what every identity that rolls an install already
 * holds: the in-cloud upgrader's `cloudsql.instances.get` / `.list` are in
 * its backup role since contract 2 (upgrader-setup.ts), so the app-roll
 * needs no new grant for it.
 */

import type { DatabaseMemory } from "@caelo-cms/shared";
import { z } from "zod";
import { cloudSqlMemory, REPORT_URL } from "../database-memory.js";
import type { GcloudRunner } from "../gcloud-retry.js";
import { gcpNamePrefix } from "../gcp-names.js";
import { type GcloudCredentials, listSqlInstanceNames, lookupFailure } from "./gcp-lookup.js";

/** The Cloud SQL instance of a running install. */
export interface LiveDatabase {
  /** Cloud SQL instance name (Pulumi-suffixed). */
  readonly instance: string;
  /** Machine tier (`db-f1-micro`, `db-custom-2-7680`, …). */
  readonly tier: string;
  /** The `max_connections` database flag. */
  readonly maxConnections: number;
  /** The tier's memory, with the `shared_buffers` flag when the instance sets one. */
  readonly memory: DatabaseMemory;
  /**
   * The tier's memory as Cloud SQL sizes it by itself, when the instance
   * sets a `shared_buffers` flag; `null` without the flag. A refusal says
   * whether the flag is what makes the server too small.
   */
  readonly memoryWithoutFlag: DatabaseMemory | null;
}

/**
 * What an Owner must know before changing the machine type in the console,
 * the only place it can be changed today: updates keep the change (they
 * read the live server), but the installer writes its default tier into
 * the stack config on every run and would plan the move back (#1859).
 * Every text that suggests a larger machine type carries this until that
 * issue is fixed.
 */
export const TIER_CHANGE_CAVEAT =
  "A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859).";

/** Where an Owner changes a database flag, and what saving does. */
export function flagsStep(instance: string): string {
  return `Google Cloud console → SQL → ${instance} → Edit → Flags. Saving restarts the database, so the admin and the site's forms do not answer until it is back`;
}

export type LiveDatabaseResult =
  | { readonly ok: true; readonly database: LiveDatabase }
  | { readonly ok: false; readonly error: string };

/** The fields of `gcloud sql instances describe --format=json` the budget reads. */
const InstanceJsonSchema = z.object({
  settings: z.object({
    tier: z.string().min(1),
    databaseFlags: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  }),
});

/**
 * What tells one described instance from another with the same name
 * prefix: whether it is a read replica, and the addresses it answers on.
 */
const InstanceIdentitySchema = z.object({
  instanceType: z.string().optional(),
  masterInstanceName: z.string().optional(),
  ipAddresses: z.array(z.object({ ipAddress: z.string().optional() })).optional(),
  dnsName: z.string().optional(),
  dnsNames: z.array(z.object({ name: z.string().optional() })).optional(),
});

/** A candidate for the install's instance ({@link describeLiveDatabase}). */
interface Candidate {
  readonly name: string;
  readonly json: string;
  readonly replica: boolean;
  /** Its IP addresses and DNS names, lower case, without a trailing dot. */
  readonly addresses: readonly string[];
}

/** A host name or address as the comparison takes it. */
function address(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function candidate(name: string, json: string): Candidate {
  let raw: unknown = {};
  try {
    raw = JSON.parse(json);
  } catch {
    // An unreadable description names no address; parseLiveDatabase says so
    // when this candidate is the one that is read.
  }
  const parsed = InstanceIdentitySchema.safeParse(raw);
  const d = parsed.success ? parsed.data : {};
  const names = [
    ...(d.ipAddresses ?? []).map((a) => a.ipAddress),
    d.dnsName,
    ...(d.dnsNames ?? []).map((n) => n.name),
  ].filter((a): a is string => typeof a === "string" && a.length > 0);
  return {
    name,
    json,
    replica: d.instanceType === "READ_REPLICA_INSTANCE" || Boolean(d.masterInstanceName),
    addresses: names.map(address),
  };
}

/**
 * Parse a described instance. Fails instead of guessing: an instance
 * without a `max_connections` flag runs on Cloud SQL's default for its tier
 * (25 on a db-f1-micro), which the budget does not know. The gcp-firebase
 * stack has set the flag since its first release (v0.3.0), the gcp stack
 * since v0.2.49; an install from before that has none.
 *
 * Every refusal names a step its reader can take from Settings → Updates,
 * where there are no stack knobs: the Google Cloud console.
 */
export function parseLiveDatabase(instance: string, json: string): LiveDatabaseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, error: `gcloud returned no JSON for the Cloud SQL instance ${instance}` };
  }
  const parsed = InstanceJsonSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `the description of the Cloud SQL instance ${instance} names no machine tier`,
    };
  }
  const { tier, databaseFlags = [] } = parsed.data.settings;
  const flag = (name: string) => databaseFlags.find((f) => f.name === name)?.value;
  const maxConnectionsFlag = flag("max_connections");
  const maxConnections = Number(maxConnectionsFlag);
  if (maxConnectionsFlag === undefined || !Number.isInteger(maxConnections) || maxConnections < 1) {
    const state =
      maxConnectionsFlag === undefined
        ? "sets no max_connections flag, so it allows the number Cloud SQL picks for its machine type, which this release cannot read"
        : `has the max_connections flag "${maxConnectionsFlag}", which is not a number of connections`;
    return {
      ok: false,
      error: `the Cloud SQL instance ${instance} ${state}. The connection pools are sized from that number. Set the flag max_connections to 100, the value Caelo's installer sets: ${flagsStep(instance)}. Then start the update again.`,
    };
  }
  const sharedBuffersFlag = flag("shared_buffers");
  const memory = cloudSqlMemory(tier, sharedBuffersFlag);
  if (!memory.ok) {
    return {
      ok: false,
      error:
        memory.kind === "unknown-tier"
          ? `this release does not know how much memory the Cloud SQL machine type "${tier}" of ${instance} has, so it cannot size the database connections for it. Nothing is wrong with the database, and nothing was changed. Report the machine type at ${REPORT_URL}: a release that knows it installs this update.`
          : `${memory.error} (instance ${instance}). Correct or remove the flag: ${flagsStep(instance)}. Then start the update again.`,
    };
  }
  const withoutFlag = sharedBuffersFlag === undefined ? null : cloudSqlMemory(tier);
  return {
    ok: true,
    database: {
      instance,
      tier,
      maxConnections,
      memory: memory.database,
      memoryWithoutFlag: withoutFlag?.ok ? withoutFlag.database : null,
    },
  };
}

/**
 * Find the install's Cloud SQL instance and read what the budget needs
 * from it.
 *
 * The instance is found by its name prefix. More than one can carry it: a
 * read replica (`<primary>-replica`), a clone, a restore test. The install's
 * own is then the one the admin connects to:
 *
 * 1. a read replica never is (the admin writes);
 * 2. of what is left, the one whose IP address or DNS name is the host of
 *    the admin's `ADMIN_DATABASE_URL`.
 *
 * Only when that still does not name exactly one is the update refused:
 * the pools must be sized for the server the install uses, and a guess
 * could size them for another one.
 *
 * @param connectsTo the host of the admin's `ADMIN_DATABASE_URL`
 *   (stack-converge.ts `liveDatabaseHost`), or null when it cannot be read.
 */
export async function describeLiveDatabase(
  install: {
    readonly projectId: string;
    readonly env: string;
    readonly credentials: GcloudCredentials;
  },
  run: GcloudRunner,
  connectsTo: string | null,
): Promise<LiveDatabaseResult> {
  const prefix = `${gcpNamePrefix(install.env)}-pg`;
  const what = `${prefix}* Cloud SQL instance in project ${install.projectId}`;
  const listed = await listSqlInstanceNames(run, prefix, install.projectId);
  if (listed.status === "error") {
    return { ok: false, error: lookupFailure(listed, what, install.credentials) };
  }
  if (listed.names.length === 0) {
    return {
      ok: false,
      error: lookupFailure({ status: "not-found" }, what, install.credentials),
    };
  }
  const described: Candidate[] = [];
  for (const name of listed.names) {
    const r = await run([
      "sql",
      "instances",
      "describe",
      name,
      "--project",
      install.projectId,
      "--format=json",
    ]);
    if (!r.ok) {
      return {
        ok: false,
        error: `Could not read the Cloud SQL instance ${name}: ${r.stderr.trim()}`,
      };
    }
    described.push(candidate(name, r.stdout));
  }
  const only = described.length === 1 ? described[0] : undefined;
  if (only) return parseLiveDatabase(only.name, only.json);

  const primaries = described.filter((c) => !c.replica);
  const host = connectsTo === null ? null : address(connectsTo);
  const connected = host === null ? [] : primaries.filter((c) => c.addresses.includes(host));
  const chosen =
    primaries.length === 1 ? primaries[0] : connected.length === 1 ? connected[0] : undefined;
  if (chosen) return parseLiveDatabase(chosen.name, chosen.json);

  const listing = described
    .map(
      (c) =>
        `${c.name}${c.replica ? " (a read replica)" : ""}${c.addresses.length > 0 ? ` at ${c.addresses.join(" / ")}` : ""}`,
    )
    .join("; ");
  const admin =
    host === null
      ? "the admin's ADMIN_DATABASE_URL could not be read to tell which"
      : connected.length === 0
        ? `the admin connects to ${host}, which is none of their addresses`
        : `the admin connects to ${host}, which ${connected.length} of them answer on`;
  return {
    ok: false,
    error: `project ${install.projectId} has ${described.length} Cloud SQL instances named ${prefix}* (${listing}), and ${admin}. The update sized no connection pool and changed nothing. The live one is the instance whose address the admin service's ADMIN_DATABASE_URL names (Google Cloud console → Cloud Run → the admin service → Variables). If the other is a copy that is no longer needed (a clone, a restore test), delete it and start the update again; otherwise report this at ${REPORT_URL}.`,
  };
}
