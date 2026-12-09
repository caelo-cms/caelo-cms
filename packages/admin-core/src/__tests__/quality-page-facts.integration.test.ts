// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the admin's side of the facts an audit keeps of the staged pages
 * (`quality_page_facts`, ops/quality/page-facts.ts), against a real
 * Postgres:
 *   - facts are kept only for a running audit, under the target of the
 *     build it audits, and only for pages its build record names;
 *   - they are returned only for the key they were taken under;
 *   - a page the record drops loses its facts with it; the rebuild op
 *     empties the table;
 *   - a page the checks could not read keeps its error in the record: an
 *     audit never passes without the page (it did, #1885 found it).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sweepFactParts } from "../quality/fact-parts-gc.js";
import { registerAdminOps } from "../register.js";
import { type RunningAudit, startRunningAudit } from "./fixtures/running-audit.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1885",
};
const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let run: RunningAudit;
let targetId: string;
const pageIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

async function asSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function op<T>(
  name: string,
  input: unknown,
): Promise<{ ok: boolean; value?: T; error?: unknown }> {
  const r = await execute(registry, adapter, SYS, name, input);
  return r.ok ? { ok: true, value: r.value as T } : { ok: false, error: r.error };
}

/** A published page of its own (layout, template and page through the ops). */
async function publishedPage(): Promise<string> {
  const slug = `t1885f-${Date.now().toString(36)}`;
  const layout = await op<{ layoutId: string }>("layouts.create", {
    slug: `${slug}-layout`,
    displayName: `${slug} layout`,
    html: '<body><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const template = await op<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${slug}-tpl`,
    displayName: `${slug} template`,
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId: layout.value?.layoutId,
  });
  const page = await op<{ pageId: string }>("pages.create", {
    slug,
    title: "A page",
    templateId: template.value?.templateId,
    status: "published",
  });
  if (!page.value) throw new Error(`pages.create: ${JSON.stringify(page.error)}`);
  return page.value.pageId;
}

const PART_A = "c".repeat(22);
const PART_B = "d".repeat(22);
const wire = (pageId: string, key: string, facts: unknown, parts: string[] = []) => ({
  pageId,
  key,
  deps: { "structure/module:x": "d1" },
  facts: gzipSync(JSON.stringify(facts)).toString("base64"),
  parts,
});
const part = (digest: string, items: unknown[]) => ({
  digest,
  items: gzipSync(JSON.stringify(items)).toString("base64"),
});

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  run = await startRunningAudit(ADMIN_URL, { adapter, registry }, "t1885f");
  targetId = await asSystem(async (tx) => {
    const [r] =
      (await tx`SELECT target_id::text AS id FROM deploy_runs WHERE id = ${run.deployRunId}::uuid`) as {
        id: string;
      }[];
    // The build record names the first two pages only.
    for (const pageId of pageIds.slice(0, 2)) {
      await tx`INSERT INTO stage_page_records
                 (target_id, page_id, run_id, face_digest, link_digest, set_face, built, files)
               VALUES (${r?.id}::uuid, ${pageId}::uuid, ${run.deployRunId}::uuid, 'f', 'l', '{}'::jsonb,
                       true, '[]'::jsonb)`;
    }
    return r?.id as string;
  });
});

afterAll(async () => {
  await asSystem(async (tx) => {
    await tx`DELETE FROM stage_page_records WHERE target_id = ${targetId}::uuid`;
  });
  await run.remove();
  await adapter.close();
});

describe("#1885 — kept page facts", () => {
  it("keeps the facts of pages the record names, and returns them by their key only", async () => {
    const written = await op<{ kept: number; skipped: number }>("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: pageIds.map((id, i) => wire(id, KEY, { n: i }, [PART_A, i === 0 ? PART_B : PART_A])),
      parts: [part(PART_A, [{ shared: true }]), part(PART_B, [{ only: 0 }])],
    });
    expect(written).toEqual({ ok: true, value: { kept: 2, skipped: 1 } });
    const read = await op<{ facts: { pageId: string; facts: string }[] }>(
      "quality_audits.read_page_facts",
      {
        auditRunId: run.auditRunId,
        pages: [
          { pageId: pageIds[0], key: KEY },
          { pageId: pageIds[1], key: OTHER_KEY },
          { pageId: pageIds[2], key: KEY },
        ],
      },
    );
    expect(read.value?.facts.map((f) => f.pageId)).toEqual([pageIds[0]]);
    // The admin returns the job's gzip as it was sent.
    expect(read.value?.facts[0]?.facts).toBe(wire(pageIds[0] as string, KEY, { n: 0 }).facts);
  });

  it("keeps each part once and returns the ones asked for", async () => {
    // The same part written again by another page's write is kept once.
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [],
      parts: [part(PART_A, [{ shared: true }])],
    });
    const rows = await asSystem(
      (tx) =>
        tx`SELECT digest FROM quality_fact_parts WHERE target_id = ${targetId}::uuid ORDER BY digest`,
    );
    expect(rows).toEqual([{ digest: PART_A }, { digest: PART_B }]);
    const read = await op<{ parts: { digest: string; items: string }[] }>(
      "quality_audits.read_fact_parts",
      { auditRunId: run.auditRunId, digests: [PART_B, "e".repeat(22)] },
    );
    expect(read.value?.parts).toEqual([part(PART_B, [{ only: 0 }])]);
  });

  it("a part written again with other items replaces the kept one (a corrupt part repaired)", async () => {
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [],
      parts: [part(PART_B, [{ only: "altered" }])],
    });
    const altered = await op<{ parts: { digest: string; items: string }[] }>(
      "quality_audits.read_fact_parts",
      { auditRunId: run.auditRunId, digests: [PART_B] },
    );
    expect(altered.value?.parts).toEqual([part(PART_B, [{ only: "altered" }])]);
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [],
      parts: [part(PART_B, [{ only: 0 }])],
    });
    const read = await op<{ parts: { digest: string; items: string }[] }>(
      "quality_audits.read_fact_parts",
      { auditRunId: run.auditRunId, digests: [PART_B] },
    );
    expect(read.value?.parts).toEqual([part(PART_B, [{ only: 0 }])]);
  });

  it("a page's facts taken again replace the kept ones; the sweep drops a part no record names, each checked again", async () => {
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [wire(pageIds[0] as string, OTHER_KEY, { n: 9 }, [PART_A])],
      parts: [],
    });
    // Three more parts no record names, written twice in one report (the
    // op keeps one row per digest).
    const unused = ["e", "f", "g"].map((c) => c.repeat(22));
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [],
      parts: [...unused, ...unused].map((d) => part(d, [{ unused: d }])),
    });
    const found = await op<{ targets: { targetId: string; digests: string[] }[] }>(
      "quality_audits.find_unused_fact_parts",
      {},
    );
    const ours = found.value?.targets.find((t) => t.targetId === targetId);
    expect([...(ours?.digests ?? [])].sort()).toEqual([PART_B, ...unused].sort());
    // A record written after the parts were found names one of them: the
    // delete checks each part again, and that one stays.
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [wire(pageIds[1] as string, KEY, { n: 1 }, [unused[0] as string])],
      parts: [],
    });
    const deleted = await op<{ removed: number }>("quality_audits.delete_unused_fact_parts", {
      targetId,
      digests: ours?.digests ?? [],
    });
    expect(deleted.value?.removed).toBe(3);
    expect(
      await asSystem(
        (tx) =>
          tx`SELECT digest FROM quality_fact_parts WHERE target_id = ${targetId}::uuid ORDER BY digest`,
      ),
    ).toEqual([{ digest: PART_A }, { digest: unused[0] }]);
    // The page that named it lets it go; the tick's sweep takes it.
    await op("quality_audits.write_page_facts", {
      auditRunId: run.auditRunId,
      pages: [wire(pageIds[1] as string, KEY, { n: 1 }, [])],
      parts: [],
    });
    expect(await sweepFactParts({ adapter, registry })).toBeGreaterThanOrEqual(1);
    const left = await asSystem(
      (tx) => tx`SELECT digest FROM quality_fact_parts WHERE target_id = ${targetId}::uuid`,
    );
    expect(left).toEqual([{ digest: PART_A }]);
    const read = await op<{ facts: { pageId: string }[] }>("quality_audits.read_page_facts", {
      auditRunId: run.auditRunId,
      pages: [{ pageId: pageIds[0], key: OTHER_KEY }],
    });
    expect(read.value?.facts).toHaveLength(1);
  });

  it("a page the build record drops loses its facts with it", async () => {
    await asSystem(async (tx) => {
      await tx`DELETE FROM stage_page_records WHERE target_id = ${targetId}::uuid AND page_id = ${pageIds[1]}::uuid`;
    });
    const rows = await asSystem(
      (tx) =>
        tx`SELECT page_id::text AS id FROM quality_page_facts WHERE target_id = ${targetId}::uuid`,
    );
    expect(rows).toEqual([{ id: pageIds[0] }]);
  });

  it("the rebuild empties the kept facts", async () => {
    const r = await op<{ removed: number }>("quality_audits.rebuild_page_facts", {});
    expect(r.ok).toBe(true);
    expect(r.value?.removed).toBeGreaterThanOrEqual(1);
    const rows = await asSystem(
      (tx) =>
        tx`SELECT (SELECT count(*)::int FROM quality_page_facts WHERE target_id = ${targetId}::uuid)
                    + (SELECT count(*)::int FROM quality_fact_parts WHERE target_id = ${targetId}::uuid) AS n`,
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("a page the checks could not read keeps its error: the audit is errored, never passed", async () => {
    const page = { id: await publishedPage() };
    const r = await op<{ status: string }>("quality_audits.record_result", {
      auditRunId: run.auditRunId,
      baseUrl: "http://127.0.0.1:1",
      outcome: {
        kind: "completed",
        pages: [],
        pageErrors: [],
        checks: {
          ran: [{ id: "links", title: "Links", scope: "site", source: { kind: "core" } }],
          pages: [],
          findings: [],
          errors: [
            {
              checkId: null,
              pageId: page?.id,
              url: "http://127.0.0.1:1/x/",
              code: "page-status",
              message: "staging answered 404 for /x",
            },
          ],
        },
      },
    });
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ status: "errored" }) });
  });

  it("only a running audit reads or keeps facts", async () => {
    // The audit ended with the result above.
    const read = await op("quality_audits.read_page_facts", {
      auditRunId: run.auditRunId,
      pages: [{ pageId: pageIds[0], key: KEY }],
    });
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read.error)).toContain("not running");
  });
});

describe("#1885 with #1883 — an audit while a later Stage is stopped mid-build", () => {
  it("claims and keeps facts only from rows a Stage that ended wrote", async () => {
    const audit = await startRunningAudit(
      ADMIN_URL as string,
      { adapter, registry },
      `t1885l-${Date.now().toString(36)}`,
    );
    const [kept, rebuilt] = [await publishedPage(), await publishedPage()];
    const target = await asSystem(async (tx) => {
      const [r] =
        (await tx`SELECT target_id::text AS id FROM deploy_runs WHERE id = ${audit.deployRunId}::uuid`) as {
          id: string;
        }[];
      const t = r?.id as string;
      // The audited Stage r0 ended and is the record's build; a later Stage
      // r1 stopped after it recorded one page again (another file).
      const [stopped] = (await tx`INSERT INTO deploy_runs (target_id, actor_id, status, started_at)
        VALUES (${t}::uuid, ${SYS.actorId}::uuid, 'failed', now() + interval '1 minute')
        RETURNING id::text AS id`) as { id: string }[];
      await tx`INSERT INTO stage_build_state
                 (target_id, base_run_id, site_key, site_key_parts, plugin_reads, build_facts)
               VALUES (${t}::uuid, ${audit.deployRunId}::uuid, 'k', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb)`;
      await tx`INSERT INTO stage_build_progress (target_id, run_ids, site_key, full_build)
               VALUES (${t}::uuid, ARRAY[${stopped?.id}::uuid], 'k', false)`;
      for (const [pageId, run, hash] of [
        [kept, audit.deployRunId, "kept-hash"],
        [rebuilt, stopped?.id as string, "stopped-hash"],
      ] as const) {
        await tx`INSERT INTO stage_page_records
                   (target_id, page_id, run_id, face_digest, link_digest, set_face, built, files, entries)
                 VALUES (${t}::uuid, ${pageId}::uuid, ${run}::uuid, 'f', 'l', '{}'::jsonb, true,
                         (${JSON.stringify([{ path: `${pageId}/index.html`, hash }])}::text)::jsonb,
                         (${JSON.stringify({ outputPath: `${pageId}/index.html` })}::text)::jsonb)`;
      }
      return { id: t, stopped: stopped?.id as string };
    });
    try {
      const claimed = await op<{
        state: string;
        run: { checkPages: { pageId: string; outputHash: string | null }[] } | null;
      }>("quality_audits.claim", { auditRunId: audit.auditRunId });
      expect(claimed.value?.state).toBe("resumed");
      const hashOf = (id: string) =>
        claimed.value?.run?.checkPages.find((p) => p.pageId === id)?.outputHash;
      // The stopped Stage's file is not the audited one: the page is read.
      expect(hashOf(kept)).toBe("kept-hash");
      expect(hashOf(rebuilt)).toBeNull();
      const wrote = await op<{ kept: number; skipped: number }>("quality_audits.write_page_facts", {
        auditRunId: audit.auditRunId,
        pages: [wire(kept, KEY, { ok: 1 }), wire(rebuilt, KEY, { ok: 2 })],
        parts: [],
      });
      expect(wrote.value).toEqual({ kept: 1, skipped: 1 });
    } finally {
      await asSystem(async (tx) => {
        await tx`DELETE FROM quality_page_facts WHERE target_id = ${target.id}::uuid`;
        await tx`DELETE FROM stage_page_records WHERE target_id = ${target.id}::uuid`;
        await tx`DELETE FROM stage_build_progress WHERE target_id = ${target.id}::uuid`;
        await tx`DELETE FROM stage_build_state WHERE target_id = ${target.id}::uuid`;
        await tx`DELETE FROM deploy_runs WHERE id = ${target.stopped}::uuid`;
      });
      await audit.remove();
    }
  });
});
