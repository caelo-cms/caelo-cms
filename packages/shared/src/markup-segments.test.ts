// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — a translation sees only a value's text and rebuilds the value
 * on its own markup: segments, the byte-exact skeleton, the answer checks,
 * escaping (a translated `<` stays text) and the skeleton comparison the
 * list resolver holds a plugin's overlay to.
 */

import { describe, expect, it } from "bun:test";
import {
  markupSkeleton,
  onSourceMarkup,
  rebuildMarkup,
  segmentAnswerProblem,
  segmentMarkup,
  translationMarkupProblem,
} from "./markup-segments.js";

/** Every segment's text, by id. */
const textsOf = (html: string) =>
  Object.fromEntries(segmentMarkup(html).segments.map((s) => [s.id, s.text]));

/** `html` with every segment's text mapped through `f`. */
const translated = (html: string, f: (text: string) => string) =>
  rebuildMarkup(
    segmentMarkup(html),
    Object.fromEntries(segmentMarkup(html).segments.map((s) => [s.id, f(s.text)])),
  );

const ICON =
  '<svg role="img" aria-label="Grafik Domain-Portfolio" viewBox="0 0 24 24">' +
  "<title>Domain-Portfolio</title><desc>Ein Kreis</desc>" +
  '<path d="M12 2a10 10 0 1 0 0 20"/><circle cx="12" cy="12" r="4"></circle>' +
  '<text x="2" y="20">Wert <tspan font-weight="bold">hoch</tspan></text></svg>';

describe("segmentMarkup", () => {
  it("an SVG icon: its aria-label, title, desc, text and tspan, each with its place", () => {
    expect(segmentMarkup(ICON).segments).toEqual([
      { id: "t1", text: "Grafik Domain-Portfolio", context: "aria-label of svg" },
      { id: "t2", text: "Domain-Portfolio", context: "text in svg > title" },
      { id: "t3", text: "Ein Kreis", context: "text in svg > desc" },
      { id: "t4", text: "Wert", context: "text in svg > text" },
      { id: "t5", text: "hoch", context: "text in svg > text > tspan" },
    ]);
  });

  it("an SVG's geometry and other attributes are no text: a translation keeps them byte for byte", () => {
    const en = translated(ICON, (t) => `EN ${t}`);
    expect(en).toBe(
      '<svg role="img" aria-label="EN Grafik Domain-Portfolio" viewBox="0 0 24 24">' +
        "<title>EN Domain-Portfolio</title><desc>EN Ein Kreis</desc>" +
        '<path d="M12 2a10 10 0 1 0 0 20"/><circle cx="12" cy="12" r="4"></circle>' +
        '<text x="2" y="20">EN Wert <tspan font-weight="bold">EN hoch</tspan></text></svg>',
    );
    expect(markupSkeleton(en)).toBe(markupSkeleton(ICON));
  });

  it("nested inline markup: one segment per run of text, the tags in the skeleton", () => {
    const html = "<p>Hello <strong>big</strong> world</p>";
    expect(segmentMarkup(html).segments.map((s) => [s.text, s.context])).toEqual([
      ["Hello", "text in p"],
      ["big", "text in p > strong"],
      ["world", "text in p"],
    ]);
    expect(translated(html, (t) => t.toUpperCase())).toBe(
      "<p>HELLO <strong>BIG</strong> WORLD</p>",
    );
  });

  it("character references: decoded for the translator, kept byte for byte when unchanged, escaped when changed", () => {
    const html = '<p title="Caf&eacute; &amp; Bar">Caf&eacute; &amp; Bar</p>';
    expect(segmentMarkup(html).segments.map((s) => s.text)).toEqual(["Café & Bar", "Café & Bar"]);
    expect(rebuildMarkup(segmentMarkup(html), textsOf(html))).toBe(html);
    expect(translated(html, () => "Café & Bar Nord")).toBe(
      '<p title="Café &amp; Bar Nord">Café &amp; Bar Nord</p>',
    );
  });

  it("an attribute-only change: alt and title translate, the element and src stay", () => {
    const html = '<img src="/a.png" alt="Ein Hund" title="Hund"> ';
    const seg = segmentMarkup(html);
    expect(seg.segments.map((s) => s.context)).toEqual(["alt of img", "title of img"]);
    expect(rebuildMarkup(seg, { t1: "A dog", t2: "Dog" })).toBe(
      '<img src="/a.png" alt="A dog" title="Dog"> ',
    );
  });

  it("a translated text is never markup: `<`, quotes and `&` are escaped for their place", () => {
    const html = '<p title="Hinweis">Text</p>';
    const out = rebuildMarkup(segmentMarkup(html), {
      t1: '"><script>alert(1)</script>',
      t2: "a < b <script>alert(1)</script> & 'c'",
    });
    expect(out).toBe(
      '<p title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">a &lt; b &lt;script&gt;alert(1)&lt;/script&gt; &amp; &#39;c&#39;</p>',
    );
    expect(markupSkeleton(out)).toBe(markupSkeleton(html));
  });

  it("an unquoted attribute value: escaped so it stays one value", () => {
    const html = "<img alt=Hund src=a.png>";
    const out = rebuildMarkup(segmentMarkup(html), { t1: "big dog=good" });
    expect(out).toBe("<img alt=big&#32;dog&#61;good src=a.png>");
    expect(segmentMarkup(out).segments[0]?.text).toBe("big dog=good");
  });

  it("whitespace around a segment stays in the skeleton; an answer's own surrounding spaces are dropped", () => {
    const html = "<li>\n  Preise  \n</li>";
    expect(segmentMarkup(html).segments.map((s) => s.text)).toEqual(["Preise"]);
    expect(rebuildMarkup(segmentMarkup(html), { t1: "  Prices " })).toBe("<li>\n  Prices  \n</li>");
  });

  it("script and style content and MathML notation are never text; a math aria-label is", () => {
    const html =
      '<script>var label = "Hallo";</script><style>p::after{content:"x"}</style>' +
      '<noscript>Bitte JavaScript</noscript><math aria-label="x gleich eins"><mi>x</mi><mo>=</mo><mn>1</mn></math>';
    expect(segmentMarkup(html).segments).toEqual([
      { id: "t1", text: "x gleich eins", context: "aria-label of math" },
    ]);
  });

  it("an SVG's other text is no segment, a foreignObject's HTML is", () => {
    const html =
      '<svg><g title="nein"> </g><style>.a{}</style><foreignObject><p alt="x">Innen</p></foreignObject></svg>';
    expect(segmentMarkup(html).segments.map((s) => [s.text, s.context])).toEqual([
      ["x", "alt of p"],
      ["Innen", "text in svg > foreignobject > p"],
    ]);
  });

  it("RCDATA text (a textarea) and a placeholder are text", () => {
    expect(
      segmentMarkup('<textarea>Hier &lt;b&gt;</textarea><input placeholder="Name">').segments,
    ).toEqual([
      { id: "t1", text: "Hier <b>", context: "text in textarea" },
      { id: "t2", text: "Name", context: "placeholder of input" },
    ]);
  });

  it("a value without markup is one segment; one without text has none", () => {
    expect(segmentMarkup("Nur Text").segments).toEqual([
      { id: "t1", text: "Nur Text", context: "text" },
    ]);
    const geometry = '<svg viewBox="0 0 2 2"><path d="M0 0h2"/></svg>';
    expect(segmentMarkup(geometry).segments).toEqual([]);
    expect(rebuildMarkup(segmentMarkup(geometry), {})).toBe(geometry);
  });

  it("a comment is copied, never translated", () => {
    const html = "<p><!-- Kommentar -->Text</p>";
    expect(segmentMarkup(html).segments.map((s) => s.text)).toEqual(["Text"]);
    expect(translated(html, () => "Text EN")).toBe("<p><!-- Kommentar -->Text EN</p>");
  });
});

describe("segmentAnswerProblem / rebuildMarkup refuse an answer that is not one", () => {
  const seg = segmentMarkup("<p>Eins <b>zwei</b> drei</p>");

  it("accepts every id once", () => {
    expect(segmentAnswerProblem(seg, { t1: "One", t2: "two", t3: "three" })).toBeNull();
  });

  it.each([
    [{ t1: "One", t2: "two" }, "segment t3 is not answered"],
    [{ t1: "One", t2: "two", t3: "three", t9: "x" }, "segment id t9 is not offered"],
    [{ t1: "One", t2: "  ", t3: "three" }, "segment t2 is empty"],
    [{ s1: "One" }, "segment id s1 is not offered"],
  ])("refuses %p", (texts, message) => {
    expect(segmentAnswerProblem(seg, texts)).toContain(message);
    expect(() => rebuildMarkup(seg, texts)).toThrow(message);
  });
});

describe("onSourceMarkup / translationMarkupProblem — the markup is the source's", () => {
  const en = translated(ICON, (t) => `EN ${t}`);

  it("a text-only change stands on the source's markup", () => {
    expect(onSourceMarkup(ICON, en)).toBe(en);
    expect(translationMarkupProblem(ICON, en)).toBeNull();
  });

  it("the value's own bytes never pass: its text is escaped again by the host", () => {
    const raw = ICON.replace("<title>Domain-Portfolio", "<title>Domain &amp; Portfolio");
    // `&amp;` decodes to `&` and is written `&amp;` again; nothing else changes.
    expect(onSourceMarkup(ICON, raw)).toBe(raw);
    const noscript = "<noscript>x</noscript><p>Text</p>";
    expect(
      onSourceMarkup(noscript, "<noscript><img src=x onerror=alert(1)></noscript><p>Text</p>"),
    ).toBeNull();
  });

  it.each([
    ["an added element", ICON.replace("</svg>", '<a href="https://x.example">x</a></svg>')],
    ["a changed path", ICON.replace("M12 2a10", "M0 0a10")],
    ["an added handler", ICON.replace('role="img"', 'role="img" onload="alert(1)"')],
    ["an added script", ICON.replace("<title>", "<script>alert(1)</script><title>")],
    [
      "a changed quote",
      ICON.replace('aria-label="Grafik Domain-Portfolio"', "aria-label='Grafik Domain-Portfolio'"),
    ],
    ["a dropped text", ICON.replace("Ein Kreis", "")],
    ["other whitespace", ICON.replace("<title>Domain", "<title> Domain")],
  ])("%s is not the source's markup", (_what, value) => {
    expect(onSourceMarkup(ICON, value)).toBeNull();
    expect(translationMarkupProblem(ICON, value)).toBe("element-svg");
  });

  it("prose passes as it always did, whatever the source", () => {
    expect(translationMarkupProblem(ICON, "<p>Nur <strong>Prosa</strong></p>")).toBeNull();
  });
});
