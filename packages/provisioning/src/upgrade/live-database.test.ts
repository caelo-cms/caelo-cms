// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — the install's Cloud SQL instance as an upgrade reads it
 * (live-database.ts): the tier and `max_connections` the connection budget
 * of a running install is computed from.
 */

import { describe, expect, it } from "bun:test";
import type { GcloudResult } from "../gcloud.js";
import type { GcloudRunner } from "../gcloud-retry.js";
import { UPGRADER_SQL_BACKUP_ROLE } from "../upgrader-setup.js";
import { describeLiveDatabase, parseLiveDatabase } from "./live-database.js";

const ok = (stdout: string): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });

const instanceJson = (tier: string, flags: Record<string, string>) =>
  JSON.stringify({
    name: "caelo-production-pg-abc",
    databaseVersion: "POSTGRES_17",
    settings: {
      tier,
      databaseFlags: Object.entries(flags).map(([name, value]) => ({ name, value })),
    },
  });

/** What both stacks have deployed since their first release. */
const STACK_FLAGS = { max_connections: "100", "cloudsql.iam_authentication": "on" };

describe("parseLiveDatabase", () => {
  it("reads the tier, max_connections and the tier's memory", () => {
    expect(
      parseLiveDatabase("caelo-production-pg-abc", instanceJson("db-f1-micro", STACK_FLAGS)),
    ).toEqual({
      ok: true,
      database: {
        instance: "caelo-production-pg-abc",
        tier: "db-f1-micro",
        maxConnections: 100,
        memory: { memoryMb: 614, sharedBuffersMb: 128 },
      },
    });
  });

  it("takes a shared_buffers flag the operator set", () => {
    const parsed = parseLiveDatabase(
      "pg",
      instanceJson("db-custom-2-7680", { ...STACK_FLAGS, shared_buffers: "131072" }),
    );
    expect(parsed.ok && parsed.database.memory).toEqual({ memoryMb: 7680, sharedBuffersMb: 1024 });
  });

  it("refuses an instance without the max_connections flag, with the fix", () => {
    const parsed = parseLiveDatabase("pg-1", instanceJson("db-f1-micro", {}));
    expect(parsed).toEqual({
      ok: false,
      error:
        "the Cloud SQL instance pg-1 sets no max_connections flag, so the connection pools cannot be sized for it. Set the flag (Google Cloud console → SQL → pg-1 → Edit → Flags → max_connections = 100; the instance restarts) and start the update again.",
    });
    const malformed = parseLiveDatabase(
      "pg-1",
      instanceJson("db-f1-micro", { max_connections: "many" }),
    );
    expect(!malformed.ok && malformed.error).toContain('(it is "many")');
  });

  it("refuses a tier it cannot size and a description without one", () => {
    const unknown = parseLiveDatabase("pg", instanceJson("db-c4a-highmem-4", STACK_FLAGS));
    expect(!unknown.ok && unknown.error).toContain('the Cloud SQL tier "db-c4a-highmem-4"');
    expect(parseLiveDatabase("pg", "{}")).toEqual({
      ok: false,
      error: "the description of the Cloud SQL instance pg names no machine tier",
    });
    expect(parseLiveDatabase("pg", "not json")).toEqual({
      ok: false,
      error: "gcloud returned no JSON for the Cloud SQL instance pg",
    });
  });
});

describe("describeLiveDatabase", () => {
  const install = { projectId: "acme", env: "production", credentials: "job" } as const;

  it("finds the install's instance by prefix and describes it", async () => {
    const calls: string[] = [];
    const run: GcloudRunner = async (args) => {
      calls.push(args.join(" "));
      return args[2] === "list"
        ? ok("caelo-production-pg-abc\n")
        : ok(instanceJson("db-g1-small", STACK_FLAGS));
    };
    const live = await describeLiveDatabase(install, run);
    expect(live.ok && live.database).toEqual({
      instance: "caelo-production-pg-abc",
      tier: "db-g1-small",
      maxConnections: 100,
      memory: { memoryMb: 1740 },
    });
    // Read-only, with rights the upgrader's backup role holds since contract 2.
    expect(calls).toEqual([
      "sql instances list --project acme --filter name~^caelo-production-pg --format=value(name)",
      "sql instances describe caelo-production-pg-abc --project acme --format=json",
    ]);
  });

  it("needs only what the in-cloud upgrader's backup role has held since contract 2", () => {
    // No new grant, so no converge and no infrastructure-contract bump: the
    // upgrader job reads the instance with the role it takes backups with.
    expect(UPGRADER_SQL_BACKUP_ROLE.permissions).toContain("cloudsql.instances.list");
    expect(UPGRADER_SQL_BACKUP_ROLE.permissions).toContain("cloudsql.instances.get");
  });

  it("says what failed when the instance cannot be found or read", async () => {
    const none = await describeLiveDatabase(install, async () => ok(""));
    expect(!none.ok && none.error).toBe(
      "Could not find the caelo-production-pg* Cloud SQL instance in project acme",
    );
    const denied = await describeLiveDatabase(install, async (args) =>
      args[2] === "list" ? ok("pg-1\n") : fail("ERROR: PERMISSION_DENIED\n"),
    );
    expect(!denied.ok && denied.error).toBe(
      "Could not read the Cloud SQL instance pg-1: ERROR: PERMISSION_DENIED",
    );
  });
});
