-- SPDX-License-Identifier: MPL-2.0
-- caelo:no-transaction
--
-- 0990 — the AI turns that loaded a skill, by time.
--
-- Live Edit offers a newly activated plugin's workflows as chips in a new
-- chat until a chat has used them. "Used" is what the chat already
-- records: an assistant turn whose `tool_calls` holds a `load_skill` call
-- naming the skill (`skills.loaded_in_chats`). That read looks at the
-- turns since the workflow went active, at most 14 days, across every
-- chat; chat_messages has no index on created_at alone, so without this
-- one it would scan every message ever written. Partial: only the few
-- assistant turns that loaded a skill are indexed, and the op's WHERE
-- repeats the predicate as a literal so the planner can prove it.
--
-- CONCURRENTLY, like 0463: chat_messages grows with every turn, and a plain
-- CREATE INDEX would hold its writes for the whole build. Dropped first so
-- a re-run after an interrupted build replaces the INVALID index it left.

DROP INDEX CONCURRENTLY IF EXISTS chat_messages_skill_loads_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY chat_messages_skill_loads_idx
  ON chat_messages (created_at)
  WHERE role = 'assistant' AND tool_calls @> '[{"name": "load_skill"}]'::jsonb;
