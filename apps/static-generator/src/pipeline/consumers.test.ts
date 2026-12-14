// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type BatchConsumer,
  CORE_CONSUMERS,
  consumersFingerprint,
  consumerVersions,
  type RenderedPage,
  registerConsumer,
  runConsumers,
  stageConsumers,
} from "./consumers.js";
import { fileHash } from "./render-chunk.js";

const page = (pageId: string, html: string): RenderedPage =>
  ({
    pageId,
    path: `/${pageId}/`,
    title: pageId,
    files: [{ relPath: `${pageId}/index.html`, html, followUp: false, hash: fileHash(html) }],
    entries: {} as RenderedPage["entries"],
    extracted: { links: [], failures: [], keys: [] },
  }) satisfies RenderedPage;

const ctx = { targets: { page: () => null, media: () => null }, env: "staging" } as never;

describe("the registry of consumers", () => {
  it("runs a registered consumer after the built-in ones and names it in the fingerprint", () => {
    const extra: BatchConsumer = {
      name: "test:extra",
      version: "3",
      consume: () => ({ findings: [] }),
    };
    const before = consumersFingerprint();
    const remove = registerConsumer(extra);
    try {
      expect(stageConsumers()).toEqual([...CORE_CONSUMERS, extra]);
      expect(consumerVersions().at(-1)).toBe("test:extra@3");
      expect(consumersFingerprint()).toBe(`${before},test:extra@3`);
    } finally {
      remove();
    }
    expect(consumersFingerprint()).toBe(before);
  });

  it("refuses a name that is not <owner>:<check> and a name that is taken", () => {
    const consume = () => ({ findings: [] });
    expect(() => registerConsumer({ name: "Facts", version: "1", consume })).toThrow(
      "<owner>:<check>",
    );
    expect(() => registerConsumer({ name: "core:references", version: "9", consume })).toThrow(
      "registered already",
    );
  });
});

describe("what a consumer answers", () => {
  it("is collected per page and per consumer, with its attachment", async () => {
    const facts: BatchConsumer = {
      name: "test:facts",
      version: "1",
      attaches: true,
      consume: (batch) => ({
        findings: [
          {
            pageId: batch[0]?.pageId as string,
            consumer: "ignored: the runner names it",
            code: "short",
            severity: "warning",
            message: "the page is short",
          },
        ],
        perPage: new Map(batch.map((p) => [p.pageId, p.files[0]?.html.length])),
        attachment: new Uint8Array([1, 2, 3]),
      }),
    };
    const out = await runConsumers([page("a", "<p>a</p>"), page("b", "<p>bb</p>")], ctx, [facts]);
    expect(out.perPage.get("a")).toEqual({ "test:facts": 8 });
    expect(out.perPage.get("b")).toEqual({ "test:facts": 9 });
    expect(out.findings.get("a")?.[0]?.consumer).toBe("test:facts");
    expect([...(out.attachments.get("test:facts") ?? [])]).toEqual([1, 2, 3]);
    // What the consumer took is a phase of the chunk, by its name.
    expect(out.phases.map((p) => p.phase)).toEqual(["consumer.test:facts"]);
    expect(out.phases[0]?.cpuMs).toBeGreaterThanOrEqual(0);
  });

  it("refuses an attachment from a consumer that does not declare it", async () => {
    const quiet: BatchConsumer = {
      name: "test:quiet",
      version: "1",
      consume: () => ({ findings: [], attachment: new Uint8Array(1) }),
    };
    await expect(runConsumers([page("a", "x")], ctx, [quiet])).rejects.toThrow(
      "does not declare that it attaches",
    );
  });

  it("refuses a finding for a page that is not in the batch", async () => {
    const stray: BatchConsumer = {
      name: "test:stray",
      version: "1",
      consume: () => ({
        findings: [
          { pageId: "zz", consumer: "test:stray", code: "c", severity: "warning", message: "m" },
        ],
      }),
    };
    await expect(runConsumers([page("a", "x")], ctx, [stray])).rejects.toThrow(
      "which is not in its batch",
    );
  });
});
