// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the admin's side of the `plugin-module-contract`
 * check (plugin-module-contract.ts): it reads the copies and asks their
 * plugins, which only the admin can (the plugin host runs there).
 */

import { collectPluginWriteHints } from "@caelo-cms/plugin-host";
import { execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { describeError } from "../../ai/tools/_describe-error.js";
import type { ModuleContractCopy } from "./plugin-module-contract.js";

/**
 * The admin's answer to the check's read: the copies made from an older
 * version of a running plugin (main line, as the staged build shows them),
 * each shown to that plugin's `writeHintsOperation`, one call per copy.
 */
export async function moduleContractAnswer(
  registry: OperationRegistry,
  adapter: Parameters<typeof execute>[1],
  ctx: ExecutionContext,
): Promise<{ copies: ModuleContractCopy[]; more: boolean }> {
  const r = await execute(registry, adapter, ctx, "modules.outdated_template_copies", {});
  if (!r.ok) throw new Error(`modules.outdated_template_copies: ${describeError(r.error)}`);
  const { copies, more } = r.value as {
    copies: {
      moduleId: string;
      displayName: string;
      pluginSlug: string;
      template: string;
      copiedVersion: string;
      runningVersion: string;
      html: string;
      fields: Record<string, unknown>[];
    }[];
    more: boolean;
  };
  const out: ModuleContractCopy[] = [];
  for (const c of copies) {
    const results = await collectPluginWriteHints(
      [{ kind: "module", moduleId: c.moduleId, html: c.html, fields: c.fields }],
      null,
      c.pluginSlug,
    );
    const answer = results[0];
    const { html: _html, fields: _fields, ...copy } = c;
    out.push({
      ...copy,
      hints: answer && "hints" in answer ? answer.hints : [],
      error: answer && "error" in answer ? answer.error : null,
    });
  }
  return { copies: out, more };
}
