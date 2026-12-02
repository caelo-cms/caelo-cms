// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — each provider's database tiers and their memory
 * (database-memory.ts): what the connection budget counts against.
 */

import { describe, expect, it } from "bun:test";
import {
  azureFlexibleServerMemory,
  cloudSqlMemory,
  rdsMemory,
  requireDatabaseMemory,
  sharedBuffersMb,
} from "./database-memory.js";

const mb = (result: ReturnType<typeof cloudSqlMemory>) =>
  result.ok ? result.database : result.error;

describe("Cloud SQL tiers", () => {
  it("knows the shared-core tiers; db-f1-micro with the shared_buffers it runs", () => {
    expect(mb(cloudSqlMemory("db-f1-micro"))).toEqual({ memoryMb: 614, sharedBuffersMb: 128 });
    expect(mb(cloudSqlMemory("db-g1-small"))).toEqual({ memoryMb: 1740 });
  });

  it("reads a custom tier's memory from its name", () => {
    expect(mb(cloudSqlMemory("db-custom-1-3840"))).toEqual({ memoryMb: 3840 });
    expect(mb(cloudSqlMemory("db-custom-4-15360"))).toEqual({ memoryMb: 15360 });
  });

  it("knows the predefined families by vCPU", () => {
    expect(mb(cloudSqlMemory("db-perf-optimized-N-2"))).toEqual({ memoryMb: 16384 });
    expect(mb(cloudSqlMemory("db-perf-optimized-N-8"))).toEqual({ memoryMb: 65536 });
    expect(mb(cloudSqlMemory("db-n1-standard-1"))).toEqual({ memoryMb: 3840 });
    expect(mb(cloudSqlMemory("db-n1-highmem-2"))).toEqual({ memoryMb: 13312 });
  });

  it("takes the instance's shared_buffers flag (8 kB pages) over the tier's default", () => {
    // 32768 pages = 256 MB.
    expect(mb(cloudSqlMemory("db-f1-micro", "32768"))).toEqual({
      memoryMb: 614,
      sharedBuffersMb: 256,
    });
    expect(mb(cloudSqlMemory("db-custom-2-7680", "327680"))).toEqual({
      memoryMb: 7680,
      sharedBuffersMb: 2560,
    });
    // … or a size with one of Postgres's memory units.
    expect(mb(cloudSqlMemory("db-f1-micro", "128MB"))).toEqual({
      memoryMb: 614,
      sharedBuffersMb: 128,
    });
    expect(sharedBuffersMb("16384")).toBe(128);
    expect(sharedBuffersMb("131072kB")).toBe(128);
    expect(sharedBuffersMb("2GB")).toBe(2048);
    expect(sharedBuffersMb(" 256 MB ")).toBe(256);
    for (const bad of ["", "0", "lots", "128mb", "1.5GB", "-1"]) {
      expect(sharedBuffersMb(bad)).toBeNull();
    }
    expect(mb(cloudSqlMemory("db-f1-micro", "lots"))).toBe(
      'the Cloud SQL instance\'s shared_buffers flag is "lots", which is neither a number of 8 kB pages nor a size like 128MB',
    );
  });

  it("knows the Enterprise Plus families Google's machine-series page lists", () => {
    // N2: 8 GB per vCPU, except the largest (864 GB for 128 vCPUs).
    expect(mb(cloudSqlMemory("db-perf-optimized-N-2"))).toEqual({ memoryMb: 16 * 1024 });
    expect(mb(cloudSqlMemory("db-perf-optimized-N-96"))).toEqual({ memoryMb: 768 * 1024 });
    expect(mb(cloudSqlMemory("db-perf-optimized-N-128"))).toEqual({ memoryMb: 864 * 1024 });
    // C4A: 8 GB per vCPU, 2 to 72 vCPUs.
    expect(mb(cloudSqlMemory("db-c4a-highmem-2"))).toEqual({ memoryMb: 16 * 1024 });
    expect(mb(cloudSqlMemory("db-c4a-highmem-72"))).toEqual({ memoryMb: 576 * 1024 });
  });

  it("reads a custom N4 tier's memory from its name, within the series' 2 to 8 GB per vCPU", () => {
    expect(mb(cloudSqlMemory("db-custom-N4-2-8192"))).toEqual({ memoryMb: 8192 });
    expect(mb(cloudSqlMemory("db-custom-N4-80-655360"))).toEqual({ memoryMb: 655360 });
    // A last number that is no MB count of this series is not guessed at.
    expect(cloudSqlMemory("db-custom-N4-2-8").ok).toBe(false);
    expect(cloudSqlMemory("db-custom-N4-2-32768").ok).toBe(false);
  });

  it("refuses a tier it cannot size: unknown here, not wrong, with where to report it", () => {
    const unknown = cloudSqlMemory("db-zz-standard-4");
    expect(unknown).toEqual({
      ok: false,
      kind: "unknown-tier",
      error:
        'the Cloud SQL tier "db-zz-standard-4" is not one whose memory this release knows, so the connection budget cannot be sized for it. Use db-f1-micro, db-g1-small, a custom tier (db-custom-<vCPU>-<memory MB> or db-custom-N4-<vCPU>-<memory MB>, whose name states its memory), db-perf-optimized-N-<vCPU> or db-c4a-highmem-<vCPU>. Another tier is not wrong, only unknown here: report its name at https://github.com/caelo-cms/caelo-cms/issues.',
    });
    expect(() => requireDatabaseMemory(unknown)).toThrow(/^pool budget: the Cloud SQL tier/);
    expect(cloudSqlMemory("db-f1-micro", "lots")).toMatchObject({ kind: "unreadable-flag" });
  });
});

describe("RDS instance classes", () => {
  it("knows the burstable classes, with RDS's shared_buffers of a quarter", () => {
    expect(mb(rdsMemory("db.t4g.micro"))).toEqual({ memoryMb: 1024, sharedBuffersMb: 256 });
    expect(mb(rdsMemory("db.t4g.small"))).toEqual({ memoryMb: 2048, sharedBuffersMb: 512 });
    expect(mb(rdsMemory("db.t3.medium"))).toEqual({ memoryMb: 4096, sharedBuffersMb: 1024 });
  });

  it("sizes general-purpose and memory-optimised classes by vCPU", () => {
    expect(mb(rdsMemory("db.m6g.large"))).toEqual({ memoryMb: 8192, sharedBuffersMb: 2048 });
    expect(mb(rdsMemory("db.m7i.2xlarge"))).toEqual({ memoryMb: 32768, sharedBuffersMb: 8192 });
    expect(mb(rdsMemory("db.r6gd.xlarge"))).toEqual({ memoryMb: 32768, sharedBuffersMb: 8192 });
  });

  it("refuses a class it cannot size", () => {
    expect(mb(rdsMemory("db.x2g.large"))).toContain('"db.x2g.large" is not one whose memory');
    expect(mb(rdsMemory("db.t4g.nano"))).toContain("Use a db.t3 / db.t4g class");
    expect(mb(rdsMemory("t4g.small"))).toContain("not one whose memory");
  });
});

describe("Azure flexible-server SKUs", () => {
  it("knows the burstable SKUs by name", () => {
    expect(mb(azureFlexibleServerMemory("Standard_B1ms"))).toEqual({ memoryMb: 2048 });
    expect(mb(azureFlexibleServerMemory("Standard_B2s"))).toEqual({ memoryMb: 4096 });
    expect(mb(azureFlexibleServerMemory("Standard_B2ms"))).toEqual({ memoryMb: 8192 });
  });

  it("sizes the D and E series by vCore, with or without a tier prefix", () => {
    expect(mb(azureFlexibleServerMemory("Standard_D2s_v3"))).toEqual({ memoryMb: 8192 });
    expect(mb(azureFlexibleServerMemory("GP_Standard_D4ds_v5"))).toEqual({ memoryMb: 16384 });
    expect(mb(azureFlexibleServerMemory("Standard_E2ads_v5"))).toEqual({ memoryMb: 16384 });
  });

  it("refuses a SKU it cannot size", () => {
    expect(mb(azureFlexibleServerMemory("Standard_B3xs"))).toContain(
      '"Standard_B3xs" is not one whose memory',
    );
  });
});
