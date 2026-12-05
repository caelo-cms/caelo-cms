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
interface BentModule {
  readonly name: string;
  readonly html: string;
  readonly js?: string;
  readonly values?: Record<string, unknown>;
  readonly fields?: readonly Record<string, unknown>[];
}

const CARDS = (title: string) =>
  `<div class="card"><div class="card-body"><h3>${title}</h3><p>Card text for ${title}.</p></div><span class="tag">new</span></div>`;
/** Three hand-written links to pages of the site (the same set in two modules). */
const nav = (site: OracleSite) =>
  `<p><a href="/${site.prefix}-about">About</a> <a href="/${site.prefix}-news">News</a> <a href="/">Home</a></p>`;

/** A page of the site whose body is `modules`. */
export async function bentPage(
  site: OracleSite,
  name: string,
  modules: readonly BentModule[],
): Promise<string> {
  const pageId = await site.page(name);
  site.ids[name] = pageId;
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
  return pageId;
}

/** Bend the seeded oracle site (see the file comment). */
export async function bendSite(site: OracleSite): Promise<void> {
  const free = (name: string, body: string): BentModule => ({
    name,
    html: '<section class="free">{{body}}</section>',
    values: { body },
  });
  await bentPage(site, "cards-a", [
    {
      name: "cards a",
      // Written to a page's path; pointed at nothing below (the write tools refuse it).
      html: `<section class="free">{{body}}<a class="gone" href="/${site.prefix}-about">gone</a></section>`,
      values: { body: `${CARDS("Alpha")}${CARDS("Beta")}` },
    },
    free("nav a", nav(site)),
  ]);
  await bentPage(site, "cards-b", [free("cards b", CARDS("Gamma")), free("nav b", nav(site))]);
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
  await site.sql(
    (tx) => tx`
      UPDATE modules SET html = replace(html, ${`href="caelo:page/${site.ids.about}"`}, 'href="/nothing-here"')
      WHERE display_name = ${`${site.prefix} cards a`}`,
  );
  await site.body(site.ids.about as string, "About us", site.ids.team as string);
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
  /** The staged pages whose HTML the audit's job fetched, by path. */
  readonly fetched: string[];
}

/**
 * Audit `staged` the real way: queue its audit, run the audit's job in this
 * process against a loopback origin over the Stage's build directory, and
 * read back what it recorded.
 */
export async function auditStage(site: OracleSite, staged: OracleStage): Promise<AuditedStage> {
  const enqueued = await execute(site.registry, site.adapter, ORACLE_HUMAN, "quality_audits.enqueue", {
    deployRunId: staged.runId,
    chatSessionId: null,
    branch: null,
  });
  if (!enqueued.ok) throw new Error(`quality_audits.enqueue: ${JSON.stringify(enqueued.error)}`);
  const auditRunId = (enqueued.value as { auditRunId: string }).auditRunId;
  // The staged pages only: probes of assets are not the audit's reads of pages.
  const fetched: string[] = [];
  const fetchPage: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if ((init?.method ?? "GET") === "GET" && !url.pathname.startsWith("/_")) fetched.push(url.pathname);
    return fetch(input, init);
  };
  await drainAuditQueue({
    adapter: site.adapter,
    registry: site.registry,
    checks: coreChecksOverOps(site, ORACLE_SYS, cleanLighthouse),
    fetchPage,
    env: { provider: "self-hosted", loopbackSource: () => localBuildSource(staged.buildDir) },
  });
  return { auditRunId, findings: await recordedFindings(site, auditRunId), fetched: fetched.sort() };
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
  return findings.map((f) =>
    JSON.stringify(f)
      .replace(uuid, name)
      .replace(/https?:\/\/127\.0\.0\.1:\d+/g, "<staging>")
      .replaceAll(site.prefix, "<pfx>"),
  );
}
