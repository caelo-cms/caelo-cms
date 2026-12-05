// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — the core findings checks read per-page facts, and an audit reads
 * no page whose facts it already holds; neither may change one finding.
 *
 * 1. The golden list: the bent oracle site (fixtures/audit-facts-site.ts)
 *    is staged once and audited the real way. Its findings, ids replaced by
 *    names, equal `audit-facts-parity.golden.json`, which this test wrote
 *    on main at 830a2c6c7, before the checks read facts: every check then
 *    read every page's HTML.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { auditStage, bendSite, namedFindings } from "./fixtures/audit-facts-site.js";
import { OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = "tqf";
const GOLDEN = join(import.meta.dir, "audit-facts-parity.golden.json");

let site: OracleSite;

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open(PFX);
  await site.seed();
  await bendSite(site);
}, 240_000);

afterAll(async () => {
  await site.close();
});

describe("#1885 — findings from per-page facts", () => {
  it("equal the golden list today's checks gave on the same site", async () => {
    const staged = await site.stage();
    const audited = await auditStage(site, staged);
    const named = await namedFindings(site, audited.findings);
    if (process.env.CAELO_WRITE_AUDIT_GOLDEN === "1") {
      await writeFile(GOLDEN, `${JSON.stringify(named, null, 2)}\n`);
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as string[];
    expect(named).toEqual(golden);
  }, 240_000);
});
