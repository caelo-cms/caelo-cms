// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the admin's side of a consumer
 * (`docs/dev/stage-pipeline.md`, section 10).
 *
 * A consumer runs in the shard behind each rendered batch and reads no
 * database (`@caelo-cms/static-generator/shard`). What it answers beyond
 * findings — a small value per page, an attachment per batch — comes back
 * with the chunk, and the coordinator hands it to the consumer's host part
 * registered here. The host part stores it where its readers look: the
 * coordinator never reads it.
 *
 * The calls follow the record's generations (record.ts):
 *
 * - {@link ConsumerHost.keep} runs as a chunk is taken in and answers the
 *   bytes to keep of it in the store: for what a later reader needs of a
 *   page and no Stage has to look up in Postgres.
 * - {@link ConsumerHost.ingest} runs in the chunk's statement group, the
 *   transaction that writes the chunk's rows of the record. What it writes
 *   belongs to a Stage that has not committed: a reader must not see it
 *   yet, or must be indifferent to it (rows addressed by the file's hash).
 * - {@link ConsumerHost.removed} runs in the statement group that takes
 *   pages out of the record (deleted, unpublished).
 * - {@link ConsumerHost.committed} runs in the transaction that records the
 *   Stage (`deploy.finish_trigger`): from here on the run's answers are the
 *   target's.
 * - {@link ConsumerHost.discarded} runs when the next Stage removes what a
 *   run that never committed left.
 * - {@link ConsumerHost.dropped} runs when the record is emptied
 *   (`stage_pipeline.rebuild`): the host empties what it derived from it;
 *   the next Stage renders every page and hands everything over again.
 *
 * A page a Stage keeps is not handed over again: what the host stored for
 * it stands. A consumer whose version moves changes the site key, so the
 * next Stage renders every page.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import type { readCommittedPages } from "./record.js";

/** One chunk of a run as a consumer's host part takes it. */
export interface ConsumerChunk {
  readonly targetId: string;
  readonly runId: string;
  /** The generation the run writes; it is the target's once the Stage commits. */
  readonly gen: number;
  readonly chunk: number;
  /** The pages the chunk rendered, with what the consumer answered per page. */
  readonly pages: readonly {
    readonly pageId: string;
    /** The page's public path. */
    readonly path: string;
    /** The record's hash of the page's own file (`stage_pipeline_pages.output_hash`). */
    readonly outputHash: string | null;
    /** The consumer's `perPage` value for the page; undefined: none. */
    readonly value: unknown;
  }[];
  /** The consumer's attachment for the chunk, as the shard wrote it; null: none. */
  readonly attachment: Uint8Array | null;
}

/** The admin's side of one consumer, named as the consumer is. */
export interface ConsumerHost {
  readonly name: string;
  /**
   * What to keep of the consumer's answer for a chunk, as one object in a
   * format of the consumer's own; null: nothing. Called when the chunk is
   * taken in, outside any transaction, before a row of the record names
   * the chunk. What a shard answered is checked here: a throw fails the
   * run like any invalid pack.
   *
   * The coordinator keeps the bytes at `pipelineKeys.consumerKept(run,
   * chunk, name)` in the store that outlives the run. The object lives
   * exactly as long as a page row of the record names its run and chunk
   * (`stage_pipeline_pages.run_id`, `chunk`: the chunk a page was last
   * rendered in), so a reader finds a page's part of it through the page's
   * row ({@link readCommittedPages}) and never by listing the store.
   */
  keep?(chunk: ConsumerChunk): Uint8Array | null | Promise<Uint8Array | null>;
  ingest?(tx: TransactionRunner, chunk: ConsumerChunk): Promise<void>;
  removed?(
    tx: TransactionRunner,
    pages: {
      readonly targetId: string;
      readonly runId: string;
      readonly gen: number;
      readonly pageIds: readonly string[];
    },
  ): Promise<void>;
  committed?(
    tx: TransactionRunner,
    run: { readonly targetId: string; readonly runId: string; readonly gen: number },
  ): Promise<void>;
  discarded?(
    tx: TransactionRunner,
    run: { readonly targetId: string; readonly runId: string },
  ): Promise<void>;
  dropped?(tx: TransactionRunner, target: { readonly targetId: string }): Promise<void>;
}

const hosts: ConsumerHost[] = [];

/**
 * Register the admin's side of a consumer.
 *
 * @returns a function that removes it again (tests).
 * @throws when a host of that name is registered already.
 */
export function registerConsumerHost(host: ConsumerHost): () => void {
  if (hosts.some((h) => h.name === host.name)) {
    throw new Error(`a consumer host named ${host.name} is registered already`);
  }
  hosts.push(host);
  return () => {
    const at = hosts.indexOf(host);
    if (at !== -1) hosts.splice(at, 1);
  };
}

/** The registered host parts, in order. */
export function consumerHosts(): readonly ConsumerHost[] {
  return hosts;
}
