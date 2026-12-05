// SPDX-License-Identifier: MPL-2.0

/**
 * #1950: a control that only works with JavaScript renders disabled until
 * the page is hydrated (`lib/hydration.svelte.ts`). The UI wrappers do it
 * themselves; this test finds the raw controls in routes and components that
 * do not, and checks that the wrappers keep doing it.
 *
 * A raw control counts as JavaScript-only when nothing else makes it work:
 * - a `<button>` with an event handler, unless it submits or resets a form;
 * - a `<select>` without a `name` (no form posts it). A named one whose
 *   `value` Svelte sets (`value=` / `bind:value`) must be the `Select`
 *   wrapper instead: at hydration Svelte selects that value again, which
 *   undoes an option picked before, and a disabled select is left out of
 *   its form, so the wrapper waits AND posts the rendered value meanwhile;
 * - an `<input>` or `<textarea>` without a `name` whose `oninput` /
 *   `onchange` feeds state (a `bind:` field is taken over by Svelte at
 *   hydration, so it is not checked);
 * - any other HTML element with `onclick` / `onkeydown`, except a link with
 *   an `href`, which navigates without JavaScript;
 * - a `<form>` with `onsubmit` that is not a `method="post"` form, or one
 *   that asks for confirmation first (`use:confirmSubmit`): before hydration
 *   the first would do nothing and the second would post without asking, so
 *   something inside it (its submit control) must carry the gate;
 * - bits-ui used directly instead of through `lib/components/ui`.
 *
 * Such a control must call `untilHydrated(` (in its `disabled` or
 * `aria-disabled`). The rule goes by what the control is, not
 * by where it renders: inside a menu or a dialog that only the browser
 * renders the gate is a no-op, and a component that is browser-only today
 * can be server-rendered tomorrow, so it is asked for there too. Drags
 * (pointer handlers, `use:dndzone`) are not checked: without JavaScript
 * there is no drag at all, and tests wait for `html[data-hydrated]`.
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

interface Tag {
  name: string;
  /** The whole opening tag, from `<` to `>`. */
  text: string;
  start: number;
  end: number;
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
    if (/[\w-]/.test(lower[start + open.length] ?? "") && open !== "<!--") {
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

/** Opening tags, skipping `>` inside `{…}` expressions and quoted values. */
function* openingTags(src: string): Generator<Tag> {
  const head = /<([A-Za-z][\w.:-]*)/y;
  for (let i = src.indexOf("<"); i >= 0; i = src.indexOf("<", i + 1)) {
    head.lastIndex = i;
    const m = head.exec(src);
    if (!m?.[1]) continue;
    let k = i + m[0].length;
    let depth = 0;
    let quote: string | null = null;
    for (; k < src.length; k++) {
      const c = src[k];
      if (quote) {
        if (c === quote) quote = null;
      } else if (depth === 0 && (c === '"' || c === "'")) quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    yield { name: m[1], text: src.slice(i, k + 1), start: i, end: k + 1 };
    i = k;
  }
}

const attr = (tag: string, re: RegExp) => re.test(tag.replace(/\s+/g, " "));
const HANDLER = /\son[a-z]+=/;
const VALUE_HANDLER = /\son(input|change)=/;
const CLICK_HANDLER = /\son(click|keydown|keyup|dblclick)=/;
const NAMED = /\sname=|\s\{name\}/;
const SUBMIT_OR_RESET = /\stype="(submit|reset)"/;
const NOT_VALUE_INPUT = /\stype="(hidden|submit|reset|button|image)"/;

/** Why a raw control needs the gate, or null when it does not. */
function needsGate(tag: Tag): string | null {
  const { name, text } = tag;
  if (name.startsWith("svelte:") || /^[A-Z]/.test(name)) return null;
  switch (name) {
    case "button":
      return attr(text, HANDLER) && !attr(text, SUBMIT_OR_RESET)
        ? "a button that only works through its handler"
        : null;
    case "select":
      return attr(text, NAMED) ? null : "a select no form posts";
    case "input":
    case "textarea":
      return attr(text, VALUE_HANDLER) && !attr(text, NAMED) && !attr(text, NOT_VALUE_INPUT)
        ? "a field whose handler feeds state"
        : null;
    case "a":
      return attr(text, CLICK_HANDLER) && !attr(text, /\shref=/) ? "a link without href" : null;
    case "form":
      return null;
    default:
      return attr(text, CLICK_HANDLER) ? `a clickable <${name}>` : null;
  }
}

/** A raw named `<select>` whose selection Svelte sets: only the `Select` wrapper handles it. */
function isRawBoundNamedSelect(tag: Tag): boolean {
  return tag.name === "select" && attr(tag.text, NAMED) && attr(tag.text, /\s(bind:)?value=/);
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
  return [...openingTags(body)].some(
    (t) => /^(Button|button)$/.test(t.name) && attr(t.text, /\sform=/) && GATE.test(t.text),
  );
}

function findings(): Finding[] {
  const out: Finding[] = [];
  for (const path of new Glob("**/*.svelte").scanSync({ cwd: SRC, absolute: true })) {
    const rel = relative(SRC, path);
    if (rel.startsWith(UI)) continue;
    const src = readFileSync(path, "utf8");
    const body = markup(src);
    const report = (index: number, why: string, tag: string) =>
      out.push({
        where: `${rel}:${lineOf(src, index)}`,
        why,
        tag: tag.replace(/\s+/g, " ").slice(0, 120),
      });

    for (const tag of openingTags(body)) {
      const why = needsGate(tag);
      if (why && !GATE.test(tag.text)) report(tag.start, why, tag.text);
      if (isRawBoundNamedSelect(tag)) {
        report(
          tag.start,
          "a named select whose value Svelte sets: use the Select wrapper",
          tag.text,
        );
      }
      if (tag.name === "form") {
        const jsOnly = attr(tag.text, /\sonsubmit=/) && !attr(tag.text, /\smethod="post"/);
        const confirmed = attr(tag.text, /\suse:confirmSubmit\b/);
        const close = body.indexOf("</form>", tag.end);
        const inside = body.slice(tag.start, close < 0 ? undefined : close);
        if (jsOnly && !GATE.test(inside))
          report(tag.start, "a form only its onsubmit handler sends", tag.text);
        const elsewhere = SUBMITTED_ELSEWHERE[rel];
        const gated = elsewhere ? gatedFormButtonIn(elsewhere) : GATE.test(inside);
        if (confirmed && !gated)
          report(tag.start, "a form that must ask before it posts", tag.text);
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

describe("hydration gate (#1950)", () => {
  it("every raw control that only works with JavaScript is disabled until hydration", () => {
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

  it("finds an ungated control (the rules themselves)", () => {
    const check = (html: string) => [...openingTags(markup(html))].map(needsGate).filter(Boolean);
    expect(check(`<button type="button" onclick={go}>Go</button>`)).toHaveLength(1);
    expect(check(`<button type="submit" onclick={go}>Go</button>`)).toHaveLength(0);
    expect(check(`<select onchange={pick}></select>`)).toHaveLength(1);
    expect(check(`<select name="kind"></select>`)).toHaveLength(0);
    const [bound] = [...openingTags(`<select name="kind" bind:value={kind}></select>`)];
    expect(bound && isRawBoundNamedSelect(bound)).toBe(true);
    expect(check(`<input type="checkbox" checked={on} onchange={flip} />`)).toHaveLength(1);
    expect(check(`<input type="checkbox" bind:checked={on} />`)).toHaveLength(0);
    expect(check(`<input value={v} oninput={(e) => (v = e.currentTarget.value)} />`)).toHaveLength(
      1,
    );
    expect(check(`<input name="q" value={v} oninput={set} />`)).toHaveLength(0);
    expect(check(`<a href="/x" onclick={() => (open = false)}>x</a>`)).toHaveLength(0);
    expect(check(`<tr role="button" onclick={() => (open = !open)}></tr>`)).toHaveLength(1);
    expect(check(`<div onpointerdown={drag}></div>`)).toHaveLength(0);
    expect(check(`<!-- <button type="button" onclick={go}> -->`)).toHaveLength(0);
    expect(check(`<SCRIPT>const x = "<button type='button' onclick={go}>";</SCRIPT>`)).toHaveLength(
      0,
    );
    expect(check(`<ScriptEditor /><button type="button" onclick={go}>Go</button>`)).toHaveLength(1);
  });

  it("finds a form that would post before it can ask for confirmation", () => {
    const formFindings = (html: string) => {
      const body = markup(html);
      return [...openingTags(body)].filter(
        (t) =>
          t.name === "form" &&
          attr(t.text, /\suse:confirmSubmit\b/) &&
          !GATE.test(body.slice(t.start, body.indexOf("</form>", t.end))),
      );
    };
    expect(
      formFindings(
        `<form method="post" use:confirmSubmit={opts}><Button type="submit">Delete</Button></form>`,
      ),
    ).toHaveLength(1);
    expect(
      formFindings(
        `<form method="post" use:confirmSubmit={opts}><Button type="submit" disabled={untilHydrated()}>Delete</Button></form>`,
      ),
    ).toHaveLength(0);
  });
});
