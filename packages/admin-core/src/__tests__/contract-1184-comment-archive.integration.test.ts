// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — contract migration 1184 hands core's comment
 * archive to the comments plugin through `plugin_legacy_rows`, then drops
 * it with the trigger that fed the projection from it.
 *
 * The migrated test database no longer has `comment_archive`, so the
 * migration is replayed on the pre-1184 shape in a scratch schema inside
 * one transaction that rolls back (the 0649 test's pattern). What must
 * hold: every archived comment becomes one legacy row under its own id,
 * with the keys the comments plugin's legacy drain reads (a team post
 * keeps its mark and who posted it, #1329); each row's
 * values pass the comments 2.0 table declaration exactly as a collected
 * row would (`tableValueProblem`), so the drain keeps them; the archive,
 * its pointer trigger and the `comments` outbox section are gone.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import commentsPlugin from "@caelo-cms/plugin-comments";
import { tableValueProblem } from "@caelo-cms/plugin-host";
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
  "1184_comment_archive_to_plugin_legacy_rows.sql",
);

/** The migration without its BEGIN/COMMIT, so it replays inside our transaction. */
const replayable = readFileSync(MIGRATION, "utf8")
  .split("\n")
  .filter((line) => !/^\s*(BEGIN|COMMIT)\s*;\s*$/.test(line))
  .join("\n");

const ID = {
  approved: "10000000-0000-4000-8000-000000000001",
  reply: "10000000-0000-4000-8000-000000000002",
  spam: "10000000-0000-4000-8000-000000000003",
  team: "10000000-0000-4000-8000-000000000004",
  owner: "40000000-0000-4000-8000-000000000001",
  page: "20000000-0000-4000-8000-000000000001",
  import: "30000000-0000-4000-8000-000000000001",
};

/** The pre-1184 shape of what the migration touches (0054, 0201, 0281, 0531, 0950). */
const FIXTURE = `
CREATE TABLE comment_archive (
  id uuid PRIMARY KEY, public_row_id uuid NOT NULL UNIQUE, page_id uuid NOT NULL,
  parent_id uuid NULL, author_name text NOT NULL, content text NOT NULL,
  status text NOT NULL CHECK (status IN ('approved', 'rejected', 'spam')),
  submitted_at timestamptz NOT NULL, archived_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid NULL, data_import_id uuid NULL);
CREATE TABLE plugin_legacy_rows (
  id uuid PRIMARY KEY, plugin_slug text NOT NULL, table_name text NOT NULL,
  row_values jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE projection_release_pointers (environment text PRIMARY KEY, run_id uuid);
CREATE FUNCTION caelo_data_import_pointer_moved() RETURNS trigger LANGUAGE plpgsql
  AS $fn$ BEGIN PERFORM 1 FROM comment_archive; RETURN NULL; END $fn$;
CREATE TRIGGER caelo_data_import_pointer_moved AFTER INSERT OR UPDATE OF run_id
  ON projection_release_pointers FOR EACH ROW EXECUTE FUNCTION caelo_data_import_pointer_moved();
CREATE TABLE public_projection_outbox (
  id bigserial PRIMARY KEY, section text NOT NULL, entity_id uuid NULL,
  CONSTRAINT public_projection_outbox_section_check
    CHECK (section ~ '^(settings|staging|rate_limits|plugins|comments|redirects|plugin:[0-9a-f-]{36})$'));
INSERT INTO public_projection_outbox (section, entity_id) VALUES ('comments', '${ID.approved}'), ('settings', NULL);
INSERT INTO comment_archive (id, public_row_id, page_id, parent_id, author_name, content, status, submitted_at, data_import_id)
VALUES
  ('${ID.approved}', gen_random_uuid(), '${ID.page}', NULL, 'Ada', 'Approved in 1.x', 'approved', '2025-03-01T10:00:00Z', NULL),
  ('${ID.reply}', gen_random_uuid(), '${ID.page}', '${ID.approved}', 'Imre', 'An imported reply', 'approved', '2019-05-04T10:00:00Z', '${ID.import}'),
  ('${ID.spam}', gen_random_uuid(), '${ID.page}', NULL, 'Bot', 'Buy now', 'spam', '2025-04-01T00:00:00Z', NULL);
INSERT INTO comment_archive (id, public_row_id, page_id, author_name, content, status, submitted_at, posted_by)
VALUES ('${ID.team}', gen_random_uuid(), '${ID.page}', 'Anna (editor)', 'Thanks, fixed!', 'approved', '2025-05-01T09:00:00Z', '${ID.owner}');
`;

describe("1184 hands core's comment archive to the comments plugin (#1895)", () => {
  it("copies every comment with the keys the legacy drain reads, then drops the archive and its feeds", async () => {
    const sql = new SQL(ADMIN_URL);
    const conn = await sql.reserve();
    try {
      await conn.unsafe("BEGIN");
      await conn.unsafe("CREATE SCHEMA t1184_mig; SET LOCAL search_path = t1184_mig, public;");
      await conn.unsafe(FIXTURE);
      await conn.unsafe(replayable);

      const rows = (await conn`
        SELECT id::text AS id, plugin_slug, table_name, row_values
        FROM t1184_mig.plugin_legacy_rows ORDER BY id`) as {
        id: string;
        plugin_slug: string;
        table_name: string;
        row_values: Record<string, unknown> | string;
      }[];
      const values = rows.map((r) =>
        typeof r.row_values === "string" ? JSON.parse(r.row_values) : r.row_values,
      );
      expect(rows.map((r) => [r.id, r.plugin_slug, r.table_name])).toEqual([
        [ID.approved, "comments", "comments"],
        [ID.reply, "comments", "comments"],
        [ID.spam, "comments", "comments"],
        [ID.team, "comments", "comments"],
      ]);
      expect(values[0]).toEqual({
        page_id: ID.page,
        author_name: "Ada",
        content: "Approved in 1.x",
        status: "approved",
        submitted_at: "2025-03-01T10:00:00.000Z",
        created_at: "2025-03-01T10:00:00.000Z",
      });
      expect(values[1]).toMatchObject({
        parent_id: ID.approved,
        caelo_import_id: ID.import,
        submitted_at: "2019-05-04T10:00:00.000Z",
      });
      expect(values[2]).toMatchObject({ status: "spam" });
      expect(values[2]).not.toHaveProperty("team_post");
      // #1329 — a team post keeps its mark and who posted it.
      expect(values[3]).toMatchObject({
        author_name: "Anna (editor)",
        status: "approved",
        team_post: true,
        posted_by: ID.owner,
      });

      // The drain keeps a row only when its values fit the declaration.
      const decl = commentsPlugin.tables?.comments;
      if (!decl) throw new Error("comments 2.0 declares no comments table");
      for (const v of values) {
        const declared = Object.fromEntries(
          Object.entries(v).filter(([k]) => Object.hasOwn(decl.columns, k)),
        );
        expect(tableValueProblem("comments", decl, declared)).toBeNull();
      }

      const left = (await conn`
        SELECT
          to_regclass('t1184_mig.comment_archive') IS NULL AS archive_gone,
          NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'caelo_data_import_pointer_moved') AS trigger_gone,
          NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                      WHERE p.proname = 'caelo_data_import_pointer_moved' AND n.nspname = 't1184_mig') AS function_gone,
          (SELECT array_agg(section ORDER BY id) FROM t1184_mig.public_projection_outbox) AS sections`) as {
        archive_gone: boolean;
        trigger_gone: boolean;
        function_gone: boolean;
        sections: string[];
      }[];
      expect(left[0]).toEqual({
        archive_gone: true,
        trigger_gone: true,
        function_gone: true,
        sections: ["settings"],
      });
      let refused = "";
      try {
        await conn.unsafe(
          "SAVEPOINT s; INSERT INTO t1184_mig.public_projection_outbox (section) VALUES ('comments')",
        );
      } catch (e) {
        refused = String(e);
        await conn.unsafe("ROLLBACK TO SAVEPOINT s");
      }
      expect(refused).toContain("public_projection_outbox_section_check");
    } finally {
      await conn.unsafe("ROLLBACK");
      conn.release();
      await sql.end();
    }
  });
});
