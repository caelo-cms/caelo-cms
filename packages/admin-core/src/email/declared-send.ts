// SPDX-License-Identifier: MPL-2.0

/**
 * The declared mails the admin sends itself (epic #1893 part C,
 * docs/dev/mail.md): a plugin's `ctx.email.send({ mail, … })` from a
 * worker, an Owner panel or an approved call (a campaign is a `recipient`
 * mail sent once per recipient), and the mails declared `on` an admin
 * operation, sent by the operation hook after the operation succeeded.
 *
 * They go out with the admin's transport (Settings → Email), in the live
 * release's mail design (ops/mail/live.ts) and with links signed for the
 * live site, and they are counted in the admin's ledger
 * (`public_mail_deliveries`, ops/mail/deliveries.ts). A mail never changes
 * an operation's result: what could not be sent is in the ledger and in
 * the result's `skipped` counts.
 *
 * An operation called from a chat, a render, a feed or a Stage's batch
 * mails no one: that work waits on a branch or is staged, and a mail
 * cannot (email-handle.ts holds the same rule for `ctx.email`).
 */

import {
  buildEmailTransport,
  type DeclaredMailSender,
  deliverPlannedMail,
  type EmailConfigRow,
  type EmailTransport,
  emailDeliveryProblem,
  hostInfra,
  type LoadedPlugin,
  type MailLedger,
  type MailPlugin,
  type MailSendDeps,
  mailLinkUrl,
  mailsOnOperation,
  type OperationSuccessEvent,
  planDeclaredMail,
  releasedMailContext,
  signMailUnsubscribeToken,
} from "@caelo-cms/plugin-host";
import {
  type DeclaredMailSend,
  type DeclaredMailSendResult,
  mailLinkPath,
  type PluginMailDecl,
} from "@caelo-cms/plugin-sdk";
import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import type { reserveDeclaredMailOp } from "../ops/mail/deliveries.js";
import type { liveMailDesignOp } from "../ops/mail/live.js";

const SYSTEM_CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "declared-mail",
};

/** How long one call's sends may take. */
export const ADMIN_MAIL_SEND_BOUND_MS = 15_000;

/**
 * Invocation origins whose work waits on a branch or is staged: no mail.
 * Nor from a call that reads a document from outside (`source`, #1990): what
 * another website publishes must not make this one send mail.
 */
const NO_MAIL_ORIGINS = new Set(["render", "feed", "batch", "chat", "source"]);

type LiveDesign = ReturnType<typeof liveMailDesignOp.output.parse>;
type ReserveResult = ReturnType<typeof reserveDeclaredMailOp.output.parse>;

/** What the admin sender needs. */
export interface AdminMailSenderDeps {
  readonly registry: OperationRegistry;
  readonly adapter: DatabaseAdapter;
  /** The admin's transport; tests pass a fake one. */
  readonly transport?: () => Promise<EmailTransport | { problem: string }>;
}

async function run<T>(deps: AdminMailSenderDeps, op: string, input: unknown): Promise<T> {
  const r = await execute(deps.registry, deps.adapter, SYSTEM_CTX, op, input);
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

async function realTransport(
  deps: AdminMailSenderDeps,
): Promise<EmailTransport | { problem: string }> {
  const v = await run<{ config: EmailConfigRow }>(deps, "email_config.get", {});
  const cfg = v.config;
  const problem = emailDeliveryProblem(cfg);
  const t = problem === null ? buildEmailTransport(cfg) : undefined;
  return t ?? { problem: `${problem ?? "no transport"}: set one up at Settings → Email` };
}

type LedgerRefusal = Extract<ReserveResult, { refused: unknown }>;

/**
 * What a plugin is told when the ledger holds its mail back (CLAUDE.md
 * §11: the next step). A plugin's cap names which cap it is, the
 * plugin's count and who can change it: the cap approved with the plugin
 * moves only with a new version the Owner approves, the Owner's own cap
 * at Settings → Plugins.
 */
export function mailRefusalMessage(r: LedgerRefusal): string {
  switch (r.refused) {
    case "plugin-cap": {
      const counted = `${r.count ?? r.cap} of its mails went out in the last 24 hours`;
      const ageOut = "later mails go out as earlier ones age out of the 24 hours";
      if (r.capSource === "owner") {
        return `the plugin reached the daily mail cap the Owner set for it (${r.cap} in any 24 hours${r.grantedCap ? `, below the ${r.grantedCap} approved with it` : ""}): ${counted}; ${ageOut}, or the Owner raises or clears this cap at Settings → Plugins`;
      }
      return `the plugin reached the daily mail cap approved with it (${r.cap} in any 24 hours): ${counted}; ${ageOut}; a higher cap needs a new version that declares capabilityConstraints.email.maxDailySends, approved by the Owner`;
    }
    case "plugin-no-cap":
      return "the plugin's approved version has no daily mail cap, so it sends no declared mail: declare capabilityConstraints.email.maxDailySends in a new version and have the Owner approve it";
    case "site-cap":
      return "the site's hourly mail cap is reached: the Owner can raise it at Settings → Email (propose_set_mail_caps)";
    case "recipient-cap":
      return "this address already got its mails for the day: it gets more after 24 hours";
  }
}

function ledgerOf(deps: AdminMailSenderDeps): MailLedger {
  return {
    reserve: async (entry) => {
      if (entry.kind === "summary") throw new Error("the admin sends no flood summary");
      const r = await run<ReserveResult>(deps, "public_mail_deliveries.reserve_declared", entry);
      if ("deliveryId" in r) return { ok: true, id: r.deliveryId };
      return { ok: false, reason: r.refused, message: mailRefusalMessage(r) };
    },
    finish: async (id, outcome, detail) => {
      await run(deps, "public_mail_deliveries.finish_declared", {
        deliveryId: id,
        outcome,
        messageId: detail.messageId?.slice(0, 200) ?? null,
        error: detail.error?.slice(0, 500) ?? null,
      });
    },
    record: async (entry, outcome, error) => {
      if (entry.kind === "summary") throw new Error("the admin sends no flood summary");
      await run(deps, "public_mail_deliveries.record_declared", {
        entry,
        outcome,
        error: error.slice(0, 500),
      });
    },
  };
}

function mailPlugin(plugin: LoadedPlugin): MailPlugin {
  const d = plugin.definition;
  return {
    id: plugin.pluginId,
    slug: plugin.slug,
    ...(d.tables ? { tables: d.tables } : {}),
    ...(d.mailUnsubscribe ? { mailUnsubscribe: d.mailUnsubscribe } : {}),
  };
}

/** The admin's sender and its operation hook. */
export function createAdminMailSender(deps: AdminMailSenderDeps): {
  readonly sender: DeclaredMailSender;
  readonly hook: (event: OperationSuccessEvent) => Promise<void>;
} {
  const transportOf = deps.transport ?? (() => realTransport(deps));

  const sendDeps = async (design: LiveDesign): Promise<MailSendDeps> => {
    const t = await transportOf();
    if ("problem" in t) console.warn(`[mail] the admin sends no mail: ${t.problem}`);
    const overrides = new Map(design.overrides.map((o) => [o.mail, o.template]));
    const origin = design.origin ?? "";
    return {
      environment: "live",
      transport: "problem" in t ? null : t,
      ledger: ledgerOf(deps),
      design: {
        frame: design.frame,
        site: {
          name: design.siteName ?? "",
          url: origin,
          logoUrl: design.logoPath && origin ? `${origin}${design.logoPath}` : null,
        },
        override: (_pluginId, mail) => overrides.get(mail) ?? null,
      },
      linkUrl: (p, operation, token) =>
        mailLinkUrl(
          origin,
          design.linkKey,
          { slug: p.slug, operation, environment: "live" },
          token,
        ),
      mayMail: () => true,
      signal: AbortSignal.timeout(ADMIN_MAIL_SEND_BOUND_MS),
    };
  };

  const sender: DeclaredMailSender = {
    send: async (plugin, _invocation, args: DeclaredMailSend): Promise<DeclaredMailSendResult> => {
      const decl = plugin.definition.mails?.[args.mail] as PluginMailDecl | undefined;
      if (!decl) throw new Error(`plugin "${plugin.slug}" declares no mail "${args.mail}"`);
      const design = await run<LiveDesign>(deps, "mail_design.live", { pluginId: plugin.pluginId });
      const unsubscribe = plugin.definition.mailUnsubscribe;
      let unsubscribeUrl: string | null = null;
      if ("recipient" in decl.to && unsubscribe) {
        if (!args.unsubscribeRecipientId) {
          throw new Error(
            `ctx.email.send: mail "${args.mail}" goes to a list's recipients, so it carries their unsubscribe link: pass unsubscribeRecipientId (the recipient's row id)`,
          );
        }
        if (!design.origin) {
          throw new Error(
            "ctx.email.send: the site has no base URL, so the mail cannot carry a working unsubscribe link: set it (propose_set_site_seo), then retry",
          );
        }
        const token = await signMailUnsubscribeToken(
          plugin,
          hostInfra(),
          args.unsubscribeRecipientId,
        );
        unsubscribeUrl = `${design.origin}${mailLinkPath(plugin.slug, unsubscribe.operation)}?token=${token}`;
      }
      const plan = await planDeclaredMail(
        { name: args.mail, decl },
        { row: args.row ?? null, args: null, to: args.to ?? null, token: args.token ?? null },
        releasedMailContext(design.team),
      );
      return deliverPlannedMail(await sendDeps(design), mailPlugin(plugin), plan, {
        row: args.row ?? null,
        ...(args.values ? { slots: args.values } : {}),
        ...(unsubscribeUrl
          ? {
              unsubscribeUrl: async () => unsubscribeUrl,
              headers: async () => ({
                "List-Unsubscribe": `<${unsubscribeUrl}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              }),
            }
          : {}),
      });
    },
  };

  const hook = async (event: OperationSuccessEvent): Promise<void> => {
    const mails = event.plugin.definition.mails;
    if (!mails || NO_MAIL_ORIGINS.has(event.invocation.origin)) return;
    // A list's mails are sent by the plugin, once per recipient, never by the hook.
    const named = mailsOnOperation(mails, event.operation).filter(
      (m) => !("recipient" in m.decl.to),
    );
    if (named.length === 0) return;
    const design = await run<LiveDesign>(deps, "mail_design.live", {
      pluginId: event.plugin.pluginId,
    });
    const args =
      event.args !== null && typeof event.args === "object" && !Array.isArray(event.args)
        ? (event.args as Record<string, unknown>)
        : null;
    const ctx = releasedMailContext(design.team);
    const send = await sendDeps(design);
    for (const mail of named) {
      const plan = await planDeclaredMail(mail, { row: null, args, to: null, token: null }, ctx);
      await deliverPlannedMail(send, mailPlugin(event.plugin), plan, { row: null });
    }
  };

  return { sender, hook };
}
