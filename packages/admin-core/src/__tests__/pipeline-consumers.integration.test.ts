// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a consumer from outside the generator
 * and its host part, through real Stages (`docs/dev/stage-pipeline.md`,
 * section 10): what the consumer answers in the shard reaches its host
 * part in the chunk's statement group, with the hash the record keeps of
 * each page's file; the host hears when the Stage commits, when pages
 * leave and when the record is emptied; a kept page is not handed over
 * again; and a shard that does not know the consumer refuses the run.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import { registerConsumer } from "@caelo-cms/static-generator/shard";
import {
  type ConsumerChunk,
  type ConsumerHost,
  registerConsumerHost,
} from "../stage/pipeline/consumer-hosts.js";
import {
  type CommittedPage,
  readCommittedPages,
  readCommittedRun,
} from "../stage/pipeline/record.js";
import { installStageConsumers } from "../stage/pipeline/stage-consumers.js";
import { pipelineKeys } from "../stage/pipeline/store.js";
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";
import { TEST_CONSUMER } from "./fixtures/pipeline-test-consumer.js";

const PFX = `t1872c-${Date.now().toString(36)}`;
const PAGES = 8;

let site: OracleSite;
const envBefore: Record<string, string | undefined> = {};
const undo: (() => void)[] = [];

/** Where the staging target's pipeline store keeps what outlives a run. */
const keptRoot = (): string => join(site.root, "output/staging/pipeline");

/** The committed record's built pages, as a reader outside the Stage gets them. */
const committedPages = (): Promise<CommittedPage[]> =>
  site.adapter.withAdminTransaction(
    ORACLE_SYS,
    (tx) => readCommittedPages(tx, site.stagingTargetId, null, 1000),
    { holder: "test.committed_pages" },
  );

/** What the host kept of a chunk: the consumer's attachment, parsed. */
async function keptOf(
  runId: string,
  chunk: number,
): Promise<{ pageId: string; hash: string }[] | null> {
  const key = pipelineKeys.consumerKept(runId, chunk, TEST_CONSUMER.name);
  const text = await readFile(join(keptRoot(), key), "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as { pageId: string; hash: string }[]);
}

/** What the host part heard, in order. */
const heard: { readonly call: string; readonly value: unknown }[] = [];
const ingested = (): ConsumerChunk[] =>
  heard.filter((h) => h.call === "ingest").map((h) => h.value as ConsumerChunk);

const host: ConsumerHost = {
  name: TEST_CONSUMER.name,
  // What the shard attached is kept as it is, once it reads as what the consumer writes.
  keep(chunk) {
    if (chunk.attachment === null) throw new Error("the consumer attached nothing");
    JSON.parse(Buffer.from(chunk.attachment).toString("utf8"));
    return chunk.attachment;
  },
  async ingest(tx, chunk) {
    // The statement group's transaction is the host's to write in.
    await tx.execute("SELECT 1");
    heard.push({ call: "ingest", value: chunk });
  },
  async removed(_tx, pages) {
    heard.push({ call: "removed", value: pages.pageIds });
  },
  async committed(_tx, run) {
    heard.push({ call: "committed", value: run.runId });
  },
  async dropped(_tx, target) {
    heard.push({ call: "dropped", value: target.targetId });
  },
};

beforeAll(async () => {
  resetPluginHost();
  for (const [name, value] of [
    ["CAELO_STAGE_PIPELINE", "1"],
    ["CAELO_PIPELINE_CHUNK_PAGES", "3"],
    ["CAELO_PIPELINE_SHARDS", "2"],
    // No sampled pages: which pages a Stage hands over is what the tests count.
    ["CAELO_STAGE_SAMPLE_PAGES", "0"],
    ["CAELO_SHARD_CLI", join(import.meta.dir, "fixtures/pipeline-test-shard.ts")],
  ] as const) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
  // The install's consumers first, as the shard's entry point registers
  // them (`fixtures/pipeline-test-shard.ts`): the two lists are compared in
  // order.
  installStageConsumers();
  undo.push(registerConsumer(TEST_CONSUMER), registerConsumerHost(host));
  site = await OracleSite.open(PFX);
  await site.seed();
}, 180_000);

afterAll(async () => {
  for (const off of undo) off();
  for (const [name, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await site.close();
});

describe("#1872 — a consumer and its host part", () => {
  it("hands every rendered page's answer to the host, with the record's hash of its file", async () => {
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    const chunks = ingested();
    const pages = chunks.flatMap((c) => c.pages);
    expect(pages).toHaveLength(PAGES);
    expect(new Set(chunks.map((c) => c.runId))).toEqual(new Set([staged.runId]));
    // The per-page value came through the pack index.
    for (const page of pages) {
      expect((page.value as { chars: number }).chars).toBeGreaterThan(0);
      expect(page.path.startsWith("/")).toBe(true);
    }
    // The attachment came through untouched, and the hash the consumer saw
    // of each page's file is the one the record keeps.
    const recorded = new Map(
      (
        (await site.sql(
          (tx) => tx`
            SELECT page_id::text AS page_id, output_hash FROM stage_pipeline_pages
            WHERE target_id = ${site.stagingTargetId}::uuid AND gen_to IS NULL AND built`,
        )) as { page_id: string; output_hash: string }[]
      ).map((r) => [r.page_id, r.output_hash]),
    );
    for (const chunk of chunks) {
      expect(chunk.attachment).not.toBeNull();
      const seen = JSON.parse(Buffer.from(chunk.attachment as Uint8Array).toString("utf8")) as {
        pageId: string;
        hash: string;
      }[];
      expect(seen.map((s) => s.pageId).sort()).toEqual(chunk.pages.map((p) => p.pageId).sort());
      for (const s of seen) expect(s.hash).toBe(recorded.get(s.pageId) as string);
      for (const p of chunk.pages) expect(p.outputHash).toBe(recorded.get(p.pageId) as string);
    }
    // The host heard the commit after its chunks.
    expect(heard.at(-1)).toEqual({ call: "committed", value: staged.runId });
    // What the host kept of each chunk is where every page's row names it.
    expect(
      await site.adapter.withAdminTransaction(
        ORACLE_SYS,
        (tx) => readCommittedRun(tx, site.stagingTargetId),
        { holder: "test.committed_run" },
      ),
    ).toMatchObject({ runId: staged.runId });
    const committed = await committedPages();
    expect(committed).toHaveLength(PAGES);
    for (const page of committed) {
      expect(page.runId).toBe(staged.runId);
      expect(page.outputHash).toBe(recorded.get(page.pageId) as string);
      const kept = await keptOf(page.runId, page.chunk);
      expect(kept?.some((k) => k.pageId === page.pageId && k.hash === page.outputHash)).toBe(true);
    }
  }, 240_000);

  it("does not hand a kept page over again, and keeps what a chunk kept while a row names it", async () => {
    heard.length = 0;
    const first = await committedPages();
    await site.body(site.ids.team as string, "The team, once more", null);
    const staged = await site.stage();
    expect(staged.plan).toMatchObject({ kind: "incremental", rendered: 1 });
    expect(ingested().flatMap((c) => c.pages.map((p) => p.pageId))).toEqual([
      site.ids.team as string,
    ]);
    expect(heard.at(-1)).toEqual({ call: "committed", value: staged.runId });
    // Every page still finds its part: the kept pages in the first Stage's
    // chunks, the rendered page in this Stage's.
    const now = await committedPages();
    for (const page of now) {
      expect(page.runId).toBe(page.pageId === site.ids.team ? staged.runId : first[0]?.runId);
      const kept = await keptOf(page.runId, page.chunk);
      expect(kept?.some((k) => k.pageId === page.pageId && k.hash === page.outputHash)).toBe(true);
    }
  }, 240_000);

  it("tells the host which pages left, and when the record is emptied", async () => {
    heard.length = 0;
    await site.run("pages.delete", { pageId: site.ids.team });
    await site.stage();
    expect(heard.filter((h) => h.call === "removed").flatMap((h) => h.value as string[])).toEqual([
      site.ids.team as string,
    ]);
    await site.run("stage_pipeline.rebuild", { targetId: site.stagingTargetId });
    expect(heard.at(-1)).toEqual({ call: "dropped", value: site.stagingTargetId });
    // A Stage that renders every page leaves nothing kept of the runs before it.
    const before = new Set((await committedPages()).map((p) => p.runId));
    const staged = await site.stage();
    expect(staged.plan.kind).toBe("full");
    for (const run of before) {
      expect(await readdir(join(keptRoot(), "packs", run)).catch(() => [])).toEqual([]);
    }
    expect((await readdir(join(keptRoot(), "packs", staged.runId))).length).toBeGreaterThan(0);
  }, 240_000);

  it("a shard that does not know the consumer refuses the run", async () => {
    const before = process.env.CAELO_SHARD_CLI;
    delete process.env.CAELO_SHARD_CLI;
    try {
      const failed = await site
        .stage({ rebuildAll: { reason: "a shard without the consumer" } })
        .then(
          () => null,
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        );
      expect(failed).toContain("the run was planned with");
      expect(failed).toContain(`${TEST_CONSUMER.name}@${TEST_CONSUMER.version}`);
    } finally {
      process.env.CAELO_SHARD_CLI = before;
    }
  }, 240_000);
});
