// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — the list render data as one page's render
 * sees it, reporting every lookup into the page's {@link RenderReadSink}.
 *
 * The list resolver reads lists, list types, page types, pages and media
 * by id or slug from `ListRenderData`. Handing a page's render a view whose
 * maps record each `get` puts every such read into the record without a
 * call at each of the resolver's many lookup sites. A lookup that misses
 * records its slug too, so a type or list created later under that slug
 * reaches the page. Iterating a map is a read of everything in it: it
 * records the map's catch-all key, which any change of that kind reaches.
 * The resolver's own scans over all pages or lists say more precisely what
 * they read (page sets, `listSlug:`, `listsOfType:`) and iterate the
 * unrecorded data instead.
 */

import type { LinkPageVariant } from "../link-refs.js";
import type {
  ListMediaRecord,
  ListPageRecord,
  ListRenderData,
  LoadedList,
  LoadedListType,
  LoadedPageType,
} from "../lists/render-data.js";
import { type RenderReadSink, readKey } from "./reads.js";

/** Catch-all keys of an iterated map: any change of the kind reaches the reader. */
export const ALL_PAGES_KEY = "pages:*";
export const ALL_LISTS_KEY = "lists:*";
export const ALL_LIST_TYPES_KEY = "listTypes:*";
export const ALL_MEDIA_KEY = "media:*";

/** A read-only map that reports each lookup through `onGet` and each iteration through `onScan`. */
function recordingMap<K, V>(
  inner: ReadonlyMap<K, V>,
  onGet: (key: K, value: V | undefined) => void,
  onScan: () => void,
): ReadonlyMap<K, V> {
  return {
    get size() {
      onScan();
      return inner.size;
    },
    get(key: K) {
      const v = inner.get(key);
      onGet(key, v);
      return v;
    },
    has(key: K) {
      const has = inner.has(key);
      onGet(key, has ? inner.get(key) : undefined);
      return has;
    },
    forEach(cb: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) {
      onScan();
      for (const [k, v] of inner) cb.call(thisArg, v, k, this);
    },
    entries() {
      onScan();
      return inner.entries();
    },
    keys() {
      onScan();
      return inner.keys();
    },
    values() {
      onScan();
      return inner.values();
    },
    [Symbol.iterator]() {
      onScan();
      return inner[Symbol.iterator]();
    },
  } as ReadonlyMap<K, V>;
}

/**
 * `data` as one page's render reads it (see the file header). The result
 * is a view: building one per page costs a few closures, never a copy.
 */
export function recordingListData<D extends ListRenderData>(data: D, reads: RenderReadSink): D {
  const pages = recordingMap<string, ListPageRecord>(
    data.pages,
    (id) => reads.key(readKey.entry(id)),
    () => reads.key(ALL_PAGES_KEY),
  );
  const lists = recordingMap<string, LoadedList>(
    data.lists,
    (id) => reads.key(readKey.list(id)),
    () => reads.key(ALL_LISTS_KEY),
  );
  const listTypes = recordingMap<string, LoadedListType>(
    data.listTypes,
    (slug, t) => reads.key(t ? readKey.listType(t.id) : readKey.listTypeSlug(slug)),
    () => reads.key(ALL_LIST_TYPES_KEY),
  );
  const pageTypes = recordingMap<string, LoadedPageType>(
    data.pageTypes,
    (slug, t) => reads.key(t ? readKey.pageType(t.id) : readKey.pageTypeSlug(slug)),
    () => reads.key(readKey.pageTypes()),
  );
  const media = recordingMap<string, ListMediaRecord>(
    data.media,
    (id) => reads.key(readKey.media(id)),
    () => reads.key(ALL_MEDIA_KEY),
  );
  const pageVariants =
    data.pageVariants === undefined
      ? undefined
      : recordingMap<string, LinkPageVariant>(
          data.pageVariants,
          // A page's language and group are part of its face (faces.ts).
          (id) => reads.key(readKey.entry(id)),
          () => reads.key(ALL_PAGES_KEY),
        );
  return {
    ...data,
    pages,
    lists,
    listTypes,
    pageTypes,
    media,
    ...(pageVariants ? { pageVariants } : {}),
  };
}
