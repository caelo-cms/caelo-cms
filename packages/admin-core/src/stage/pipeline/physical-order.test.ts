// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — the pages a Stage reads from Postgres are cut
 * into chunks in the order their rows lie on disk (coordinator.ts
 * `chunksInOrder`), so a chunk's reads stay in a few heap blocks instead
 * of touching every block of the content tables; sampled pages and pages
 * rendered from kept content are planned as before.
 */

import { describe, expect, it } from "bun:test";
import type { PageRow } from "@caelo-cms/static-generator";
import { chunksInOrder, planChunks } from "./coordinator.js";

const page = (n: number): PageRow => ({
  page_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  slug: `p${n}`,
  current_path: `/p${n}`,
  title: `Page ${n}`,
  status: "published",
  template_id: "t",
  layout_id: "l",
});
const ids = (chunks: readonly (readonly PageRow[])[]) =>
  chunks.map((c) => c.map((p) => Number(p.page_id.slice(-12))));

describe("chunks in the order the pages' rows lie on disk", () => {
  // Pages 1..6; their placements lie in blocks 60, 50, ..., 10: the reverse.
  const pages = [1, 2, 3, 4, 5, 6].map(page);
  const at = new Map(pages.map((p, i) => [p.page_id, 60 - i * 10]));

  it("cuts by the block, each chunk's pages by id; a page without placements last", () => {
    expect(ids(chunksInOrder(pages, at, 4))).toEqual([
      [3, 4, 5, 6],
      [1, 2],
    ]);
    const withoutPlacements = new Map(at);
    withoutPlacements.delete(page(6).page_id);
    expect(ids(chunksInOrder(pages, withoutPlacements, 4))).toEqual([
      [2, 3, 4, 5],
      [1, 6],
    ]);
    // Pages in one block keep their id order.
    expect(ids(chunksInOrder(pages, new Map(), 3))).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  it("orders only the pages read from Postgres: the sample and the kept content's chunks stay as they were", () => {
    const run = "00000000-0000-4000-8000-0000000000aa";
    const recorded = new Map(
      [1, 2].map((n) => [page(n).page_id, { contentRun: run, contentChunk: 0 }]),
    );
    const plan = planChunks({
      sampled: [page(9), page(8)],
      reached: pages,
      recorded: recorded as never,
      reusable: new Set([page(1).page_id, page(2).page_id]),
      chunkPages: 2,
      physical: at,
    });
    expect(plan.sampleChunks).toBe(1);
    expect(plan.chunks.map((c) => c.kept)).toEqual([null, { runId: run, chunk: 0 }, null, null]);
    expect(ids(plan.chunks.map((c) => c.pages))).toEqual([
      [8, 9],
      [1, 2],
      [5, 6],
      [3, 4],
    ]);
  });
});
