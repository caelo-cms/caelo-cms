// SPDX-License-Identifier: MPL-2.0

/**
 * The mails declared `on` an insert the team makes in the admin (epic
 * #1893, docs/dev/mail.md). A format-2 plugin's storage handle calls
 * {@link sendTeamInsertMails} once `insert` or `insertMany` stored the
 * rows; the admin's sender (`infra.mailSender`) sends each mail with its
 * row, so a team lookup matches it. The gateway's mail hook does the same
 * for a visitor's insert, so a mail on insert goes out whoever inserted
 * the row, and the plugin's code never sends it itself (`ctx.email.send`
 * refuses it, mail-queue.ts).
 *
 * Whoever decided the insert decides whether it mails (mail-queue.ts): a
 * worker, the Owner panel, an approved call or the system do; a chat (its
 * rows wait on its branch), a render, a feed or a batch do not, and
 * neither do a data import's rows (an import fills a table, it notifies no
 * one). Without the `email` grant a plugin mails no one. A mail never
 * changes the insert's result: the sender records what it could not send
 * in the ledger, and a mail it refuses outright is logged with the reason.
 */

import type { PluginInvocation } from "@caelo-cms/plugin-sdk";
import type { LoadedPlugin, PluginHostInfra } from "../dispatch.js";
import { mailRefusal } from "../mail-queue.js";
import { mailsOnInsert } from "./declared.js";

/** Whether the plugin's running version holds the `email` grant. */
function holdsEmailGrant(plugin: LoadedPlugin): boolean {
  const granted =
    plugin.provenance === "runtime-authored"
      ? (plugin.externalApproval?.capabilities ?? [])
      : (plugin.definition.requestedCapabilities ?? []);
  return granted.includes("email");
}

/**
 * Send the mails declared `on` an insert into `table` for each stored row.
 *
 * @param rows the values the plugin inserted, one object per stored row
 */
export async function sendTeamInsertMails(
  plugin: LoadedPlugin,
  infra: PluginHostInfra,
  invocation: PluginInvocation,
  table: string,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<void> {
  const mails = plugin.definition.mails;
  if (!mails || invocation.importId !== undefined) return;
  if (mailRefusal("send", plugin, invocation) !== null || !holdsEmailGrant(plugin)) return;
  for (const row of rows) {
    for (const mail of mailsOnInsert(mails, table, row)) {
      if (!infra.mailSender) {
        console.error(
          `[plugin-host] ${plugin.slug}: mail "${mail.name}" on an insert into "${table}" was not sent: this admin has no mail sender set up (infra.mailSender)`,
        );
        return;
      }
      try {
        await infra.mailSender.send(plugin, invocation, { mail: mail.name, row });
      } catch (thrown) {
        console.error(
          `[plugin-host] ${plugin.slug}: mail "${mail.name}" on an insert into "${table}" was not sent: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        );
      }
    }
  }
}
