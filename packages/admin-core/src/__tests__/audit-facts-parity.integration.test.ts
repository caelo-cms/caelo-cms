// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the core findings checks read per-page facts, and an audit reads
 * no page whose facts it already holds; neither may change one finding.
 *
 * 1. The golden list: the bent oracle site (fixtures/audit-facts-site.ts)
 *    is staged once and its audit runs the real way. Its findings, ids
 *    replaced by names, equal `audit-facts-parity.golden.json`, which this
 *    test wrote on main at 830a2c6c7, before the checks read facts: every
 *    check then read every page's HTML.
 * 2. The oracle: after each mutation of a catalogue, and then after each
 *    step of a seeded random sequence, the Stage's own audit (which keeps
 *    the facts of every page whose file is unchanged) gives exactly the
 *    findings of an audit of the same build that keeps nothing and reads
 *    every page. The incremental audit must also have read exactly the
 *    pages the Stage built to other bytes: an audit that reads everything
 *    would prove nothing. Several mutations change one page and the
 *    findings of another, which is kept (a card copy removed, a link to
 *    the lonely page added): the rules across pages judge kept facts.
 *
 * `CAELO_ORACLE_STEPS` (default 4) sets the length of the random sequence,
 * `CAELO_ORACLE_SEED` its seed.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import {
  auditOfStage,
  bendSite,
  bentPage,
  card,
  changedPaths,
  free,
  fullAuditOf,
  keptFactsOf,
  namedFindings,
  nav,
  pointGoneLink,
  setFreeBody,
} from "./fixtures/audit-facts-site.js";
import { OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = "tqf";
const GOLDEN = join(import.meta.dir, "audit-facts-parity.golden.json");
const STEPS = Number(process.env.CAELO_ORACLE_STEPS ?? "4");
const SEED = Number(process.env.CAELO_ORACLE_SEED ?? "1885");

let site: OracleSite;
let previousSample: string | undefined;

beforeAll(async () => {
  resetPluginHost();
  // The kept pages read again per audit are random: none here, so the pages
  // an audit reads are exactly the ones it holds no facts for.
  previousSample = process.env.CAELO_AUDIT_FACTS_SAMPLE;
  process.env.CAELO_AUDIT_FACTS_SAMPLE = "0";
  site = await OracleSite.open(PFX);
  await site.seed();
  await bendSite(site);
}, 240_000);

afterAll(async () => {
  if (previousSample === undefined) delete process.env.CAELO_AUDIT_FACTS_SAMPLE;
  else process.env.CAELO_AUDIT_FACTS_SAMPLE = previousSample;
  await site.close();
});

/**
 * Stage after `mutate` and hold the Stage's own audit to the oracle: the
 * same findings as an audit that reads every page, having read only the
 * pages the Stage built to other bytes.
 */
async function mutateAndCompare(
  mutate: () => Promise<unknown>,
  reach: "some" | "every" = "some",
): Promise<string[]> {
  await mutate();
  const staged = await site.stage();
  const incremental = await auditOfStage(site, staged);
  const full = await fullAuditOf(site, staged);
  const findings = await namedFindings(site, incremental.findings);
  expect(findings).toEqual(await namedFindings(site, full.findings));
  expect(incremental.read).toEqual(await changedPaths(site, staged));
  if (reach === "some") expect(full.read.length).toBeGreaterThan(incremental.read.length);
  else expect(incremental.read).toEqual(full.read);
  return findings;
}

const has = (findings: readonly string[], rule: string, page: string) =>
  findings.some((f) => f.includes(`"ruleId":"${rule}"`) && f.includes(`<page:${page}>`));

describe("#1885 — findings from per-page facts", () => {
  it("equal the golden list today's checks gave on the same site", async () => {
    const staged = await site.stage();
    const audited = await auditOfStage(site, staged);
    const named = await namedFindings(site, audited.findings);
    if (process.env.CAELO_WRITE_AUDIT_GOLDEN === "1") {
      await writeFile(GOLDEN, `${JSON.stringify(named, null, 2)}\n`);
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as string[];
    expect(named).toEqual(golden);
    // The audit that keeps nothing agrees, page for page.
    expect(await namedFindings(site, (await fullAuditOf(site, staged)).findings)).toEqual(golden);
  }, 240_000);
});

describe("#1885 — an audit that keeps facts equals one that reads every page", () => {
  it("nothing changed: no page is read", async () => {
    await mutateAndCompare(async () => {});
  }, 180_000);

  it("one page's text: that page only", async () => {
    await mutateAndCompare(() => site.body(site.ids.team as string, "The team, reworded", null));
  }, 180_000);

  it("another page's text: the last Stage's own audit kept the first page's facts", async () => {
    // #1885 review — the full audit's writes are taken back (fullAuditOf):
    // the facts of the page read one Stage ago are the incremental audit's.
    const kept = await keptFactsOf(site);
    const team = kept.records.filter((r) => (r as { page_id: string }).page_id === site.ids.team);
    expect(team).toHaveLength(1);
    await mutateAndCompare(() =>
      site.body(site.ids.n1 as string, "News 1, reworded", site.ids.n1 ?? null),
    );
    // Not read, not written: the record is the one the last Stage's own
    // audit wrote (a full audit's write would carry another time).
    const after = (await keptFactsOf(site)).records.filter(
      (r) => (r as { page_id: string }).page_id === site.ids.team,
    );
    expect(after).toEqual(team);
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

  it("a page unpublished: its findings go; its kept facts are never read and go with its build record", async () => {
    await mutateAndCompare(() =>
      site.run("pages.set_status_many", { pageIds: [site.ids.friend as string], status: "draft" }),
    );
    // The audit asks only for the pages of the build; a record of the page
    // stays as long as the build record keeps the page (cascade).
    const kept = await site.sql(
      (tx) => tx`SELECT (SELECT count(*)::int FROM quality_page_facts
                          WHERE page_id = ${site.ids.friend as string}::uuid) AS facts,
                        (SELECT count(*)::int FROM stage_page_records
                          WHERE page_id = ${site.ids.friend as string}::uuid) AS records`,
    );
    const [row] = kept as { facts: number; records: number }[];
    expect(row?.facts).toBeLessThanOrEqual(row?.records ?? 0);
  }, 180_000);

  it("the header module's markup: every page is read again", async () => {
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

describe("#1885 review — the kept pages read again (the sample)", () => {
  async function withSample<T>(n: string, fn: () => Promise<T>): Promise<T> {
    process.env.CAELO_AUDIT_FACTS_SAMPLE = n;
    try {
      return await fn();
    } finally {
      process.env.CAELO_AUDIT_FACTS_SAMPLE = "0";
    }
  }

  it("the default three: a Stage that changed nothing reads three kept pages and finds what a full audit finds", async () => {
    await withSample("3", async () => {
      const staged = await site.stage();
      const incremental = await auditOfStage(site, staged);
      const full = await fullAuditOf(site, staged);
      expect(await namedFindings(site, incremental.findings)).toEqual(
        await namedFindings(site, full.findings),
      );
      // The pages built to other bytes (pages never published live carry
      // the Stage's time), and three kept pages besides.
      const changed = await changedPaths(site, staged);
      expect(changed.filter((p) => !incremental.read.includes(p))).toEqual([]);
      expect(incremental.read.filter((p) => !changed.includes(p))).toHaveLength(3);
    });
  }, 180_000);

  it("a kept page whose file is not the record's fails the audit", async () => {
    await withSample("1000", async () => {
      const staged = await site.stage();
      // The file of a page the record says is unchanged, altered after the build.
      const [team] = (await site.sql(
        (tx) => tx`SELECT current_path FROM pages WHERE id = ${site.ids.team as string}::uuid`,
      )) as { current_path: string }[];
      expect(await changedPaths(site, staged)).not.toContain(team?.current_path);
      const file = join(staged.buildDir, (team?.current_path ?? "").slice(1), "index.html");
      await writeFile(file, `${await readFile(file, "utf8")}<!-- altered -->`);
      // The audit reads every kept page again here, and refuses to vouch.
      await expect(auditOfStage(site, staged)).rejects.toThrow(
        /facts-record-mismatch.*than the Stage's build record names/,
      );
    });
  }, 180_000);
});
