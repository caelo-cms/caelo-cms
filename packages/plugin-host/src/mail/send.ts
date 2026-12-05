// SPDX-License-Identifier: MPL-2.0

/**
 * Sending one declared mail (epic #1893 part C, docs/dev/mail.md): the
 * steps the gateway and the admin share. Each side brings its own ledger
 * (the gateway's `gateway_mail_deliveries`, the admin's
 * `public_mail_deliveries`), its transport and its view of the site's mail
 * design; this file renders, asks the ledger, sends and records.
 *
 * - One render per mail (per recipient for a `recipient` mail, whose
 *   unsubscribe link is its own). A mail that cannot render is recorded as
 *   failed with the problems, and nothing is sent.
 * - A team mail is one message to all its addresses, counted once against
 *   the team budget. Past the budget the ledger holds it, and the first
 *   held message after an hour without a summary sends one summary mail
 *   to the same addresses instead (#1848: a flood never spends the quota
 *   that confirmations and resets need).
 * - A mail to a visitor's address counts against that address's daily cap.
 * - Every send gets the caller's abort signal: the gateway cuts its sends
 *   off at its bound, and a send cut off is recorded as failed.
 * - Without a transport (no key stored), every mail is recorded as
 *   `not-set-up`, so the screen can say mails are being missed.
 */

import type {
  DeclaredMailSendResult,
  MailTemplate,
  PluginMailDecl,
  PluginTables,
} from "@caelo-cms/plugin-sdk";
import type { EmailTransport } from "../dispatch.js";
import type { DeclaredMailPlan } from "./declared.js";
import type { MailEnvironment } from "./link.js";
import { mailRecipientHash } from "./recipients.js";
import { type MailRenderResult, renderMail } from "./render.js";

/** Who a ledger row is for. `summary` is the team's flood summary. */
export type MailLedgerKind = "team" | "field" | "request" | "recipient" | "test" | "summary";

/** One mail as the ledger sees it. */
export interface MailLedgerEntry {
  readonly pluginId: string;
  readonly mail: string;
  readonly kind: MailLedgerKind;
  /** SHA-256 of the address; null for a team message (it has several). */
  readonly recipientHash: string | null;
}

/** What the ledger decided about a mail. */
export type MailReservation =
  | { readonly ok: true; readonly id: string }
  | {
      readonly ok: false;
      /**
       * `recipient-cap`, `site-cap`, `held` (a team message past the
       * budget), or on the admin `plugin-cap` / `plugin-no-cap` (the
       * plugin's own daily cap, #1735).
       */
      readonly reason: "recipient-cap" | "site-cap" | "held" | "plugin-cap" | "plugin-no-cap";
      /** What the sender is told, with the next step. */
      readonly message?: string;
      /** For `held`: the held messages a summary sent now stands for; null when no summary is due. */
      readonly summaryDue?: { readonly id: string; readonly held: number } | null;
    };

/** The ledger of one side. Every method runs in its own short transaction. */
export interface MailLedger {
  reserve(entry: MailLedgerEntry): Promise<MailReservation>;
  finish(
    id: string,
    outcome: "sent" | "failed",
    detail: { readonly messageId?: string; readonly error?: string },
  ): Promise<void>;
  /** A mail that never reached the caps: not set up, no recipient, or unrenderable. */
  record(entry: MailLedgerEntry, outcome: "not-set-up" | "failed", error: string): Promise<void>;
}

/** The site's mail design as this side publishes it. */
export interface MailDesign {
  readonly frame: string | null;
  readonly site: { readonly name: string; readonly url: string; readonly logoUrl: string | null };
  /** The site's template of a mail; null: the plugin's default. */
  readonly override: (pluginId: string, mail: string) => MailTemplate | null;
}

/** A plugin as the sender needs it. */
export interface MailPlugin {
  readonly id: string;
  readonly slug: string;
  readonly tables?: PluginTables;
  readonly mailUnsubscribe?: { readonly operation: string };
}

/** Everything one side brings. */
export interface MailSendDeps {
  readonly environment: MailEnvironment;
  /** Null: no key is stored, nothing can be sent. */
  readonly transport: EmailTransport | null;
  readonly ledger: MailLedger;
  readonly design: MailDesign;
  /** The signed link of a token for an operation; throws when the key is missing. */
  readonly linkUrl: (plugin: MailPlugin, operation: string, token: string) => string;
  /** A recipient this side may mail (staging: team addresses only). */
  readonly mayMail: (address: string) => boolean;
  readonly signal?: AbortSignal;
  /** Mark a test mail ([Test] in the subject). */
  readonly test?: boolean;
}

/** What else one send needs. */
export interface MailSendExtras {
  readonly row: Readonly<Record<string, unknown>> | null;
  readonly slots?: Readonly<Record<string, string>>;
  /** A `recipient` mail of a plugin with `mailUnsubscribe`: the recipient's signed link. */
  readonly unsubscribeUrl?: (address: string) => Promise<string | null>;
  /** Extra headers of each mail (List-Unsubscribe). */
  readonly headers?: (address: string) => Promise<Readonly<Record<string, string>> | undefined>;
}

function bump(out: Record<string, number>, reason: string, by = 1): void {
  out[reason] = (out[reason] ?? 0) + by;
}

function oneLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 500);
}

/**
 * The template a mail sends: the site's override, else the plugin's
 * declared default.
 */
export function effectiveTemplate(
  design: MailDesign,
  pluginId: string,
  mail: string,
  decl: PluginMailDecl,
): MailTemplate {
  return design.override(pluginId, mail) ?? decl.template;
}

/** Render a planned mail for one recipient. */
export function renderPlanned(
  deps: Pick<MailSendDeps, "design" | "environment" | "linkUrl" | "test">,
  plugin: MailPlugin,
  plan: DeclaredMailPlan,
  extras: {
    readonly row: Readonly<Record<string, unknown>> | null;
    readonly slots?: Readonly<Record<string, string>>;
    readonly unsubscribeUrl: string | null;
  },
): MailRenderResult {
  const decl = plan.mail.decl;
  let link: string | null = null;
  if (plan.token !== null && decl.link !== undefined) {
    const operation = typeof decl.link === "string" ? decl.link : decl.link.operation;
    link = deps.linkUrl(plugin, operation, plan.token);
  }
  return renderMail({
    frame: deps.design.frame,
    template: effectiveTemplate(deps.design, plugin.id, plan.mail.name, decl),
    mail: decl,
    plugin,
    values: {
      site: deps.design.site,
      link,
      unsubscribeUrl: extras.unsubscribeUrl,
      row: extras.row,
      showRow: plan.showRow,
      slots: extras.slots ?? {},
    },
    environment: deps.environment,
    ...(deps.test ? { test: true } : {}),
  });
}

/** The core's summary mail of a team flood (#1848), in the site's frame. */
function summaryMail(deps: MailSendDeps, plan: DeclaredMailPlan, held: number): MailRenderResult {
  const decl: PluginMailDecl = {
    description: "Summary of team mails held back past the hourly budget.",
    on: { send: true },
    to: { team: "summary" },
    template: {
      subject: "More messages than the hourly mail limit on {{site.name}}",
      text: [
        `More visitor messages arrived than the hourly limit of team mails allows. At least ${held} of them were not mailed one by one ("${plan.mail.decl.description}").`,
        "Every message is kept: read them all in Caelo.",
      ],
    },
  };
  return renderMail({
    frame: deps.design.frame,
    template: decl.template,
    mail: decl,
    plugin: {},
    values: {
      site: deps.design.site,
      link: null,
      unsubscribeUrl: null,
      row: null,
      showRow: false,
      slots: {},
    },
    environment: deps.environment,
  });
}

async function sendOne(
  deps: MailSendDeps,
  to: string,
  rendered: Extract<MailRenderResult, { ok: true }>,
  replyTo: string | null,
  headers: Readonly<Record<string, string>> | undefined,
): Promise<{ messageId: string }> {
  if (!deps.transport) throw new Error("no mail key is stored for this environment");
  if (deps.signal?.aborted) throw new Error("the send was cut off at the request's time limit");
  return deps.transport.send({
    to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    ...(replyTo ? { replyTo } : {}),
    ...(headers ? { headers } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
}

/**
 * Send one planned mail to its recipients within this side's caps, and
 * record every outcome. Never throws for a send that fails: a visitor's
 * answer and an operation's result do not depend on a mail (the ledger and
 * the screen show it). Throws only when the ledger itself cannot record.
 */
export async function deliverPlannedMail(
  deps: MailSendDeps,
  plugin: MailPlugin,
  plan: DeclaredMailPlan,
  extras: MailSendExtras,
): Promise<DeclaredMailSendResult> {
  const skipped: Record<string, number> = {};
  const noted = new Set<string>();
  const note = (text: string | undefined) => {
    if (text) noted.add(text);
  };
  let sent = 0;
  const kind: MailLedgerKind = deps.test ? "test" : plan.kind;
  const done = (): DeclaredMailSendResult =>
    noted.size > 0 ? { sent, skipped, notes: [...noted] } : { sent, skipped };
  const entry = (recipientHash: string | null): MailLedgerEntry => ({
    pluginId: plugin.id,
    mail: plan.mail.name,
    kind,
    recipientHash,
  });
  const allowed = plan.recipients.filter((r) => deps.mayMail(r.address));
  if (allowed.length < plan.recipients.length)
    bump(skipped, "staging-not-team", plan.recipients.length - allowed.length);
  if (allowed.length === 0) {
    if (plan.recipients.length === 0) {
      bump(skipped, "no-recipient");
    }
    return done();
  }
  if (!deps.transport) {
    await deps.ledger.record(
      entry(plan.kind === "team" ? null : mailRecipientHash(allowed[0]?.address ?? "")),
      "not-set-up",
      "no mail key is stored for this environment (Settings → Email)",
    );
    bump(skipped, "not-set-up", allowed.length);
    note(
      "no mail transport or key is set up for this environment: nothing was sent (Settings → Email)",
    );
    return done();
  }

  if (plan.kind === "team" && !deps.test) {
    const rendered = renderPlanned(deps, plugin, plan, {
      row: extras.row,
      slots: extras.slots,
      unsubscribeUrl: null,
    });
    if (!rendered.ok) {
      await deps.ledger.record(entry(null), "failed", `render: ${rendered.problems.join("; ")}`);
      bump(skipped, "render", allowed.length);
      note(`the mail does not render: ${rendered.problems.join("; ")}`);
      return done();
    }
    const r = await deps.ledger.reserve(entry(null));
    let mail = rendered;
    let id: string;
    if (r.ok) {
      id = r.id;
    } else if (r.reason === "held" && r.summaryDue) {
      const summary = summaryMail(deps, plan, r.summaryDue.held);
      if (!summary.ok) throw new Error(`mail summary: ${summary.problems.join("; ")}`);
      mail = summary;
      id = r.summaryDue.id;
    } else {
      bump(skipped, r.reason, allowed.length);
      note(r.message);
      return done();
    }
    const errors: string[] = [];
    let messageId: string | undefined;
    for (const { address } of allowed) {
      try {
        messageId = (await sendOne(deps, address, mail, plan.replyTo, undefined)).messageId;
        sent += 1;
      } catch (e) {
        errors.push(oneLine(e));
        bump(skipped, "failed");
      }
    }
    await deps.ledger.finish(id, errors.length === 0 ? "sent" : "failed", {
      ...(messageId ? { messageId } : {}),
      ...(errors.length > 0
        ? { error: `${errors.length} of ${allowed.length} addresses failed: ${errors[0]}` }
        : {}),
    });
    return done();
  }

  for (const { address } of allowed) {
    const unsubscribeUrl = extras.unsubscribeUrl ? await extras.unsubscribeUrl(address) : null;
    const rendered = renderPlanned(deps, plugin, plan, {
      row: extras.row,
      slots: extras.slots,
      unsubscribeUrl,
    });
    const hash = mailRecipientHash(address);
    if (!rendered.ok) {
      await deps.ledger.record(entry(hash), "failed", `render: ${rendered.problems.join("; ")}`);
      bump(skipped, "render");
      note(`the mail does not render: ${rendered.problems.join("; ")}`);
      continue;
    }
    const r = await deps.ledger.reserve(entry(hash));
    if (!r.ok) {
      bump(skipped, r.reason);
      note(r.message);
      continue;
    }
    try {
      const { messageId } = await sendOne(
        deps,
        address,
        rendered,
        plan.kind === "team" ? plan.replyTo : null,
        extras.headers ? await extras.headers(address) : undefined,
      );
      await deps.ledger.finish(r.id, "sent", { messageId });
      sent += 1;
    } catch (e) {
      await deps.ledger.finish(r.id, "failed", { error: oneLine(e) });
      bump(skipped, "failed");
    }
  }
  return done();
}
