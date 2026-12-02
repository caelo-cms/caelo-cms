// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — plugins react to the change journal
 * (docs/dev/state-and-changes.md, rule 8).
 *
 * A plugin declares `changeConsumer` (kinds, own tables, main or every
 * branch, an operation per batch and a rebuild operation). The host runs
 * each declared consumer once per site at a time (the journal's
 * single-instance claim): woken by the journal's NOTIFY on any instance,
 * it polls the plugin's cursor, dispatches the batch to the plugin's
 * operation — per branch, in that branch's scope, so the plugin's own
 * writes land where the change is — and commits the cursor only after
 * every dispatch of the batch succeeded (at least once). A cursor below
 * the journal's GC horizon, or a consumer seen for the first time, runs
 * the rebuild operation instead.
 *
 * It replaces the domain-event outbox (`ctx.events`) and the in-process
 * module-change push (#1214): that push ran in the committing process
 * after commit and was lost when the instance died; the cursor is not.
 *
 * Request-billed CPU (#1361): the admin has CPU only while it serves a
 * request, so nothing here waits on a timer that has to fire between
 * requests. A wake-up that arrives while the instance idles runs when the
 * next request gives it CPU; a retry (a failed batch's backoff, a claim
 * another instance held) runs at the first request start after it is due
 * ({@link resumeDueChangeConsumers}) and on every scheduler tick, which
 * drains every consumer ({@link drainChangeConsumersOnTick}). A drain that
 * stalled between requests past its claim takes the claim back when it
 * commits, if nobody took the consumer over meanwhile, so finished work is
 * stored instead of recorded as a failure and run again.
 *
 * Gating (§2, one plugin model): every core kind needs the plugin's read
 * grant of core data (`cms_admin`), checked when the plugin registers;
 * its own storage needs none and another plugin's is never delivered (the
 * filter is keyed on the plugin's id). All database access goes through
 * the named `plugin_changes.*` operations below — the host brokers no SQL.
 */

import {
  PLUGIN_REBUILD_CURSOR_MAX,
  type PluginChange,
  type PluginChangeKind,
  type PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import {
  beginConsumerRebuild,
  type ChangeBatch,
  checkJournalMark,
  claimConsumer,
  commitChangesIfCurrent,
  consumerClaimExpiresInMs,
  consumerCursorContinuous,
  consumerRebuildCursor,
  consumerRebuildPending,
  type DatabaseAdapter,
  defineOperation,
  execute,
  finishConsumerRebuildIfHeld,
  type JournalChange,
  type JournalCheck,
  type JournalFilter,
  type OperationDefinition,
  type OperationRegistry,
  pollChanges,
  registerConsumer,
  releaseConsumer,
  saveConsumerRebuildCursor,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  hostSystemActorId,
  type LoadedPlugin,
  loadedPlugins,
  runPluginOperation,
} from "./dispatch.js";
import { hostInstanceId, recordPluginError } from "./runtime-health.js";

/** The consumer name of a plugin: keyed on its id, never its reusable slug. */
export function changeConsumerName(pluginId: string): string {
  return `plugin:${pluginId}`;
}

/** #1843 — the draft feed's journal consumer of a plugin (content-feed/draft.ts). */
export function draftConsumerName(pluginId: string): string {
  return `feed:${pluginId}`;
}

/**
 * The consumer that follows the change journal for a plugin: its declared
 * change consumer, or else its draft feed's (a plugin that moved its
 * derived state onto the draft feed, #1843).
 */
export function followingConsumerName(plugin: LoadedPlugin): string {
  const drafts = (plugin.definition.contentFeed?.subscriptions ?? []).some(
    (s) => s.feed === "draft",
  );
  return plugin.definition.changeConsumer || !drafts
    ? changeConsumerName(plugin.pluginId)
    : draftConsumerName(plugin.pluginId);
}

/** Changes one dispatch carries at most. */
export const BATCH = 500;
/**
 * Batches one drain of one consumer runs at most before the next consumer's
 * turn (fairness); a consumer with more left is drained again right after
 * the round (`DrainReport.more`), not at the next wake-up.
 */
export const MAX_BATCHES = 40;
/**
 * #1729 (decision Q11) — rebuild chunks one drain runs at most. A rebuild
 * with more to do keeps its cursor on the consumer and resumes at the
 * consumer's next drain, so a long (or never-ending) rebuild holds the
 * background pool for at most this many chunks per turn.
 */
export const MAX_REBUILD_CHUNKS = 10;
/**
 * The single-instance claim. Renewed every third of it while a dispatch or a
 * rebuild runs, so a long one keeps it; every state update (batch commit,
 * finished rebuild) is fenced on it, so one that outlived it changes nothing.
 */
export const CLAIM_MS = 60_000;

/** Overrides of the drain's limits (tests); production uses the defaults. */
export interface DrainLimits {
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly claimMs?: number;
  /**
   * How often a running dispatch renews its claim; a third of the claim by
   * default. Tests set it past the claim to stand for an instance whose CPU
   * stopped between requests (#1361).
   */
  readonly claimRenewMs?: number;
  /**
   * #1729 — chunks of a resumable rebuild one drain runs before the next
   * consumer's turn; the rest resumes at the consumer's next drain.
   */
  readonly maxRebuildChunks?: number;
  /** First retry delay of a failed consumer (change-consumer-loop.ts). */
  readonly failureRetryMinMs?: number;
  /** Longest retry delay of a failed consumer (change-consumer-loop.ts). */
  readonly failureRetryMaxMs?: number;
}
/** A plugin operation of the consumer failed; the dispatcher recorded it under the plugin. */
class ConsumerDispatchError extends Error {
  override readonly name = "ConsumerDispatchError";
}

const OWN_KINDS = ["plugin_storage", "plugin_row"] as const;

/**
 * The journal rows a plugin's declared consumer reads: its core kinds, and
 * its own storage tables (rows of its own plugin id only).
 */
export function pluginChangeFilter(plugin: LoadedPlugin): JournalFilter {
  const spec = plugin.definition.changeConsumer;
  if (!spec) throw new Error(`plugin "${plugin.slug}" declares no changeConsumer`);
  const own = spec.ownTables ?? [];
  return {
    kinds: [...spec.kinds, ...(own.length > 0 ? OWN_KINDS : [])],
    ...(spec.lines === "main" ? { branchId: null } : {}),
    ...(own.length > 0
      ? { pluginIds: [plugin.pluginId], pluginTables: own }
      : { pluginIds: [plugin.pluginId] }),
  };
}

const journalFilterSchema = z
  .object({
    kinds: z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(64),
    branchId: z.string().uuid().nullable().optional(),
    pluginIds: z.array(z.string().uuid()).max(1).optional(),
    pluginTables: z
      .array(z.string().regex(/^[a-z_][a-z0-9_]*$/))
      .max(64)
      .optional(),
  })
  .strict();

/** A plugin's own consumer (`plugin:<id>`), or its draft-feed consumer (`feed:<id>`, #1843). */
const consumerName = z.string().regex(/^(plugin|feed):[0-9a-f-]{36}$/);

const SYSTEM_ONLY = ["system"] as const;

/**
 * Whether the plugin is active in the database. #1361 — the plugin rows
 * are the truth, and an instance follows them only when it serves a
 * request (reconcile.ts): one that served none since an Owner switched the
 * plugin off still has it loaded, and a journal wake-up must not run its
 * consumer there — nor create again the consumer its deactivation dropped,
 * which would skip the rebuild a later activation needs.
 *
 * The row is share-locked for the rest of the claim's transaction: the
 * status change that switches the plugin off waits for it, so its trigger
 * (cms_admin 0430, `caelo_drop_inactive_plugin_consumers`) sees and drops
 * a consumer this transaction creates; and a claim that comes after the
 * change reads the new status. Both take the plugin row before the
 * consumer row, so they cannot deadlock.
 */
async function pluginActive(tx: TransactionRunner, pluginId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS ok FROM plugins WHERE id = ${pluginId}::uuid AND status = 'active' FOR SHARE
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * `plugin_changes.claim` — create the consumer at "now" when it does not
 * exist yet, and take (or renew) its single-instance claim; never waits.
 * One transaction, so a consumer created here is claimed by its creator.
 * A plugin that is not active claims nothing (`inactive`).
 */
const claimOp = defineOperation({
  name: "plugin_changes.claim",
  // Why human-only: only the host's consumer runner claims.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      pluginId: z.string().uuid(),
      holder: z.string().min(1).max(200),
      leaseMs: z.number().int().min(1000).max(CLAIM_MS).optional(),
      /**
       * #1843 — a consumer of the same plugin that nothing drains any more
       * (its `plugin:<id>` consumer after it moved onto the draft feed):
       * dropped, so its cursor does not linger.
       */
      retire: consumerName.optional(),
    })
    .strict(),
  output: z.object({
    claimed: z.boolean(),
    rebuildPending: z.boolean(),
    /** #1729 — where a pending resumable rebuild continues; null at its start. */
    rebuildCursor: z.string().nullable(),
    /** When not claimed: ms until the other holder's claim lapses. */
    retryInMs: z.number().int().nonnegative().nullable(),
    /** The plugin is not active in the database: nothing was claimed or created. */
    inactive: z.boolean(),
  }),
  handler: async (_ctx, input, tx) => {
    if (!(await pluginActive(tx, input.pluginId))) {
      return ok({
        claimed: false,
        rebuildPending: false,
        rebuildCursor: null,
        retryInMs: null,
        inactive: true,
      });
    }
    if (await registerConsumer(tx, input.name, input.pluginId)) {
      if (input.retire)
        await tx.execute(sql`
          DELETE FROM change_consumers WHERE name = ${input.retire} AND plugin_id = ${input.pluginId}::uuid
        `);
    }
    const claimed = await claimConsumer(tx, input.name, input.holder, input.leaseMs ?? CLAIM_MS);
    return ok({
      claimed,
      rebuildPending: await consumerRebuildPending(tx, input.name),
      rebuildCursor: await consumerRebuildCursor(tx, input.name),
      retryInMs: claimed ? null : await consumerClaimExpiresInMs(tx, input.name),
      inactive: false,
    });
  },
});

/** `plugin_changes.release` — give the claim back. */
const releaseOp = defineOperation({
  name: "plugin_changes.release",
  // Why human-only: only the host's consumer runner releases.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z.object({ name: consumerName, holder: z.string().min(1).max(200) }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    await releaseConsumer(tx, input.name, input.holder);
    return ok({});
  },
});

/** `plugin_changes.poll` — the next batch past the consumer's cursor. */
const pollOp = defineOperation({
  name: "plugin_changes.poll",
  // Why human-only: only the host's consumer runner reads a plugin's cursor.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      filter: journalFilterSchema,
      limit: z.number().int().min(1).max(BATCH),
    })
    .strict(),
  output: z.custom<ChangeBatch>(),
  handler: async (_ctx, input, tx) =>
    ok(await pollChanges(tx, input.name, { filter: input.filter, limit: input.limit })),
});

/**
 * #1361 — take the claim back before a fenced state update: a drain that
 * stalled between requests (request-billed CPU) may have outlived its
 * claim. `claimConsumer` succeeds only when nobody else holds a live claim,
 * so a consumer another instance took over stays refused; when the claim
 * merely lapsed, the work this holder finished is stored instead of
 * recorded as a failure and run again. The update's own checks (the
 * cursor a batch was polled from) still decide.
 */
async function retakeClaim(
  tx: TransactionRunner,
  input: { readonly name: string; readonly holder: string; readonly leaseMs?: number | undefined },
): Promise<boolean> {
  return claimConsumer(tx, input.name, input.holder, input.leaseMs ?? CLAIM_MS);
}

/**
 * `plugin_changes.commit` — store a processed batch, and give the claim
 * back in the same transaction when `release` names the holder (the last
 * batch of a drain). `committed: false` when the batch is no longer the
 * holder's to store: another instance holds the consumer, or consumed this
 * batch while the holder stalled.
 */
const commitOp = defineOperation({
  name: "plugin_changes.commit",
  // Why human-only: only the host's consumer runner moves a cursor.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      token: z.string().min(2).max(100_000),
      /** The claim's holder: the commit is refused while another instance holds it. */
      holder: z.string().min(1).max(200),
      leaseMs: z.number().int().min(1000).max(CLAIM_MS).optional(),
      release: z.string().min(1).max(200).optional(),
    })
    .strict(),
  output: z.object({ committed: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (!(await retakeClaim(tx, input))) return ok({ committed: false });
    try {
      if (!(await commitChangesIfCurrent(tx, input.name, input.token, { holder: input.holder }))) {
        return ok({ committed: false });
      }
      if (input.release) await releaseConsumer(tx, input.name, input.release);
    } catch (thrown) {
      return err({
        kind: "HandlerError",
        operation: "plugin_changes.commit",
        message: thrown instanceof Error ? thrown.message : String(thrown),
      });
    }
    return ok({ committed: true });
  },
});

/**
 * `plugin_changes.begin_rebuild` — the cursor moves to "now" BEFORE the
 * rebuild reads its source, and the rebuild is marked pending, so a change
 * committed during it is delivered after it and a failed one runs again.
 */
const beginRebuildOp = defineOperation({
  name: "plugin_changes.begin_rebuild",
  // Why human-only: only the host's consumer runner starts a rebuild.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z.object({ name: consumerName }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    await beginConsumerRebuild(tx, input.name);
    return ok({});
  },
});

/**
 * `plugin_changes.finish_rebuild` — the rebuild succeeded. `finished:
 * false` when another instance holds the consumer: the rebuild stays
 * pending, for whoever holds it.
 */
const finishRebuildOp = defineOperation({
  name: "plugin_changes.finish_rebuild",
  // Why human-only: only the host's consumer runner finishes a rebuild.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      holder: z.string().min(1).max(200),
      leaseMs: z.number().int().min(1000).max(CLAIM_MS).optional(),
    })
    .strict(),
  output: z.object({ finished: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (!(await retakeClaim(tx, input))) return ok({ finished: false });
    return ok({ finished: await finishConsumerRebuildIfHeld(tx, input.name, input.holder) });
  },
});

/**
 * `plugin_changes.save_rebuild_cursor` — #1729 (decision Q11): a resumable
 * rebuild's chunk answered "more, start here". Stored only while this
 * holder's claim is current, so a chunk that outlived it stores nothing.
 */
const saveRebuildCursorOp = defineOperation({
  name: "plugin_changes.save_rebuild_cursor",
  // Why human-only: only the host's consumer runner stores a rebuild's progress.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      name: consumerName,
      holder: z.string().min(1).max(200),
      cursor: z.string().min(1).max(PLUGIN_REBUILD_CURSOR_MAX),
      leaseMs: z.number().int().min(1000).max(CLAIM_MS).optional(),
    })
    .strict(),
  output: z.object({ saved: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    if (!(await retakeClaim(tx, input))) return ok({ saved: false });
    return ok({
      saved: await saveConsumerRebuildCursor(tx, input.name, input.holder, input.cursor),
    });
  },
});

/**
 * `plugin_changes.cursor_state` — the calling plugin's own consumer: whether
 * its cursor is continuous (exists, no rebuild pending, not passed by GC).
 * A plugin that adopts current content as a baseline (international-site's
 * `source_hash` backfill) may do so only then; otherwise its rebuild runs.
 */
const cursorStateOp = defineOperation({
  name: "plugin_changes.cursor_state",
  pluginAccess: "handle",
  // Why system-only: no person or AI has a change consumer; it answers
  // the calling plugin about its own (actorScope plugin).
  actorScope: ["plugin"],
  readScope: "request",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ continuous: z.boolean() }),
  handler: async (ctx, _input, tx) => {
    if (!ctx.pluginId) {
      return err({
        kind: "HandlerError",
        operation: "plugin_changes.cursor_state",
        message:
          "plugin_changes.cursor_state answers for a plugin's own consumer; call it from the plugin",
      });
    }
    const plugin = loadedPlugins.byId(ctx.pluginId);
    return ok({
      continuous: await consumerCursorContinuous(
        tx,
        plugin ? followingConsumerName(plugin) : changeConsumerName(ctx.pluginId),
      ),
    });
  },
});

/**
 * `plugin_changes.check_mark` — #1269: is an answer the host cached for a
 * plugin still what the plugin would answer now, as far as the plugin's
 * own declared tables reach; and the mark to keep with a fresh answer.
 */
const checkMarkOp = defineOperation({
  name: "plugin_changes.check_mark",
  // Why human-only: only the host checks the answers it caches for plugins.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      mark: z
        .object({ snapshot: z.string().min(1).max(100_000), ownXid: z.string().nullable() })
        .strict()
        .nullable(),
      filter: journalFilterSchema.extend({
        columns: z
          .record(z.string().regex(/^[a-z_]{1,40}$/), z.array(z.string().max(63)).max(64))
          .optional(),
        branchOnlyKinds: z
          .array(z.string().regex(/^[a-z_]{1,40}$/))
          .max(8)
          .optional(),
        kindOps: z
          .record(
            z.string().regex(/^[a-z_]{1,40}$/),
            z.array(z.enum(["insert", "update", "delete", "truncate"])).max(4),
          )
          .optional(),
        unscopedOps: z
          .array(z.enum(["insert", "update", "delete", "truncate"]))
          .max(4)
          .optional(),
      }),
    })
    .strict(),
  output: z.custom<JournalCheck>(),
  handler: async (_ctx, input, tx) => ok(await checkJournalMark(tx, input.mark, input.filter)),
});

/** {@link checkMarkOp} through the Query API, as the system. */
export async function checkPluginJournalMark(
  adapter: DatabaseAdapter,
  registry: OperationRegistry,
  mark: { readonly snapshot: string; readonly ownXid: string | null } | null,
  filter: JournalFilter,
): Promise<JournalCheck> {
  return run<JournalCheck>(adapter, registry, checkMarkOp.name, {
    mark: mark ? { snapshot: mark.snapshot, ownXid: mark.ownXid } : null,
    filter,
  });
}

const OPS = [
  claimOp,
  releaseOp,
  pollOp,
  commitOp,
  beginRebuildOp,
  finishRebuildOp,
  saveRebuildCursorOp,
  cursorStateOp,
  checkMarkOp,
];

/** Register the `plugin_changes.*` operations (idempotent). */
export function registerPluginChangeOps(registry: OperationRegistry): void {
  for (const op of OPS) {
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}

function systemCtx(): ExecutionContext {
  return { actorId: hostSystemActorId(), actorKind: "system", requestId: "plugin-changes" };
}

/** Run a `plugin_changes.*` operation as the system; throws with its message. */
export async function runChangeOp<T>(
  adapter: DatabaseAdapter,
  registry: OperationRegistry,
  name: string,
  input: unknown,
): Promise<T> {
  return run<T>(adapter, registry, name, input);
}

async function run<T>(
  adapter: DatabaseAdapter,
  registry: OperationRegistry,
  name: string,
  input: unknown,
): Promise<T> {
  registerPluginChangeOps(registry);
  const r = await execute(registry, adapter, systemCtx(), name, input);
  if (!r.ok) {
    throw new Error(`${name}: ${"message" in r.error ? String(r.error.message) : r.error.kind}`);
  }
  return r.value as T;
}

function toPluginChange(c: JournalChange): PluginChange {
  const own = c.kind === "plugin_storage" || c.kind === "plugin_row";
  return {
    kind: own ? "own" : (c.kind as PluginChangeKind),
    op: c.op,
    rowId: c.rowId,
    parentId: own ? null : c.parentId,
    table: own ? (c.kind === "plugin_row" ? c.parentId : (c.table.split(".")[1] ?? null)) : null,
    changedColumns: c.changedColumns,
    siteSnapshotId: c.siteSnapshotId,
    prevSnapshotId: c.prevSnapshotId,
  };
}

/** The invocation a batch runs under: its branch's scope, or main. */
function batchInvocation(chatBranchId: string | null): PluginInvocation {
  return chatBranchId
    ? { origin: "chat", actorId: hostSystemActorId(), chatBranchId }
    : { origin: "system", actorId: hostSystemActorId() };
}

/** What one drain did per plugin (tests, logs). */
export interface DrainReport {
  readonly slug: string;
  /** Changes dispatched. */
  readonly changes: number;
  /** Whether the rebuild operation ran to its end. */
  readonly rebuilt: boolean;
  /**
   * #1729 — a resumable rebuild ran its chunks for this drain and is not
   * done: its cursor is stored and it resumes at the next drain. No batch
   * is delivered until it is done.
   */
  readonly rebuilding?: boolean;
  /**
   * This drain stopped without storing what it was working on: another
   * instance holds the claim (or took it over while this one ran, #1361),
   * or the plugin is no longer active in the database.
   */
  readonly skipped: boolean;
  /** Set when a dispatch failed; the batch stays uncommitted and is re-delivered. */
  readonly error?: string;
  /** The batch budget ran out with changes left: drain this consumer again. */
  readonly more: boolean;
  /**
   * Skipped because another instance holds the claim: ms until that claim
   * lapses. A holder that died mid-batch leaves no notification behind, so
   * the loop retries once then instead of waiting for an unrelated write.
   */
  readonly retryInMs?: number;
}

/**
 * Run one of the consumer's operations. `kind` says what the call is for
 * (#1729): a batch or a rebuild chunk, so a sandboxed plugin gets the
 * background pool and budget, and every plugin's handles know it
 * (no public-table writes from journal work, capabilities.ts).
 *
 * @returns the operation's answer
 */
async function dispatch(
  plugin: LoadedPlugin,
  operationName: string,
  args: unknown,
  invocation: PluginInvocation,
  kind: "journal" | "rebuild",
): Promise<unknown> {
  const r = await runPluginOperation({
    pluginSlug: plugin.slug,
    operationName,
    args,
    invocation,
    sandboxKind: kind,
  });
  if (!r.ok) throw new ConsumerDispatchError(`${r.error.kind}: ${r.error.message}`);
  return r.value;
}

/**
 * #1729 (Q11) — what a rebuild chunk's answer means: done unless it says
 * `done: false`, which needs a new cursor. A missing cursor, or the one
 * the chunk was given, would loop forever and is refused loudly.
 */
export function rebuildChunkOutcome(
  slug: string,
  answer: unknown,
  given: string | null,
): { readonly done: true } | { readonly done: false; readonly cursor: string } {
  if (
    typeof answer !== "object" ||
    answer === null ||
    (answer as { done?: unknown }).done !== false
  ) {
    return { done: true };
  }
  const cursor = (answer as { cursor?: unknown }).cursor;
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > PLUGIN_REBUILD_CURSOR_MAX
  ) {
    throw new Error(
      `plugin "${slug}": its rebuild answered done: false without a cursor (1–${PLUGIN_REBUILD_CURSOR_MAX} characters) to resume from — return { done: false, cursor } with where the next chunk starts`,
    );
  }
  if (cursor === given) {
    throw new Error(
      `plugin "${slug}": its rebuild answered the cursor it was called with, so it makes no progress — return the cursor of the next chunk, or done`,
    );
  }
  return { done: false, cursor };
}

/** Record a failure of the host's own consumer step (claim, poll, commit) under the plugin. */
export async function recordHostStepError(
  adapter: DatabaseAdapter,
  registry: OperationRegistry,
  plugin: LoadedPlugin,
  message: string,
  thrown: unknown,
): Promise<void> {
  await recordPluginError({
    infra: { adapter, registry },
    systemActorId: hostSystemActorId(),
    slug: plugin.slug,
    pluginId: plugin.pluginId,
    phase: "worker",
    error: new Error(`change consumer: ${message}`, { cause: thrown }),
  });
}

/**
 * The report of a drain whose work is not this instance's to store: another
 * instance holds the consumer now and delivers from its cursor, or the
 * plugin was switched off and this instance has not followed the plugin
 * rows yet. Neither is the plugin's failure: nothing is recorded and no
 * backoff starts.
 */
function notStoredHere(
  slug: string,
  why: "taken-over" | "inactive",
  changes: number,
  rebuilt: boolean,
): DrainReport {
  console.warn(
    why === "inactive"
      ? `[plugin-host] change consumer of "${slug}" not run: the plugin is not active in the database (this instance follows the plugin rows at its next request)`
      : `[plugin-host] change consumer of "${slug}": another instance holds it now and delivers from its cursor; nothing more is stored here`,
  );
  return { slug, changes, rebuilt, skipped: true, more: false };
}

/** Drains one plugin's declared consumer (change-consumer-loop.ts runs every one). */
export async function drainOne(
  adapter: DatabaseAdapter,
  registry: OperationRegistry,
  plugin: LoadedPlugin,
  limits: DrainLimits,
): Promise<DrainReport> {
  const spec = plugin.definition.changeConsumer;
  if (!spec) throw new Error(`plugin "${plugin.slug}" declares no changeConsumer`);
  const batchSize = limits.batchSize ?? BATCH;
  const maxBatches = limits.maxBatches ?? MAX_BATCHES;
  const claimMs = limits.claimMs ?? CLAIM_MS;
  const claimRenewMs = limits.claimRenewMs ?? Math.max(250, Math.floor(claimMs / 3));
  const maxRebuildChunks = limits.maxRebuildChunks ?? MAX_REBUILD_CHUNKS;
  const name = changeConsumerName(plugin.pluginId);
  const holder = hostInstanceId();
  let changes = 0;
  let rebuilt = false;
  let released = false;
  let more = false;
  const claim = { name, pluginId: plugin.pluginId, holder, leaseMs: claimMs };
  interface ClaimResult {
    claimed: boolean;
    rebuildPending: boolean;
    rebuildCursor: string | null;
    retryInMs: number | null;
    inactive: boolean;
  }
  let claimResult: ClaimResult;
  try {
    claimResult = await run<ClaimResult>(adapter, registry, "plugin_changes.claim", claim);
  } catch (thrown) {
    // Nothing is claimed, so nothing to release; the consumer's backoff
    // retries it like a failed batch (#1390), not the other consumers.
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    await recordHostStepError(adapter, registry, plugin, message, thrown);
    return { slug: plugin.slug, changes, rebuilt, skipped: false, error: message, more: false };
  }
  const { claimed, rebuildPending, rebuildCursor, retryInMs, inactive } = claimResult;
  if (inactive) return notStoredHere(plugin.slug, "inactive", changes, rebuilt);
  if (!claimed) {
    return {
      slug: plugin.slug,
      changes,
      rebuilt,
      skipped: true,
      more,
      ...(retryInMs !== null ? { retryInMs } : {}),
    };
  }
  // A dispatch or a rebuild may run longer than the claim: renew it while it
  // runs, so no other instance takes the consumer over meanwhile. The
  // renewal is a timer and runs only while the instance has CPU (#1361: on
  // request-billed CPU not between requests), so it decides nothing: the
  // commit or finish takes the claim back first and stores the work only
  // when no other instance holds the consumer.
  const keepingClaim = async <T>(work: () => Promise<T>): Promise<T> => {
    const timer = setInterval(() => {
      run(adapter, registry, "plugin_changes.claim", claim).catch((e: unknown) =>
        console.warn(
          `[plugin-host] could not renew the claim on the change consumer of "${plugin.slug}" (its commit takes it back): ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    }, claimRenewMs);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  };
  // The rebuild-from-source: derive everything, then read the journal from
  // where the rebuild began (its cursor was taken before it ran). #1729
  // (Q11): in resumable chunks, at most `maxRebuildChunks` per drain, each
  // chunk's cursor stored on the consumer. "taken-over" when another
  // instance holds the consumer now; "resume" when chunks are left for the
  // next drain. Either way the rebuild stays pending.
  const rebuild = async (from: string | null): Promise<"finished" | "taken-over" | "resume"> => {
    let cursor = from;
    for (let chunk = 0; chunk < maxRebuildChunks; chunk++) {
      const args = cursor === null ? {} : { cursor };
      const answer = await keepingClaim(() =>
        dispatch(plugin, spec.rebuildOperationName, args, batchInvocation(null), "rebuild"),
      );
      const outcome = rebuildChunkOutcome(plugin.slug, answer, cursor);
      if (outcome.done) {
        const { finished } = await run<{ finished: boolean }>(
          adapter,
          registry,
          "plugin_changes.finish_rebuild",
          { name, holder, leaseMs: claimMs },
        );
        if (!finished) return "taken-over";
        rebuilt = true;
        return "finished";
      }
      const { saved } = await run<{ saved: boolean }>(
        adapter,
        registry,
        "plugin_changes.save_rebuild_cursor",
        { name, holder, cursor: outcome.cursor, leaseMs: claimMs },
      );
      if (!saved) return "taken-over";
      cursor = outcome.cursor;
    }
    return "resume";
  };
  const stillRebuilding = (): DrainReport => ({
    slug: plugin.slug,
    changes,
    rebuilt,
    rebuilding: true,
    skipped: false,
    more: false,
  });
  try {
    // First sight of this consumer (a first activation, or a re-activation
    // after its cursor was dropped), or a rebuild that did not finish.
    if (rebuildPending) {
      const outcome = await rebuild(rebuildCursor);
      if (outcome === "taken-over") {
        return notStoredHere(plugin.slug, "taken-over", changes, rebuilt);
      }
      if (outcome === "resume") return stillRebuilding();
    }
    const filter = pluginChangeFilter(plugin);
    for (let i = 0; i < maxBatches; i++) {
      const batch = await run<ChangeBatch>(adapter, registry, "plugin_changes.poll", {
        name,
        filter,
        limit: batchSize,
      });
      if (batch.needsRebuild) {
        await run(adapter, registry, "plugin_changes.begin_rebuild", { name });
        const outcome = await rebuild(null);
        if (outcome === "taken-over") {
          return notStoredHere(plugin.slug, "taken-over", changes, rebuilt);
        }
        if (outcome === "resume") return stillRebuilding();
        continue;
      }
      const byBranch = new Map<string | null, PluginChange[]>();
      for (const c of batch.changes) {
        const list = byBranch.get(c.chatBranchId) ?? [];
        list.push(toPluginChange(c));
        byBranch.set(c.chatBranchId, list);
      }
      for (const [chatBranchId, list] of byBranch) {
        await keepingClaim(() =>
          dispatch(
            plugin,
            spec.operationName,
            { chatBranchId, changes: list },
            batchInvocation(chatBranchId),
            "journal",
          ),
        );
        changes += list.length;
      }
      // The last batch commits and releases in one transaction.
      const last = !batch.more || i === maxBatches - 1;
      const { committed } = await run<{ committed: boolean }>(
        adapter,
        registry,
        "plugin_changes.commit",
        {
          name,
          token: batch.token,
          holder,
          leaseMs: claimMs,
          ...(last ? { release: holder } : {}),
        },
      );
      if (!committed) return notStoredHere(plugin.slug, "taken-over", changes, rebuilt);
      if (last) {
        released = true;
        more = batch.more;
        break;
      }
      const renewed = await run<ClaimResult>(adapter, registry, "plugin_changes.claim", claim);
      if (renewed.inactive) return notStoredHere(plugin.slug, "inactive", changes, rebuilt);
      if (!renewed.claimed) return notStoredHere(plugin.slug, "taken-over", changes, rebuilt);
    }
    return { slug: plugin.slug, changes, rebuilt, skipped: false, more };
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    // A plugin operation's failure is already recorded under the plugin by
    // the dispatcher (#1008); a failure of the host's own consumer step
    // (claim, poll, commit) is recorded here, so both reach plugin_errors
    // and the health surfaces. The batch stays uncommitted and the wake-up
    // loop retries it with a backoff.
    if (thrown instanceof ConsumerDispatchError) {
      console.error(`[plugin-host] change consumer of "${plugin.slug}" stopped: ${message}`);
    } else {
      await recordHostStepError(adapter, registry, plugin, message, thrown);
    }
    return { slug: plugin.slug, changes, rebuilt, skipped: false, error: message, more: false };
  } finally {
    if (!released) {
      await run(adapter, registry, "plugin_changes.release", { name, holder }).catch((e: unknown) =>
        console.error(`[plugin-host] could not release the change consumer of "${plugin.slug}"`, e),
      );
    }
  }
}
