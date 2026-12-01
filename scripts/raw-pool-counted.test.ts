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
 * statement sent straight to a raw handle is not counted. This scan lists
 * every production caller of a raw handle; one that does anything but
 * `begin()` or `reserve()` fails here until it is reviewed.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");

const ROOTS = ["apps", "packages"];

/** Uncounted uses of a raw handle that were reviewed, and why each may stay. */
const UNCOUNTED: Record<string, string> = {
  "apps/api-gateway/src/server.ts":
    "the isolation probe at boot (databaseIsolationProblems): a handful of statements, once, before the first request",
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

/** Paths whose source uses a raw handle for something the adapter does not count. */
function uncountedUses(text: string): number {
  let uncounted = 0;
  for (const match of text.matchAll(RAW_HANDLE)) {
    const after = text.slice((match.index ?? 0) + match[0].length);
    if (!COUNTED.test(after)) uncounted += 1;
  }
  return uncounted;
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

  it("a raw handle is only used for begin() or reserve(), which the adapter counts", () => {
    const found = SCANNED.filter((s) => uncountedUses(s.text) > 0)
      .map((s) => s.path)
      .sort();
    expect(found).toEqual(Object.keys(UNCOUNTED).sort());
  });

  it("recognises the shapes it guards against", () => {
    expect(uncountedUses("await adapter.rawAdmin().begin(async (tx) => {")).toBe(0);
    expect(uncountedUses("const c = await this.#adapter.rawPublic()\n  .reserve();")).toBe(0);
    expect(uncountedUses("await adapter.rawAdmin()`SELECT 1`;")).toBe(1);
    expect(uncountedUses("await adapter.rawAdmin().unsafe('SELECT 1');")).toBe(1);
    expect(uncountedUses("const sql = adapter.rawPublic();")).toBe(1);
  });

  it("the adapter counts begin() and reserve() on the raw handles, and its own probes", () => {
    const adapter = readFileSync(resolve(REPO_ROOT, "packages/query-api/src/adapter.ts"), "utf8");
    expect(adapter).toContain('demand.beginHold("raw.begin")');
    expect(adapter).toContain('demand.beginHold("raw.reserve")');
    expect(adapter).toContain('beginHold("ping")');
    expect(adapter).toContain('beginHold("verifyRoles")');
  });
});
