// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — one run of one external source of a plugin
 * (docs/plugin-external-sources.md).
 *
 * 1. **Fetch.** The host requests the declared address through the admin's
 *    SSRF guard (`PluginHostInfra.fetchSourceDocument`), with the validator
 *    of the document it already knows on a scheduled run.
 * 2. **Compare the document.** Its SHA-256 against the one the table
 *    equals: the same document, read by the same reader (plugin version,
 *    declaration and settings), ends the run without calling the plugin.
 * 3. **The plugin reads.** The source's operation gets the document on
 *    `ctx.source` (origin `source`: no storage, core, AI or mail handle)
 *    and answers rows.
 * 4. **Check.** `checkSourceRows`: declared columns, fitting values, one
 *    row per key, at most `maxRows`.
 * 5. **Apply.** `plugin_storage.sync_rows` compares the rows with the table
 *    and writes the difference, or holds a result that is empty or removes
 *    more than half of the stored rows. In the same transaction it writes
 *    where the source stands, and it answers `superseded` when another run
 *    applied a document since this one looked.
 *
 * A held result waits in `plugin_source_state` as the document's digest,
 * the reader that produced it and its counts, not as rows: a person who
 * confirms it makes the next run apply that very document as that reader
 * reads it, and one who discards it makes scheduled runs skip it until the
 * document or the reader changes.
 *
 * A failure is recorded on the source and shown in plugin health; it never
 * changes the plugin's status (#1008) and never leaves a table half
 * written. A trial run (`dryRun`) does steps 1 to 4 and the comparison,
 * writes nothing and records nothing.
 */

import { createHash } from "node:crypto";
import {
  EXTERNAL_SOURCE_ANSWER_MAX_BYTES,
  externalSourceUrlProblem,
  type PluginExternalSource,
  type PluginInvocation,
  tableHasDraft,
} from "@caelo-cms/plugin-sdk";
import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { makePluginConfigReader } from "../config-handle.js";
import {
  hostSystemActorId,
  type LoadedPlugin,
  type PluginHostInfra,
  runPluginOperation,
} from "../dispatch.js";
import { timedPluginOpCall } from "../plugin-runtime-stats.js";
import { SOURCE_SYNC_OP, type SourceSyncResult } from "../source-sync.js";
import { registerPluginStorageOps } from "../storage-ops.js";
import { pluginTablesSchema, TABLES_SYSTEM_ACTOR_ID } from "../tables/collect.js";
import { checkSourceRows } from "./rows.js";
import {
  registerSourceStateOps,
  SOURCE_STATE_OPS,
  type SourceHeldSummary,
  type SourceRunRecord,
  type SourceStateRow,
} from "./state-ops.js";

/** What starts a run. */
export type SourceRunTrigger = "schedule" | "manual";

export interface SourceRunOptions {
  readonly trigger: SourceRunTrigger;
  /** A trial run: fetch, read and compare; write nothing and record nothing. */
  readonly dryRun?: boolean;
}

/** What a run would change or changed. */
export interface SourceRunCounts {
  /** Rows of the table before the run. */
  readonly stored: number;
  /** Rows the document stands for. */
  readonly result: number;
  readonly inserted: number;
  readonly updated: number;
  readonly removed: number;
}

/** How a run ended. */
export type SourceRunResult =
  /** A scheduled run of a paused source: nothing was fetched. */
  | { readonly outcome: "paused" }
  /** The document is the one the table already equals. */
  | { readonly outcome: "unchanged" }
  /** The table equals the document now; `changed` says whether rows were written. */
  | { readonly outcome: "applied"; readonly changed: boolean; readonly counts: SourceRunCounts }
  /** The result waits for a person; nothing was written. */
  | {
      readonly outcome: "held";
      readonly digest: string;
      readonly summary: SourceHeldSummary;
    }
  /** Still the document a person discarded: skipped until it changes. */
  | { readonly outcome: "discarded" }
  /** Another run of the source applied a document first; this one wrote nothing. */
  | { readonly outcome: "superseded" }
  /** A trial run: what a run would do. */
  | {
      readonly outcome: "dry-run";
      readonly counts: SourceRunCounts;
      readonly wouldHold: boolean;
      readonly removedKeys: readonly string[];
    }
  | { readonly outcome: "failed"; readonly message: string };

/** What a run needs from the process. */
export type SourceRunInfra = PluginHostInfra;

const SYSTEM_CTX: ExecutionContext = {
  actorId: TABLES_SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "plugin-sources",
};

async function system<T>(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  op: string,
  input: unknown,
): Promise<T> {
  registerSourceStateOps(registry);
  const r = await execute(registry, adapter, SYSTEM_CTX, op, input);
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

/** The state rows of `plugins`' sources, by `<plugin id>/<source name>`. */
export async function readSourceStates(
  infra: Pick<SourceRunInfra, "adapter" | "registry">,
  pluginIds: readonly string[],
): Promise<Map<string, SourceStateRow>> {
  const { rows } = await system<{ rows: SourceStateRow[] }>(
    infra.registry,
    infra.adapter,
    SOURCE_STATE_OPS.states,
    { pluginIds: [...new Set(pluginIds)] },
  );
  return new Map(rows.map((r) => [`${r.plugin_id}/${r.source_name}`, r]));
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON: object keys sorted, so equal values give equal text. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * What a document is read with: the plugin's version (and, for an installed
 * plugin, its artifact), the source's declaration and the plugin's settings
 * (`settings`: the value `ctx.config.get()` gives the reader, null when the
 * plugin declares none). Any of them can make the same document stand for
 * other rows, so the document then counts as new, and a result held under
 * another reader is judged again.
 */
export function sourceReaderFingerprint(
  plugin: Pick<LoadedPlugin, "version" | "externalApproval">,
  source: PluginExternalSource,
  settings: Readonly<Record<string, unknown>> | null,
): string {
  return sha256(
    stableJson([
      plugin.version,
      plugin.externalApproval?.artifactDigest ?? null,
      source.url,
      source.operation,
      source.fills,
      source.key,
      source.mode,
      source.maxRows,
      settings,
    ]),
  );
}

/** The settings a source call's `ctx.config.get()` reads, or null when the plugin declares none. */
async function readerSettings(
  infra: SourceRunInfra,
  plugin: LoadedPlugin,
  invocation: PluginInvocation,
): Promise<Readonly<Record<string, unknown>> | null> {
  if (!plugin.definition.config) return null;
  return makePluginConfigReader(plugin, infra, invocation).get();
}

/** The declared source `name` of `plugin`, or undefined. */
export function declaredSource(
  plugin: Pick<LoadedPlugin, "definition">,
  name: string,
): PluginExternalSource | undefined {
  return (plugin.definition.externalSources ?? []).find((s) => s.name === name);
}

function countsOf(r: SourceSyncResult): SourceRunCounts {
  return {
    stored: r.stored,
    result: r.result,
    inserted: r.inserted,
    updated: r.updated,
    removed: r.removed + r.duplicates,
  };
}

/**
 * Run `source` of `plugin` once. Never throws: a failure is the result
 * `failed` with a message that names the next step, and is recorded on the
 * source unless the run was a trial.
 */
export async function runPluginSource(
  infra: SourceRunInfra,
  plugin: LoadedPlugin,
  source: PluginExternalSource,
  opts: SourceRunOptions,
): Promise<SourceRunResult> {
  const dryRun = opts.dryRun === true;
  // The time a source's next run is counted from: its start, so a long
  // fetch does not push the schedule back.
  const startedAt = new Date().toISOString();
  const record = async (run: SourceRunRecord): Promise<void> => {
    if (dryRun) return;
    await system(infra.registry, infra.adapter, SOURCE_STATE_OPS.record, {
      pluginId: plugin.pluginId,
      source: source.name,
      startedAt,
      run,
    });
  };
  try {
    const state = (await readSourceStates(infra, [plugin.pluginId])).get(
      `${plugin.pluginId}/${source.name}`,
    );
    if (state?.paused && opts.trigger === "schedule" && !dryRun) return { outcome: "paused" };
    const result = await fetchAndApply(infra, plugin, source, state, opts, startedAt);
    if (result.record) await record(result.record);
    return result.result;
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 2000) || "unknown error";
    try {
      await record({ outcome: "failed", error: message });
    } catch (recordError) {
      // The run's own failure is the one to report; the record's is logged.
      console.error(
        `[plugin-sources] ${plugin.slug}/${source.name}: the failed run could not be recorded: ${recordError instanceof Error ? recordError.message : recordError}`,
      );
    }
    return { outcome: "failed", message };
  }
}

async function fetchAndApply(
  infra: SourceRunInfra,
  plugin: LoadedPlugin,
  source: PluginExternalSource,
  state: SourceStateRow | undefined,
  opts: SourceRunOptions,
  startedAt: string,
): Promise<{ result: SourceRunResult; record?: SourceRunRecord }> {
  const dryRun = opts.dryRun === true;
  const scheduled = opts.trigger === "schedule" && !dryRun;
  const decl = plugin.definition.tables[source.fills];
  if (!decl)
    throw new Error(`the source fills "${source.fills}", which the plugin does not declare`);
  const urlProblem = externalSourceUrlProblem(source.url);
  if (urlProblem) throw new Error(`the address ${urlProblem}`);
  if (!infra.fetchSourceDocument)
    throw new Error("this process cannot fetch external documents (no fetcher is set up)");

  const invocation: PluginInvocation = {
    origin: "source",
    actorId: hostSystemActorId(),
    source: source.name,
  };
  // Read once: the reader's identity and the call's `ctx.config.get()` are
  // this one value, whatever happens to the settings while the run fetches.
  const settings = await readerSettings(infra, plugin, invocation);
  const reader = sourceReaderFingerprint(plugin, source, settings);
  const appliedCurrent = (digest: string) =>
    state?.applied_digest === digest && state.applied_by === reader;
  // A held result is this document's only as this reader read it: after a
  // new plugin version or other settings it is judged again.
  const heldAs = (digest: string) =>
    state?.held_digest === digest && state.held_by === reader ? state.held_state : null;
  // A validator is sent only where its document needs no reading again: a
  // scheduled run whose known document is applied, held or discarded.
  const known = state?.etag_digest ?? null;
  const conditional =
    scheduled &&
    state?.etag != null &&
    known !== null &&
    (appliedCurrent(known) || heldAs(known) === "pending" || heldAs(known) === "discarded");

  const fetched = await infra.fetchSourceDocument({
    url: source.url,
    maxBytes: source.maxBytes,
    etag: conditional ? (state?.etag ?? null) : null,
  });
  const digest = fetched.kind === "document" ? sha256(fetched.bytes) : (known as string);
  const validator =
    fetched.kind === "document" && fetched.etag !== null
      ? { etag: fetched.etag.slice(0, 500), digest }
      : undefined;

  if (scheduled) {
    if (appliedCurrent(digest))
      return {
        result: { outcome: "unchanged" },
        record: { outcome: "unchanged", ...(validator ? { validator } : {}) },
      };
    if (heldAs(digest) === "discarded")
      return { result: { outcome: "discarded" }, record: { outcome: "discarded" } };
    if (heldAs(digest) === "pending" && state?.held_summary)
      return {
        result: { outcome: "held", digest, summary: state.held_summary },
        record: { outcome: "held" },
      };
  }
  if (fetched.kind !== "document")
    throw new Error(
      "the server answered that the document has not changed, but this run needs to read it; the next run asks for it in full",
    );

  const answer = await runPluginOperation({
    pluginSlug: plugin.slug,
    operationName: source.operation,
    args: { source: source.name },
    invocation,
    sourceDocument: {
      name: source.name,
      bytes: fetched.bytes,
      contentType: fetched.contentType,
      settings,
    },
    maxAnswerBytes: EXTERNAL_SOURCE_ANSWER_MAX_BYTES,
  });
  if (!answer.ok)
    throw new Error(
      `the operation "${source.operation}" could not read the document: ${answer.error.message}`,
    );
  const checked = checkSourceRows(source, decl, answer.value);
  if (!checked.ok)
    throw new Error(
      `the result of "${source.operation}" does not fit "${source.fills}": ${checked.problems.join("; ")}. Nothing was written; the plugin's reader has to return rows the table takes`,
    );

  // The sync decides under the source's lock: whether another run got
  // there first, whether a person confirmed this document, and it writes
  // where the source stands together with the rows.
  const synced = await syncRows(infra, plugin, source, checked, {
    dryRun,
    draft: tableHasDraft(decl),
    digest,
    reader,
    etag: validator?.etag ?? null,
    startedAt,
    expectApplied: state?.applied_digest ?? null,
  });
  const counts = countsOf(synced);
  if (dryRun)
    return {
      result: {
        outcome: "dry-run",
        counts,
        wouldHold: synced.held,
        removedKeys: synced.removedKeys,
      },
    };
  if (synced.superseded) return { result: { outcome: "superseded" } };
  if (synced.held)
    return {
      result: {
        outcome: "held",
        digest,
        summary: {
          stored: synced.stored,
          result: synced.result,
          inserted: synced.inserted,
          updated: synced.updated,
          removed: synced.removed + synced.duplicates,
          removedKeys: synced.removedKeys.map((k) => k.slice(0, 200)),
        },
      },
    };
  return { result: { outcome: "applied", changed: synced.applied, counts } };
}

/** The sync, as the plugin: its actor and id scope the table's row security. */
async function syncRows(
  infra: SourceRunInfra,
  plugin: LoadedPlugin,
  source: PluginExternalSource,
  checked: { readonly columns: Record<string, string>; readonly rows: Record<string, unknown>[] },
  opts: {
    readonly dryRun: boolean;
    readonly draft: boolean;
    readonly digest: string;
    readonly reader: string;
    readonly etag: string | null;
    readonly startedAt: string;
    readonly expectApplied: string | null;
  },
): Promise<SourceSyncResult> {
  registerPluginStorageOps(infra.registry, { lockPluginRow: infra.lockPluginRow });
  const ctx: ExecutionContext = {
    actorId: plugin.pluginActorId,
    actorKind: "plugin",
    pluginId: plugin.pluginId,
    requestId: `plugin-${plugin.slug}-source`,
    ...(plugin.externalApproval
      ? { pluginArtifactDigest: plugin.externalApproval.artifactDigest }
      : {}),
  };
  const r = await timedPluginOpCall(plugin.slug, SOURCE_SYNC_OP, () =>
    execute(infra.registry, infra.adapter, ctx, SOURCE_SYNC_OP, {
      schema: pluginTablesSchema(plugin.slug),
      table: source.fills,
      columns: checked.columns,
      ...(opts.draft ? {} : { draft: false }),
      source: source.name,
      digest: opts.digest,
      reader: opts.reader,
      etag: opts.etag,
      startedAt: opts.startedAt,
      expectApplied: opts.expectApplied,
      rows: checked.rows,
      dryRun: opts.dryRun,
    }),
  );
  if (!r.ok) throw new Error("message" in r.error ? String(r.error.message) : r.error.kind);
  return r.value as SourceSyncResult;
}
