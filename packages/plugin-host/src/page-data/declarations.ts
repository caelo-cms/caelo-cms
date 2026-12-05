// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — a plugin's declared list sources as the host keeps
 * them (docs/plugin-page-data.md).
 *
 * A declared source (`listSources[]` with `from`) is data the build reads
 * with the pages, never plugin code. The host claims its name like any
 * list source, so modules, the catalogue and the module validator know it,
 * with a node spec made from its `fields`; the build reads it with
 * `read.ts`.
 *
 * Everything a reader needs travels in a {@link DeclaredSourceUse}: the
 * plugin, the declaration, its table and the build-time answers that need
 * the plugin's configuration (`when`, a configuration source's values).
 * The generator subprocess has no plugin registry, so the admin hands it
 * these over the build channel (`BuildPluginServices.declaredPageSources`).
 */

import { createHash } from "node:crypto";
import {
  declaredListSources,
  type PluginDeclaredSource,
  type PluginListSourceSpec,
  type PluginTableDecl,
  type PluginTables,
  type SourceScalar,
  tableHasDraft,
} from "@caelo-cms/plugin-sdk";
import type { FieldDef } from "@caelo-cms/shared";

/** One running plugin's declared source, as the registry keeps it. */
export interface DeclaredSourceBinding {
  readonly pluginId: string;
  readonly pluginSlug: string;
  readonly source: PluginDeclaredSource;
  /** The table a table source reads; null for a configuration source. */
  readonly table: PluginTableDecl | null;
  /** The node spec the name is claimed with (fields as list fields). */
  readonly spec: PluginListSourceSpec;
  /** sha256 of the declaration and its table (`deploy_source_templates.source_digest`). */
  readonly digest: string;
  /**
   * Whether a build marks the sections showing it as regions: a table
   * source over a table without a draft, whose rows change between
   * releases (docs/plugin-page-data.md "Regions").
   */
  readonly regions: boolean;
}

/** A declared source with what this build knows of the plugin's configuration. */
export interface DeclaredSourceUse extends DeclaredSourceBinding {
  /** False when the source's `when` is off: it shows no entries. */
  readonly enabled: boolean;
  /** A configuration source's one entry (entry key → value); null for a table source. */
  readonly configRow: Readonly<Record<string, SourceScalar>> | null;
}

/** The list field type each kind of declared field renders as. */
export function declaredFieldDef(
  name: string,
  field: PluginDeclaredSource["fields"][string],
): FieldDef {
  if ("pageLink" in field) return { name, label: field.label, type: "link" };
  if ("isCurrentPage" in field) return { name, label: field.label, type: "boolean" };
  return { name, label: field.label, type: field.type };
}

/** The node spec a declared source's name is claimed with. */
export function declaredSourceSpec(source: PluginDeclaredSource): PluginListSourceSpec {
  return {
    name: source.name,
    label: source.label,
    description: source.description,
    node: {
      label: source.label,
      fields: Object.entries(source.fields).map(([name, f]) => declaredFieldDef(name, f)),
    },
  };
}

/** JSON with object keys sorted, so equal values give equal digests. */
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

/**
 * The digest of a declaration and the table it reads. A region stored with
 * another digest waits for the next Publish live: its template may name
 * fields or rows the new declaration no longer has.
 */
export function declaredSourceDigest(
  source: PluginDeclaredSource,
  table: PluginTableDecl | null,
): string {
  return createHash("sha256").update(stableJson({ source, table }), "utf8").digest("hex");
}

/** The declared sources of one plugin definition, with their tables. */
export function declaredSourceBindings(plugin: {
  readonly pluginId: string;
  readonly slug: string;
  readonly listSources?: ReadonlyArray<object>;
  readonly tables?: PluginTables;
}): DeclaredSourceBinding[] {
  return declaredListSources(plugin.listSources).map((entry) => {
    const source = entry as unknown as PluginDeclaredSource;
    const table = "table" in source.from ? (plugin.tables?.[source.from.table] ?? null) : null;
    if ("table" in source.from && table === null) {
      // The manifest checks (checkDeclaredSources) refuse this; a binding
      // without its table would read nothing and say nothing.
      throw new Error(
        `plugin "${plugin.slug}": list source "${source.name}" reads "${source.from.table}", which its tables do not declare`,
      );
    }
    return {
      pluginId: plugin.pluginId,
      pluginSlug: plugin.slug,
      source,
      table,
      spec: declaredSourceSpec(source),
      digest: declaredSourceDigest(source, table),
      regions: table !== null && !tableHasDraft(table),
    };
  });
}

/** The value at a dotted configuration path (`a.b`), or undefined. */
export function configValueAt(config: Readonly<Record<string, unknown>>, path: string): unknown {
  let at: unknown = config;
  for (const part of path.split(".")) {
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, part)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/**
 * A binding with its configuration answers: `when` compared with the
 * stored value, a configuration source's entry read from it. `config` is
 * null when the source needs none (a table source without `when`).
 *
 * @throws when the source needs a configuration value that is not stored
 *   (CLAUDE.md §2: never a guessed default)
 */
export function declaredSourceUse(
  binding: DeclaredSourceBinding,
  config: Readonly<Record<string, unknown>> | null,
): DeclaredSourceUse {
  const from = binding.source.from;
  const need = (path: string): unknown => {
    const v = config === null ? undefined : configValueAt(config, path);
    if (v === undefined) {
      throw new Error(
        `plugin "${binding.pluginSlug}": list source "${binding.source.name}" reads the configuration value "${path}", which is not stored. Activate the plugin again (Settings → Plugins) so its configuration is written.`,
      );
    }
    return v;
  };
  if ("table" in from) {
    const enabled = from.when === undefined ? true : need(from.when.config) === from.when.equals;
    return { ...binding, enabled, configRow: null };
  }
  const configRow: Record<string, SourceScalar> = {};
  for (const [key, path] of Object.entries(from.config)) {
    const v = need(path);
    configRow[key] =
      v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
        ? v
        : null;
  }
  return { ...binding, enabled: true, configRow };
}

/** Whether the source needs the plugin's configuration at build time. */
export function needsConfig(binding: DeclaredSourceBinding): boolean {
  const from = binding.source.from;
  return !("table" in from) || from.when !== undefined;
}
