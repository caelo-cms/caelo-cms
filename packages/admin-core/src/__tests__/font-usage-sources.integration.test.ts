// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — `font_usage_sources` (migration 1110) is the texts the font usage
 * scan reads, kept by triggers on its six source tables.
 *
 * - maintained == rebuilt after every write of a catalogue that covers each
 *   source table: an insert with and without a font text, an update into
 *   and out of one, a changed label, a soft and a hard delete, a chat
 *   branch's row, a plugin's status and its source;
 * - the texts equal what the scan read before #1882: every row of the six
 *   tables with the same labels and texts, kept by `fontUsageRelevant`;
 * - `themes.rebuild_font_usage_sources` repairs a drifted table and says
 *   how far it had drifted.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, fontUsageRelevant } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { fontUsageSourcesDrift } from "../ops/theme-font-usage-sources.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "font-usage-sources",
};
const TAG = `t1882f-${crypto.randomUUID().slice(0, 8)}`;
const FONT = '<span style="font-weight: 650">a</span>';
const PLAIN = "<span>a</span>";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let branchId = "";
let templateId = "";
let pageId = "";

/**
 * The scan's reads before #1882: every row of the six tables, labelled and
 * joined as the scan reads them, kept by `fontUsageRelevant`.
 */
async function fullRead(tx: TransactionRunner): Promise<Map<string, string>> {
  const rows = (await tx.execute(sql`
    SELECT 'modules:' || id AS key, 'module:' || slug AS label,
           html || E'\n' || css || E'\n' || js || E'\n' || fields::text AS text
      FROM modules WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'templates:' || id, 'template:' || slug, html || E'\n' || css
      FROM templates WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'layouts:' || id, 'layout:' || slug, html || E'\n' || css
      FROM layouts WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'content_instances:' || id, 'content:' || COALESCE(slug, id::text), "values"::text
      FROM content_instances WHERE deleted_at IS NULL
    UNION ALL
    SELECT 'page_module_content:' || id, 'placement:' || id::text, content_values::text
      FROM page_module_content
    UNION ALL
    SELECT 'plugins:' || id, 'plugin:' || slug, source_code
      FROM plugins WHERE source_code IS NOT NULL
  `)) as unknown as { key: string; label: string; text: string }[];
  return new Map(
    rows.filter((r) => fontUsageRelevant(r.text)).map((r) => [r.key, `${r.label}\n${r.text}`]),
  );
}

async function maintained(tx: TransactionRunner): Promise<Map<string, string>> {
  const rows = (await tx.execute(sql`
    SELECT source_table || ':' || row_id AS key, label, text FROM font_usage_sources
  `)) as unknown as { key: string; label: string; text: string }[];
  return new Map(rows.map((r) => [r.key, `${r.label}\n${r.text}`]));
}

function inTx<T>(fn: (tx: TransactionRunner) => Promise<T>): Promise<T> {
  return adapter.withAdminTransaction(SYS, fn);
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  const chat = await execute(registry, adapter, SYS, "chat.create_session", {
    isolation: "experiment",
    title: TAG,
  });
  if (!chat.ok) throw new Error(JSON.stringify(chat.error));
  branchId = (chat.value as { chatBranchId: string }).chatBranchId;
  const tpl = await execute(registry, adapter, SYS, "templates.create", {
    pageType: "home",
    slug: `${TAG}-tpl`,
    displayName: "Font Template",
    html: `<main><caelo-slot name="content">_</caelo-slot></main>`,
  });
  if (!tpl.ok) throw new Error(JSON.stringify(tpl.error));
  templateId = (tpl.value as { templateId: string }).templateId;
  pageId = await inTx(async (tx) => {
    const rows = (await tx.execute(sql`
      INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                         current_path, status)
      SELECT ${`${TAG}-page`}, 'Font', 'Font', ${templateId}::uuid, id, true, ${`/${TAG}-page`}, 'draft'
        FROM page_types WHERE slug = 'home' AND deleted_at IS NULL AND chat_branch_id IS NULL
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    return rows[0]?.id as string;
  });
});

afterAll(async () => {
  await inTx(async (tx) => {
    await tx.execute(sql`UPDATE templates SET deleted_at = now() WHERE slug LIKE ${`${TAG}%`}`);
  });
  await adapter.close();
});

describe("#1882 — font_usage_sources", () => {
  it("stays equal to its rebuild and to the scan's full read after every kind of write", async () => {
    const one = async (tx: TransactionRunner, q: ReturnType<typeof sql>) =>
      ((await tx.execute(q)) as unknown as { id: string }[])[0]?.id as string;
    const ids: Record<string, string> = {};
    const steps: [string, (tx: TransactionRunner) => Promise<void>][] = [
      [
        "modules: insert with and without a font text",
        async (tx) => {
          ids.fontModule = await one(
            tx,
            sql`INSERT INTO modules (slug, display_name, type, html, css, js, fields)
                VALUES (${`${TAG}-m1`}, 'M1', 'content', ${FONT}, '', '', '[]'::jsonb) RETURNING id::text AS id`,
          );
          ids.plainModule = await one(
            tx,
            sql`INSERT INTO modules (slug, display_name, type, html, css, js, fields)
                VALUES (${`${TAG}-m2`}, 'M2', 'content', ${PLAIN}, '', '', '[]'::jsonb) RETURNING id::text AS id`,
          );
        },
      ],
      [
        "modules: out of and into a font text, a new label",
        async (tx) => {
          await tx.execute(
            sql`UPDATE modules SET html = ${PLAIN} WHERE id = ${ids.fontModule}::uuid`,
          );
          await tx.execute(
            sql`UPDATE modules SET css = '.a { --brand: red; }', slug = ${`${TAG}-m2b`}
                WHERE id = ${ids.plainModule}::uuid`,
          );
        },
      ],
      [
        "modules: a chat branch's row, a soft delete",
        async (tx) => {
          await tx.execute(
            sql`INSERT INTO modules (slug, display_name, type, html, css, js, fields, chat_branch_id)
                VALUES (${`${TAG}-m3`}, 'M3', 'content', ${FONT}, '', '', '[]'::jsonb, ${branchId}::uuid)`,
          );
          await tx.execute(
            sql`UPDATE modules SET deleted_at = now() WHERE id = ${ids.plainModule}::uuid`,
          );
        },
      ],
      [
        "templates and layouts: insert, update, hard delete",
        async (tx) => {
          await tx.execute(
            sql`UPDATE templates SET css = 'h1 { font-weight: 800 }' WHERE id = ${templateId}::uuid`,
          );
          ids.layout = await one(
            tx,
            sql`INSERT INTO layouts (slug, display_name, html, css)
                VALUES (${`${TAG}-l`}, 'L', '<body></body>', 'body { font-family: x }')
                RETURNING id::text AS id`,
          );
        },
      ],
      [
        "layouts: hard delete",
        async (tx) => {
          await tx.execute(sql`DELETE FROM layouts WHERE id = ${ids.layout}::uuid`);
        },
      ],
      [
        "content instances: insert, a slug, values out of a font text, soft and hard delete",
        async (tx) => {
          ids.ci1 = await one(
            tx,
            sql`INSERT INTO content_instances (module_id, "values")
                VALUES (${ids.fontModule}::uuid, (${JSON.stringify({ body: FONT })}::text)::jsonb)
                RETURNING id::text AS id`,
          );
          ids.ci2 = await one(
            tx,
            sql`INSERT INTO content_instances (module_id, "values")
                VALUES (${ids.fontModule}::uuid, (${JSON.stringify({ body: FONT })}::text)::jsonb)
                RETURNING id::text AS id`,
          );
          ids.ci3 = await one(
            tx,
            sql`INSERT INTO content_instances (module_id, "values")
                VALUES (${ids.fontModule}::uuid, (${JSON.stringify({ body: PLAIN })}::text)::jsonb)
                RETURNING id::text AS id`,
          );
        },
      ],
      [
        "content instances: updates",
        async (tx) => {
          await tx.execute(
            sql`UPDATE content_instances SET slug = ${`${TAG}-ci1`} WHERE id = ${ids.ci1}::uuid`,
          );
          await tx.execute(
            sql`UPDATE content_instances SET "values" = (${JSON.stringify({ body: PLAIN })}::text)::jsonb
                WHERE id = ${ids.ci2}::uuid`,
          );
          await tx.execute(
            sql`UPDATE content_instances SET deleted_at = now() WHERE id = ${ids.ci1}::uuid`,
          );
        },
      ],
      [
        "content instances: hard delete",
        async (tx) => {
          await tx.execute(sql`DELETE FROM content_instances WHERE id = ${ids.ci3}::uuid`);
        },
      ],
      [
        "placement content: insert",
        async (tx) => {
          ids.pmc = await one(
            tx,
            sql`INSERT INTO page_module_content (page_id, block_name, position, content_values)
                VALUES (${pageId}::uuid, 'content', 0, (${JSON.stringify({ body: FONT })}::text)::jsonb)
                RETURNING id::text AS id`,
          );
          await tx.execute(
            sql`INSERT INTO page_module_content (page_id, block_name, position, content_values)
                VALUES (${pageId}::uuid, 'content', 1, (${JSON.stringify({ body: FONT })}::text)::jsonb)`,
          );
        },
      ],
      [
        "placement content: update, delete",
        async (tx) => {
          await tx.execute(
            sql`UPDATE page_module_content SET content_values = '{}'::jsonb WHERE id = ${ids.pmc}::uuid`,
          );
          await tx.execute(
            sql`DELETE FROM page_module_content WHERE page_id = ${pageId}::uuid AND position = 1`,
          );
        },
      ],
      [
        "plugins: a source with a font, a status change, a source without",
        async (tx) => {
          ids.plugin = await one(
            tx,
            sql`INSERT INTO plugins (slug, version, tier, status, manifest_json, source_code, submitted_by)
                VALUES (${`${TAG}-p`}, '1.0.0', 2, 'awaiting_activation', ('{}'::text)::jsonb,
                        'export const css = "font-weight: 300";', ${SYS.actorId}::uuid)
                RETURNING id::text AS id`,
          );
          await tx.execute(
            sql`UPDATE plugins SET status = 'rejected' WHERE id = ${ids.plugin}::uuid`,
          );
        },
      ],
      [
        "plugins: a source without a font, then delete",
        async (tx) => {
          await tx.execute(
            sql`UPDATE plugins SET source_code = 'export {};' WHERE id = ${ids.plugin}::uuid`,
          );
          await tx.execute(sql`DELETE FROM plugins WHERE id = ${ids.plugin}::uuid`);
        },
      ],
    ];
    const seen = new Set<string>();
    for (const [name, step] of steps) {
      await inTx(step);
      const state = await inTx(async (tx) => ({
        drift: await fontUsageSourcesDrift(tx),
        full: await fullRead(tx),
        kept: await maintained(tx),
      }));
      expect({ name, drift: state.drift }).toEqual({ name, drift: { missing: 0, extra: 0 } });
      expect({ name, texts: state.kept }).toEqual({ name, texts: state.full });
      for (const key of state.kept.keys()) seen.add(key.slice(0, key.indexOf(":")));
    }
    // Every source table had a kept text at some point.
    expect([...seen].sort()).toEqual(
      [
        "content_instances",
        "layouts",
        "modules",
        "page_module_content",
        "plugins",
        "templates",
      ].sort(),
    );
  });

  it("the rebuild repairs a drifted table and reports the drift", async () => {
    await inTx(async (tx) => {
      await tx.execute(sql`
        DELETE FROM font_usage_sources
         WHERE (source_table, row_id) IN (SELECT source_table, row_id FROM font_usage_sources LIMIT 1)`);
      await tx.execute(sql`
        INSERT INTO font_usage_sources (source_table, row_id, label, text)
        VALUES ('modules', gen_random_uuid(), 'module:gone', 'font')`);
    });
    const r = await execute(registry, adapter, SYS, "themes.rebuild_font_usage_sources", {});
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((r.value as { drift: unknown }).drift).toEqual({ missing: 1, extra: 1 });
    expect(await inTx(fontUsageSourcesDrift)).toEqual({ missing: 0, extra: 0 });
  });
});
