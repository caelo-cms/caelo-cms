// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — what a build's per-page plugin calls read.
 *
 * A Stage keeps a page's files only while nothing it showed has changed. A
 * plugin's per-page answer (a list source, content variants, structured
 * data, a baked region, …) depends on the plugin's own data, which the
 * build record cannot name page by page until plugins declare what each
 * render point reads (#1880). So the host notes, for every per-page render
 * call of a build, which of the plugin's own tables it read and which core
 * operations it called. The Stage's planner then knows which plugin data
 * reaches pages at all: a change to a table no render point read (an
 * observer's index, a log) reaches none, and a change to one that a render
 * point read builds every page, naming the plugin. The note is taken where
 * every plugin read passes, the storage broker, so it holds for shipped
 * and installed plugins alike, in process or in the sandbox.
 */

import type { PluginInvocation } from "@caelo-cms/plugin-sdk";

/** What one plugin's per-page render calls read in one build. */
export interface PluginReadNote {
  readonly slug: string;
  readonly tables: Set<string>;
  readonly coreOps: Set<string>;
}

/** The reads of one build's per-page plugin calls, by plugin id. */
export class PluginRenderReads {
  readonly #plugins = new Map<string, PluginReadNote>();

  #of(pluginId: string, slug: string): PluginReadNote {
    let note = this.#plugins.get(pluginId);
    if (!note) {
      note = { slug, tables: new Set(), coreOps: new Set() };
      this.#plugins.set(pluginId, note);
    }
    return note;
  }

  /** The plugin answered a per-page render call (even without reading anything). */
  answered(pluginId: string, slug: string): void {
    this.#of(pluginId, slug);
  }

  table(pluginId: string, slug: string, table: string): void {
    this.#of(pluginId, slug).tables.add(table);
  }

  coreOp(pluginId: string, slug: string, opName: string): void {
    this.#of(pluginId, slug).coreOps.add(opName);
  }

  /** The notes as JSON (the build record's `plugin_reads`). */
  toJSON(): Record<string, { slug: string; tables: string[]; coreOps: string[] }> {
    return Object.fromEntries(
      [...this.#plugins.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, n]) => [
          id,
          { slug: n.slug, tables: [...n.tables].sort(), coreOps: [...n.coreOps].sort() },
        ]),
    );
  }
}

const recorders = new WeakMap<PluginInvocation, PluginRenderReads>();

/** Note the reads of every call made under `invocation` into `reads`. */
export function trackInvocationReads(invocation: PluginInvocation, reads: PluginRenderReads): void {
  recorders.set(invocation, reads);
}

/** The recorder of a call's invocation, if its build tracks reads. */
export function invocationReads(invocation: PluginInvocation): PluginRenderReads | undefined {
  return recorders.get(invocation);
}
