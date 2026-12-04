// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — `seesEveryBranch` (branch-access.ts) answers without the
 * database for the callers `caelo_branch_visible` lets see every branch.
 * This holds the two in step: for each such caller the SQL function says
 * "visible" for a branch that does not even exist, and for the callers the
 * shortcut does not cover it says "not found" there, so the shortcut never
 * answers where the rule would refuse.
 *
 * Two more things tie them together. The function's body is pinned: a
 * redefinition (say, as "everything but archived branches") fails here
 * with what to do, whichever cases it would still pass. And the parity
 * runs against real branches in every state a branch can be in, not only
 * against an id nobody owns.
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

/**
 * md5 of `caelo_branch_visible`'s body as migration 0770 wrote it. When
 * this changes, read the new body and re-derive `seesEveryBranch`: it may
 * answer only for callers the function admits for EVERY branch without
 * reading the branch. Then record the new value.
 */
const RULE_BODY_MD5 = "ad120b3c25c13a4dd331718260105c0b";

const OTHER_PERSON = "6c0a1f7e-9a41-4f0b-8f6e-2d3c4b5a1853";
/** Branches of another person's chats, one per state a branch can be in. */
const BRANCHES = {
  open: "a1000000-0000-4000-8000-000000001853",
  archived: "a2000000-0000-4000-8000-000000001853",
  discarded: "a3000000-0000-4000-8000-000000001853",
  published: "a4000000-0000-4000-8000-000000001853",
  migration: "a5000000-0000-4000-8000-000000001853",
} as const;
const SYSTEM: ExecutionContext = { ...base, actorKind: "system" };

let adapter: DatabaseAdapter;

beforeAll(() => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    poolMax: 2,
  });
});

async function dropBranches(): Promise<void> {
  await adapter.withAdminTransaction(SYSTEM, async (tx) => {
    await tx.execute(sql`DELETE FROM chat_sessions WHERE created_by = ${OTHER_PERSON}::uuid`);
    await tx.execute(sql`DELETE FROM actors WHERE id = ${OTHER_PERSON}::uuid`);
  });
}

afterAll(async () => {
  await dropBranches();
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

  it("is derived from the rule as it is defined today", async () => {
    const body = await adapter.withAdminTransaction(SYSTEM, async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT md5(prosrc) AS body FROM pg_proc WHERE proname = 'caelo_branch_visible'`,
      )) as unknown as { body: string }[];
      return rows.map((r) => r.body);
    });
    if (body.length !== 1 || body[0] !== RULE_BODY_MD5) {
      throw new Error(
        `caelo_branch_visible was redefined (body md5 ${body.join(", ")}, recorded ${RULE_BODY_MD5}). ` +
          "Read its new body and re-derive seesEveryBranch (packages/query-api/src/branch-access.ts): " +
          "the shortcut may answer only for callers the function admits for every branch without reading the branch. " +
          "Then record the new md5 in this test.",
      );
    }
  });

  it("never answers where the rule refuses, for real branches in every state", async () => {
    await dropBranches();
    await adapter.withAdminTransaction(SYSTEM, async (tx) => {
      await tx.execute(sql`
        INSERT INTO actors (id, kind, display_name)
        VALUES (${OTHER_PERSON}::uuid, 'human', 'i1853 other person')`);
      await tx.execute(sql`
        INSERT INTO chat_sessions (title, created_by, chat_branch_id, branch_kind,
                                   archived_at, discarded_at, published_at)
        VALUES ('i1853 open', ${OTHER_PERSON}::uuid, ${BRANCHES.open}::uuid, 'experiment', NULL, NULL, NULL),
               ('i1853 archived', ${OTHER_PERSON}::uuid, ${BRANCHES.archived}::uuid, 'experiment', now(), NULL, NULL),
               ('i1853 discarded', ${OTHER_PERSON}::uuid, ${BRANCHES.discarded}::uuid, 'experiment', NULL, now(), NULL),
               ('i1853 published', ${OTHER_PERSON}::uuid, ${BRANCHES.published}::uuid, 'legacy', NULL, NULL, now()),
               ('i1853 migration', ${OTHER_PERSON}::uuid, ${BRANCHES.migration}::uuid, 'migration', NULL, NULL, NULL)`);
    });
    const draft = await adapter.withAdminTransaction(SYSTEM, async (tx) => {
      const rows = (await tx.execute(
        sql`SELECT branch_id::text AS id FROM site_draft WHERE id = 1`,
      )) as unknown as { id: string }[];
      return rows[0]?.id;
    });
    const branches: Record<string, string> = { ...BRANCHES, ...(draft ? { draft } : {}) };
    for (const ctx of callers) {
      for (const [state, branch] of Object.entries(branches)) {
        // Asked without the adapter's own gate in the way: the context
        // names no branch, the function is asked about this one.
        const rule = await adapter.withAdminTransaction(ctx, async (tx) => {
          const rows = (await tx.execute(
            sql`SELECT caelo_branch_visible(${branch}::uuid) AS visible`,
          )) as unknown as { visible: boolean }[];
          return rows[0]?.visible === true;
        });
        const who = `${ctx.actorKind}${ctx.chatTaskId ? "+task" : ""} on a ${state} branch`;
        // The shortcut says "visible" only where the rule does.
        if (seesEveryBranch(ctx)) expect(`${who}: ${rule}`).toBe(`${who}: true`);
        // Another person's branch stays closed to a human and to an AI in
        // a chat, so these cases can tell a rule that admits everyone.
        else if (state !== "draft") expect(`${who}: ${rule}`).toBe(`${who}: false`);
      }
    }
  });
});
