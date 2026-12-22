// SPDX-License-Identifier: MPL-2.0

/**
 * The HTML rules of a mail (epic #1893 part C, docs/dev/mail.md): one
 * check for a plugin's default template, a site's override, the site's
 * mail frame and every rendered mail, in the SDK's manifest lint, the AI
 * tools and both senders.
 *
 * A mail reaches an inbox the site does not control, and a mail client is
 * not a browser: it runs no script and posts no form, and what it strips
 * it strips silently. So the rules are a short deny list plus the few
 * things a mail needs to look the same everywhere:
 *
 * - no `script`, `style`, `link`, `form` (or its fields), `iframe`,
 *   `object`, `embed`, `svg`, `base` or `meta` element;
 * - no `on*` attribute and no `javascript:`, `vbscript:` or `data:` URL;
 * - styles inline only (`style="…"`), without `expression(`, `@import`
 *   or a `url(` that is not https;
 * - images over https or from the site's media (`/_caelo/media/…`, made
 *   absolute when the mail is sent), or a `{{site.logo_url}}` placeholder;
 * - links over https, http, `mailto:`, `tel:`, a root-relative site path
 *   (made absolute when sent) or a `{{…}}` placeholder;
 * - at most {@link MAIL_HTML_MAX_BYTES} bytes of UTF-8.
 *
 * The text part every mail also carries is the template's `text`, checked
 * where the template is (it is plain text, so it needs no rules here).
 *
 * The scan is a small tokenizer, not a parser: this file is imported by
 * the plugin SDK, which plugin bundles carry, so it takes no dependency.
 * It reads tags and their attributes, honours quotes and comments, and
 * never builds a tree; a malformed document is judged by the tags it does
 * show, and a `<` that opens no tag is text.
 */

import { MAIL_HTML_MAX_BYTES } from "./plugin-tables.js";

/** One broken rule, with what to do instead. */
export interface MailHtmlFinding {
  /** A stable rule id: `size`, `element`, `event-handler`, `url`, `style`, `image`. */
  readonly rule: "size" | "element" | "event-handler" | "url" | "style" | "image";
  readonly message: string;
}

/** Elements a mail may not contain, with the reason the finding gives. */
const FORBIDDEN_ELEMENTS: Readonly<Record<string, string>> = {
  script: "mail clients run no script",
  noscript: "mail clients run no script",
  style: 'write styles inline (style="…"): many mail clients drop <style>',
  link: "a mail loads no stylesheet: write styles inline",
  form: "a mail cannot post a form: link to a page with the form instead",
  input: "a mail cannot post a form: link to a page with the form instead",
  button: "a mail cannot post a form: use a link styled as a button",
  select: "a mail cannot post a form: link to a page with the form instead",
  textarea: "a mail cannot post a form: link to a page with the form instead",
  iframe: "a mail embeds nothing: link to the page instead",
  frame: "a mail embeds nothing: link to the page instead",
  frameset: "a mail embeds nothing: link to the page instead",
  object: "a mail embeds nothing: link to the page instead",
  embed: "a mail embeds nothing: link to the page instead",
  applet: "a mail embeds nothing: link to the page instead",
  svg: "many mail clients show no inline SVG: use a PNG over https",
  math: "many mail clients show no MathML: use text or an image",
  base: "a <base> changes every link of the mail",
  meta: "a mail's head is the sender's: remove <meta>",
};

/** Attributes holding a URL, by how they are checked. */
const LINK_ATTRIBUTES = new Set(["href", "action", "formaction", "xlink:href"]);
const IMAGE_ATTRIBUTES = new Set(["src", "background", "poster", "lowsrc", "dynsrc"]);

/** A `{{…}}` placeholder as the whole value. */
const PLACEHOLDER_VALUE_RE = /^\{\{\s*[a-z][a-z0-9_.]*\s*\}\}$/;
/** The site's media, as `buildMediaUrl` writes it. */
const SITE_MEDIA_RE = /^\/_caelo\/media\//;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file):/i;

/** Byte length of `s` as UTF-8. */
function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Decodes the few entities that can hide a URL scheme (`&#106;avascript:`). */
function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_, h: string) =>
      String.fromCodePoint(Number.parseInt(h, 16)),
    )
    .replace(/&#(\d{1,7});?/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
    .replace(/&colon;/gi, ":")
    .replace(/&tab;|&newline;/gi, "");
}

/** A URL as a browser would read its scheme: entities decoded, controls and spaces removed. */
function normalisedUrl(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what hides a scheme.
  return decodeEntities(value).replace(/[\u0000-\u0020\u007f]+/g, "");
}

function linkProblem(value: string): string | null {
  const v = normalisedUrl(value);
  if (v === "" || PLACEHOLDER_VALUE_RE.test(value.trim())) return null;
  if (DANGEROUS_SCHEME_RE.test(v))
    return `the link "${value.slice(0, 60)}" runs code or embeds data`;
  if (/^(?:https?:|mailto:|tel:)/i.test(v) || v.startsWith("#")) return null;
  if (v.startsWith("/") && !v.startsWith("//")) return null;
  return `the link "${value.slice(0, 60)}" is neither https, mailto:, tel:, a site path (/…) nor a placeholder`;
}

function imageProblem(value: string): string | null {
  const v = normalisedUrl(value);
  if (PLACEHOLDER_VALUE_RE.test(value.trim())) return null;
  if (/^https:\/\//i.test(v) || SITE_MEDIA_RE.test(v)) return null;
  return `the image "${value.slice(0, 60)}" must be an https URL or the site's media (/_caelo/media/…)`;
}

function styleProblem(value: string): string | null {
  const v = decodeEntities(value).toLowerCase();
  if (v.includes("expression(") || v.includes("@import") || v.includes("behavior:"))
    return "an inline style may not use expression(), @import or behavior";
  for (const m of v.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g)) {
    const url = (m[2] ?? "").trim();
    if (!/^https:\/\//.test(url) && !SITE_MEDIA_RE.test(url))
      return `an inline style loads "${url.slice(0, 60)}": only https URLs or the site's media`;
  }
  return null;
}

/** One tag the tokenizer found. */
interface Tag {
  readonly name: string;
  readonly attributes: ReadonlyArray<readonly [string, string]>;
}

const ATTRIBUTE_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** The start tags of `html`, comments and closing tags skipped. */
function startTags(html: string): Tag[] {
  const tags: Tag[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!m) {
      i = lt + 1;
      continue;
    }
    // The tag ends at the first `>` outside quotes.
    let j = lt + m[0].length;
    let quote: string | null = null;
    while (j < html.length) {
      const c = html[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
      j += 1;
    }
    const body = html.slice(lt + m[0].length, j);
    const attributes: Array<readonly [string, string]> = [];
    for (const a of body.matchAll(ATTRIBUTE_RE)) {
      attributes.push([(a[1] ?? "").toLowerCase(), a[2] ?? a[3] ?? a[4] ?? ""]);
    }
    tags.push({ name: (m[1] ?? "").toLowerCase(), attributes });
    i = j + 1;
  }
  return tags;
}

/**
 * Every rule `html` breaks (empty when it passes). Findings repeat at most
 * once per rule and value, so one bad attribute on a hundred rows reads as
 * one finding.
 *
 * @example
 *   checkMailHtml('<p onclick="x()">Hi</p><script>…</script>')
 *   // → [{ rule: "event-handler", … }, { rule: "element", … }]
 */
export function checkMailHtml(html: string): MailHtmlFinding[] {
  const findings: MailHtmlFinding[] = [];
  const seen = new Set<string>();
  const add = (rule: MailHtmlFinding["rule"], message: string) => {
    const key = `${rule}\0${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ rule, message });
  };
  const bytes = utf8Bytes(html);
  if (bytes > MAIL_HTML_MAX_BYTES) {
    add(
      "size",
      `the HTML is ${Math.ceil(bytes / 1024)} KB; a mail may carry at most ${MAIL_HTML_MAX_BYTES / 1024} KB (shorten it, and link to a page for the rest)`,
    );
  }
  for (const tag of startTags(html)) {
    const reason = FORBIDDEN_ELEMENTS[tag.name];
    if (reason) add("element", `<${tag.name}> is not allowed: ${reason}`);
    for (const [name, value] of tag.attributes) {
      if (name.startsWith("on")) {
        add("event-handler", `the ${name} attribute is not allowed: mail clients run no script`);
        continue;
      }
      if (name === "style") {
        const p = styleProblem(value);
        if (p) add("style", p);
      } else if (LINK_ATTRIBUTES.has(name)) {
        const p = linkProblem(value);
        if (p) add("url", p);
      } else if (IMAGE_ATTRIBUTES.has(name)) {
        const p = imageProblem(value);
        if (p) add("image", p);
      } else if (name === "srcset") {
        add("image", "srcset is not allowed: give one https image in src");
      } else if (DANGEROUS_SCHEME_RE.test(normalisedUrl(value))) {
        add("url", `the ${name} attribute holds a URL that runs code or embeds data`);
      }
    }
  }
  return findings;
}

/** The findings as one sentence for an error message. */
export function describeMailHtmlFindings(findings: readonly MailHtmlFinding[]): string {
  return findings.map((f) => f.message).join("; ");
}
