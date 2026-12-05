// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin mails (epic #1893 part C, docs/plugin-tables.md "Mails").
 *
 * A plugin declares the mails it sends; the framework sends them. A mail a
 * visitor triggers goes out from the gateway with its own per-environment
 * key, before the gateway answers; a mail from a team action, an admin
 * operation or `ctx.email.send` goes out from the admin. Both use the same
 * declaration and the same template: the site's mail frame around the
 * site's override of the template, or around the default declared here.
 *
 * - `on`: `{ insert: <table>, unless? }` (a row a visitor or the team
 *   inserted), `{ operation: <name> }` (a public or admin operation that
 *   succeeded) or `{ send: true }` (only `ctx.email.send`, e.g. a campaign).
 * - `to`: `{ team }` (addresses from an `emails` configuration leaf, or
 *   from a table row the trigger matches), `{ field }` (an address column
 *   of the inserted row, or `<fields column>.<key>`), `{ request }` (an
 *   address in the visitor's request) or `{ recipient: true }` (the sender
 *   names it).
 * - A mail to an address a visitor typed (`field`, `request`) carries only
 *   template text and site values, never visitor text: otherwise a form
 *   would relay spam. Only a team mail may carry the row (`rowValues`),
 *   marked as unverified visitor input, and reply to the visitor
 *   (`replyTo`).
 * - `link`: a public write operation that requires `token`; the host signs
 *   the link.
 *
 * Placeholders are `{{name}}`, always escaped: {@link MAIL_PLACEHOLDERS}
 * for every mail, `{{row.<column>}}` and `{{visitor_input}}` in team mails
 * with `rowValues`, `{{values.<slot>}}` for the send-time slots of a
 * `send` mail.
 *
 * @example
 * ```ts
 * mails: {
 *   new_submission: {
 *     description: "Tells the team about a new form submission.",
 *     on: { insert: "submissions", unless: { status: "spam" } },
 *     to: { team: "notify" },
 *     replyTo: { field: "answers.email" },
 *     rowValues: true,
 *     template: { subject: "New submission on {{site.name}}", text: ["{{visitor_input}}"] },
 *   },
 *   receipt: {
 *     description: "Confirms a submission to the address the visitor gave.",
 *     on: { insert: "submissions" },
 *     to: { field: "answers.email" },
 *     template: { subject: "We received your message", text: ["Thank you. We will answer soon."] },
 *   },
 * },
 * ```
 */

import { checkMailHtml } from "@caelo-cms/shared/mail-html";
import { MAIL_HTML_MAX_BYTES } from "@caelo-cms/shared/plugin-tables";

/**
 * The mail HTML rules, for a plugin that takes HTML for an `html: true`
 * value slot (a campaign body): check it when it is written or approved,
 * not first when every recipient's mail is refused.
 */
export {
  checkMailHtml,
  describeMailHtmlFindings,
  type MailHtmlFinding,
} from "@caelo-cms/shared/mail-html";

import { z } from "zod";
import { configLeaves, type PluginConfigSchema } from "./config.js";
import { keyedUnion } from "./keyed-union.js";
import { MAIL_TEMPLATE_NAME_RE, mailTemplateLink } from "./mail-links.js";
import { columnKind, type PluginTables, tableHasDraft } from "./tables.js";

type Issue = (path: (string | number)[], message: string) => void;

/**
 * Placeholders every mail may use, by namespace: `{{site.name}}`,
 * `{{site.url}}`, `{{site.logo_url}}` (the active theme's logo, absolute),
 * `{{link.url}}` (the declared `link`, signed by the host) and
 * `{{mail.unsubscribe_url}}` (a `recipient` mail of a plugin with
 * `mailUnsubscribe`).
 */
export const MAIL_PLACEHOLDERS = {
  site: ["name", "url", "logo_url"],
  link: ["url"],
  mail: ["unsubscribe_url"],
} as const;

/** The placeholder that renders every visitor value of the row, marked "From a visitor — unverified". */
export const MAIL_VISITOR_INPUT_PLACEHOLDER = "visitor_input";

/**
 * The highest daily mail cap a plugin may declare
 * (`capabilityConstraints.email.maxDailySends`, #1735): a list larger than
 * that is a mailing service's job, not a plugin's.
 */
export const MAIL_MAX_DAILY_SENDS = 100_000;

/** The longest HTML body of a mail template, in bytes of UTF-8 (shared with the AI tools). */
export { MAIL_HTML_MAX_BYTES };

/** The most mails one plugin may declare. */
export const MAX_PLUGIN_MAILS = 16;

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const operationName = z.string().regex(/^[a-z_][a-z0-9_]{0,119}$/);
const configPath = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,47}(?:\.[a-z][a-z0-9_]{0,47}){0,3}$/,
    "a configuration leaf's dotted path",
  );
/** A column of the row, or `<fields column>.<answer key>`. */
const rowField = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,62}(?:\.[a-zA-Z][a-zA-Z0-9_]{0,63})?$/,
    "a column, or <fields column>.<key>",
  );
const scalar = z.union([z.string().max(200), z.number().finite(), z.boolean(), z.null()]);
/** Columns of the referenced table → columns of the triggering row. */
const match = z
  .record(identifier, identifier)
  .refine((r) => Object.keys(r).length > 0 && Object.keys(r).length <= 4, {
    message: "match 1 to 4 columns",
  });
const tableLookup = z.object({ table: identifier, match, column: identifier }).strict();

const mailTrigger = keyedUnion(
  [
    z
      .object({
        insert: identifier,
        unless: z
          .record(identifier, scalar)
          .refine((u) => Object.keys(u).length <= 8, { message: "at most 8 unless columns" })
          .optional(),
      })
      .strict(),
    z.object({ operation: operationName }).strict(),
    z.object({ send: z.literal(true) }).strict(),
  ],
  ["insert", "operation", "send"],
  "{ insert: <table>, unless? }, { operation: <name> } or { send: true }",
);

const mailRecipient = keyedUnion(
  [
    z.object({ team: z.union([configPath, tableLookup]) }).strict(),
    z.object({ field: rowField }).strict(),
    z.object({ request: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/) }).strict(),
    z.object({ recipient: z.literal(true) }).strict(),
  ],
  ["team", "field", "request", "recipient"],
  "{ team }, { field }, { request } or { recipient: true }",
);

/** A mail's default template; the site may override it. */
const mailTemplateDefault = z
  .object({
    subject: z.string().min(1).max(200),
    /** Paragraphs of the text part (always sent). */
    text: z.array(z.string().min(1).max(2000)).min(1).max(20),
    /** The HTML body inside the frame: inline styles only, no script, form or embed. */
    html: z.string().min(1).optional(),
  })
  .strict();

/** One declared mail (see the file comment). */
export const pluginMailDecl = z
  .object({
    /** What the mail is for, for the Owner and the AI. */
    description: z.string().trim().min(1).max(300),
    on: mailTrigger,
    to: mailRecipient,
    /** Team mails only: the address the team's reply goes to. */
    replyTo: z.object({ field: rowField }).strict().optional(),
    /** Team mails only: include the row, marked as visitor input; `switch` reads a bool column per row's definition. */
    rowValues: z.union([z.boolean(), z.object({ switch: tableLookup }).strict()]).optional(),
    /**
     * A public write operation that requires `token`; the host signs the
     * link. The object form names the button and the "done" text of the
     * confirmation page and the password fields it asks for (a reset).
     */
    link: z.union([operationName, mailTemplateLink]).optional(),
    template: mailTemplateDefault,
    /** Send-time slots of a `send` mail (a campaign's body). */
    values: z
      .record(
        identifier,
        z
          .object({
            label: z.string().min(1).max(80),
            maxLength: z.number().int().min(1).max(MAIL_HTML_MAX_BYTES),
            html: z.literal(true).optional(),
          })
          .strict(),
      )
      .refine((v) => Object.keys(v).length <= 8, { message: "at most 8 values" })
      .optional(),
  })
  .strict();

/** One declared mail. */
export type PluginMailDecl = z.infer<typeof pluginMailDecl>;

/** Mail name → declaration: the manifest's `mails`. */
export const pluginMails = z
  .record(z.string().regex(MAIL_TEMPLATE_NAME_RE), pluginMailDecl)
  .refine((m) => Object.keys(m).length <= MAX_PLUGIN_MAILS, {
    message: `at most ${MAX_PLUGIN_MAILS} mails`,
  });

/** Mail name → declaration. */
export type PluginMails = z.infer<typeof pluginMails>;

/**
 * Every `{{…}}` in a template part, with what is inside (trimmed in code:
 * a `\s*` on each side of a lazy name read a run of blanks in quadratic
 * time).
 */
const PLACEHOLDER_RE = /\{\{(\{?)([^{}]*)\}?\}\}/g;

/** The placeholder names a template uses (subject, text and HTML), and whether one is triple-braced. */
export function mailPlaceholders(template: {
  readonly subject: string;
  readonly text: readonly string[];
  readonly html?: string;
}): { readonly names: string[]; readonly raw: boolean } {
  const names: string[] = [];
  let raw = false;
  for (const part of [template.subject, ...template.text, template.html ?? ""]) {
    for (const m of part.matchAll(PLACEHOLDER_RE)) {
      if (m[1] === "{") raw = true;
      names.push((m[2] ?? "").trim());
    }
  }
  return { names, raw };
}

const FIXED_PLACEHOLDERS: ReadonlySet<string> = new Set(
  Object.entries(MAIL_PLACEHOLDERS).flatMap(([ns, keys]) => keys.map((k) => `${ns}.${k}`)),
);

/**
 * The manifest checks of `mails`: triggers name a table rows are inserted
 * into, an operation the plugin has, recipients resolve (an `emails`
 * leaf, an address column, a request field), visitor content and replies
 * only in team mails, no visitor text in a mail to an address a visitor
 * typed, links to a public write operation requiring `token`, and every
 * placeholder is one the mail can fill.
 */
export function checkMails(
  m: {
    readonly mails?: PluginMails;
    readonly tables?: PluginTables;
    readonly config?: PluginConfigSchema;
    readonly operations?: ReadonlyArray<string>;
    readonly publicOperations?: ReadonlyArray<{
      readonly name: string;
      readonly kind: string;
      readonly inputJsonSchema: Record<string, unknown>;
    }>;
    readonly mailUnsubscribe?: { readonly operation: string };
    readonly requires?: ReadonlyArray<string>;
    readonly requestedCapabilities?: ReadonlyArray<string>;
    readonly capabilityConstraints?: {
      readonly email?: { readonly maxDailySends?: number } | undefined;
    };
  },
  issue: Issue,
): void {
  const mails = Object.entries(m.mails ?? {});
  if (mails.length === 0) return;
  if (!(m.requires ?? []).includes("email"))
    issue(["mails"], 'a plugin that declares mails must declare requires: ["email"]');
  if (!(m.requestedCapabilities ?? []).includes("email"))
    issue(["mails"], 'a plugin that declares mails must request the "email" capability');
  // #1735 — every plugin's mails have a daily cap the Owner approves with
  // the artifact; the admin's ledger holds the plugin to it.
  if (m.capabilityConstraints?.email?.maxDailySends === undefined)
    issue(
      ["capabilityConstraints", "email", "maxDailySends"],
      `a plugin that declares mails must say how many it may send a day: set capabilityConstraints.email.maxDailySends (1 to ${MAIL_MAX_DAILY_SENDS}); the Owner sees it when approving`,
    );
  const leaves = new Map(configLeaves(m.config ?? {}).map((l) => [l.path, l.field.type]));
  const publicOp = (name: string) => (m.publicOperations ?? []).find((o) => o.name === name);
  for (const [name, mail] of mails) {
    const at = (...path: (string | number)[]) => ["mails", name, ...path];
    const tables = m.tables ?? {};
    const insertTable = "insert" in mail.on ? mail.on.insert : null;
    const row = insertTable === null ? undefined : tables[insertTable];

    // Trigger.
    if ("insert" in mail.on) {
      if (!row)
        issue(
          at("on", "insert"),
          `mail "${name}" fires on inserts into "${mail.on.insert}", which tables does not declare`,
        );
      else if (!(row.visitors?.insert?.length || row.team?.insert?.length))
        issue(
          at("on", "insert"),
          `nobody inserts into "${mail.on.insert}": a mail on insert needs visitors.insert or team.insert on it`,
        );
      for (const c of Object.keys(mail.on.unless ?? {})) {
        if (row && !Object.hasOwn(row.columns, c))
          issue(
            at("on", "unless", c),
            `unless names "${c}", which is not a column of "${mail.on.insert}"`,
          );
      }
    } else if ("operation" in mail.on) {
      const op = mail.on.operation;
      if (!publicOp(op) && !(m.operations ?? []).includes(op))
        issue(
          at("on", "operation"),
          `"${op}" is neither a public nor a code operation of the plugin`,
        );
    }

    // A column of the inserted row that holds an address, or `<fields column>.<key>`.
    const addressField = (field: string, path: (string | number)[], what: string) => {
      if (!row) {
        issue(path, `${what} reads the inserted row: fire the mail with on: { insert: <table> }`);
        return;
      }
      const [column = "", key] = field.split(".");
      const spec = row.columns[column];
      if (spec === undefined)
        issue(path, `${what} names "${column}", which is not a column of "${insertTable}"`);
      else if (key === undefined ? columnKind(spec) !== "email" : columnKind(spec) !== "fields")
        issue(
          path,
          key === undefined
            ? `${what} names "${column}", which must be an email column (or <fields column>.<key>)`
            : `${what} names "${column}.${key}", but "${column}" is not a fields column`,
        );
    };

    // Recipients.
    const to = mail.to;
    const team = "team" in to;
    if ("team" in to) {
      if (typeof to.team === "string") {
        const type = leaves.get(to.team);
        if (type !== "emails")
          issue(
            at("to", "team"),
            `team addresses come from an emails leaf of config; "${to.team}" is ${type === undefined ? "not a leaf" : `a ${type} leaf`}`,
          );
      } else {
        const lookup = tables[to.team.table];
        if (!lookup)
          issue(at("to", "team", "table"), `"${to.team.table}" is not declared in tables`);
        else if ("collect" in lookup.direction || "both" in lookup.direction)
          // A visitor would choose the "team" a mail with their text goes to.
          issue(
            at("to", "team", "table"),
            `team addresses come from the team's own data; visitors write the rows of "${to.team.table}"`,
          );
        else {
          const spec = lookup.columns[to.team.column];
          const kind = spec === undefined ? undefined : columnKind(spec);
          const isList =
            spec !== undefined &&
            typeof spec !== "string" &&
            "list" in spec &&
            spec.list === "email";
          if (kind !== "email" && !isList)
            issue(
              at("to", "team", "column"),
              `"${to.team.table}.${to.team.column}" must be an email column or { list: "email" }`,
            );
          for (const [their, ours] of Object.entries(to.team.match)) {
            if (!Object.hasOwn(lookup.columns, their) && their !== "id")
              issue(
                at("to", "team", "match", their),
                `"${their}" is not a column of "${to.team.table}"`,
              );
            if (row && !Object.hasOwn(row.columns, ours))
              issue(
                at("to", "team", "match", their),
                `"${ours}" is not a column of "${insertTable}"`,
              );
          }
        }
      }
    } else if ("field" in to) {
      addressField(to.field, at("to", "field"), "to.field");
    } else if ("request" in to) {
      const op = "operation" in mail.on ? publicOp(mail.on.operation) : undefined;
      const props = (op?.inputJsonSchema.properties ?? {}) as Record<string, unknown>;
      if (!op)
        issue(
          at("to", "request"),
          "to.request reads the visitor's request: fire the mail with on: { operation: <public operation> }",
        );
      else if (!Object.hasOwn(props, to.request))
        issue(at("to", "request"), `public operation "${op.name}" takes no "${to.request}"`);
    } else if (!("send" in mail.on)) {
      issue(
        at("to", "recipient"),
        "to: { recipient: true } names the address at send time: fire the mail with on: { send: true }",
      );
    }

    // Visitor content and replies: team mails only.
    const rowValues = mail.rowValues !== undefined && mail.rowValues !== false;
    if (!team && mail.replyTo)
      issue(at("replyTo"), "replyTo is for team mails: the team answers the visitor");
    if (!team && rowValues)
      issue(
        at("rowValues"),
        "only team mails carry visitor content; a mail to an address a visitor typed never does",
      );
    if (team && mail.replyTo)
      addressField(mail.replyTo.field, at("replyTo", "field"), "replyTo.field");
    if (team && rowValues && !row)
      issue(
        at("rowValues"),
        "rowValues shows the inserted row: fire the mail with on: { insert: <table> }",
      );
    if (typeof mail.rowValues === "object") {
      const sw = mail.rowValues.switch;
      const lookup = tables[sw.table];
      const spec = lookup?.columns[sw.column];
      if (!lookup)
        issue(at("rowValues", "switch", "table"), `"${sw.table}" is not declared in tables`);
      else if (spec === undefined || columnKind(spec) !== "bool")
        issue(
          at("rowValues", "switch", "column"),
          `"${sw.table}.${sw.column}" must be a bool column`,
        );
      if (lookup && tableHasDraft(lookup) === false && !("publish" in lookup.direction))
        issue(
          at("rowValues", "switch", "table"),
          `"${sw.table}" must be site content with a draft (publish release or adminOnly with draft): the switch is the editors' decision`,
        );
    }

    // Link.
    const linkOp = mailLinkOperation(mail);
    if (linkOp !== null) {
      const op = publicOp(linkOp);
      const required = Array.isArray(op?.inputJsonSchema.required)
        ? (op?.inputJsonSchema.required as string[])
        : [];
      // The page sends the token and every field. Each must be required,
      // not only accepted: an operation whose token were optional could be
      // called from the page without the mail's proof, and one that does
      // not take a field refuses every click.
      const sent = [
        "token",
        ...(typeof mail.link === "object" ? (mail.link.fields ?? []) : []).map((f) => f.name),
      ];
      if (op?.kind !== "write")
        issue(at("link"), `the link must target a public write operation; "${linkOp}" is none`);
      else
        for (const key of sent.filter((k) => !required.includes(k)))
          issue(
            at("link"),
            `public operation "${linkOp}" does not require "${key}", which the link sends`,
          );
      if (m.mailUnsubscribe?.operation === linkOp)
        issue(at("link"), `"${linkOp}" is the mailUnsubscribe operation, which has its own link`);
    }

    // Values: send mails only.
    if (mail.values && !("send" in mail.on))
      issue(at("values"), "values are filled at send time: fire the mail with on: { send: true }");

    // Template.
    for (const problem of mailTemplateProblems(mail, m, mail.template))
      issue(at("template", ...problem.path), problem.message);
  }
}

/** The public operation a mail's link opens, or null for a mail without one. */
export function mailLinkOperation(mail: Pick<PluginMailDecl, "link">): string | null {
  if (mail.link === undefined) return null;
  return typeof mail.link === "string" ? mail.link : mail.link.operation;
}

/** Who a mail goes to: the kind of its `to`. */
export type MailRecipientKind = "team" | "field" | "request" | "recipient";

/** The kind of a mail's recipient. */
export function mailRecipientKind(mail: Pick<PluginMailDecl, "to">): MailRecipientKind {
  if ("team" in mail.to) return "team";
  if ("field" in mail.to) return "field";
  if ("request" in mail.to) return "request";
  return "recipient";
}

/** Whether a team mail carries the row (always, or by its switch). */
export function mailCarriesRow(mail: Pick<PluginMailDecl, "to" | "rowValues">): boolean {
  return "team" in mail.to && mail.rowValues !== undefined && mail.rowValues !== false;
}

/** A mail template: the site's override or the declared default. */
export interface MailTemplate {
  readonly subject: string;
  readonly text: readonly string[];
  readonly html?: string;
}

/** One problem of a template, with where it is. */
export interface MailTemplateProblem {
  readonly path: (string | number)[];
  readonly message: string;
}

/** Placeholders that would put visitor text into a mail. */
function isVisitorPlaceholder(name: string): boolean {
  return name === MAIL_VISITOR_INPUT_PLACEHOLDER || name.startsWith("row.");
}

/**
 * Why `template` cannot be the template of `mail` (empty when it can): the
 * same rules for the plugin's default (manifest lint) and the site's
 * override (`set_mail_templates_many`).
 *
 * - every placeholder is one the mail can fill, written `{{name}}`;
 * - visitor text never in the subject, and in a body only of a team mail
 *   with `rowValues`;
 * - a linking mail names `{{link.url}}` in its text part, which every
 *   mail client shows;
 * - the HTML body keeps the mail HTML rules (`@caelo-cms/shared/mail-html`).
 */
export function mailTemplateProblems(
  mail: PluginMailDecl,
  plugin: {
    readonly tables?: PluginTables;
    readonly mailUnsubscribe?: { readonly operation: string };
  },
  template: MailTemplate,
): MailTemplateProblem[] {
  const out: MailTemplateProblem[] = [];
  const team = "team" in mail.to;
  const rowValues = mailCarriesRow(mail);
  const row = "insert" in mail.on ? plugin.tables?.[mail.on.insert] : undefined;
  if (template.html !== undefined) {
    for (const f of checkMailHtml(template.html)) out.push({ path: ["html"], message: f.message });
  }
  const { names, raw } = mailPlaceholders(template);
  if (raw)
    out.push({
      path: [],
      message: "placeholders are always escaped: write {{name}}, not {{{name}}}",
    });
  for (const p of new Set(names)) {
    const problem = placeholderProblem(p, {
      team,
      rowValues,
      row: row?.columns,
      link: mail.link !== undefined,
      unsubscribe: plugin.mailUnsubscribe !== undefined && "recipient" in mail.to,
      values: mail.values ?? {},
    });
    if (problem) out.push({ path: [], message: `{{${p}}}: ${problem}` });
  }
  for (const p of mailPlaceholders({ subject: template.subject, text: [] }).names) {
    if (isVisitorPlaceholder(p))
      out.push({
        path: ["subject"],
        message: `{{${p}}}: the subject carries no visitor text (mail clients show it before anyone opens the mail); put it in the body`,
      });
  }
  if (mail.link !== undefined) {
    const inText = mailPlaceholders({ subject: "", text: template.text }).names.includes(
      "link.url",
    );
    if (!inText)
      out.push({
        path: ["text"],
        message:
          "a linking mail names {{link.url}} in its text, so every mail client shows the link",
      });
  }
  return out;
}

function placeholderProblem(
  name: string,
  mail: {
    readonly team: boolean;
    readonly rowValues: boolean;
    readonly row: Readonly<Record<string, unknown>> | undefined;
    readonly link: boolean;
    readonly unsubscribe: boolean;
    readonly values: Readonly<Record<string, unknown>>;
  },
): string | null {
  if (FIXED_PLACEHOLDERS.has(name)) {
    if (name === "link.url" && !mail.link) return "declare link to use it";
    if (name === "mail.unsubscribe_url" && !mail.unsubscribe)
      return "only a to: { recipient: true } mail of a plugin with mailUnsubscribe has one";
    return null;
  }
  const visitorText =
    "a mail to an address a visitor typed carries no visitor text; only a team mail with rowValues does";
  if (name === MAIL_VISITOR_INPUT_PLACEHOLDER)
    return mail.team && mail.rowValues ? null : visitorText;
  if (name.startsWith("row.")) {
    if (!mail.team || !mail.rowValues) return visitorText;
    const column = name.slice("row.".length);
    if (!mail.row || !Object.hasOwn(mail.row, column))
      return `"${column}" is not a column of the inserted row`;
    return null;
  }
  if (name.startsWith("values.")) {
    return Object.hasOwn(mail.values, name.slice("values.".length)) ? null : "declare it in values";
  }
  return `unknown placeholder; use ${[...FIXED_PLACEHOLDERS].join(", ")}, row.<column>, ${MAIL_VISITOR_INPUT_PLACEHOLDER} or values.<slot>`;
}

/**
 * What `ctx.email.send` takes for a declared mail (format 2). The
 * framework renders it in the site's frame with the site's template and
 * sends it within the caps; the caller never writes a subject or a body.
 *
 * - `to`: the address of a `request` or `recipient` mail (a `field` mail
 *   reads it from `row`, a `team` mail from its addresses);
 * - `row`: the row a `field` or team mail is about (its values fill
 *   `row.*` and `visitor_input` of a team mail with `rowValues`);
 * - `values`: the send-time slots of a `send` mail, by slot name;
 * - `token`: the token the mail's link carries (the operation stored its
 *   hash); the host signs it for this environment;
 * - `unsubscribeRecipientId`: a `recipient` mail of a plugin with
 *   `mailUnsubscribe` — the host makes the signed link and its headers.
 */
export interface DeclaredMailSend {
  readonly mail: string;
  readonly to?: string;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly values?: Readonly<Record<string, string>>;
  readonly token?: string;
  readonly unsubscribeRecipientId?: string;
}

/** What a declared send did: how many mails left (0 when every recipient was capped or none was set). */
export interface DeclaredMailSendResult {
  readonly sent: number;
  /**
   * Why mails did not leave, by reason: `recipient-cap`, `site-cap`,
   * `plugin-cap` (the plugin's daily cap), `plugin-no-cap`, `render` (the
   * mail breaks its declaration or the mail HTML rules), `no-recipient`,
   * `not-set-up`, `staging-not-team`, `failed`.
   */
  readonly skipped: Readonly<Record<string, number>>;
  /** What held mails back, each once, worded with the next step (a render's problems name the element). */
  readonly notes?: readonly string[];
}
