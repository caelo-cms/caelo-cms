// SPDX-License-Identifier: MPL-2.0

import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";

/**
 * Write `data` to `path` through a unique temporary file renamed over it.
 * A concurrent build never reads half a file, and — #1877 — a file the old
 * name is hard-linked from (a self-hosted build and its `current/` mirror
 * link the fonts cache's files) is left as it was: the rename gives the
 * path a new file instead of rewriting the shared one in place.
 */
export async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}
