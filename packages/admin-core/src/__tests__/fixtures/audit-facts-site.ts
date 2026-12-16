// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the site the incremental audit is proven on: the oracle site of
 * the incremental Stage (incremental-oracle.ts), bent so that every core
 * findings check has something to find, and the harness that audits a
 * Stage the real way (`quality_audits.enqueue`, the audit's job run in this
 * process with every report through the admin, `drainAuditQueue`).
 *
 * What the bent pages carry, one core rule each or more:
 *   - `cards-a`, `cards-b`: the same card pattern as free markup in a field
 *     value (`structure/repeated-markup`), the same three hand-written links
 *     in two modules (`structure/duplicate-navigation`), a link to a path
 *     nothing serves (`links/broken-internal`);
 *   - `cards-c`: a near copy of the cards (`structure/similar-markup`);
 *   - `ld`: a JSON-LD block a parser refuses (`structured-data/*`), an
 *     inline event handler (`security-headers/inline-handler`), a script
 *     that builds content (`structure/js-rendered-content`);
 *   - `lonely`: linked from nowhere (`links/orphan-page`).
 */

import { execute } from "@caelo-cms/query-api";
import { sampleMetrics } from "../../quality/__tests__/fixtures/sample-metrics.js";
import type { Finding } from "../../quality/checks/findings.js";
import type { AuditJob } from "../../quality/lighthouse-protocol.js";
import type { AuditJobResult } from "../../quality/lighthouse-runner.js";
import { localBuildSource } from "../../quality/staged-origin.js";
import { coreChecksOverOps } from "./core-checks-over-ops.js";
import { drainAuditQueue } from "./drain-audits.js";
import { ORACLE_HUMAN, ORACLE_SYS, type OracleSite, type OracleStage } from "./incremental-oracle.js";

/** A module placed on one page by `pages.build_page`. */
export interface BentModule {
  readonly name: string;
  readonly html: string;
  readonly js?: string;
  readonly values?: Record<string, unknown>;
  readonly fields?: readonly Record<string, unknown>[];
}

/** A card: a pattern deep and specific enough to count (`isPattern`). */
export const card = (title: string) =>
  `<div class="card"><div class="card-body"><h3>${title}</h3><p>Card text for ${title}.</p></div><span class="tag">new</span></div>`;

/** Three hand-written links to pages of the site (the same set in two modules). */
export const nav = (site: OracleSite) =>
  `<p><a href="/${site.prefix}-about">About</a> <a href="/${site.prefix}-news">News</a> <a href="/">Home</a></p>`;

/** A module whose rich-text field carries `body` as free markup. */
export const free = (name: string, body: string): BentModule => ({
  name,
  html: '<section class="free">{{body}}</section>',
  values: { body },
});

/** Replace the body of page `pageId` with `modules`. */
export async function setBody(
  site: OracleSite,
  pageId: string,
  modules: readonly BentModule[],
): Promise<void> {
  await site.run("pages.build_page", {
    page: { pageId },
    modules: modules.map((m) => ({
      blockName: "content",
      displayName: `${site.prefix} ${m.name}`,
      description: `Bent content: ${m.name}.`,
      kind: "content",
      html: m.html,
      ...(m.js !== undefined ? { js: m.js } : {}),
      fields: m.fields ?? [{ name: "body", kind: "richtext", label: "Body" }],
      content: { source: "inline", values: m.values ?? {} },
    })),
  });
}

/** A new published page of the site whose body is `modules`. */
export async function bentPage(
  site: OracleSite,
  name: string,
  modules: readonly BentModule[],
): Promise<string> {
  const pageId = await site.page(name);
  site.ids[name] = pageId;
  await setBody(site, pageId, modules);
  return pageId;
}

/** Point the link in module "cards a" at `href` (the write tools refuse a path nothing serves). */
export async function pointGoneLink(site: OracleSite, from: string, to: string): Promise<void> {
  await site.sql(
    (tx) => tx`
      UPDATE modules SET html = replace(html, ${`href="${from}"`}, ${`href="${to}"`})
      WHERE display_name = ${`${site.prefix} cards a`}`,
  );
}

/**
 * Set the free markup of module "<name>" on every page it is placed on (its
 * content instances' `body`): a change of one module's values only.
 */
export async function setFreeBody(site: OracleSite, name: string, body: string): Promise<void> {
  const changed = await site.sql(
    (tx) => tx`
      UPDATE content_instances ci SET values = jsonb_set(ci.values, '{body}', to_jsonb(${body}::text))
      FROM modules m
      WHERE m.id = ci.module_id AND m.display_name = ${`${site.prefix} ${name}`}
      RETURNING ci.id`,
  );
  if ((changed as unknown[]).length === 0) throw new Error(`no content of module "${name}"`);
}

/** Bend the seeded oracle site (see the file comment). */
export async function bendSite(site: OracleSite): Promise<void> {
  await bentPage(site, "cards-a", [
    {
      name: "cards a",
      html: `<section class="free">{{body}}<a class="gone" href="/${site.prefix}-about">gone</a></section>`,
      values: { body: `${card("Alpha")}${card("Beta")}` },
    },
    free("nav a", nav(site)),
  ]);
  await bentPage(site, "cards-b", [free("cards b", card("Gamma")), free("nav b", nav(site))]);
  await bentPage(site, "cards-c", [
    free(
      "cards c",
      '<div class="card"><div class="card-body"><h3>Delta</h3><p>Card text.</p><em>x</em></div><span class="tag">new</span></div>',
    ),
  ]);
  await bentPage(site, "ld", [
    {
      name: "ld",
      html: '<div class="ld-box"><script type="application/ld+json">{"@context":"https://schema.org","@id":"#x"</script><button class="go" onclick="go()">Go</button><div class="news-feed"></div></div>',
      js: "document.querySelector('.news-feed').innerHTML = '<p>Latest news from the script, written at load</p>';",
      fields: [],
    },
  ]);
  await bentPage(site, "lonely", [free("lonely", "<p>Nobody links here.</p>")]);
  // Stored as a page reference; made a path nothing serves.
  await pointGoneLink(site, `caelo:page/${site.ids.about}`, "/nothing-here");
}

/** Every finding an audit recorded: per page and site-wide, sorted. */
export async function recordedFindings(site: OracleSite, auditRunId: string): Promise<Finding[]> {
  const pages = (await site.sql(
    (tx) => tx`SELECT check_findings FROM quality_audit_pages WHERE audit_run_id = ${auditRunId}::uuid`,
  )) as { check_findings: Finding[] }[];
  const [run] = (await site.sql(
    (tx) => tx`SELECT status, checks FROM quality_audit_runs WHERE id = ${auditRunId}::uuid`,
  )) as { status: string; checks: { siteFindings: Finding[]; errors: unknown[] } | null }[];
  if (!run?.checks) throw new Error(`audit ${auditRunId} recorded no checks (${run?.status})`);
  if (run.checks.errors.length > 0) {
    throw new Error(`audit ${auditRunId} errored: ${JSON.stringify(run.checks.errors)}`);
  }
  const all = [...pages.flatMap((p) => p.check_findings), ...run.checks.siteFindings];
  return all.sort((a, b) => key(a).localeCompare(key(b)));
}

function key(f: Finding): string {
  return `${f.ruleId}\u0000${f.pageId ?? ""}\u0000${f.message}`;
}

/** Lighthouse finding nothing: these audits are about the findings checks. */
async function cleanLighthouse(job: AuditJob): Promise<AuditJobResult> {
  return {
    ok: true,
    pages: job.pages.map((p) => ({
      pageId: p.pageId,
      url: p.url,
      measurement: {
        scores: { performance: 100, accessibility: 100, "best-practices": 100, seo: 100 },
        failingAudits: [],
        metrics: sampleMetrics(),
      },
      performanceRuns: [100, 100, 100],
      renderedText: { ok: true as const, differences: [] },
    })),
    pageErrors: [],
  };
}

/** What one audit of a Stage did and found. */
export interface AuditedStage {
  readonly auditRunId: string;
  readonly findings: Finding[];
  /** The paths of the staged pages whose HTML the audit's job read. */
  readonly read: string[];
}

/** Run every queued audit to its end the real way, counting the pages read. */
async function drain(
  site: OracleSite,
  staged: OracleStage,
  opts: { readonly readEveryPage?: boolean } = {},
): Promise<string[]> {
  const pagePaths = new Set(
    (
      (await site.sql(
        (tx) => tx`SELECT current_path FROM pages
                   WHERE status = 'published' AND deleted_at IS NULL AND chat_branch_id IS NULL`,
      )) as { current_path: string }[]
    ).map((r) => r.current_path),
  );
  const read: string[] = [];
  const fetchPage = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname === "/" ? "/" : url.pathname.replace(/\/$/, "");
    // Pages only: probes are HEAD requests, files of the build no page's path.
    if ((init?.method ?? "GET") === "GET" && pagePaths.has(path)) read.push(path);
    return fetch(input, init);
  }) as typeof fetch;
  await drainAuditQueue({
    adapter: site.adapter,
    registry: site.registry,
    checks: coreChecksOverOps(site, ORACLE_SYS, cleanLighthouse),
    fetchPage,
    env: { provider: "self-hosted", loopbackSource: () => localBuildSource(staged.buildDir) },
    ...(opts.readEveryPage ? { readEveryPage: true } : {}),
  });
  return read.sort();
}

/**
 * The Stage's own audit (deploy.trigger queues one for every staging
 * build), run the real way against a loopback origin over the Stage's build
 * directory: it keeps the facts of every page whose file the audits before
 * it read already.
 */
export async function auditOfStage(site: OracleSite, staged: OracleStage): Promise<AuditedStage> {
  const read = await drain(site, staged);
  const [own] = (await site.sql(
    (tx) => tx`SELECT id::text AS id FROM quality_audit_runs
               WHERE deploy_run_id = ${staged.runId}::uuid ORDER BY created_at LIMIT 1`,
  )) as { id: string }[];
  if (!own) throw new Error(`the Stage ${staged.runId} queued no audit`);
  return { auditRunId: own.id, findings: await recordedFindings(site, own.id), read };
}

/**
 * The oracle of an incremental audit: one that keeps nothing. The kept
 * facts are emptied (`quality_audits.rebuild_page_facts`), and a new audit
 * of the same build reads every page. Afterwards the facts the Stage's own
 * audits kept are put back, as they were: the next Stage's audit reuses
 * what incremental audits wrote, never what this full one wrote.
 */
export async function fullAuditOf(site: OracleSite, staged: OracleStage): Promise<AuditedStage> {
  const kept = await keptFactsOf(site);
  await site.run("quality_audits.rebuild_page_facts", {});
  const enqueued = await execute(site.registry, site.adapter, ORACLE_HUMAN, "quality_audits.enqueue", {
    deployRunId: staged.runId,
    chatSessionId: null,
    branch: null,
  });
  if (!enqueued.ok) throw new Error(`quality_audits.enqueue: ${JSON.stringify(enqueued.error)}`);
  const auditRunId = (enqueued.value as { auditRunId: string }).auditRunId;
  const read = await drain(site, staged);
  await restoreKeptFacts(site, kept);
  return { auditRunId, findings: await recordedFindings(site, auditRunId), read };
}

/**
 * Epic #1872 — the oracle of an audit that judges from the facts a
 * pipeline Stage took while it rendered: a new audit of the same build
 * that reads every page from staging and keeps nothing, the way every
 * audit worked before facts were kept at all.
 */
export async function everyPageAuditOf(
  site: OracleSite,
  staged: OracleStage,
): Promise<AuditedStage> {
  const enqueued = await execute(site.registry, site.adapter, ORACLE_HUMAN, "quality_audits.enqueue", {
    deployRunId: staged.runId,
    chatSessionId: null,
    branch: null,
  });
  if (!enqueued.ok) throw new Error(`quality_audits.enqueue: ${JSON.stringify(enqueued.error)}`);
  const auditRunId = (enqueued.value as { auditRunId: string }).auditRunId;
  const read = await drain(site, staged, { readEveryPage: true });
  return { auditRunId, findings: await recordedFindings(site, auditRunId), read };
}

/**
 * Epic #1872 — a new audit of the same build, run the real way, with what
 * it recorded as it is: its status and its errors are answered, not thrown.
 */
export async function reAuditOf(
  site: OracleSite,
  staged: OracleStage,
): Promise<{
  readonly auditRunId: string;
  readonly status: string;
  readonly errors: { readonly code: string; readonly message: string }[];
  /** The paths of the staged pages whose HTML the audit's job read. */
  readonly read: string[];
}> {
  const enqueued = await execute(site.registry, site.adapter, ORACLE_HUMAN, "quality_audits.enqueue", {
    deployRunId: staged.runId,
    chatSessionId: null,
    branch: null,
  });
  if (!enqueued.ok) throw new Error(`quality_audits.enqueue: ${JSON.stringify(enqueued.error)}`);
  const auditRunId = (enqueued.value as { auditRunId: string }).auditRunId;
  const read = await drain(site, staged);
  const [run] = (await site.sql(
    (tx) => tx`SELECT status, checks FROM quality_audit_runs WHERE id = ${auditRunId}::uuid`,
  )) as {
    status: string;
    checks: { errors: { code: string; message: string }[] } | null;
  }[];
  if (!run) throw new Error(`audit ${auditRunId} is gone`);
  return { auditRunId, status: run.status, errors: run.checks?.errors ?? [], read };
}

/** The kept facts and parts as stored (bytea as base64). */
interface KeptState {
  readonly records: unknown[];
  readonly parts: unknown[];
}

/** Every kept record and part, as stored. Exported for tests. */
export async function keptFactsOf(site: OracleSite): Promise<KeptState> {
  const records = (await site.sql(
    (tx) => tx`SELECT target_id, page_id, facts_key, deps, encode(facts, 'base64') AS facts,
                      to_jsonb(parts) AS parts, updated_at
               FROM quality_page_facts ORDER BY target_id, page_id`,
  )) as unknown[];
  const parts = (await site.sql(
    (tx) => tx`SELECT target_id, digest, encode(items, 'base64') AS items, created_at
               FROM quality_fact_parts ORDER BY target_id, digest`,
  )) as unknown[];
  return { records: [...records], parts: [...parts] };
}

/** Put `kept` back in place of whatever is kept now. */
async function restoreKeptFacts(site: OracleSite, kept: KeptState): Promise<void> {
  await site.sql(async (tx) => {
    await tx`DELETE FROM quality_page_facts`;
    await tx`DELETE FROM quality_fact_parts`;
    await tx`INSERT INTO quality_fact_parts (target_id, digest, items, created_at)
             SELECT x.target_id, x.digest, decode(x.items, 'base64'), x.created_at
             FROM jsonb_to_recordset(${JSON.stringify(kept.parts)}::text::jsonb)
               AS x(target_id uuid, digest text, items text, created_at timestamptz)`;
    await tx`INSERT INTO quality_page_facts (target_id, page_id, facts_key, deps, facts, parts, updated_at)
             SELECT x.target_id, x.page_id, x.facts_key, x.deps, decode(x.facts, 'base64'),
                    ARRAY(SELECT jsonb_array_elements_text(x.parts)), x.updated_at
             FROM jsonb_to_recordset(${JSON.stringify(kept.records)}::text::jsonb)
               AS x(target_id uuid, page_id uuid, facts_key text, deps jsonb, facts text,
                    parts jsonb, updated_at timestamptz)`;
  });
  const now = await keptFactsOf(site);
  if (JSON.stringify(now) !== JSON.stringify(kept)) {
    throw new Error("the oracle could not put back the kept facts as they were");
  }
}

/** The paths of the pages a Stage built to other bytes (added, changed, moved). */
export async function changedPaths(site: OracleSite, staged: OracleStage): Promise<string[]> {
  const rows = (await site.sql(
    (tx) => tx`SELECT p.current_path FROM stage_run_pages r JOIN pages p ON p.id = r.page_id
               WHERE r.run_id = ${staged.runId}::uuid AND r.change IN ('added', 'changed', 'moved')
                 AND p.status = 'published' AND p.deleted_at IS NULL`,
  )) as { current_path: string }[];
  return rows.map((r) => r.current_path).sort();
}

/**
 * `findings` with the ids of `site` replaced by names, and the loopback
 * origin by a fixed one, so a list taken on one run compares with another.
 */
export async function namedFindings(site: OracleSite, findings: readonly Finding[]): Promise<string[]> {
  const names = new Map<string, string>(
    Object.entries(site.ids).map(([name, id]) => [id, `<page:${name}>`]),
  );
  const modules = (await site.sql(
    (tx) => tx`SELECT id::text AS id, display_name FROM modules WHERE display_name LIKE ${`${site.prefix}%`}`,
  )) as { id: string; display_name: string }[];
  for (const m of modules) names.set(m.id, `<module:${m.display_name.slice(site.prefix.length + 1)}>`);
  names.set(site.menuListId, "<list:menu>");
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const others = new Map<string, string>();
  const name = (id: string) =>
    names.get(id) ??
    others.get(id) ??
    (others.set(id, `<id:${others.size + 1}>`).get(id) as string);
  // Sorted once named: ids differ from run to run, names do not.
  return findings
    .map((f) =>
      JSON.stringify(f)
        .replace(uuid, name)
        .replace(/https?:\/\/127\.0\.0\.1:\d+/g, "<staging>")
        .replaceAll(site.prefix, "<pfx>"),
    )
    .sort();
}
