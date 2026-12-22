// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (decision 10) — a section over part of a list, so a long list
 * shows its newest entries open and the rest collapsed, all of it in the
 * page's HTML (docs/lists.md §8 "Windows"). Any list a section iterates
 * offers two windows by name:
 *
 * - `{{#L.first_N}}…{{/L.first_N}}` — the first N entries of `L`;
 * - `{{#L.after_N}}…{{/L.after_N}}` — every entry after the first N.
 *
 * A window section renders its body ONCE when the window holds entries
 * (an inverted one, `{{^L.after_N}}`, when it holds none), and inside that
 * body `{{#L}}` iterates only the window's entries, counted from 0
 * (`index`, `first`, `last`). So the wrapper around the older entries (a
 * `<details>` with its summary) renders only when there are older entries:
 *
 * ```html
 * {{#comments.first_10}}<ol>{{#comments}}<li>{{text}}</li>{{/comments}}</ol>{{/comments.first_10}}
 * {{#comments.after_10}}<details><summary>{{older_label}}</summary>
 *   <ol>{{#comments}}<li>{{text}}</li>{{/comments}}</ol></details>{{/comments.after_10}}
 * ```
 *
 * The split is the template's, never the data's: the list is read once,
 * whatever windows its sections take (one statement per declared source
 * and batch of pages, docs/plugin-page-data.md), and a cap the list hits
 * is reported for the list, not for a window.
 */

import { positionValue } from "./resolve-values.js";
import type { ScopeEntry } from "./scope.js";

/** The largest N a window takes (`first_999`). */
export const LIST_WINDOW_MAX = 999;

/**
 * Regular-expression source of a window suffix (`.first_10`, `.after_10`),
 * for scanners that read a list's name from section tags.
 */
export const LIST_WINDOW_SUFFIX = "\\.(?:first|after)_[1-9][0-9]{0,2}";

/** A window section's name, parsed ({@link listWindowOf}). */
export interface ListWindow {
  /** The list as the template names it: a field, a plugin source, an entry key, `page.terms.tags`. */
  readonly list: string;
  /** `first`: the first {@link count} entries; `after`: every entry after them. */
  readonly part: "first" | "after";
  readonly count: number;
}

const WINDOW_RE = /^([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*)\.(first|after)_([1-9][0-9]{0,2})$/;

/** The window a section name takes, or null for any other name. */
export function listWindowOf(name: string): ListWindow | null {
  const m = WINDOW_RE.exec(name);
  if (m === null) return null;
  return { list: m[1] as string, part: m[2] as "first" | "after", count: Number(m[3]) };
}

/** The list a section name iterates: a window's list, else the name itself. */
export function sectionListName(name: string): string {
  return listWindowOf(name)?.list ?? name;
}

/**
 * The entries of `window` in `entries`, each answering `index`, `first`
 * and `last` by its place in the window, so a loop over a window reads
 * like a loop over a list of its own (a separator after every entry but
 * the last).
 */
export function windowEntries(
  entries: readonly ScopeEntry[],
  window: ListWindow,
): readonly ScopeEntry[] {
  const part =
    window.part === "first" ? entries.slice(0, window.count) : entries.slice(window.count);
  return part.map((entry, index) => ({
    ...entry,
    get: (key: string) =>
      key === "index" || key === "first" || key === "last"
        ? positionValue(key, { index, count: part.length, depth: entry.depth })
        : entry.get(key),
  }));
}
