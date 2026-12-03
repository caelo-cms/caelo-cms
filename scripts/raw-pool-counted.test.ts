// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — every connection production code checks out of a pool is
 * counted by the adapter (`DatabaseAdapter.poolPressure`).
 *
 * The count decides two things: whether an MCP call is told to come back
 * later (#1375), and what an exhausted pool's error says. That error used
 * to claim "every connection is busy" without looking; it now reports how
 * many connections are in use, which is only true while nothing takes a
 * connection behind the count's back.
 *
 * Transactions through the adapter are counted, and so are `begin()` and
 * `reserve()` on the raw handles (`rawAdmin()`, `rawPublic()`): the rate
 * limiter, the provider resolver and the GC workers open theirs that way. A
 * statement sent straight to a raw handle is not counted, and neither is
 * anything sent through the adapter's drizzle handles (`adapter.admin`,
 * `adapter.public`). This scan counts every such use in production code;
 * each one must be reviewed and listed here with its number, so a second
 * use in an allowed file fails like a first one anywhere else.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

const ROOTS = ["apps", "packages"];

/**
 * Uncounted uses of a pool handle that were reviewed: how many each file
 * has, and why they may stay.
 */
const UNCOUNTED: Record<string, { readonly uses: number; readonly why: string }> = {
  "apps/api-gateway/src/server.ts": {
    uses: 1,
    why: "the isolation probe at boot (databaseIsolationProblems): a handful of statements, once, before the first request",
  },
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "build" || name.startsWith(".")) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else out.push(path);
  }
  return out;
}

function isProductionSource(path: string): boolean {
  if (!path.endsWith(".ts") || path.endsWith(".d.ts")) return false;
  if (/\.(test|bench)\.ts$/.test(path)) return false;
  return !/(^|\/)(__tests__|e2e|e2e-livedit|test-support|bench|scripts)\//.test(path);
}

/** A raw handle taken from an adapter. */
const RAW_HANDLE = /\.raw(?:Admin|Public)\(\)/g;
/** … and what the adapter counts on it. */
const COUNTED = /^\s*\.(?:begin|reserve)\(/;
/**
 * A drizzle pool handle taken from an adapter (`adapter.admin`,
 * `ctx.adapter.public`, `this.#adapter.admin`): nothing sent through it is
 * counted. The word boundary keeps `adapter.adminUrl` and the like out.
 */
const DRIZZLE_HANDLE = /[A-Za-z_#]*[aA]dapter\.(?:admin|public)\b(?!\s*[:(])/g;

/** How often `text` uses a pool handle for something the adapter does not count. */
function uncountedUses(text: string): number {
  let uncounted = 0;
  for (const match of text.matchAll(RAW_HANDLE)) {
    const after = text.slice((match.index ?? 0) + match[0].length);
    if (!COUNTED.test(after)) uncounted += 1;
  }
  return uncounted + [...text.matchAll(DRIZZLE_HANDLE)].length;
}

const SCANNED = ROOTS.flatMap((root) => sources(resolve(REPO_ROOT, root)))
  .map((path) => relative(REPO_ROOT, path))
  .filter(isProductionSource)
  // The adapter defines the handles.
  .filter((path) => path !== "packages/query-api/src/adapter.ts")
  .map((path) => ({ path, text: readFileSync(resolve(REPO_ROOT, path), "utf8") }));

describe("#1772 — the pool's in-use count covers every production checkout", () => {
  it("scans the real sources", () => {
    expect(SCANNED.length).toBeGreaterThan(1000);
    const callers = SCANNED.filter((s) => s.text.match(RAW_HANDLE)).map((s) => s.path);
    // The paths the issue names: rate limits, the provider resolver, the GC workers.
    expect(callers).toContain("packages/admin-core/src/rate-limit.ts");
    expect(callers).toContain("packages/admin-core/src/ai/provider-resolver.ts");
    expect(callers).toContain("packages/admin-core/src/chat-image-gc-worker.ts");
    expect(callers).toContain("packages/admin-core/src/proposal-gc-worker.ts");
  });

  it("a pool handle is only used for begin() or reserve(), which the adapter counts", () => {
    const found = Object.fromEntries(
      SCANNED.map((s) => [s.path, uncountedUses(s.text)] as const).filter(([, uses]) => uses > 0),
    );
    // Per file and per use: one more in an allowed file fails too.
    expect(found).toEqual(
      Object.fromEntries(Object.entries(UNCOUNTED).map(([path, entry]) => [path, entry.uses])),
    );
    for (const entry of Object.values(UNCOUNTED)) expect(entry.why.length).toBeGreaterThan(20);
  });

  it("recognises the shapes it guards against", () => {
    expect(uncountedUses("await adapter.rawAdmin().begin(async (tx) => {")).toBe(0);
    expect(uncountedUses("const c = await this.#adapter.rawPublic()\n  .reserve();")).toBe(0);
    expect(uncountedUses("await adapter.rawAdmin()`SELECT 1`;")).toBe(1);
    expect(uncountedUses("await adapter.rawAdmin().unsafe('SELECT 1');")).toBe(1);
    expect(uncountedUses("const sql = adapter.rawPublic();")).toBe(1);
    // Two uses in one file are two.
    expect(uncountedUses("probe(adapter.rawPublic());\nother(adapter.rawPublic());")).toBe(2);
    // The drizzle handles, however the adapter is named.
    expect(uncountedUses("await adapter.admin.execute(sql`SELECT 1`);")).toBe(1);
    expect(uncountedUses("await ctx.adapter.public.select().from(t);")).toBe(1);
    expect(uncountedUses("const db = this.#adapter.admin;")).toBe(1);
    expect(uncountedUses("await queryAdapter.public.transaction(async (tx) => {});")).toBe(1);
    // Not the handles: other members, an options key, a method of that name.
    expect(
      uncountedUses("adapter.adminUrl; adapter.publicDatabase; adapter.hasAdminDatabase;"),
    ).toBe(0);
    expect(
      uncountedUses("new Thing({ adapter, admin: true }); adapter.poolPressure('admin');"),
    ).toBe(0);
  });

  it("the adapter counts begin() and reserve() on the raw handles, and its own probes", () => {
    const adapter = readFileSync(resolve(REPO_ROOT, "packages/query-api/src/adapter.ts"), "utf8");
    expect(adapter).toContain('demand.beginHold("raw.begin")');
    expect(adapter).toContain('demand.beginHold("raw.reserve")');
    expect(adapter).toContain('beginHold("ping")');
    expect(adapter).toContain('beginHold("verifyRoles")');
  });
});
