// SPDX-License-Identifier: MPL-2.0

/**
 * `ctx.email` (issue #1337, epic #763 M7): queueing a declared mail
 * template into the public database's mail outbox.
 *
 * On the public side there is no mail transport: `queue` writes one row
 * of `mail_outbox` (cms_public migration 0610) through the named operation
 * below, under the plugin's own id, and `send` refuses. The admin drains
 * the outbox on its scheduler tick (admin-core `email/outbox.ts`). On the
 * admin side `send` delivers through the configured transport (an approved
 * newsletter campaign), and `queue` writes to the live outbox, so both
 * paths share the same caps.
 *
 * Nothing about delivery comes back: a visitor's operation cannot tell
 * whether the mail went out, so it cannot tell a visitor either.
 *
 * `unsubscribeLink` (#1432, admin side) is the link of a recipient of mail
 * sent with `send`: `send` turns it into the RFC 8058 headers, so a plugin
 * never writes a mail header itself.
 *
 * #1729 — rules for every plugin, shipped or installed:
 *
 * - A mail reaches a person and cannot be taken back, so it goes out only
 *   from a call someone decided on: a worker or system call (the Owner's
 *   grant working unattended), the Owner panel, an approved tool call, or a
 *   visitor's own request on the gateway. A render (it runs on every
 *   preview), a content-feed call or a batch job (staged work, before
 *   Publish live) and a chat (its work waits on its branch) never queue or
 *   send. A render never mints an unsubscribe link either: the token is the
 *   whole proof of a one-click unsubscribe.
 * - `send({ mail, … })` sends one of the plugin's declared `mails`
 *   (manifest format 2, epic #1893 part C, #1735): the same for a shipped
 *   and a runtime-installed plugin, through the sandbox for the latter.
 *   The plugin names the mail and the data; the template is the reviewed
 *   one (or the site's version of it), the side's sender renders it under
 *   the mail HTML rules and books it against the per-recipient, site-wide
 *   and the plugin's own daily cap (docs/dev/mail.md). A team mail goes to
 *   its team only: a plugin never adds an address to it.
 * - The free-form `send` (any HTML to any address, no cap) stays for
 *   shipped format-1 plugins until they move to `mails`; a
 *   runtime-installed plugin never gets it (decision Q5 A).
 */

import {
  type DeclaredMailSend,
  type DeclaredMailSendResult,
  MAIL_RECIPIENT_MAX,
  MAIL_RECIPIENT_RE,
  MAIL_TEMPLATE_NAME_RE,
  MAIL_TOKEN_RE,
  mailLinkPath,
  type PluginEmail,
  type PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import {
  type DatabaseAdapter,
  defineOperation,
  execute,
  type OperationDefinition,
  type OperationRegistry,
} from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { LoadedPlugin, PluginHostInfra } from "./dispatch.js";
import { normaliseMailAddress } from "./mail/recipients.js";
import { signMailUnsubscribeToken, verifyMailUnsubscribeToken } from "./mail-link-token.js";

/** The operation that writes one outbox row. */
export const MAIL_QUEUE_OP = "plugin_mail.queue";

const queueInput = z
  .object({
    template: z.string().regex(MAIL_TEMPLATE_NAME_RE),
    recipient: z.string().max(MAIL_RECIPIENT_MAX).regex(MAIL_RECIPIENT_RE),
    token: z.string().regex(MAIL_TOKEN_RE).nullable(),
  })
  .strict();

const queueOp = defineOperation({
  name: MAIL_QUEUE_OP,
  pluginAccess: "handle",
  readScope: "request",
  // Why plugin-only: the row is queued under the calling plugin's id (the
  // outbox policy checks it is an active published plugin); no other actor
  // queues visitor mail.
  actorScope: ["plugin"],
  database: "cms_public",
  input: queueInput,
  output: z.object({}),
  handler: async (ctx, input, tx) => {
    if (ctx.actorKind !== "plugin" || !ctx.pluginId) {
      return err({
        kind: "HandlerError",
        operation: MAIL_QUEUE_OP,
        message: `${MAIL_QUEUE_OP}: only a plugin queues mail`,
      });
    }
    // No RETURNING: the visitor role may insert, never read the queue.
    await tx.execute(sql`
      INSERT INTO mail_outbox (plugin_id, template, recipient, token)
      VALUES (${ctx.pluginId}::uuid, ${input.template}, ${input.recipient}, ${input.token})
    `);
    return ok({});
  },
});

/** Register the queue operation on a registry (idempotent). */
export function registerMailQueueOp(registry: OperationRegistry): void {
  if (!registry.has(MAIL_QUEUE_OP)) {
    registry.register(queueOp as unknown as OperationDefinition<unknown, unknown>);
  }
}

export { normaliseMailAddress };

/**
 * The RFC 8058 headers of a mail whose unsubscribe link is `url`. The plugin
 * hands the link back, so it must be one the host made: the live origin, this
 * plugin's path and a token the host signed. Otherwise a plugin could point
 * mailbox providers, and the recipient's token, at another host. The parsed
 * URL cannot carry a line break into a header.
 */
async function unsubscribeHeaders(
  plugin: LoadedPlugin,
  infra: PluginHostInfra,
  url: string,
): Promise<Record<string, string>> {
  const link = plugin.definition.mailUnsubscribe;
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (
    !link ||
    !parsed ||
    parsed.origin !== (await infra.mailLinks?.())?.origin ||
    parsed.pathname !== mailLinkPath(plugin.slug, link.operation) ||
    !(await verifyMailUnsubscribeToken(plugin, infra, parsed.searchParams.get("token")))
  ) {
    throw new Error(
      `ctx.email.send: unsubscribeUrl is not plugin "${plugin.slug}"'s own link — pass what ctx.email.unsubscribeLink returned`,
    );
  }
  return {
    "List-Unsubscribe": `<${parsed.href}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/** Origins that never queue or send a mail (see the file comment). */
const NO_MAIL_ORIGINS: ReadonlySet<PluginInvocation["origin"]> = new Set([
  "render",
  "feed",
  "batch",
  "chat",
]);

/** Why `invocation` may not mail anyone, or null when it may. */
export function mailRefusal(
  method: "queue" | "send",
  plugin: LoadedPlugin,
  invocation: PluginInvocation,
): string | null {
  if (!NO_MAIL_ORIGINS.has(invocation.origin)) return null;
  const why =
    invocation.origin === "chat"
      ? "a chat's work waits on its branch, and a mail cannot"
      : invocation.origin === "render"
        ? "a render runs on every preview and build of every page"
        : "it is staged work, and the mail would reach someone before Publish live";
  return `ctx.email.${method}: plugin "${plugin.slug}" cannot mail from a ${invocation.origin} call (${why}) — mail from a worker, the Owner panel or a tool call the operator approves (approvalMode "user-approval")`;
}

/** A free-form mail (`ctx.email.send` without `mail`). */
type FreeFormMail = Exclude<Parameters<PluginEmail["send"]>[0], DeclaredMailSend>;

/** What one call's `ctx.email` is built with. */
export interface PluginEmailOpts {
  /** The adapter whose public database the outbox row goes to (the gateway's own; the admin's live one). */
  readonly publicAdapter: DatabaseAdapter;
  /** Whether the call runs in a public gateway, which has no transport: `send` refuses there. */
  readonly publicSide: boolean;
  readonly invocation: PluginInvocation;
}

/** The `ctx.email` handle of one call. */
export function makePluginEmail(
  plugin: LoadedPlugin,
  infra: PluginHostInfra,
  opts: PluginEmailOpts,
): PluginEmail {
  const { publicAdapter, publicSide, invocation } = opts;
  const templates = plugin.definition.mailTemplates ?? {};
  // Epic #1893 part C — a declared mail: the plugin names it and the data,
  // the side's sender renders and sends it within the caps (mail/send.ts).
  const sendDeclared = async (args: DeclaredMailSend): Promise<DeclaredMailSendResult> => {
    const refused = mailRefusal("send", plugin, invocation);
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
    // A mail declared `on` an insert or an operation, without a link, goes
    // out by itself once the row is stored (mail/team-insert.ts, the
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
        publicSide
          ? `ctx.email.send: the gateway sends a visitor write's mails itself (the mails declared on the insert or operation, and the ones a core block names); nothing sends mail "${args.mail}" there`
          : "ctx.email.send: this side sends no declared mail (no mail sender is set up for the admin)",
      );
    }
    return infra.mailSender.send(plugin, invocation, args);
  };
  const sendFree = async (args: FreeFormMail): Promise<{ messageId: string }> => {
    // Q5 A — the sandbox carries a declared mail only (sandbox-runtime.ts);
    // refused here too, so the handle itself holds the rule.
    if (plugin.provenance === "runtime-authored") {
      throw new Error(
        `ctx.email.send: runtime-installed plugins cannot send free-form mail — declare the mail in \`mails\` and send it with ctx.email.send({ mail, … }) (plugin "${plugin.slug}")`,
      );
    }
    const refused = mailRefusal("send", plugin, invocation);
    if (refused) throw new Error(refused);
    if (publicSide) {
      throw new Error(
        `ctx.email.send: plugin "${plugin.slug}" cannot send mail from a visitor call — the public side has no mail transport; queue one of its mailTemplates with ctx.email.queue`,
      );
    }
    const transport = infra.emailTransport;
    if (!transport) {
      // #1337 — the address stays out of the log (#763 M7: PII in logs).
      throw new Error(
        `ctx.email.send: no mail transport is set up — configure one at Settings → Email (or propose_set_email_config), then retry`,
      );
    }
    const { unsubscribeUrl, ...mail } = args;
    return transport.send(
      unsubscribeUrl === undefined
        ? mail
        : { ...mail, headers: await unsubscribeHeaders(plugin, infra, unsubscribeUrl) },
    );
  };
  return {
    // One method, two shapes: `mail` names a declared mail, anything else
    // is a free-form mail. The overloads of PluginEmail.send cannot be
    // implemented by one arrow function without this cast.
    send: ((args: DeclaredMailSend | FreeFormMail) =>
      "mail" in args ? sendDeclared(args) : sendFree(args)) as PluginEmail["send"],
    unsubscribeLink: async ({ recipientId }) => {
      if (invocation.origin === "render") {
        throw new Error(
          `ctx.email.unsubscribeLink: plugin "${plugin.slug}" cannot make an unsubscribe link from a render — the token unsubscribes its recipient, so it belongs in a mail, never on a page`,
        );
      }
      const link = plugin.definition.mailUnsubscribe;
      if (!link) {
        throw new Error(
          `ctx.email.unsubscribeLink: plugin "${plugin.slug}" declares no mailUnsubscribe link`,
        );
      }
      // A visitor call never mints a link: the mail that carries one is
      // sent by the admin, and the gateway has no cms_admin to find the host.
      if (publicSide || !infra.mailLinks) {
        throw new Error(
          `ctx.email.unsubscribeLink: plugin "${plugin.slug}" can only make an unsubscribe link on the admin side`,
        );
      }
      const { origin } = await infra.mailLinks();
      if (!origin) {
        throw new Error(
          "ctx.email.unsubscribeLink: the site has no base URL, so a mail cannot carry a working unsubscribe link — set it at Settings → SEO (propose_set_site_seo), then retry",
        );
      }
      const token = await signMailUnsubscribeToken(plugin, infra, recipientId);
      return `${origin}${mailLinkPath(plugin.slug, link.operation)}?token=${token}`;
    },
    queue: async ({ template, to, token }) => {
      const refused = mailRefusal("queue", plugin, invocation);
      if (refused) throw new Error(refused);
      if (!Object.hasOwn(templates, template)) {
        throw new Error(
          `ctx.email.queue: plugin "${plugin.slug}" declares no mail template "${template}" (mailTemplates)`,
        );
      }
      const recipient = normaliseMailAddress(to);
      if (recipient.length > MAIL_RECIPIENT_MAX || !MAIL_RECIPIENT_RE.test(recipient)) {
        throw new Error("ctx.email.queue: the recipient is not a deliverable address");
      }
      if (token !== undefined && !MAIL_TOKEN_RE.test(token)) {
        throw new Error("ctx.email.queue: the token must be 16–128 of A–Z a–z 0–9 _ -");
      }
      registerMailQueueOp(infra.registry);
      const r = await execute(
        infra.registry,
        publicAdapter,
        {
          actorId: plugin.pluginActorId,
          actorKind: "plugin",
          pluginId: plugin.pluginId,
          requestId: `plugin-${plugin.slug}-mail`,
        },
        MAIL_QUEUE_OP,
        { template, recipient, token: token ?? null },
      );
      if (!r.ok) {
        throw new Error(
          `ctx.email.queue: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
        );
      }
    },
  };
}
