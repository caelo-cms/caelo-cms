// SPDX-License-Identifier: MPL-2.0

/**
 * Who gets a mail for each new message of a form (`form_notifications`,
 * `tables.ts`; the mail is `mails.ts`).
 *
 * Sending visitors' messages to an address is the Owner's decision: a
 * wrong address hands visitor data to a stranger, and a mail cannot be
 * called back. So a write comes only from a call the Owner approved in
 * the chat (`set_form_notifications`, approval-gated) or from the Owner's
 * own panel; every other origin is refused here. The table has no draft:
 * an approved change is stored at once, and the release freezes it for
 * the gateway, so mails go to the new addresses from the next Publish live
 * (the staging site from the next Stage).
 */

import type { PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { z } from "@caelo-cms/plugin-sdk";
import { FORM_SLUG_RE, MAX_SLUG_LENGTH } from "./contract.js";
import { storageOf } from "./inbox.js";
import { MAX_NOTIFY_ADDRESSES } from "./tables.js";

const TABLE = "form_notifications";
/** Most forms one call sets. */
export const MAX_NOTIFY_ITEMS = 50;
/** Most rows the list answers (one per form). */
const MAX_ROWS = 500;

/** The origins that carry the Owner's decision. */
const OWNER_ORIGINS = new Set(["approved", "owner-panel"]);

const formSlug = z.string().min(1).max(MAX_SLUG_LENGTH).regex(FORM_SLUG_RE, "a form slug");
const address = z.string().trim().toLowerCase().email().max(254);

const setArgs = z
  .object({
    items: z
      .array(
        z
          .object({
            formSlug,
            addresses: z.array(address).max(MAX_NOTIFY_ADDRESSES),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_NOTIFY_ITEMS),
  })
  .strict();

/** The Owner's panel form: one form, its addresses as typed (comma or line separated). */
const panelArgs = z.object({ formSlug, addresses: z.string().max(2000) }).strict();

const clearArgs = z.object({ formSlug }).strict();

interface NotificationRow {
  readonly id: string;
  readonly form_slug: string;
  readonly addresses: readonly string[];
}

interface FormSlugRow {
  readonly slug: string;
}

function assertOwnerDecision(ctx: PluginContextTier1, op: string): void {
  if (OWNER_ORIGINS.has(ctx.invocation.origin)) return;
  throw new Error(
    `${op}: who receives visitors' messages is the Owner's decision. Call the set_form_notifications tool, which asks the Owner to approve it, or let the Owner set it in Form submissions → Mail notifications. Nothing was changed.`,
  );
}

/** Store each form's addresses; an empty list stops its mails. */
async function store(
  ctx: PluginContextTier1,
  op: string,
  items: readonly { readonly formSlug: string; readonly addresses: readonly string[] }[],
) {
  assertOwnerDecision(ctx, op);
  const q = storageOf(ctx, op);
  const slugs = [...new Set(items.map((i) => i.formSlug))];
  if (slugs.length !== items.length) {
    throw new Error(`${op}: name each form once per call. Nothing was changed.`);
  }
  const registered = new Set(
    (await q.readByKeys<"forms", FormSlugRow>("forms", "slug", slugs)).map((r) => r.slug),
  );
  const existing = await q.readByKeys<typeof TABLE, NotificationRow>(TABLE, "form_slug", slugs);
  const byForm = new Map(existing.map((r) => [r.form_slug, r]));
  const out = [];
  for (const item of items) {
    const addresses = [...new Set(item.addresses)];
    const row = byForm.get(item.formSlug);
    if (addresses.length === 0) {
      if (row) await q.delete(TABLE, row.id);
    } else {
      await q.upsert(TABLE, { form_slug: item.formSlug }, { addresses });
    }
    out.push({
      formSlug: item.formSlug,
      addresses,
      // A form saved in a chat but not staged yet is not here: its mails
      // start once it is published like the form.
      formRegistered: registered.has(item.formSlug),
    });
  }
  return {
    set: out,
    note: "Mails go to these addresses from the next Publish live (the staging site from the next Stage). An empty list stops a form's mails.",
  };
}

/** `set_form_notifications`: the approval-gated AI tool. */
export async function setFormNotifications(ctx: PluginContextTier1, args: unknown) {
  const input = setArgs.parse(args);
  return store(ctx, "set_form_notifications", input.items);
}

/** `set_form_notifications_panel`: the Owner's panel form (one form, typed addresses). */
export async function setFormNotificationsFromPanel(ctx: PluginContextTier1, args: unknown) {
  const input = panelArgs.parse(args);
  const typed = input.addresses
    .split(/[\s,;]+/)
    .map((a) => a.trim())
    .filter((a) => a !== "");
  const addresses = z.array(address).max(MAX_NOTIFY_ADDRESSES).safeParse(typed);
  if (!addresses.success) {
    throw new Error(
      `Enter up to ${MAX_NOTIFY_ADDRESSES} e-mail addresses, separated by commas or new lines; "${typed.join(", ")}" is not that.`,
    );
  }
  return store(ctx, "set_form_notifications_panel", [
    { formSlug: input.formSlug, addresses: addresses.data },
  ]);
}

/** `clear_form_notifications`: the panel's row action, stops one form's mails. */
export async function clearFormNotifications(ctx: PluginContextTier1, args: unknown) {
  const input = clearArgs.parse(args);
  return store(ctx, "clear_form_notifications", [{ formSlug: input.formSlug, addresses: [] }]);
}

/** `list_form_notifications`: who gets each form's mails. */
export async function listFormNotifications(ctx: PluginContextTier1) {
  const rows = await storageOf(ctx, "list_form_notifications").list<typeof TABLE, NotificationRow>(
    TABLE,
    { orderBy: "form_slug", orderDir: "asc", limit: MAX_ROWS },
  );
  return {
    notifications: rows.map((r) => ({ formSlug: r.form_slug, addresses: [...r.addresses] })),
  };
}
