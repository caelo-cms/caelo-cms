// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — which operations of a flow wrote nothing without being declared
 * read-only (`readOnly: true`, query-api operation.ts): each could open its
 * transaction read-only and skip the projection-dirty check. The flow
 * budget's profile starts the admin with `CAELO_UNDECLARED_READS_FILE` and
 * reads the names this appends per flow (docs/dev/scale-gate.md); an
 * install never sets it.
 */

import { appendFileSync } from "node:fs";
import type { DatabaseAdapter } from "@caelo-cms/query-api";

/**
 * Append the name of every such operation to `file`, one per line.
 *
 * @returns a function that stops recording.
 */
export function recordUndeclaredReads(adapter: DatabaseAdapter, file: string): () => void {
  return adapter.onUndeclaredRead((operation) => {
    appendFileSync(file, `${operation}\n`, { flag: "a" });
  });
}
