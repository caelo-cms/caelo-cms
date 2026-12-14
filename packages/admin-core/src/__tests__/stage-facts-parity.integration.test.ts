// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the audit of a pipeline Stage judges
 * from the facts the Stage took while it rendered, and reads no page
 * (`docs/quality-checks.md`, "Facts taken while the page is rendered").
 * None of that may change one finding.
 *
 * 1. The golden list: the bent oracle site (fixtures/audit-facts-site.ts)
 *    is staged on the pipeline and audited the real way. Its findings equal
 *    `audit-facts-parity.golden.json`, the list the checks gave on main at
 *    830a2c6c7, when every check read every page's HTML (#1885 holds the
 *    generator's audit to the same list). The audit fetched no page.
 * 2. The oracle: after each mutation of a catalogue, and then after each
 *    step of a seeded random sequence, the Stage's own audit gives exactly
 *    the findings of an audit of the same build that reads every page from
 *    staging and keeps nothing. The Stage rendered only what the mutation
 *    reaches, so most pages' facts are the ones an earlier Stage took: the
 *    rules across pages judge kept facts of kept pages.
 * 3. Derived state (CLAUDE.md §2): after the mutations, the facts the
 *    Stages kept equal the facts a Stage that renders every page takes
 *    (maintained == rebuilt, `stage_pipeline.rebuild`), and every page's
 *    facts were taken from the file the record names.
 * 4. No fallback: kept facts that are gone fail the audit loudly; it does
 *    not read the pages instead.
 *
 * `CAELO_ORACLE_STEPS` (default 4) sets the length of the random sequence,
 * `CAELO_ORACLE_SEED` its seed.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { CORE_FACTS_SHARED } from "../quality/checks/core-facts.js";
import { joinFacts } from "../quality/checks/page-facts-parts.js";
import { decodeChunkFacts, STAGE_FACTS_CONSUMER } from "../quality/stage-facts/chunk-facts.js";
import { readCommittedPages } from "../stage/pipeline/record.js";
import { pipelineKeys } from "../stage/pipeline/store.js";
import {
  auditOfStage,
  bendSite,
  bentPage,
  card,
  everyPageAuditOf,
  free,
  namedFindings,
  nav,
  pointGoneLink,
  reAuditOf,
  setFreeBody,
} from "./fixtures/audit-facts-site.js";
import { ORACLE_SYS, OracleSite, type OracleStage } from "./fixtures/incremental-oracle.js";

const PFX = "tsf";
const GOLDEN = join(import.meta.dir, "audit-facts-parity.golden.json");
const STEPS = Number(process.env.CAELO_ORACLE_STEPS ?? "4");
const SEED = Number(process.env.CAELO_ORACLE_SEED ?? "1872");

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};

function setEnv(name: string, value: string): void {
  if (!(name in envBefore)) envBefore[name] = process.env[name];
  process.env[name] = value;
}

beforeAll(async () => {
  resetPluginHost();
  setEnv("CAELO_STAGE_PIPELINE", "1");
  // Several chunks and two shards, so a page's facts lie in the object of
  // the chunk it was last rendered in, among other chunks' objects.
  setEnv("CAELO_PIPELINE_CHUNK_PAGES", "3");
  setEnv("CAELO_PIPELINE_SHARDS", "2");
  // No sampled pages: a Stage renders what its change reaches, nothing else.
  setEnv("CAELO_STAGE_SAMPLE_PAGES", "0");
  site = await OracleSite.open(PFX);
  // Where the audit's job finds the pipeline's kept objects (the Stages
  // below name the root with every call).
  setEnv("CAELO_OUTPUT_ROOT", site.root);
  await site.seed();
  await bendSite(site);
}, 240_000);

afterAll(async () => {
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.close();
});

/** How many pages a Stage rendered, and how many the site builds. */
async function renderedOf(staged: OracleStage): Promise<{ rendered: number; built: number }> {
  const [row] = (await site.sql(
    (tx) => tx`
      SELECT (SELECT count(*)::int FROM stage_pipeline_pages p
               WHERE p.target_id = ${site.stagingTargetId}::uuid AND p.built
                 AND p.gen_to IS NULL AND p.run_id = ${staged.runId}::uuid) AS rendered,
             (SELECT count(*)::int FROM stage_pipeline_pages p
               WHERE p.target_id = ${site.stagingTargetId}::uuid AND p.built
                 AND p.gen_to IS NULL) AS built`,
  )) as { rendered: number; built: number }[];
  return { rendered: row?.rendered ?? -1, built: row?.built ?? -1 };
}

/**
 * Stage after `mutate` and hold the Stage's own audit to the oracle: the
 * same findings as an audit of the same build that reads every page, with
 * no page fetched.
 */
async function mutateAndCompare(
  mutate: () => Promise<unknown>,
  reach: "some" | "every" = "some",
): Promise<string[]> {
  await mutate();
  const staged = await site.stage();
  const fromFacts = await auditOfStage(site, staged);
  expect(fromFacts.read).toEqual([]);
  const everyPage = await everyPageAuditOf(site, staged);
  const findings = await namedFindings(site, fromFacts.findings);
  expect(findings).toEqual(await namedFindings(site, everyPage.findings));
  // The oracle did read the build's pages, all of them.
  const { rendered, built } = await renderedOf(staged);
  expect(everyPage.read).toHaveLength(built);
  // A change that reaches some pages leaves the others' facts as kept.
  if (reach === "some") expect(rendered).toBeLessThan(built);
  else expect(rendered).toBe(built);
  return findings;
}

const has = (findings: readonly string[], rule: string, page: string) =>
  findings.some((f) => f.includes(`"ruleId":"${rule}"`) && f.includes(`<page:${page}>`));

/** Every built page's kept facts, read the way the audit finds them: through the record. */
async function keptFacts(): Promise<
  Map<string, { address: unknown; hash: string; recorded: string | null; facts: unknown }>
> {
  const pages = await site.adapter.withAdminTransaction(
    ORACLE_SYS,
    (tx) => readCommittedPages(tx, site.stagingTargetId, null, 10_000),
    { holder: "test.committed_pages" },
  );
  const objects = new Map<string, ReturnType<typeof decodeChunkFacts>>();
  const out = new Map<
    string,
    { address: unknown; hash: string; recorded: string | null; facts: unknown }
  >();
  for (const page of pages) {
    const key = pipelineKeys.consumerKept(page.runId, page.chunk, STAGE_FACTS_CONSUMER);
    let object = objects.get(key);
    if (object === undefined) {
      object = decodeChunkFacts(await readFile(join(site.root, "output/staging/pipeline", key)));
      objects.set(key, object);
    }
    const kept = object.body.pages[page.pageId];
    if (kept === undefined) throw new Error(`no kept facts of page ${page.pageId} in ${key}`);
    const parts = new Map(Object.entries(object.body.parts));
    out.set(page.pageId, {
      address: { path: kept.path, urlPath: kept.urlPath, notFound: kept.notFound },
      hash: kept.hash,
      recorded: page.outputHash,
      facts: { deps: kept.deps, facts: joinFacts(kept.facts, parts, CORE_FACTS_SHARED) },
    });
  }
  return out;
}

describe("#1872 — findings from the facts a pipeline Stage took", () => {
  it("equal the golden list the checks gave when they read every page's HTML", async () => {
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    const audited = await auditOfStage(site, staged);
    // No page was fetched: every fact came with the Stage.
    expect(audited.read).toEqual([]);
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as string[];
    expect(await namedFindings(site, audited.findings)).toEqual(golden);
    // The audit that reads every page agrees, page for page.
    const everyPage = await everyPageAuditOf(site, staged);
    expect(everyPage.read.length).toBeGreaterThan(0);
    expect(await namedFindings(site, everyPage.findings)).toEqual(golden);
  }, 240_000);
});

describe("#1872 — an audit from kept facts equals one that reads every page", () => {
  it("nothing changed: no page is rendered, every page's facts are kept ones", async () => {
    await mutateAndCompare(async () => {});
  }, 180_000);

  it("one page's text", async () => {
    await mutateAndCompare(() => site.body(site.ids.team as string, "The team, reworded", null));
  }, 180_000);

  it("a card copy removed on one page clears the other page's repeated markup, which is kept", async () => {
    const findings = await mutateAndCompare(() =>
      setFreeBody(site, "cards b", "<p>No card here any more.</p>"),
    );
    expect(has(findings, "structure/repeated-markup", "cards-a")).toBe(false);
  }, 180_000);

  it("the copy back: the kept page's finding returns", async () => {
    const findings = await mutateAndCompare(() => setFreeBody(site, "cards b", card("Gamma")));
    expect(has(findings, "structure/repeated-markup", "cards-a")).toBe(true);
  }, 180_000);

  it("a new page linking the lonely page clears its orphan warning", async () => {
    const findings = await mutateAndCompare(() =>
      bentPage(site, "friend", [
        free("friend", `<p><a href="/${site.prefix}-lonely">a friend</a></p>`),
      ]),
    );
    expect(has(findings, "links/orphan-page", "lonely")).toBe(false);
    expect(has(findings, "links/orphan-page", "friend")).toBe(true);
  }, 180_000);

  it("the broken link fixed on its page", async () => {
    const findings = await mutateAndCompare(() =>
      pointGoneLink(site, "/nothing-here", `caelo:page/${site.ids.about}`),
    );
    expect(has(findings, "links/broken-internal", "cards-a")).toBe(false);
  }, 180_000);

  it("a page unpublished: its findings go, and its kept facts are never asked for", async () => {
    const findings = await mutateAndCompare(() =>
      site.run("pages.set_status_many", { pageIds: [site.ids.friend as string], status: "draft" }),
    );
    expect(findings.some((f) => f.includes("<page:friend>"))).toBe(false);
  }, 180_000);

  it("the header module's markup: every page is rendered and its facts taken again", async () => {
    await mutateAndCompare(
      () =>
        site.sql(
          (
            tx,
          ) => tx`UPDATE modules SET html = replace(html, '<nav class="menu">', '<nav class="menu main">')
                   WHERE id = ${site.headerModuleId}::uuid`,
        ),
      "every",
    );
  }, 180_000);

  it(`a seeded random sequence of ${STEPS} edits (seed ${SEED})`, async () => {
    let state = SEED >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const edits: (() => Promise<unknown>)[] = [
      () =>
        site.body(
          site.ids[pick(["team", "n1", "n3"])] as string,
          `Text ${Math.floor(random() * 1e6)}`,
          null,
        ),
      () =>
        setFreeBody(
          site,
          pick(["cards b", "cards c"]),
          pick([card("Omega"), "<p>plain</p>", `${card("Psi")}${card("Chi")}`]),
        ),
      () => setFreeBody(site, pick(["nav a", "nav b"]), pick([nav(site), "<p>none</p>"])),
      () =>
        setFreeBody(
          site,
          "lonely",
          pick(["<p>Nobody links here.</p>", `<p><a href="/${site.prefix}-ld">ld</a></p>`]),
        ),
    ];
    for (let i = 0; i < STEPS; i += 1) await mutateAndCompare(pick(edits));
  }, 600_000);
});

describe("#1872 — the kept facts are derived state", () => {
  it("what the Stages kept equals what a Stage that renders every page takes", async () => {
    // After the mutations above: most pages' facts are from earlier Stages.
    const maintained = await keptFacts();
    expect(maintained.size).toBeGreaterThan(8);
    for (const [pageId, kept] of maintained) {
      // Taken from the file the record names for the page.
      expect({ pageId, hash: kept.hash }).toEqual({ pageId, hash: kept.recorded });
    }
    await site.run("stage_pipeline.rebuild", { targetId: site.stagingTargetId });
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    const rebuilt = await keptFacts();
    expect([...rebuilt.keys()].sort()).toEqual([...maintained.keys()].sort());
    for (const [pageId, kept] of rebuilt) {
      expect({ pageId, hash: kept.hash }).toEqual({ pageId, hash: kept.recorded });
      const before = maintained.get(pageId);
      // The address and the facts; the hash differs where a page shows the
      // Stage's own time.
      expect({ pageId, address: kept.address, facts: kept.facts }).toEqual({
        pageId,
        address: before?.address,
        facts: before?.facts,
      });
    }
    // And the audit of the rebuilt Stage finds what an audit that reads every page finds.
    const fromFacts = await auditOfStage(site, staged);
    expect(fromFacts.read).toEqual([]);
    expect(await namedFindings(site, fromFacts.findings)).toEqual(
      await namedFindings(site, (await everyPageAuditOf(site, staged)).findings),
    );
  }, 300_000);
});

describe("#1872 — kept facts that cannot be used fail the audit; no page is read instead", () => {
  it("a kept object that is gone", async () => {
    const staged = await site.stage();
    await auditOfStage(site, staged);
    const pages = await site.adapter.withAdminTransaction(
      ORACLE_SYS,
      (tx) => readCommittedPages(tx, site.stagingTargetId, null, 10_000),
      { holder: "test.committed_pages" },
    );
    const first = pages[0];
    if (first === undefined) throw new Error("the record holds no page");
    const inThatChunk = pages.filter((p) => p.runId === first.runId && p.chunk === first.chunk);
    await rm(
      join(
        site.root,
        "output/staging/pipeline",
        pipelineKeys.consumerKept(first.runId, first.chunk, STAGE_FACTS_CONSUMER),
      ),
    );
    const again = await reAuditOf(site, staged);
    expect(again.errors.map((e) => e.code)).toContain("facts-missing");
    expect(again.errors.find((e) => e.code === "facts-missing")?.message).toContain(
      `${inThatChunk.length} page(s) could not be checked`,
    );
    // The audit is not clean, and no page was read in place of the facts.
    expect(again.status).not.toBe("passed");
    expect(again.read).toEqual([]);
  }, 180_000);
});
