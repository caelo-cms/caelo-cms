// SPDX-License-Identifier: MPL-2.0

/**
 * What one call's arguments may take on the way to a plugin, and how they
 * are measured (epic #1751). A sandboxed plugin receives a call as ONE
 * message of at most `SANDBOX_MESSAGE_BYTES` (sandbox-protocol.ts). The
 * structured-data and sitemap-entries calls (composition-calls.ts) measure
 * against this budget: their page records are never shortened, and a
 * record that does not fit is refused as `record-too-large`.
 */

import { SANDBOX_MESSAGE_BYTES } from "./sandbox-protocol.js";

/**
 * The bytes a call's arguments may take: one sandbox message, less room for
 * the rest of it (the plugin's slug and version, the invocation, the theme
 * tokens, the handle flags; a few KB in practice).
 */
export const PLUGIN_CALL_ARGS_BYTES = SANDBOX_MESSAGE_BYTES - 64 * 1024;

/**
 * #1880 — what a sandboxed call's declared rows (`renderOwnRows`) may take
 * of its arguments: half. Past it, the rows keyed to its items stay behind
 * (render-own-rows.ts); the call's own arguments keep the other half
 * (`compositionCalls` sizes its calls to it for a plugin that declares).
 */
export const DECLARED_ROWS_WIRE_BYTES = Math.floor(PLUGIN_CALL_ARGS_BYTES / 2);

const encoder = new TextEncoder();

/** The bytes `value` takes as JSON on the wire. */
export function jsonWireBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}
