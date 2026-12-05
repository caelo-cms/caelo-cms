// SPDX-License-Identifier: MPL-2.0

/**
 * The site's mail design (epic #1893 part C, docs/dev/mail.md): the frame
 * around every mail (the active theme's `mail_frame`) and the site's own
 * version of each declared mail's template (the plugin's host table
 * `caelo_mail_templates`). Both are draft state: a Stage freezes them for
 * the staging gateway, Publish live ships them (migrations
 * release-extensions.ts).
 *
 * - `mail_design.get` lists the frame and every declared mail: who it goes
 *   to, when, the plugin's template, the site's version and the
 *   placeholders it may use.
 * - `mail_design.set_frame` writes the frame (a theme write: live row,
 *   theme snapshot, audit).
 * - `mail_design.set_templates_many` sets or resets templates, on the
 *   caller's branch.
 * - `mail_design.preview` renders one mail in its frame with sample data.
 * - `mail_design.send_test` sends that render to the acting human, marked
 *   [Test], with the admin's transport.
 */

import {
  buildEmailTransport,
  checkMailFrame,
  type EmailTransport,
  emailDeliveryProblem,
  type LoadedPlugin,
  loadedPlugins,
  type MailRenderResult,
  type MailTemplateOwner,
  mailRecipientHash,
  readMailTemplateOverrides,
  renderMail,
  writeMailTemplates,
} from "@caelo-cms/plugin-host";
import {
  MAIL_PLACEHOLDERS,
  MAIL_VISITOR_INPUT_PLACEHOLDER,
  type MailTemplate,
  mailCarriesRow,
  mailLinkOperation,
  mailLinkPath,
  mailRecipientKind,
  mailTemplateProblems,
  type PluginMailDecl,
} from "@caelo-cms/plugin-sdk";
import { defineOperation, type TransactionRunner } from "@caelo-cms/query-api";
import { type ExecutionContext, err, ok } from "@caelo-cms/shared";
import { type MailTemplateOverride, mailTemplateOverride } from "@caelo-cms/shared/mail-release";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { checkAndAcquireEntityLock, entityWriteBlockedError, lockPluginRow } from "../../locks.js";
import { withSystemRls } from "../_helpers.js";
import { emitThemeWrite, fetchThemeOrNull } from "../themes.js";
import { finishDeclaredMailOp, reserveDeclaredMailOp } from "./deliveries.js";

type Tx = TransactionRunner;

function fail(operation: string, message: string) {
  return err({ kind: "HandlerError" as const, operation, message });
}

/** A loaded, active plugin that declares mails, by slug; or why there is none. */
async function mailPlugin(
  tx: Tx,
  slug: string,
): Promise<{ ok: true; plugin: LoadedPlugin } | { ok: false; message: string }> {
  const plugin = loadedPlugins.bySlug(slug);
  const rows = (await tx.execute(
    sql`SELECT status FROM plugins WHERE slug = ${slug}`,
  )) as unknown as { status: string }[];
  if (!plugin || rows[0]?.status !== "active") {
    return {
      ok: false,
      message: `plugin "${slug}" is not active here: call get_mail_design to see the plugins that declare mails`,
    };
  }
  if (Object.keys(plugin.definition.mails ?? {}).length === 0) {
    return { ok: false, message: `plugin "${slug}" declares no mails` };
  }
  return { ok: true, plugin };
}

/** Every active, loaded plugin that declares mails (one, when `slug` is given). */
async function mailPlugins(tx: Tx, slug: string | undefined): Promise<LoadedPlugin[]> {
  const active = (await tx.execute(
    sql`SELECT slug FROM plugins WHERE status = 'active' ORDER BY slug`,
  )) as unknown as { slug: string }[];
  return active
    .map((r) => loadedPlugins.bySlug(r.slug))
    .filter(
      (p): p is LoadedPlugin =>
        p !== undefined &&
        (slug === undefined || p.slug === slug) &&
        Object.keys(p.definition.mails ?? {}).length > 0,
    );
}

function ownerOf(plugin: LoadedPlugin): MailTemplateOwner {
  return { id: plugin.pluginId, slug: plugin.slug };
}

/** The site's versions of a plugin's mails, as `ctx` sees them (empty before the table exists). */
async function overridesOf(
  tx: Tx,
  ctx: ExecutionContext,
  plugin: LoadedPlugin,
): Promise<Map<string, MailTemplate>> {
  const schema = `plugin_${plugin.slug.replace(/-/g, "_")}`;
  const found = (await tx.execute(sql`
    SELECT 1 AS x FROM information_schema.tables
    WHERE table_schema = ${schema} AND table_name = 'caelo_mail_templates'
  `)) as unknown as unknown[];
  if (found.length === 0) return new Map();
  return readMailTemplateOverrides(
    tx,
    ctx,
    ownerOf(plugin),
    Object.keys(plugin.definition.mails ?? {}),
  );
}

/** The placeholders a mail's template may use. */
export function allowedMailPlaceholders(plugin: LoadedPlugin, decl: PluginMailDecl): string[] {
  const out = [
    ...MAIL_PLACEHOLDERS.site.map((p) => `site.${p}`),
    ...(decl.link !== undefined ? MAIL_PLACEHOLDERS.link.map((p) => `link.${p}`) : []),
    ...(plugin.definition.mailUnsubscribe && "recipient" in decl.to
      ? MAIL_PLACEHOLDERS.mail.map((p) => `mail.${p}`)
      : []),
  ];
  if (mailCarriesRow(decl)) {
    out.push(MAIL_VISITOR_INPUT_PLACEHOLDER);
    const table = "insert" in decl.on ? plugin.definition.tables?.[decl.on.insert] : undefined;
    for (const column of Object.keys(table?.columns ?? {})) out.push(`row.${column}`);
  }
  for (const slot of Object.keys(decl.values ?? {})) out.push(`values.${slot}`);
  return out;
}

function whenOf(decl: PluginMailDecl): string {
  if ("insert" in decl.on) return `a visitor adds a row to "${decl.on.insert}"`;
  if ("operation" in decl.on) return `operation "${decl.on.operation}" succeeds`;
  return "the plugin sends it (a campaign or a step of its own)";
}

function toOf(decl: PluginMailDecl): string {
  const to = decl.to;
  if ("team" in to)
    return typeof to.team === "string"
      ? `the team addresses in the plugin setting "${to.team}"`
      : `the team addresses of the matching "${to.team.table}" row`;
  if ("field" in to) return `the address the visitor gave in "${to.field}"`;
  if ("request" in to) return `the address in the request's "${to.request}"`;
  return "each recipient of a list (sent by the plugin)";
}

const templateShape = z.object({
  subject: z.string(),
  text: z.array(z.string()),
  html: z.string().optional(),
});

export const getMailDesignOp = defineOperation({
  name: "mail_design.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      plugin: z
        .string()
        .regex(/^[a-z][a-z0-9-]*$/)
        .optional(),
    })
    .strict(),
  output: z.object({
    frame: z.string().nullable(),
    plugins: z.array(
      z.object({
        slug: z.string(),
        mails: z.array(
          z.object({
            name: z.string(),
            description: z.string(),
            when: z.string(),
            to: z.string(),
            recipient: z.enum(["team", "field", "request", "recipient"]),
            link: z.string().nullable(),
            placeholders: z.array(z.string()),
            pluginTemplate: templateShape,
            siteTemplate: templateShape.nullable(),
          }),
        ),
      }),
    ),
  }),
  handler: async (ctx, input, tx) => {
    const theme = await fetchThemeOrNull(tx, { active: true });
    const frameRows = theme
      ? ((await tx.execute(
          sql`SELECT mail_frame FROM themes WHERE id = ${theme.id}::uuid`,
        )) as unknown as { mail_frame: string | null }[])
      : [];
    const plugins = [];
    for (const plugin of await mailPlugins(tx, input.plugin)) {
      const overrides = await overridesOf(tx, ctx, plugin);
      plugins.push({
        slug: plugin.slug,
        mails: Object.entries(plugin.definition.mails ?? {}).map(([name, decl]) => ({
          name,
          description: decl.description,
          when: whenOf(decl),
          to: toOf(decl),
          recipient: mailRecipientKind(decl),
          link: mailLinkOperation(decl),
          placeholders: allowedMailPlaceholders(plugin, decl),
          pluginTemplate: decl.template,
          siteTemplate: overrides.get(name) ?? null,
        })),
      });
    }
    return ok({ frame: frameRows[0]?.mail_frame ?? null, plugins });
  },
});

export const setMailFrameOp = defineOperation({
  name: "mail_design.set_frame",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ html: z.string().min(1).max(102_400).nullable() }).strict(),
  output: z.object({ themeId: z.string() }),
  handler: async (ctx, input, tx) => {
    const op = "mail_design.set_frame";
    if (input.html !== null) {
      const problems = checkMailFrame(input.html);
      if (problems.length > 0) {
        return fail(op, `the frame was not saved: ${problems.join("; ")}`);
      }
    }
    const theme = await fetchThemeOrNull(tx, { active: true });
    if (!theme) {
      return fail(op, "no active theme: an Owner must activate one (propose_activate_theme)");
    }
    if (ctx.chatBranchId) {
      const lock = await checkAndAcquireEntityLock(tx, {
        kind: "theme",
        entityId: theme.id,
        chatBranchId: ctx.chatBranchId,
        holderKey: ctx.chatTaskId,
      });
      if (!lock.permitted) {
        return err(await entityWriteBlockedError(tx, op, "theme", theme.id, lock));
      }
    }
    // Like every theme write, the row changes at once; the gateways get
    // the frame with the next Stage (staging) and Publish live (live).
    await tx.execute(sql`
      UPDATE themes SET mail_frame = ${input.html}, updated_at = now(),
                        updated_by = ${ctx.actorId}::uuid
      WHERE id = ${theme.id}::uuid
    `);
    // The snapshot kind of a theme's metadata edit: a new kind would need
    // a constraint change shared with every other snapshot writer.
    await emitThemeWrite(tx, {
      actorId: ctx.actorId,
      chatBranchId: ctx.chatBranchId,
      chatTaskId: ctx.chatTaskId ?? null,
      opKind: "themes.update_meta",
      description: `${op} ${theme.slug}${input.html === null ? " (neutral frame)" : ""}`,
      theme,
      mailFrame: input.html,
    });
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: op,
      input: { bytes: input.html === null ? 0 : Buffer.byteLength(input.html) },
      succeeded: true,
      entityId: theme.id,
      resultSummary: input.html === null ? "neutral frame" : "frame set",
    });
    return ok({ themeId: theme.id });
  },
});

const templateItem = z
  .object({
    plugin: z.string().regex(/^[a-z][a-z0-9-]*$/),
    mail: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    reset: z.boolean().optional(),
    subject: z.string().optional(),
    text: z.array(z.string()).optional(),
    html: z.string().optional(),
  })
  .strict();

export const setMailTemplatesManyOp = defineOperation({
  name: "mail_design.set_templates_many",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z.object({ items: z.array(templateItem).min(1).max(32) }).strict(),
  output: z.object({ set: z.number().int(), reset: z.number().int() }),
  handler: async (ctx, input, tx) => {
    const op = "mail_design.set_templates_many";
    // Every item is checked before anything is written: one transaction,
    // all or nothing.
    const byPlugin = new Map<
      string,
      { plugin: LoadedPlugin; writes: { mail: string; template: MailTemplateOverride | null }[] }
    >();
    const problems: string[] = [];
    for (const [i, item] of input.items.entries()) {
      const at = `items[${i}] (${item.plugin}/${item.mail})`;
      const found = await mailPlugin(tx, item.plugin);
      if (!found.ok) {
        problems.push(`${at}: ${found.message}`);
        continue;
      }
      const decl = found.plugin.definition.mails?.[item.mail];
      if (!decl) {
        problems.push(
          `${at}: plugin "${item.plugin}" declares no mail "${item.mail}"; get_mail_design lists them`,
        );
        continue;
      }
      let template: MailTemplateOverride | null = null;
      if (item.reset !== true) {
        const parsed = mailTemplateOverride.safeParse({
          subject: item.subject,
          text: item.text,
          ...(item.html !== undefined ? { html: item.html } : {}),
        });
        if (!parsed.success) {
          problems.push(
            `${at}: ${parsed.error.issues.map((x) => `${x.path.join(".") || "template"}: ${x.message}`).join("; ")} (a subject of up to 200 characters, 1 to 20 paragraphs of up to 2000)`,
          );
          continue;
        }
        template = parsed.data;
        const found2 = mailTemplateProblems(decl, found.plugin.definition, template);
        if (found2.length > 0) {
          problems.push(`${at}: ${found2.map((p) => p.message).join("; ")}`);
          continue;
        }
      }
      const entry = byPlugin.get(found.plugin.slug) ?? { plugin: found.plugin, writes: [] };
      entry.writes.push({ mail: item.mail, template });
      byPlugin.set(found.plugin.slug, entry);
    }
    if (problems.length > 0) {
      return fail(op, `nothing was saved: ${problems.join(" | ")}`);
    }
    for (const { plugin, writes } of byPlugin.values()) {
      try {
        await writeMailTemplates(tx, ctx, ownerOf(plugin), writes, lockPluginRow, op);
      } catch (e) {
        return fail(op, e instanceof Error ? e.message : String(e));
      }
    }
    const reset = input.items.filter((i) => i.reset === true).length;
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: op,
      input: { items: input.items.map((i) => `${i.plugin}/${i.mail}${i.reset ? " reset" : ""}`) },
      succeeded: true,
      resultSummary: `${input.items.length - reset} set, ${reset} reset`,
    });
    return ok({ set: input.items.length - reset, reset });
  },
});

/** The live site's origin mails link to, or null before a base URL is set. */
async function liveOrigin(tx: Tx): Promise<string | null> {
  const rows = (await tx.execute(
    sql`SELECT site_base_url FROM site_defaults WHERE id = 1`,
  )) as unknown as { site_base_url: string | null }[];
  const raw = rows[0]?.site_base_url;
  if (!raw || !URL.canParse(raw)) return null;
  const u = new URL(raw);
  return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
}

/** What one render of a mail needs from the draft: frame, site, the site's template. */
async function draftDesign(tx: Tx, ctx: ExecutionContext, plugin: LoadedPlugin) {
  const theme = (await tx.execute(sql`
    SELECT t.mail_frame,
           (SELECT m.slug FROM media_assets m WHERE m.id = t.logo_media_id AND m.deleted_at IS NULL) AS logo_slug
    FROM themes t WHERE t.is_active LIMIT 1
  `)) as unknown as { mail_frame: string | null; logo_slug: string | null }[];
  const site = (await tx.execute(
    sql`SELECT site_name FROM site_defaults WHERE id = 1`,
  )) as unknown as { site_name: string | null }[];
  const origin = await liveOrigin(tx);
  return {
    frame: theme[0]?.mail_frame ?? null,
    site: {
      name: site[0]?.site_name ?? "",
      url: origin ?? "",
      logoUrl:
        theme[0]?.logo_slug && origin ? `${origin}/_caelo/media/${theme[0].logo_slug}` : null,
    },
    overrides: await overridesOf(tx, ctx, plugin),
    origin,
  };
}

const sampleValues = z.record(z.string().max(64), z.string().max(2000));

/** Render a mail with sample data (or the caller's), as the draft has it. */
async function renderSample(
  tx: Tx,
  ctx: ExecutionContext,
  plugin: LoadedPlugin,
  name: string,
  decl: PluginMailDecl,
  values: Readonly<Record<string, string>>,
  test: boolean,
): Promise<MailRenderResult> {
  const design = await draftDesign(tx, ctx, plugin);
  const row: Record<string, unknown> = {};
  if (mailCarriesRow(decl) && "insert" in decl.on) {
    const columns = plugin.definition.tables?.[decl.on.insert]?.columns ?? {};
    for (const [column, type] of Object.entries(columns)) {
      row[column] =
        values[`row.${column}`] ??
        (type === "email" ? "visitor@example.com" : `Sample ${column.replaceAll("_", " ")}`);
    }
  }
  const slots: Record<string, string> = {};
  for (const [slot, def] of Object.entries(decl.values ?? {})) {
    slots[slot] =
      values[`values.${slot}`] ?? (def.html ? `<p>Sample ${slot}</p>` : `Sample ${slot}`);
  }
  // A preview link never works: the token is a fixed word, never signed.
  const sampleLink = (operation: string) =>
    design.origin ? `${design.origin}${mailLinkPath(plugin.slug, operation)}?token=example` : null;
  const linkOp = mailLinkOperation(decl);
  const unsubscribe = plugin.definition.mailUnsubscribe;
  return renderMail({
    frame: design.frame,
    template: design.overrides.get(name) ?? decl.template,
    mail: decl,
    plugin: plugin.definition,
    values: {
      site: design.site,
      link: linkOp ? sampleLink(linkOp) : null,
      unsubscribeUrl:
        unsubscribe && "recipient" in decl.to ? sampleLink(unsubscribe.operation) : null,
      row: mailCarriesRow(decl) ? row : null,
      showRow: mailCarriesRow(decl),
      slots,
    },
    environment: "live",
    ...(test ? { test: true } : {}),
  });
}

const mailRef = z
  .object({
    plugin: z.string().regex(/^[a-z][a-z0-9-]*$/),
    mail: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    values: sampleValues.optional(),
  })
  .strict();

async function resolveMail(
  tx: Tx,
  op: string,
  input: z.infer<typeof mailRef>,
): Promise<
  | { ok: true; plugin: LoadedPlugin; decl: PluginMailDecl }
  | { ok: false; error: ReturnType<typeof fail> }
> {
  const found = await mailPlugin(tx, input.plugin);
  if (!found.ok) return { ok: false, error: fail(op, found.message) };
  const decl = found.plugin.definition.mails?.[input.mail];
  if (!decl) {
    return {
      ok: false,
      error: fail(
        op,
        `plugin "${input.plugin}" declares no mail "${input.mail}"; get_mail_design lists them`,
      ),
    };
  }
  return { ok: true, plugin: found.plugin, decl };
}

export const previewMailOp = defineOperation({
  name: "mail_design.preview",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mailRef,
  output: z.object({
    subject: z.string().nullable(),
    html: z.string().nullable(),
    text: z.string().nullable(),
    findings: z.array(z.string()),
  }),
  handler: async (ctx, input, tx) => {
    const found = await resolveMail(tx, "mail_design.preview", input);
    if (!found.ok) return found.error;
    const r = await renderSample(
      tx,
      ctx,
      found.plugin,
      input.mail,
      found.decl,
      input.values ?? {},
      false,
    );
    return ok(
      r.ok
        ? { subject: r.subject, html: r.html, text: r.text, findings: [] }
        : { subject: null, html: null, text: null, findings: [...r.problems] },
    );
  },
});

/** The address of the human acting (for the AI: the person whose chat it is). */
async function actingHumanEmail(tx: Tx, ctx: ExecutionContext): Promise<string | null> {
  let userId: string | null = ctx.actorKind === "human" ? ctx.actorId : null;
  if (ctx.actorKind === "ai" && ctx.chatTaskId) {
    const rows = (await tx.execute(sql`
      SELECT created_by::text AS created_by FROM chat_sessions WHERE id = ${ctx.chatTaskId}::uuid
    `)) as unknown as { created_by: string | null }[];
    userId = rows[0]?.created_by ?? null;
  }
  if (!userId) return null;
  const rows = (await tx.execute(sql`
    SELECT email FROM users WHERE id = ${userId}::uuid AND deleted_at IS NULL
  `)) as unknown as { email: string }[];
  return rows[0]?.email ?? null;
}

/** Builds the admin's transport; tests replace it. */
export type AdminMailTransportFactory = (
  tx: Tx,
) => Promise<{ ok: true; transport: EmailTransport } | { ok: false; problem: string }>;

let adminTransportFactory: AdminMailTransportFactory | null = null;

/** Tests only: the transport `mail_design.send_test` and the admin sender use. */
export function setAdminMailTransportFactoryForTests(f: AdminMailTransportFactory | null): void {
  adminTransportFactory = f;
}

/** The admin's transport (Settings → Email), or why it cannot send. */
export async function adminMailTransport(tx: Tx): ReturnType<AdminMailTransportFactory> {
  if (adminTransportFactory) return adminTransportFactory(tx);
  const rows = (await tx.execute(sql`
    SELECT transport, from_address, config_json FROM email_config WHERE id = 1
  `)) as unknown as {
    transport: "none" | "smtp" | "resend" | "ses";
    from_address: string;
    config_json: Record<string, unknown>;
  }[];
  const row = rows[0];
  if (!row) return { ok: false, problem: "email_config row missing: run the database migrations" };
  const cfg = { transport: row.transport, fromAddress: row.from_address, config: row.config_json };
  const problem = emailDeliveryProblem(cfg);
  const transport = problem === null ? buildEmailTransport(cfg) : undefined;
  return transport
    ? { ok: true, transport }
    : { ok: false, problem: `${problem ?? "no transport"}: set one up at Settings → Email` };
}

export const sendTestMailOp = defineOperation({
  name: "mail_design.send_test",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: mailRef,
  output: z.object({ sentTo: z.string(), subject: z.string() }),
  // The provider call runs with no transaction held (#1254).
  transaction: "none",
  handler: async (ctx, input, tx) => {
    const op = "mail_design.send_test";
    const prepared = await tx.transaction(async (t) => {
      const found = await resolveMail(t, op, input);
      if (!found.ok) return { error: found.error };
      // The acting person's row, the transport settings and the ledger are
      // system-only under RLS; the op's actorScope and the fixed recipient
      // (the person acting, never an argument) are the authorization.
      const to = await withSystemRls(t, ctx, () => actingHumanEmail(t, ctx));
      if (!to) {
        return {
          error: fail(
            op,
            "a test mail goes to the person acting, and this call has none with an address (a system call, or a chat without its person); send it from the chat of a signed-in person",
          ),
        };
      }
      const rendered = await renderSample(
        t,
        ctx,
        found.plugin,
        input.mail,
        found.decl,
        input.values ?? {},
        true,
      );
      if (!rendered.ok) {
        return { error: fail(op, `the mail cannot render: ${rendered.problems.join("; ")}`) };
      }
      const transport = await withSystemRls(t, ctx, () => adminMailTransport(t));
      if (!transport.ok) return { error: fail(op, transport.problem) };
      const reserved = await withSystemRls(t, ctx, () =>
        reserveDeclaredMailOp.handler(
          ctx,
          {
            pluginId: found.plugin.pluginId,
            mail: input.mail,
            kind: "test",
            recipientHash: mailRecipientHash(to),
          },
          t,
        ),
      );
      if (!reserved.ok) return { error: reserved };
      if ("refused" in reserved.value) {
        return {
          error: fail(
            op,
            "the site's hourly mail cap is reached; try again within the hour, or raise it (propose_set_mail_caps)",
          ),
        };
      }
      return {
        to,
        rendered,
        transport: transport.transport,
        deliveryId: reserved.value.deliveryId,
        pluginId: found.plugin.pluginId,
      };
    });
    if ("error" in prepared) return prepared.error as ReturnType<typeof fail>;
    let messageId: string | null = null;
    let error: string | null = null;
    try {
      ({ messageId } = await prepared.transport.send({
        to: prepared.to,
        subject: prepared.rendered.subject,
        html: prepared.rendered.html,
        text: prepared.rendered.text,
        signal: AbortSignal.timeout(15_000),
      }));
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 500);
    }
    await tx.transaction(async (t) => {
      await withSystemRls(t, ctx, () =>
        finishDeclaredMailOp.handler(
          ctx,
          {
            deliveryId: prepared.deliveryId,
            outcome: error === null ? "sent" : "failed",
            messageId: messageId?.slice(0, 200) ?? null,
            error,
          },
          t,
        ),
      );
      await recordAudit(t, {
        actorId: ctx.actorId,
        requestId: ctx.requestId,
        operation: op,
        input: { plugin: input.plugin, mail: input.mail },
        succeeded: error === null,
        resultSummary: error === null ? "test mail sent" : `test mail failed: ${error}`,
      });
    });
    if (error !== null) {
      return fail(op, `the mail provider refused the test mail: ${error}. Check Settings → Email.`);
    }
    return ok({ sentTo: prepared.to, subject: prepared.rendered.subject });
  },
});
