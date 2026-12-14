// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a consumer for the pipeline's consumer tests: it answers,
 * per page, the size of the page's file, and attaches the hash it saw of
 * every page's file (JSON). `pipeline-consumers.integration.test.ts`
 * registers it in the test process (the coordinator's side) and starts
 * shards through `pipeline-test-shard.ts`, which registers it too.
 */

import type { BatchConsumer } from "@caelo-cms/static-generator/shard";

export const TEST_CONSUMER: BatchConsumer = {
  name: "test:file-facts",
  version: "1",
  attaches: true,
  consume(batch) {
    return {
      findings: [],
      perPage: new Map(batch.map((p) => [p.pageId, { chars: p.files[0]?.html.length ?? 0 }])),
      attachment: Buffer.from(
        JSON.stringify(batch.map((p) => ({ pageId: p.pageId, hash: p.files[0]?.hash ?? null }))),
        "utf8",
      ),
    };
  },
};
