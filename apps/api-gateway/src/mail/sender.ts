// SPDX-License-Identifier: MPL-2.0

/**
 * The gateway's declared mails (epic #1893 part C, docs/dev/mail.md).
 *
 * A visitor's write triggers its mails here, inside the visitor's request,
 * through one visitor-write hook:
 *
 *   - the mails declared `on` the insert or the operation that just
 *     succeeded (a team notice, a receipt);
 *   - the mails a core block named (`event.blockMails`: a sign-up's
 *     confirmation, a password reset, a double opt-in), each with the
 *     address and the token its link carries. The block decided whether a
 *     mail goes out; it never sends one itself.
 *
 * No plugin code runs on the gateway (#1340), so nothing here answers
 * `ctx.email.send`: the hook is the gateway's only way to mail.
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
 *
 * Whether a block names a mail depends on the address (a reset only for a
 * known one, a double opt-in only for one not yet confirmed), and a send
 * inside the request takes the provider's round trip. So the hook holds
 * the answer of an operation whose block may name a mail for a floor
 * ({@link BLOCK_MAIL_ANSWER_FLOOR_MS}), mail or not: the response time does
 * not tell who has an account or a subscription (#763 M5, the blocks' own
 * 300 ms floor covers only their database work).
 */

import {
  buildEmailTransport,
  type DeclaredMailPlan,
  deliverPlannedMail,
  type EmailTransport,
  type LoadedPlugin,
  type MailEnvironment,
  type MailPlugin,
  type MailSendDeps,
  mailLinkUrl,
  mailRecipientHash,
  mailsOnInsert,
  mailsOnOperation,
  planBlockMail,
  planDeclaredMail,
  releasedMailContext,
  type VisitorWriteEvent,
} from "@caelo-cms/plugin-host/gateway";
import { MANIFEST_FORMAT, PUBLIC_BLOCK_TABLE_CONTRACTS } from "@caelo-cms/plugin-sdk";
import type { DatabaseAdapter } from "@caelo-cms/query-api";
import { type GatewayMailKey, readGatewayMailKey } from "./key.js";
import { gatewayMailLedger } from "./ledger.js";
import { type PublishedMail, readPublishedMail, stagingTeamHashes } from "./published.js";

/** How long all of one request's sends may take. */
export const GATEWAY_MAIL_SEND_BOUND_MS = 5000;

/**
 * The least time the hook takes for an operation whose core block may name
 * a mail, whether it named one or not. Above a provider's usual send (an
 * API call or an SMTP session); a send slower than this still shows, and
 * the 5-second bound caps it.
 */
export const BLOCK_MAIL_ANSWER_FLOOR_MS = 2000;

/** What the mail hook needs from its gateway. */
export interface GatewayMailHookDeps {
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
  /** {@link BLOCK_MAIL_ANSWER_FLOOR_MS}; tests pass a shorter one. */
  readonly blockFloorMs?: number;
}

/** Whether `operation` of a format-2 plugin runs a core block that may name a mail. */
function blockMayMail(plugin: LoadedPlugin, operation: string): boolean {
  const d = plugin.definition;
  if (d.manifestFormat !== MANIFEST_FORMAT) return false;
  const run = d.publicOperations?.find((o) => o.name === operation)?.run;
  if (run?.action !== "block") return false;
  return (PUBLIC_BLOCK_TABLE_CONTRACTS[run.block]?.mails.length ?? 0) > 0;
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

/** One mail to send, with the row it is about (null for a block's mail or an operation's). */
interface PlannedMail {
  readonly plan: DeclaredMailPlan;
  readonly row: Readonly<Record<string, unknown>> | null;
}

/** The gateway's visitor-write hook that sends a write's declared mails. */
export function createGatewayMailHook(
  deps: GatewayMailHookDeps,
): (event: VisitorWriteEvent) => Promise<void> {
  const readKey = deps.readKey ?? readGatewayMailKey;
  const transportFor = deps.transportFor ?? realTransport;
  const bound = deps.boundMs ?? GATEWAY_MAIL_SEND_BOUND_MS;
  const blockFloor = deps.blockFloorMs ?? BLOCK_MAIL_ANSWER_FLOOR_MS;

  /** Send planned mails of one plugin; one bound for all of them. */
  const deliver = async (
    plugin: LoadedPlugin,
    published: PublishedMail,
    planned: readonly PlannedMail[],
  ): Promise<void> => {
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
    const target = mailPlugin(plugin);
    // Each outcome is in the ledger; the visitor's answer never depends on it.
    for (const p of planned) await deliverPlannedMail(sendDeps, target, p.plan, { row: p.row });
  };

  /** Send what one visitor write triggers. */
  const sendFor = async (plugin: LoadedPlugin, event: VisitorWriteEvent): Promise<void> => {
    const mails = plugin.definition.mails;
    const row = event.inserted?.values ?? null;
    const named = [
      ...(event.inserted ? mailsOnInsert(mails, event.inserted.table, event.inserted.values) : []),
      ...mailsOnOperation(mails, event.operation),
    ].filter((m, i, all) => all.findIndex((o) => o.name === m.name) === i);
    // Planned before anything is read or sent: a named mail the plugin
    // does not declare as a block's throws here, and nothing of the write leaves.
    const fromBlock = event.blockMails.map((m) => planBlockMail(mails, m));
    if (named.length === 0 && fromBlock.length === 0) return;
    const published = await readPublishedMail(deps.adapter, plugin.pluginId);
    const ctx = releasedMailContext(published.team);
    const args =
      event.args !== null && typeof event.args === "object" && !Array.isArray(event.args)
        ? (event.args as Record<string, unknown>)
        : null;
    const planned: PlannedMail[] = [];
    for (const mail of named) {
      planned.push({
        plan: await planDeclaredMail(mail, { row, args, to: null, token: null }, ctx),
        row,
      });
    }
    for (const plan of fromBlock) planned.push({ plan, row: null });
    await deliver(plugin, published, planned);
  };

  return async (event: VisitorWriteEvent): Promise<void> => {
    const plugin = deps.pluginOf(event.pluginSlug);
    if (!plugin)
      throw new Error(
        `mail: plugin "${event.pluginSlug}" ran ${event.operation} but is not loaded on this gateway`,
      );
    const floorAt = blockMayMail(plugin, event.operation) ? Date.now() + blockFloor : null;
    try {
      await sendFor(plugin, event);
    } finally {
      const wait = floorAt === null ? 0 : floorAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  };
}
