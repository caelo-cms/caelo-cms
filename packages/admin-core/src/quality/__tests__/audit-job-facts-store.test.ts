// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 review — the job's side of the kept facts (`reportedFactsStore`):
 * what it hands the admin fits every report's caps whatever a batch of
 * pages carries.
 */

import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { JobReporter } from "../../reporting-jobs/job-reporter.js";
import { reportedFactsStore } from "../audit-job.js";
import {
  auditFactsWriteSchema,
  FACTS_WRITE_MAX_CHARS,
  FACTS_WRITE_MAX_PARTS,
} from "../audit-job-wire.js";
import { type FactsPart, PARTS_REF, partDigest } from "../checks/page-facts-parts.js";
import type { KeptFacts } from "../checks/page-facts-pipeline.js";

/** A reporter that answers every call with `answer(action, payload)` and keeps the calls. */
function fakeReporter(answer: (action: string, payload: unknown) => unknown = () => ({})) {
  const calls: { action: string; payload: unknown }[] = [];
  const reporter: JobReporter = {
    kind: "quality_audit",
    subjectId: "00000000-0000-4000-8000-000000000001",
    attempt: 1,
    stopped: false,
    async call<T>(action: string, payload?: unknown): Promise<T> {
      calls.push({ action, payload });
      return answer(action, payload) as T;
    },
  };
  return { reporter, calls };
}

function part(i: number): FactsPart {
  const items = [{ moduleId: `m${i}`, n: i }];
  return { digest: partDigest(items), items };
}

function record(i: number, parts: readonly FactsPart[]): KeptFacts {
  const digests = parts.map((p) => p.digest);
  return {
    pageId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    key: "a".repeat(64),
    deps: {},
    facts: { links: { links: { [PARTS_REF]: digests } } },
    parts: digests,
  };
}

describe("reportedFactsStore.write", () => {
  it("splits a batch whose parts exceed one report's cap, records with the last parts", async () => {
    const parts = Array.from({ length: 2 * FACTS_WRITE_MAX_PARTS + 1 }, (_, i) => part(i));
    const records = Array.from({ length: 50 }, (_, i) =>
      record(i, parts.slice(i * 200, i * 200 + 200)),
    );
    const { reporter, calls } = fakeReporter();
    await reportedFactsStore(reporter).write(records, parts);

    expect(calls.map((c) => c.action)).toEqual(["facts-write", "facts-write", "facts-write"]);
    const sent = calls.map((c) => auditFactsWriteSchema.parse(c.payload));
    expect(sent.map((s) => [s.parts.length, s.pages.length])).toEqual([
      [FACTS_WRITE_MAX_PARTS, 0],
      [FACTS_WRITE_MAX_PARTS, 0],
      [1, 50],
    ]);
    // Every part once, in order, before the records that name them.
    expect(sent.flatMap((s) => s.parts.map((p) => p.digest))).toEqual(parts.map((p) => p.digest));
  });

  it("a batch under the caps is one report", async () => {
    const parts = [part(1), part(2)];
    const { reporter, calls } = fakeReporter();
    await reportedFactsStore(reporter).write([record(1, parts)], parts);
    expect(calls).toHaveLength(1);
    const sent = auditFactsWriteSchema.parse(calls[0]?.payload);
    expect([sent.parts.length, sent.pages.length]).toEqual([2, 1]);
  });
});

describe("reportedFactsStore.write, by size", () => {
  it("packs a batch larger than one report's size into several, none over it", async () => {
    // 24 parts of about 1.3 MB each on the wire (random text does not compress).
    const parts = Array.from({ length: 24 }, (_, i) => {
      const items = [{ moduleId: `m${i}`, text: randomBytes(1 << 20).toString("base64") }];
      return { digest: partDigest(items), items };
    });
    const { reporter, calls } = fakeReporter();
    await reportedFactsStore(reporter).write([record(1, parts)], parts);
    const sent = calls.map((c) => auditFactsWriteSchema.parse(c.payload));
    expect(sent.length).toBeGreaterThan(1);
    for (const r of sent) {
      const chars = r.parts.reduce((n, p) => n + p.items.length + p.digest.length, 0);
      expect(chars).toBeLessThanOrEqual(FACTS_WRITE_MAX_CHARS);
    }
    expect(sent.flatMap((r) => r.parts.map((p) => p.digest))).toEqual(parts.map((p) => p.digest));
    // The record rides with the last parts.
    expect(sent.map((r) => r.pages.length)).toEqual([...sent.slice(1).map(() => 0), 1]);
  });
});

describe("reportedFactsStore.readParts", () => {
  it("hands back each part's items as kept (the pipeline checks them against the digest)", async () => {
    const good = part(7);
    const { reporter } = fakeReporter(() => [
      { digest: good.digest, items: gzipSync(JSON.stringify(good.items)).toString("base64") },
    ]);
    expect(await reportedFactsStore(reporter).readParts([good.digest])).toEqual([good]);
  });
});
