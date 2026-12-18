// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — `deploy.stage_route`: whether a Stage of these chats runs in
 * the caller's request or in a build carrier (build-carrier/stage-route.ts
 * decides, from the facts this op reads).
 *
 * Read-only and bounded: one staging target, its newest Stage, the record's
 * state row, the chats' pending entities, the target's waiting keys (at
 * most {@link MAX_KEYS}), the main line's changes the Stage has not drained
 * yet, and the pages that read them, counted up to the render job's
 * threshold. Nothing is merged or drained: the Stage does that after.
 */

import {
  defineOperation,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { siteKeyOf } from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  decideStageRoute,
  RENDER_JOB_FROM_PAGES,
  type StageRouteFacts,
} from "../build-carrier/stage-route.js";
import { loadChatBinding } from "../draft.js";
import { undrainedStageKeys } from "../stage/build-record.js";

/** Waiting keys read at most; more is a change too large to estimate. */
const MAX_KEYS = 5000;

/** Keys asked of the record in one statement. */
const KEYS_PER_STATEMENT = 500;

/**
 * The keys a pending entity of a chat's branch reaches the pages through,
 * by its kind; null: a change the record does not follow page by page.
 * A page reaches itself, the pages that show its face and the pages that
 * link to it.
 */
function pendingKeys(kind: string, id: string): readonly string[] | null {
  switch (kind) {
    case "page":
      return [`page:${id}`, `entry:${id}`, `target:${id}`];
    case "pageLayout":
      return [`page:${id}`];
    case "contentInstance":
      return [`instance:${id}`];
    case "module":
      return [`module:${id}`];
    case "list":
      return [`list:${id}`, "lists:*"];
    default:
      return null;
  }
}

/** The release, render code and render epoch the record must have been made with. */
function codeParts(): Readonly<Record<string, string>> {
  const { parts } = siteKeyOf({
    target: null,
    settings: null,
    theme: null,
    plugins: null,
    media: null,
  });
  return { epoch: parts.epoch ?? "", release: parts.release ?? "", code: parts.code ?? "" };
}

/**
 * Pages of `targetId`'s record that read one of `keys`, counted up to
 * `cap`, together with `pageIds` (pages a key names directly). A page
 * that reads a key of a group is counted by the group's size as the
 * committed Stage recorded it (`groupPages`; the record's page rows are
 * in the store, record-segments.ts): an estimate, as a page that reads a
 * key of its own as well is counted twice.
 */
async function readersUpTo(
  tx: TransactionRunner,
  targetId: string,
  keys: readonly string[],
  pageIds: ReadonlySet<string>,
  groupPages: Readonly<Record<string, number>>,
  cap: number,
): Promise<number> {
  const found = new Set(pageIds);
  const groups = new Set<string>();
  let inGroups = 0;
  for (let at = 0; at < keys.length && found.size + inGroups < cap; at += KEYS_PER_STATEMENT) {
    const slice = keys.slice(at, at + KEYS_PER_STATEMENT);
    // The record's own lookup by key (stage/pipeline/record.ts readersOf):
    // the key alone behind a fence, then the target and the generation.
    const rows = (await tx.execute(sql`
      SELECT o.page_id::text AS page_id FROM (
        SELECT k.target_id, k.page_id, k.gen_to FROM stage_pipeline_keys k
        WHERE k.key = ANY(${textArray(slice)}) OFFSET 0
      ) o
      WHERE o.target_id = ${targetId}::uuid AND o.gen_to IS NULL
      LIMIT ${cap}
    `)) as unknown as { page_id: string }[];
    for (const r of rows) found.add(r.page_id);
    const named = (await tx.execute(sql`
      SELECT DISTINCT g.hash FROM stage_pipeline_group_keys g
      WHERE g.target_id = ${targetId}::uuid AND g.key = ANY(${textArray(slice)})
    `)) as unknown as { hash: string }[];
    for (const { hash } of named) {
      if (groups.has(hash)) continue;
      groups.add(hash);
      inGroups += groupPages[hash] ?? 0;
    }
  }
  return Math.min(found.size + inGroups, cap);
}

export const stageRouteOp = defineOperation({
  name: "deploy.stage_route",
  readOnly: true,
  readScope: "request",
  // Why system-only: a step of a Stage's request (build-carrier/carry.ts),
  // run before the Stage merges; it reads build bookkeeping no person or
  // agent asks for.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      // As many as a Stage takes (stageOrderInputSchema has no upper bound:
      // "Stage all" may select every open chat).
      chatSessionIds: z.array(z.string().uuid()).min(1),
      rebuildAll: z.boolean(),
      onPipeline: z.boolean(),
    })
    .strict(),
  output: z.object({
    inRequest: z.boolean(),
    why: z.string(),
  }),
  handler: async (_ctx, input, tx) => {
    const targets = (await tx.execute(sql`
      SELECT id::text AS id FROM deploy_targets WHERE env = 'staging' LIMIT 2
    `)) as unknown as { id: string }[];
    const targetId = targets.length === 1 ? (targets[0]?.id ?? null) : null;
    const facts: { -readonly [K in keyof StageRouteFacts]: StageRouteFacts[K] } = {
      stagingTargets: targets.length,
      lastStagedPages: null,
      pendingPages: 0,
      rebuildAll: input.rebuildAll,
      onPipeline: input.onPipeline,
      recordUnusable: null,
      unfollowed: null,
      readers: 0,
    };
    if (targetId === null) return ok(decideStageRoute(facts));

    // deploy_runs_target_idx (target_id, started_at DESC): the newest only.
    const last = (
      (await tx.execute(sql`
        SELECT id::text AS id, page_count FROM deploy_runs
         WHERE target_id = ${targetId}::uuid AND status = 'succeeded' AND build_id IS NOT NULL
         ORDER BY started_at DESC LIMIT 1
      `)) as unknown as { id: string; page_count: number | null }[]
    )[0];
    facts.lastStagedPages = last ? (last.page_count ?? null) : null;

    // The chats' branches and what waits on them.
    const branches = new Set<string>();
    for (const id of input.chatSessionIds) {
      const binding = await loadChatBinding(tx, id);
      if (binding) branches.add(binding.branchId);
    }
    const pending = (await tx.execute(sql`
      SELECT entity_kind, entity_id::text AS entity_id FROM draft_pending_entities
       WHERE chat_branch_id = ANY(${uuidArray([...branches])})
       LIMIT ${MAX_KEYS + 1}
    `)) as unknown as { entity_kind: string; entity_id: string }[];
    facts.pendingPages = pending.filter((p) => p.entity_kind === "page").length;
    if (facts.lastStagedPages === null) return ok(decideStageRoute(facts));

    const keys = new Set<string>();
    const pageIds = new Set<string>();
    const note = (key: string): void => {
      if (key.startsWith("full:"))
        facts.unfollowed ??= `a change waiting for the Stage builds every page (${key.slice(5)})`;
      else if (key.startsWith("page:")) pageIds.add(key.slice(5));
      else keys.add(key);
    };
    if (pending.length > MAX_KEYS)
      facts.unfollowed = "the chats hold more changes than are estimated";
    for (const p of pending) {
      const reached = pendingKeys(p.entity_kind, p.entity_id);
      if (reached === null) {
        facts.unfollowed ??=
          p.entity_kind === "theme"
            ? "a theme change reaches every page"
            : `a change of kind ${p.entity_kind} is not followed page by page`;
      } else for (const k of reached) note(k);
    }

    // What the main line changed since the last Stage: the keys drained
    // already, and the changes not drained yet.
    const stored = (await tx.execute(sql`
      SELECT key FROM stage_changed_keys WHERE target_id = ${targetId}::uuid LIMIT ${MAX_KEYS + 1}
    `)) as unknown as { key: string }[];
    if (stored.length > MAX_KEYS) facts.unfollowed ??= "more changes wait than are estimated";
    for (const r of stored) note(r.key);
    const undrained = await undrainedStageKeys(tx, targetId);
    if (undrained === null) {
      facts.unfollowed ??= "the changes made since the last Stage cannot be told exactly";
    } else for (const k of undrained) note(k);

    if (input.onPipeline) {
      const state = (
        (await tx.execute(sql`
          SELECT gen::text AS gen, run_id::text AS run_id, site_key_parts,
                 coalesce(facts->'groupPages', '{}'::jsonb) AS group_pages,
                 (facts->'segments'->'record') IS NOT NULL AS has_rows
            FROM stage_pipeline_state WHERE target_id = ${targetId}::uuid
        `)) as unknown as {
          gen: string;
          run_id: string | null;
          site_key_parts: Record<string, string>;
          group_pages: Record<string, number>;
          has_rows: boolean | null;
        }[]
      )[0];
      const now = codeParts();
      if (!state || state.gen === "0" || state.run_id === null) {
        facts.recordUnusable = "no Stage has a record to plan from yet";
      } else if (state.has_rows !== true) {
        facts.recordUnusable = "the record keeps its page rows in an earlier form";
      } else if (state.run_id !== last?.id) {
        facts.recordUnusable = "the record describes another build than the one staging serves";
      } else if (Object.entries(now).some(([k, v]) => state.site_key_parts[k] !== v)) {
        facts.recordUnusable = "Caelo was updated since the last Stage";
      } else if (facts.unfollowed === null) {
        facts.readers = await readersUpTo(
          tx,
          targetId,
          [...keys],
          pageIds,
          state.group_pages,
          RENDER_JOB_FROM_PAGES,
        );
      }
    }
    return ok(decideStageRoute(facts));
  },
});
