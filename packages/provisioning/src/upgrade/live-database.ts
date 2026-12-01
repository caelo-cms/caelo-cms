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
 * from it. More than one instance with the install's name prefix (a clone,
 * a restore test) is refused by name: the pools must be sized for the
 * server the install uses, and a guess could size them for the other one.
 */
export async function describeLiveDatabase(
  install: {
    readonly projectId: string;
    readonly env: string;
    readonly credentials: GcloudCredentials;
  },
  run: GcloudRunner,
): Promise<LiveDatabaseResult> {
  const prefix = `${gcpNamePrefix(install.env)}-pg`;
  const what = `${prefix}* Cloud SQL instance in project ${install.projectId}`;
  const listed = await listSqlInstanceNames(run, prefix, install.projectId);
  if (listed.status === "error") {
    return { ok: false, error: lookupFailure(listed, what, install.credentials) };
  }
  const [name, ...others] = listed.names;
  if (name === undefined) {
    return {
      ok: false,
      error: lookupFailure({ status: "not-found" }, what, install.credentials),
    };
  }
  if (others.length > 0) {
    return {
      ok: false,
      error: `project ${install.projectId} has ${listed.names.length} Cloud SQL instances named ${prefix}* (${listed.names.join(", ")}), and the update cannot tell which one this install uses, so it sized no connection pool and changed nothing. If one is a copy that is no longer needed (a clone, a restore test), delete it in the Google Cloud console and start the update again; if both are in use, report it at ${REPORT_URL}.`,
    };
  }
  const described = await run([
    "sql",
    "instances",
    "describe",
    name,
    "--project",
    install.projectId,
    "--format=json",
  ]);
  if (!described.ok) {
    return {
      ok: false,
      error: `Could not read the Cloud SQL instance ${name}: ${described.stderr.trim()}`,
    };
  }
  return parseLiveDatabase(name, described.stdout);
}
