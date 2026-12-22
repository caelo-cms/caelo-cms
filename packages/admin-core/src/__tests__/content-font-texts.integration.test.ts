// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — `content_font_texts` (migration 1110) holds the content
 * instances' texts the font usage scan reads, kept by triggers on
 * content_instances.
 *
 * - maintained == rebuilt after every write of a catalogue: an insert with
 *   and without a font text, an update into and out of one, a changed
 *   label, an update that changes neither, a soft and a hard delete, a chat
 *   branch's instance;
 * - the texts equal what the scan read of content_instances before #1882:
 *   every instance with the same label and text, kept by
 *   `fontUsageRelevant`;
 * - `themes.rebuild_content_font_texts` repairs a drifted table and says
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
import { contentFontTextsDrift } from "../ops/theme-font-content-texts.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "content-font-texts",
};
const TAG = `t1882f-${crypto.randomUUID().slice(0, 8)}`;
const FONT = '<span style="font-weight: 650">a</span>';
const VAR = '<span style="color: var(--brand)">a</span>';
const PLAIN = "<span>a</span>";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let branchId = "";
let moduleId = "";

/** The scan's read of content_instances before #1882, kept by `fontUsageRelevant`. */
async function fullRead(tx: TransactionRunner): Promise<Map<string, string>> {
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, 'content:' || COALESCE(slug, id::text) AS label, "values"::text AS text
      FROM content_instances WHERE deleted_at IS NULL
  `)) as unknown as { id: string; label: string; text: string }[];
  return new Map(
    rows.filter((r) => fontUsageRelevant(r.text)).map((r) => [r.id, `${r.label}\n${r.text}`]),
  );
}

async function maintained(tx: TransactionRunner): Promise<Map<string, string>> {
  const rows = (await tx.execute(sql`
    SELECT content_instance_id::text AS id, label, text FROM content_font_texts
  `)) as unknown as { id: string; label: string; text: string }[];
  return new Map(rows.map((r) => [r.id, `${r.label}\n${r.text}`]));
}

function inTx<T>(fn: (tx: TransactionRunner) => Promise<T>): Promise<T> {
  return adapter.withAdminTransaction(SYS, fn);
}

function values(body: string) {
  return sql`(${JSON.stringify({ body })}::text)::jsonb`;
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
  const created = await execute(registry, adapter, SYS, "modules.create", {
    slug: `${TAG}-m`,
    displayName: "Font Module",
    html: "<div>{{{body}}}</div>",
    fields: [{ name: "body", kind: "richtext", label: "Body" }],
  });
  if (!created.ok) throw new Error(JSON.stringify(created.error));
  moduleId = (created.value as { moduleId: string }).moduleId;
});

afterAll(async () => {
  await adapter.close();
});

describe("#1882 — content_font_texts", () => {
  it("stays equal to its rebuild and to the scan's former read after every kind of write", async () => {
    const one = async (tx: TransactionRunner, q: ReturnType<typeof sql>) =>
      ((await tx.execute(q)) as unknown as { id: string }[])[0]?.id as string;
    const ids: Record<string, string> = {};
    const insert = (tx: TransactionRunner, body: string, branch = false) =>
      one(
        tx,
        sql`INSERT INTO content_instances (module_id, "values", chat_branch_id)
            VALUES (${moduleId}::uuid, ${values(body)}, ${branch ? branchId : null}::uuid)
            RETURNING id::text AS id`,
      );
    const steps: [string, number, (tx: TransactionRunner) => Promise<void>][] = [
      [
        "insert: a font text, a custom property, a plain text, a branch's instance",
        3,
        async (tx) => {
          ids.font = await insert(tx, FONT);
          ids.variable = await insert(tx, VAR);
          ids.plain = await insert(tx, PLAIN);
          ids.branch = await insert(tx, FONT, true);
        },
      ],
      [
        "update: out of a font text, into one, a new label, a write that changes neither",
        3,
        async (tx) => {
          await tx.execute(
            sql`UPDATE content_instances SET "values" = ${values(PLAIN)} WHERE id = ${ids.font}::uuid`,
          );
          await tx.execute(
            sql`UPDATE content_instances SET "values" = ${values(FONT)} WHERE id = ${ids.plain}::uuid`,
          );
          await tx.execute(
            sql`UPDATE content_instances SET slug = ${`${TAG}-v`} WHERE id = ${ids.variable}::uuid`,
          );
          await tx.execute(
            sql`UPDATE content_instances SET version = version + 1 WHERE id = ${ids.branch}::uuid`,
          );
        },
      ],
      [
        "soft delete",
        2,
        async (tx) => {
          await tx.execute(
            sql`UPDATE content_instances SET deleted_at = now() WHERE id = ${ids.variable}::uuid`,
          );
        },
      ],
      [
        "hard delete",
        1,
        async (tx) => {
          await tx.execute(sql`DELETE FROM content_instances WHERE id = ${ids.plain}::uuid`);
        },
      ],
    ];
    for (const [name, kept, step] of steps) {
      await inTx(step);
      const state = await inTx(async (tx) => ({
        drift: await contentFontTextsDrift(tx),
        full: await fullRead(tx),
        kept: await maintained(tx),
      }));
      expect({ name, drift: state.drift }).toEqual({ name, drift: { missing: 0, extra: 0 } });
      expect({ name, texts: state.kept }).toEqual({ name, texts: state.full });
      const ours = [...state.kept.keys()].filter((id) => Object.values(ids).includes(id));
      expect({ name, kept: ours.length }).toEqual({ name, kept });
    }
  });

  it("the rebuild repairs a drifted table and reports the drift", async () => {
    await inTx(async (tx) => {
      await tx.execute(sql`
        DELETE FROM content_font_texts
         WHERE content_instance_id = (SELECT content_instance_id FROM content_font_texts LIMIT 1)`);
      await tx.execute(sql`
        INSERT INTO content_font_texts (content_instance_id, label, text)
        SELECT id, 'content:stale', 'font' FROM content_instances
         WHERE id NOT IN (SELECT content_instance_id FROM content_font_texts) LIMIT 1`);
    });
    const r = await execute(registry, adapter, SYS, "themes.rebuild_content_font_texts", {});
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect((r.value as { drift: unknown }).drift).toEqual({ missing: 1, extra: 1 });
    expect(await inTx(contentFontTextsDrift)).toEqual({ missing: 0, extra: 0 });
  });
});
