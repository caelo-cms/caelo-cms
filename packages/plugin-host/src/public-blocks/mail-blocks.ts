// SPDX-License-Identifier: MPL-2.0

/**
 * Core building block `mail.unsubscribe` (#1432): the signed link of a mail
 * to a list's recipients (a campaign, `mailUnsubscribe`) sets the
 * recipient's unsubscribed column. The host checked the token's signature
 * before the block runs (`mail-link-token.ts`); the block only reads the
 * recipient out of it.
 *
 * The double opt-in that used to share this file is a block of manifest
 * format 2 now (`opt-in-tables.ts`), which reuses this one.
 */

import { mailUnsubscribeRecipient, PublicOperationError } from "@caelo-cms/plugin-sdk";
import type { PublicRunContext } from "../public-run-context.js";

function option(options: Readonly<Record<string, unknown>>, key: string): string {
  const v = options[key];
  if (typeof v !== "string" || v === "") throw new Error(`block option "${key}" is missing`);
  return v;
}

async function unsubscribe(
  ctx: PublicRunContext,
  args: unknown,
  options: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const table = option(options, "table");
  const column = option(options, "column");
  // The host already checked the signature (dispatch refuses the operation
  // without one), so a link stays good to press again and for a recipient
  // who is gone: both are unsubscribed.
  const recipientId = mailUnsubscribeRecipient(String((args as { token: string }).token));
  if (!recipientId) throw new PublicOperationError("unsubscribe: invalid token");
  // Compare-and-swap: of two concurrent POSTs only the first sets the date;
  // a gone recipient swaps nothing and is still a success.
  await ctx.query.compareAndSwap(
    table,
    recipientId,
    { [column]: null },
    { [column]: new Date().toISOString() },
  );
  return { unsubscribed: true };
}

/** The mail blocks. */
export const MAIL_BLOCKS = {
  "mail.unsubscribe": unsubscribe,
} as const;
