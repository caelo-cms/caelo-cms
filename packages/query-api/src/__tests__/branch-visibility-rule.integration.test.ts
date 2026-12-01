// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — `seesEveryBranch` (branch-access.ts) answers without the
 * database for the callers `caelo_branch_visible` lets see every branch.
 * This holds the two in step: for each such caller the SQL function says
 * "visible" for a branch that does not even exist, and for the callers the
 * shortcut does not cover it says "not found" there, so the shortcut never
 * answers where the rule would refuse.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ExecutionContext } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { seesEveryBranch } from "../branch-access.js";
import { DatabaseAdapter } from "../index.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB urls required");

const NO_SUCH_BRANCH = "5d1b9a52-0c1f-4d8e-9d3a-0e6f6f1c1853";
const base = { actorId: "00000000-0000-0000-0000-00000000ffff", requestId: "i1853-rule" };
const callers: readonly ExecutionContext[] = [
  { ...base, actorKind: "system" },
  { ...base, actorKind: "system", chatTaskId: "7a0b3c44-2f0e-4a53-8a35-5a7d0a2e1853" },
  { ...base, actorKind: "plugin", pluginId: "0f4f6f0a-6a3e-4c0b-9b0e-3c1d2e3f1853" },
  { ...base, actorKind: "ai" },
  { ...base, actorKind: "ai", chatTaskId: "7a0b3c44-2f0e-4a53-8a35-5a7d0a2e1853" },
  { ...base, actorKind: "human" },
];

let adapter: DatabaseAdapter;

beforeAll(() => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    poolMax: 2,
  });
});

afterAll(async () => {
  await adapter.close();
});

describe("branch visibility: the shortcut and the SQL rule (#1853)", () => {
  it("agree for every kind of caller on a branch nobody owns", async () => {
    const verdicts: { kind: string; task: boolean; shortcut: boolean; rule: boolean }[] = [];
    for (const ctx of callers) {
      // The adapter sets the session vars of `ctx`; the function reads them.
      const rule = await adapter.withAdminTransaction(ctx, async (tx) => {
        const rows = (await tx.execute(
          sql`SELECT caelo_branch_visible(${NO_SUCH_BRANCH}::uuid) AS visible`,
        )) as unknown as { visible: boolean }[];
        return rows[0]?.visible === true;
      });
      verdicts.push({
        kind: ctx.actorKind,
        task: ctx.chatTaskId !== undefined,
        shortcut: seesEveryBranch(ctx),
        rule,
      });
    }
    // Where the shortcut answers, the rule answers the same; where the
    // rule refuses this branch, the shortcut stays out of it.
    for (const v of verdicts) expect({ ...v, shortcut: v.rule }).toEqual(v);
    expect(
      verdicts.filter((v) => v.shortcut).map((v) => `${v.kind}${v.task ? "+task" : ""}`),
    ).toEqual(["system", "system+task", "plugin", "ai"]);
  });
});
