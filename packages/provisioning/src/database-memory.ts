// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — the memory of each adapter's database tier, for the memory half of
 * the connection budget (`@caelo-cms/shared` pool-budget-memory.ts).
 *
 * `max_connections` is a number the stacks set; a tier's memory is not, so
 * the budget has to be told it. Each managed provider names its tiers so
 * that the memory follows from the name (a Cloud SQL custom tier states it
 * outright, RDS and Azure sizes are fixed per family), and this file is
 * that mapping. A name it does not know is refused with the names it does:
 * a budget that guessed a tier's memory would size pools the server cannot
 * hold, which is the failure the budget exists to prevent.
 *
 * Self-hosted has no tier: Postgres is one container on a machine the
 * operator sizes, so its budget bounds connections alone
 * (docs/dev/connection-budget.md).
 */

import type { DatabaseMemory } from "@caelo-cms/shared";

/**
 * What reading a tier's memory gives: the memory, or why it is unknown.
 *
 * `error` is worded for someone choosing a tier (a stack at `pulumi
 * preview`). `kind` lets a caller that reads a running server word its own:
 * an update must not tell anyone to change a database that works
 * (upgrade/live-database.ts).
 */
export type DatabaseMemoryResult =
  | { readonly ok: true; readonly database: DatabaseMemory }
  | {
      readonly ok: false;
      readonly kind: "unknown-tier" | "unreadable-flag";
      readonly error: string;
    };

const GIB = 1024;

/** Where an operator reports a database tier this release does not know. */
export const REPORT_URL = "https://github.com/caelo-cms/caelo-cms/issues";

/**
 * Cloud SQL's shared-core tiers. db-f1-micro's shared_buffers is the value
 * a production instance reports (`SHOW shared_buffers`, 2026-12-01); the
 * other tiers get the budget's allowance.
 */
const CLOUD_SQL_SHARED_CORE: Readonly<Record<string, DatabaseMemory>> = {
  "db-f1-micro": { memoryMb: 614, sharedBuffersMb: 128 },
  "db-g1-small": { memoryMb: 1740 },
};

/**
 * GiB of memory per vCPU of Cloud SQL's predefined machine families, as
 * Google's "Choose a machine series" and "About instance settings" pages
 * for Cloud SQL for PostgreSQL state them (read 2026-12-01).
 *
 * Not listed, because their tier names could not be confirmed there: the
 * C4 and C4D series of Enterprise Plus. Such an instance is refused by name
 * until a release adds it.
 */
const CLOUD_SQL_FAMILY_GIB_PER_VCPU: readonly (readonly [RegExp, number])[] = [
  // Enterprise Plus on N2: `db-perf-optimized-N-<vCPU>`, 8 GB per vCPU.
  [/^db-perf-optimized-N-(\d+)$/, 8],
  // Enterprise Plus on C4A (Arm): `db-c4a-highmem-<vCPU>`, 8 GB per vCPU.
  [/^db-c4a-highmem-(\d+)$/, 8],
  [/^db-n1-standard-(\d+)$/, 3.75],
  [/^db-n1-highmem-(\d+)$/, 6.5],
];

/**
 * Tiers whose memory is not their family's ratio: the largest N2 machine
 * has 864 GB for its 128 vCPUs (6.75 GB each).
 */
const CLOUD_SQL_TIER_GIB: Readonly<Record<string, number>> = {
  "db-perf-optimized-N-128": 864,
};

/**
 * MB per vCPU a custom N4 tier may state (`db-custom-N4-<vCPU>-<memory>`:
 * 2 to 8 GB per vCPU). The bounds confirm that the name's last number is
 * MB, as in `db-custom-<vCPU>-<memory MB>`.
 */
const CUSTOM_N4_MB_PER_VCPU = { min: 2 * 1024, max: 8 * 1024 } as const;

/** A bare `shared_buffers` value counts 8 kB pages (Postgres's unit for it). */
const SHARED_BUFFERS_PAGE_KB = 8;

/** kB per unit Postgres accepts on a memory setting. */
const MEMORY_UNIT_KB: Readonly<Record<string, number>> = {
  kB: 1,
  MB: 1024,
  GB: 1024 * 1024,
  TB: 1024 * 1024 * 1024,
};

/**
 * MB of a `shared_buffers` value as Postgres reads it: a bare number of
 * 8 kB pages, or a number with one of Postgres's memory units (`128MB`).
 * Null for anything else.
 */
export function sharedBuffersMb(value: string): number | null {
  const match = /^(\d+)\s*(kB|MB|GB|TB)?$/.exec(value.trim());
  if (!match) return null;
  const kb =
    Number(match[1]) * (match[2] ? (MEMORY_UNIT_KB[match[2]] ?? 0) : SHARED_BUFFERS_PAGE_KB);
  return kb > 0 ? Math.ceil(kb / 1024) : null;
}

/**
 * The memory of a Cloud SQL tier (`cloudSqlTier`).
 *
 * @param sharedBuffersFlag the instance's `shared_buffers` database flag
 *   when it sets one ({@link sharedBuffersMb}), which then replaces the
 *   tier's default.
 *
 * @example
 *   cloudSqlMemory("db-custom-2-7680")
 *   // → { ok: true, database: { memoryMb: 7680 } }
 */
export function cloudSqlMemory(tier: string, sharedBuffersFlag?: string): DatabaseMemoryResult {
  const tierMemory = cloudSqlTierMemory(tier);
  if (tierMemory === null) {
    return {
      ok: false,
      kind: "unknown-tier",
      error: `the Cloud SQL tier "${tier}" is not one whose memory this release knows, so the connection budget cannot be sized for it. Use db-f1-micro, db-g1-small, a custom tier (db-custom-<vCPU>-<memory MB> or db-custom-N4-<vCPU>-<memory MB>, whose name states its memory), db-perf-optimized-N-<vCPU> or db-c4a-highmem-<vCPU>. Another tier is not wrong, only unknown here: report its name at ${REPORT_URL}.`,
    };
  }
  if (sharedBuffersFlag === undefined) return { ok: true, database: tierMemory };
  const buffersMb = sharedBuffersMb(sharedBuffersFlag);
  if (buffersMb === null) {
    return {
      ok: false,
      kind: "unreadable-flag",
      error: `the Cloud SQL instance's shared_buffers flag is "${sharedBuffersFlag}", which is neither a number of 8 kB pages nor a size like 128MB`,
    };
  }
  return { ok: true, database: { memoryMb: tierMemory.memoryMb, sharedBuffersMb: buffersMb } };
}

function cloudSqlTierMemory(tier: string): DatabaseMemory | null {
  const sharedCore = CLOUD_SQL_SHARED_CORE[tier];
  if (sharedCore) return sharedCore;
  const custom = /^db-custom-(\d+)-(\d+)$/.exec(tier);
  if (custom) return { memoryMb: Number(custom[2]) };
  const customN4 = /^db-custom-N4-(\d+)-(\d+)$/.exec(tier);
  if (customN4) {
    const perVcpu = Number(customN4[2]) / Number(customN4[1]);
    return perVcpu >= CUSTOM_N4_MB_PER_VCPU.min && perVcpu <= CUSTOM_N4_MB_PER_VCPU.max
      ? { memoryMb: Number(customN4[2]) }
      : null;
  }
  const exact = CLOUD_SQL_TIER_GIB[tier];
  if (exact !== undefined) return { memoryMb: exact * GIB };
  for (const [pattern, gibPerVcpu] of CLOUD_SQL_FAMILY_GIB_PER_VCPU) {
    const match = pattern.exec(tier);
    if (match) return { memoryMb: Math.round(Number(match[1]) * gibPerVcpu * GIB) };
  }
  return null;
}

/** GiB of an RDS burstable class (`db.t3.*`, `db.t4g.*`) by size. */
const RDS_BURSTABLE_GIB: Readonly<Record<string, number>> = {
  micro: 1,
  small: 2,
  medium: 4,
  large: 8,
  xlarge: 16,
  "2xlarge": 32,
};

/** vCPUs of an RDS general-purpose or memory-optimised class by size. */
const RDS_SIZE_VCPU: Readonly<Record<string, number>> = {
  large: 2,
  xlarge: 4,
  "2xlarge": 8,
  "4xlarge": 16,
  "8xlarge": 32,
  "12xlarge": 48,
  "16xlarge": 64,
  "24xlarge": 96,
};

/**
 * The memory of an RDS instance class (`rdsInstanceClass`). RDS sets
 * `shared_buffers` to a quarter of the class's memory
 * (`{DBInstanceClassMemory/32768}` pages), which the result states.
 *
 * @example
 *   rdsMemory("db.t4g.small")
 *   // → { ok: true, database: { memoryMb: 2048, sharedBuffersMb: 512 } }
 */
export function rdsMemory(instanceClass: string): DatabaseMemoryResult {
  const match = /^db\.([a-z])(\d+[a-z]*)\.([0-9a-z]+)$/.exec(instanceClass);
  const family = match?.[1];
  const size = match?.[3] ?? "";
  let gib: number | undefined;
  if (family === "t") gib = RDS_BURSTABLE_GIB[size];
  // General purpose: 4 GiB per vCPU; memory optimised: 8.
  if (family === "m" || family === "r") {
    const vcpu = RDS_SIZE_VCPU[size];
    gib = vcpu === undefined ? undefined : vcpu * (family === "m" ? 4 : 8);
  }
  if (gib === undefined) {
    return {
      ok: false,
      kind: "unknown-tier",
      error: `the RDS instance class "${instanceClass}" is not one whose memory Caelo knows, so the connection budget cannot be sized for it. Use a db.t3 / db.t4g class (micro to 2xlarge) or a db.m* / db.r* class (large to 24xlarge).`,
    };
  }
  const memoryMb = gib * GIB;
  return { ok: true, database: { memoryMb, sharedBuffersMb: memoryMb / 4 } };
}

/** GiB of an Azure burstable SKU by name. */
const AZURE_BURSTABLE_GIB: Readonly<Record<string, number>> = {
  B1ms: 2,
  B2s: 4,
  B2ms: 8,
  B4ms: 16,
  B8ms: 32,
  B12ms: 48,
  B16ms: 64,
  B20ms: 80,
};

/**
 * The memory of an Azure Database for PostgreSQL flexible-server SKU
 * (`flexibleServerSku`): the burstable sizes by name, 4 GiB per vCore for
 * the general-purpose D series and 8 for the memory-optimised E series.
 *
 * @example
 *   azureFlexibleServerMemory("Standard_B2s")
 *   // → { ok: true, database: { memoryMb: 4096 } }
 */
export function azureFlexibleServerMemory(sku: string): DatabaseMemoryResult {
  const name = sku.replace(/^(GP|MO)_/, "").replace(/^Standard_/, "");
  const burstable = AZURE_BURSTABLE_GIB[name];
  if (burstable !== undefined) return { ok: true, database: { memoryMb: burstable * GIB } };
  const series = /^([DE])(\d+)[a-z]*(_v\d+)?$/.exec(name);
  if (series) {
    const gibPerVcore = series[1] === "D" ? 4 : 8;
    return { ok: true, database: { memoryMb: Number(series[2]) * gibPerVcore * GIB } };
  }
  return {
    ok: false,
    kind: "unknown-tier",
    error: `the flexible-server SKU "${sku}" is not one whose memory Caelo knows, so the connection budget cannot be sized for it. Use a burstable SKU (Standard_B1ms to Standard_B20ms), a general-purpose one (Standard_D<vCores>…) or a memory-optimised one (Standard_E<vCores>…).`,
  };
}

/** The memory, or the error thrown: for a stack, which fails at `pulumi preview`. */
export function requireDatabaseMemory(result: DatabaseMemoryResult): DatabaseMemory {
  if (!result.ok) throw new Error(`pool budget: ${result.error}`);
  return result.database;
}
