// SPDX-License-Identifier: MPL-2.0

/**
 * What each flow of a working day costs the database, one flow at a time
 * against a running admin on the seeded fixture: an editor's page load, a
 * preview, an AI agent's edit turn, a Stage, the scheduler tick, and the
 * background work that follows (the plugins' change consumers).
 *
 * The scale gate (run.ts) measures latency under 25 concurrent clients;
 * this measures the database work behind one flow, so a statement whose
 * cost follows the site or the edit history shows by name. Before each
 * flow it resets `pg_stat_statements` and the table statistics, runs the
 * flow alone, waits for the admin to go quiet and reads: statements, rows
 * returned, buffers touched, temp bytes written, execution time, the
 * statements with the most buffers and the tables read sequentially.
 *
 *   bun scripts/scale-gate/profile-flows.ts --fixture fixture.json \
 *     --base-url http://localhost:4391 --out flows.json [--baseline before.json]
 *
 * Needs `PG_SUPERUSER_URL` (resets and reads the statistics) and
 * `CAELO_INTERNAL_SECRET` (the tick), and `pg_stat_statements` preloaded.
 * Wall time on a laptop says little about a db-f1-micro: compare
 * statements, rows and buffers.
 */

import { SQL } from "bun";
import { mintTickToken } from "../../packages/admin-core/src/scheduler/clock.ts";
import type { ScaleGateFixture } from "./fixture.ts";

/** One statement of a flow, by its normalised text. */
export interface FlowStatement {
  readonly calls: number;
  readonly rows: number;
  readonly buffers: number;
  readonly tempBytes: number;
  readonly ms: number;
  readonly query: string;
}

/**
 * A flow's top-level statements by what they are, so a flow's size can be
 * read as scaffolding, repetition and work:
 *
 * - `transactions`: BEGIN, COMMIT and ROLLBACK;
 * - `settings`: the per-transaction settings (`set_config`, `SET LOCAL`);
 * - `access`: the branch and permission checks every operation makes
 *   (`caelo_branch_visible`, the caller's permissions, the session);
 * - `audit`: audit log inserts;
 * - `journal`: journal-mark checks and change polls (cache freshness);
 * - `repeats`: calls of a statement text beyond its first in the flow,
 *   not counted in the kinds above (the same read asked again, or the same
 *   write once per row);
 * - `distinct`: the statement texts left, each counted once.
 *
 * `nested` is not part of the sum: calls of statements run inside
 * triggers and SQL functions (`pg_stat_statements.track = all`), which
 * cost the database work without a round trip.
 */
export interface FlowBreakdown {
  readonly transactions: number;
  readonly settings: number;
  readonly access: number;
  readonly audit: number;
  readonly journal: number;
  readonly repeats: number;
  readonly distinct: number;
  readonly nested: number;
}

/** One flow's database cost. */
export interface FlowCost {
  /** Wall time of the flow's requests, milliseconds. */
  readonly wallMs: number;
  readonly statements: number;
  readonly rows: number;
  readonly buffers: number;
  readonly tempBytes: number;
  readonly execMs: number;
  /** Rows read by sequential scans, per table (the five largest). */
  readonly seqRows: Readonly<Record<string, number>>;
  readonly top: readonly FlowStatement[];
  /** What the statements are, by kind ({@link FlowBreakdown}). */
  readonly breakdown: FlowBreakdown;
  /** The statements sent most often (the thirty with the most calls). */
  readonly topByCalls: readonly { readonly calls: number; readonly query: string }[];
  /**
   * Statements whose planned cost is above `jit_above_cost` (100,000 by
   * default): with `jit = on` Postgres compiles each execution of them.
   * From `EXPLAIN (GENERIC_PLAN)` of the flow's statements, as a superuser
   * (so without the RLS filters, a little below the real cost).
   */
  readonly jit: {
    readonly statements: number;
    readonly calls: number;
    readonly costliest: readonly string[];
  };
  readonly note?: string;
}

function arg(flag: string, fallback?: string): string {
  const i = process.argv.indexOf(flag);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v !== undefined) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`${flag} is required`);
}

const BLOCK_BYTES = 8192;
/** What starts a flow's marker statement in the server log (plan-scans.ts). */
export const FLOW_MARKER = "caelo-flow: ";
/** Postgres's default `jit_above_cost`. */
const JIT_ABOVE_COST = 100_000;

async function main(): Promise<void> {
  const fixture = (await Bun.file(arg("--fixture")).json()) as ScaleGateFixture;
  const baseUrl = arg("--base-url").replace(/\/$/, "");
  const out = arg("--out", "");
  const baselinePath = arg("--baseline", "");
  const quietMs = Number(arg("--quiet-ms", "3000"));
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      "profile-flows.ts resets the server's statistics as a superuser, writes through MCP and runs real Stages: point it at the seeded throwaway install and set CAELO_SCALE_GATE_THROWAWAY_DB=1",
    );
  }
  const superUrl = process.env.PG_SUPERUSER_URL;
  const secret = process.env.CAELO_INTERNAL_SECRET;
  if (!superUrl || !secret)
    throw new Error("PG_SUPERUSER_URL and CAELO_INTERNAL_SECRET are required");
  const pg = new SQL(superUrl, { max: 1 });
  await pg.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");

  const editor = fixture.editors[0];
  const token = fixture.mcpTokens[0];
  if (!editor || !token) throw new Error("the fixture has no editor or no MCP token");
  const cookie = { cookie: `caelo_session=${editor.sessionToken}` };
  const mcp = { "content-type": "application/json", "x-caelo-mcp-token": token };
  const get = async (path: string): Promise<string> => {
    const res = await fetch(`${baseUrl}${path}`, { headers: cookie });
    const text = await res.text();
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return text;
  };
  let chatSessionId = "";
  const tool = async (toolName: string, args: unknown): Promise<string> => {
    for (;;) {
      const res = await fetch(`${baseUrl}/api/mcp/tool`, {
        method: "POST",
        headers: mcp,
        body: JSON.stringify({ toolName, args, chatSessionId }),
      });
      const text = await res.text();
      if (res.status === 429) {
        await Bun.sleep(2000);
        continue;
      }
      if (!res.ok) throw new Error(`${toolName}: HTTP ${res.status} ${text.slice(0, 400)}`);
      const body = JSON.parse(text) as { ok: boolean; content: string };
      if (!body.ok) throw new Error(`${toolName}: ${body.content.slice(0, 600)}`);
      return body.content;
    }
  };

  /** Wait until no statement of the admin has run for `quietMs`. */
  const quiet = async (): Promise<void> => {
    let last = -1;
    let since = Date.now();
    for (;;) {
      const r = (await pg`
        SELECT COALESCE(sum(calls), 0)::bigint AS n FROM pg_stat_statements
         WHERE query NOT ILIKE '%pg_stat_statements%'`) as { n: string }[];
      const n = Number(r[0]?.n ?? 0);
      if (n !== last) {
        last = n;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) return;
      await Bun.sleep(250);
    }
  };

  const flows: Record<string, FlowCost> = {};
  const flow = async (name: string, run: () => Promise<string | undefined>): Promise<void> => {
    await quiet();
    await pg`SELECT pg_stat_statements_reset()`;
    await pg`SELECT pg_stat_reset()`;
    // A marker in the server log: with auto_explain on, plan-scans.ts
    // reads which flow each logged plan belongs to from it.
    await pg.unsafe(`SELECT '${FLOW_MARKER}${name.replace(/'/g, "")}' AS flow`);
    const t0 = performance.now();
    let note: string | undefined;
    try {
      note = await run();
    } catch (e) {
      note = `failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    }
    const wallMs = Math.round(performance.now() - t0);
    await quiet();
    // Table statistics reach the views about a second after the backend idles.
    await Bun.sleep(1200);
    const total = (await pg`
      SELECT COALESCE(sum(calls) FILTER (WHERE toplevel), 0)::bigint AS statements,
             COALESCE(sum(rows) FILTER (WHERE toplevel), 0)::bigint AS rows,
             COALESCE(sum(shared_blks_hit + shared_blks_read) FILTER (WHERE toplevel), 0)::bigint AS buffers,
             COALESCE(sum(temp_blks_written) FILTER (WHERE toplevel), 0)::bigint AS temp,
             COALESCE(sum(total_exec_time) FILTER (WHERE toplevel), 0)::float8 AS ms
        FROM pg_stat_statements WHERE query NOT ILIKE '%pg_stat_statements%'`) as Record<
      string,
      string | number
    >[];
    const top = (await pg`
      SELECT calls::bigint AS calls, rows::bigint AS rows,
             (shared_blks_hit + shared_blks_read)::bigint AS buffers,
             temp_blks_written::bigint AS temp, total_exec_time::float8 AS ms,
             left(regexp_replace(query, '\\s+', ' ', 'g'), 400) AS query
        FROM pg_stat_statements
       WHERE toplevel AND query NOT ILIKE '%pg_stat_statements%'
       ORDER BY shared_blks_hit + shared_blks_read DESC LIMIT 8`) as Record<
      string,
      string | number
    >[];
    const kinds = (await pg`
      WITH st AS (
        SELECT toplevel, calls,
               CASE
                 WHEN query ~* '^\\s*(begin|commit|rollback|start transaction)' THEN 'transactions'
                 WHEN query ~* '^\\s*select\\s+set_config' OR query ~* '^\\s*set\\s+local' THEN 'settings'
                 WHEN query ~* 'caelo_branch_visible|FROM user_roles ur|FROM sessions s' THEN 'access'
                 WHEN query ~* '^\\s*insert into audit_events' THEN 'audit'
                 WHEN query ~* 'pg_current_snapshot|FROM entity_changes' THEN 'journal'
                 ELSE 'other'
               END AS kind
          FROM pg_stat_statements WHERE query NOT ILIKE '%pg_stat_statements%')
      SELECT COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'transactions'), 0)::bigint AS transactions,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'settings'), 0)::bigint AS settings,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'access'), 0)::bigint AS access,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'audit'), 0)::bigint AS audit,
             COALESCE(sum(calls) FILTER (WHERE toplevel AND kind = 'journal'), 0)::bigint AS journal,
             COALESCE(sum(calls - 1) FILTER (WHERE toplevel AND kind = 'other'), 0)::bigint AS repeats,
             COALESCE(count(*) FILTER (WHERE toplevel AND kind = 'other'), 0)::bigint AS distinct_statements,
             COALESCE(sum(calls) FILTER (WHERE NOT toplevel), 0)::bigint AS nested
        FROM st`) as Record<string, string>[];
    const byCalls = (await pg`
      SELECT calls::bigint AS calls, left(regexp_replace(query, '\\s+', ' ', 'g'), 300) AS query
        FROM pg_stat_statements
       WHERE toplevel AND query NOT ILIKE '%pg_stat_statements%'
       ORDER BY calls DESC, query LIMIT 30`) as { calls: string; query: string }[];
    const seq = (await pg`
      SELECT schemaname || '.' || relname AS t, seq_tup_read::bigint AS n
        FROM pg_stat_user_tables WHERE seq_tup_read > 0 ORDER BY seq_tup_read DESC LIMIT 5`) as {
      t: string;
      n: string;
    }[];
    const planned = (await pg`
      SELECT calls::bigint AS calls, query FROM pg_stat_statements
       WHERE toplevel AND query NOT ILIKE '%pg_stat_statements%'
         AND query ~* '^\\s*(select|with|insert|update|delete)'`) as {
      calls: string;
      query: string;
    }[];
    const overJit: { cost: number; calls: number; query: string }[] = [];
    for (const st of planned) {
      try {
        const plan = (await pg.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${st.query}`)) as {
          "QUERY PLAN": { Plan: { "Total Cost": number } }[];
        }[];
        const cost = plan[0]?.["QUERY PLAN"]?.[0]?.Plan?.["Total Cost"] ?? 0;
        if (cost > JIT_ABOVE_COST) overJit.push({ cost, calls: Number(st.calls), query: st.query });
      } catch {
        // A statement EXPLAIN cannot plan without its parameter types: not counted.
      }
    }
    overJit.sort((a, b) => b.cost - a.cost);
    const t = total[0] ?? {};
    const k = kinds[0] ?? {};
    flows[name] = {
      breakdown: {
        transactions: Number(k.transactions ?? 0),
        settings: Number(k.settings ?? 0),
        access: Number(k.access ?? 0),
        audit: Number(k.audit ?? 0),
        journal: Number(k.journal ?? 0),
        repeats: Number(k.repeats ?? 0),
        distinct: Number(k.distinct_statements ?? 0),
        nested: Number(k.nested ?? 0),
      },
      topByCalls: byCalls.map((c) => ({ calls: Number(c.calls), query: c.query })),
      jit: {
        statements: overJit.length,
        calls: overJit.reduce((sum, o) => sum + o.calls, 0),
        costliest: overJit
          .slice(0, 5)
          .map(
            (o) =>
              `${Math.round(o.cost)} x${o.calls}: ${o.query.replace(/\s+/g, " ").slice(0, 160)}`,
          ),
      },
      wallMs,
      statements: Number(t.statements ?? 0),
      rows: Number(t.rows ?? 0),
      buffers: Number(t.buffers ?? 0),
      tempBytes: Number(t.temp ?? 0) * BLOCK_BYTES,
      execMs: Math.round(Number(t.ms ?? 0)),
      seqRows: Object.fromEntries(seq.map((s) => [s.t.replace(/^public\./, ""), Number(s.n)])),
      top: top.map((s) => ({
        calls: Number(s.calls),
        rows: Number(s.rows),
        buffers: Number(s.buffers),
        tempBytes: Number(s.temp) * BLOCK_BYTES,
        ms: Math.round(Number(s.ms) * 10) / 10,
        query: String(s.query),
      })),
      ...(note ? { note } : {}),
    };
    const f = flows[name];
    console.log(
      `[flow] ${name}: ${f?.statements} statements, ${f?.rows} rows, ${f?.buffers} buffers, ` +
        `${f?.tempBytes} temp bytes, ${f?.execMs} ms in the database, ${wallMs} ms wall, ` +
        `${f?.jit.statements} statements planned above the JIT threshold (${f?.jit.calls} calls)${note ? ` — ${note}` : ""}`,
    );
  };

  const pages = fixture.editorPages;
  const page = (i: number) => {
    const p = pages[(i * 7) % pages.length];
    if (!p) throw new Error("the fixture has no editor pages");
    return p;
  };

  // The admin's first requests load every plugin and warm its caches: not a flow.
  await get(`/edit?page=${page(0).id}&chat=${editor.chatSessionId}`);
  const opened = await fetch(`${baseUrl}/api/mcp/session`, {
    method: "POST",
    headers: mcp,
    body: JSON.stringify({ newSession: true, title: "Flow profile" }),
  });
  if (!opened.ok) throw new Error(`MCP session: HTTP ${opened.status} ${await opened.text()}`);
  chatSessionId = ((await opened.json()) as { chatSessionId: string }).chatSessionId;
  await tool("list_plugins", {});

  await flow("editor page load (3 pages)", async () => {
    for (let i = 1; i <= 3; i += 1)
      await get(`/edit?page=${page(i).id}&chat=${editor.chatSessionId}`);
    return undefined;
  });
  await flow("notifications and open changes (the editor's side panels)", async () => {
    await get("/api/notifications");
    await get("/content/changes").catch(() => undefined);
    return undefined;
  });
  await flow("preview on the draft (3 pages, first render)", async () => {
    for (let i = 1; i <= 3; i += 1) {
      await get(`/edit/preview-by-path${page(i).path}?branch=${fixture.draftBranchId}`);
    }
    return undefined;
  });
  await flow("preview on the draft (the same 3 pages again)", async () => {
    for (let i = 1; i <= 3; i += 1) {
      await get(`/edit/preview-by-path${page(i).path}?branch=${fixture.draftBranchId}`);
    }
    return undefined;
  });
  await flow("agent reads (context, page list, one page)", async () => {
    await tool("caelo_get_context", {}).catch(() => undefined);
    await tool("list_pages", { limit: 50 });
    await tool("inspect_page_render", { pageId: page(4).id });
    await tool("list_content_instances", { limit: 50 }).catch(() => undefined);
    await tool("list_lists", {});
    return undefined;
  });
  const edited: string[] = [];
  await flow("agent edit turn (3 content writes, 1 page write)", async () => {
    for (let i = 5; i <= 7; i += 1) {
      await tool("set_page_module_content_many", {
        items: [
          {
            pageId: page(i).id,
            blockName: "content",
            position: 0,
            contentValues: {
              heading: `Edited by the flow profile ${i}`,
              body: `<p>${"A rewritten paragraph. ".repeat(20)}</p>`,
            },
          },
        ],
      });
      edited.push(page(i).id);
    }
    await tool("update_pages_many", {
      items: [{ pageId: page(5).id, title: "Retitled by the flow profile" }],
    }).catch((e) => console.log(`[flow] update_pages_many: ${String(e).slice(0, 200)}`));
    return undefined;
  });
  await flow("agent translation step (create_variant + content)", async () => {
    const source = fixture.untranslated[0];
    if (!source) return "no untranslated page left";
    const slug = `${source.path.replace(/^\//, "")}-de`;
    const created = await tool("create_variant", {
      sourcePageId: source.id,
      localeCode: "de",
      slug,
    });
    const variantId = /"(?:pageId|variantPageId|newPageId)"\s*:\s*"([0-9a-f-]{36})"/.exec(
      created,
    )?.[1];
    if (!variantId) return `create_variant answered without a page id: ${created.slice(0, 200)}`;
    await tool("set_page_module_content_many", {
      items: [
        {
          pageId: variantId,
          blockName: "content",
          position: 0,
          contentValues: { heading: `Übersetzt: ${slug}`, body: "<p>Auf Deutsch.</p>" },
        },
      ],
    });
    return undefined;
  });
  const tick = async (): Promise<string> => {
    const res = await fetch(`${baseUrl}/api/internal/scheduler/tick`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await mintTickToken(secret)}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    const text = await res.text();
    if (!res.ok) return `tick answered HTTP ${res.status}: ${text.slice(0, 300)}`;
    const ran = (JSON.parse(text) as { ran?: { key: string; outcome: string }[] }).ran ?? [];
    const failed = ran.filter((r) => r.outcome !== "ok");
    return `${ran.length} tasks${failed.length ? `, not ok: ${failed.map((f) => `${f.key} ${f.outcome}`).join(", ")}` : ""}`;
  };
  await flow("scheduler tick", tick);
  // Right after a tick: only the tasks that run on every tick are due.
  // Unmeasured ticks go first, until two in a row ran the same number of
  // tasks: the measured tick above takes longer on a larger site and on a
  // slower machine (the plugins' backfills, tasks the tick's time budget
  // put off), and what is left over or comes due meanwhile would count as
  // growth with the site.
  let settled = await tick();
  for (let i = 0; i < 20; i += 1) {
    const next = await tick();
    if (next === settled) break;
    settled = next;
  }
  await flow("scheduler tick with nothing due", tick);
  const stage = async (): Promise<string> => {
    const answer = await tool("stage_changes", {});
    for (let i = 0; i < 600; i += 1) {
      const status = await tool("get_stage_status", {}).catch(() => "");
      if (!/running|pending|queued|in progress/i.test(status)) break;
      await Bun.sleep(1000);
    }
    return answer.replace(/\s+/g, " ").slice(0, 300);
  };
  await flow("Stage (the first after seeding: merge, staging build, finish)", stage);
  // The change is written outside the measured flow, and the plugins'
  // change consumers settle before the Stage starts (`flow` waits).
  await tool("set_page_module_content_many", {
    items: [
      {
        pageId: page(8).id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "One page changed", body: "<p>Only this page changed.</p>" },
      },
    ],
  });
  await flow("Stage (one page changed)", stage);
  const articleModule = (await pg`
    SELECT id::text AS id FROM modules WHERE slug = 'sg-article' AND deleted_at IS NULL`) as {
    id: string;
  }[];
  const moduleId = articleModule[0]?.id;
  if (moduleId) {
    await tool("update_modules_many", {
      items: [
        {
          moduleId,
          html: '<article class="changed"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>',
        },
      ],
    }).catch((e) => console.log(`[flow] update_modules_many: ${String(e).slice(0, 300)}`));
    await flow("Stage (one shared module changed, used on every page)", stage);
  }
  // Undo: one unstaged change of this chat (written outside the measured
  // flow), taken back. What it reads of the draft is this chat's pending
  // work, not the branch's history.
  await tool("set_page_module_content_many", {
    items: [
      {
        pageId: page(9).id,
        blockName: "content",
        position: 0,
        contentValues: { heading: "To be undone", body: "<p>This change is undone.</p>" },
      },
    ],
  });
  await flow("undo (this chat's one unstaged change)", async () => {
    const answer = await tool("undo_this_chat", {});
    return answer.replace(/\s+/g, " ").slice(0, 200);
  });

  const lines = [
    "| flow | statements | rows | buffers | temp bytes | db ms | calls above the JIT cost |",
    "|---|---|---|---|---|---|---|",
  ];
  const baseline = baselinePath
    ? ((await Bun.file(baselinePath).json()) as Record<string, FlowCost>)
    : null;
  const cell = (
    name: string,
    field: "statements" | "rows" | "buffers" | "tempBytes" | "execMs",
  ) => {
    const now = flows[name]?.[field] ?? 0;
    const was = baseline?.[name]?.[field];
    return was === undefined ? `${now}` : `${was} → ${now}`;
  };
  for (const name of Object.keys(flows)) {
    lines.push(
      `| ${name} | ${cell(name, "statements")} | ${cell(name, "rows")} | ${cell(name, "buffers")} | ${cell(name, "tempBytes")} | ${cell(name, "execMs")} | ${baseline?.[name] ? `${baseline[name]?.jit?.calls ?? "?"} → ` : ""}${flows[name]?.jit.calls ?? 0} |`,
    );
  }
  console.log(lines.join("\n"));
  if (out) await Bun.write(out, JSON.stringify(flows, null, 2));
  await pg.end();
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
