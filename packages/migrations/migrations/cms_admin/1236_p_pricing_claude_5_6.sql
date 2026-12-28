-- SPDX-License-Identifier: MPL-2.0
--
-- 1236 — Claude Sonnet 5.6 and Opus 5.6 pricing for the model catalog.
--
-- Standard list prices per MTok from
-- https://platform.claude.com/docs/en/about-claude/pricing.md
-- (fetched 2026-12-28):
--   claude-sonnet-5-6  input $2, output $10, cache read $0.10,
--                      5-minute cache write $2.50
--   claude-opus-5-6    input $4, output $20, cache read $0.20,
--                      5-minute cache write $5.00
-- The page lists no long-prompt surcharge for either model; the standard
-- rates apply across the 1M-token context window. Cache writes are 1.25x input.
--
-- Values are microcents (1e-8 USD) PER 1K TOKENS.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

INSERT INTO ai_pricing
  (provider, model, operation_type,
   input_microcents, output_microcents, cached_microcents, cache_creation_microcents,
   effective_from, valid_from, valid_to)
VALUES
  ('anthropic', 'claude-sonnet-5-6', 'text',
   200000, 1000000, 10000, 250000,
   '2026-01-01T00:00:00Z', NULL, NULL),
  ('anthropic', 'claude-opus-5-6', 'text',
   400000, 2000000, 20000, 500000,
   '2026-01-01T00:00:00Z', NULL, NULL)
ON CONFLICT (provider, model, operation_type, effective_from) DO NOTHING; -- an Owner's row stays

COMMIT;
