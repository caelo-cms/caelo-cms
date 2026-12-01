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
import { cloudSqlMemory } from "../database-memory.js";
import type { GcloudRunner } from "../gcloud-retry.js";
import { gcpNamePrefix } from "../gcp-names.js";
import { type GcloudCredentials, lookupFailure, resolveGcpResourceName } from "./gcp-lookup.js";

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
 * Parse a described instance. Fails instead of guessing: both stacks have
 * set `max_connections` explicitly since their first release, so an instance
 * without the flag runs on a tier default the budget does not know.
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
    return {
      ok: false,
      error: `the Cloud SQL instance ${instance} sets no max_connections flag${maxConnectionsFlag === undefined ? "" : ` (it is "${maxConnectionsFlag}")`}, so the connection pools cannot be sized for it. Set the flag (Google Cloud console → SQL → ${instance} → Edit → Flags → max_connections = 100; the instance restarts) and start the update again.`,
    };
  }
  const memory = cloudSqlMemory(tier, flag("shared_buffers"));
  if (!memory.ok) return { ok: false, error: memory.error };
  return { ok: true, database: { instance, tier, maxConnections, memory: memory.database } };
}

/** Find the install's Cloud SQL instance and read what the budget needs from it. */
export async function describeLiveDatabase(
  install: {
    readonly projectId: string;
    readonly env: string;
    readonly credentials: GcloudCredentials;
  },
  run: GcloudRunner,
): Promise<LiveDatabaseResult> {
  const prefix = `${gcpNamePrefix(install.env)}-pg`;
  const lookup = await resolveGcpResourceName(run, "sql-instance", prefix, install.projectId);
  if (lookup.status !== "found") {
    return {
      ok: false,
      error: lookupFailure(
        lookup,
        `${prefix}* Cloud SQL instance in project ${install.projectId}`,
        install.credentials,
      ),
    };
  }
  const described = await run([
    "sql",
    "instances",
    "describe",
    lookup.name,
    "--project",
    install.projectId,
    "--format=json",
  ]);
  if (!described.ok) {
    return {
      ok: false,
      error: `Could not read the Cloud SQL instance ${lookup.name}: ${described.stderr.trim()}`,
    };
  }
  return parseLiveDatabase(lookup.name, described.stdout);
}
