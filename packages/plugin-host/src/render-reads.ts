// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — what a build's per-page plugin calls read.
 *
 * A Stage keeps a page's files only while nothing it showed has changed. A
 * plugin's per-page answer (a code list source, content variants,
 * structured data, …) depends on the plugin's own data, which the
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

/**
 * #1880 — what one page read through a plugin's declared render point: the
 * keys the build record keeps for it. `listSources` keys count only on a
 * page that shows one of the plugin's sources (the generator checks).
 */
export interface PluginPageRead {
  readonly pluginId: string;
  readonly point: string;
  readonly keys: readonly string[];
  /**
   * List sources: the plugin's source names. The keys count for the page
   * only when it shows one of them (`listSource:<name>`, recorded by the
   * list view): every page is asked about every source, few show one.
   */
  readonly shows?: readonly string[];
}

/** The reads of one build's per-page plugin calls, by plugin id. */
export class PluginRenderReads {
  readonly #plugins = new Map<string, PluginReadNote>();
  /** #1880 — per page, the keys of its declared render points' reads. */
  readonly #pages = new Map<
    string,
    Map<
      string,
      {
        pluginId: string;
        point: string;
        keys: Set<string>;
        /** Key lists shared with the other pages of a call, held by reference. */
        shared: Set<readonly string[]>;
        shows?: readonly string[];
      }
    >
  >();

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

  /**
   * #1880 — a declared render point answered for `pageId`, its answer
   * depending on `keys` (render-own-rows.ts). The plugin is not opaque for
   * it: nothing is noted at the plugin's level.
   */
  page(
    pluginId: string,
    point: string,
    pageId: string,
    keys: Iterable<string>,
    shows?: readonly string[],
    /**
     * Keys the page shares with the other pages of its call: kept by
     * reference, so a build holds the call's common keys once, not once
     * per page (a full build of 50,000 pages would hold them 50,000 times).
     */
    shared?: readonly string[],
  ): void {
    const byPoint = this.#pages.get(pageId) ?? new Map();
    const at = `${pluginId}|${point}`;
    const entry = byPoint.get(at) ?? {
      pluginId,
      point,
      keys: new Set<string>(),
      shared: new Set<readonly string[]>(),
      ...(shows ? { shows } : {}),
    };
    for (const k of keys) entry.keys.add(k);
    if (shared !== undefined && shared.length > 0) entry.shared.add(shared);
    byPoint.set(at, entry);
    this.#pages.set(pageId, byPoint);
  }

  /**
   * #1880 — the declared reads of `pageIds`, handed over once: the build
   * takes them into the pages' records, and the reads of a page are
   * forgotten here, so they do not grow with the site.
   */
  takePages(pageIds: readonly string[]): Record<string, PluginPageRead[]> {
    const out: Record<string, PluginPageRead[]> = {};
    for (const id of pageIds) {
      const byPoint = this.#pages.get(id);
      if (byPoint === undefined) continue;
      this.#pages.delete(id);
      out[id] = [...byPoint.values()]
        .map((e) => ({
          pluginId: e.pluginId,
          point: e.point,
          keys: [...new Set([...e.keys, ...[...e.shared].flat()])].sort(),
          ...(e.shows ? { shows: e.shows } : {}),
        }))
        .sort((a, b) => (a.pluginId + a.point < b.pluginId + b.point ? -1 : 1));
    }
    return out;
  }

  /**
   * #1880 — take `other`'s plugin-level notes as this build's own (a part
   * of the build that read into a capture of its own, head-composition.ts).
   */
  absorbNotes(other: PluginRenderReads): void {
    for (const [id, n] of other.#plugins) {
      const note = this.#of(id, n.slug);
      for (const t of n.tables) note.tables.add(t);
      for (const o of n.coreOps) note.coreOps.add(o);
    }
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
