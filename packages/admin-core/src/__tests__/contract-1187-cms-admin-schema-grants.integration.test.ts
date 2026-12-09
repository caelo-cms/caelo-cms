// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — contract migration 1187 retires the
 * `cms_admin_schema` capability's state: its grant receipts, pending AI
 * proposals to revoke it, and its name in `plugins.approved_capabilities`.
 *
 * Replayed on the shapes it touches in a scratch schema inside one
 * transaction that rolls back (the 0649 test's pattern). The receipts
 * table keeps its forced row security with no DELETE policy, as on an
 * install (0216): a plain DELETE would remove nothing and pass silently,
 * so this pins that the migration really deletes them, keeps every other
 * receipt, and forces row security again.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
if (!ADMIN_URL) throw new Error("ADMIN_DATABASE_URL required");

const MIGRATION = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "migrations",
  "migrations",
  "cms_admin",
  "1187_retire_cms_admin_schema_grants.sql",
);

/** The migration without its BEGIN/COMMIT, so it replays inside our transaction. */
const replayable = readFileSync(MIGRATION, "utf8")
  .split("\n")
  .filter((line) => !/^\s*(BEGIN|COMMIT)\s*;\s*$/.test(line))
  .join("\n");

const PLUGIN = "10790000-0000-4000-8000-000000000001";

const FIXTURE = `
CREATE TABLE plugin_capability_grants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, plugin_id uuid NOT NULL,
  artifact_digest text NOT NULL, capability text NOT NULL);
ALTER TABLE plugin_capability_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_capability_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY grants_read ON plugin_capability_grants FOR SELECT USING (true);
CREATE POLICY grants_insert ON plugin_capability_grants FOR INSERT WITH CHECK (true);
CREATE TABLE plugin_pending_actions (
  id uuid PRIMARY KEY, kind text NOT NULL, payload jsonb NOT NULL, status text NOT NULL,
  decided_at timestamptz NULL, decision_reason text NULL);
CREATE TABLE plugins (id uuid PRIMARY KEY, approved_capabilities text[] NULL);
INSERT INTO plugin_capability_grants (plugin_id, artifact_digest, capability) VALUES
  ('${PLUGIN}', 'sha256:a', 'cms_admin_schema'), ('${PLUGIN}', 'sha256:a', 'email');
INSERT INTO plugin_pending_actions (id, kind, payload, status) VALUES
  ('10790000-0000-4000-8000-0000000000a1', 'revoke_capability', '{"capability":"cms_admin_schema"}', 'pending'),
  ('10790000-0000-4000-8000-0000000000a2', 'revoke_capability', '{"capability":"email"}', 'pending'),
  ('10790000-0000-4000-8000-0000000000a3', 'revoke_capability', '{"capability":"cms_admin_schema"}', 'applied');
INSERT INTO plugins (id, approved_capabilities) VALUES
  ('${PLUGIN}', ARRAY['cms_admin_schema', 'email']),
  ('10790000-0000-4000-8000-000000000002', NULL);
`;

describe("1187 retires the cms_admin_schema capability (#1895)", () => {
  it("deletes its receipts despite forced row security, rejects its pending revocations, drops its name", async () => {
    const sql = new SQL(ADMIN_URL);
    const conn = await sql.reserve();
    try {
      await conn.unsafe("BEGIN");
      await conn.unsafe("CREATE SCHEMA t1187_mig; SET LOCAL search_path = t1187_mig, public;");
      await conn.unsafe(FIXTURE);
      await conn.unsafe(replayable);

      const grants = (await conn`
        SELECT capability FROM t1187_mig.plugin_capability_grants ORDER BY capability`) as {
        capability: string;
      }[];
      expect(grants.map((g) => g.capability)).toEqual(["email"]);
      const forced = (await conn`
        SELECT relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 't1187_mig.plugin_capability_grants'::regclass`) as { forced: boolean }[];
      expect(forced[0]?.forced).toBe(true);

      const actions = (await conn`
        SELECT id::text AS id, status, decision_reason IS NOT NULL AS reasoned
        FROM t1187_mig.plugin_pending_actions ORDER BY id`) as {
        id: string;
        status: string;
        reasoned: boolean;
      }[];
      expect(actions.map((a) => [a.status, a.reasoned])).toEqual([
        ["rejected", true],
        ["pending", false],
        ["applied", false],
      ]);

      const plugins = (await conn`
        SELECT approved_capabilities FROM t1187_mig.plugins ORDER BY id`) as {
        approved_capabilities: string[] | null;
      }[];
      expect(plugins.map((p) => p.approved_capabilities)).toEqual([["email"], null]);
    } finally {
      await conn.unsafe("ROLLBACK");
      conn.release();
      await sql.end();
    }
  });
});
