// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the document of one external-source call as the plugin reads it
 * (`ctx.source`, docs/plugin-external-sources.md).
 *
 * The host fetched the bytes; the plugin gets them as text and nothing
 * else of the response. A shipped plugin reads the text in one call; a
 * sandboxed one pages through {@link HostSourceDocument.readChunk}, because
 * a message to the child is one line of at most 1 MB (sandbox-protocol.ts).
 *
 * A module of its own without host imports: capabilities.ts and the sandbox
 * runtime both read it, and both are part of the gateway's dispatch-only
 * host, which never makes a source call.
 */

import type { PluginSourceDocument } from "@caelo-cms/plugin-sdk";
import { SANDBOX_PART_UNITS } from "./sandbox-protocol.js";

/** What the host fetched from a source's address. */
export interface FetchedSourceDocument {
  /** The declared source's name. */
  readonly name: string;
  readonly bytes: Uint8Array;
  /** The response's media type, lowercase and without parameters; null when the server named none. */
  readonly contentType: string | null;
  /**
   * The plugin's settings as the run read them once, before it fetched: the
   * very value its reader identity was computed from (external-sources/
   * run.ts). The call's `ctx.config.get()` answers this snapshot, so the
   * rows are read with the settings the run compares and confirms by, also
   * when the settings change while the document is on its way. Null when
   * the plugin declares none.
   */
  readonly settings: Readonly<Record<string, unknown>> | null;
}

/** `ctx.source` as the host holds it: the SDK handle plus the sandbox's pages. */
export interface HostSourceDocument extends PluginSourceDocument {
  /**
   * Part `index` of the text, {@link SANDBOX_PART_UNITS} UTF-16 units each,
   * and whether it is the last. A part may end inside a surrogate pair: the
   * parts are joined before anything reads them.
   */
  readChunk(index: number): { readonly text: string; readonly done: boolean };
}

/**
 * The handle of one fetched document. The text is decoded once, on first
 * use: UTF-8, a byte order mark dropped, a byte sequence that is no UTF-8
 * read as U+FFFD (the plugin's parser then says what it cannot read).
 */
export function makeSourceDocument(doc: FetchedSourceDocument): HostSourceDocument {
  let decoded: string | undefined;
  const text = (): string => {
    decoded ??= new TextDecoder("utf-8").decode(doc.bytes);
    return decoded;
  };
  return Object.freeze({
    name: doc.name,
    bytes: doc.bytes.byteLength,
    contentType: doc.contentType,
    text: async () => text(),
    readChunk: (index: number) => {
      if (!Number.isInteger(index) || index < 0)
        throw new Error("ctx.source: a part is named by its index, from 0");
      const all = text();
      const start = index * SANDBOX_PART_UNITS;
      if (start > all.length) throw new Error("ctx.source: there is no such part of the document");
      const end = start + SANDBOX_PART_UNITS;
      return { text: all.slice(start, end), done: end >= all.length };
    },
  });
}
