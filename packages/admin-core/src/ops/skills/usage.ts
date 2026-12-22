// SPDX-License-Identifier: MPL-2.0

/**
 * Which skills a chat has already used. Live Edit offers a newly activated
 * plugin's workflows as chips in a new chat until a chat used any of its
 * skills (apps/admin `lib/server/plugin-workflows.ts`); this op
 * answers "used" from what every chat already records — an assistant turn's
 * `tool_calls` holding a `load_skill` call that names the skill — instead
 * of a counter of its own that every load would have to write.
 */

import { defineOperation, textArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** The most slugs one call asks about: Live Edit asks only for workflows activated in the last days. */
const MAX_SLUGS = 50;

/**
 * `skills.loaded_in_chats` — the subset of `slugs` that any chat loaded
 * with `load_skill` at or after `since`.
 *
 * Each slug stops at its first matching turn. The read is bounded by
 * `since`: only the turns that loaded a skill since then are looked at, on
 * the partial index `chat_messages_skill_loads_idx` (migration 0990), whose
 * predicate the WHERE repeats as a literal so the planner can use it.
 * Loads through the Power-MCP are not chat turns and are not counted: an
 * external agent's work does not show the operator the plugin.
 */
export const skillsLoadedInChatsOp = defineOperation({
  name: "skills.loaded_in_chats",
  readOnly: true,
  // What the request names: these slugs, and the skill loads since `since`.
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      slugs: z.array(z.string().min(1).max(120)).min(1).max(MAX_SLUGS),
      /** Loads before this instant are not looked at (ISO 8601). */
      since: z.string().datetime({ offset: true }),
    })
    .strict(),
  output: z.object({ loaded: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT s.slug
      FROM unnest(${textArray([...new Set(input.slugs)])}) AS s(slug)
      WHERE EXISTS (
        SELECT 1 FROM chat_messages m
        WHERE m.role = 'assistant'
          AND m.tool_calls @> '[{"name": "load_skill"}]'::jsonb
          AND m.created_at >= ${input.since}::timestamptz
          AND m.tool_calls @> jsonb_build_array(jsonb_build_object(
                'name', 'load_skill',
                'arguments', jsonb_build_object('slugs', jsonb_build_array(s.slug))))
      )
      ORDER BY s.slug
    `)) as unknown as { slug: string }[];
    return ok({ loaded: rows.map((r) => r.slug) });
  },
});
