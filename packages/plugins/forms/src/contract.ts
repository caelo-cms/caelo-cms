// SPDX-License-Identifier: MPL-2.0

/**
 * The contract between a form module the AI writes and the forms plugin
 * (#1829), and the one reader of it.
 *
 * ## Who owns what
 *
 * The same split as comments and the consent banner: the MODULE owns
 * everything visible (labels, choices, button, messages, worded with
 * `{{site_text.<key>}}` and styled with the theme), the PLUGIN owns
 * behaviour (`runtime.ts` sends the form) and what the site accepts.
 *
 * ## One source for the fields
 *
 * What a visitor may send is read from the module's markup, never typed
 * a second time: `save_forms` runs {@link extractForms} over the module
 * and stores the result as the form's definition, which the gateway's
 * `form-fields` check holds every submission to. A form whose markup and
 * definition disagree would refuse its visitors, so the Stage audit
 * (`audit.ts`) compares the two again and blocks Publish live on a
 * difference.
 *
 * The markup, in full (see {@link FORMS_CONTRACT}):
 *
 *   form[data-caelo-form="<slug>"][data-page-id="{{page.id}}"][hidden]
 *       [data-form-mail="answers"]        optional: the team's mail about a
 *                                         new message carries the answers
 *                                         ("notice", or no attribute: it
 *                                         only says a message arrived)
 *     input / select / textarea [name]    the fields; `required`, the input
 *                                         `type` and each `<option value>` /
 *                                         radio `value` are what the site
 *                                         accepts
 *       [data-form-prefill="<param>"]     optional: filled from `?<param>=`
 *                                         of the page's address
 *     [type="submit"]                     the button
 *     [data-form-status]                  the live region of the outcome
 *       [data-form-busy]   hidden         optional: shown while the message
 *                                         is being sent (#1864)
 *       [data-form-sent]   hidden         shown after a message was sent
 *       [data-form-error]  hidden         shown when sending failed
 *
 * The reader is a tag scanner, not a parser: the plugin backend has no
 * HTML parser, and module markup is well-formed (the module write path
 * checks it). It reads the markup as STORED, so template syntax is still
 * visible here, which is how it refuses a field name or choice that a
 * placeholder would only fill in at render time.
 */

import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";

/** The attributes the module and the plugin agree on. */
export const FORMS_CONTRACT = {
  form: "data-caelo-form",
  pageId: "data-page-id",
  prefill: "data-form-prefill",
  status: "data-form-status",
  busy: "data-form-busy",
  sent: "data-form-sent",
  error: "data-form-error",
  mail: "data-form-mail",
} as const;

/** What `data-form-mail` may say: the mail carries the answers, or only a notice. */
export const FORM_MAIL_VALUES = ["answers", "notice"] as const;

/** Most fields one form declares (and one submission carries). */
export const MAX_FIELDS = 50;
/** Most choices one select or radio group offers. */
export const MAX_OPTIONS = 100;
/** Longest value one choice carries. */
export const MAX_OPTION_LENGTH = 200;

/** A form's slug: lower-case words joined by `-` (`enquiry`, `event-signup`). */
export const FORM_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Longest slug. */
export const MAX_SLUG_LENGTH = 64;
/** A page id written literally (one page) instead of `{{page.id}}`. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A field name: what the submission calls the value (`enquiry_type`). */
export const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** What the site accepts in a field. */
export type FormFieldType =
  | "text"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "date"
  | "hidden"
  | "textarea"
  | "checkbox"
  | "radio"
  | "select";

/**
 * One field of a stored definition (`schema_json.fields`), the shape the
 * host's check of a `fields` column reads. `label` is the field's name: the
 * visible label is a site text the module renders, and the inbox shows
 * submissions by field name.
 */
export interface FormFieldDef {
  readonly name: string;
  readonly label: string;
  readonly type: FormFieldType;
  readonly required?: true;
  /** `select` / `radio`: the values a visitor may choose; nothing else is accepted. */
  readonly options?: readonly string[];
}

/** A form as its module's markup declares it. */
export interface ExtractedForm {
  readonly slug: string;
  readonly fields: readonly FormFieldDef[];
  /** Whether the team's mail about a new message carries the answers (`data-form-mail`). */
  readonly mailAnswers: boolean;
  /**
   * What keeps the form from working as written, each sentence naming
   * the fix. A form with problems is never registered.
   */
  readonly problems: readonly string[];
}

/** `<input type>`s that send nothing (buttons). */
const BUTTON_TYPES = new Set(["submit", "button", "reset", "image"]);
/** `<input type>`s the plugin cannot send. */
const UNSUPPORTED_TYPES = new Set(["file", "password"]);
/** `<input type>`s stored as their own type; any other sends free text. */
const KEPT_TYPES = new Set<FormFieldType>([
  "email",
  "tel",
  "url",
  "number",
  "date",
  "hidden",
  "checkbox",
  "radio",
]);

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_RE = /([^\s"'=<>/`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function decode(s: string): string {
  return s
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** A tag's attributes, names lower-cased, values decoded; a bare attribute is "". */
export function attributesOf(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(ATTR_RE)) {
    const name = (m[1] ?? "").toLowerCase();
    if (name === "" || out.has(name)) continue;
    out.set(name, decode(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

interface Tag {
  readonly closing: boolean;
  readonly name: string;
  readonly attrs: Map<string, string>;
  /** Offset of the tag's end in the scanned markup. */
  readonly end: number;
  readonly start: number;
}

function tagsOf(html: string): Tag[] {
  const out: Tag[] = [];
  for (const m of html.matchAll(TAG_RE)) {
    out.push({
      closing: m[1] === "/",
      name: (m[2] ?? "").toLowerCase(),
      attrs: attributesOf(m[3] ?? ""),
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  return out;
}

/**
 * Markup without comments and script/style bodies, so neither hides or
 * fakes a tag. One forward pass that copies what lies between them: never
 * rendered, only scanned for tags, and no regex replace that a nested
 * `<!--` or `<script` could survive.
 */
function scannable(html: string): string {
  const lower = html.toLowerCase();
  let out = "";
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    if (lt === -1) {
      out += html.slice(at);
      break;
    }
    out += html.slice(at, lt);
    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      at = end === -1 ? html.length : end + 3;
      continue;
    }
    const raw = /^<(script|style)\b/.exec(lower.slice(lt, lt + 8))?.[1];
    if (raw) {
      const end = lower.indexOf(`</${raw}`, lt + raw.length + 1);
      const close = end === -1 ? -1 : lower.indexOf(">", end);
      at = close === -1 ? html.length : close + 1;
      continue;
    }
    out += "<";
    at = lt + 1;
  }
  return out;
}

function isTemplated(value: string): boolean {
  return value.includes("{{");
}

/** One field as its controls declare it, while the form is read. */
interface Draft {
  name: string;
  type: FormFieldType;
  required: boolean;
  options: string[];
  /** Radio groups and selects collect choices; a second control of another kind is a clash. */
  controls: number;
}

/**
 * Every `form[data-caelo-form]` of a module's markup, with its fields
 * and what keeps it from working.
 *
 * @param html - the module's markup as stored (template syntax intact)
 */
export function extractForms(html: string): ExtractedForm[] {
  const source = scannable(html);
  const tags = tagsOf(source);
  const out: ExtractedForm[] = [];
  for (let i = 0; i < tags.length; i++) {
    const open = tags[i] as Tag;
    if (open.closing || open.name !== "form" || !open.attrs.has(FORMS_CONTRACT.form)) continue;
    let close = i + 1;
    while (close < tags.length) {
      const t = tags[close] as Tag;
      if (t.name === "form") break;
      close++;
    }
    const closeTag = tags[close];
    const body = tags.slice(i + 1, close);
    const inner = source.slice(open.end, closeTag?.start ?? source.length);
    out.push(readForm(open, body, inner, closeTag));
    i = close;
  }
  return out;
}

function readForm(open: Tag, body: Tag[], inner: string, closeTag: Tag | undefined): ExtractedForm {
  const slug = open.attrs.get(FORMS_CONTRACT.form) ?? "";
  const problems: string[] = [];
  const label = slug === "" ? "the form" : `form "${slug}"`;
  if (!FORM_SLUG_RE.test(slug) || slug.length > MAX_SLUG_LENGTH) {
    problems.push(
      `Give the form a slug of lower-case words joined by - (data-caelo-form="enquiry"), at most ${MAX_SLUG_LENGTH} characters; "${slug}" is not one.`,
    );
  }
  // The inbox names the page each message came from; without it the
  // runtime keeps the form hidden rather than send unattributed messages.
  const pageId = open.attrs.get(FORMS_CONTRACT.pageId) ?? "";
  if (pageId !== "{{page.id}}" && !UUID_RE.test(pageId)) {
    problems.push(
      `Set ${FORMS_CONTRACT.pageId}="{{page.id}}" on ${label}: the inbox names the page each message came from, and without it the form stays hidden.`,
    );
  }
  if (!closeTag || closeTag.closing === false) {
    problems.push(`Close ${label} with </form> before any other <form>: forms cannot be nested.`);
  }
  const mail = open.attrs.get(FORMS_CONTRACT.mail);
  if (mail !== undefined && !(FORM_MAIL_VALUES as readonly string[]).includes(mail)) {
    problems.push(
      `Set ${FORMS_CONTRACT.mail} on ${label} to "answers" (the team's mail carries what the visitor sent) or "notice" (it only says a message arrived); "${mail}" is neither.`,
    );
  }
  if (/\{\{\s*[#^>/]/.test(inner)) {
    problems.push(
      `Write the fields of ${label} in the module itself: no {{#…}}, {{^…}} or {{>…}} inside the <form>, because what visitors may send is read from this markup.`,
    );
  }

  const drafts = new Map<string, Draft>();
  let select: Draft | null = null;
  for (const tag of body) {
    if (tag.name === "select" && tag.closing) {
      select = null;
      continue;
    }
    if (tag.closing) continue;
    if (tag.name === "option") {
      if (!select) continue;
      if (!tag.attrs.has("value")) {
        problems.push(
          `Give every <option> of "${select.name}" a value attribute (value="sales"): without one the browser sends the option's visible text, which differs per language.`,
        );
        continue;
      }
      addChoice(select, tag.attrs.get("value") ?? "", problems);
      continue;
    }
    if (tag.name !== "input" && tag.name !== "select" && tag.name !== "textarea") continue;
    const type: string =
      tag.name === "input" ? (tag.attrs.get("type") ?? "text").toLowerCase() : tag.name;
    if (tag.name === "input" && BUTTON_TYPES.has(type)) continue;
    const name = tag.attrs.get("name");
    if (name === undefined || name === "") {
      problems.push(
        `Give every field of ${label} a name (name="email"): a field without one sends nothing.`,
      );
      continue;
    }
    if (name === HONEYPOT_FIELD_NAME) {
      problems.push(
        `Remove the field "${HONEYPOT_FIELD_NAME}" from ${label}: the plugin adds its spam trap itself.`,
      );
      continue;
    }
    if (isTemplated(name) || !FIELD_NAME_RE.test(name)) {
      problems.push(
        `Write the field name "${name}" literally in snake_case (enquiry_type): letters, digits, _ and -, starting with a letter, at most 64.`,
      );
      continue;
    }
    if (UNSUPPORTED_TYPES.has(type)) {
      problems.push(
        `Remove the ${type} field "${name}": forms cannot send ${type === "file" ? "files" : "passwords"}.`,
      );
      continue;
    }
    if (tag.name === "select" && tag.attrs.has("multiple")) {
      problems.push(
        `Remove "multiple" from the select "${name}": a field sends one choice (use one checkbox per choice instead).`,
      );
    }
    const fieldType: FormFieldType =
      tag.name === "input"
        ? KEPT_TYPES.has(type as FormFieldType)
          ? (type as FormFieldType)
          : "text"
        : (tag.name as FormFieldType);
    const known = drafts.get(name);
    if (known && !(known.type === "radio" && fieldType === "radio")) {
      problems.push(
        `Give each field of ${label} its own name: "${name}" is used twice (only the radio buttons of one group share a name).`,
      );
      continue;
    }
    const draft: Draft = known ?? {
      name,
      type: fieldType,
      required: false,
      options: [],
      controls: 0,
    };
    draft.controls += 1;
    if (tag.attrs.has("required")) draft.required = true;
    if (fieldType === "radio") {
      if (!tag.attrs.has("value")) {
        problems.push(
          `Give every radio button of "${name}" a value attribute (value="phone"): without one the browser sends "on".`,
        );
      } else {
        addChoice(draft, tag.attrs.get("value") ?? "", problems);
      }
    }
    if (fieldType === "select") select = draft;
    drafts.set(name, draft);
  }

  const fields: FormFieldDef[] = [];
  for (const d of drafts.values()) {
    if ((d.type === "select" || d.type === "radio") && d.options.length === 0) {
      problems.push(`Offer at least one choice with a non-empty value in "${d.name}".`);
    }
    fields.push({
      name: d.name,
      label: d.name,
      type: d.type,
      ...(d.required ? { required: true as const } : {}),
      ...(d.type === "select" || d.type === "radio" ? { options: d.options } : {}),
    });
  }
  if (fields.length === 0) {
    problems.push(`Put at least one named field into ${label}.`);
  }
  if (fields.length > MAX_FIELDS) {
    problems.push(`Keep ${label} to at most ${MAX_FIELDS} fields; it has ${fields.length}.`);
  }
  return { slug, fields, mailAnswers: mail === "answers", problems };
}

function addChoice(draft: Draft, value: string, problems: string[]): void {
  if (isTemplated(value)) {
    problems.push(
      `Write the choice values of "${draft.name}" literally (value="sales"); show the visible text with a site text between the tags instead.`,
    );
    return;
  }
  // An empty value is the "please choose" placeholder, never a choice.
  if (value === "") return;
  if (value.length > MAX_OPTION_LENGTH) {
    problems.push(
      `Keep the choice values of "${draft.name}" to ${MAX_OPTION_LENGTH} characters; they are identifiers, the visible text is a site text.`,
    );
    return;
  }
  if (draft.options.includes(value)) {
    problems.push(`Give each choice of "${draft.name}" its own value: "${value}" appears twice.`);
    return;
  }
  if (draft.options.length >= MAX_OPTIONS) {
    problems.push(`Offer at most ${MAX_OPTIONS} choices in "${draft.name}".`);
    return;
  }
  draft.options.push(value);
}

/**
 * Whether two field lists accept the same submissions: same names, types,
 * required flags and choices, in any order.
 */
export function sameFields(a: readonly FormFieldDef[], b: readonly FormFieldDef[]): boolean {
  return fieldsKey(a) === fieldsKey(b);
}

function fieldsKey(fields: readonly FormFieldDef[]): string {
  return JSON.stringify(
    [...fields]
      .map((f) => [f.name, f.type, f.required === true, [...(f.options ?? [])].sort()])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
  );
}

/**
 * The differences between what a module sends and what is registered, in
 * words for the AI (`audit.ts`, the save result): fields only one side
 * has, then fields whose type, required flag or choices changed.
 */
export function fieldDifferences(
  markup: readonly FormFieldDef[],
  registered: readonly FormFieldDef[],
): string[] {
  const byName = new Map(registered.map((f) => [f.name, f]));
  const out: string[] = [];
  const added = markup.filter((f) => !byName.has(f.name)).map((f) => f.name);
  const markupNames = new Set(markup.map((f) => f.name));
  const removed = registered.filter((f) => !markupNames.has(f.name)).map((f) => f.name);
  if (added.length > 0) out.push(`new in the markup: ${added.join(", ")}`);
  if (removed.length > 0) out.push(`no longer in the markup: ${removed.join(", ")}`);
  for (const f of markup) {
    const r = byName.get(f.name);
    if (!r) continue;
    if (r.type !== f.type) out.push(`${f.name} is now ${f.type} (was ${r.type})`);
    else if ((r.required === true) !== (f.required === true))
      out.push(`${f.name} is now ${f.required ? "required" : "optional"}`);
    else if (!sameFields([f], [r])) out.push(`${f.name} offers other choices`);
  }
  return out;
}
