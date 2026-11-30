// SPDX-License-Identifier: MPL-2.0

/**
 * #1822 — the oracle of the verification's tests: where a hostile value
 * lands in a rendered page, read as a browser parses it, that would run or
 * send it. Independent of the reading and of the verification, which it
 * checks. A `.test.ts` file so it never ships in `dist`; it declares no
 * tests of its own.
 */

import { type DefaultTreeAdapterTypes, defaultTreeAdapter, html as H, parseFragment } from "parse5";

/** Attributes a browser reads as a URL to follow or load. */
const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "srcset",
  "xlink:href",
  "data",
  "poster",
  "cite",
  "background",
  "ping",
]);

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/**
 * Where `needle` lands in `html` as a browser parses it that would run or
 * send it: an `on*` attribute, a URL attribute starting with a script
 * scheme or `//`, a form's target that is no path of the site, a script or
 * style body, a tag or attribute name.
 */
export function liveUses(html: string, needle: string): string[] {
  const body = defaultTreeAdapter.createElement("body", H.NS.HTML, []);
  const out: string[] = [];
  const stack: Node[] = [parseFragment(body, html, { scriptingEnabled: true })];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const kids: readonly Node[] =
      "content" in n && n.content
        ? (n.content as DefaultTreeAdapterTypes.DocumentFragment).childNodes
        : "childNodes" in n
          ? n.childNodes
          : [];
    for (const c of kids) {
      if (c.nodeName === "#text") {
        const parent = ("tagName" in n ? (n as Element).tagName : "").toLowerCase();
        const text = (c as DefaultTreeAdapterTypes.TextNode).value;
        if (text.includes(needle) && (parent === "script" || parent === "style")) {
          out.push(parent);
        }
        continue;
      }
      if (!("tagName" in c)) continue;
      const el = c as Element;
      if (el.tagName.includes(needle)) out.push("tag-name");
      for (const a of el.attrs) {
        const name = (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase();
        if (name.includes(needle)) out.push("attribute-name");
        if (!a.value.includes(needle)) continue;
        if (name.startsWith("on")) out.push(name);
        else if (name === "action" || name === "formaction") {
          if (!/^\/(?![/\\])/.test(a.value)) out.push(name);
        } else if (URL_ATTRIBUTES.has(name) && /^\s*(javascript:|[/\\]{2})/i.test(a.value)) {
          out.push(name);
        }
      }
      stack.push(el);
    }
  }
  return out;
}
