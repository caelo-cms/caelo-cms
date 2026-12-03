// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — who subscribes to the content feed, and what shapes each
 * subscriber's view of every page (its digest). A new digest makes the
 * plugin's full pass run (pass.ts); a page's own settings and its
 * modules' placement steps are per page (the item hash, hashes.ts).
 */

import { createHash } from "node:crypto";
import {
  type ConfigEntityKind,
  type ContentFeedSubscription,
  configLeaves,
  type PluginCapability,
  type PluginConfigReader,
  parseConfigSchema,
} from "@caelo-cms/plugin-sdk";
import { hasConfig, makePluginConfigReader } from "../config-handle.js";
import {
  hostInfra,
  hostSystemActorId,
  isPluginDisabled,
  type LoadedPlugin,
  loadedPlugins,
} from "../dispatch.js";
import { format2Tables } from "../tables/definition.js";

/** True when the plugin holds the capability (an Owner grant). */
export function hasGrantedCapability(plugin: LoadedPlugin, capability: PluginCapability): boolean {
  if (plugin.provenance === "runtime-authored")
    return plugin.externalApproval?.capabilities.includes(capability) ?? false;
  return (plugin.definition.requestedCapabilities ?? []).includes(capability);
}

/** An active plugin's subscription to the staged pages. */
export interface PageSubscriber {
  readonly plugin: LoadedPlugin;
  readonly subscription: ContentFeedSubscription;
}

/**
 * True when the host may hand the plugin's feed calls its own rows: a
 * format-2 plugin's `tables` are its base (epic #1893, as in
 * makePluginContext), a format-1 plugin needs the cms_admin_schema grant.
 */
export function holdsOwnStorage(plugin: LoadedPlugin): boolean {
  return (
    format2Tables(plugin.definition) !== null || hasGrantedCapability(plugin, "cms_admin_schema")
  );
}

/** Active plugins with a granted feed subscription to staged pages, in slug order. */
export function stagePageSubscribers(): PageSubscriber[] {
  const out: PageSubscriber[] = [];
  for (const plugin of loadedPlugins.all()) {
    const feed = plugin.definition.contentFeed;
    if (!feed || isPluginDisabled(plugin.slug) || !hasGrantedCapability(plugin, "page_output"))
      continue;
    const subscription = feed.subscriptions.find((s) => s.feed === "stage" && s.items === "pages");
    if (subscription) out.push({ plugin, subscription });
  }
  return out.sort((a, b) => (a.plugin.slug < b.plugin.slug ? -1 : 1));
}

/** The invocation of the host's own reads for a plugin (its config, its rows). */
export function feedReadInvocation(runId: string | null) {
  return {
    origin: "feed" as const,
    feed: "stage" as const,
    actorId: hostSystemActorId(),
    ...(runId ? { stageRunId: runId } : {}),
  };
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** JSON with sorted keys, so equal values hash equally. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** SHA-256 hex of a text. */
export const feedHash = sha256;

/** The plugin's version and approved artifact: a new one is a new version. */
export function versionOf(plugin: LoadedPlugin): string {
  return `${plugin.definition.version}@${plugin.externalApproval?.artifactDigest ?? "release"}`;
}

/** The plugin's config reader for the host's feed reads, or null without configuration. */
export function feedConfigReader(
  plugin: LoadedPlugin,
  runId: string | null,
): PluginConfigReader | null {
  return hasConfig(plugin)
    ? makePluginConfigReader(plugin, hostInfra(), feedReadInvocation(runId))
    : null;
}

/**
 * The digest of what shapes a subscriber's view of every page: its version
 * and approved artifact, its feed declaration, its configuration without
 * `immediate` fields (an immediate field has no visitor-visible effect by
 * contract), and its settings per module, content block and page type. A
 * page's own settings are per page (the item hash). Exported for tests.
 */
export async function feedDigestOf(
  plugin: LoadedPlugin,
  reader: PluginConfigReader | null,
): Promise<string> {
  const parts: Record<string, unknown> = {
    version: plugin.definition.version,
    artifact: plugin.externalApproval?.artifactDigest ?? null,
    feed: plugin.definition.contentFeed ?? null,
  };
  if (reader && plugin.definition.config) {
    const schema = parseConfigSchema(plugin.definition.config);
    const value = await reader.get();
    const immediate = new Set(
      configLeaves(schema)
        .filter((l) => "scope" in l.field && l.field.scope === "immediate")
        .map((l) => l.path),
    );
    parts.config = withoutPaths(value, immediate);
  }
  if (reader) {
    const entityKinds = Object.keys(plugin.definition.entityConfig ?? {})
      .filter((kind) => kind !== "page")
      .sort();
    for (const kind of entityKinds) {
      const ids = [...(await reader.configured(kind as ConfigEntityKind))].sort();
      const values =
        ids.length > 0 ? await reader.entities(kind as ConfigEntityKind, ids) : new Map();
      parts[`entities:${kind}`] = ids.map((id) => [id, values.get(id) ?? {}]);
    }
  }
  return sha256(stableJson(parts));
}

function withoutPaths(
  value: Readonly<Record<string, unknown>>,
  paths: ReadonlySet<string>,
  prefix = "",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (paths.has(path)) continue;
    out[k] =
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? withoutPaths(v as Record<string, unknown>, paths, path)
        : v;
  }
  return out;
}

/** Placement thresholds, ascending, with the half rule's floor. */
export interface PlacementThresholds {
  readonly thresholds: readonly number[];
  readonly halfFrom?: number;
}

/** The subscriber's placement thresholds, read from its configuration (null: it declares none). */
export async function placementThresholdsOf(
  sub: PageSubscriber,
  reader: PluginConfigReader | null,
): Promise<PlacementThresholds | null> {
  const declared = sub.subscription.placementSteps;
  if (!declared) return null;
  if (!reader)
    throw new Error(
      `plugin "${sub.plugin.slug}" declares placement steps but no configuration to read their thresholds from`,
    );
  const values = await reader.get();
  const thresholds = declared.thresholds.map((path) => {
    let at: unknown = values;
    for (const part of path.split(".")) at = (at as Record<string, unknown> | undefined)?.[part];
    if (typeof at !== "number" || !Number.isInteger(at))
      throw new Error(
        `plugin "${sub.plugin.slug}" names placement threshold "${path}", which is not an int field of its configuration`,
      );
    return at;
  });
  return {
    thresholds: [...thresholds].sort((a, b) => a - b),
    ...(declared.halfFrom !== undefined ? { halfFrom: declared.halfFrom } : {}),
  };
}
