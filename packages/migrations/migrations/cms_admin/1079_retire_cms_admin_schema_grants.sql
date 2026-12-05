-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract deletes the cms_admin_schema grant receipts and removes the capability from plugins.approved_capabilities; the previous release's host reads them to hand a format-1 plugin its private storage
--
-- 1079 — epic #1893 part B (#1895): the `cms_admin_schema` capability is
-- retired. A plugin's own tables are its base (manifest format 2,
-- `tables`); no manifest can request the capability any more, and a
-- format-1 artifact that held it is refused at load with the next step.
--
--   - Its grant receipts go. A receipt is immutable and normally only
--     revoked (0216: no DELETE policy, an UPDATE trigger), but a receipt
--     of a capability that no longer exists grants nothing and no code may
--     name it, so this one step lifts the forced row security on the table
--     for its owner, deletes them, and forces it again. The statement
--     trigger marks the `plugins` projection, so the next publish (the
--     migration run's own, or the next drain) rewrites the gateways'
--     copies in `published_plugin_grants` from what is left.
--   - A pending AI proposal to revoke it is rejected with the reason.
--   - `plugins.approved_capabilities` no longer names it (the projection
--     carries that to `published_plugins` the same way).

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE plugin_capability_grants NO FORCE ROW LEVEL SECURITY;
DELETE FROM plugin_capability_grants WHERE capability = 'cms_admin_schema';
ALTER TABLE plugin_capability_grants FORCE ROW LEVEL SECURITY;

UPDATE plugin_pending_actions
   SET status = 'rejected',
       decided_at = now(),
       decision_reason = 'The cms_admin_schema capability was removed (#1895): a plugin''s own tables need no grant, so there is nothing to revoke.'
 WHERE status = 'pending'
   AND kind = 'revoke_capability'
   AND payload ->> 'capability' = 'cms_admin_schema';

UPDATE plugins
   SET approved_capabilities = array_remove(approved_capabilities, 'cms_admin_schema')
 WHERE 'cms_admin_schema' = ANY (approved_capabilities);

COMMIT;
