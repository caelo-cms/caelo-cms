// SPDX-License-Identifier: MPL-2.0

/**
 * The daily mail caps of each plugin (#1735, epic #1893 part C,
 * docs/dev/mail.md): how many of its declared mails the admin sends for a
 * plugin in any 24 hours.
 *
 * Two caps can hold a plugin:
 *
 * - the **granted** cap, approved with the running artifact
 *   (`capabilityConstraints.email.maxDailySends`): for a runtime-installed
 *   plugin the unrevoked `email` receipt of its active installation
 *   version (immutable, like the AI cap's), for a shipped plugin its
 *   manifest, which stops the plugin until the Owner approves a changed
 *   one (#1420). A plugin with mails and no granted cap sends nothing.
 * - the **Owner's** cap (cms_admin 1060, `plugin_mail_caps`), set at
 *   Settings → Plugins to hold one plugin to less than its grant.
 *
 * The lower one binds ({@link bindingMailCap}). Both are read per send, so
 * a later grant change never lifts the Owner's cap and an Owner's cap above
 * a later, lower grant never lifts the grant. The gateways keep no
 * per-plugin cap: the mails a visitor's write triggers are bounded by the
 * gateway's per-recipient, site and team caps (cms_public 1066).
 */

import { MAIL_MAX_DAILY_SENDS } from "@caelo-cms/plugin-sdk";
import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { withSystemRls } from "../_helpers.js";
import { actorHasPermission } from "../quality/_permissions.js";

/** The two daily mail caps of one plugin. */
export interface PluginMailCaps {
  /** The cap approved with the running artifact, or null when none is approved. */
  readonly granted: number | null;
  /** The Owner's own cap (Settings → Plugins), or null when none is set. */
  readonly owner: number | null;
}

/** The cap the ledger holds a plugin to, and which of the two it is. */
export interface BindingMailCap {
  readonly cap: number;
  readonly source: "granted" | "owner";
}

/**
 * The cap that binds: the lower of the granted and the Owner's cap. A
 * plugin without a granted cap sends nothing, whatever the Owner set (an
 * Owner's cap only ever lowers, it never grants), so it has none. On a tie
 * the granted cap is named: raising the Owner's would not help.
 *
 * @returns null when no cap is approved, so no declared mail may go out.
 */
export function bindingMailCap(caps: PluginMailCaps): BindingMailCap | null {
  if (caps.granted === null) return null;
  if (caps.owner !== null && caps.owner < caps.granted) return { cap: caps.owner, source: "owner" };
  return { cap: caps.granted, source: "granted" };
}

/**
 * The ledger rows that count against a plugin's daily cap: every mail but
 * a test mail to the acting human, and not the ones recorded as
 * `not-set-up` (no transport: nothing was sent). The ledger's reservation
 * and the read below count the same rows. Index: (plugin_id, created_at),
 * cms_admin 1059.
 */
function countedSince24h(pluginId: SQL): SQL {
  return sql`SELECT count(*)::int FROM public_mail_deliveries d
    WHERE d.plugin_id = ${pluginId} AND d.created_at > now() - interval '24 hours'
      AND d.kind IS NOT NULL AND d.kind <> 'test' AND d.outcome <> 'not-set-up'`;
}

/** The plugin row with both caps; `where` picks the rows. */
function capsQuery(where: SQL): SQL {
  return sql`
    SELECT p.id::text AS id, p.slug, p.tier,
      (jsonb_typeof(p.manifest_json -> 'mails') = 'object'
        AND p.manifest_json -> 'mails' <> '{}'::jsonb) AS declares_mails,
      CASE WHEN p.tier = 2 THEN
             (SELECT min(CASE WHEN jsonb_typeof(g.constraints -> 'maxDailySends') = 'number'
                              THEN (g.constraints ->> 'maxDailySends')::numeric END)::int
                FROM plugin_installation_versions v
                JOIN plugin_capability_grants g
                  ON g.plugin_id = v.plugin_id AND g.artifact_digest = v.artifact_digest
               WHERE v.plugin_id = p.id AND v.status = 'active'
                 AND g.capability = 'email' AND g.revoked_at IS NULL)
           ELSE
             CASE WHEN jsonb_typeof(p.manifest_json #> '{capabilityConstraints,email,maxDailySends}') = 'number'
                  THEN (p.manifest_json #>> '{capabilityConstraints,email,maxDailySends}')::int END
      END AS granted,
      c.daily_cap AS owner
    FROM plugins p
    LEFT JOIN plugin_mail_caps c ON c.plugin_id = p.id
    ${where}
  `;
}

interface CapsRow {
  id: string;
  slug: string;
  tier: number;
  declares_mails: boolean | null;
  granted: number | null;
  owner: number | null;
}

/** A cap read from a row: only a positive integer is one. */
function capOf(value: number | null): number | null {
  return typeof value === "number" && value > 0 ? value : null;
}

/** One plugin's row with its caps, or undefined for an unknown plugin. */
async function readCapsRow(tx: TransactionRunner, pluginId: string): Promise<CapsRow | undefined> {
  const rows = (await tx.execute(
    capsQuery(sql`WHERE p.id = ${pluginId}::uuid`),
  )) as unknown as CapsRow[];
  return rows[0];
}

/** A plugin's two daily mail caps; an unknown plugin has neither. */
export async function readPluginMailCaps(
  tx: TransactionRunner,
  pluginId: string,
): Promise<PluginMailCaps> {
  const row = await readCapsRow(tx, pluginId);
  return { granted: capOf(row?.granted ?? null), owner: capOf(row?.owner ?? null) };
}

/** How many of a plugin's mails count against its cap now (the ledger's own count). */
export async function countPluginMailsLast24h(
  tx: TransactionRunner,
  pluginId: string,
): Promise<number> {
  const rows = (await tx.execute(
    sql`SELECT (${countedSince24h(sql`${pluginId}::uuid`)}) AS n`,
  )) as unknown as { n: number }[];
  return rows[0]?.n ?? 0;
}

const capEntry = z
  .object({
    pluginId: z.string(),
    slug: z.string(),
    tier: z.number().int(),
    /** Approved with the running version; null: none, so the plugin sends no declared mail. */
    grantedDailyCap: z.number().int().nullable(),
    /** The Owner's own cap, or null when none is set. */
    ownerDailyCap: z.number().int().nullable(),
    /** The lower of the two, which the ledger holds the plugin to; null: it sends nothing. */
    effectiveDailyCap: z.number().int().nullable(),
    /** Which cap binds; null when none is approved. */
    binds: z.enum(["granted", "owner"]).nullable(),
    /** Mails counted against the cap in the last 24 hours. */
    sentLast24h: z.number().int().nonnegative(),
  })
  .strict();

/** One plugin's daily mail caps as the list op returns them. */
export type PluginMailCapEntry = z.infer<typeof capEntry>;

export const listPluginMailCapsOp = defineOperation({
  name: "plugins.list_mail_caps",
  // One row per installed plugin (a handful), never per page or per mail.
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ plugins: z.array(capEntry) }),
  handler: async (ctx, _input, tx) => {
    const rows = (await tx.execute(capsQuery(sql`ORDER BY p.slug`))) as unknown as CapsRow[];
    const withMails = rows.filter((r) => r.declares_mails === true);
    if (withMails.length === 0) return ok({ plugins: [] });
    // The ledger is system-only by RLS (it holds recipient hashes); only
    // each plugin's count leaves it, which the op's scope may read.
    const counts = await withSystemRls(
      tx,
      ctx,
      async () =>
        (await tx.execute(sql`
          SELECT p.id::text AS id, (${countedSince24h(sql`p.id`)}) AS n
          FROM plugins p WHERE p.id = ANY(${uuidArray(withMails.map((r) => r.id))})
        `)) as unknown as { id: string; n: number }[],
    );
    const sent = new Map(counts.map((c) => [c.id, c.n]));
    return ok({
      plugins: withMails.map((r) => {
        const caps = { granted: capOf(r.granted), owner: capOf(r.owner) };
        const binding = bindingMailCap(caps);
        return {
          pluginId: r.id,
          slug: r.slug,
          tier: r.tier,
          grantedDailyCap: caps.granted,
          ownerDailyCap: caps.owner,
          effectiveDailyCap: binding?.cap ?? null,
          binds: binding?.source ?? null,
          sentLast24h: sent.get(r.id) ?? 0,
        };
      }),
    });
  },
});

const SET_OP = "plugins.set_mail_cap";

function refuse(message: string) {
  return err({ kind: "HandlerError" as const, operation: SET_OP, message, refusal: true as const });
}

export const setPluginMailCapOp = defineOperation({
  name: "plugins.set_mail_cap",
  readScope: "request",
  // Why human-only: it is the Owner's own limit on what a plugin may spend
  // of the mail provider's quota and the sending domain's reputation, set
  // at Settings → Plugins (settings.write). The AI reads it with
  // get_mail_caps. It is a live setting, like the site's mail caps: an
  // Owner limit read per send, never draft content, so it applies at once
  // and no Stage or Publish live carries it.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      pluginId: z.string().uuid(),
      /** The Owner's cap, 1 up to the granted cap; null clears it. */
      dailyCap: z.number().int().min(1).max(MAIL_MAX_DAILY_SENDS).nullable(),
    })
    .strict(),
  output: z.object({ plugin: capEntry }),
  handler: async (ctx, input, tx) => {
    if (!(await actorHasPermission(tx, ctx, "settings.write"))) {
      return refuse(
        "permission_denied: a plugin's daily mail cap is set by someone holding settings.write (an Owner), at Settings → Plugins.",
      );
    }
    const row = await readCapsRow(tx, input.pluginId);
    if (!row) {
      return refuse(
        `No plugin ${input.pluginId}: Settings → Plugins (or list_plugins) shows the installed plugins.`,
      );
    }
    if (row.declares_mails !== true) {
      return refuse(`Plugin "${row.slug}" declares no mails, so it has no daily mail cap.`);
    }
    const granted = capOf(row.granted);
    if (input.dailyCap !== null) {
      if (granted === null) {
        return refuse(
          `Plugin "${row.slug}" has no daily mail cap approved with its running version, so it sends no declared mail and there is nothing to lower. A version that declares capabilityConstraints.email.maxDailySends, approved by the Owner, gets one.`,
        );
      }
      if (input.dailyCap > granted) {
        return refuse(
          `${input.dailyCap} is above the ${granted} mails a day approved with plugin "${row.slug}". Here you can only lower its cap, to 1–${granted}. A higher cap needs a new version of the plugin that declares a higher capabilityConstraints.email.maxDailySends, approved by the Owner.`,
        );
      }
      await tx.execute(sql`
        INSERT INTO plugin_mail_caps (plugin_id, daily_cap, updated_at, updated_by)
        VALUES (${row.id}::uuid, ${input.dailyCap}, now(), ${ctx.actorId}::uuid)
        ON CONFLICT (plugin_id) DO UPDATE
          SET daily_cap = EXCLUDED.daily_cap, updated_at = now(), updated_by = EXCLUDED.updated_by
      `);
    } else {
      await tx.execute(sql`DELETE FROM plugin_mail_caps WHERE plugin_id = ${row.id}::uuid`);
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: SET_OP,
      input,
      succeeded: true,
      entityId: row.id,
      resultSummary:
        input.dailyCap === null
          ? `${row.slug}: Owner's daily mail cap cleared (granted ${granted ?? "none"})`
          : `${row.slug}: Owner's daily mail cap ${input.dailyCap} (granted ${granted})`,
    });
    const caps = { granted, owner: input.dailyCap };
    const binding = bindingMailCap(caps);
    const sentLast24h = await withSystemRls(tx, ctx, () => countPluginMailsLast24h(tx, row.id));
    return ok({
      plugin: {
        pluginId: row.id,
        slug: row.slug,
        tier: row.tier,
        grantedDailyCap: granted,
        ownerDailyCap: input.dailyCap,
        effectiveDailyCap: binding?.cap ?? null,
        binds: binding?.source ?? null,
        sentLast24h,
      },
    });
  },
});
