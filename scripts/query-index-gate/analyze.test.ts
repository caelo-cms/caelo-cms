// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED } from "./allowlist.js";
import {
  distinctFindings,
  evaluate,
  isRiStatement,
  normaliseFilter,
  parseCatalogTsv,
  parsePlanLog,
  policyTermsOf,
  renderReport,
  serverLogBytes,
  unitePlanLogs,
} from "./analyze.js";

/** Plan entries as seqscan-filter.ts prints them (tabs as Postgres logs them). */
const LOG = [
  "@@caelo/redirects.collapse@@ LOG:  plan:",
  "\tQuery Text: SELECT id FROM redirects WHERE to_path = $1",
  "\tSeq Scan on public.redirects",
  "\t  Filter: ((redirects.to_path = $1) AND (current_setting('caelo.actor_kind'::text, true) = 'system'::text))",
  "@@END",
  "@@caelo/pages.list@@ LOG:  plan:",
  "\tQuery Text: SELECT * FROM pages ORDER BY id",
  "\tSeq Scan on public.pages p",
  "\t  Filter: (NULLIF(current_setting('caelo.actor_kind'::text, true), ''::text) IS NOT NULL)",
  "@@END",
  "@@caelo/media.delete_many@@ LOG:  plan:",
  '\tQuery Text: UPDATE ONLY "public"."pages_seo" SET "og_image_asset_id" = NULL WHERE $1 OPERATOR(pg_catalog.=) "og_image_asset_id"',
  "\tUpdate on public.pages_seo x",
  "\t  ->  Seq Scan on public.pages_seo x",
  "\t        Filter: ($1 = x.og_image_asset_id)",
  "@@END",
  "@@caelo/plugin_storage.delete@@ LOG:  plan:",
  '\tQuery Text: DELETE FROM ONLY "plugin_forms"."submissions" WHERE $1 OPERATOR(pg_catalog.=) "page_id"',
  "\tDelete on plugin_forms.submissions",
  "\t  ->  Seq Scan on plugin_forms.submissions",
  "\t        Filter: ($1 = submissions.page_id)",
  "@@END",
  "@@caelo/chat.list@@ LOG:  plan:",
  "\tQuery Text:",
  "\t  SELECT id FROM chat_sessions WHERE kind = 'x' ORDER BY created_at LIMIT 5",
  "\tLimit",
  "\t  ->  Index Scan using chat_sessions_created_at_idx on public.chat_sessions s",
  "\t        Filter: (s.kind = 'x'::text)",
  "\t  ->  Index Scan using chat_sessions_pkey on public.chat_sessions c",
  "\t        Index Cond: (c.id = $1)",
  "\t        Filter: (c.kind = 'y'::text)",
  "@@END",
  "",
].join("\n");

describe("query index gate analyzer (#1293)", () => {
  const entries = parsePlanLog(LOG);
  const findings = distinctFindings(entries);

  it("attributes each plan to its adapter tag and first statement line", () => {
    expect(entries.map((e) => e.holder)).toEqual([
      "redirects.collapse",
      "pages.list",
      "media.delete_many",
      "plugin_storage.delete",
      "chat.list",
    ]);
    expect(entries[4]?.query).toStartWith("SELECT id FROM chat_sessions");
  });

  it("keeps the op's own filter, drops RLS terms, and skips RLS-only reads", () => {
    const redirects = findings.find((f) => f.relation === "public.redirects");
    expect(redirects?.filter).toBe("(to_path = ?)");
    expect(findings.some((f) => f.relation === "public.pages")).toBe(false);
  });

  it("classifies Postgres's RI statements as FK checks", () => {
    expect(findings.find((f) => f.relation === "public.pages_seo")?.kind).toBe("fk");
    expect(isRiStatement("SELECT id FROM pages WHERE id = $1")).toBe(false);
  });

  it("reports a whole-index walk with a filter, not an index lookup", () => {
    const chat = findings.filter((f) => f.relation === "public.chat_sessions");
    expect(chat.map((f) => [f.filter, f.scan])).toEqual([["(kind = ?)", "index"]]);
    // An index leading with the filter's column: the walk was a cost tie on
    // a near-empty table, not a missing index.
    const withIndex = distinctFindings(entries, {
      policies: new Map(),
      leadingColumns: new Map([["public.chat_sessions", ["kind"]]]),
    });
    expect(withIndex.some((f) => f.relation === "public.chat_sessions")).toBe(false);
  });

  it("#1853: reads a bitmap scan of a partial index without an Index Cond as a whole read, gated", () => {
    const policy =
      "(NULLIF(current_setting('caelo.actor_kind'::text, true), ''::text) IS NOT NULL)";
    const plan = (holder: string, scan: string[]) =>
      [
        `@@caelo/${holder}@@ LOG:  plan:`,
        "\tQuery Text: SELECT r.id FROM content_instances r WHERE r.deleted_at IS NULL AND r.values::text ~* 'font|--'",
        ...scan,
        "@@END",
      ].join("\n");
    // The font-text rebuild (#1918) as head plans it: the partial shared-first
    // index (#1853) stands in for `deleted_at IS NULL`, so its Bitmap Index
    // Scan has no Index Cond, and the filter shows only on the heap scan.
    const bitmap = parsePlanLog(
      plan("themes.rebuild_content_font_texts", [
        "\tBitmap Heap Scan on public.content_instances r",
        "\t  Recheck Cond: (r.deleted_at IS NULL)",
        `\t  Filter: (${policy} AND ((r."values")::text ~* 'font|--'::text))`,
        "\t  ->  Bitmap Index Scan on content_instances_shared_first_idx",
      ]),
    );
    // The same read as main planned it, before the index.
    const seq = parsePlanLog(
      plan("themes.rebuild_content_font_texts", [
        "\tSeq Scan on public.content_instances r",
        `\t  Filter: ((r.deleted_at IS NULL) AND ${policy} AND ((r."values")::text ~* 'font|--'::text))`,
      ]),
    );
    // The core table is in the catalog dump; no index leads with a filter column.
    const catalog = {
      policies: new Map(),
      leadingColumns: new Map([["public.content_instances", ["id", "module_id"]]]),
    };
    const found = distinctFindings(bitmap, catalog);
    expect(found.map((f) => [f.relation, f.filter, f.scan])).toEqual([
      ["public.content_instances", '(deleted_at IS NULL) AND (("values")~* ?)', "bitmap"],
    ]);
    // The same finding, so one allowlist entry holds for either plan.
    expect(distinctFindings(seq, catalog).map((f) => f.filter)).toEqual([found[0]?.filter]);
    // Gated like a Seq Scan, not advisory like an index walk.
    expect(evaluate(found, []).violations.map((f) => f.relation)).toEqual([
      "public.content_instances",
    ]);
    const restored = ALLOWED.filter(
      (r) => r.table === "public.content_instances" && r.op === "themes.rebuild_content_font_texts",
    );
    expect(evaluate(found, restored).violations).toEqual([]);
    // With an Index Cond the bitmap is a lookup: nothing to report.
    const lookup = parsePlanLog(
      plan("content_instances.get", [
        "\tBitmap Heap Scan on public.content_instances r",
        "\t  Recheck Cond: (r.id = $1)",
        `\t  Filter: (${policy} AND ((r."values")::text ~* 'font|--'::text))`,
        "\t  ->  Bitmap Index Scan on content_instances_pkey",
        "\t        Index Cond: (r.id = $1)",
      ]),
    );
    expect(distinctFindings(lookup, catalog)).toEqual([]);
    // A selective partial index (#1918's synced placements) serves its
    // predicate without an Index Cond: an indexed read, not a whole one.
    const selective = parsePlanLog(
      plan("pages.list_shared_content", [
        "\tBitmap Heap Scan on public.page_modules pm",
        "\t  Recheck Cond: (pm.sync_mode = 'synced'::text)",
        `\t  Filter: ${policy}`,
        "\t  ->  Bitmap Index Scan on page_modules_synced_idx",
      ]),
    );
    expect(distinctFindings(selective, catalog)).toEqual([]);
  });

  it("#1853: a whole read without a filter is no finding; a bitmap tie on an uncatalogued table is advisory", () => {
    // `count(*) … WHERE deleted_at IS NULL`: no filter of its own (the
    // flow budget's whole-read rule measures it, not this gate).
    const whole = parsePlanLog(
      [
        "@@caelo/pages.count@@ LOG:  plan:",
        "\tQuery Text: SELECT count(*) FROM content_instances WHERE deleted_at IS NULL",
        "\tAggregate",
        "\t  ->  Index Only Scan using content_instances_shared_first_idx on public.content_instances",
        "@@END",
      ].join("\n"),
    );
    expect(distinctFindings(whole, { policies: new Map(), leadingColumns: new Map() })).toEqual([]);
    // A plugin table the catalog dump lacks: the read by group_id may be a
    // tie with its group_id index, so it is reported, not gated.
    const plugin = parsePlanLog(
      [
        "@@caelo/plugin_storage.read_by_keys@@ LOG:  plan:",
        "\tQuery Text: SELECT t.id FROM plugin_international_site.page_variants t WHERE t.group_id IN ($1)",
        "\tBitmap Heap Scan on plugin_international_site.page_variants t",
        "\t  Recheck Cond: ((t.caelo_deleted_at IS NULL) AND (t.caelo_chat_branch_id IS NULL))",
        "\t  Filter: (t.group_id = ANY ($1))",
        "\t  ->  Bitmap Index Scan on caelo_ix_page_variants_live",
        "@@END",
      ].join("\n"),
    );
    const found = distinctFindings(plugin, { policies: new Map(), leadingColumns: new Map() });
    expect(found.map((f) => f.scan)).toEqual(["index"]);
    expect(evaluate(found, []).violations).toEqual([]);
  });

  it("fails unexplained findings and leaves core FK checks to the FK lint", () => {
    const v = evaluate(findings, []);
    expect(v.coveredByFkLint).toBe(1);
    expect(v.violations.map((f) => f.relation).sort()).toEqual([
      "plugin_forms.submissions",
      "public.redirects",
    ]);
    // A whole-index walk is advisory: on a near-empty table it can tie with a lookup.
    expect(v.advisory.map((f) => f.relation)).toEqual(["public.chat_sessions"]);
    expect(renderReport(v, entries.length)).toContain("unindexed filter");
  });

  it("keeps a Seq Scan whatever order its index-walk twin comes in", () => {
    const walk = [
      "@@caelo/x.list@@ LOG:  plan:",
      "\tQuery Text: SELECT id FROM t WHERE k = $1 ORDER BY id",
      "\tIndex Scan using t_pkey on public.t",
      "\t  Filter: (t.k = $1)",
    ].join("\n");
    const seq = [
      "@@caelo/x.list@@ LOG:  plan:",
      "\tQuery Text: SELECT id FROM t WHERE k = $1",
      "\tSeq Scan on public.t",
      "\t  Filter: (t.k = $1)",
    ].join("\n");
    for (const log of [`${walk}\n@@END\n${seq}\n@@END\n`, `${seq}\n@@END\n${walk}\n@@END\n`]) {
      const v = evaluate(distinctFindings(parsePlanLog(log)), []);
      expect(v.violations.map((f) => [f.relation, f.scan])).toEqual([["public.t", "seq"]]);
      expect(v.advisory.map((f) => f.scan)).toEqual(["index"]);
    }
  });

  it("reads a Filter with JSON operators (-> is not a plan child there)", () => {
    const log = [
      "@@caelo/fonts.find@@ LOG:  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE payload ->> 'slug' = $1",
      "\tSeq Scan on public.t",
      "\t  Filter: ((t.payload ->> 'slug'::text) = $1)",
      "@@END",
      "",
    ].join("\n");
    expect(distinctFindings(parsePlanLog(log)).map((f) => f.filter)).toEqual([
      "((payload ->> ?) = ?)",
    ]);
  });

  it("keeps every scan of a plan the cut splits, with its Filter", async () => {
    // A filtered scan deep in a long plan, an unfiltered one in the kept
    // tail: the cut must not hide the first (Codex review, #1293).
    const plan = [
      "@@caelo/x.huge@@ LOG:  plan:",
      "\tQuery Text: SELECT huge",
      "\tAppend",
      "\t  ->  Seq Scan on public.a",
      "\t        Filter: (a.k = $1)",
      ...Array.from({ length: 900 }, (_, i) => `\t  ->  Result r${i}`),
      "\t  ->  Seq Scan on public.b",
      "@@@@ LOG:  next",
      "",
    ].join("\n");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "seqscan-filter.ts")], {
      stdin: new Blob([plan]),
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain("@@TRUNCATED");
    const v = evaluate(distinctFindings(parsePlanLog(out)), []);
    expect(v.violations.map((f) => [f.relation, f.filter])).toEqual([["public.a", "(k = ?)"]]);
  });

  it("keeps the Filter of a scan node on the head's last line (Codex review)", async () => {
    const plan = [
      "@@caelo/x.edge@@ LOG:  plan:",
      "\tQuery Text: SELECT edge",
      ...Array.from({ length: 37 }, (_, i) => `\t  ->  Result r${i}`),
      "\t  ->  Seq Scan on public.c",
      "\t        Filter: (c.k = $1)",
      ...Array.from({ length: 500 }, (_, i) => `\t  ->  Result s${i}`),
      "@@@@ LOG:  next",
      "",
    ].join("\n");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "seqscan-filter.ts")], {
      stdin: new Blob([plan]),
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    expect(out).toContain("@@TRUNCATED");
    const v = evaluate(distinctFindings(parsePlanLog(out)), []);
    expect(v.violations.map((f) => [f.relation, f.filter])).toEqual([["public.c", "(k = ?)"]]);
  });

  it("fails closed when the filter's cut took the scan an entry was kept for", () => {
    const log = [
      "@@caelo/x.big@@ LOG:  plan:",
      "\tQuery Text: SELECT huge",
      "\t@@TRUNCATED 5000 lines dropped",
      "\t        ->  Result",
      "@@END",
      "",
    ].join("\n");
    const v = evaluate(distinctFindings(parsePlanLog(log)), []);
    expect(v.violations.map((f) => f.relation)).toEqual(["(truncated plan)"]);
  });

  it("passes allowlisted findings, and fails a stale entry", () => {
    const allowed = [
      { table: "public.redirects", reason: "test" },
      { table: "plugin_forms.*", reason: "test" },
      { table: "public.gone", reason: "test" },
    ];
    const v = evaluate(findings, allowed);
    expect(v.violations).toEqual([]);
    expect(v.allowed).toBe(2);
    expect(v.stale).toEqual([{ table: "public.gone", reason: "test" }]);
  });

  it("#1966: one entry covers a query in both plan shapes, and stays in use in either", () => {
    // media.list's search as two shard splits planned it: a walk of the
    // recent index (its partial predicate leaves `deleted_at IS NULL` out of
    // the Filter) and a bitmap read of a partial live-row index (whose
    // Recheck Cond the finding keeps).
    const plan = (shape: string[]) =>
      [
        "@@caelo/media.list@@ LOG:  plan:",
        "\tQuery Text: SELECT id FROM media_assets WHERE deleted_at IS NULL AND (alt ILIKE $1 OR original_name ILIKE $2) ORDER BY created_at DESC, id LIMIT $3",
        "\tLimit",
        ...shape,
        "@@END",
        "",
      ].join("\n");
    const search =
      "((media_assets.alt ~~* '%deadbeef%'::text) OR (media_assets.original_name ~~* '%deadbeef%'::text))";
    const walk = plan([
      "\t  ->  Index Scan using media_assets_recent_idx on public.media_assets",
      `\t        Filter: ${search}`,
    ]);
    const bitmap = plan([
      "\t  ->  Sort",
      "\t        ->  Bitmap Heap Scan on public.media_assets",
      "\t              Recheck Cond: (media_assets.deleted_at IS NULL)",
      `\t              Filter: ${search}`,
      "\t              ->  Bitmap Index Scan on media_assets_sha256_live_unique",
    ]);
    const catalog = {
      policies: new Map(),
      leadingColumns: new Map([["public.media_assets", ["created_at", "id", "sha256"]]]),
    };
    const walked = distinctFindings(parsePlanLog(walk), catalog);
    const read = distinctFindings(parsePlanLog(bitmap), catalog);
    expect(walked.map((f) => [f.scan, f.filter])).toEqual([
      ["index", "((alt ~~* ?) OR (original_name ~~* ?))"],
    ]);
    expect(read.map((f) => [f.scan, f.filter])).toEqual([
      ["bitmap", "(deleted_at IS NULL) AND ((alt ~~* ?) OR (original_name ~~* ?))"],
    ]);
    // Without an entry the bitmap read fails the gate and the walk is advisory.
    expect(evaluate(read, []).violations).toHaveLength(1);
    expect(evaluate(walked, []).advisory).toHaveLength(1);
    const entry = ALLOWED.find((r) => r.table === "public.media_assets" && r.op === "media.list");
    expect(entry).toBeDefined();
    for (const findings of [walked, read, [...walked, ...read]]) {
      const v = evaluate(findings, [entry as (typeof ALLOWED)[number]]);
      expect({ violations: v.violations, advisory: v.advisory, stale: v.stale }).toEqual({
        violations: [],
        advisory: [],
        stale: [],
      });
      expect(v.allowed).toBe(findings.length);
    }
    // Another filter of the same op is not covered.
    const other = read.map((f) => ({ ...f, filter: "(deleted_at IS NULL) AND ((slug ~~* ?))" }));
    expect(evaluate(other, [entry as (typeof ALLOWED)[number]]).violations).toHaveLength(1);
  });

  it("drops the relation's RLS policy terms, also OR-ed permissive ones", () => {
    const quals = parseCatalogTsv(
      [
        "public.mcp_tokens\t(caelo_mcp_tokens_manage_all() OR (actor_id = caelo_mcp_token_principal()))",
        "public.mcp_tokens\t(NULLIF(current_setting('caelo.actor_kind'::text, true), ''::text) IS NOT NULL)",
      ].join("\n"),
    );
    const own = ["t", "mcp_tokens"];
    const terms = policyTermsOf(quals.get("public.mcp_tokens") ?? [], own);
    expect(
      normaliseFilter(
        "((caelo_mcp_tokens_manage_all() OR (t.actor_id = caelo_mcp_token_principal())) AND (t.revoked_at IS NULL) AND (t.name = $1))",
        own,
        terms,
      ),
    ).toBe("(revoked_at IS NULL) AND (name = ?)");
    // Without the policies the policy term reads as an op filter.
    expect(normaliseFilter("(t.actor_id = caelo_mcp_token_principal())", own)).toBe(
      "(actor_id = caelo_mcp_token_principal())",
    );
  });

  it("a policy's literal does not exempt an op's predicate with another value", () => {
    const own = ["form_submissions"];
    const terms = policyTermsOf(["(status = 'approved'::text)"], own);
    expect(normaliseFilter("(form_submissions.status = 'approved'::text)", own, terms)).toBe("");
    expect(normaliseFilter("(form_submissions.status = 'rejected'::text)", own, terms)).toBe(
      "(status = ?)",
    );
    // A literal holding " AND " or "::" is not split or cast-stripped.
    expect(normaliseFilter("((t.a = 'x AND y'::text) AND (t.b = $1))", ["t"])).toBe(
      "(a = ?) AND (b = ?)",
    );
  });

  it("drops session-setting calls, not values that spell one; colN columns count", () => {
    expect(normaliseFilter("(t.title = 'current_setting('::text)", ["t"])).toBe("(title = ?)");
    expect(normaliseFilter("(t.col1 = $1)", ["t"])).toBe("(col1 = ?)");
    // An InitPlan's output is not a column of the table: nothing of the op's left.
    expect(normaliseFilter("(t.id = (InitPlan 1).col1)", ["t"])).toBe("(id = (InitPlan ?).col1)");
    expect(normaliseFilter("((InitPlan 1).col1)", ["t"])).toBe("");
    // A quoted column named like a keyword is a column.
    expect(normaliseFilter('(t."end" = $1)', ["t"])).toBe('("end" = ?)');
  });

  it("reads a live-rows-only filter as a whole-domain read, not a lookup", () => {
    expect(normaliseFilter("((l.chat_branch_id IS NULL) OR (l.chat_branch_id = $1))", ["l"])).toBe(
      "",
    );
    expect(
      normaliseFilter("((t.caelo_deleted_at IS NULL) AND (t.caelo_chat_branch_id IS NULL))", ["t"]),
    ).toBe("");
    expect(normaliseFilter("((l.chat_branch_id IS NULL) AND (l.slug = $1))", ["l"])).toBe(
      "(chat_branch_id IS NULL) AND (slug = ?)",
    );
    expect(normaliseFilter("(c.archived_at IS NULL)", ["c"])).toBe("(archived_at IS NULL)");
  });

  it("normalises literals, numbers, casts and the relation's own qualifier", () => {
    expect(
      normaliseFilter("((t.kind = ANY ('{a,b}'::text[])) AND (t.n > 10) AND (other.x = t.y))", [
        "t",
      ]),
    ).toBe("(kind = ANY (?)) AND (n > ?) AND (other.x = y)");
  });

  it("matches the shipped stream filter's output format", async () => {
    // Feed the plan through the real stream filter: what it keeps is what the
    // analyzer parses, and an Index Scan with an Index Cond alone is dropped.
    const raw = [
      "@@caelo/a.b@@ LOG:  duration: 0.010 ms  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE x = $1",
      "\tSeq Scan on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Output: 1",
      "\t  Filter: (t.x = $1)",
      "@@caelo/a.b@@ LOG:  duration: 0.020 ms  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE x = $1",
      "\tSeq Scan on public.t  (cost=0.00..9.00 rows=1 width=4)",
      "\t  Output: 1",
      "\t  Filter: (t.x = $1)",
      "@@caelo/a.c@@ LOG:  duration: 0.010 ms  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE id = $1",
      "\tIndex Scan using t_pkey on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Index Cond: (t.id = $1)",
      // #1853 — a whole bitmap read is kept; a bitmap lookup is not.
      "@@caelo/a.d@@ LOG:  duration: 0.010 ms  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE deleted_at IS NULL AND x ~* 'y'",
      "\tBitmap Heap Scan on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Recheck Cond: (t.deleted_at IS NULL)",
      "\t  Filter: (t.x ~* 'y'::text)",
      "\t  ->  Bitmap Index Scan on t_live_idx  (cost=0.00..1.00 rows=1 width=0)",
      "@@caelo/a.e@@ LOG:  duration: 0.010 ms  plan:",
      "\tQuery Text: SELECT 1 FROM t WHERE id = $1",
      "\tBitmap Heap Scan on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Recheck Cond: (t.id = $1)",
      "\t  ->  Bitmap Index Scan on t_pkey  (cost=0.00..1.00 rows=1 width=0)",
      "\t        Index Cond: (t.id = $1)",
      "@@@@ LOG:  duration: 0.010 ms  plan:",
      "\tQuery Text: DELETE FROM t WHERE x LIKE 'fixture%'",
      "\tSeq Scan on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Filter: (t.x ~~ 'fixture%'::text)",
      "@@@@ LOG:  statement: SELECT 1",
      "",
    ].join("\n");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "seqscan-filter.ts")], {
      stdin: new Blob([raw]),
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const kept = parsePlanLog(out);
    expect(kept.map((e) => e.holder)).toEqual(["a.b", "a.d"]);
    expect(out).not.toContain("cost=");
    expect(out).not.toContain("Output:");
  });

  it("reads a multi-megabyte statement in linear time and keeps its plan", async () => {
    // A bulk INSERT's text: appending each line to one string made the
    // filter quadratic, stalled it, and with it the server (CI, #1293).
    const huge = [
      "@@caelo/bulk.insert@@ LOG:  duration: 1.000 ms  plan:",
      "\tQuery Text: INSERT INTO t SELECT * FROM (VALUES",
      ...Array.from({ length: 200_000 }, (_, i) => `\t  ('${"x".repeat(60)}', ${i}),`),
      "\tSeq Scan on public.t  (cost=0.00..1.00 rows=1 width=4)",
      "\t  Filter: (t.x = $1)",
      "@@@@ LOG:  next",
      "",
    ].join("\n");
    const started = performance.now();
    const proc = Bun.spawn(["bun", join(import.meta.dir, "seqscan-filter.ts")], {
      stdin: new Blob([huge]),
      stdout: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(10_000);
    const [entry] = parsePlanLog(out);
    expect(entry?.query).toStartWith("INSERT INTO t");
    expect(distinctFindings(parsePlanLog(out)).map((f) => f.filter)).toEqual(["(x = ?)"]);
  });

  // CI runs the tier in shards; LOG's five entries split in two, the
  // media.delete_many entry logged by both.
  const ENTRIES = LOG.split("@@END\n")
    .filter((e) => e !== "")
    .map((e) => `${e}@@END\n`);
  const SHARD_A = ENTRIES.slice(0, 3).join("");
  const SHARD_B = ENTRIES.slice(2).join("");

  it("judges the shards' plan logs as one run: each plan once, stale only when no shard matched", () => {
    const united = unitePlanLogs([SHARD_A, SHARD_B]);
    expect(united.map((e) => e.holder)).toEqual(entries.map((e) => e.holder));
    const allowed = [
      { table: "public.redirects", reason: "test" }, // logged by shard A only
      { table: "plugin_forms.*", reason: "test" }, // logged by shard B only
      { table: "public.gone", reason: "test" },
    ];
    const v = evaluate(distinctFindings(united), allowed);
    expect(v.allowed).toBe(2);
    expect(v.stale).toEqual([{ table: "public.gone", reason: "test" }]);
    // One shard alone would call the other shard's entry stale.
    expect(evaluate(distinctFindings(parsePlanLog(SHARD_A)), allowed).stale).toHaveLength(2);
  });

  it("reads how much server log a shard's stream filter counted", () => {
    const stats = "50000000 bytes of server log read\n912345678 bytes of server log read (end)\n";
    expect(serverLogBytes(stats)).toBe(912_345_678);
    expect(serverLogBytes("")).toBe(0);
  });

  it("takes one log, catalog dump pair and stats file per shard, and fails an unobserved shard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "query-index-gate-"));
    const shard = (name: string, log: string, bytes: number): string[] => {
      const at = (file: string) => join(dir, `${name}-${file}`);
      writeFileSync(at("seq.log"), log);
      writeFileSync(at("policies.tsv"), "public.pages\t(true)\n");
      writeFileSync(at("indexes.tsv"), "public.pages\tid\n");
      writeFileSync(at("stats.txt"), `${bytes} bytes of server log read (end)\n`);
      return [
        at("seq.log"),
        "--policies",
        at("policies.tsv"),
        "--indexes",
        at("indexes.tsv"),
        "--stats",
        at("stats.txt"),
      ];
    };
    const run = async (args: string[]) => {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "analyze.ts"), ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
      });
      const [stdout, stderr] = [
        await new Response(proc.stdout).text(),
        await new Response(proc.stderr).text(),
      ];
      return { code: await proc.exited, stdout, stderr };
    };
    const a = shard("a", SHARD_A, 900_000_000);
    const b = shard("b", SHARD_B, 900_000_000);

    const both = await run([...a, ...b]);
    expect(both.stdout).toContain(`${entries.length} distinct Seq Scan plans`);
    expect(both.stdout).toContain("public.redirects");
    expect(both.stdout).toContain("plugin_forms.submissions");

    const unobserved = await run([...a, ...shard("c", SHARD_B, 1_000)]);
    expect(unobserved.code).toBe(1);
    expect(unobserved.stderr).toContain("c-stats.txt");

    const missingStats = await run([...a, ...b.slice(0, -2)]);
    expect(missingStats.code).toBe(2);
  });

  it("every allowlist entry has a reason", () => {
    for (const r of ALLOWED) expect(r.reason.length).toBeGreaterThan(30);
  });
});
