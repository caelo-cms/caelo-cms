// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what a Stage changes against live,
 * kept by generation (`stage/pipeline/staged-changes.ts`, migration 1242).
 *
 * The invariant: the set a Stage's run reads back is exactly the set its
 * build reported, however few rows the Stage wrote for it. A Stage that
 * touched one page writes one row; a page that equals live again loses its
 * row; after a Publish live the pages whose live state moved are the ones
 * the Stage renders again and compares (a kept page's face carries what
 * live holds of it); the Stage before the newest keeps its set, older ones
 * go.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetPluginHost } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import type { BuildSearchFeed, PageChange } from "@caelo-cms/shared";
import { readStagedChanges } from "../search-feed/live-versions.js";
import { readPipelineChanges, recordPipelineChanges } from "../stage/pipeline/staged-changes.js";
import { ORACLE_SYS, OracleSite } from "./fixtures/incremental-oracle.js";

const PFX = `t1872s-${Date.now().toString(36)}`;
let site: OracleSite;

const PAGES = [
  "00000000-0000-4000-8000-0000000000a1",
  "00000000-0000-4000-8000-0000000000a2",
  "00000000-0000-4000-8000-0000000000a3",
] as const;

const change = (page: number, text: string, kind: PageChange["kind"] = "added"): PageChange => ({
  pageId: PAGES[page] as string,
  kind,
  url: `https://www.example.com/p${page}/`,
  fingerprint: Buffer.from(text.padEnd(32, ".")).toString("hex"),
  fingerprintVersion: 1,
  pluginFingerprint: null,
  title: `Page ${page}`,
  summary: text,
  prevUrl: null,
  changedAt: "2026-12-10T10:00:00.000Z",
});

const feed = (base: number | null, changes: PageChange[]): BuildSearchFeed => ({
  base,
  changes,
  feedUrl: null,
  indexNowKey: null,
});

const inTx = <T>(fn: (tx: TransactionRunner) => Promise<T>): Promise<T> =>
  site.adapter.withAdminTransaction(ORACLE_SYS, fn, { holder: "test.staged_changes" });

/** A Stage's run row, and its changes recorded at generation `gen`. */
async function stage(
  gen: number,
  f: BuildSearchFeed,
  touched: readonly number[] | null,
): Promise<string> {
  const runId = crypto.randomUUID();
  await site.sql(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${runId}::uuid, ${site.stagingTargetId}::uuid, ${ORACLE_SYS.actorId}::uuid,
              'succeeded', clock_timestamp())`,
  );
  await inTx((tx) =>
    recordPipelineChanges(tx, {
      runId,
      targetId: site.stagingTargetId,
      gen,
      feed: f,
      touched: touched === null ? null : touched.map((i) => PAGES[i] as string),
    }),
  );
  return runId;
}

const setOf = async (runId: string): Promise<readonly PageChange[] | null> =>
  inTx((tx) => readPipelineChanges(tx, runId));

const writtenAt = async (gen: number): Promise<number> =>
  (
    (await site.sql(
      (tx) => tx`
        SELECT count(*)::int AS n FROM stage_pipeline_changes
        WHERE target_id = ${site.stagingTargetId}::uuid AND gen_from = ${gen}`,
    )) as { n: number }[]
  )[0]?.n ?? -1;

beforeAll(async () => {
  resetPluginHost();
  site = await OracleSite.open(PFX);
}, 120_000);

afterAll(async () => {
  await site.close();
});

describe("#1872 — a pipeline Stage's changes against live, by generation", () => {
  let first = "";
  let second = "";

  it("the first Stage writes every change, and its run reads the set back", async () => {
    const all = [change(0, "one"), change(1, "two"), change(2, "three")];
    first = await stage(1, feed(null, all), null);
    expect(await setOf(first)).toEqual(all);
    expect(await writtenAt(1)).toBe(3);
    // Publish live reads a Stage's set through the same door as a generator's.
    const read = await inTx((tx) => readStagedChanges(tx, first));
    expect(read?.changes).toEqual(all);
    expect(read?.base).toBeNull();
  });

  it("a Stage that touched one page writes one row; the Stage before keeps its set", async () => {
    const next = [change(0, "one, changed"), change(1, "two"), change(2, "three")];
    second = await stage(2, feed(null, next), [0]);
    expect(await setOf(second)).toEqual(next);
    expect(await writtenAt(2)).toBe(1);
    expect(await setOf(first)).toEqual([change(0, "one"), change(1, "two"), change(2, "three")]);
  });

  it("a page that equals live again loses its row, and the Stage two back is gone", async () => {
    const next = [change(0, "one, changed"), change(2, "three")];
    const third = await stage(3, feed(null, next), [1]);
    expect(await setOf(third)).toEqual(next);
    expect(await writtenAt(3)).toBe(0);
    expect(await setOf(second)).toEqual([
      change(0, "one, changed"),
      change(1, "two"),
      change(2, "three"),
    ]);
    // Only the two newest Stages keep their sets.
    expect(await setOf(first)).toBeNull();
  });

  it("after a Publish live, the pages it moved are rendered again and compared", async () => {
    // Publish live happened: what was a change is live now, so the faces of
    // pages 0 and 2 moved and the Stage renders them again. Page 0 equals
    // live; page 2 changed since.
    const next = [change(2, "three, after the publish", "changed")];
    const fourth = await stage(4, feed(7, next), [0, 2]);
    expect(await setOf(fourth)).toEqual(next);
    expect(await writtenAt(4)).toBe(1);
    const read = await inTx((tx) => readStagedChanges(tx, fourth));
    expect(read?.base).toBe(7);
  });

  it("a page the Stage keeps keeps its row, whatever the Stage reports of others", async () => {
    // Page 1 is new and the Stage renders it; page 2 is kept: the Stage
    // reports only what it compares, and page 2's row stays.
    const fifth = await stage(5, feed(7, [change(1, "two, new")]), [1]);
    expect(await setOf(fifth)).toEqual([
      change(1, "two, new"),
      change(2, "three, after the publish", "changed"),
    ]);
    expect(await writtenAt(5)).toBe(1);
  });
});
