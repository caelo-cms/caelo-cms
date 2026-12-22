// SPDX-License-Identifier: MPL-2.0

import type { PluginAdminQuery, PluginBulkFilter } from "@caelo-cms/plugin-sdk";

/**
 * #1843 — the admin pool's handle as the host holds it: the SDK's
 * `PluginAdminQuery` plus the byte-bounded pages of its bulk reads, which
 * the sandbox broker serves so every answer fits the child's 1 MB line.
 */
export interface HostAdminQuery extends PluginAdminQuery {
  readAllPage<T>(
    table: string,
    filter: PluginBulkFilter | undefined,
    afterId: string | null,
    maxBytes: number | undefined,
  ): Promise<{ rows: T[]; next: string | null }>;
  readByKeysPage<T>(
    table: string,
    column: string,
    values: readonly (string | number | boolean)[],
    cursor: { chunk: number; afterId: string | null } | null,
    maxBytes: number | undefined,
  ): Promise<{ rows: T[]; next: { chunk: number; afterId: string | null } | null }>;
}
