// SPDX-License-Identifier: MPL-2.0

/**
 * The one mail renderer (epic #1893 part C, docs/dev/mail.md), used by the
 * gateway for mails a visitor triggers and by the admin for team actions,
 * campaigns, previews and test mails, so a preview shows exactly what is
 * sent.
 *
 * A mail has three layers:
 *
 *   1. the site's frame (the active theme's `mail_frame`, or
 *      {@link NEUTRAL_MAIL_FRAME}): logo, colours, footer, with the body at
 *      its one `{{content}}`;
 *   2. the template: the site's override of the plugin's mail, else the
 *      plugin's declared default (subject, text paragraphs, optional HTML);
 *   3. the placeholders, every value escaped for where it lands.
 *
 * What a placeholder may carry depends on who gets the mail. A mail to an
 * address a visitor typed (`field`, `request`) carries only template text
 * and site values (`site.*`, `link.*`, `mail.*`): otherwise a form relays
 * whatever a stranger writes to whatever address they give. A team mail
 * with `rowValues` may carry the row: `{{visitor_input}}` renders every
 * value under "From a visitor — unverified", text-escaped and broken where
 * a mail client would make a link of it; `{{row.<column>}}` renders one
 * value the same way. With the switch off, both say the input is not
 * included. The subject never carries visitor text.
 *
 * Every mail has a text part. The HTML part is the frame around the
 * template's HTML (or its paragraphs), with root-relative links and media
 * made absolute on the site's origin, checked against the mail HTML rules
 * after rendering. A template that does not fit its declaration (a plugin
 * update dropped a column it names) is refused with the problems, never
 * sent half-filled.
 */

import {
  MAIL_VISITOR_INPUT_PLACEHOLDER,
  type MailTemplate,
  mailCarriesRow,
  mailPlaceholders,
  mailTemplateProblems,
  type PluginMailDecl,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { checkMailHtml } from "@caelo-cms/shared/mail-html";
import { Parser } from "htmlparser2";

/** The placeholder a frame puts the mail body at, exactly once. */
export const MAIL_FRAME_CONTENT_PLACEHOLDER = "content";

/** Placeholders a frame may use besides `{{content}}`. */
export const MAIL_FRAME_PLACEHOLDERS: readonly string[] = [
  "site.name",
  "site.url",
  "site.logo_url",
];

/** The marker above visitor input in a team mail. */
export const VISITOR_INPUT_MARKER = "From a visitor — unverified";

const VISITOR_BLOCK_ALONE_RE = new RegExp(
  `^\\s*\\{\\{\\s*${MAIL_VISITOR_INPUT_PLACEHOLDER}\\s*\\}\\}\\s*$`,
);

/** Longest visitor value a mail shows; the admin keeps all of it. */
export const MAX_SHOWN_VISITOR_VALUE = 5_000;

/**
 * The frame of a site that has not designed one: plain, readable in every
 * client, the site's name above and its address below.
 */
export const NEUTRAL_MAIL_FRAME = [
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 0">',
  '<tr><td align="center">',
  '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:6px;font-family:Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#18181b">',
  '<tr><td style="padding:24px 32px 0;font-size:18px;font-weight:bold">{{site.name}}</td></tr>',
  '<tr><td style="padding:16px 32px 24px">{{content}}</td></tr>',
  '<tr><td style="padding:16px 32px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a">{{site.name}} · <a href="{{site.url}}" style="color:#71717a">{{site.url}}</a></td></tr>',
  "</table>",
  "</td></tr>",
  "</table>",
].join("");

/** Why `html` cannot be a mail frame (empty when it can). */
export function checkMailFrame(html: string): string[] {
  const problems = checkMailHtml(html).map((f) => f.message);
  const { names, raw } = mailPlaceholders({ subject: "", text: [], html });
  if (raw) problems.push("placeholders are always escaped: write {{name}}, not {{{name}}}");
  const content = names.filter((n) => n === MAIL_FRAME_CONTENT_PLACEHOLDER).length;
  if (content !== 1)
    problems.push(
      `a frame has exactly one {{content}}, where each mail's body goes (it has ${content})`,
    );
  for (const n of new Set(names)) {
    if (n !== MAIL_FRAME_CONTENT_PLACEHOLDER && !MAIL_FRAME_PLACEHOLDERS.includes(n))
      problems.push(
        `{{${n}}} is not a frame placeholder; a frame may use {{content}}, ${MAIL_FRAME_PLACEHOLDERS.map((p) => `{{${p}}}`).join(", ")}`,
      );
  }
  return problems;
}

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeMailHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Escaped visitor text that a mail client will not turn into a link: a
 * zero-width space after every `:`, `@` and `.` that a word follows, so
 * `evil.example/login` and `x@y.z` stay text. Line breaks become `<br>`.
 */
function visitorHtml(value: string): string {
  return escapeMailHtml(value)
    .replace(/([:@.])(?=[^\s])/g, "$1&#8203;")
    .replaceAll("\r\n", "\n")
    .replaceAll("\n", "<br>");
}

/** The same for the text part: the zero-width space only. */
function visitorText(value: string): string {
  return value.replace(/([:@.])(?=[^\s])/g, "$1​");
}

/** One value of the row as text (objects of a `fields` column are entries of their own). */
function shownValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "yes" : "no";
  const text = Array.isArray(value) ? value.map((v) => String(v)).join(", ") : String(value);
  return text.length > MAX_SHOWN_VISITOR_VALUE
    ? `${text.slice(0, MAX_SHOWN_VISITOR_VALUE)} …`
    : text;
}

/** The row's values as label/value pairs, a `fields` object flattened to its entries. */
export function visitorEntries(
  row: Readonly<Record<string, unknown>>,
): Array<{ readonly label: string; readonly value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  for (const [column, value] of Object.entries(row)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, v] of Object.entries(value as Record<string, unknown>))
        out.push({ label: key, value: shownValue(v) });
    } else {
      out.push({ label: column, value: shownValue(value) });
    }
  }
  return out;
}

/** What fills a mail's placeholders. */
export interface MailRenderValues {
  readonly site: { readonly name: string; readonly url: string; readonly logoUrl: string | null };
  /** The signed link of a mail that declares `link`; null when the caller has no token. */
  readonly link: string | null;
  readonly unsubscribeUrl: string | null;
  /** The row a team mail is about (visitor values); null for any other mail. */
  readonly row: Readonly<Record<string, unknown>> | null;
  /** A team mail's `rowValues` as resolved for this row (its switch read). */
  readonly showRow: boolean;
  /** The send-time slots of a `send` mail. */
  readonly slots: Readonly<Record<string, string>>;
}

/** One mail to render. */
export interface MailRenderInput {
  /** The site's frame; null for the neutral default. */
  readonly frame: string | null;
  readonly template: MailTemplate;
  readonly mail: PluginMailDecl;
  readonly plugin: {
    readonly tables?: PluginTables;
    readonly mailUnsubscribe?: { readonly operation: string };
  };
  readonly values: MailRenderValues;
  readonly environment: "live" | "staging";
  /** A test mail (`send_test_mail`): the subject says so. */
  readonly test?: boolean;
}

/** A rendered mail, or why it cannot be sent. */
export type MailRenderResult =
  | { readonly ok: true; readonly subject: string; readonly html: string; readonly text: string }
  | { readonly ok: false; readonly problems: readonly string[] };

interface Filled {
  readonly html: string;
  readonly text: string;
}

/**
 * Fill every `{{name}}` of `part`. The pattern reads what is between the
 * braces as one run and trims it in code: a `\s*` on each side of a lazy
 * name read a run of blanks in quadratic time.
 */
function substitute(part: string, fill: (name: string) => string): string {
  return part.replace(/\{\{([^{}]*)\}\}/g, (_, name: string) => fill(name.trim()));
}

function visitorInputBlock(values: MailRenderValues): Filled {
  if (!values.showRow || values.row === null) {
    const note = "The visitor's input is not included in this mail; read it in Caelo.";
    return {
      html: `<p style="font-size:13px;color:#71717a">${escapeMailHtml(note)}</p>`,
      text: note,
    };
  }
  const entries = visitorEntries(values.row);
  const rows = entries
    .map(
      (e) =>
        `<tr><th align="left" valign="top" style="padding:4px 12px 4px 0;font-weight:600">${visitorHtml(e.label)}</th>` +
        `<td style="padding:4px 0">${visitorHtml(e.value)}</td></tr>`,
    )
    .join("");
  return {
    html:
      '<div style="border-left:3px solid #d97706;background:#fffbeb;padding:8px 12px;margin:12px 0">' +
      `<p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#92400e">${escapeMailHtml(VISITOR_INPUT_MARKER)}</p>` +
      `<table role="presentation" cellpadding="0" cellspacing="0">${rows}</table></div>`,
    text: [
      `${VISITOR_INPUT_MARKER}:`,
      ...entries.map((e) => `  ${visitorText(e.label)}: ${visitorText(e.value)}`),
    ].join("\n"),
  };
}

/** The value of one placeholder, or why it has none. */
function fillOf(
  name: string,
  input: MailRenderInput,
  slotIsHtml: (slot: string) => boolean,
): Filled | string {
  const v = input.values;
  const plain = (s: string): Filled => ({ html: escapeMailHtml(s), text: s });
  switch (name) {
    case "site.name":
      return plain(v.site.name);
    case "site.url":
      return plain(v.site.url);
    case "site.logo_url":
      return v.site.logoUrl === null
        ? "the active theme has no logo: bind one (set_theme_asset) or remove {{site.logo_url}}"
        : plain(v.site.logoUrl);
    case "link.url":
      return v.link === null
        ? "the mail links, but no token was given for its link"
        : plain(v.link);
    case "mail.unsubscribe_url":
      return v.unsubscribeUrl === null
        ? "the mail names {{mail.unsubscribe_url}}, but no recipient id was given for it"
        : plain(v.unsubscribeUrl);
    case MAIL_VISITOR_INPUT_PLACEHOLDER:
      return visitorInputBlock(v);
  }
  if (name.startsWith("row.")) {
    if (!v.showRow || v.row === null) return plain("[not included]");
    const value = shownValue(v.row[name.slice("row.".length)]);
    return { html: visitorHtml(value), text: visitorText(value) };
  }
  if (name.startsWith("values.")) {
    const slot = name.slice("values.".length);
    const value = v.slots[slot];
    if (value === undefined) return `the slot "${slot}" was not filled`;
    return slotIsHtml(slot) ? { html: value, text: htmlToText(value) } : plain(value);
  }
  return `unknown placeholder {{${name}}}`;
}

/** Elements whose end starts a new line in the text version. */
const TEXT_BLOCKS: ReadonlySet<string> = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "tr",
]);

/**
 * A readable text version of approved HTML (a campaign's body slot): its
 * text, read by an HTML parser (entities decoded, markup dropped), with a
 * line break at each `<br>` and at the end of each block. The result is
 * the mail's text/plain part, never HTML.
 */
function htmlToText(html: string): string {
  let out = "";
  const parser = new Parser(
    {
      ontext: (text) => {
        out += text;
      },
      onopentag: (name) => {
        if (name === "br") out += "\n";
      },
      onclosetag: (name) => {
        if (TEXT_BLOCKS.has(name)) out += "\n";
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return out
    .replaceAll("\u00a0", " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** `href` / `src` values that are site paths, made absolute on `origin`. */
function absolutise(html: string, origin: string): string {
  return html.replace(
    /\b(href|src|background)=(["'])(\/(?!\/)[^"']*)\2/gi,
    (_, attr: string, q: string, path: string) => `${attr}=${q}${origin}${path}${q}`,
  );
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** Subject text: placeholders as plain text, one line, marked for staging and tests. */
function subjectOf(input: MailRenderInput, fill: (name: string) => string): string {
  const one = substitute(input.template.subject, fill)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  const marks = `${input.test ? "[Test] " : ""}${input.environment === "staging" ? "[Staging] " : ""}`;
  return `${marks}${one}`.slice(0, 250);
}

/**
 * Render one mail. Fails with every problem at once: a template that does
 * not fit its declaration, a frame that breaks the rules, a placeholder
 * with no value (a link without a token), or HTML over the limit.
 */
export function renderMail(input: MailRenderInput): MailRenderResult {
  const problems: string[] = mailTemplateProblems(input.mail, input.plugin, input.template).map(
    (p) => p.message,
  );
  const frame = input.frame ?? NEUTRAL_MAIL_FRAME;
  if (input.frame !== null)
    for (const p of checkMailFrame(input.frame)) problems.push(`mail frame: ${p}`);
  const origin = originOf(input.values.site.url);
  if (origin === null)
    problems.push(
      `the site address "${input.values.site.url}" is not an http(s) URL: set the site's base URL (propose_set_site_seo)`,
    );
  if (input.values.site.name.trim() === "")
    problems.push(
      "the site has no name: set it (set_site_identity), then Stage so the gateways get it",
    );
  // A team mail whose switch is off renders the note, never the row.
  const values: MailRenderValues = mailCarriesRow(input.mail)
    ? input.values
    : { ...input.values, row: null, showRow: false };
  const resolved: MailRenderInput = { ...input, values };
  const slotIsHtml = (slot: string) => input.mail.values?.[slot]?.html === true;
  for (const [slot, value] of Object.entries(values.slots)) {
    const decl = input.mail.values?.[slot];
    if (!decl) problems.push(`"${slot}" is not a declared value of this mail`);
    else if (new TextEncoder().encode(value).length > decl.maxLength)
      problems.push(`the value "${slot}" is longer than ${decl.maxLength} bytes`);
    else if (decl.html)
      for (const f of checkMailHtml(value)) problems.push(`values.${slot}: ${f.message}`);
  }
  const fills = new Map<string, Filled>();
  const fill = (name: string): Filled => {
    const known = fills.get(name);
    if (known) return known;
    const f = fillOf(name, resolved, slotIsHtml);
    if (typeof f === "string") {
      problems.push(f);
      return { html: "", text: "" };
    }
    fills.set(name, f);
    return f;
  };
  const subject = subjectOf(input, (n) => fill(n).text);
  const paragraphs = input.template.text.map((p) => substitute(p, (n) => fill(n).text));
  const notes: string[] = [];
  if (input.environment === "staging")
    notes.push("Sent from the staging site: only members of the site's team receive it.");
  if (input.test) notes.push("This is a test mail: nothing happened on the site.");
  const text = [...paragraphs, ...notes].join("\n\n");
  const body =
    input.template.html !== undefined
      ? substitute(input.template.html, (n) => fill(n).html)
      : input.template.text
          .map((raw) =>
            // A paragraph that is only the visitor block renders as the
            // block itself, not inside a <p>.
            VISITOR_BLOCK_ALONE_RE.test(raw)
              ? fill(MAIL_VISITOR_INPUT_PLACEHOLDER).html
              : `<p>${substitute(raw, (n) => fill(n).html).replaceAll("\n", "<br>")}</p>`,
          )
          .join("");
  const noteHtml = notes
    .map((n) => `<p style="font-size:12px;color:#71717a">${escapeMailHtml(n)}</p>`)
    .join("");
  const framed = substitute(frame, (n) =>
    n === MAIL_FRAME_CONTENT_PLACEHOLDER ? `${body}${noteHtml}` : fill(n).html,
  );
  const html = origin === null ? framed : absolutise(framed, origin);
  for (const f of checkMailHtml(html)) {
    if (f.rule === "size") problems.push(`the rendered mail: ${f.message}`);
  }
  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, subject, html, text };
}
