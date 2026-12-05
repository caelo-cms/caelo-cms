// SPDX-License-Identifier: MPL-2.0

/**
 * #1950: a control that only works with JavaScript waits until the page is
 * hydrated (`lib/hydration.svelte.ts`). The UI wrappers do it themselves;
 * this test finds the raw controls in routes and components that do not, and
 * checks that the wrappers and the root layout keep doing their part.
 *
 * A raw control counts as JavaScript-only when nothing else makes it work:
 * - a `<button>` with an event handler, unless it submits or resets a form;
 * - a `<select>` without a `name` (no form posts it);
 * - an `<input>` or `<textarea>` without a `name` whose `oninput` /
 *   `onchange` feeds state;
 * - any other HTML element (also `<svelte:element>`) with `onclick` /
 *   `onkeydown`, except a link with an `href`, which navigates without
 *   JavaScript;
 * - every submit control of a form that asks for confirmation first
 *   (`use:confirmSubmit`) or that only its `onsubmit` sends (no
 *   `method="post"`): before hydration the first would post without asking,
 *   the second would do nothing.
 * Such a control must call `untilHydrated(` (in its `disabled` or
 * `aria-disabled`).
 *
 * Two kinds are wrong whatever they carry, because Svelte sets their state
 * back from the page when it hydrates, which undoes what was entered before:
 * - a named field with a one-way `checked={…}` or `value={…}`: use
 *   `defaultChecked` / `defaultValue`, or `bind:checked` / `bind:group` /
 *   `bind:value`, which keep what was entered;
 * - a named `<select>` with `value=` / `bind:value`: use the `Select`
 *   wrapper, which takes over an option picked before hydration.
 *
 * Also wrong: bits-ui used directly instead of through `lib/components/ui`.
 *
 * The rules go by what a control is, not by where it renders: inside a menu
 * or a dialog that only the browser renders the gate is a no-op, and a
 * component that is browser-only today can be server-rendered tomorrow.
 * Drags (pointer handlers, `use:dndzone`) are not checked: without
 * JavaScript there is no drag at all, and tests wait for `html[data-hydrated]`.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";

const SRC = join(import.meta.dir, "..");
const UI = "lib/components/ui/";
const GATE = /untilHydrated\(/;

/**
 * Files that use bits-ui directly, outside the UI wrappers, with the reason.
 * Each one must gate its controls itself.
 */
const BITS_UI_OUTSIDE_WRAPPERS: Record<string, string> = {
  // The live-edit page search: a Combobox whose items are search results,
  // which the generic Combobox wrapper does not support.
  "lib/components/edit/PageSearch.svelte": "search-result combobox",
};

/**
 * Forms that ask before they post but hold no submit button themselves: a
 * button elsewhere names them with `form=`. Value: the file of that button,
 * which must carry the gate.
 */
const SUBMITTED_ELSEWHERE: Record<string, string> = {
  // One hidden discard form per chat; the button is in each chat's row.
  "routes/(authed)/content/changes/+page.svelte": "lib/components/edit/DraftChatList.svelte",
};

interface Attr {
  /** Attribute or directive name; for `{name}` shorthand, the identifier. */
  name: string;
  /** Raw value text (quoted or `{…}`), or null for a bare or shorthand attribute. */
  value: string | null;
  shorthand: boolean;
}

interface Tag {
  name: string;
  /** The whole opening tag, from `<` to `>`. */
  text: string;
  start: number;
  end: number;
  attrs: Attr[];
}

/**
 * Blanks every block from `open` to the next `close` (case-insensitive), but
 * keeps its newlines so line numbers stay right. Plain index search rather
 * than a regular expression: this reads `.svelte` sources, it filters
 * nothing a browser renders.
 */
function blankBlocks(src: string, open: string, close: string): string {
  const lower = src.toLowerCase();
  let out = "";
  let from = 0;
  for (let start = lower.indexOf(open, from); start >= 0; start = lower.indexOf(open, from)) {
    // `<script` must not be the start of a longer name (`<ScriptEditor`).
    if (open !== "<!--" && /[\w-]/.test(lower[start + open.length] ?? "")) {
      out += src.slice(from, start + open.length);
      from = start + open.length;
      continue;
    }
    const closeAt = lower.indexOf(close, start + open.length);
    const end = closeAt < 0 ? src.length : closeAt + close.length;
    out += src.slice(from, start) + src.slice(start, end).replace(/[^\n]/g, " ");
    from = end;
  }
  return out + src.slice(from);
}

/** Markup only: script and style blocks and comments blanked. */
function markup(src: string): string {
  let out = blankBlocks(src, "<script", "</script>");
  out = blankBlocks(out, "<style", "</style>");
  return blankBlocks(out, "<!--", "-->");
}

/** Index after the string literal that starts at `i` (`"`, `'` or a template literal). */
function skipString(src: string, i: number): number {
  const quote = src[i];
  let k = i + 1;
  while (k < src.length) {
    const c = src[k];
    if (c === "\\") k += 2;
    else if (c === quote) return k + 1;
    else if (quote === "`" && c === "$" && src[k + 1] === "{") k = skipExpression(src, k + 1);
    else k++;
  }
  return k;
}

/** Index after the `{…}` expression or block tag that starts at `i`, string-aware. */
function skipExpression(src: string, i: number): number {
  let depth = 0;
  let k = i;
  while (k < src.length) {
    const c = src[k];
    if (c === '"' || c === "'" || c === "`") {
      k = skipString(src, k);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return k + 1;
    k++;
  }
  return k;
}

/** Parses the attributes of the opening tag whose name ends at `i`; returns them and the tag end. */
function parseAttrs(src: string, i: number): { attrs: Attr[]; end: number } {
  const attrs: Attr[] = [];
  let k = i;
  while (k < src.length) {
    while (k < src.length && /\s/.test(src[k] ?? "")) k++;
    const c = src[k];
    if (c === undefined) break;
    if (c === ">") return { attrs, end: k + 1 };
    if (c === "/" && src[k + 1] === ">") return { attrs, end: k + 2 };
    if (c === "{") {
      const after = skipExpression(src, k);
      const inner = src.slice(k + 1, after - 1).trim();
      if (!inner.startsWith("...")) attrs.push({ name: inner, value: null, shorthand: true });
      k = after;
      continue;
    }
    const nameStart = k;
    while (
      k < src.length &&
      !/[\s=>]/.test(src[k] ?? "") &&
      !(src[k] === "/" && src[k + 1] === ">")
    )
      k++;
    const name = src.slice(nameStart, k);
    if (name === "") {
      k++;
      continue;
    }
    let value: string | null = null;
    if (src[k] === "=") {
      k++;
      const valueStart = k;
      const q = src[k];
      if (q === '"' || q === "'") {
        k++;
        while (k < src.length && src[k] !== q) k = src[k] === "{" ? skipExpression(src, k) : k + 1;
        k++;
      } else if (q === "{") {
        k = skipExpression(src, k);
      } else {
        while (k < src.length && !/[\s>]/.test(src[k] ?? "")) k++;
      }
      value = src.slice(valueStart, k);
    }
    attrs.push({ name, value, shorthand: false });
  }
  return { attrs, end: src.length };
}

/**
 * Opening tags of the markup. Svelte expressions and blocks between tags are
 * skipped whole (`{#if a<b}` is not a tag), and inside a tag `>` and `}` in
 * quoted values and string literals do not end anything.
 */
function* openingTags(src: string): Generator<Tag> {
  const head = /<([A-Za-z][\w.:-]*)/y;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "{") {
      i = skipExpression(src, i);
      continue;
    }
    if (c === "<") {
      head.lastIndex = i;
      const m = head.exec(src);
      if (m?.[1]) {
        const { attrs, end } = parseAttrs(src, i + m[0].length);
        yield { name: m[1], text: src.slice(i, end), start: i, end, attrs };
        i = end;
        continue;
      }
    }
    i++;
  }
}

const has = (tag: Tag, name: string) => tag.attrs.some((a) => a.name === name);
const attrValue = (tag: Tag, name: string) =>
  tag.attrs.find((a) => a.name === name)?.value?.replace(/^["']|["']$/g, "") ?? null;
/** Whether the tag handles one of `events` (`onclick=`, `{onclick}` or Svelte 4's `on:click`). */
const handles = (tag: Tag, events: RegExp) =>
  tag.attrs.some((a) =>
    a.name.startsWith("on:")
      ? events.test(a.name.slice(3).split("|")[0] ?? "")
      : /^on[a-z]+$/.test(a.name) && events.test(a.name.slice(2)),
  );
const ANY_EVENT = /^[a-z]+$/;
const VALUE_EVENT = /^(input|change)$/;
const CLICK_EVENT = /^(click|keydown|keyup|dblclick)$/;
/** A one-way, page-set attribute: `name={…}` or the `{name}` shorthand, not a literal. */
const oneWay = (tag: Tag, name: string) =>
  tag.attrs.some((a) => a.name === name && (a.shorthand || (a.value ?? "").includes("{")));
const NOT_A_FIELD = /^(hidden|submit|reset|button|image|file)$/;

/** The element a tag renders: `<svelte:element this="button">` is a button. */
function elementOf(tag: Tag): string | null {
  if (tag.name === "svelte:element") {
    const literal = attrValue(tag, "this");
    return literal && !literal.startsWith("{") ? literal.toLowerCase() : "svelte:element";
  }
  if (tag.name.startsWith("svelte:") || /^[A-Z]/.test(tag.name) || tag.name.includes("."))
    return null;
  return tag.name;
}

/** Why a raw control needs the gate, or null when it does not. */
function needsGate(tag: Tag): string | null {
  const element = elementOf(tag);
  if (element === null || element === "form") return null;
  const type = attrValue(tag, "type")?.toLowerCase() ?? null;
  switch (element) {
    case "button":
      return handles(tag, ANY_EVENT) && type !== "submit" && type !== "reset"
        ? "a button that only works through its handler"
        : null;
    case "select":
      return has(tag, "name") ? null : "a select no form posts";
    case "input":
    case "textarea":
      return handles(tag, VALUE_EVENT) && !has(tag, "name") && !NOT_A_FIELD.test(type ?? "")
        ? "a field whose handler feeds state"
        : null;
    case "a":
      return handles(tag, CLICK_EVENT) && !has(tag, "href") ? "a link without href" : null;
    default:
      return handles(tag, CLICK_EVENT) ? `a clickable <${element}>` : null;
  }
}

/** Why a raw control is wrong whatever gate it carries, or null. */
function resetByHydration(tag: Tag): string | null {
  const element = elementOf(tag);
  if (!has(tag, "name")) return null;
  if (element === "select" && (has(tag, "value") || has(tag, "bind:value"))) {
    return "a named select whose value Svelte sets: use the Select wrapper";
  }
  if (element !== "input" && element !== "textarea") return null;
  const type =
    attrValue(tag, "type")?.toLowerCase() ?? (element === "textarea" ? "textarea" : "text");
  if (NOT_A_FIELD.test(type)) return null;
  if (type === "checkbox" || type === "radio") {
    return oneWay(tag, "checked")
      ? "a one-way checked={…} is set back at hydration: use defaultChecked or bind:checked / bind:group"
      : null;
  }
  return oneWay(tag, "value")
    ? "a one-way value={…} is set back at hydration: use defaultValue or bind:value"
    : null;
}

/** Whether a tag is a submit control. */
function isSubmit(tag: Tag): boolean {
  const type = attrValue(tag, "type")?.toLowerCase() ?? null;
  if (tag.name === "Button") return type === "submit";
  const element = elementOf(tag);
  if (element === "button") return type === null || type === "submit";
  return element === "input" && (type === "submit" || type === "image");
}

interface Finding {
  where: string;
  why: string;
  tag: string;
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

/** Whether the file has a submit button that names its form (`form=`) and carries the gate. */
function gatedFormButtonIn(file: string): boolean {
  const body = markup(readFileSync(join(SRC, file), "utf8"));
  return [...openingTags(body)].some((t) => isSubmit(t) && has(t, "form") && GATE.test(t.text));
}

/** Every rule, for one `.svelte` source (`rel` is its path relative to `src/`). */
function scan(rel: string, src: string): Finding[] {
  const out: Finding[] = [];
  const body = markup(src);
  const report = (index: number, why: string, text: string) =>
    out.push({
      where: `${rel}:${lineOf(src, index)}`,
      why,
      tag: text.replace(/\s+/g, " ").slice(0, 120),
    });
  const tags = [...openingTags(body)];
  for (const tag of tags) {
    const why = needsGate(tag);
    if (why && !GATE.test(tag.text)) report(tag.start, why, tag.text);
    const reset = resetByHydration(tag);
    if (reset) report(tag.start, reset, tag.text);
    if (tag.name !== "form") continue;
    const confirmed = has(tag, "use:confirmSubmit");
    const jsOnly =
      handles(tag, /^submit$/) && (attrValue(tag, "method")?.toLowerCase() ?? "get") !== "post";
    if (!confirmed && !jsOnly) continue;
    const why2 = confirmed
      ? "a form that must ask before it posts"
      : "a form only its onsubmit handler sends";
    const elsewhere = SUBMITTED_ELSEWHERE[rel];
    if (elsewhere) {
      if (!gatedFormButtonIn(elsewhere)) report(tag.start, why2, tag.text);
      continue;
    }
    const closeAt = body.toLowerCase().indexOf("</form", tag.end);
    const close = closeAt < 0 ? body.length : closeAt;
    const submits = tags.filter((t) => t.start > tag.start && t.start < close && isSubmit(t));
    if (submits.length === 0) {
      // The submit is rendered from elsewhere (a snippet): the gate must be
      // passed into it from inside the form.
      if (!GATE.test(body.slice(tag.end, close))) report(tag.start, why2, tag.text);
    }
    for (const submit of submits) {
      if (!GATE.test(submit.text)) report(submit.start, `the submit of ${why2}`, submit.text);
    }
  }
  if (/from\s+["']bits-ui["']/.test(src)) {
    if (!(rel in BITS_UI_OUTSIDE_WRAPPERS)) {
      report(
        src.indexOf("bits-ui"),
        "bits-ui outside lib/components/ui",
        'import … from "bits-ui"',
      );
    } else if (!GATE.test(body)) {
      report(0, "bits-ui controls without the gate", rel);
    }
  }
  return out;
}

function findings(): Finding[] {
  const out: Finding[] = [];
  for (const path of new Glob("**/*.svelte").scanSync({ cwd: SRC, absolute: true })) {
    const rel = relative(SRC, path);
    if (rel.startsWith(UI)) continue;
    out.push(...scan(rel, readFileSync(path, "utf8")));
  }
  return out.sort((a, b) => a.where.localeCompare(b.where));
}

/** UI wrappers that gate their control, by file (relative to apps/admin/src). */
const GATED_WRAPPERS = [
  "button/button.svelte",
  "select/select.svelte",
  "input/input.svelte",
  "textarea/textarea.svelte",
  "toggle/toggle.svelte",
  "tabs/tabs-trigger.svelte",
  "popover/popover-trigger.svelte",
  "dropdown-menu/dropdown-menu-trigger.svelte",
  "dialog/dialog-trigger.svelte",
  "combobox/combobox.svelte",
];

/** The rules on a snippet: what they report, by reason. */
const probe = (html: string) => scan("probe.svelte", html).map((f) => f.why);

describe("hydration gate (#1950)", () => {
  it("every raw control that only works with JavaScript waits for hydration", () => {
    expect(findings()).toEqual([]);
  });

  it("the UI wrappers gate their controls", () => {
    for (const file of GATED_WRAPPERS) {
      expect({ file, gated: GATE.test(readFileSync(join(SRC, UI, file), "utf8")) }).toEqual({
        file,
        gated: true,
      });
    }
  });

  it("the trigger exports are the gated wrappers, not the bits-ui primitives", () => {
    for (const index of ["popover", "dropdown-menu", "dialog", "sheet"]) {
      const src = readFileSync(join(SRC, UI, index, "index.ts"), "utf8");
      expect({ index, primitive: /Primitive\.Trigger/.test(src) }).toEqual({
        index,
        primitive: false,
      });
    }
  });

  it("the root layout, and only it, marks the page hydrated", () => {
    const callers = [...new Glob("**/*.{svelte,ts}").scanSync({ cwd: SRC })].filter(
      (rel) =>
        !rel.endsWith(".test.ts") &&
        rel !== "lib/hydration.svelte.ts" &&
        /markHydratedAfterHydration\(\)/.test(readFileSync(join(SRC, rel), "utf8")),
    );
    expect(callers).toEqual(["routes/+layout.svelte"]);
  });

  it("the root layout keeps each of its own components in an error boundary", () => {
    // An error in a root component's mount effect would abort Svelte's
    // effect flush and skip the page's own mount effects, such as the
    // `use:confirmSubmit` action (hydration-mark.browser.ts).
    const body = markup(readFileSync(join(SRC, "routes/+layout.svelte"), "utf8"));
    const unguarded = [...openingTags(body)]
      .filter((t) => /^[A-Z]/.test(t.name))
      .filter((t) => {
        const open = body.lastIndexOf("<svelte:boundary onerror=", t.start);
        return open < 0 || body.lastIndexOf("</svelte:boundary>", t.start) > open;
      })
      .map((t) => t.name);
    expect(unguarded).toEqual([]);
  });

  it("finds the controls that need the gate", () => {
    expect(probe(`<button type="button" onclick={go}>Go</button>`)).toHaveLength(1);
    expect(probe(`<button type="button" {onclick}>Go</button>`)).toHaveLength(1);
    expect(probe(`<button type="button" on:click={go}>Go</button>`)).toHaveLength(1);
    expect(probe(`<button type="button" on:click|preventDefault={go}>Go</button>`)).toHaveLength(1);
    expect(probe(`<button type="button" disabled={untilHydrated()} {onclick}>Go</button>`)).toEqual(
      [],
    );
    expect(probe(`<button type="submit" onclick={go}>Go</button>`)).toEqual([]);
    expect(probe(`<select onchange={pick}></select>`)).toHaveLength(1);
    expect(probe(`<select name="kind"></select>`)).toEqual([]);
    expect(probe(`<input type="checkbox" checked={on} onchange={flip} />`)).toHaveLength(1);
    expect(probe(`<input type="checkbox" bind:checked={on} />`)).toEqual([]);
    expect(probe(`<input value={v} {oninput} />`)).toHaveLength(1);
    expect(probe(`<a href="/x" onclick={() => (open = false)}>x</a>`)).toEqual([]);
    expect(probe(`<tr role="button" onclick={() => (open = !open)}></tr>`)).toHaveLength(1);
    expect(probe(`<div onpointerdown={drag}></div>`)).toEqual([]);
    expect(probe(`<svelte:element this="button" type="button" onclick={go} />`)).toHaveLength(1);
    expect(probe(`<svelte:element this={tag} onclick={go} />`)).toHaveLength(1);
  });

  it("finds a named field whose state hydration sets back", () => {
    expect(probe(`<input type="checkbox" name="on" checked={on} />`)).toHaveLength(1);
    expect(probe(`<input type="radio" name="r" value="a" checked={r === "a"} />`)).toHaveLength(1);
    expect(probe(`<input name="title" value={title} />`)).toHaveLength(1);
    expect(probe(`<input name="title" {value} />`)).toHaveLength(1);
    expect(probe(`<input name="title" value="{title}" />`)).toHaveLength(1);
    expect(probe(`<input name="title" value="fixed" />`)).toEqual([]);
    expect(probe(`<textarea name="body" value={body}></textarea>`)).toHaveLength(1);
    expect(probe(`<select name="kind" bind:value={kind}></select>`)).toHaveLength(1);
    expect(probe(`<input type="checkbox" name="on" defaultChecked={on} />`)).toEqual([]);
    expect(probe(`<input type="checkbox" name="on" bind:checked={on} />`)).toEqual([]);
    expect(probe(`<input type="checkbox" name="ids" value={id} bind:group={ids} />`)).toEqual([]);
    expect(probe(`<input type="radio" name="g" value="a" checked />`)).toEqual([]);
    expect(probe(`<input name="title" defaultValue={title} />`)).toEqual([]);
    expect(probe(`<input name="title" bind:value={title} />`)).toEqual([]);
    expect(probe(`<input type="hidden" name="id" value={id} />`)).toEqual([]);
  });

  it("checks every submit of a form that asks first, or that only its handler sends", () => {
    const confirm = (inner: string) =>
      probe(`<form method="post" use:confirmSubmit={opts}>${inner}</form>`);
    expect(confirm(`<Button type="submit">Delete</Button>`)).toHaveLength(1);
    expect(confirm(`<Button type="submit" disabled={untilHydrated()}>Delete</Button>`)).toEqual([]);
    // Another gated control in the form does not cover its submit.
    expect(
      confirm(
        `<Button type="submit" disabled={untilHydrated()}>A</Button><button>B</button><input type="checkbox" disabled={untilHydrated()} onchange={x} />`,
      ),
    ).toHaveLength(1);
    // A submit rendered from a snippet gets the gate passed in from the form.
    expect(confirm(`{@render body(untilHydrated(disabled))}`)).toEqual([]);
    expect(confirm(`{@render body(disabled)}`)).toHaveLength(1);
    expect(probe(`<form onsubmit={send}><button type="submit">Send</button></form>`)).toHaveLength(
      1,
    );
    // A plain form action posts without JavaScript, whatever the method's case.
    expect(probe(`<form method="POST" onsubmit={check}><button>Save</button></form>`)).toEqual([]);
  });

  it("reads past expressions and strings without losing the next control", () => {
    expect(
      probe(`<span title={"}"}></span><button type="button" onclick={go}>Go</button>`),
    ).toHaveLength(1);
    expect(
      probe(`<span title={\`a \${"}"} b\`}></span><button type="button" onclick={go}>Go</button>`),
    ).toHaveLength(1);
    expect(probe(`{#if a<b}<button type="button" onclick={go}>Go</button>{/if}`)).toHaveLength(1);
    expect(probe(`<p>{"<button type='button' onclick={go}>"}</p>`)).toEqual([]);
    expect(probe(`<!-- <button type="button" onclick={go}> -->`)).toEqual([]);
    expect(probe(`<SCRIPT>const x = "<button type='button' onclick={go}>";</SCRIPT>`)).toEqual([]);
    expect(probe(`<ScriptEditor /><button type="button" onclick={go}>Go</button>`)).toHaveLength(1);
  });
});
