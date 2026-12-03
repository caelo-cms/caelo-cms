// SPDX-License-Identifier: MPL-2.0

/**
 * `ctx.email`: a plugin sends one of its declared `mails` (manifest
 * format 2, epic #1893 part C, #1735), the same for a shipped and a
 * runtime-installed plugin (through the sandbox for the latter). The
 * plugin names the mail and the data; the template is the reviewed one (or
 * the site's version of it), and the admin's sender renders it under the
 * mail HTML rules and books it against the per-recipient, site-wide and
 * the plugin's own daily cap (docs/dev/mail.md). A team mail goes to its
 * team only: a plugin never adds an address to it.
 *
 * The handle exists on the admin side only. The gateway sends a visitor
 * write's mails itself (the ones declared on the insert or the operation,
 * and the ones a core block names), and no plugin code runs there (#1340).
 *
 * #1729 — a mail reaches a person and cannot be taken back, so it goes out
 * only from a call someone decided on: a worker or system call (the
 * Owner's grant working unattended), the Owner panel or an approved tool
 * call. A render (it runs on every preview), a content-feed call or a
 * batch job (staged work, before Publish live) and a chat (its work waits
 * on its branch) never send.
 */

import type {
  DeclaredMailSend,
  DeclaredMailSendResult,
  PluginEmail,
  PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";

/** Origins that never send a mail (see the file comment). */
const NO_MAIL_ORIGINS: ReadonlySet<PluginInvocation["origin"]> = new Set([
  "render",
  "feed",
  "batch",
  "chat",
]);

/** Why `invocation` may not mail anyone, or null when it may. */
export function mailRefusal(plugin: LoadedPlugin, invocation: PluginInvocation): string | null {
  if (!NO_MAIL_ORIGINS.has(invocation.origin)) return null;
  const why =
    invocation.origin === "chat"
      ? "a chat's work waits on its branch, and a mail cannot"
      : invocation.origin === "render"
        ? "a render runs on every preview and build of every page"
        : "it is staged work, and the mail would reach someone before Publish live";
  return `ctx.email.send: plugin "${plugin.slug}" cannot mail from a ${invocation.origin} call (${why}) — mail from a worker, the Owner panel or a tool call the operator approves (approvalMode "user-approval")`;
}

/** The `ctx.email` handle of one admin-side call. */
export function makePluginEmail(
  plugin: LoadedPlugin,
  infra: PluginHostInfra,
  invocation: PluginInvocation,
): PluginEmail {
  return {
    send: async (args: DeclaredMailSend): Promise<DeclaredMailSendResult> => {
      const refused = mailRefusal(plugin, invocation);
      if (refused) throw new Error(refused);
      const decl = Object.hasOwn(plugin.definition.mails ?? {}, args.mail)
        ? plugin.definition.mails?.[args.mail]
        : undefined;
      if (!decl) {
        throw new Error(
          `ctx.email.send: plugin "${plugin.slug}" declares no mail "${args.mail}" (mails)`,
        );
      }
      // Who a mail goes to is part of its reviewed declaration.
      if ("team" in decl.to && args.to !== undefined) {
        throw new Error(
          `ctx.email.send: mail "${args.mail}" goes to the team the site set for it; it takes no \`to\` (send without it)`,
        );
      }
      if ("recipient" in decl.to && args.to === undefined) {
        throw new Error(
          `ctx.email.send: mail "${args.mail}" goes to one recipient of a list: pass \`to\` (and unsubscribeRecipientId when the plugin declares mailUnsubscribe)`,
        );
      }
      // A mail declared `on` an insert or an operation, without a link,
      // goes out by itself once the row is stored (mail/team-insert.ts, the
      // gateway's hook) or the operation succeeded (the operation hooks).
      // Sent here as well, it would reach its recipients twice.
      const trigger =
        decl.link !== undefined
          ? null
          : "insert" in decl.on
            ? `once a row is stored in "${decl.on.insert}"`
            : "operation" in decl.on
              ? `after operation "${decl.on.operation}" succeeds`
              : null;
      if (trigger !== null) {
        throw new Error(
          `ctx.email.send: mail "${args.mail}" goes out by itself ${trigger}; do not send it from code (only a mail declared on: { send: true }, or one with a link whose token the code holds, is sent with ctx.email.send)`,
        );
      }
      if (!infra.mailSender) {
        throw new Error(
          "ctx.email.send: this side sends no declared mail (no mail sender is set up for the admin)",
        );
      }
      return infra.mailSender.send(plugin, invocation, args);
    },
  };
}
