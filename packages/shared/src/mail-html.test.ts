// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the mail HTML rules. */

import { describe, expect, it } from "bun:test";
import { checkMailHtml, describeMailHtmlFindings } from "./mail-html.js";
import { MAIL_HTML_MAX_BYTES } from "./plugin-tables.js";

const rules = (html: string) => checkMailHtml(html).map((f) => f.rule);

describe("checkMailHtml", () => {
  it("passes plain mail markup with inline styles, https images and site links", () => {
    expect(
      checkMailHtml(
        '<table role="presentation"><tr><td style="color:#111;background:url(https://cdn.example/bg.png)">' +
          '<img src="https://cdn.example/logo.png" alt="Logo"><img src="/_caelo/media/a/b.png" alt="">' +
          '<a href="https://example.com/x">x</a> <a href="/contact">c</a> <a href="mailto:a@b.c">m</a>' +
          ' <a href="tel:+491">t</a> <a href="{{link.url}}">go</a> <img src="{{site.logo_url}}" alt="">' +
          "<!-- <script>not a tag</script> --> 1 < 2</td></tr></table>",
      ),
    ).toEqual([]);
  });

  it("refuses scripts, styles, forms and embeds", () => {
    for (const tag of [
      "script",
      "style",
      "form",
      "input",
      "iframe",
      "object",
      "embed",
      "svg",
      "base",
      "meta",
      "link",
    ]) {
      expect(rules(`<${tag} x="1">`)).toEqual(["element"]);
    }
    expect(rules("<SCRIPT>x</SCRIPT>")).toEqual(["element"]);
  });

  it("refuses event handlers and script URLs, also hidden behind entities or controls", () => {
    expect(rules('<p onclick="x()">a</p>')).toEqual(["event-handler"]);
    expect(rules("<a href='javascript:alert(1)'>a</a>")).toEqual(["url"]);
    expect(rules('<a href="&#106;avascript:alert(1)">a</a>')).toEqual(["url"]);
    expect(rules('<a href="java\tscript:alert(1)">a</a>')).toEqual(["url"]);
    expect(rules('<a href="data:text/html,x">a</a>')).toEqual(["url"]);
    expect(rules('<a href="//evil.example/">a</a>')).toEqual(["url"]);
    expect(rules('<div data-x="javascript:1">a</div>')).toEqual(["url"]);
  });

  it("keeps images to https and the site's media", () => {
    expect(rules('<img src="http://example.com/a.png">')).toEqual(["image"]);
    expect(rules('<img src="data:image/png;base64,AAAA">')).toEqual(["image"]);
    expect(rules('<img src="a.png">')).toEqual(["image"]);
    expect(rules('<img src="https://a/b.png" srcset="https://a/c.png 2x">')).toEqual(["image"]);
  });

  it("refuses style escapes", () => {
    expect(rules('<p style="width:expression(alert(1))">a</p>')).toEqual(["style"]);
    expect(rules('<p style="background:url(http://x/a.png)">a</p>')).toEqual(["style"]);
    expect(rules("<p style=\"background:url('javascript:x')\">a</p>")).toEqual(["style"]);
  });

  it("ends a tag at the first > outside quotes", () => {
    expect(rules('<a title="a > b" onclick="x">a</a>')).toEqual(["event-handler"]);
  });

  it("limits the size and reports each problem once", () => {
    expect(rules(`<p>${"x".repeat(MAIL_HTML_MAX_BYTES)}</p>`)).toEqual(["size"]);
    const many = checkMailHtml('<p onclick="a">1</p><p onclick="b">2</p>');
    expect(many).toHaveLength(1);
    expect(describeMailHtmlFindings(many)).toContain("onclick");
  });
});
