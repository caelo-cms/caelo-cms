// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a table declared `writes: "approved"` (docs/plugin-tables.md
 * §2.12) changes only with a person's decision: a call a person approved
 * on its card in the chat (origin `approved`) or the plugin's admin page
 * (`owner-panel`). The plugin declares it; the host holds every plugin to
 * it, so no plugin carries an origin check of its own.
 *
 * Every write a plugin makes to its tables passes its storage handle
 * (`capabilities.ts`): in-process, from the Deno sandbox, from a batch job
 * (each call a report the admin answers with the same handle) and from the
 * content feed. The handle asks {@link approvedWriteRefusal} before every
 * insert, update, upsert, compare-and-swap and delete, singular and bulk.
 *
 * - `system` is refused. The host's own steps never write through the
 *   handle (the legacy step, the drain of `plugin_legacy_rows`, uninstall,
 *   the collect, publish now, retention and the removal of an import's
 *   rows run their own operations), so a `system` call that reaches it is
 *   the plugin's own code acting for nobody: its setup (`onActivate`), a
 *   prompt-context or consent hook.
 * - A data import is refused from every origin, the Owner's panel too: its
 *   rows come from a file, and undoing the import removes them outside the
 *   handle, without asking.
 */

import type {
  PluginAdminPanel,
  PluginInvocation,
  PluginInvocationOrigin,
  PluginTableDecl,
  PluginToolSpec,
} from "@caelo-cms/plugin-sdk";

/** The origins whose call carries a person's decision. */
export const APPROVED_WRITE_ORIGINS: ReadonlySet<PluginInvocationOrigin> = new Set([
  "approved",
  "owner-panel",
]);

/** The parts of a plugin this rule reads: where a person can make the change. */
export interface ApprovalPaths {
  readonly slug: string;
  readonly definition: {
    readonly tools?: readonly Pick<PluginToolSpec, "name" | "approvalMode">[];
    readonly adminPanels?: readonly Pick<PluginAdminPanel, "slug" | "title">[];
  };
}

/** What the refused call is, in the words of the error. */
function refusedCall(invocation: Pick<PluginInvocation, "origin" | "importId">): string {
  switch (invocation.importId === undefined ? invocation.origin : "import") {
    case "import":
    // A person's own call is refused only as a data import.
    case "approved":
    case "owner-panel":
      return "a data import's rows are";
    case "chat":
      return "a chat call, which no person approved, is";
    case "worker":
      return "a background job is";
    case "batch":
      return "a batch job is";
    case "feed":
      return "a content-feed call is";
    case "render":
      return "a page render is";
    case "visitor":
      return "a visitor's request is";
    case "system":
      return "a call the plugin makes on its own (its setup, a prompt or consent hook) is";
    // #1990 — a source call holds no storage handle; named for completeness.
    case "source":
      return "an external source's call is";
  }
}

/** The next step: the plugin's approval-gated tools and its admin pages. */
function howToAsk(plugin: ApprovalPaths): string {
  const tools = (plugin.definition.tools ?? [])
    .filter((t) => t.approvalMode === "user-approval")
    .map((t) => t.name);
  const panels = (plugin.definition.adminPanels ?? []).map(
    (p) => `"${p.title}" (/plugins/${plugin.slug}/${p.slug})`,
  );
  const steps: string[] = [];
  if (tools.length > 0)
    steps.push(
      `Call ${tools.length === 1 ? tools[0] : `the approval-gated tool that makes this change (${tools.join(", ")})`}: it shows a person the change on a card in the chat and stores it when they click Approve.`,
    );
  if (panels.length > 0)
    steps.push(
      `${steps.length > 0 ? "A person can also make the change" : "A person makes the change"} on the plugin's admin page ${panels.join(" or ")}.`,
    );
  return steps.join(" ");
}

/**
 * Why `invocation` may not write `table`, or null when it may: the table
 * is not declared `writes: "approved"`, or the call is a person's decision
 * and no data import. The message names the next step.
 *
 * @param call the method as the plugin called it, e.g. `ctx.adminQuery.upsert`
 */
export function approvedWriteRefusal(opts: {
  readonly plugin: ApprovalPaths;
  readonly table: string;
  readonly decl: Pick<PluginTableDecl, "writes">;
  readonly invocation: Pick<PluginInvocation, "origin" | "importId">;
  readonly call: string;
}): string | null {
  const { plugin, table, decl, invocation, call } = opts;
  if (decl.writes !== "approved") return null;
  if (invocation.importId === undefined && APPROVED_WRITE_ORIGINS.has(invocation.origin))
    return null;
  return `${call}: "${table}" of plugin "${plugin.slug}" changes only with a person's decision (tables.${table}.writes: "approved"), and ${refusedCall(invocation)} none. ${howToAsk(plugin)} Nothing was changed.`;
}
