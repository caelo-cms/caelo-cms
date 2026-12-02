// SPDX-License-Identifier: MPL-2.0

/**
 * The gateway's declared mails (epic #1893 part C, docs/dev/mail.md).
 *
 * A visitor's write triggers its mails here, inside the visitor's request:
 *
 *   - the visitor-write hook sends the mails declared `on` the insert or
 *     the operation that just succeeded (a team notice, a receipt);
 *   - `ctx.email.send({ mail, to, token })` sends a mail a core block names
 *     (a confirmation link).
 *
 * Each send reads what the admin published for this environment (settings,
 * the release's mail design, the plugin's overrides and team rows) and
 * this gateway's own key file, asks the ledger (caps, team flood budget),
 * renders with the one renderer and sends. All sends of one request share
 * a 5-second bound: a slow provider costs the visitor at most that, and a
 * send cut off is recorded as failed. A mail never changes the visitor's
 * answer: failures are in the ledger, which Settings → Email reads.
 *
 * The staging gateway mails only the site's team (the hashes the last Stage
 * froze); everything else is recorded as skipped.
 */

import {
  buildEmailTransport,
  type DeclaredMailContext,
  type DeclaredMailPlan,
  type DeclaredMailSender,
  deliverPlannedMail,
  type EmailTransport,
  type LoadedPlugin,
  lookupKey,
  lookupKeyString,
  type MailEnvironment,
  type MailPlugin,
  type MailSendDeps,
  mailLinkUrl,
  mailRecipientHash,
  mailsOnInsert,
  mailsOnOperation,
  type NamedMail,
  planDeclaredMail,
  type VisitorWriteEvent,
} from "@caelo-cms/plugin-host/gateway";
import type { DeclaredMailSendResult, PluginMailDecl } from "@caelo-cms/plugin-sdk";
import type { DatabaseAdapter } from "@caelo-cms/query-api";
import { type GatewayMailKey, readGatewayMailKey } from "./key.js";
import { gatewayMailLedger } from "./ledger.js";
import { type PublishedMail, readPublishedMail, stagingTeamHashes } from "./published.js";

/** How long all of one request's sends may take. */
export const GATEWAY_MAIL_SEND_BOUND_MS = 5000;

/** What the sender needs from its gateway. */
export interface GatewayMailSenderDeps {
  readonly adapter: DatabaseAdapter;
  readonly environment: MailEnvironment;
  /** The loaded plugin a visitor write belongs to. */
  readonly pluginOf: (slug: string) => LoadedPlugin | undefined;
  /** This gateway's key; tests pass their own. */
  readonly readKey?: typeof readGatewayMailKey;
  /** Builds the transport of a key; tests pass a fake one. */
  readonly transportFor?: (
    key: GatewayMailKey,
    from: string,
    smtp: PublishedMail["settings"]["smtp"],
  ) => EmailTransport;
  readonly boundMs?: number;
}

function realTransport(
  key: GatewayMailKey,
  from: string,
  smtp: PublishedMail["settings"]["smtp"],
): EmailTransport {
  if (key.transport === "resend") {
    const t = buildEmailTransport({
      transport: "resend",
      fromAddress: from,
      config: { apiKey: key.apiKey },
    });
    if (!t) throw new Error("the Resend transport could not be built");
    return t;
  }
  if (smtp === null) {
    return {
      send: async () => {
        throw new Error(
          "the stored key is an SMTP login but no SMTP server is set for this environment (Settings → Email)",
        );
      },
    };
  }
  const t = buildEmailTransport({
    transport: "smtp",
    fromAddress: from,
    config: { ...smtp, auth: { user: key.user, pass: key.pass } },
  });
  if (!t) throw new Error("the SMTP transport could not be built");
  return t;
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

/** Team addresses and row switches, as the release published them. */
export function publishedMailContext(published: PublishedMail): DeclaredMailContext {
  const keyOf = (target: unknown, row: Readonly<Record<string, unknown>> | null): string | null => {
    if (typeof target === "string") return "[]";
    const match = (target as { match: Record<string, string> }).match;
    if (row === null) return null;
    const key = lookupKey(match, row);
    return key === null ? null : lookupKeyString(key);
  };
  return {
    teamAddresses: async (mail: NamedMail, row) => {
      const to = mail.decl.to;
      if (!("team" in to)) return [];
      const key = keyOf(to.team, row);
      if (key === null) return [];
      return (
        (
          published.team.find((t) => t.kind === "team" && t.mail === mail.name && t.key === key) as
            | { addresses: string[] }
            | undefined
        )?.addresses ?? []
      );
    },
    rowSwitch: async (mail: NamedMail, row) => {
      const rv = mail.decl.rowValues;
      if (rv === undefined || typeof rv === "boolean") return rv === true;
      const key = keyOf(rv.switch, row);
      if (key === null) return false;
      const found = published.team.find(
        (t) => t.kind === "switch" && t.mail === mail.name && t.key === key,
      ) as { on: boolean } | undefined;
      return found?.on === true;
    },
  };
}

/** The gateway's declared-mail sender and its visitor-write hook. */
export function createGatewayMailSender(deps: GatewayMailSenderDeps): {
  readonly sender: DeclaredMailSender;
  readonly hook: (event: VisitorWriteEvent) => Promise<void>;
} {
  const readKey = deps.readKey ?? readGatewayMailKey;
  const transportFor = deps.transportFor ?? realTransport;
  const bound = deps.boundMs ?? GATEWAY_MAIL_SEND_BOUND_MS;

  /** Send planned mails of one plugin; one bound for all of them. */
  const deliver = async (
    plugin: LoadedPlugin,
    published: PublishedMail,
    planned: readonly {
      plan: DeclaredMailPlan;
      row: Readonly<Record<string, unknown>> | null;
      slots?: Readonly<Record<string, string>>;
    }[],
  ): Promise<DeclaredMailSendResult> => {
    const s = published.settings;
    let transport: EmailTransport | null = null;
    if (s.from !== null) {
      const key = await readKey();
      if (key.ok) transport = transportFor(key.key, s.from, s.smtp);
      else console.warn(`[api-gateway] mail: ${key.problem}`);
    }
    let mayMail: (address: string) => boolean = () => true;
    if (deps.environment === "staging") {
      const all = planned.flatMap((p) => p.plan.recipients.map((r) => r.address));
      const team = await stagingTeamHashes(deps.adapter, all.map(mailRecipientHash));
      mayMail = (address) => team.has(mailRecipientHash(address));
    }
    const siteUrl = s.siteUrl ?? "";
    const sendDeps: MailSendDeps = {
      environment: deps.environment,
      transport,
      ledger: gatewayMailLedger(deps.adapter, s.caps),
      design: {
        frame: published.frame,
        site: {
          name: published.siteName ?? "",
          url: siteUrl,
          logoUrl: published.logoPath && siteUrl ? `${siteUrl}${published.logoPath}` : null,
        },
        override: (_pluginId, mail) => published.overrides.get(mail) ?? null,
      },
      linkUrl: (p, operation, token) =>
        mailLinkUrl(
          siteUrl,
          s.linkKey,
          { slug: p.slug, operation, environment: deps.environment },
          token,
        ),
      mayMail,
      signal: AbortSignal.timeout(bound),
    };
    let sent = 0;
    const skipped: Record<string, number> = {};
    const target = mailPlugin(plugin);
    for (const p of planned) {
      const r = await deliverPlannedMail(sendDeps, target, p.plan, {
        row: p.row,
        ...(p.slots ? { slots: p.slots } : {}),
      });
      sent += r.sent;
      for (const [k, n] of Object.entries(r.skipped)) skipped[k] = (skipped[k] ?? 0) + n;
    }
    return { sent, skipped };
  };

  const sender: DeclaredMailSender = {
    send: async (plugin, _invocation, args) => {
      const decl = plugin.definition.mails?.[args.mail] as PluginMailDecl | undefined;
      if (!decl) throw new Error(`plugin "${plugin.slug}" declares no mail "${args.mail}"`);
      if ("recipient" in decl.to) {
        throw new Error(
          `ctx.email.send: mail "${args.mail}" goes to a list's recipients; the admin sends those (a batch or an admin operation), never a visitor's call`,
        );
      }
      const published = await readPublishedMail(deps.adapter, plugin.pluginId);
      const plan = await planDeclaredMail(
        { name: args.mail, decl },
        { row: args.row ?? null, args: null, to: args.to ?? null, token: args.token ?? null },
        publishedMailContext(published),
      );
      return deliver(plugin, published, [
        { plan, row: args.row ?? null, ...(args.values ? { slots: args.values } : {}) },
      ]);
    },
  };

  const hook = async (event: VisitorWriteEvent): Promise<void> => {
    const plugin = deps.pluginOf(event.pluginSlug);
    const mails = plugin?.definition.mails;
    if (!plugin || !mails) return;
    const row = event.inserted?.values ?? null;
    const named = [
      ...(event.inserted ? mailsOnInsert(mails, event.inserted.table, event.inserted.values) : []),
      ...mailsOnOperation(mails, event.operation),
    ].filter((m, i, all) => all.findIndex((o) => o.name === m.name) === i);
    if (named.length === 0) return;
    const published = await readPublishedMail(deps.adapter, plugin.pluginId);
    const ctx = publishedMailContext(published);
    const args =
      event.args !== null && typeof event.args === "object" && !Array.isArray(event.args)
        ? (event.args as Record<string, unknown>)
        : null;
    const planned = [];
    for (const mail of named) {
      planned.push({
        plan: await planDeclaredMail(mail, { row, args, to: null, token: null }, ctx),
        row,
      });
    }
    await deliver(plugin, published, planned);
  };

  return { sender, hook };
}
