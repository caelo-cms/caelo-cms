// SPDX-License-Identifier: MPL-2.0

/**
 * Core building blocks for visitors' mail addresses, manifest format 2
 * (docs/plugin-tables.md). The table is a both table of the plugin
 * (`PUBLIC_BLOCK_TABLE_CONTRACTS`): the address goes to the admin with the
 * next collect; outside stay the address hash, the hash of the open
 * confirmation token, its expiry and `confirmed_at`.
 *
 *   double-opt-in.subscribe   store the address unconfirmed with a new
 *                             confirmation token and name the plugin's
 *                             confirmation mail; one answer for every address
 *   double-opt-in.confirm     redeem the token before it expires
 *   mail.unsubscribe          the signed unsubscribe link (`mail-blocks.ts`)
 *
 * The token is stored only as its hash, so a repeated sign-up issues a new
 * one: the earlier link stops working.
 */

import { normaliseVisitorEmail, PublicOperationError, sha256HexOf } from "@caelo-cms/plugin-sdk";
import { MAIL_BLOCKS } from "./mail-blocks.js";
import { isDeliverableEmail, makeToken } from "./visitor-auth-core.js";
import type { TablesBlockFn } from "./visitor-auth-tables.js";

/** The honeypot field the component kit's forms send (`HONEYPOT_FIELD_NAME`). */
const HONEYPOT_FIELD = "hp_address";

/** `subscribe`'s one answer for every address. */
const SUBSCRIBE_ANSWER = Object.freeze({ awaitingConfirm: true as const });

interface OptInRow {
  readonly id: string;
  readonly confirmed_at: string | null;
  readonly confirm_expires_at: string | null;
}

function option(options: Readonly<Record<string, unknown>>, key: string): string {
  const v = options[key];
  if (typeof v !== "string" || v === "") throw new Error(`block option "${key}" is missing`);
  return v;
}

const subscribe: TablesBlockFn = async (ctx, args, options, mails) => {
  const table = option(options, "table");
  const mail = option(options, "mail");
  const ttlMs = Number(options.hours) * 60 * 60 * 1000;
  // A filled honeypot gets the same answer as a real sign-up: nothing is
  // stored or mailed, and the bot learns nothing.
  const hp = (args as Record<string, unknown> | null)?.[HONEYPOT_FIELD];
  if (typeof hp === "string" && hp.trim() !== "") return SUBSCRIBE_ANSWER;
  const email = normaliseVisitorEmail(String((args as { email: string }).email));
  if (!isDeliverableEmail(email)) throw new PublicOperationError("subscribe: invalid email");
  const emailHash = await sha256HexOf(email);
  const find = async () =>
    (await ctx.query.list<typeof table, OptInRow>(table, { email_hash: emailHash, limit: 1 }))[0];
  let existing = await find();
  if (existing?.confirmed_at) return SUBSCRIBE_ANSWER;
  const token = makeToken();
  const pending = {
    confirm_token_hash: await sha256HexOf(token),
    confirm_expires_at: new Date(Date.now() + ttlMs).toISOString(),
  };
  if (!existing) {
    try {
      await ctx.query.insert(table, { email, email_hash: emailHash, ...pending });
      mails.push({ mail, to: email, token });
      return SUBSCRIBE_ANSWER;
    } catch (e) {
      // The unique outside index on email_hash: a concurrent sign-up of
      // the same address stored it first.
      existing = await find();
      if (!existing) throw e;
      if (existing.confirmed_at) return SUBSCRIBE_ANSWER;
    }
  }
  await ctx.query.update(table, existing.id, pending);
  mails.push({ mail, to: email, token });
  return SUBSCRIBE_ANSWER;
};

const confirm: TablesBlockFn = async (ctx, args, options) => {
  const table = option(options, "table");
  const tokenHash = await sha256HexOf(String((args as { token: string }).token));
  const matches = await ctx.query.list<typeof table, OptInRow>(table, {
    confirm_token_hash: tokenHash,
    limit: 1,
  });
  const row = matches[0];
  if (!row) throw new PublicOperationError("confirm: invalid token");
  if (!row.confirm_expires_at || new Date(row.confirm_expires_at) < new Date()) {
    throw new PublicOperationError("confirm: the link has expired");
  }
  // Pressing the link twice confirms once; the second press is a success too.
  await ctx.query.compareAndSwap(
    table,
    row.id,
    { confirmed_at: null },
    { confirmed_at: new Date().toISOString() },
  );
  return { confirmed: true };
};

/** The mail blocks of manifest format 2. */
export const OPT_IN_TABLE_BLOCKS: Readonly<Record<string, TablesBlockFn>> = {
  "double-opt-in.subscribe": subscribe,
  "double-opt-in.confirm": confirm,
  "mail.unsubscribe": (ctx, args, options) => MAIL_BLOCKS["mail.unsubscribe"](ctx, args, options),
};
