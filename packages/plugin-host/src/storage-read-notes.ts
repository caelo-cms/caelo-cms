// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — which plugin storage operations read rows, so a build's
 * per-page render call notes the table they read (render-reads.ts).
 *
 * The Stage keeps a page only while nothing it showed changed. A plugin's
 * render point reads its own tables through the storage broker, and every
 * read operation notes its table there; a table no render point read
 * reaches no page when it changes, so a read the note misses would keep a
 * page whose plugin answer changed (the content feed's bulk reads did,
 * #1845). Every storage operation is classified here, read or not;
 * `storage-read-notes.test.ts` fails on one that is neither.
 */

import { BULK_STORAGE_OPS } from "./bulk-storage.js";
import { SOURCE_SYNC_OP } from "./source-sync.js";
import { STORAGE_OPS } from "./storage-ops.js";

/** Every plugin storage operation that reads rows of a table. */
export const STORAGE_READ_OPS: ReadonlySet<string> = new Set([
  STORAGE_OPS.private.list,
  BULK_STORAGE_OPS.readAll,
  BULK_STORAGE_OPS.readByKeys,
  BULK_STORAGE_OPS.distinct,
  STORAGE_OPS.public.list,
]);

/** Every other plugin storage operation: it writes or locks, which a render call may not. */
export const STORAGE_WRITE_OPS: ReadonlySet<string> = new Set([
  STORAGE_OPS.private.insert,
  STORAGE_OPS.private.update,
  STORAGE_OPS.private.updateMany,
  STORAGE_OPS.private.delete,
  STORAGE_OPS.private.compareAndSwap,
  STORAGE_OPS.private.upsert,
  STORAGE_OPS.private.lockUrlTables,
  BULK_STORAGE_OPS.insertMany,
  BULK_STORAGE_OPS.upsertMany,
  BULK_STORAGE_OPS.deleteMany,
  // #1990 — the host's sync of a table an external source fills.
  SOURCE_SYNC_OP,
  STORAGE_OPS.public.insert,
  STORAGE_OPS.public.update,
  STORAGE_OPS.public.updateMany,
  STORAGE_OPS.public.delete,
  STORAGE_OPS.public.compareAndSwap,
]);

/**
 * The table a storage call reads, as the build record names it (a public
 * table as `public:<table>`), or null when the call reads no rows.
 */
export function storageReadOf(opName: string, input: unknown): string | null {
  if (!STORAGE_READ_OPS.has(opName)) return null;
  const table = String((input as { table?: unknown } | null)?.table ?? "*");
  return opName.startsWith("plugin_public_storage.") ? `public:${table}` : table;
}
