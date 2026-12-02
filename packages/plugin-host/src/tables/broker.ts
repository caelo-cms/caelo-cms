// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — what the storage broker (`capabilities.ts`) does
 * differently for a plugin of manifest format 2 (docs/plugin-tables.md):
 *
 * - its handle reaches the admin twins of `tables`, with their host
 *   columns (`created_at`, `environment`);
 * - a write to a table without a draft says so (`draft: false`): the
 *   storage operation then acts on main at once, without lock or
 *   snapshot, also from a chat;
 * - every written value is checked against its column's declared kind
 *   (an email lowercase and well formed, a hash, a list's length, …);
 * - a row written into a table with an environment is `live` unless the
 *   plugin names one, and an upsert there finds the live row;
 * - a read of a collect or both table by an owner panel, a chat or an
 *   approved call first collects one batch per environment;
 * - a write to a now or both table is published outside before it returns.
 */

import {
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
  tableHasDraft,
  tableHasEnvironment,
} from "@caelo-cms/plugin-sdk";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { collectSources, drainTable } from "./collect.js";
import {
  adminSchemaMapOf,
  format2Tables,
  type TablesDeclaring,
  tableValueProblem,
} from "./definition.js";
import { drainPublishNow, PUBLISH_NOW_CLAIM_WAIT_MS } from "./publish-now.js";

/** The process the broker's table work runs in. */
export interface TablesBrokerInfra {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/** A plugin as the broker's table work names it. */
export interface TablesPlugin {
  readonly pluginId: string;
  readonly slug: string;
}

/** How long `collectNow` drains each environment at most. */
const COLLECT_NOW_MS = 60_000;
/** How long the publish after a write may take before it is left to the tick. */
const PUBLISH_AFTER_WRITE_MS = 20_000;

/** The broker's rules for a format-2 plugin's tables. */
export interface TableRules {
  readonly tables: PluginTables;
  /** Admin twin → column → storage type: what the handle reaches. */
  readonly schemaMap: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The table's declaration; throws for an undeclared one (the handle checked it first). */
  decl(table: string): PluginTableDecl;
  /** `{ draft: false }` for a table without a draft, else nothing. */
  draftInput(table: string): { readonly draft?: false };
  /** Throws, naming the column, when a value does not fit its declared kind. */
  checkValues(label: string, table: string, values: Readonly<Record<string, unknown>>): void;
  /** A new row's values: `environment` is `live` unless given. */
  insertValues(table: string, values: Readonly<Record<string, unknown>>): Record<string, unknown>;
  /** An upsert's key: it names the live row unless it names `environment`. */
  upsertKey<K extends Readonly<Record<string, string | number | boolean>>>(
    table: string,
    key: K,
  ): K | (K & { environment: string });
  /** Whether reads of the table collect first (collect and both). */
  collects(table: string): boolean;
  /** Whether a write to the table is published outside at once (now and both). */
  publishes(table: string): boolean;
}

/** The broker's rules for a definition of manifest format 2; null for format 1. */
export function tableRulesOf(def: TablesDeclaring): TableRules | null {
  const tables = format2Tables(def);
  if (!tables) return null;
  const decl = (table: string): PluginTableDecl => {
    const d = tables[table];
    if (!d) throw new Error(`tables: "${table}" is not declared`);
    return d;
  };
  return {
    tables,
    schemaMap: adminSchemaMapOf(tables),
    decl,
    draftInput: (table) => (tableHasDraft(decl(table)) ? {} : { draft: false }),
    checkValues: (label, table, values) => {
      const problem = tableValueProblem(table, decl(table), values);
      if (problem) throw new Error(`${label}: ${problem}`);
    },
    insertValues: (table, values) =>
      tableHasEnvironment(decl(table)) && !("environment" in values)
        ? { ...values, environment: "live" }
        : { ...values },
    upsertKey: (table, key) =>
      tableHasEnvironment(decl(table)) && !("environment" in key)
        ? { ...key, environment: "live" }
        : key,
    collects: (table) => {
      const kind = tableDirectionKind(decl(table));
      return kind === "collect" || kind === "both";
    },
    publishes: (table) => {
      const kind = tableDirectionKind(decl(table));
      return kind === "publish-now" || kind === "both";
    },
  };
}

/**
 * Collect before a read: one batch (at most 1000 rows) per environment.
 * A failure is recorded in `plugin_collect_state` (plugin health shows it)
 * and thrown: the read would otherwise miss rows without saying so.
 */
export async function collectBeforeRead(
  infra: TablesBrokerInfra,
  plugin: TablesPlugin,
  table: string,
  decl: PluginTableDecl,
): Promise<void> {
  for (const source of collectSources(infra)) {
    await drainTable({
      registry: infra.registry,
      adapter: infra.adapter,
      source,
      plugin,
      table,
      decl,
      maxBatches: 1,
    });
  }
}

/**
 * `ctx.adminQuery.collectNow(table)`: drain the table in every environment.
 * Throws when a minute per environment did not empty it, so a caller that
 * must see every row (a campaign batch) does not go on without them.
 */
export async function collectNow(
  infra: TablesBrokerInfra,
  plugin: TablesPlugin,
  table: string,
  decl: PluginTableDecl,
  label: string,
): Promise<{ collected: number }> {
  let collected = 0;
  for (const source of collectSources(infra)) {
    const r = await drainTable({
      registry: infra.registry,
      adapter: infra.adapter,
      source,
      plugin,
      table,
      decl,
      deadline: Date.now() + COLLECT_NOW_MS,
    });
    collected += r.collected + r.updated;
    if (!r.full)
      throw new Error(
        `${label}.collectNow: "${table}" (${source.environment}) still has visitor rows waiting after a minute (${r.backlog} in the last batch) — call collectNow again; the scheduler tick keeps collecting meanwhile`,
      );
  }
  return { collected };
}

/**
 * After a committed write to a now or both table: publish it outside
 * before the write returns. Throws "saved, but not live yet" when that
 * fails, so the caller does not write the change again.
 */
export async function publishAfterWrite(
  infra: TablesBrokerInfra,
  plugin: TablesPlugin,
  tables: PluginTables,
  label: string,
): Promise<void> {
  let failure: string | null = null;
  try {
    const r = await drainPublishNow(
      infra,
      { ...plugin, tables },
      { deadline: Date.now() + PUBLISH_AFTER_WRITE_MS, waitForClaimMs: PUBLISH_NOW_CLAIM_WAIT_MS },
    );
    if (r.busy) failure = "another server is publishing this plugin's changes right now";
    else if (r.more) failure = "more changes are waiting than one call publishes";
  } catch (thrown) {
    failure = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (failure !== null)
    throw new Error(
      `${label}: the change is saved, but visitors do not see it yet: ${failure}. Do not repeat the change; the scheduler tick publishes it within five minutes.`,
    );
}
