-- SPDX-License-Identifier: MPL-2.0
--
-- 1062 — epic #1893 part B (package A): the trigger function behind a
-- `both` table's outside twin (docs/plugin-tables.md).
--
-- A `both` table keeps a visitor's row outside while its check values are
-- needed (a session, an account's password hash). The admin collects the
-- row's visitor columns; a visitor may change the row afterwards (a new
-- password, an unsubscribe). This BEFORE UPDATE trigger marks such a
-- change for the next collect: it bumps `caelo_rev` and sets
-- `caelo_pending`. The collect's release only clears a row whose
-- `caelo_rev` is still the one it claimed, so a change made during a
-- collect is collected again, never lost.
--
-- Only the visitor's own writes count. The admin role owns the plugin
-- tables (it provisions them); its writes (the release, publish-now,
-- check expiry) keep the row's state. The test is role membership in the
-- table's owner, never a session setting: the visitor login can set any
-- setting, and the public side is assumed compromised
-- (docs/dev/public-admin-boundary.md).
--
-- Plugin tables are provisioned by the loader (plugin-sandbox
-- tables-schema.ts), which names this function on every `both` twin.
--
-- Expand-only: a new function nothing of the previous release calls.

CREATE OR REPLACE FUNCTION public.caelo_plugin_row_pending() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = TG_RELID), 'MEMBER') THEN
    RETURN NEW;
  END IF;
  NEW.caelo_rev := OLD.caelo_rev + 1;
  NEW.caelo_pending := true;
  -- A claim of the row's old state ends here: the next collect takes it.
  NEW.caelo_claim := NULL;
  NEW.caelo_claimed_until := NULL;
  RETURN NEW;
END
$fn$;
