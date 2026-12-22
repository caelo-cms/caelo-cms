// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the journal consumer operations plugins follow the change
 * journal with (docs/dev/state-and-changes.md, rule 8). Since #1843 the
 * only consumer of a plugin is its content feed's draft subscriptions
 * (`feed:<plugin id>`, content-feed/draft.ts): the feed reads the changed
 * items once for every subscriber and hands each its part, so a plugin no
 * longer reads core content per change itself.
 *
 * The host runs each consumer once per site at a time (the journal's
 * single-instance claim): woken by the journal's NOTIFY on any instance
 * (change-consumer-loop.ts), it polls the consumer's cursor, hands the
 * batch to the plugin, and commits the cursor only after every call of the
 * batch succeeded (at least once). A cursor below the journal's GC
 * horizon, or a consumer seen for the first time, runs the full pass
 * (the consumer's rebuild) instead.
 *
 * Request-billed CPU (#1361): the admin has CPU only while it serves a
 * request, so nothing here waits on a timer that has to fire between
 * requests. A wake-up that arrives while the instance idles runs when the
 * next request gives it CPU; a retry (a failed batch's backoff, a claim
 * another instance held) runs at the first request start after it is due
 * and on every scheduler tick. A drain that stalled between requests past
 * its claim takes the claim back when it commits, if nobody took the
 * consumer over meanwhile, so finished work is stored instead of recorded
 * as a failure and run again.
 *
 * All database access goes through the named `plugin_changes.*`
 * operations below — the host brokers no SQL.
 */

import {
  beginConsumerRebuild,
  type ChangeBatch,
  checkJournalMark,
  claimConsumer,
  commitChangesIfCurrent,
  consumerClaimExpiresInMs,
  consumerRebuildCursor,
  consumerRebuildPending,
  type DatabaseAdapter,
  defineOperation,
  execute,
  finishConsumerRebuildIfHeld,
  type JournalCheck,
  type JournalFilter,
  type OperationDefinition,
  type OperationRegistry,
  pollChanges,
  registerConsumer,
  releaseConsumer,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { hostSystemActorId, type LoadedPlugin } from "./dispatch.js";
import { recordPluginError } from "./runtime-health.js";

/**
 * The consumer a plugin's declared `changeConsumer` had before #1843 (keyed
 * on its id, never its reusable slug). Nothing drains it any more: the
 * draft feed's consumer retires it when it is created on an install that
 * still has one, and a later contract release deletes what is left.
 */
export function changeConsumerName(pluginId: string): string {
  return `plugin:${pluginId}`;
}

/** #1843 — the draft feed's journal consumer of a plugin (content-feed/draft.ts). */
export function draftConsumerName(pluginId: string): string {
  return `feed:${pluginId}`;
}

/** Changes one batch carries at most. */
export const BATCH = 500;
/**
 * Batches one drain of one consumer runs at most before the next consumer's
 * turn (fairness); a consumer with more left is drained again right after
 * the round (`DrainReport.more`), not at the next wake-up.
 */
export const MAX_BATCHES = 40;
/**
 * #1998 — how a drain round shares its time with the subscribers' full
 * passes, by who is waiting for the round (change-consumer-loop.ts):
 *
 * - the scheduler tick's continuation (`continuePasses`): up to
 *   {@link PASS_TICK_SLICE_MS} per passing subscriber, so what a round reads
 *   once (the states, each claim, the run inputs) is paid per many chunks;
 * - a round nobody waits for (a journal wake-up, a request start's retry,
 *   the round that starts a pass after an activation or new settings): up to
 *   {@link PASS_WAKE_SLICE_MS}, so a small site's pass (2,000 items is four
 *   chunks) ends in the round that started it, as it did with #1729's ten
 *   chunks of 200;
 * - a round a caller waits for (the end of a tool call, a Stage after its
 *   merge, the tick's own drain): one chunk per passing subscriber. A
 *   subscriber gets no batch until its pass ends, so the caller gains
 *   nothing from more pass work, and the tick runs the pass on.
 *
 * The first two hand over before their next chunk as soon as a caller wants
 * the loop. Paced by time, not by chunks: #1729 decision Q11 ran 10 chunks a
 * round whatever a chunk cost, and a pass of a 50,000-page site waited for
 * 950 wake-ups.
 */
export const PASS_TICK_SLICE_MS = 20_000;
/** #1998 — a round nobody waits for: its slice per passing subscriber ({@link PASS_TICK_SLICE_MS}). */
export const PASS_WAKE_SLICE_MS = 2_000;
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
   * #1998 — how long a drain called directly, or a round of the loop that
   * is not the tick's continuation, works on one subscriber's full pass:
   * one chunk by default for a direct drain and a round a caller waits for,
   * {@link PASS_WAKE_SLICE_MS} for a round nobody waits for. Tests set it
   * long to run a whole pass in one drain.
   */
  readonly passSliceMs?: number;
  /** First retry delay of a failed consumer (change-consumer-loop.ts). */
  readonly failureRetryMinMs?: number;
  /** Longest retry delay of a failed consumer (change-consumer-loop.ts). */
  readonly failureRetryMaxMs?: number;
}

/**
 * #1998 — how much of a drain round goes to each subscriber's full pass,
 * measured from the start of that subscriber's turn.
 */
export interface PassBudget {
  /** The longest the pass runs in this round. */
  readonly sliceMs: number;
  /** No chunk starts after this time (ms since the epoch): the tick's own end. */
  readonly until: number;
  /**
   * Someone wants the loop (a wake-up, a caller waiting for a round): the
   * slice ends before its next chunk.
   */
  yieldNow(): boolean;
  /**
   * The round's turn runs at least one chunk however the slice stands (an
   * ordinary round, so every round moves a pass on). The tick's rounds do
   * not: when a caller wants the loop they hand over at once, and the round
   * the caller gets runs a chunk.
   */
  readonly atLeastOneChunk: boolean;
}

/**
 * The budget of a round a caller waits for, and of a drain called directly:
 * one chunk per passing subscriber ({@link PASS_TICK_SLICE_MS} explains).
 */
export function ordinaryPassBudget(limits: DrainLimits): PassBudget {
  return {
    sliceMs: limits.passSliceMs ?? 0,
    until: Number.POSITIVE_INFINITY,
    yieldNow: () => false,
    atLeastOneChunk: true,
  };
}

/**
 * The budget of a round nobody waits for: {@link PASS_WAKE_SLICE_MS} per
 * passing subscriber, handed over before the next chunk once `callerWaits`.
 */
export function wakePassBudget(limits: DrainLimits, callerWaits: () => boolean): PassBudget {
  return {
    sliceMs: limits.passSliceMs ?? PASS_WAKE_SLICE_MS,
    until: Number.POSITIVE_INFINITY,
    yieldNow: callerWaits,
    atLeastOneChunk: true,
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

/** A plugin's draft-feed consumer (`feed:<id>`, #1843), or the one before it it retires (`plugin:<id>`). */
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

const OPS = [claimOp, releaseOp, pollOp, commitOp, beginRebuildOp, finishRebuildOp, checkMarkOp];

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

/** What one drain did per plugin (tests, logs). */
export interface DrainReport {
  readonly slug: string;
  /** Changes handed over. */
  readonly changes: number;
  /** Whether the full pass ran to its end. */
  readonly rebuilt: boolean;
  /**
   * #1729 — the full pass ran its slice of this drain and is not done:
   * its cursor is stored and it resumes at the next drain. No batch is
   * delivered until it is done. #1998 — not `more`: a caller waiting for
   * a round (a Stage, the end of a tool call) does not wait for the whole
   * pass; the scheduler tick runs rounds on for it (`continuePasses`).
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
