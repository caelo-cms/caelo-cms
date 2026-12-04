// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — what an update says when the database server cannot hold the
 * install's connection pools (budget-refusal.ts): the setting that is the
 * cause, and a step the Owner can take from Settings → Updates, where
 * there are no stack knobs.
 */

import { describe, expect, it } from "bun:test";
import { cloudSqlMemory, requireDatabaseMemory } from "../database-memory.js";
import { liveScaleOut, UNSET_LIVE_SETTING } from "../pool-budget-stack.js";
import { budgetRefusal } from "./budget-refusal.js";
import { type LiveDatabase, parseLiveDatabase } from "./live-database.js";

const INSTANCE = "caelo-production-pg-abc";

const database = (tier: string, flags: Record<string, string>): LiveDatabase => {
  const parsed = parseLiveDatabase(
    INSTANCE,
    JSON.stringify({
      settings: {
        tier,
        databaseFlags: Object.entries(flags).map(([name, value]) => ({ name, value })),
      },
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.database;
};

/** The refusal an update gives for `server`, or null when the server holds the install. */
const refusalFor = (server: LiveDatabase): string | null => {
  try {
    liveScaleOut("gcp", {
      maxConnections: server.maxConnections,
      database: server.memory,
      admin: {
        maxInstances: UNSET_LIVE_SETTING,
        pool: UNSET_LIVE_SETTING,
        publicPool: UNSET_LIVE_SETTING,
      },
      gateway: { maxInstances: UNSET_LIVE_SETTING },
      stagingGatewayMaxInstances: null,
    });
  } catch (e) {
    return budgetRefusal(server, e);
  }
  return null;
};

/** No refusal offers what an Owner cannot change from the update screen. */
const STACK_KNOBS =
  /maxConnections|adminMaxInstances|gatewayMaxInstances|stagingGatewayMaxInstances/;

describe("budgetRefusal", () => {
  it("the default install is not refused", () => {
    expect(refusalFor(database("db-f1-micro", { max_connections: "100" }))).toBeNull();
    // The least the server must allow: 36 connections.
    expect(refusalFor(database("db-f1-micro", { max_connections: "36" }))).toBeNull();
  });

  it("max_connections too low: the number the smallest install needs, and the flag to set", () => {
    const refusal = refusalFor(database("db-f1-micro", { max_connections: "35" })) ?? "";
    expect(refusal).toBe(
      `the Cloud SQL instance ${INSTANCE} (db-f1-micro) allows 35 connections (its max_connections flag), and the smallest Caelo install, one admin instance next to one visitor gateway instance, needs 36: 4 for the admin's pool and 32 set aside (maintenance 5, migrations 2, jobs 4, generator 8, gateway 2, listen 1, gateway-listen 1, admin-public 4, staging-gateway 3, admin-public-staging 2). Set the flag max_connections to 100, the value Caelo's installer sets: Google Cloud console → SQL → ${INSTANCE} → Edit → Flags. Saving restarts the database, so the admin and the site's forms do not answer until it is back. Then start the update again.`,
    );
    expect(refusal).not.toMatch(STACK_KNOBS);
  });

  it("a shared_buffers flag that takes the connections' memory: the flag is the cause", () => {
    // 184 MB is the most shared_buffers a db-f1-micro has room for.
    expect(
      refusalFor(database("db-f1-micro", { max_connections: "100", shared_buffers: "184MB" })),
    ).toBeNull();
    const refusal =
      refusalFor(database("db-f1-micro", { max_connections: "100", shared_buffers: "185MB" })) ??
      "";
    expect(refusal).toContain(`(db-f1-micro, 614 MB) sets its shared_buffers flag to 185 MB.`);
    expect(refusal).toContain(
      "With the value Cloud SQL picks for this machine type by itself the install fits: remove the shared_buffers flag.",
    );
    expect(refusal).toContain(`Google Cloud console → SQL → ${INSTANCE} → Edit → Flags`);
    expect(refusal).not.toContain("machine type with at least");
    expect(refusal).not.toMatch(STACK_KNOBS);
  });

  it("a server whose memory is too small with or without the flag: the machine type", () => {
    const tiny: LiveDatabase = {
      instance: INSTANCE,
      tier: "db-custom-1-512",
      maxConnections: 100,
      memory: { memoryMb: 512 },
      memoryWithoutFlag: null,
    };
    const refusal = refusalFor(tiny) ?? "";
    expect(refusal).toBe(
      `the Cloud SQL instance ${INSTANCE} (db-custom-1-512) has 512 MB of memory. After shared_buffers (171 MB) and the headroom for the server itself (128 MB), 213 MB are left for connections, and those of the smallest Caelo install, one admin instance next to one visitor gateway instance, hold 276 MB (36 MB for each of the admin's 4 pooled connections). Move the instance to a machine type with at least 663 MB of memory: Google Cloud console → SQL → ${INSTANCE} → Edit → Machine configuration. Saving restarts the database, so the admin and the site's forms do not answer until it is back. A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859). Then start the update again.`,
    );
    expect(refusal).not.toMatch(STACK_KNOBS);
    // The same tier with a flag that is not the cause still names the machine type.
    const flagged: LiveDatabase = {
      ...tiny,
      memory: { memoryMb: 512, sharedBuffersMb: 180 },
      memoryWithoutFlag: requireDatabaseMemory(cloudSqlMemory("db-custom-1-512")),
    };
    expect(refusalFor(flagged)).toContain("Move the instance to a machine type");
  });

  it("anything else the fit throws is passed on with the server it was for", () => {
    const server = database("db-f1-micro", { max_connections: "100" });
    expect(budgetRefusal(server, new Error("pool budget: something new"))).toBe(
      `the database server ${INSTANCE} (db-f1-micro, max_connections 100) cannot hold this install's connection pools: something new`,
    );
  });
});
