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

/** What the stacks deploy (gcp-firebase since v0.3.0, gcp since v0.2.49). */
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
        memoryWithoutFlag: null,
      },
    });
  });

  it("takes a shared_buffers flag the operator set, and keeps what the tier has without it", () => {
    const parsed = parseLiveDatabase(
      "pg",
      instanceJson("db-custom-2-7680", { ...STACK_FLAGS, shared_buffers: "131072" }),
    );
    expect(parsed.ok && parsed.database.memory).toEqual({ memoryMb: 7680, sharedBuffersMb: 1024 });
    expect(parsed.ok && parsed.database.memoryWithoutFlag).toEqual({ memoryMb: 7680 });
  });

  it("refuses an instance without the max_connections flag: the cause, and a step in the console", () => {
    // An install of the gcp stack from before v0.2.49.
    const parsed = parseLiveDatabase("pg-1", instanceJson("db-f1-micro", {}));
    expect(parsed).toEqual({
      ok: false,
      error:
        "the Cloud SQL instance pg-1 sets no max_connections flag, so it allows the number Cloud SQL picks for its machine type, which this release cannot read. The connection pools are sized from that number. Set the flag max_connections to 100, the value Caelo's installer sets: Google Cloud console → SQL → pg-1 → Edit → Flags. Saving restarts the database, so the admin and the site's forms do not answer until it is back. Then start the update again.",
    });
    const malformed = parseLiveDatabase(
      "pg-1",
      instanceJson("db-f1-micro", { max_connections: "many" }),
    );
    expect(!malformed.ok && malformed.error).toContain(
      'has the max_connections flag "many", which is not a number of connections',
    );
  });

  it("an unknown machine type: nothing is wrong with the database, and where to report it", () => {
    const unknown = parseLiveDatabase("pg-1", instanceJson("db-zz-standard-4", STACK_FLAGS));
    expect(unknown).toEqual({
      ok: false,
      error:
        'this release does not know how much memory the Cloud SQL machine type "db-zz-standard-4" of pg-1 has, so it cannot size the database connections for it. Nothing is wrong with the database, and nothing was changed. Report the machine type at https://github.com/caelo-cms/caelo-cms/issues: a release that knows it installs this update.',
    });
    // No stack knob, and no advice to change a database that works.
    expect(!unknown.ok && unknown.error).not.toMatch(/Use db-|knob|adminMaxInstances/);
    const flag = parseLiveDatabase(
      "pg-1",
      instanceJson("db-f1-micro", { ...STACK_FLAGS, shared_buffers: "lots" }),
    );
    expect(!flag.ok && flag.error).toBe(
      "the Cloud SQL instance's shared_buffers flag is \"lots\", which is neither a number of 8 kB pages nor a size like 128MB (instance pg-1). Correct or remove the flag: Google Cloud console → SQL → pg-1 → Edit → Flags. Saving restarts the database, so the admin and the site's forms do not answer until it is back. Then start the update again.",
    );
  });

  it("refuses a description without a tier", () => {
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
    const live = await describeLiveDatabase(install, run, null);
    expect(live.ok && live.database).toEqual({
      instance: "caelo-production-pg-abc",
      tier: "db-g1-small",
      maxConnections: 100,
      memory: { memoryMb: 1740 },
      memoryWithoutFlag: null,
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

  describe("several instances carry the install's name prefix", () => {
    const PRIMARY = "caelo-production-pg-abc";
    const HOST = "db1.p-label.europe-west1.sql-psa.goog";
    /** A described instance: the stacks' flags plus what tells instances apart. */
    const instance = (identity: Record<string, unknown>, tier = "db-g1-small") =>
      JSON.stringify({ ...JSON.parse(instanceJson(tier, STACK_FLAGS)), ...identity });
    const primary = instance({
      instanceType: "CLOUD_SQL_INSTANCE",
      ipAddresses: [{ type: "PRIVATE", ipAddress: "10.20.0.3" }],
      dnsNames: [{ name: `${HOST}.`, connectionType: "PRIVATE_SERVICES_ACCESS" }],
    });
    /** gcloud answering the listing with `names` and each describe from `described`. */
    const gcloud = (described: Record<string, string>) => {
      const calls: string[] = [];
      const run: GcloudRunner = async (args) => {
        calls.push(args.join(" "));
        if (args[2] === "list") return ok(`${Object.keys(described).join("\n")}\n`);
        return ok(described[args[3] as string] ?? "{}");
      };
      return { run, calls };
    };

    it("a read replica never counts: the update reads the primary", async () => {
      // `<primary>-replica` keeps the prefix. Before, any second match
      // refused every update, the automatic ones included.
      const { run, calls } = gcloud({
        [PRIMARY]: primary,
        [`${PRIMARY}-replica`]: instance(
          { instanceType: "READ_REPLICA_INSTANCE", masterInstanceName: `acme:${PRIMARY}` },
          "db-custom-2-7680",
        ),
      });
      const live = await describeLiveDatabase(install, run, null);
      expect(live.ok && live.database).toMatchObject({ instance: PRIMARY, tier: "db-g1-small" });
      // Read-only: one listing, one describe per instance.
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => /^sql instances (list|describe) /.test(c))).toBe(true);
    });

    it("of two primaries, the one the admin connects to is the install's", async () => {
      // A clone or a restore test next to the live instance.
      const clone = instance(
        {
          instanceType: "CLOUD_SQL_INSTANCE",
          ipAddresses: [{ type: "PRIVATE", ipAddress: "10.20.0.9" }],
          dnsNames: [{ name: "db9.p-label.europe-west1.sql-psa.goog." }],
        },
        "db-f1-micro",
      );
      const both = { "caelo-production-pg-clone": clone, [PRIMARY]: primary };
      // By its DNS name (the verify-full host, with or without the dot) …
      const byName = await describeLiveDatabase(install, gcloud(both).run, HOST.toUpperCase());
      expect(byName.ok && byName.database).toMatchObject({
        instance: PRIMARY,
        tier: "db-g1-small",
      });
      // … or by its IP address (an install that still dials the address).
      const byIp = await describeLiveDatabase(install, gcloud(both).run, "10.20.0.9");
      expect(byIp.ok && byIp.database).toMatchObject({
        instance: "caelo-production-pg-clone",
        tier: "db-f1-micro",
      });
    });

    it("refuses only when that still names no single instance, and says how to tell which is live", async () => {
      const twin = instance({
        instanceType: "CLOUD_SQL_INSTANCE",
        ipAddresses: [{ ipAddress: "10.20.0.9" }],
      });
      const both = { [PRIMARY]: primary, "caelo-production-pg-clone": twin };
      const elsewhere = await describeLiveDatabase(install, gcloud(both).run, "10.99.0.1");
      expect(elsewhere).toEqual({
        ok: false,
        error: `project acme has 2 Cloud SQL instances named caelo-production-pg* (${PRIMARY} at 10.20.0.3 / ${HOST}; caelo-production-pg-clone at 10.20.0.9), and the admin connects to 10.99.0.1, which is none of their addresses. The update sized no connection pool and changed nothing. The live one is the instance whose address the admin service's ADMIN_DATABASE_URL names (Google Cloud console → Cloud Run → the admin service → Variables). If the other is a copy that is no longer needed (a clone, a restore test), delete it and start the update again; otherwise report this at https://github.com/caelo-cms/caelo-cms/issues.`,
      });
      const unread = await describeLiveDatabase(install, gcloud(both).run, null);
      expect(!unread.ok && unread.error).toContain(
        "and the admin's ADMIN_DATABASE_URL could not be read to tell which.",
      );
    });
  });

  it("says what failed when the instance cannot be found or read", async () => {
    const none = await describeLiveDatabase(install, async () => ok(""), null);
    expect(!none.ok && none.error).toBe(
      "Could not find the caelo-production-pg* Cloud SQL instance in project acme",
    );
    const denied = await describeLiveDatabase(
      install,
      async (args) => (args[2] === "list" ? ok("pg-1\n") : fail("ERROR: PERMISSION_DENIED\n")),
      null,
    );
    expect(!denied.ok && denied.error).toBe(
      "Could not read the Cloud SQL instance pg-1: ERROR: PERMISSION_DENIED",
    );
  });
});
