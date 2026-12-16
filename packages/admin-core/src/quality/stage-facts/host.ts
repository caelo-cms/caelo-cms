// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the admin's side of the
 * `quality:facts` consumer (stage/pipeline/consumer-hosts.ts).
 *
 * The shard attaches one object per chunk: the facts of its pages
 * (chunk-facts.ts). The coordinator hands it over as the chunk is taken
 * in; this part checks that it is what the consumer of this Caelo writes
 * for exactly the chunk's pages, and answers the bytes as they are. The
 * coordinator keeps them at `packs/<run>/<chunk>.quality.facts` for as
 * long as a page row of the record names that run and chunk, so the facts
 * of a page a later Stage keeps stay where they are and are never read by
 * a build. The audit finds a page's object through the page's row
 * (ops/quality/stored-facts.ts).
 *
 * Nothing is written to Postgres and no table is added: the kept objects
 * are derived state whose lifetime is the record's page rows', and their
 * rebuild is the record's (`stage_pipeline.rebuild`: the next Stage
 * renders every page and takes every page's facts again).
 *
 * The body is not inflated here (the admin never reads facts); the audit
 * that reads an object validates it, and the hash each page's facts were
 * taken from is held to the record's there (stored.ts).
 */

import type { ConsumerHost } from "../../stage/pipeline/consumer-hosts.js";
import { type FactsStamp, readChunkFactsHeader, STAGE_FACTS_CONSUMER } from "./chunk-facts.js";
import { stageFactsStamp } from "./consumer.js";

/** Whether two stamps name the same epoch, release and checks. */
export function sameStamp(a: FactsStamp, b: FactsStamp): boolean {
  return (
    a.epoch === b.epoch &&
    a.release === b.release &&
    a.checks.length === b.checks.length &&
    a.checks.every((id, i) => id === b.checks[i])
  );
}

/** A stamp in words, for a message. */
export function stampText(stamp: FactsStamp): string {
  return `Caelo ${stamp.release}, facts epoch ${stamp.epoch}, checks ${stamp.checks.join(", ")}`;
}

/** The host part: keep each chunk's facts as the shard wrote them. */
export const factsConsumerHost: ConsumerHost = {
  name: STAGE_FACTS_CONSUMER,
  keep(chunk) {
    if (chunk.attachment === null) {
      throw new Error(
        `chunk ${chunk.chunk} came without the facts of its pages: its shard ran without the ${STAGE_FACTS_CONSUMER} consumer`,
      );
    }
    const header = readChunkFactsHeader(chunk.attachment);
    const mine = stageFactsStamp();
    if (!sameStamp(header.taken, mine)) {
      throw new Error(
        `the facts of chunk ${chunk.chunk} were taken by ${stampText(header.taken)}, and this admin judges with ${stampText(mine)}: the shard runs another Caelo than the admin`,
      );
    }
    const held = new Set(header.pages);
    if (held.size !== chunk.pages.length || chunk.pages.some((p) => !held.has(p.pageId))) {
      throw new Error(
        `the facts of chunk ${chunk.chunk} name ${held.size} page(s), the chunk rendered ${chunk.pages.length}: they are not the facts of its pages`,
      );
    }
    return chunk.attachment;
  },
};
