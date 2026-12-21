// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what a shard's entry point and a
 * consumer outside this package need, and nothing of the generator beside
 * it (`@caelo-cms/static-generator/shard`): the shard's command line, the
 * registry of consumers, the registry of transports.
 *
 * An entry point registers its transports and consumers and then runs
 * {@link shardMain} (`docs/dev/stage-pipeline.md`, sections 9 and 10).
 */

export type { ModuleDefinition } from "../module-definitions.js";
export {
  type BatchConsumer,
  type ConsumerContext,
  type ConsumerOutput,
  consumerVersions,
  type RenderedPage,
  registerConsumer,
  stageConsumers,
} from "./consumers.js";
export type { Finding } from "./formats.js";
export { fileHash } from "./render-chunk.js";
export {
  DATABASE_ENV,
  main as shardMain,
  runShardCommand,
  type ShardCommandEnd,
  shardInvocation,
} from "./shard-cli.js";
export type { SiteSegment } from "./site-inputs.js";
export {
  ObjectAccessRefusedError,
  type ObjectTransport,
  registerTransport,
  writeObject,
} from "./transports.js";
