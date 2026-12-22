// SPDX-License-Identifier: MPL-2.0

/**
 * Test support: the little of the DOM the forms runtime touches (fields,
 * choices, checkboxes), and a parser for well-formed markup into it, so
 * tests run the shipped `runtime.js` over the markup the skill teaches.
 * Adapted from the comments plugin's; test-only, the package build
 * excludes it (tsconfig.json).
 */

import { FORMS_SKILLS } from "./skills.js";

/** The module markup the skill teaches, as the AI writes it. */
export function skillMarkup(): string {
  const body = FORMS_SKILLS[0]?.body ?? "";
  const start = body.indexOf("   <form ");
  const end = body.indexOf("</form>", start);
  return body
    .slice(start, end + "</form>".length)
    .split("\n")
    .map((l) => l.trim())
    .join("");
}

const VOID_TAGS = new Set(["input", "br", "img", "meta", "link", "hr"]);

function decode(s: string): string {
  return s
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** One compound selector: an optional tag and `[name]` / `[name="value"]` parts. */
interface Compound {
  tag: string | null;
  attrs: { name: string; value: string | null }[];
}

function parseSelector(selector: string): Compound {
  const m = /^([a-z]+)?((?:\[[^\]]+\])*)$/i.exec(selector.trim());
  if (!m) throw new Error(`unsupported selector ${selector}`);
  const attrs = [...(m[2] ?? "").matchAll(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/g)].map(
    (a) => ({ name: a[1] as string, value: a[2] ?? a[3] ?? null }),
  );
  return { tag: m[1]?.toLowerCase() ?? null, attrs };
}

export class El {
  attrs = new Map<string, string>();
  children: El[] = [];
  parent: El | null = null;
  text = "";
  disabled = false;
  checked = false;
  valid = true;
  #value: string | null = null;
  listeners = new Map<string, ((ev: { preventDefault: () => void }) => void)[]>();

  constructor(readonly tag: string) {}

  get tagName(): string {
    return this.tag.toUpperCase();
  }
  /** A select's value is its selected option's; a field's what was typed, else its `value` attribute. */
  get value(): string {
    if (this.tag === "select") {
      const options = this.querySelectorAll("option");
      const chosen = options.find((o) => o.selected) ?? options[0];
      return chosen ? (chosen.attrs.get("value") ?? chosen.textContent) : "";
    }
    if (this.#value !== null) return this.#value;
    return this.attrs.get("value") ?? "";
  }
  set value(v: string) {
    if (this.tag === "select") {
      for (const o of this.querySelectorAll("option")) o.selected = o.attrs.get("value") === v;
      return;
    }
    this.#value = v;
  }
  selected = false;
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  appendChild(child: El): void {
    child.parent = this;
    this.children.push(child);
  }
  insertBefore(child: El, ref: El | undefined): void {
    child.parent = this;
    this.children.splice(ref ? this.children.indexOf(ref) : 0, 0, child);
  }
  get firstChild(): El | undefined {
    return this.children[0];
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get textContent(): string {
    return this.children.length > 0 ? this.children.map((c) => c.textContent).join("") : this.text;
  }
  addEventListener(event: string, fn: (ev: { preventDefault: () => void }) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
  }
  /** Fire `event`; whether a listener prevented the browser's default. */
  dispatch(event: string): boolean {
    let prevented = false;
    for (const fn of this.listeners.get(event) ?? []) {
      fn({
        preventDefault: () => {
          prevented = true;
        },
      });
    }
    return prevented;
  }
  click(): void {
    if (!this.disabled) this.dispatch("click");
  }
  reset(): void {
    for (const el of this.walk()) {
      if (el.tag === "input" || el.tag === "textarea") {
        el.#value = null;
        el.checked = el.attrs.has("checked");
      }
      if (el.tag === "option") el.selected = el.attrs.has("selected");
    }
  }
  reportValidity(): boolean {
    return this.valid;
  }
  matches(selector: string): boolean {
    const c = parseSelector(selector);
    if (c.tag && c.tag !== this.tag) return false;
    return c.attrs.every((a) =>
      a.value === null ? this.attrs.has(a.name) : this.attrs.get(a.name) === a.value,
    );
  }
  closest(selector: string): El | null {
    for (let el: El | null = this; el; el = el.parent) if (el.matches(selector)) return el;
    return null;
  }
  walk(): El[] {
    return this.children.flatMap((c) => [c, ...c.walk()]);
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  /** Simple compound selectors, and lists of them joined by commas. */
  querySelectorAll(selector: string): El[] {
    const parts = selector.split(",").map((p) => p.trim());
    return this.walk().filter((e) => e.tag !== "#text" && parts.some((p) => e.matches(p)));
  }
}

const isSpace = (c: string | undefined) => c === " " || c === "\n" || c === "\t" || c === "\r";

/**
 * Parse well-formed markup (what the bake and the skill write) into
 * `parent`. One forward pass, character by character: no backtracking
 * regex over the markup (CodeQL js/redos).
 */
export function parseInto(parent: El, html: string): El {
  const stack = [parent];
  const n = html.length;
  let i = 0;
  const top = () => stack[stack.length - 1] as El;
  while (i < n) {
    if (html[i] !== "<") {
      const end = html.indexOf("<", i);
      const stop = end === -1 ? n : end;
      const t = new El("#text");
      t.text = decode(html.slice(i, stop));
      top().appendChild(t);
      i = stop;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const closing = html[i + 1] === "/";
    let j = i + (closing ? 2 : 1);
    const nameStart = j;
    while (j < n && !isSpace(html[j]) && html[j] !== ">" && html[j] !== "/") j++;
    const tag = html.slice(nameStart, j).toLowerCase();
    if (closing) {
      const end = html.indexOf(">", j);
      i = end === -1 ? n : end + 1;
      while (stack.length > 1 && (stack.pop() as El).tag !== tag) {
        /* unwind to the matching open tag */
      }
      continue;
    }
    const el = new El(tag);
    while (j < n && html[j] !== ">") {
      if (isSpace(html[j]) || html[j] === "/") {
        j++;
        continue;
      }
      const attrStart = j;
      while (j < n && !isSpace(html[j]) && html[j] !== "=" && html[j] !== ">" && html[j] !== "/")
        j++;
      const name = html.slice(attrStart, j).toLowerCase();
      let value = "";
      if (html[j] === "=") {
        j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, j + 1);
          const stop = close === -1 ? n : close;
          value = html.slice(j + 1, stop);
          j = stop + 1;
        } else {
          const valueStart = j;
          while (j < n && !isSpace(html[j]) && html[j] !== ">") j++;
          value = html.slice(valueStart, j);
        }
      }
      if (name) el.attrs.set(name, decode(value));
    }
    i = j + 1;
    if (el.attrs.has("disabled")) el.disabled = true;
    if (el.attrs.has("checked")) el.checked = true;
    if (el.attrs.has("selected")) el.selected = true;
    top().appendChild(el);
    if (!VOID_TAGS.has(el.tag)) stack.push(el);
  }
  return parent;
}

/** A document over one parsed `<html>` tree. */
export function fakeDocument(root: El, ready: (() => void)[]) {
  return {
    readyState: "interactive",
    documentElement: root,
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    createElement: (tag: string) => new El(tag),
    createTextNode: (text: string) => {
      const t = new El("#text");
      t.text = text;
      return t;
    },
    addEventListener: (event: string, fn: () => void) => {
      if (event === "DOMContentLoaded") ready.push(fn);
    },
  };
}
