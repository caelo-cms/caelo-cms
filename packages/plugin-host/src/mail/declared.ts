// SPDX-License-Identifier: MPL-2.0

/**
 * Which declared mails a write triggers and who they go to (epic #1893
 * part C, docs/dev/mail.md). Pure: the gateway and the admin each look up
 * the data (team addresses, a form's switch) their own way and hand it in.
 *
 * - A visitor's insert into a table sends the table's `on: { insert }`
 *   mails whose `unless` does not match the row; a plugin operation sends
 *   its `on: { operation }` mails. The hooks send those.
 * - A mail with a `link` is never sent by a hook: its link carries a token
 *   only the trigger's code holds (it stored the token's hash), so the
 *   code sends it with `ctx.email.send({ mail, to, token })`. So is every
 *   `on: { send: true }` mail.
 */

import {
  type MailRecipientKind,
  mailLinkOperation,
  mailRecipientKind,
  type PluginMailDecl,
  type PluginMails,
} from "@caelo-cms/plugin-sdk";
import { mailLookupKeyString, type PublishedMailTeamRow } from "@caelo-cms/shared/mail-release";
import { deliverableAddress } from "./recipients.js";

/** A declared mail with its name. */
export interface NamedMail {
  readonly name: string;
  readonly decl: PluginMailDecl;
}

function sameScalar(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  return a === b || String(a) === String(b);
}

/**
 * The mails a hook sends for an insert into `table`: declared `on: {
 * insert: table }`, no link, and not every `unless` column equal to the
 * row's value.
 */
export function mailsOnInsert(
  mails: PluginMails | undefined,
  table: string,
  row: Readonly<Record<string, unknown>>,
): NamedMail[] {
  const out: NamedMail[] = [];
  for (const [name, decl] of Object.entries(mails ?? {})) {
    if (!("insert" in decl.on) || decl.on.insert !== table || decl.link !== undefined) continue;
    const unless = decl.on.unless;
    if (unless && Object.entries(unless).every(([column, value]) => sameScalar(row[column], value)))
      continue;
    out.push({ name, decl });
  }
  return out;
}

/**
 * Whether a public operation runs a core block (visitor login, double
 * opt-in). A block sends the mails its contract names itself, with their
 * tokens and only when they apply (a sign-up mails "you already have an
 * account" only for a known address), so the hook sends none for it.
 */
export function operationRunsBlock(
  publicOperations:
    | ReadonlyArray<{ readonly name: string; readonly run?: { readonly action: string } }>
    | undefined,
  operation: string,
): boolean {
  return (publicOperations ?? []).some((o) => o.name === operation && o.run?.action === "block");
}

/** The mails a hook sends after a successful call of `operation` (no link). */
export function mailsOnOperation(mails: PluginMails | undefined, operation: string): NamedMail[] {
  return Object.entries(mails ?? {})
    .filter(([, d]) => "operation" in d.on && d.on.operation === operation && d.link === undefined)
    .map(([name, decl]) => ({ name, decl }));
}

/** `<column>` or `<fields column>.<key>` of a row (a `fields` value is an object of answers). */
export function rowFieldValue(row: Readonly<Record<string, unknown>>, field: string): unknown {
  const dot = field.indexOf(".");
  if (dot === -1) return row[field];
  const inner = row[field.slice(0, dot)];
  if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return undefined;
  return (inner as Record<string, unknown>)[field.slice(dot + 1)];
}

/**
 * The key a table lookup (`{ table, match, column }`) finds its row by:
 * each lookup column with the triggering row's value. Null when the row
 * has no value for one of them.
 */
export function lookupKey(
  match: Readonly<Record<string, string>>,
  row: Readonly<Record<string, unknown>>,
): Record<string, string> | null {
  const key: Record<string, string> = {};
  for (const [lookupColumn, rowColumn] of Object.entries(match)) {
    const v = row[rowColumn];
    if (v === null || v === undefined || typeof v === "object") return null;
    key[lookupColumn] = String(v);
  }
  return key;
}

/** A lookup key as one stable string (sorted columns), as published rows carry it. */
export const lookupKeyString = mailLookupKeyString;

/**
 * The Reply-To of a team mail (#1848): the row's address when the field
 * holds exactly one deliverable address, else none (a list or a broken
 * value would let a visitor aim the team's reply at several people).
 */
export function replyToAddress(
  decl: PluginMailDecl,
  row: Readonly<Record<string, unknown>> | null,
): string | null {
  if (!decl.replyTo || row === null || !("team" in decl.to)) return null;
  return deliverableAddress(rowFieldValue(row, decl.replyTo.field));
}

/**
 * The address a `field` or `request` mail goes to: the row's field, or the
 * request's input. Null when there is none (the mail is skipped, recorded
 * as `no-recipient`).
 */
export function visitorAddress(
  decl: PluginMailDecl,
  row: Readonly<Record<string, unknown>> | null,
  args: Readonly<Record<string, unknown>> | null,
): string | null {
  if ("field" in decl.to)
    return row === null ? null : deliverableAddress(rowFieldValue(row, decl.to.field));
  if ("request" in decl.to) return args === null ? null : deliverableAddress(args[decl.to.request]);
  return null;
}

/** One recipient of one mail. */
export interface ResolvedRecipient {
  readonly address: string;
  readonly kind: MailRecipientKind;
}

/** What the caller resolved for one mail: its recipients, and whether a team mail shows the row. */
export interface DeclaredMailPlan {
  readonly mail: NamedMail;
  readonly kind: MailRecipientKind;
  readonly recipients: readonly ResolvedRecipient[];
  readonly showRow: boolean;
  readonly replyTo: string | null;
  /** The token the link carries; null for a mail without a link. */
  readonly token: string | null;
}

/** The data a plan needs that only the caller can look up. */
export interface DeclaredMailContext {
  /** Addresses of a team recipient (a config leaf, or a looked-up row's address column). */
  readonly teamAddresses: (
    mail: NamedMail,
    row: Readonly<Record<string, unknown>> | null,
  ) => Promise<readonly string[]>;
  /** A `rowValues: { switch }` mail: the switch of the row's definition (false when none is found). */
  readonly rowSwitch: (mail: NamedMail, row: Readonly<Record<string, unknown>>) => Promise<boolean>;
}

/**
 * Who `mail` goes to for this write. A `recipient` mail goes to `to`; a
 * team mail to its addresses (deduplicated, at most 10); a `field` or
 * `request` mail to the one address the visitor gave.
 */
export async function planDeclaredMail(
  mail: NamedMail,
  input: {
    readonly row: Readonly<Record<string, unknown>> | null;
    readonly args: Readonly<Record<string, unknown>> | null;
    readonly to: string | null;
    readonly token: string | null;
  },
  ctx: DeclaredMailContext,
): Promise<DeclaredMailPlan> {
  const kind = mailRecipientKind(mail.decl);
  let addresses: string[] = [];
  if (kind === "team") {
    const seen = new Set<string>();
    // A table lookup matches the inserted row, or an operation's input.
    for (const a of await ctx.teamAddresses(mail, input.row ?? input.args)) {
      const d = deliverableAddress(a);
      if (d && !seen.has(d)) seen.add(d);
    }
    addresses = [...seen].slice(0, 10);
  } else if (kind === "recipient") {
    const d = deliverableAddress(input.to);
    if (d) addresses = [d];
  } else {
    const d =
      input.to !== null
        ? deliverableAddress(input.to)
        : visitorAddress(mail.decl, input.row, input.args);
    if (d) addresses = [d];
  }
  const rv = mail.decl.rowValues;
  const showRow =
    kind === "team" && input.row !== null && rv !== undefined && rv !== false
      ? rv === true
        ? true
        : await ctx.rowSwitch(mail, input.row)
      : false;
  return {
    mail,
    kind,
    recipients: addresses.map((address) => ({ address, kind })),
    showRow,
    replyTo: replyToAddress(mail.decl, input.row),
    token: mailLinkOperation(mail.decl) === null ? null : input.token,
  };
}

/**
 * The plan context of a release's team rows (shared mail-release.ts): the
 * addresses of a team mail and the switch of a row-values mail, looked up
 * by the row's lookup key (`"[]"` for a configuration leaf). The gateway
 * reads the rows from its public database, the admin from the live
 * release; both plan the same way.
 */
export function releasedMailContext(team: readonly PublishedMailTeamRow[]): DeclaredMailContext {
  const keyOf = (target: unknown, row: Readonly<Record<string, unknown>> | null): string | null => {
    if (typeof target === "string") return "[]";
    if (row === null || target === null || typeof target !== "object") return null;
    const key = lookupKey((target as { match: Record<string, string> }).match, row);
    return key === null ? null : lookupKeyString(key);
  };
  return {
    teamAddresses: async (mail, row) => {
      const to = mail.decl.to;
      if (!("team" in to)) return [];
      const key = keyOf(to.team, row);
      if (key === null) return [];
      const found = team.find((t) => t.kind === "team" && t.mail === mail.name && t.key === key);
      return found?.kind === "team" ? found.addresses : [];
    },
    rowSwitch: async (mail, row) => {
      const rv = mail.decl.rowValues;
      if (rv === undefined || typeof rv === "boolean") return rv === true;
      const key = keyOf(rv.switch, row);
      if (key === null) return false;
      const found = team.find((t) => t.kind === "switch" && t.mail === mail.name && t.key === key);
      return found?.kind === "switch" && found.on;
    },
  };
}
