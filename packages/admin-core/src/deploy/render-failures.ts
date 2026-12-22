// SPDX-License-Identifier: MPL-2.0

/**
 * #1240 / #1604 — the content a build could not render, as a person and as
 * the AI read it.
 *
 * The generator hands render failures over as structure, so the operator's
 * text is built from titles, paths and places, and module slugs, UUIDs and
 * AI tool names stay in the text only the AI reads (CLAUDE.md §1A).
 *
 * Two outcomes:
 *   - A Stage never stops on the site's content (#1604): the full staging
 *     build ships the broken spot as the editor preview shows it and
 *     reports the failures. {@link stagedRenderReport} is what its run
 *     records (`deploy_runs.render_report`), what the Stage says, what the
 *     audit's `render` check reports per page and what Publish live refuses.
 *   - Every other build stops on one (`assertNoRenderFailures`), and so
 *     does a Stage whose failure no content edit can repair:
 *     {@link describeRenderFailures} is that stop's text.
 *
 * A production build's link failures cannot reach the generator: the check
 * every production build starts with (`buildReferenceGate`) reads the same
 * pages, statuses and language partition. When one does, the check and the
 * build disagreed, so it is a Caelo bug, said as one and filed into the bug
 * intake (#901). A Stage reports its links instead of refusing them, so
 * there they are content like any other failure.
 */

import {
  isCaeloFaultMarker,
  isLinkFailureMarker,
  MARKUP_LEFT_OPEN_LISTED,
  type MarkupLeftOpen,
  type MediaFailure,
  type MediaReferenceFailure,
  mediaUrlForRef,
  NESTED_PLACEMENT_RULE,
  type NestedModuleWithheld,
  type OgImageFailure,
  OPEN_MARKUP_RULE,
  PAGE_KEY_TYPES,
  PAGE_KEY_UNKNOWN,
  PAGE_PATH_UNKNOWN,
  PAGE_PROP_UNKNOWN,
  PAGE_VALUE_PATHS,
  PLUGIN_HEAD_POINT,
  PLUGIN_SHARE_IMAGES_POINT,
  PLUGIN_SITEMAP_ENTRIES_POINT,
  PLUGIN_STRUCTURED_DATA_POINT,
  PLUGIN_VALUE_REFUSED,
  parseMediaFailureMarker,
  parseMediaReferenceMarker,
  parseNestedModuleWithheldMarker,
  parseOgImageFailureMarker,
  parsePagePathUnknown,
  parsePluginValueRefused,
  parseSeoTitleVariableMarker,
  RECORD_TOO_LARGE_RULE,
  RENDERED_REPEATED_RULE_PREFIX,
  RENDERED_RULE_PREFIX,
  renderFailureKind,
  renderFailureMarker,
  replacementMediaUrls,
  SLOT_PLACEMENT_RULE,
  TEMPLATE_UNPARSEABLE,
  VALUE_BREAKS_MARKUP,
  valueBreaksMarkupRepair,
} from "@caelo-cms/shared";
import { z } from "zod";
import { languageName } from "../links/link-notice.js";

/** #1818 — a part of a page that does not end in plain content (shared `MarkupLeftOpen`). */
const markupLeftOpenSchema = z
  .object({
    part: z.enum(["module", "template", "placeholder"]),
    moduleId: z.string().nullable(),
    moduleSlug: z.string().nullable(),
    nestedIn: z.string().nullable(),
    // Null for a placeholder: its markup carries the plugin's values.
    markup: z.string().nullable(),
  })
  .strict();

/** One render failure (the generator's `RenderFailure`). */
export const renderFailureSchema = z
  .object({
    pageId: z.string(),
    pageTitle: z.string(),
    pagePath: z.string(),
    /** The layout or template block; null for the layout's own HTML. */
    blockName: z.string().nullable(),
    moduleSlug: z.string().nullable(),
    field: z.string().nullable(),
    /** The marker: `link-variant-missing:page/<id>:en`, `module-missing:…`. */
    reason: z.string(),
    /** The linked page, for a link failure on a page that still exists. */
    target: z
      .object({ pageId: z.string(), title: z.string(), path: z.string() })
      .strict()
      .nullable(),
    /**
     * #1818 — for a plugin value refused because part of the page ends
     * outside plain content: those parts, so the repair names the module.
     */
    markupLeftOpen: z
      .array(markupLeftOpenSchema)
      .max(MARKUP_LEFT_OPEN_LISTED)
      .readonly()
      .optional(),
    /** The failure in one line, with technical names: for the AI and the log. */
    line: z.string(),
  })
  .strict();
export type RenderFailure = z.infer<typeof renderFailureSchema>;

/**
 * #1604 — what a Stage's run records of the content its build could not
 * render. Publish live refuses a run with one, whatever its audit says.
 */
export const renderReportSchema = z
  .object({
    /** How many failures the build had in all. */
    total: z.number().int().positive(),
    /** The first of them, in build order (the generator bounds the list). */
    failures: z.array(renderFailureSchema),
    /** For the operator: titles, paths and places, no tool names or ids. */
    operatorText: z.string(),
    /** For the AI: the failures as the generator named them, and the tools that repair them. */
    aiText: z.string(),
  })
  .strict();
export type RenderReport = z.infer<typeof renderReportSchema>;

/** How many places the operator's sentence names before "and N more". */
const PLACES_LISTED = 10;
/** How many technical lines the AI's text names before "and N more". */
const LINES_LISTED = 25;

/** A failure's place in the operator's words. */
function placeOf(f: RenderFailure): string {
  return f.blockName === null ? "the site layout" : `the ${f.blockName}`;
}

/** What is wrong with a link failure's target, in the operator's words. */
function linkProblem(f: RenderFailure): string {
  const name = f.target ? `${f.target.title} (${f.target.path})` : "A link";
  const reason = renderFailureMarker(f.reason);
  const variant = /^link-variant-missing:.+:([^:]+)$/.exec(reason)?.[1];
  if (variant !== undefined) return `${name} has no ${languageName(variant)} version`;
  if (reason.startsWith("link-target-missing:")) return "A link points at something deleted";
  return "A link is written in a form that matches no page";
}

/**
 * The places that failed, in the operator's words: a link grouped by what is
 * wrong with it, any other failure once per place and page.
 */
function operatorPlaces(failures: readonly RenderFailure[]): string[] {
  const lines: string[] = [];
  const byProblem = new Map<string, { places: Set<string>; pages: Set<string> }>();
  const others = new Set<string>();
  // #1600 — the media pass sees the composed page, not the module.
  const imagePages = new Set<string>();
  // #1719 — reference images on a page; share images by what is wrong.
  const referencePages = new Set<string>();
  const shareImagePages = { missing: new Set<string>(), reference: new Set<string>() };
  // #1752 — a title template variable without a value.
  const titlePages = new Set<string>();
  // #1729 — what a plugin added to a page's head, or its share image.
  const pluginHeadPages = new Set<string>();
  const pluginShareImagePages = new Set<string>();
  // #1748 — a text whose markup changes the page around it.
  const breakingPages = new Set<string>();
  const pluginStructuredDataPages = new Set<string>();
  const pluginSitemapPages = new Set<string>();
  // #1708 — a consent-gated embed nested inside another module.
  const withheldNestedPages = new Set<string>();
  for (const f of failures) {
    const page = `${f.pageTitle} (${f.pagePath})`;
    const og = parseOgImageFailureMarker(f.reason);
    const refusedSource =
      renderFailureKind(f.reason) === PLUGIN_VALUE_REFUSED
        ? parsePluginValueRefused(
            renderFailureMarker(f.reason).slice(PLUGIN_VALUE_REFUSED.length + 1),
          ).source
        : null;
    if (parseSeoTitleVariableMarker(f.reason) !== null) {
      titlePages.add(page);
    } else if (refusedSource === PLUGIN_HEAD_POINT) {
      pluginHeadPages.add(page);
    } else if (renderFailureKind(f.reason) === VALUE_BREAKS_MARKUP) {
      breakingPages.add(page);
    } else if (refusedSource === PLUGIN_SHARE_IMAGES_POINT) {
      pluginShareImagePages.add(page);
    } else if (refusedSource === PLUGIN_STRUCTURED_DATA_POINT) {
      pluginStructuredDataPages.add(page);
    } else if (refusedSource === PLUGIN_SITEMAP_ENTRIES_POINT) {
      pluginSitemapPages.add(page);
    } else if (parseNestedModuleWithheldMarker(f.reason) !== null) {
      withheldNestedPages.add(page);
    } else if (parseMediaFailureMarker(f.reason) !== null) {
      imagePages.add(page);
    } else if (parseMediaReferenceMarker(f.reason) !== null) {
      referencePages.add(page);
    } else if (og !== null) {
      shareImagePages[og.problem].add(page);
    } else if (isLinkFailureMarker(renderFailureMarker(f.reason))) {
      const problem = linkProblem(f);
      const g = byProblem.get(problem) ?? { places: new Set(), pages: new Set() };
      g.places.add(placeOf(f));
      g.pages.add(f.pagePath);
      byProblem.set(problem, g);
    } else {
      others.add(`${placeOf(f)} of ${f.pageTitle} (${f.pagePath})`);
    }
  }
  for (const [problem, g] of byProblem) {
    lines.push(
      `${problem} — linked from ${[...g.places].join(", ")} of ${[...g.pages].join(", ")}`,
    );
  }
  const onPages = (problem: string, pages: ReadonlySet<string>): void => {
    if (pages.size === 0) return;
    const listed = [...pages];
    const more = listed.length > PLACES_LISTED ? ` and ${listed.length - PLACES_LISTED} more` : "";
    lines.push(`${problem} — on ${listed.slice(0, PLACES_LISTED).join(", ")}${more}`);
  };
  onPages("An image points at a size or file the media library does not have", imagePages);
  onPages(
    "An image is a reference image (a guide for making images), which is never published",
    referencePages,
  );
  onPages(
    "The image shown when the page is shared was deleted or has no image file",
    shareImagePages.missing,
  );
  onPages(
    "The image shown when the page is shared is a reference image, which is never published",
    shareImagePages.reference,
  );
  onPages(
    "The page title template uses a value the site does not have yet (the site's name)",
    titlePages,
  );
  onPages(
    "A plugin added something to the page's head or sitemap that Caelo does not allow, so it was left out",
    pluginHeadPages,
  );
  onPages(
    "A plugin's default image for when the page is shared is not a published library image, so the page has none",
    pluginShareImagePages,
  );
  onPages(
    'A text contains markup that breaks the page around it, so parts after it may be missing (a "<" meant as text, say)',
    breakingPages,
  );
  onPages(
    "A plugin added structured data for search engines that Caelo does not allow, so it was left out",
    pluginStructuredDataPages,
  );
  onPages(
    "A plugin added a news or video sitemap entry that Caelo does not allow, so it was left out",
    pluginSitemapPages,
  );
  onPages(
    "Something that waits for visitors' consent (a video, a map, a booking widget) sits inside another section, where it cannot wait, so it was left out",
    withheldNestedPages,
  );
  const listed = [...others];
  for (const place of listed.slice(0, PLACES_LISTED)) lines.push(`${place} could not be rendered`);
  if (listed.length > PLACES_LISTED) lines.push(`and ${listed.length - PLACES_LISTED} more`);
  return lines;
}

/** The tool that repairs a failure and what to do with it, in the tool's terms. */
export interface RenderRepair {
  readonly tool: string;
  readonly hint: string;
}

const REFERENCE_REPAIR =
  "get_content_instance on the module's content, then set_content_instance_values_many with a valid { moduleId, contentInstanceId } reference or without the broken item";

/**
 * #1561 — how the AI repairs `{{page.props.<name>}}` when no page type of
 * the site declares `<name>`. Exported so the preview's next steps
 * (`inspect_page_render`) say the same as the Stage's report. The marker
 * does not say which form the module wrote, so the hint names both: the
 * rendering page's `page.props`, and `props` on a page a list iterates
 * (a query, breadcrumbs, children).
 *
 * @param mod the place in the AI's terms (`module "hero"`).
 */
export function pagePropUnknownHint(name: string, mod: string): string {
  return (
    `{{page.props.${name}}} (or {{props.${name}}} in a list of pages) in ${mod}: no page type of the site declares "${name}" (a typo, or a removed property). ` +
    "list_page_types shows each page type's properties: correct the name in the module HTML (update_modules_many), " +
    "or declare it on the page types that should show it (upsert_page_types_many). " +
    "A property another page type declares needs no guard: it is empty where a page's type lacks it."
  );
}

/**
 * #1717 — how the AI repairs a `{{page.*}}` marker (`page-prop-unknown`,
 * `page-key-unknown`, `page-path-unknown`, shared `lists/page-paths.ts`),
 * or undefined for any other marker. Shared by the Stage's report, the
 * audit's fix and `inspect_page_render`'s next steps.
 *
 * @param mod the place in the AI's terms (`module "hero"`).
 */
export function pageMarkerHint(marker: string, mod: string): string | undefined {
  const kind = renderFailureKind(marker);
  const body = renderFailureMarker(marker).slice(kind.length + 1);
  switch (kind) {
    case PAGE_PROP_UNKNOWN:
      return pagePropUnknownHint(body, mod);
    case PAGE_KEY_UNKNOWN:
      return (
        `{{page.${body}}} in ${mod}: the page has no key "${body}". It has ${Object.keys(PAGE_KEY_TYPES).join(", ")}; ` +
        "a page type's property is {{page.props.<name>}} (list_page_types). Correct the module HTML with update_modules_many."
      );
    case PAGE_PATH_UNKNOWN: {
      const { path, type } = parsePagePathUnknown(body);
      // #1727 — a property path comes from the rendering page or from a
      // page a list iterates; the marker does not say which, so the hint
      // names both forms.
      const inList =
        path === "props" || path.startsWith("props.")
          ? ` (or {{${path}.…}} in a list of pages, the same paths without "page.")`
          : "";
      return `{{page.${path}.…}}${inList} in ${mod}: page.${path} (${type.split("|").join(" or ")}) ${pageValueAnswers(path, type)}. Correct the module HTML with update_modules_many.`;
    }
    default:
      return undefined;
  }
}

/** The rules a value is refused with for where the page puts it (`context-*`, shared `template-contexts.ts`). */
const PLACEMENT_RULE_PREFIX = "context-";

/**
 * #1818 — how the AI repairs the parts of a page that do not end in plain
 * content, which make the page leave every plugin value on it raw: the
 * part, where it is, and the markup to rewrite in it.
 */
function openMarkupRepair(
  value: string,
  mod: string,
  parts: readonly MarkupLeftOpen[],
): RenderRepair {
  const [first] = parts;
  const others = parts.length > 1 ? ` ${parts.length - 1} more part(s) do the same.` : "";
  // The part, the markup and the fix first: a finding's hint is cut at 500
  // characters, and a list value's field path alone can take 150.
  const effect = `Until then every plugin value on this page stays raw, ${value} in ${mod} too.${others}`;
  if (first === undefined || first.part === "template") {
    return {
      tool: "propose_update_template",
      hint: `The page's template does not end in plain HTML content inside its layout: close what it leaves open from ${first?.markup ?? "(see inspect_page_render)"} (propose_update_template). ${effect}`,
    };
  }
  const name = `"${first.moduleSlug}" (${first.moduleId})`;
  if (first.part === "placeholder") {
    return {
      tool: "list_plugins",
      hint: `The placeholder shown for withheld module ${name} does not end in plain HTML content. That markup is the plugin's: tell the operator (list_plugins names the plugin that withholds it). ${effect}`,
    };
  }
  const where = first.nestedIn !== null ? ` (nested in "${first.nestedIn}")` : "";
  return {
    tool: "update_modules_many",
    hint: `Module ${name}${where} does not end in plain HTML content. Rewrite its markup from ${first.markup} with update_modules_many: close what it leaves open, or let each section wrap whole elements or attributes, after whitespace or a quote. ${effect}`,
  };
}

/**
 * #1787 — how the AI repairs a plugin's value refused for where the page
 * puts it (`context-*`): the module's markup, the page's other modules, or
 * the layout's slot, never the plugin's data; null for any other rule.
 *
 * @param mod the place in the AI's terms (`module "cookie-banner"`).
 * @param leftOpen #1818 — for `context-open-markup`, the parts of the page
 *   that do not end in content, when the render named them.
 */
export function placementRefusalRepair(
  body: string,
  mod: string,
  leftOpen: readonly MarkupLeftOpen[] = [],
): RenderRepair | null {
  const { plugin, field, rule } = parsePluginValueRefused(body);
  if (!rule.startsWith(PLACEMENT_RULE_PREFIX)) return null;
  const value = `the plugin "${plugin}"'s ${field} value`;
  if (rule === OPEN_MARKUP_RULE && leftOpen.length > 0) {
    return openMarkupRepair(value, mod, leftOpen);
  }
  // #1822 — the render put the value elsewhere than Caelo's reading of the
  // markup did: a shape the reading gets wrong, never the plugin's data.
  if (rule.startsWith(RENDERED_REPEATED_RULE_PREFIX)) {
    const name = rule.slice(RENDERED_REPEATED_RULE_PREFIX.length);
    return {
      tool: "update_modules_many",
      hint: `${mod} writes the attribute ${name} twice in one tag (twice in its markup, or inside a section that repeats it), and a browser keeps only the first, so ${value} in the second is dropped and Caelo leaves it raw. Write ${name} once per tag (update_modules_many): put what repeats inside its value (${name}="{{#items}}{{label}} {{/items}}") or the section around the whole element.`,
    };
  }
  // #1823 review — a URL: the rule it broke and what a valid value is.
  const validUrl =
    "A valid value is a path of this site (/de/kontakt/) or an https:, http:, mailto: or tel: address";
  if (rule === `${RENDERED_RULE_PREFIX}url-protocol-relative`) {
    return {
      tool: "update_modules_many",
      hint: `${mod} puts ${value} in a URL right after a / of its markup, and with the value empty (or starting with /) the URL starts with //, a link to another host (/{{lang}}/kontakt/ with an empty lang is //kontakt/), so Caelo leaves it raw. Give the field a non-empty default, or move the placeholder out of the path's start (update_modules_many).`,
    };
  }
  if (rule === `${RENDERED_RULE_PREFIX}url-scheme`) {
    return {
      tool: "update_modules_many",
      hint: `${mod} renders a URL holding ${value} that starts with a scheme no link may have (javascript:, data:), so Caelo leaves it raw. ${validUrl}; if the scheme is the plugin's, it is the plugin's data (get_plugin), and if it is the markup's text before the placeholder, rewrite that (update_modules_many).`,
    };
  }
  if (rule === `${RENDERED_RULE_PREFIX}url-characters`) {
    return {
      tool: "get_plugin",
      hint: `${mod} renders ${value} inside a <noscript> URL, where a visitor without JavaScript follows it, and it holds a space, a quote or a control character no URL may hold, so Caelo leaves it raw. ${validUrl}, with every space written as %20: that is the plugin's data (get_plugin).`,
    };
  }
  if (rule === `${RENDERED_RULE_PREFIX}url`) {
    return {
      tool: "update_modules_many",
      hint: `${mod} renders ${value} inside a URL attribute (href, src, …) where Caelo reads the markup as text or another attribute, so the value was never held to the link rule and Caelo leaves it raw. Write the placeholder as the attribute's value with no section or {{! }} tag inside that tag (href="{{…}}", update_modules_many). ${validUrl}.`,
    };
  }
  if (rule === `${RENDERED_RULE_PREFIX}unquoted-empty`) {
    return {
      tool: "update_modules_many",
      hint: `${mod} puts ${value} in an unquoted attribute with more of the tag right after it: empty, it is written "" and what follows becomes a new attribute (or, after a /, closes an SVG element), so Caelo leaves it raw. Quote the attribute (title="{{…}}") or put a space after the placeholder (update_modules_many).`,
    };
  }
  if (rule.startsWith(RENDERED_RULE_PREFIX)) {
    const where = rule.slice(RENDERED_RULE_PREFIX.length);
    return {
      tool: "update_modules_many",
      hint: `${mod} renders ${value} somewhere else than its markup reads (${where === "nested" ? "a nested module outside plain content" : where}), so Caelo leaves it raw. Markup that does this: a section or {{! }} tag inside a tag or a {{{…}}}, a repeated block that leaves an element open, a section over no field, an empty value before />. Rewrite it (update_modules_many) so each section wraps whole elements or attributes.`,
    };
  }
  switch (rule) {
    case "context-conditional-markup":
      return {
        tool: "update_modules_many",
        hint: `${mod} puts ${value} after a section, comment or partial that may reshape the markup after it, so Caelo leaves it raw. Rewrite that markup (update_modules_many): a section wraps whole elements ({{#a}}<li>…</li>{{/a}}), text in one quoted attribute value, or whole attributes in a start tag (<input {{#a}}checked{{/a}}>); it never cuts into a tag or attribute name, an unquoted value or a comment.`,
      };
    case OPEN_MARKUP_RULE:
      return {
        tool: "inspect_page_render",
        hint: `Caelo leaves every plugin value on this page raw, ${value} in ${mod} too: a module on it, or its template, does not end in plain HTML content in every render. inspect_page_render shows that markup as endsOutsideContent: close what it leaves open (<script>, <style>, <textarea>, <select>, <svg>, a comment or tag), or make its section wrap whole elements or attributes (update_modules_many).`,
      };
    case SLOT_PLACEMENT_RULE:
      return {
        tool: "move_module",
        hint: `${mod} stands in a slot of the layout or template that a browser does not read as plain HTML content (inside <noscript>, <svg>, a <select> or a comment), so Caelo leaves its plugin values raw. Place the module in a block in plain content (move_module), or move that <caelo-slot> there (propose_update_layout, propose_update_template).`,
      };
    case "context-form-target":
      // #1817 — a same-origin path may stand there, as the whole target.
      return {
        tool: "update_modules_many",
        hint: `${mod} puts ${value} into a form's target beside other text or in a section, so Caelo leaves it raw. A plugin's value may only be the whole target, a path of this site: write action="{{…}}" alone (update_modules_many), e.g. a per-language site text holding /de/suche/.`,
      };
    case NESTED_PLACEMENT_RULE:
      return {
        tool: "update_modules_many",
        hint: `${mod} places a nested module outside plain HTML element content (in an attribute, raw text, SVG, a <select>, or after markup a section can change), so Caelo leaves the plugin values inside it raw. Put the {{>…}} or the module list between elements, with update_modules_many.`,
      };
    default:
      return {
        tool: "update_modules_many",
        hint: `${mod} puts ${value} where a plugin's value may never go (${rule}): an event handler, style, srcdoc, a script or style body, a tag or attribute name, <meta>, <base>, an SVG animation, a URL loaded as code, or after a scheme like javascript:. Caelo leaves it raw. Move the placeholder into text or a quoted attribute (title, href) with update_modules_many.`,
      };
  }
}

/**
 * #1708 — how the AI repairs a module a plugin withholds (a consent-gated
 * embed) that sits inside another module's field, where no gate can hold
 * it. Shared by the Stage's report, the audit's fix, `inspect_page_render`'s
 * next steps and the write tools' hint, so all four say the same.
 *
 * @param mod the module whose field holds it, in the AI's terms (`module "hero"`).
 * @param slug the withheld module's slug, when the caller knows it (the
 *   marker carries only its id).
 */
export function nestedModuleWithheldHint(
  f: NestedModuleWithheld,
  mod: string,
  slug?: string,
): string {
  const what = slug === undefined ? `Module ${f.moduleId}` : `Module "${slug}" (${f.moduleId})`;
  return (
    `${what} is in a field of ${mod}, but plugin "${f.pluginSlug}" withholds it until visitors consent (${f.reason}). Only a module placed on the page directly can wait for consent: nested, it is left out and Publish live is refused. ` +
    "Move it onto the page (add_module next to that module; set_content_instance_values_many removes it from the field). " +
    "Allowing its vendor is no way around this."
  );
}

/**
 * #1729 — how the AI handles a value a plugin handed a page that the host
 * refused (`plugin-value-refused:<plugin>.<source>.<field>:<rule>`, shared
 * `lists/plugin-values.ts`): the plugin's data, or (#1787) where the
 * module puts it ({@link placementRefusalRepair}).
 *
 * @param mod the place in the AI's terms, for a refusal by placement.
 * @param leftOpen #1818 — the parts of the page that do not end in content,
 *   for a refusal by `context-open-markup`.
 */
export function pluginValueRefusedHint(
  body: string,
  mod = "a module on this page",
  leftOpen: readonly MarkupLeftOpen[] = [],
): string {
  const placement = placementRefusalRepair(body, mod, leftOpen);
  if (placement !== null) return placement.hint;
  const { plugin, source, field, rule } = parsePluginValueRefused(body);
  // #1729 (§6.2) — the head and sitemap vocabulary, and share images.
  if (source === PLUGIN_HEAD_POINT) {
    return (
      `The plugin "${plugin}" added a ${field} to the page's head or sitemap that Caelo refuses (${rule}). Allowed: link rel="alternate" hreflang naming a page of this view by pageId (core builds the URL), meta og:locale/og:locale:alternate, a language, sitemap exclude/alternates by pageId; 20 per page, 1 MB per answer. ` +
      "Fix the plugin (submit_plugin), or bug_report for one shipped with Caelo. Tell the operator."
    );
  }
  if (source === PLUGIN_SHARE_IMAGES_POINT) {
    return (
      `The plugin "${plugin}" names a default share image Caelo refuses (${rule}): it must be an existing library image. The page shows none until fixed. ` +
      "Set another with the plugin's tool (get_plugin lists them), or give the page its own image with set_page_seo_many (ogImageAssetId from find_media). Tell the operator."
    );
  }
  // #1753, #1761 — the page's own record is too large to ask any plugin about.
  if (
    rule === RECORD_TOO_LARGE_RULE &&
    (source === PLUGIN_STRUCTURED_DATA_POINT || source === PLUGIN_SITEMAP_ENTRIES_POINT)
  ) {
    const what =
      source === PLUGIN_STRUCTURED_DATA_POINT
        ? "its structured data"
        : "its news or video sitemap entry";
    return (
      `The page's data (its properties and the pages they name) is more than one plugin call carries (about 1 MB), so the plugin "${plugin}" was not asked about it and ${what} is missing. ` +
      "Shorten its longest property values (update_pages_many). Tell the operator."
    );
  }
  // #1753 — the page's JSON-LD graph: typed nodes, never free JSON.
  if (source === PLUGIN_STRUCTURED_DATA_POINT) {
    const refs = /^(ref-unknown|ref-dangling|id-taken|id-reserved)$/.test(rule)
      ? " A reference must name a node of this page, a core node (organization, website, webpage, breadcrumb) or a node of a page the answer names; one node per @id."
      : rule === "page-unknown"
        ? " A page it names must be a published page of this site: a draft or deleted page has no address."
        : "";
    return (
      `The plugin "${plugin}" added structured data (${field}) that Caelo refuses (${rule}); the page's JSON-LD graph leaves that part out.${refs} ` +
      pluginDataFix(
        plugin,
        "the page type's schema mapping (seo's get_schema_mapping) and the page properties it reads",
      )
    );
  }
  // #1761 — news and video sitemap entries.
  if (source === PLUGIN_SITEMAP_ENTRIES_POINT) {
    if (rule === "site-name-unset") {
      return (
        `The plugin "${plugin}" lists this page in the news sitemap, which names the publication, but the site has no name. ` +
        "Set it with set_site_identity (siteName). Tell the operator."
      );
    }
    return (
      `The plugin "${plugin}" gave the page a ${field} sitemap entry Caelo refuses (${rule}): addresses must be https or http on another site, thumbnails library images, titles and descriptions plain text. The sitemap leaves the entry out. ` +
      pluginDataFix(
        plugin,
        "the page properties its video mapping reads (seo's get_schema_mapping)",
      )
    );
  }
  if (source === "list-resolve" && MARKUP_RULE_RE.test(rule)) {
    return `The plugin "${plugin}" translated the list text ${field} with markup its source does not have (${rule}). ${listOverlayMarkupFix(plugin)}`;
  }
  const where =
    source === "list-resolve"
      ? `the translated value at ${field} (its list-resolve overlay)`
      : source === "content-variants"
        ? `the ${field} value of its content variant`
        : `a ${field} value in its list source ${source}`;
  // A translation keeps the stored content's markup: the source is what to rewrite.
  const fix =
    source === "content-variants" && /^(element|attribute)-/.test(rule)
      ? "A translation keeps the stored markup: rewrite the stored richtext as prose and translate it again, or fix the plugin's row. Tell the operator."
      : "It is the plugin's data, not the module's: fix the row it comes from, or submit a corrected plugin version (submit_plugin). Tell the operator.";
  // #1817 — a form's target: only a path of this site, whatever the field's type.
  const allowed =
    rule === "url-not-same-origin"
      ? "a form's target may only be a path of this site (/de/suche/), never another address. "
      : "richtext may hold only prose (p, a, strong, em, lists, h2-h6, blockquote, code, br, span; no on* or style), links only https, http, mailto, tel or a page, media only library images. ";
  return `The plugin "${plugin}" handed the page ${where} that Caelo refuses (${rule}): ${allowed}${fix}`;
}

/** The prose rules a translated rich text breaks with markup of its own (`richtextProblem`). */
const MARKUP_RULE_RE = /^(element|attribute|end-tag)-|^richtext-/;

/**
 * #1819 — a list text's translation with markup its core source does not
 * have. A translation that keeps the source's markup passes (the host's
 * rule, `pluginOverlayValue`), so the translation is redone; markup of its
 * own per language cannot come from an overlay, and the hint names the
 * two ways that work.
 */
function listOverlayMarkupFix(plugin: string): string {
  const again =
    plugin === "international-site"
      ? "translate_chrome for that language redoes it on the source's markup"
      : "redo the plugin's translation on the source's markup";
  return `A translation may change only its words: ${again}. Another graphic per language: a media library image, or a page property or module field (each language page holds its own). Tell the operator.`;
}

/** The fix for a part a plugin derives from the site's data: the shipped seo plugin reads the page, any other is its author's to fix. */
function pluginDataFix(plugin: string, seoReads: string): string {
  return plugin === "seo"
    ? `Check ${seoReads}; bug_report when they are right. Tell the operator.`
    : "Fix the plugin (submit_plugin), or bug_report for one shipped with Caelo. Tell the operator.";
}

/** What the value at `page.<path>` of type `type` answers, for {@link pageMarkerHint}. */
function pageValueAnswers(path: string, type: string): string {
  const tag = `{{page.${path}}}`;
  if (type === "props") {
    return "holds the page type's properties: write {{page.props.<name>}} with a name list_page_types shows";
  }
  if (type === "terms") {
    return "holds the page's vocabularies: iterate {{#page.terms.<vocabulary slug>}}{{name}}{{/page.terms.<vocabulary slug>}} with a slug list_lists shows";
  }
  if (type === "term" || type === "list") {
    return `is a list of entries: iterate it with {{#page.${path}}}{{name}}{{/page.${path}}}`;
  }
  if (type === "page") {
    return `is a list of the pages it names: iterate it with {{#page.${path}}}<a href="{{link}}">{{title}}</a>{{/page.${path}}}`;
  }
  const paths = [...new Set(type.split("|").flatMap((t) => PAGE_VALUE_PATHS[t] ?? []))];
  const select = type.split("|").includes("select")
    ? `, or the option flag {{#page.${path}_<option>}}`
    : "";
  return paths.length === 0
    ? `has no paths: write ${tag}${select}`
    : `answers ${tag} and ${paths.map((p) => `{{page.${path}.${p}}}`).join(", ")}${select}`;
}

/**
 * How the AI repairs one failure. The markers are the engine's (shared
 * template-engine.ts names them); a kind without its own entry gets the
 * content repair, which shows the stored value first.
 */
export function renderRepairOf(
  f: Pick<RenderFailure, "reason" | "moduleSlug" | "markupLeftOpen">,
): RenderRepair {
  const marker = renderFailureMarker(f.reason);
  const kind = renderFailureKind(f.reason);
  const path = marker.slice(kind.length + 1);
  const mod = f.moduleSlug ? `module "${f.moduleSlug}"` : "the module";
  const media = parseMediaFailureMarker(marker);
  if (media !== null) return mediaRepair(media);
  const reference = parseMediaReferenceMarker(marker);
  if (reference !== null) return mediaReferenceRepair(reference);
  const og = parseOgImageFailureMarker(marker);
  if (og !== null) return shareImageRepair(og);
  const withheld = parseNestedModuleWithheldMarker(marker);
  if (withheld !== null)
    return { tool: "add_module", hint: nestedModuleWithheldHint(withheld, mod) };
  const variable = parseSeoTitleVariableMarker(marker);
  if (variable !== null) {
    return {
      tool: variable === "site_name" ? "set_site_identity" : "set_page_type_seo_many",
      hint:
        variable === "site_name"
          ? "The title template uses {site_name}, and the site has no name: set it with set_site_identity({siteName}), or drop {site_name} from the template (set_page_type_seo_many; get_page_seo names the template)."
          : `The title template uses {${variable}}, which has no value on this page: fix the template with set_page_type_seo_many (get_page_seo names it).`,
    };
  }
  if (isLinkFailureMarker(marker)) {
    return {
      tool: "check_links",
      hint: "check_links names the place of this link and the tool that repairs it: point it at an existing page or file, or remove it.",
    };
  }
  switch (kind) {
    case "plugin-list-unavailable":
    case "list-source-unavailable":
      return {
        tool: "list_plugins",
        hint: `${mod} iterates a list a plugin offers, and that plugin is not running: the operator activates it again at Settings → Plugins, or remove the module from the page (remove_module_from).`,
      };
    case "field-path-unknown":
      return {
        tool: "update_modules_many",
        hint: `{{${path}}} in ${mod} is a path its field cannot answer: a link field has {{f}}, {{f.href}}, {{f.target}} and {{f.title}}, and a link's text is a text field of its own. Declare one, use it in the HTML instead, and set its value on each placement (get_content_instance shows the stored one).`,
      };
    case "field-value-empty":
      return {
        tool: "set_content_instance_values_many",
        hint: `The link field behind {{${path}}} in ${mod} has no value: set it, or wrap that markup in {{#field}}…{{/field}} with update_modules_many.`,
      };
    case "field-value-malformed":
      return {
        tool: "set_content_instance_values_many",
        hint: `The link field ${path} in ${mod} holds no link: set it to a URL or { href, target? } (get_content_instance shows what is stored).`,
      };
    case "list-missing":
      // #1754 — a page property names a page that was deleted.
      if (path.startsWith("page/")) {
        return {
          tool: "update_pages_many",
          hint: `A page property shown by ${mod} names a deleted page (${path.slice("page/".length)}): give the page that holds it another page there, or remove the deleted one from the property (update_pages_many properties).`,
        };
      }
      return { tool: "set_content_instance_values_many", hint: `${REFERENCE_REPAIR}.` };
    case PAGE_PROP_UNKNOWN:
      return {
        tool: "list_page_types",
        hint: pagePropUnknownHint(path, mod),
      };
    case PAGE_KEY_UNKNOWN:
    case PAGE_PATH_UNKNOWN:
      return { tool: "update_modules_many", hint: pageMarkerHint(marker, mod) as string };
    case PLUGIN_VALUE_REFUSED: {
      const placement = placementRefusalRepair(path, mod, f.markupLeftOpen);
      if (placement) return placement;
      const { source, rule } = parsePluginValueRefused(path);
      // #1761 — the one refusal the site's own settings repair, not the plugin.
      const { plugin } = parsePluginValueRefused(path);
      const tool =
        source === PLUGIN_SITEMAP_ENTRIES_POINT && rule === "site-name-unset"
          ? "set_site_identity"
          : rule === RECORD_TOO_LARGE_RULE
            ? "update_pages_many"
            : // #1819 — a list text translated with markup of its own.
              source === "list-resolve" &&
                MARKUP_RULE_RE.test(rule) &&
                plugin === "international-site"
              ? "translate_chrome"
              : "get_plugin";
      return { tool, hint: pluginValueRefusedHint(path, mod) };
    }
    case VALUE_BREAKS_MARKUP:
      return valueBreaksMarkupRepair(path, mod);
    case TEMPLATE_UNPARSEABLE:
      // #1875 — the module renders as nothing until its HTML parses again.
      return {
        tool: "update_modules_many",
        hint: `The HTML of ${mod} cannot be read as a template (${path}), so it shows nothing: close the section or tag it names, or remove it.`,
      };
    default:
      return { tool: "set_content_instance_values_many", hint: `${REFERENCE_REPAIR}.` };
  }
}

/**
 * Where a media URL on a page is written, and the tools that rewrite it.
 * Kept short: a finding's hint is cut at 500 characters (findings.ts) and
 * names up to three media URLs before this, the most important text first.
 */
const MEDIA_WRITTEN_IN =
  "in the module content (set_content_instance_values_many) or HTML (update_modules_many) that holds it (inspect_page_render lists the page's modules)";

/** #1600 — how the AI repairs a media reference the build could not publish. */
function mediaRepair(media: MediaFailure): RenderRepair {
  const url = mediaUrlForRef(media.ref, media.variant);
  if (media.variants === null) {
    return {
      tool: "find_media",
      hint: `${url} names no image in the media library (deleted, or never uploaded): replace it with the url of an image from find_media, or remove it, ${MEDIA_WRITTEN_IN}.`,
    };
  }
  const instead = replacementMediaUrls(media.ref, media.variants);
  const write =
    instead.length === 0
      ? "point it at another image from find_media"
      : `write ${instead.join(" or ")} instead`;
  // The marker does not say whether the source is wide enough for the size:
  // when it is (a ladder an older pipeline left incomplete), regenerating
  // repairs the image without touching the page.
  return {
    tool: "set_content_instance_values_many",
    hint: `${url} names size "${media.variant}", which this image does not have (it has: ${media.variants.join(", ") || "none"}): ${write}, ${MEDIA_WRITTEN_IN}; regenerate_media_variants makes a size the source is wide enough for.`,
  };
}

/** #1719 — how the AI repairs a reference image a page shows (#531). */
function mediaReferenceRepair(f: MediaReferenceFailure): RenderRepair {
  const url = mediaUrlForRef(f.ref, f.variant);
  return {
    tool: "find_media",
    hint: `${url} is a reference image (a guide for image generation and editing), which is never published: replace it with a library image from find_media, ${MEDIA_WRITTEN_IN}; or, if the operator wants this image on the page, mark it a library image with set_media_visibility_many.`,
  };
}

/**
 * #1719 — how the AI repairs a share image the build could not publish, by
 * the level that chose it (#1452): the page's own (pages SEO), its
 * language's default (a plugin's setting) or the site default (the theme).
 */
function shareImageRepair(f: OgImageFailure): RenderRepair {
  const what =
    f.problem === "missing"
      ? "was deleted or has no image file (regenerate_media_variants re-makes the files of an image that still has its original)"
      : "is a reference image, which is never published (set_media_visibility_many makes it a library image, if the operator wants it shown)";
  switch (f.source) {
    case "page":
      return {
        tool: "set_page_seo_many",
        hint: `The page's own share image (og:image, media ${f.assetId}) ${what}. Set ogImageAssetId to a library image from find_media with set_page_seo_many, or to null so the language or site default applies.`,
      };
    case "language":
      return {
        tool: "list_plugins",
        hint: `The page's language default share image (og:image, media ${f.assetId}) ${what}. Set another one with the tool of the plugin that sets language defaults (list_plugins, then get_plugin for its tools), or give the page its own image with set_page_seo_many (ogImageAssetId from find_media).`,
      };
    case "site":
      return {
        tool: "set_theme_asset",
        hint: `The site's default share image (og:image, media ${f.assetId}) ${what}. Bind a library image from find_media to the theme slot socialShare with set_theme_asset, or clear the slot; a page with its own image (set_page_seo_many) is not affected.`,
      };
  }
}

/** Each distinct repair once, in the order the failures need them. */
function repairHints(failures: readonly RenderFailure[]): string {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const f of failures) {
    const r = renderRepairOf(f);
    const key = `${r.tool}|${renderFailureKind(f.reason)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(`${renderFailureKind(f.reason)}: ${r.tool} — ${r.hint}`);
    if (hints.length >= 5) break;
  }
  return hints.join(" ");
}

/** The technical lines, bounded, with the rest counted. */
function technicalLines(failures: readonly RenderFailure[], total: number): string {
  const listed = failures
    .slice(0, LINES_LISTED)
    .map((f) => f.line)
    .join("; ");
  const more = total > LINES_LISTED ? `; …and ${total - LINES_LISTED} more` : "";
  return `${listed}${more}`;
}

/**
 * #1604 — what a Stage's run records of the content it could not render;
 * null when the build rendered everything.
 *
 * @param total how many failures the build had (the list may be cut).
 */
export function stagedRenderReport(
  failures: readonly RenderFailure[],
  total: number,
): RenderReport | null {
  if (total === 0 || failures.length === 0) return null;
  const spots = total === 1 ? "1 spot" : `${total} spots`;
  return {
    total,
    failures: [...failures],
    operatorText:
      `Staged, but ${spots} could not be rendered and show${total === 1 ? "s" : ""} on staging as the editor preview shows ${total === 1 ? "it" : "them"}: ${operatorPlaces(failures).join("; ")}. ` +
      "Publish live is blocked until they are repaired: ask the AI to repair them, then Stage again.",
    aiText:
      `The staging build could not render ${spots}; staging shows them as the editor preview does, and Publish live refuses this Stage until they are repaired: ${technicalLines(failures, total)}. ` +
      `Repair: ${repairHints(failures)} Then stage_changes again; get_quality_audit lists each as a render/* finding.`,
  };
}

/**
 * #1604 — why Publish live refuses a run with a render report, for the
 * operator: what could not be rendered and the next step. The AI reads the
 * report's `aiText` alongside it.
 */
export function publishBlockedByRender(report: RenderReport): string {
  const spots = report.total === 1 ? "1 spot" : `${report.total} spots`;
  return (
    `Publish live is blocked: the staged build has ${spots} it could not render, and Publish live would copy ${report.total === 1 ? "it" : "them"} live as ${report.total === 1 ? "it is" : "they are"} — ${operatorPlaces(report.failures).join("; ")}. ` +
    "Ask the AI to repair them, then Stage again. Accepting a quality finding or publishing anyway does not apply to these."
  );
}

/** A Caelo bug a stopped build names and files (#901). */
export interface RenderFault {
  readonly title: string;
  readonly expected: string;
}

/**
 * The text of a stopped build.
 *
 * @returns `operator`: titles, paths and places only; `ai`: the failures as
 *   the generator named them, with the tools that repair them; `caeloFault`:
 *   set when the failures include a Caelo bug — a production build's link
 *   the check before it should have refused, or a render without its context;
 *   `nextAction`: the error's next step for the AI (#1718,
 *   {@link renderRepairTools}).
 */
export function describeRenderFailures(failures: readonly RenderFailure[]): {
  readonly operator: string;
  readonly ai: string;
  readonly caeloFault: RenderFault | null;
  readonly nextAction: { readonly tool: string; readonly reason: string };
} {
  const lines = operatorPlaces(failures);
  const contextless = failures.some((f) => isCaeloFaultMarker(f.reason));
  const links = failures.some((f) => isLinkFailureMarker(renderFailureMarker(f.reason)));
  const caeloFault: RenderFault | null = contextless
    ? {
        title: "A build rendered content without what the renderer needs",
        expected:
          "Every render has its link resolver, nested renderer and list context; such a marker is never legitimate output.",
      }
    : links
      ? {
          title: "The link check and the build disagreed about a link",
          expected:
            "The reference check before a build reports every link the build cannot render, in the same language view.",
        }
      : null;
  const next = contextless
    ? "This is a Caelo bug, not something in the site: it has been reported."
    : links
      ? "This is a Caelo bug: the check before the build should have caught this, and it has been reported."
      : "The editor preview flags the same spots; ask the AI to repair them, then build again.";
  const tools = renderRepairTools(failures);
  const ai =
    `The generator refused the build: ${technicalLines(failures, failures.length)}. ` +
    `Repair: ${repairHints(failures)} Then build again.` +
    (tools.length > 1 ? ` Tools these repairs need, most needed first: ${tools.join(", ")}.` : "") +
    (caeloFault ? ` File it with bug_report: ${caeloFault.title.toLowerCase()}.` : "");
  return {
    operator: `The build stopped: ${lines.join("; ")}. ${next}`,
    ai,
    caeloFault,
    nextAction: { tool: firstTool(tools), reason: ai },
  };
}

/** The most needed tool; a stopped build has at least one failure, so at least one tool. */
function firstTool(tools: readonly string[]): string {
  const [first] = tools;
  if (first === undefined)
    throw new Error("describeRenderFailures: a stopped build names no failure");
  return first;
}

/**
 * #1718 — the tools a stopped build's failures need, by how many failures
 * of each kind there are (most first; a tie keeps the order the build
 * named them in): each kind's {@link renderRepairOf} tool, `check_links`
 * for a link, and `bug_report` for a render without its context (a Caelo
 * bug no content edit repairs). Counted per kind and tool: a share image's
 * tool follows the level that chose it (#1719), so one kind can need two.
 */
export function renderRepairTools(failures: readonly RenderFailure[]): string[] {
  const byKind = new Map<string, { tool: string; count: number }>();
  for (const f of failures) {
    const tool = isCaeloFaultMarker(f.reason) ? "bug_report" : renderRepairOf(f).tool;
    const key = `${renderFailureKind(f.reason)}|${tool}`;
    const hit = byKind.get(key) ?? { tool, count: 0 };
    hit.count += 1;
    byKind.set(key, hit);
  }
  const ranked = [...byKind.values()].sort((a, b) => b.count - a.count);
  return [...new Set(ranked.map((k) => k.tool))];
}
