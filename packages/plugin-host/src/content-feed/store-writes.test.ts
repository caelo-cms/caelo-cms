// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type DeliveredChromePart,
  type DeliveredPage,
  STORE_WRITE_PARTS,
  type StoreWrite,
  storeWrites,
} from "./stage.js";

const hash = (n: number) => n.toString(16).padStart(64, "0");
const part = (n: number): DeliveredChromePart => ({
  hash: hash(n),
  output: { texts: [], links: [] },
  audit: { texts: [], links: [], headings: [], images: [] },
});
const page = (i: number, chrome: string[]): StoreWrite => ({
  page: {
    htmlHash: hash(0),
    facts: { pageId: `p${i}` },
    audit: {},
    auditHash: hash(0),
    chrome: { before: chrome.slice(0, 3), after: chrome.slice(3) },
    placements: [],
  } as unknown as DeliveredPage,
  facts: false,
});

describe("storeWrites (S3, #1876)", () => {
  it("splits a write at the parts one write takes (Codex on #1952)", () => {
    // 200 pages whose own facts are held, six page-specific parts each.
    const parts = new Map<string, DeliveredChromePart>();
    const rows = Array.from({ length: 200 }, (_, i) => {
      const own = Array.from({ length: 6 }, (_, k) => {
        const p = part(i * 6 + k + 1);
        parts.set(p.hash, p);
        return p.hash;
      });
      return page(i, own);
    });
    const writes = storeWrites(rows, parts);
    expect(writes.length).toBeGreaterThan(1);
    for (const w of writes) expect(w.parts.length).toBeLessThanOrEqual(STORE_WRITE_PARTS);
    expect(writes.flatMap((w) => w.rows).length).toBe(200);
    expect(new Set(writes.flatMap((w) => w.parts.map((p) => p.hash))).size).toBe(1200);
  });

  it("writes a part once, with the first page that names it", () => {
    const shared = part(1);
    const parts = new Map([[shared.hash, shared]]);
    const writes = storeWrites(
      Array.from({ length: 5 }, (_, i) => page(i, [shared.hash, shared.hash])),
      parts,
    );
    expect(writes.flatMap((w) => w.parts).map((p) => p.hash)).toEqual([shared.hash]);
  });
});
