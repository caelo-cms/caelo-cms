// SPDX-License-Identifier: MPL-2.0

/**
 * The site's template overrides of a plugin's declared mails (epic #1893
 * part C, docs/dev/mail.md).
 *
 * One row per mail in the plugin's host table `caelo_mail_templates`
 * (`hostRowId("mail:<name>")`), branch-aware like the plugin's
 * configuration: a chat's change waits on its branch, a Stage freezes the
 * main line into the release (migrations release-extensions.ts). The main
 * row is created on first write with an empty template, which means "the
 * plugin's default", so a branch always has a main row to change and a
 * reset is a write of `{}`.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { type MailTemplateOverride, mailTemplateOverride } from "@caelo-cms/shared/mail-release";
import { sql } from "drizzle-orm";
import { hostRowId, MAIL_TEMPLATE_COLUMNS, MAIL_TEMPLATES_TABLE } from "../plugin-config.js";
import {
  type PluginRowLocker,
  privateInsert,
  privateList,
  privateUpdate,
} from "../private-storage.js";

/** The plugin a template belongs to. */
export interface MailTemplateOwner {
  readonly id: string;
  readonly slug: string;
}

/** The row id of a mail's override. */
export function mailTemplateRowId(mail: string): string {
  return hostRowId(`mail:${mail}`);
}

function target(slug: string) {
  return {
    schema: `plugin_${slug.replace(/-/g, "_")}`,
    table: MAIL_TEMPLATES_TABLE,
    columns: MAIL_TEMPLATE_COLUMNS,
  };
}

async function scoped<T>(
  tx: TransactionRunner,
  owner: MailTemplateOwner,
  fn: () => Promise<T>,
): Promise<T> {
  // The host table's row security admits only the plugin's own id: these
  // functions act for the plugin within this transaction, on its host
  // table only.
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${owner.id}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
  }
}

/**
 * The site's overrides of `mails`, as `ctx` sees them (its branch first).
 * A mail without an override (no row, or `{}`) is absent from the map.
 */
export async function readMailTemplateOverrides(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  owner: MailTemplateOwner,
  mails: readonly string[],
): Promise<Map<string, MailTemplateOverride>> {
  const out = new Map<string, MailTemplateOverride>();
  if (mails.length === 0) return out;
  const rows = await scoped(tx, owner, () =>
    privateList(tx, { ...ctx, pluginId: owner.id }, target(owner.slug), {
      limit: mails.length,
      orderBy: null,
      orderDir: "asc",
      since: null,
      before: null,
      afterId: null,
      equals: [],
      anyOf: [["id", mails.map(mailTemplateRowId)]],
    }),
  );
  for (const row of rows) {
    const parsed = mailTemplateOverride.safeParse(row.template);
    if (parsed.success && typeof row.mail === "string") out.set(row.mail, parsed.data);
  }
  return out;
}

/** One write: a mail's new override, or null to go back to the plugin's default. */
export interface MailTemplateWrite {
  readonly mail: string;
  readonly template: MailTemplateOverride | null;
}

/**
 * Write overrides as `ctx` (on its branch when it has one). Throws with
 * the storage's message when a row is locked by another chat.
 */
export async function writeMailTemplates(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  owner: MailTemplateOwner,
  writes: readonly MailTemplateWrite[],
  locker: PluginRowLocker | undefined,
  operation: string,
): Promise<void> {
  if (writes.length === 0) return;
  const t = target(owner.slug);
  const asPlugin = { ...ctx, pluginId: owner.id };
  const main = { ...asPlugin, chatBranchId: undefined, chatTaskId: undefined };
  await scoped(tx, owner, async () => {
    const ids = writes.map((w) => mailTemplateRowId(w.mail));
    const existing = await privateList(tx, main, t, {
      limit: ids.length,
      orderBy: null,
      orderDir: "asc",
      since: null,
      before: null,
      afterId: null,
      equals: [],
      anyOf: [["id", ids]],
    });
    const have = new Set(existing.map((r) => String(r.id)));
    for (const w of writes) {
      const id = mailTemplateRowId(w.mail);
      if (!have.has(id)) {
        // The empty main row: "the plugin's default" until a Stage says otherwise.
        const r = await privateInsert(
          tx,
          main,
          t,
          ["id", "mail", "template"],
          [sql`${id}::uuid`, sql`${w.mail}`, sql`${sql.param({})}`],
          locker,
          operation,
        );
        if (!r.ok) throw new Error(r.message);
        have.add(id);
      }
      const value = w.template ?? {};
      const r = await privateUpdate(
        tx,
        asPlugin,
        t,
        id,
        { template: value },
        [sql`"template" = ${sql.param(value)}`],
        locker,
        operation,
      );
      if (!r.ok) throw new Error(r.message);
    }
  });
}
