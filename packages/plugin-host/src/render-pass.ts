// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what one render pass already read for a plugin's declared render
 * calls: the points of one chunk ask about the same pages and the same
 * site, so the rows a declaration names ({@link renderOwnRowsFor}) and the
 * site-wide core reads it declares (`site_defaults.get`, `list_types.list`,
 * `page_types.list`) are read once per pass, not once per point. Kept by
 * the pass's id (a build pass, or one render): no pass (a write composing
 * an address, a tool) keeps nothing, every read is fresh. The limits below
 * bound memory.
 *
 * A pass is NOT one state. A build's plugin calls each run in a transaction
 * of their own (generator-subprocess.ts `pluginCallChannel`), and since
 * #1883 the build commits chunk by chunk, each in its own transaction, while
 * the pass hands every chunk the rows its first read found (for as long as
 * it lives, `PASS_TTL_MS`). That is safe for a Stage because of what its
 * record promises, not because the state stands still:
 *
 * 1. Every read a build's pass keeps is made after its run's drain mark:
 *    the pass is keyed by the run's id and begins with the run, which
 *    starts once the drain has taken its mark (deploy-trigger.ts); a run
 *    that continues a stopped build has an id and a pass of its own.
 * 2. A page records the keys of the rows it was handed, whichever read
 *    they came from (render-own-rows.ts `keysOf`).
 * 3. A change made after the mark stays noted for the next Stage: the
 *    Stage clears only the keys first noted up to its mark (the static
 *    generator's record-io.ts `loadChanges`), and a page is planned again by
 *    every key its own build did not see (#1883, build-plan.ts).
 *
 * So a page built in a later chunk from a row a change after the mark made
 * stale (or a page built from a newer row than another chunk's) is built
 * again by the next Stage, as any page that read a row changed during a
 * Stage is. A preview pass (one render, `renderId`) is about one request.
 */

import type { ContentFeedRow, PluginInvocation } from "@caelo-cms/plugin-sdk";

/** Rows of one table by the value of one column, kept for one render pass. */
export type ByValue = Map<string, ContentFeedRow[]>;

/** One pass's reads for one plugin on one branch. */
export interface PassRows {
  readonly at: number;
  readonly keyed: Map<string, ByValue>;
  readonly whole: Map<string, ContentFeedRow[]>;
  /** Tables read whole to answer more keys than one read takes. */
  readonly complete: Map<string, ContentFeedRow[]>;
  /** Site-wide core reads of the pass's gated calls, by operation and input. */
  readonly core: Map<string, Promise<unknown>>;
  size: number;
}

/** Passes kept, and how long: a build's chunks share their reads across points. */
const MAX_PASSES = 8;
const PASS_TTL_MS = 120_000;
/** Values one pass keeps before it starts over (a build of the whole site goes chunk by chunk). */
const PASS_MAX_VALUES = 20_000;
const passes = new Map<string, PassRows>();

/** The reads `invocation`'s pass already made for `pluginId`, or null outside a pass. */
export function passRows(invocation: PluginInvocation, pluginId: string): PassRows | null {
  const id = invocation.buildPassId ?? invocation.renderId;
  if (id === undefined) return null;
  const key = `${id}|${pluginId}|${invocation.chatBranchId ?? ""}`;
  const now = Date.now();
  for (const [k, p] of passes) if (now - p.at > PASS_TTL_MS) passes.delete(k);
  let pass = passes.get(key);
  if (pass === undefined || pass.size > PASS_MAX_VALUES) {
    if (pass === undefined && passes.size >= MAX_PASSES)
      passes.delete(passes.keys().next().value as string);
    pass = {
      at: now,
      keyed: new Map(),
      whole: new Map(),
      complete: new Map(),
      core: new Map(),
      size: 0,
    };
    passes.set(key, pass);
  }
  return pass;
}

/**
 * `value` frozen, nested values too: a render pass shares its rows and core
 * answers across the calls of a render, so a plugin in process that
 * changed one would change what the next call is handed.
 */
export function deepFrozen<T>(value: T): T {
  const deep = (v: unknown): void => {
    if (v === null || typeof v !== "object" || Object.isFrozen(v)) return;
    Object.freeze(v);
    for (const x of Object.values(v)) deep(x);
  };
  deep(value);
  return value;
}

/**
 * A gated render call's core read through its pass: a site-wide read
 * (`site` in `RENDER_CORE_READS`) the pass already made answers from it, any
 * other runs. The gate has checked the call declares the read, and the
 * call's pages get the read's keys from the declaration either way.
 */
export function passCoreRead<T>(
  invocation: PluginInvocation,
  pluginId: string,
  siteWide: boolean,
  opName: string,
  input: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const pass = siteWide ? passRows(invocation, pluginId) : null;
  if (pass === null) return run();
  const key = `${opName}|${JSON.stringify(input ?? null)}`;
  const kept = pass.core.get(key);
  if (kept !== undefined) return kept as Promise<T>;
  // Frozen like the pass's rows: the next call is handed the same answer.
  const read = run().then(deepFrozen);
  pass.core.set(key, read);
  // A failed read is not kept: the next call asks again.
  read.catch(() => pass.core.delete(key));
  return read;
}
