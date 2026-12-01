// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1852 — a Stage's read of what is pending costs what is pending,
 * not what earlier Stages merged.
 *
 * The planner takes a branch for far more pending snapshot headers than it
 * has: it multiplies "the headers of this branch" by "the headers with
 * `staged_at IS NULL`", and every main-line header (a plugin writing its
 * own rows) is that too. On searchVIU (2026-12-01) it expected 12,087
 * pending headers on the shared draft where 52 were pending, joined the
 * snapshot tables whole for them (cost 506,001, compiled by JIT), and did
 * so at every classify, merge and undo of every Stage.
 *
 * The fixture is that shape in small (rows-read/history-shape.ts): a
 * draft with a few pending changes and thousands of staged ones, and a
 * main line of plugin writes. The selection of a Stage must read no
 * snapshot table whole: `pg_stat_xact_user_tables` counts the scans of the
 * transaction that asked. That holds by the statement's shape (one index
 * lookup per pending header and table, #1853), not by the planner's
 * arithmetic.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { draftStageSelection, type PendingHeader, pendingHeaders } from "../draft.js";
import { registerAdminOps } from "../register.js";
import {
  type FixtureRefs,
  type FixtureSize,
  growFixture,
  growHistory,
  removeFixtureDeployTarget,
} from "./rows-read/fixture.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "i1852-pending-headers",
};

/** 300 pages, 120 pending changes (20 of them the measured chat's), 3,000 staged page edits. */
const SIZE: FixtureSize = {
  pages: 300,
  pending: 120,
  chats: 4,
  lists: 2,
  media: 2,
  pluginRows: 10,
  staged: 3_000,
};

let adapter: DatabaseAdapter;
let refs: FixtureRefs;

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const deps = { adapter, registry, adminUrl: ADMIN_URL };
  await growFixture(deps, SIZE);
  // Three times searchVIU's closed history per page: 48,000 main-line
  // headers (most of them plugin writes), 73,000 staged ones on the
  // draft, 150,000 content-instance states.
  refs = await growHistory(deps, { name: "closed", factor: 3, pending: false }, SIZE);
}, 600_000);

afterAll(async () => {
  await removeFixtureDeployTarget(ADMIN_URL);
  await adapter.close();
});

describe("#1852 — a Stage's selection reads what is pending", () => {
  it("selects a chat's pending headers without reading any snapshot table whole", async () => {
    const result = await adapter.withAdminTransaction(SYSTEM, async (tx) => {
      const selection = await draftStageSelection(tx, refs.chatBranchId, [refs.chatSessionId]);
      const scans = (await tx.execute(sql`
        SELECT relname, seq_scan::int AS scans, seq_tup_read::int AS rows
          FROM pg_stat_xact_user_tables
         WHERE relname ~ '_snapshots$' AND relname <> 'site_snapshots' AND seq_tup_read > 1000
      `)) as unknown as { relname: string; scans: number; rows: number }[];
      // Counted after the scans were read: the count itself scans.
      const sizes = (await tx.execute(sql`
        SELECT count(*)::int AS instances FROM content_instance_snapshots
      `)) as unknown as { instances: number }[];
      return { selection, scans, instances: sizes[0]?.instances ?? 0 };
    });
    // The fixture holds a history worth scanning, and the chat a selection.
    expect(result.instances).toBeGreaterThan(140_000);
    expect(result.selection.headerIds.length).toBeGreaterThanOrEqual(20);
    // By construction, not by the planner's arithmetic: each header looks
    // its entities up in every table. (For a table of a few rows, or an
    // empty one, that lookup is a scan of its one page: a thousand rows in
    // all is the allowance for those.)
    expect(result.scans).toEqual([]);
  });
  // The read has two forms: index lookups up to a limit of headers, the
  // planner's choice above it. Both must return the same headers with the
  // same entities, in the same order, and so must the two sides of the
  // limit itself.
  it("returns the same headers and entities from both reads, and on both sides of the limit", async () => {
    const read = (limit?: number) =>
      adapter.withAdminTransaction(SYSTEM, (tx) => pendingHeaders(tx, refs.chatBranchId, limit));
    const sorted = (headers: PendingHeader[]) =>
      headers.map((h) => ({ ...h, keys: [...h.keys].sort() }));
    const lookups = sorted(await read());
    expect(lookups.length).toBeGreaterThanOrEqual(100);
    expect(lookups.some((h) => h.keys.length > 0)).toBe(true);
    // Every header's entities by the planner's read (limit 0), then with
    // the limit exactly at the number of headers and one below it.
    expect(sorted(await read(0))).toEqual(lookups);
    expect(sorted(await read(lookups.length))).toEqual(lookups);
    expect(sorted(await read(lookups.length - 1))).toEqual(lookups);
  });
});
