-- SPDX-License-Identifier: MPL-2.0
--
-- 1188 — the journal's and the draft head's trigger copies return without
-- a cached plan (issue #1971).
--
-- PL/pgSQL compiles a trigger function once per TRIGGER, and every
-- connection keeps each copy with a cached plan for every expression the
-- copy ran (0885). `RETURN NULL` is such an expression: PL/pgSQL plans the
-- `NULL` and keeps the plan, about 8 kB per copy with its query tree and
-- SPI plan. `RETURN NEW` returns a variable, which needs no plan. Both
-- functions run only as AFTER ... FOR EACH STATEMENT triggers, whose result
-- Postgres ignores (plpgsql_exec_trigger returns NULL for a statement-level
-- trigger whatever the function returned), and NEW is empty there: the
-- triggers do exactly what they did.
--
-- Measured (backend-memory.integration.test.ts, a seeded and analyzed site,
-- 305 tables and 571 triggers read and fired once): a connection held
-- 37.04 MB before, 34.74 MB after this for the journal alone; the kernel
-- counted 2.6 MB less for the process. The journal is attached four times
-- to every journaled table (416 triggers with every shipped plugin), so the
-- plan was kept up to 416 times per connection.
--
-- Same triggers, same arguments, same rows. Expand-only (#696): the
-- previous image runs against the same triggers.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

/**
 * The generic journal trigger (statement level, transition tables),
 * attached by caelo_journal_attach. Arguments: see caelo_journal_statement.
 *
 * Keep this body small: PL/pgSQL compiles it once per trigger and every
 * connection keeps each copy (0885). Logic that does not need the
 * transition tables belongs in caelo_journal_statement. It returns NEW, not
 * NULL: the result of a statement-level trigger is ignored, and a variable
 * costs no cached plan (1188).
 */
CREATE OR REPLACE FUNCTION caelo_journal_rows() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  -- A statement that touched no row (an UPDATE or DELETE whose WHERE
  -- matched nothing) changed nothing: skip building and planning the
  -- dynamic insert, the most expensive part of the trigger. Each check
  -- names one transition table only: an expression is planned whole, and
  -- a trigger has only the transition tables of its own event.
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NOT EXISTS (SELECT 1 FROM new_rows) THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM old_rows) THEN RETURN NEW; END IF;
  END IF;
  EXECUTE caelo_journal_statement(TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME,
    TG_ARGV[0], TG_ARGV[1], TG_ARGV[2], TG_ARGV[3], TG_ARGV[4], TG_ARGV[5], TG_ARGV[6], TG_ARGV[7]);
  RETURN NEW;
END
$fn$;

/**
 * Maintainer on each snapshot table (statement level, transition tables).
 * TG_ARGV: kind, entity column, sub-key template (caelo_draft_head_tables).
 * Same behaviour as 0860; the statements are built outside the body, which
 * PL/pgSQL compiles once per trigger (0885), and it returns NEW for the
 * reason caelo_journal_rows does (1188).
 */
CREATE OR REPLACE FUNCTION caelo_draft_head_rows() RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
DECLARE
  v_b uuid[];
  v_e uuid[];
  v_s text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- 0860: only a row under a pending branch header can enter the head.
    IF NOT EXISTS (
      SELECT 1 FROM new_rows n JOIN site_snapshots h ON h.id = n.site_snapshot_id
       WHERE h.chat_branch_id IS NOT NULL AND h.staged_at IS NULL AND h.undone_at IS NULL
    ) THEN
      RETURN NEW;
    END IF;
    EXECUTE caelo_draft_head_upsert_sql(caelo_draft_head_source(
      TG_TABLE_NAME, 'es.id IN (SELECT n.id FROM new_rows n)'));
  ELSIF TG_OP = 'TRUNCATE' THEN
    DELETE FROM draft_pending_entities WHERE entity_kind = TG_ARGV[0];
  ELSE
    EXECUTE caelo_draft_head_changed_sql(TG_OP, TG_ARGV[0], TG_ARGV[1], TG_ARGV[2])
      INTO v_b, v_e, v_s;
    PERFORM caelo_draft_head_recompute(TG_ARGV[0], v_b, v_e, v_s);
  END IF;
  RETURN NEW;
END
$fn$;

COMMIT;
