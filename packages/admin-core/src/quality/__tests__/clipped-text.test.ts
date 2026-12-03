// SPDX-License-Identifier: MPL-2.0

/**
 * The clipped-text measurement (@caelo-cms/shared `measureClippedText`)
 * and the audit browser's page measurement (layout-measure.ts) in a real
 * Chromium: layout is browser knowledge, so these tests render. The
 * repo's bundled Chromium runs them; without it they skip loudly locally
 * and FAIL under CI, whose test job installs it.
 *
 * The first cases are the real-AI suite's failure of 2026-12-02: the
 * feature cards' one-line command pills (fixtures/clipped-homepage.ts).
 * The later ones are the review of PR #1906: correct sites the check must
 * leave alone (every false alarm blocks someone's Publish live), and the
 * incident's own markup in other forms, which it must catch.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type ClippedTextMeasurement,
  clippedTextMeasurementSchema,
  measureClippedText,
  measureClippedTextWhenFontsReady,
} from "@caelo-cms/shared";
import { launchBundledChromium } from "@caelo-cms/site-importer";
import { LAYOUT_WIDTHS } from "../layout-measure.js";
import { type MeasuringBrowser, measureLayoutWidth, scrollSteps } from "../layout-width.js";
import { measurePageLayout } from "../page-browser.js";
import { CARD_MODULE_ID, clippedHomepage, WRAPPED_CODE_CSS } from "./fixtures/clipped-homepage.js";

// biome-ignore lint/suspicious/noExplicitAny: opaque Playwright Browser handle (launchBundledChromium)
let browser: any = null;

beforeAll(async () => {
  const launched = await launchBundledChromium();
  if (launched.ok) {
    browser = launched.browser;
    return;
  }
  if (process.env.CI) {
    throw new Error(
      `[clipped-text.test] Chromium unavailable in CI (${launched.message}) — the layout measurement cannot be tested. The test job must install it (\`bun node_modules/playwright/cli.js install chromium --with-deps\`).`,
    );
  }
  console.warn(
    "[clipped-text.test] Chromium unavailable — SKIPPING the live layout measurement tests. Install with `bun node_modules/playwright/cli.js install chromium`.",
  );
});

afterAll(async () => {
  await browser?.close();
});

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 412, height: 823, mobile: true };
/** The pills' right padding (`--spacing-md`): overflow clips at the padding edge. */
const PILL_PADDING = 16;

/** Render `html` at a width and measure it, plus the boxes' own scroll overflow. */
async function measure(
  html: string,
  at: { width: number; height: number; mobile?: boolean } = DESKTOP,
  probe?: string,
): Promise<{ result: ClippedTextMeasurement; raw: number[] }> {
  const context = await browser.newContext({
    viewport: { width: at.width, height: at.height },
    ...(at.mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 1.75 } : {}),
  });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    const result = (await page.evaluate(measureClippedText, {})) as ClippedTextMeasurement;
    const raw = probe
      ? ((await page.$$eval(probe, (els: Element[]) =>
          els.map((e) => e.scrollWidth - e.clientWidth),
        )) as number[])
      : [];
    return { result, raw };
  } finally {
    await context.close();
  }
}

const page = (css: string, body: string, htmlAttrs = "") =>
  `<!doctype html><html${htmlAttrs}><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font:16px sans-serif} ${css}</style></head><body>${body}</body></html>`;

const SR_ONLY =
  ".sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}";

/** Serve pages on a loopback port for the audit browser's pass (`layoutOf`). */
function serve(routes: Record<string, () => Response | Promise<Response>>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      routes[new URL(req.url).pathname]?.() ?? new Response("not found", { status: 404 }),
  });
  return { base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
const htmlResponse = (html: string) =>
  new Response(html, { headers: { "content-type": "text/html" } });

describe("measureClippedText — the 2026-12-02 homepage", () => {
  it("flags the published pill whose text its box hides, by the pixels past the padding edge", async () => {
    if (!browser) return;
    const { result, raw } = await measure(clippedHomepage(), DESKTOP, ".feature-card__code code");
    // Two pills overflow their 302px box; "--sandbox" only runs into the
    // right padding, where it still shows. "pricing-refresh" runs past it.
    expect(raw.filter((px) => px > 1)).toHaveLength(2);
    expect(raw[2]).toBe(0);
    expect(result.pageOverflow).toBeNull();
    expect(result.clipped).toHaveLength(1);
    const [item] = result.clipped;
    expect(item).toMatchObject({
      selector: ".feature-card__code code",
      moduleId: CARD_MODULE_ID,
      component: null,
      count: 1,
      severity: "error",
      axis: "x",
      overflow: "auto",
      text: "$ caelo branch create pricing-refresh",
    });
    // The box's scroll overflow counts its end padding; the hidden part is
    // what runs past the padding edge.
    expect(Math.abs((item?.px ?? 0) - (Math.max(...raw) - PILL_PADDING))).toBeLessThanOrEqual(1);
    expect(item?.px).toBeGreaterThanOrEqual(2);
  });

  it("flags it at Lighthouse's mobile width too, where the cards stack", async () => {
    if (!browser) return;
    const { result, raw } = await measure(clippedHomepage(), MOBILE, ".feature-card__code code");
    expect(result.viewportWidth).toBe(412);
    expect(result.clipped.map((c) => [c.selector, c.count])).toEqual([
      [".feature-card__code code", raw.filter((px) => px - PILL_PADDING >= 2).length],
    ]);
    expect(result.pageOverflow).toBeNull();
  });

  it("does not flag the pills once they wrap, at either width", async () => {
    if (!browser) return;
    for (const at of [DESKTOP, MOBILE]) {
      const { result } = await measure(clippedHomepage(WRAPPED_CODE_CSS), at);
      expect(result.clipped).toEqual([]);
      expect(result.pageOverflow).toBeNull();
    }
  });

  it("catches the incident's pill written as a flex row of a prompt and a command", async () => {
    if (!browser) return;
    const css =
      ".pill{display:flex;gap:8px;width:302px;box-sizing:border-box;padding:8px 12px;overflow-x:auto;white-space:nowrap;font:14px monospace} .pill span{flex:0 0 auto}";
    for (const body of [
      `<p class="pill"><span>$</span><span>caelo branch create pricing-refresh</span></p>`,
      `<p class="pill"><span class="p">$</span><span class="c">caelo branch create pricing-refresh</span></p>`,
    ]) {
      const { result } = await measure(page(css, body));
      expect(result.clipped.map((c) => [c.selector, c.text, c.severity])).toEqual([
        [".pill", "caelo branch create pricing-refresh", "error"],
      ]);
    }
  });

  it("catches a button pushed out of an overflow: hidden flex pill", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".pill{display:flex;gap:8px;width:260px;box-sizing:border-box;padding:8px 12px;overflow:hidden;white-space:nowrap;font:14px monospace} .pill > *{flex:0 0 auto}",
        `<div class="pill"><code>caelo branch create x</code><button>Copy command</button></div>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.text])).toEqual([[".pill", "Copy command"]]);
  });
});

describe("measureClippedText — what is not clipped text", () => {
  it("leaves a nav whose nowrap links fit alone", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".nav{display:flex;gap:16px;overflow:hidden} .nav a{white-space:nowrap}",
        `<nav class="nav"><a href="#">Features</a><a href="#">Pricing</a><a href="#">Documentation</a></nav>`,
      ),
    );
    expect(result.clipped).toEqual([]);
  });

  it("leaves carousels and scrollers that move whole items of one kind alone, flex or inline", async () => {
    if (!browser) return;
    const carousel = page(
      ".car{overflow:hidden;width:300px} .track{display:flex} .slide{flex:0 0 300px;padding:10px;box-sizing:border-box}",
      `<div class="car"><div class="track"><div class="slide">Slide one text that wraps inside its slide</div><div class="slide">Slide two text</div><div class="slide">Slide three</div></div></div>`,
    );
    const peeking = page(
      ".sc{overflow-x:auto;display:flex;gap:12px;width:320px} .card{flex:0 0 260px;border:1px solid #ccc;padding:8px}",
      `<div class="sc"><div class="card">Card one with a few words of text</div><div class="card">Card two with a few words of text</div></div>`,
    );
    const slider = page(
      ".sc{overflow-x:auto;display:flex;gap:12px;width:320px} .slide{flex:0 0 260px;padding:8px}",
      `<div class="sc"><div class="slide slide--active">Slide one with a few words</div><div class="slide slide--next">Slide two with a few words</div><div class="slide">Slide three with a few words</div></div>`,
    );
    const snap = page(
      ".sc{overflow-x:auto;display:flex;gap:12px;width:320px;scroll-snap-type:x mandatory} .sc > div{flex:0 0 260px;scroll-snap-align:start}",
      `<div class="sc"><div>Snap one with a few words</div><div>Snap two with a few words</div></div>`,
    );
    const table = page(
      ".tw{overflow-x:auto;width:300px} td{padding:4px 12px;white-space:nowrap}",
      `<div class="tw"><table><tr><td>Column one</td><td>Column two</td><td>Column three</td><td>Column four</td></tr></table></div>`,
    );
    const tags = ["Design", "Development", "Marketing", "Performance", "Accessibility", "Search"];
    const inlineLinks = page(
      ".tags{overflow-x:auto;white-space:nowrap;padding:8px 16px} .tags a{margin-right:12px}",
      `<nav class="tags">${tags.map((t) => `<a href="#">${t}</a>`).join(" ")}</nav>`,
    );
    const flexLinks = page(
      ".tags{display:flex;gap:12px;overflow-x:auto;white-space:nowrap;padding:8px 16px}",
      `<nav class="tags">${tags.map((t) => `<a href="#">${t}</a>`).join("")}</nav>`,
    );
    for (const html of [carousel, peeking, slider, snap, table]) {
      expect((await measure(html)).result.clipped).toEqual([]);
    }
    for (const html of [inlineLinks, flexLinks]) {
      expect((await measure(html, MOBILE)).result.clipped).toEqual([]);
    }
  });

  it("measures one text run that scrolls, the way an item scroller is not", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".lead{overflow-x:auto;white-space:nowrap;padding:8px 16px}",
        `<p class="lead">Read our terms and conditions carefully before you sign up for the plan</p>`,
      ),
      MOBILE,
    );
    expect(result.clipped.map((c) => c.selector)).toEqual([".lead"]);
  });

  it("leaves text without a box and screen-reader-only text out of the measurement entirely", async () => {
    if (!browser) return;
    const plain = await measure(
      page(
        `${SR_ONLY} .t{width:150px;overflow:hidden;white-space:nowrap;display:none}`,
        `<span class="sr-only">Screen reader only text that is long</span><div class="t">A title that is far too long for its box</div>`,
      ),
    );
    expect(plain.result.clipped).toEqual([]);
    // An icon button at the right edge of a phone header, under the common
    // `body { overflow-x: hidden }`.
    const hamburger = await measure(
      page(
        `body{overflow-x:hidden} header{display:flex;justify-content:space-between;align-items:center;padding:12px 16px} button{width:40px;height:40px} ${SR_ONLY}`,
        `<header><a href="/">Logo</a><button><svg width="20" height="20"></svg><span class="sr-only">Open the navigation menu</span></button></header><main><p>Hello</p></main>`,
      ),
      MOBILE,
    );
    expect(hamburger.result.clipped).toEqual([]);
    // Footer icons with Bootstrap's `.visually-hidden` and WordPress's
    // `.screen-reader-text` labels under `html, body { overflow-x: hidden }`.
    const footer = await measure(
      page(
        "html,body{overflow-x:hidden} footer{display:flex;justify-content:flex-end;gap:12px;padding:16px} .visually-hidden{position:absolute!important;width:1px;height:1px;overflow:hidden;clip:rect(1px,1px,1px,1px);white-space:nowrap} .screen-reader-text{border:0;clip-path:inset(50%);height:1px;margin:-1px;overflow:hidden;padding:0;position:absolute!important;width:1px;word-wrap:normal!important}",
        `<footer><a href="#"><svg width="20" height="20"></svg><span class="visually-hidden">Follow us on LinkedIn</span></a><a href="#"><svg width="20" height="20"></svg><span class="screen-reader-text">Follow us on Mastodon</span></a></footer>`,
      ),
    );
    expect(footer.result.clipped).toEqual([]);
    // A card that clips something anyway (a scaled image) around a
    // "Read more" link with a screen-reader-only continuation.
    const card = await measure(
      page(
        `.card{width:300px;overflow:hidden;border-radius:12px;position:relative} .img{width:100%;height:150px;transform:scale(1.1);background:#ccc} .more{display:block;text-align:right;padding:8px} ${SR_ONLY}`,
        `<div class="card"><div class="img"></div><a class="more" href="#">Read more<span class="sr-only"> about our enterprise pricing refresh</span></a></div>`,
      ),
    );
    expect(card.result.clipped).toEqual([]);
  });

  it("leaves decorative text alone: an aria-hidden background word bleeding off a hero", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".hero{position:relative;overflow:hidden;padding:80px 40px;min-height:400px} .bg{position:absolute;right:-120px;top:40px;font-size:220px;font-weight:900;opacity:.06;white-space:nowrap}",
        `<section class="hero"><span class="bg" aria-hidden="true">DESIGN</span><h1>We build websites</h1></section>`,
      ),
    );
    expect(result.clipped).toEqual([]);
  });

  it("measures text, not a decorative element sticking out of a box", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".box{overflow:hidden;width:200px;position:relative} .deco{position:absolute;left:150px;width:200px;height:10px;background:red}",
        `<div class="box"><p>Short text</p><span class="deco"></span></div>`,
      ),
    );
    expect(result.clipped).toEqual([]);
  });

  it("leaves a label running into its box's padding alone: overflow clips at the padding edge", async () => {
    if (!browser) return;
    const { result, raw } = await measure(
      page(
        ".btn{display:inline-block;box-sizing:border-box;width:140px;padding:10px 24px;overflow:hidden;white-space:nowrap}",
        `<a class="btn" href="#">Get started now</a>`,
      ),
      DESKTOP,
      ".btn",
    );
    expect(raw[0]).toBeGreaterThan(2);
    expect(result.clipped).toEqual([]);
  });

  it("leaves a hover overlay and a collapsed 'Read more' region alone, downwards", async () => {
    if (!browser) return;
    const overlay = page(
      ".card{position:relative;width:300px;height:200px;overflow:hidden} .overlay{position:absolute;left:0;right:0;top:150px;padding:8px}",
      `<div class="card"><p>Title</p><div class="overlay">A caption that slides up on hover and tells the visitor much more about the project</div></div>`,
    );
    const collapsed = page(
      ".excerpt{max-height:3em;overflow:hidden;width:300px}",
      `<div class="excerpt" id="ex">${"A long story about the project that goes on and on. ".repeat(6)}</div><button aria-expanded="false" aria-controls="ex">Read more</button>`,
    );
    for (const html of [overlay, collapsed]) {
      expect((await measure(html)).result.clipped).toEqual([]);
    }
  });
});

describe("measureClippedText — the cases it reports", () => {
  it("reports a multi-line <pre> listing as a warning and a one-line <pre> as an error", async () => {
    if (!browser) return;
    const listing = await measure(
      page(
        "pre{overflow-x:auto;width:200px}",
        "<pre>const a = someVeryLongFunctionName(argumentOne, argumentTwo);\nconst b = 2;</pre>",
      ),
    );
    expect(listing.result.clipped.map((c) => [c.selector, c.severity])).toEqual([
      ["pre", "warning"],
    ]);
    const oneLine = await measure(
      page(
        "pre{overflow-x:auto;width:200px}",
        "<pre>npm install some-very-long-package-name</pre>",
      ),
    );
    expect(oneLine.result.clipped.map((c) => [c.selector, c.severity])).toEqual([["pre", "error"]]);
  });

  it("reports overflow: clip, right-to-left text and inline tokens as errors, an ellipsis as information", async () => {
    if (!browser) return;
    const long = "A title that is far too long for its box";
    const cases: [string, string, string, string][] = [
      [
        ".t{width:150px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",
        `<div class="t">${long}</div>`,
        "ellipsis",
        "info",
      ],
      [
        ".t{width:150px;overflow-x:clip;white-space:nowrap}",
        `<div class="t">${long}</div>`,
        "clip",
        "error",
      ],
      [
        ".t{direction:rtl;width:150px;overflow:hidden;white-space:nowrap}",
        `<div class="t">${long}</div>`,
        "hidden",
        "error",
      ],
      [
        "code{display:block;overflow-x:auto;white-space:nowrap;width:150px}",
        `<code><span class="k">caelo</span> <span class="k">branch</span> <span class="k">create</span> <span class="k">pricing-refresh</span></code>`,
        "auto",
        "error",
      ],
    ];
    for (const [css, body, overflow, severity] of cases) {
      const { result } = await measure(page(css, body));
      expect(result.clipped).toHaveLength(1);
      expect(result.clipped[0]?.overflow).toBe(overflow);
      expect(result.clipped[0]?.severity).toBe(severity as never);
      expect(result.clipped[0]?.px).toBeGreaterThan(10);
    }
  });

  it("reports a syntax token that starts exactly at the edge of its line's box", async () => {
    if (!browser) return;
    // `caelo abcd` fills the 10ch box; `pricing-refresh` begins at its edge.
    const { result, raw } = await measure(
      page(
        "code{display:block;overflow-x:auto;white-space:nowrap;width:10ch;font:16px monospace}",
        "<code><span>caelo</span> <span>abcd</span><span>pricing-refresh</span></code>",
      ),
      DESKTOP,
      "code",
    );
    expect(result.clipped.map((c) => [c.selector, c.text])).toEqual([["code", "pricing-refresh"]]);
    expect(Math.abs((result.clipped[0]?.px ?? 0) - (raw[0] ?? 0))).toBeLessThanOrEqual(1);
  });

  it("measures a box under transform: scale() in its own layout pixels", async () => {
    if (!browser) return;
    for (const scale of [0.5, 0.25]) {
      const { result, raw } = await measure(
        page(
          `.wrap{transform:scale(${scale});transform-origin:0 0} .t{width:150px;overflow:hidden;white-space:nowrap}`,
          `<div class="wrap"><div class="t">${"x".repeat(40)}</div></div>`,
        ),
        DESKTOP,
        ".t",
      );
      expect(result.clipped.map((c) => c.selector)).toEqual([".t"]);
      expect(Math.abs((result.clipped[0]?.px ?? 0) - (raw[0] ?? 0))).toBeLessThanOrEqual(1);
    }
  });

  it("leaves text moved out on purpose alone: hidden logo text, a translated carousel track", async () => {
    if (!browser) return;
    const hideText = page(
      ".logo{display:block;width:150px;overflow:hidden;white-space:nowrap;text-indent:100%}",
      `<a class="logo" href="/">Caelo the AI CMS</a>`,
    );
    const track = page(
      ".car{overflow:hidden;width:300px} .track{display:flex;transform:translateX(-300px)} .slide{flex:0 0 300px}",
      `<div class="car"><div class="track"><div class="slide"><p>One</p></div><div class="slide"><p>Two two two</p></div><div class="slide"><p>Three</p></div></div></div>`,
    );
    for (const html of [hideText, track]) {
      expect((await measure(html)).result.clipped).toEqual([]);
    }
  });

  it("reports a fixed-height pill whose wrapped text is cut, sliced or hidden below its first line", async () => {
    if (!browser) return;
    const pill = (lineHeight: number) =>
      page(
        `.pill{display:block;width:200px;height:36px;line-height:${lineHeight}px;overflow:hidden;overflow-wrap:anywhere;padding:0 12px}`,
        `<p class="pill"><code>$ caelo branch create pricing-refresh --sandbox</code></p>`,
      );
    // The second line runs from 24 to 48px: the bottom edge cuts it mid-text.
    const sliced = await measure(pill(24), MOBILE);
    expect(sliced.result.clipped.map((c) => [c.selector, c.axis, c.overflow, c.severity])).toEqual([
      [".pill", "y", "hidden", "error"],
    ]);
    expect(sliced.result.clipped[0]?.px).toBeGreaterThanOrEqual(5);
    // One line exactly fills the box: the rest is hidden whole, but its first
    // line shows, so the visitor sees the text stop mid-way.
    const hidden = await measure(pill(36), MOBILE);
    expect(hidden.result.clipped.map((c) => [c.selector, c.axis, c.severity])).toEqual([
      [".pill", "y", "error"],
    ]);
  });

  it("reports a cut a declared -webkit-line-clamp does not apply to (no vertical -webkit-box)", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".c{width:200px;height:40px;overflow:hidden;-webkit-line-clamp:2}",
        `<p class="c">${"Lorem ipsum dolor sit amet consectetur ".repeat(8)}</p>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.axis, c.severity])).toEqual([
      [".c", "y", "error"],
    ]);
  });

  it("measures text inside a display: contents wrapper", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".t{width:150px;overflow:hidden;white-space:nowrap} .w{display:contents}",
        `<div class="t"><span class="w">A title that is far too long for its box</span></div>`,
      ),
    );
    expect(result.clipped.map((c) => c.selector)).toEqual([".t"]);
  });

  it("names a line-clamped excerpt as information: its ellipsis shows that the text goes on", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".c{width:200px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
        `<p class="c">${"Lorem ipsum dolor sit amet consectetur ".repeat(8)}</p>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.axis, c.overflow, c.severity])).toEqual([
      [".c", "y", "line-clamp", "info"],
    ]);
  });

  it("keeps measuring past a box that clips only sideways (overflow-x: clip, overflow-y visible)", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "body{overflow-x:hidden} .inner{width:2000px;height:20px;overflow-x:clip} .long{white-space:nowrap}",
        `<div class="inner"><p>Line one</p><p class="long">${"A long line that runs past the screen edge ".repeat(5)}</p></div>`,
      ),
    );
    // Named by the outermost element that carries the line past the edge.
    expect(result.clipped.map((c) => [c.selector, c.overflow])).toEqual([[".inner", "page"]]);
  });

  it("checks the screen's edge below the first screen when <body> is the scroller", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "html,body{height:100%;overflow-x:hidden} .spacer{height:2400px} .wide{width:1700px}",
        `<div class="spacer">top</div><div class="wide">${"word ".repeat(300)}</div>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.overflow])).toEqual([[".wide", "page"]]);
  });

  it("checks a right-to-left page at its left edge", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "body{overflow-x:hidden} .w{width:600px}",
        `<div class="w">${"كلمة ".repeat(60)}</div>`,
        ' dir="rtl"',
      ),
      MOBILE,
    );
    expect(result.clipped.map((c) => [c.selector, c.overflow])).toEqual([[".w", "page"]]);
    const wider = await measure(
      page(".w{width:600px}", `<div class="w">${"كلمة ".repeat(60)}</div>`, ' dir="rtl"'),
      MOBILE,
    );
    expect(wider.result.pageOverflow?.culprits.map((c) => c.selector)).toEqual([".w"]);
  });

  it("measures inside a plugin component's open shadow root and names the component", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "",
        `<caelo-signup data-caelo-module-id="11111111-1111-4111-8111-111111111111"></caelo-signup>
<script>
customElements.define("caelo-signup", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<style>.hint{width:160px;overflow:hidden;white-space:nowrap}</style><p class="hint">We send one short newsletter every month</p>';
  }
});
</script>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.component, c.moduleId])).toEqual([
      [".hint", "caelo-signup", "11111111-1111-4111-8111-111111111111"],
    ]);
  });

  it("bounds a long component name to the schema, so the result still validates", async () => {
    if (!browser) return;
    const tag = `caelo-${"x".repeat(150)}`;
    const { result } = await measure(
      page(
        "",
        `<${tag}></${tag}><script>
customElements.define("${tag}", class extends HTMLElement {
  connectedCallback() {
    this.attachShadow({ mode: "open" }).innerHTML = '<p style="width:120px;overflow:hidden;white-space:nowrap">A hint that is far too long</p>';
  }
});
</script>`,
      ),
    );
    expect(result.clipped[0]?.component).toBe(tag.slice(0, 100));
    expect(clippedTextMeasurementSchema.safeParse(result).success).toBe(true);
  });

  it("draws no ellipsis on a block inside the box: that line is cut, an error", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".t{width:150px;overflow:hidden;text-overflow:ellipsis} .t p{white-space:nowrap;margin:0}",
        `<div class="t"><p>A paragraph that is far too long for its box</p></div>`,
      ),
    );
    expect(result.clipped.map((c) => [c.selector, c.overflow, c.severity])).toEqual([
      [".t", "hidden", "error"],
    ]);
  });

  it("measures overflow: clip to its overflow-clip-margin", async () => {
    if (!browser) return;
    const box = (margin: string) =>
      page(
        `.t{width:150px;overflow:clip;overflow-clip-margin:${margin};white-space:nowrap;font:16px monospace}`,
        `<div class="t">${"x".repeat(25)}</div>`,
      );
    // 25 monospace x are about 240px: a 100px margin shows the whole line.
    expect((await measure(box("100px"))).result.clipped).toEqual([]);
    const tight = await measure(box("20px"), DESKTOP, ".t");
    expect(tight.result.clipped.map((c) => c.selector)).toEqual([".t"]);
    const plain = await measure(box("0px"));
    expect((plain.result.clipped[0]?.px ?? 0) - (tight.result.clipped[0]?.px ?? 0)).toBe(20);
  });

  it("does not count a <body> that clips its own overflow as a wider page", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "html{overflow:auto} body{overflow:hidden} .deco{width:1600px;height:20px}",
        `<div class="deco"></div><p>Fits</p>`,
      ),
    );
    expect(result.pageOverflow).toBeNull();
  });

  it("finds a collapsed 'Read more' region inside a plugin component's shadow root", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "",
        `<caelo-story></caelo-story>
<script>
customElements.define("caelo-story", class extends HTMLElement {
  connectedCallback() {
    this.attachShadow({ mode: "open" }).innerHTML = '<style>.ex{max-height:3em;overflow:hidden;width:300px}</style><div class="ex" id="excerpt">${"A long story about the project that goes on and on. ".repeat(6)}</div><button aria-expanded="false" aria-controls="excerpt">Read more</button>';
  }
});
</script>`,
      ),
    );
    expect(result.clipped).toEqual([]);
  });

  it("clamps a huge cut to the schema's bound, so the result still validates", async () => {
    if (!browser) return;
    const { result } = await measure(
      page("pre{overflow-x:auto;width:300px}", `<pre>${"x".repeat(13_000)}\nline two</pre>`),
    );
    expect(result.clipped[0]?.px).toBe(100_000);
    expect(clippedTextMeasurementSchema.safeParse(result).success).toBe(true);
  });

  it("reports a page wider than the screen with the element that sticks out", async () => {
    if (!browser) return;
    const html = page(
      ".wide{width:1600px;background:#eee}",
      `<div class="wide" data-caelo-module-id="11111111-1111-4111-8111-111111111111">wide block</div>`,
    );
    for (const at of [DESKTOP, MOBILE]) {
      const { result } = await measure(html, at);
      // The document's scroll width rounds a device pixel up at 1.75x.
      expect(Math.abs((result.pageOverflow?.px ?? 0) - (1600 - at.width))).toBeLessThanOrEqual(1);
      expect(result.pageOverflow?.culprits).toEqual([
        {
          selector: ".wide",
          moduleId: "11111111-1111-4111-8111-111111111111",
          px: 1600 - at.width,
        },
      ]);
    }
  });

  it("names what widens the page, never the off-canvas menu of a fixed header", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "header{position:fixed;top:0;left:0;right:0} .drawer{position:absolute;left:100%;width:300px} .wide{width:1600px}",
        `<header><nav class="drawer">Menu</nav></header><div class="wide">wide</div>`,
      ),
    );
    expect(result.pageOverflow?.culprits.map((c) => c.selector)).toEqual([".wide"]);
  });

  it("reports text cut at the screen's edge when <body> hides sideways overflow", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        "body{overflow-x:hidden} .wide{width:1600px}",
        `<div class="wide">${"word ".repeat(80)}</div>`,
      ),
    );
    expect(result.pageOverflow).toBeNull();
    expect(result.clipped.map((c) => [c.selector, c.overflow])).toEqual([[".wide", "page"]]);
  });

  it("runs on a same-origin frame's document, as the chat panel calls it", async () => {
    if (!browser) return;
    const context = await browser.newContext({ viewport: DESKTOP });
    try {
      const p = await context.newPage();
      await p.setContent(`<iframe style="width:1280px;height:800px;border:0"></iframe>`);
      await p.evaluate((html: string) => {
        const frame = document.querySelector("iframe") as HTMLIFrameElement;
        const doc = frame.contentDocument as Document;
        doc.open();
        doc.write(html);
        doc.close();
      }, clippedHomepage());
      await p.addScriptTag({ content: `window.__measure = ${measureClippedText.toString()};` });
      const result = (await p.evaluate(() => {
        const frame = document.querySelector("iframe") as HTMLIFrameElement;
        const fn = (window as unknown as { __measure: typeof measureClippedText }).__measure;
        return fn({}, frame.contentDocument as Document);
      })) as ClippedTextMeasurement;
      expect(result.clipped.map((c) => [c.selector, c.count])).toEqual([
        [".feature-card__code code", 1],
      ]);
    } finally {
      await context.close();
    }
  });
});

describe("measureClippedText — round 2: only text a visitor sees cut", () => {
  it("leaves the hidden words of a rotating headline and a scrolled testimonial rotator alone", async () => {
    if (!browser) return;
    const words = `<h1>We build <span class="rot"><span class="rot__list"><span>websites</span><span>apps</span><span>brands</span></span></span></h1>`;
    const rotator = page(
      ".rot{display:inline-block;height:1.2em;line-height:1.2em;overflow:hidden;vertical-align:bottom} .rot__list{display:block} .rot__list span{display:block}",
      words,
    );
    const quotes = page(
      ".quotes{height:80px;overflow:hidden;width:600px} .quote{height:80px;margin:0}",
      `<div class="quotes"><p class="quote">Caelo let our team ship a new site in a week.</p><p class="quote">The AI fixes what the gate finds.</p><p class="quote">Finally a CMS that stages.</p></div><script>document.querySelector(".quotes").scrollTop = 80;</script>`,
    );
    for (const html of [rotator, quotes]) {
      expect((await measure(html)).result.clipped).toEqual([]);
    }
  });

  it("leaves collapsed menus, padded accordions and a read-more excerpt alone", async () => {
    if (!browser) return;
    const menu = page(
      ".menu{max-height:0;overflow:hidden;padding-top:8px}",
      `<nav><button aria-expanded="false">Menu</button><ul class="menu"><li><a href="#">Products</a></li><li><a href="#">Pricing</a></li></ul></nav>`,
    );
    const accordion = page(
      ".panel{max-height:0;overflow:hidden;padding:8px 16px}",
      `<div><button aria-expanded="false">What does it cost?</button><div class="panel"><p>It costs nothing to start; you pay your own cloud bill.</p></div></div>`,
    );
    const excerpt = page(
      ".desc{max-height:120px;overflow:hidden;position:relative;width:500px}",
      `<div class="desc"><p>${"This product description is long and gets truncated until the visitor clicks read more. ".repeat(6)}</p></div><button aria-expanded="false">Read more</button>`,
    );
    for (const html of [menu, accordion, excerpt]) {
      expect((await measure(html, MOBILE)).result.clipped).toEqual([]);
    }
  });

  it("does not judge a fixed header or an escaped absolute element by wrappers that cannot clip it", async () => {
    if (!browser) return;
    const header = `<header><a class="brand" href="/">Brand</a><a class="btn" href="#">Book a demo today</a></header><main style="padding-top:80px"><p>Body</p></main>`;
    const fixedCss =
      "header{position:fixed;top:0;left:0;right:0;display:flex;justify-content:space-between;padding:12px 24px;background:#fff}";
    for (const wrapper of [
      ".page{max-width:1000px;margin:0 auto;overflow-x:clip}",
      ".page{max-width:1000px;margin:0 auto;overflow:hidden} .deco{width:1200px;height:2px}",
    ]) {
      const { result } = await measure(
        page(`${wrapper} ${fixedCss}`, `<div class="page"><div class="deco"></div>${header}</div>`),
      );
      expect(result.clipped).toEqual([]);
    }
    // An absolute badge positioned against a section outside the clipping card.
    const escaped = await measure(
      page(
        ".section{position:relative;width:800px} .card{width:200px;height:60px;overflow:hidden} .card .deco{width:400px;height:2px} .badge{position:absolute;left:150px;top:0;white-space:nowrap}",
        `<div class="section"><div class="card"><div class="deco"></div><span class="badge">A badge label that runs past the card</span></div></div>`,
      ),
    );
    expect(escaped.result.clipped).toEqual([]);
    // Positioned against the card itself, the card clips it: reported.
    const held = await measure(
      page(
        ".card{position:relative;width:200px;height:60px;overflow:hidden} .card .deco{width:400px;height:2px} .badge{position:absolute;left:150px;top:0;white-space:nowrap}",
        `<div class="card"><div class="deco"></div><span class="badge">A badge label that runs past the card</span></div>`,
      ),
    );
    expect(held.result.clipped.map((c) => c.selector)).toEqual([".card"]);
  });

  it("does not measure text nobody sees: transparent, or visibility: hidden", async () => {
    if (!browser) return;
    for (const hide of ["opacity:0", "visibility:hidden"]) {
      const { result } = await measure(
        page(
          `.wrap{overflow-x:clip} nav ul{display:flex;justify-content:flex-end;gap:24px;list-style:none;margin:0;padding:0 24px} nav li{position:relative} .sub{position:absolute;left:0;top:100%;${hide};white-space:nowrap}`,
          `<div class="wrap"><nav><ul><li><a href="#">Products</a></li><li><a href="#">Company</a><div class="sub">Careers at Caelo and our open positions</div></li></ul></nav></div>`,
        ),
      );
      expect(result.clipped).toEqual([]);
    }
  });

  it("leaves tables in a scroll container and rows of items the visitor scrolls alone", async () => {
    if (!browser) return;
    const rows = [
      ["database_url", "postgres://admin@db.internal:5432/cms_admin"],
      ["gateway_url", "https://gateway.example.com/api/_caelo"],
    ];
    const table = page(
      ".tw{overflow-x:auto;margin:0 16px} table{border-collapse:collapse} td,th{padding:6px 10px;white-space:nowrap}",
      `<div class="tw"><table><tr><th>Name</th><th>Example</th></tr>${rows.map((r) => `<tr><td>${r[0]}</td><td><code>${r[1]}</code></td></tr>`).join("")}</table></div>`,
    );
    const gallery = page(
      ".gal{display:flex;gap:12px;overflow-x:auto;padding:0 16px} .gal > div{flex:0 0 260px;padding:8px}",
      `<div class="gal"><div>Card one with a few words of text in it</div><div>Card two with a few words of text in it</div><div>Card three</div></div>`,
    );
    const spans = page(
      ".tags{display:flex;gap:8px;overflow-x:auto;white-space:nowrap;padding:8px 16px;width:300px} .tags span{padding:4px 8px}",
      `<div class="tags"><span>Design</span><span>Development</span><span>Marketing</span><span>Performance</span><span>Accessibility</span></div>`,
    );
    const codeChips = page(
      ".row{display:flex;gap:8px;overflow-x:auto;padding:8px 16px;white-space:nowrap}",
      `<div class="row"><code>npm</code><code>yarn</code><code>pnpm</code><code>bun</code><code>deno</code><code>volta install</code><code>corepack enable</code></div>`,
    );
    const breadcrumb = page(
      ".bc{overflow-x:auto;white-space:nowrap;padding:8px 16px}",
      `<nav class="bc"><a href="/">Home</a> › <a href="/docs">Documentation</a> › <a href="/docs/guides">Guides</a> › <a href="#">Installing on Google Cloud</a></nav>`,
    );
    for (const html of [table, gallery, spans, codeChips, breadcrumb]) {
      expect((await measure(html, MOBILE)).result.clipped).toEqual([]);
    }
    // In a box that only clips, items of different kinds are not a scroller.
    const clipped = await measure(
      page(
        ".row{display:flex;gap:8px;overflow:hidden;padding:8px 16px;white-space:nowrap;width:300px}",
        `<div class="row"><span>Design</span><em>Development</em><b>Marketing and growth</b></div>`,
      ),
      MOBILE,
    );
    expect(clipped.result.clipped.map((c) => c.selector)).toEqual([".row"]);
  });
});

describe("measureClippedText — round 3", () => {
  it("reports the incident pill with a Copy button, scrolling or clipping", async () => {
    if (!browser) return;
    for (const overflow of ["overflow-x:auto", "overflow:hidden"]) {
      const { result } = await measure(
        page(
          `.pill{display:flex;gap:8px;align-items:center;width:302px;box-sizing:border-box;padding:8px 12px;${overflow};white-space:nowrap;font:14px monospace} .pill > *{flex:0 0 auto}`,
          `<div class="pill"><span class="prompt">$</span><code>caelo branch create pricing-refresh</code><button class="copy">Copy</button></div>`,
        ),
      );
      expect(result.clipped.map((c) => c.selector)).toEqual([".pill"]);
    }
  });

  it("reports a cut next to a menu toggle or a disclosure in a neighbour: only the control itself marks a collapse", async () => {
    if (!browser) return;
    const txt =
      "We design, build and run websites for companies that want their site to work. ".repeat(6);
    const hero = await measure(
      page(
        ".hero{height:170px;overflow:hidden;padding:16px;box-sizing:border-box} .hero p{line-height:24px;margin:0}",
        `<header><nav><button type="button" aria-expanded="false" aria-label="Menu">=</button><ul><li><a href="/">Home</a></li></ul></nav></header><section class="hero"><p>${txt}</p></section>`,
      ),
      MOBILE,
    );
    expect(hero.result.clipped.map((c) => [c.selector, c.axis])).toEqual([[".hero", "y"]]);
    const cards = await measure(
      page(
        ".grid{display:grid;grid-template-columns:repeat(3,300px);gap:16px} .card{height:120px;overflow:hidden;padding:12px} .card p{line-height:22px;margin:0}",
        `<div class="grid"><div class="card"><p>${txt}</p></div><div class="card"><p>Short</p><button aria-expanded="false">Details</button></div><div class="card"><p>Short</p></div></div>`,
      ),
    );
    expect(cards.result.clipped.map((c) => [c.selector, c.axis])).toEqual([[".card", "y"]]);
  });

  it("counts cut boxes, not ellipses or SVG shapes: a correct page is never incomplete", async () => {
    if (!browser) return;
    const circles = Array.from(
      { length: 52_000 },
      (_, i) => `<circle cx="${i % 600}" cy="${(i * 7) % 300}" r="1"/>`,
    ).join("");
    const titles = Array.from(
      { length: 60 },
      (_, i) => `<div class="t">A card title number ${i} that is far too long</div>`,
    ).join("");
    const { result } = await measure(
      page(
        ".t{width:150px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis} .cut{width:150px;overflow:hidden;white-space:nowrap}",
        `<svg width="600" height="300">${circles}</svg>${titles}<div class="cut">A label after the chart that is cut off</div>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(result.clipped.filter((c) => c.severity === "error").map((c) => c.selector)).toEqual([
      ".cut",
    ]);
    expect(result.clipped.filter((c) => c.severity === "info")).toHaveLength(1);
  });
});

describe("measureClippedText — Codex on 29fc3f273", () => {
  it("reports a line centred in a box too narrow for it, cut at both ends", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".t{width:150px;overflow:hidden;white-space:nowrap;display:flex;justify-content:center}",
        `<div class="t"><span>A title that is far too long for its box</span></div>`,
      ),
    );
    expect(result.clipped.map((c) => c.selector)).toEqual([".t"]);
    // Both hidden ends count: about 47px on each side of a 244px line.
    expect(result.clipped[0]?.px).toBeGreaterThan(80);
  });
});

describe("measureClippedText — Codex on 712f615a1", () => {
  it("says the measurement is incomplete on a page with more elements than the walk reads", async () => {
    if (!browser) return;
    const filler = "<i></i>".repeat(50_100);
    const { result } = await measure(
      page(
        ".cut{width:150px;overflow:hidden;white-space:nowrap}",
        `<div>${filler}</div><div class="cut">A label far past the walk that is cut off</div>`,
      ),
    );
    expect(result.truncated).toBe(true);
  });
});

describe("measureClippedText — Codex on 6ab98ac6f", () => {
  it("finds a line cut at the left edge of a left-to-right box, which adds no scroll overflow", async () => {
    if (!browser) return;
    // Content aligned to the end that does not fit runs out of the box's
    // start side: a flex row packed at its end, a right-to-left block in a
    // left-to-right box. (`text-align: right` alone does not do it in
    // Chromium: a line too long for its box starts at the left edge and
    // overflows to the right, which `scrollWidth` counts.)
    for (const css of [
      ".cut{width:150px;overflow:hidden;display:flex;justify-content:flex-end;white-space:nowrap}",
      ".cut{width:150px;overflow:hidden;white-space:nowrap} .cut span{display:block;direction:rtl}",
    ]) {
      const { result, raw } = await measure(
        page(
          css,
          `<div class="cut"><span>The start of this label runs past the box's left edge</span></div>`,
        ),
        DESKTOP,
        ".cut",
      );
      // The box reports no scrollable overflow at all...
      expect(raw).toEqual([0]);
      // ...and the line is still cut, at its start.
      expect(result.clipped.map((c) => [c.selector, c.axis, c.severity])).toEqual([
        [".cut", "x", "error"],
      ]);
      expect(result.clipped[0]?.px).toBeGreaterThan(100);
    }
  });
});

describe("measureClippedTextWhenFontsReady — the operator's capture frame", () => {
  // A real web font, served slowly: monospace `i` is twice as wide as a
  // serif one, so the line fits in the fallback and is cut in the font.
  // (The admin ships this font; the hoisted install puts it here.)
  const FONT = readFileSync(
    require.resolve("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2"),
  );
  const FRAME = `<style>@font-face{font-family:Wide;src:url(/font.woff2) format("woff2")} body{margin:0} .t{font:16px Wide, serif;width:150px;overflow:hidden;white-space:nowrap}</style><div class="t">${"i".repeat(20)}</div>`;

  async function inFrame(fontDelayMs: number, timeoutMs: number) {
    const server = serve({
      "/": () => htmlResponse(`<!doctype html><iframe style="width:800px;height:400px"></iframe>`),
      "/font.woff2": () =>
        new Promise<Response>((resolve) =>
          setTimeout(
            () => resolve(new Response(FONT, { headers: { "content-type": "font/woff2" } })),
            fontDelayMs,
          ),
        ),
    });
    const context = await browser.newContext({ viewport: DESKTOP });
    try {
      const p = await context.newPage();
      await p.goto(`${server.base}/`);
      await p.addScriptTag({
        content: `${measureClippedText.toString()}\nwindow.__whenReady = ${measureClippedTextWhenFontsReady.toString()};`,
      });
      return (await p.evaluate(
        async ({ html, timeoutMs }: { html: string; timeoutMs: number }) => {
          const doc = (document.querySelector("iframe") as HTMLIFrameElement)
            .contentDocument as Document;
          doc.open();
          doc.write(html);
          doc.close();
          const fn = (
            window as unknown as {
              __whenReady: typeof measureClippedTextWhenFontsReady;
              measureClippedText: typeof measureClippedText;
            }
          ).__whenReady;
          const now = (
            window as unknown as { measureClippedText: typeof measureClippedText }
          ).measureClippedText({}, doc);
          try {
            return { now, ready: await fn(doc, { fontTimeoutMs: timeoutMs }) };
          } catch (e) {
            return { now, error: (e as Error).message };
          }
        },
        { html: FRAME, timeoutMs },
      )) as { now: ClippedTextMeasurement; ready?: ClippedTextMeasurement; error?: string };
    } finally {
      await context.close();
      server.stop();
    }
  }

  it("measures in the web font the picture shows, not the fallback", async () => {
    if (!browser) return;
    const r = await inFrame(400, 5000);
    // Measured at once, the fallback font fits: the bug this wait fixes.
    expect(r.now.clipped).toEqual([]);
    expect(r.ready?.clipped.map((c) => c.selector)).toEqual([".t"]);
  });

  it("says the measurement is missing when the fonts do not load in time", async () => {
    if (!browser) return;
    const r = await inFrame(3000, 300);
    expect(r.error).toBe("the page's web fonts were still loading after 300 ms");
  });
});

/**
 * The layout half of the audit browser's pass over `url` (page-browser.ts),
 * which also reads the page's text (page-browser.test.ts).
 */
const layoutOf = (url: string) => measurePageLayout(browser as MeasuringBrowser, url);

describe("measurePageLayout — the layout the audit browser measures", () => {
  it("measures at Lighthouse's mobile emulation, the one its runs use", async () => {
    const specifier = "lighthouse/core/config/constants.js";
    const { screenEmulationMetrics } = (await import(specifier)) as {
      screenEmulationMetrics: {
        mobile: { width: number; height: number; deviceScaleFactor: number; mobile: boolean };
      };
    };
    const m = screenEmulationMetrics.mobile;
    expect(LAYOUT_WIDTHS[0]).toEqual({
      width: m.width,
      height: m.height,
      deviceScaleFactor: m.deviceScaleFactor,
      isMobile: m.mobile,
    });
    expect(LAYOUT_WIDTHS.map((w) => w.width)).toEqual([412, 1280]);
  }, 60_000);

  it("loads a served page at both widths and reports what each cuts", async () => {
    if (!browser) return;
    const server = serve({ "/": () => htmlResponse(clippedHomepage()) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      expect(layout.widths.map((w) => [w.width, w.settled])).toEqual([
        [412, true],
        [1280, true],
      ]);
      for (const w of layout.widths) {
        expect(w.measurement.clipped[0]?.selector).toBe(".feature-card__code code");
      }
      const missing = await layoutOf(`${server.base}/gone`);
      // Every width is its own load, and says why it has no measurement.
      expect(missing).toEqual({
        kind: "failed",
        message: `${server.base}/gone answered HTTP 404 at 412px; ${server.base}/gone answered HTTP 404 at 1280px`,
      });
    } finally {
      server.stop();
    }
  }, 60_000);

  it("measures a slide-in reveal where it comes to rest, the same on every run", async () => {
    if (!browser) return;
    const reveal = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:0;overflow-x:hidden;font:16px sans-serif} .container{padding:0 16px} .spacer{height:2400px}
.reveal{transform:translateX(60px);transition:transform .6s} .reveal.in{transform:none}
</style></head><body><section class="container"><h2>Services</h2>
<p class="reveal">We design, build and run websites for companies that want their site to work as hard as they do, with clear copy, fast pages and measurable results.</p>
<div class="spacer"></div>
<p class="reveal">Below the first screen: a second paragraph that slides in from the right as the visitor scrolls down to it on a phone.</p>
</section><script>
const io = new IntersectionObserver((entries) => entries.forEach((e) => {
  if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
}));
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
</script></body></html>`;
    // Measured where the reveal starts, it reads as text cut at the screen's edge.
    const raw = await measure(reveal, MOBILE);
    expect(raw.result.clipped.map((c) => c.overflow)).toContain("page");
    const server = serve({ "/": () => htmlResponse(reveal) });
    try {
      const first = await layoutOf(`${server.base}/`);
      const second = await layoutOf(`${server.base}/`);
      if (first.kind !== "measured") throw new Error(first.message);
      for (const w of first.widths) {
        expect(w.settled).toBe(true);
        expect(w.measurement.clipped).toEqual([]);
      }
      expect(second).toEqual(first);
    } finally {
      server.stop();
    }
  }, 60_000);

  it("leaves a ticker and a rotating headline out: their motion was stopped to settle the page", async () => {
    if (!browser) return;
    const ticker = page(
      ".ticker{overflow:hidden;white-space:nowrap;width:600px} .ticker p{display:inline-block;margin:0;animation:t 20s linear infinite} @keyframes t{from{transform:translateX(0)}to{transform:translateX(-100%)}}",
      `<div class="ticker"><p>Breaking: Caelo 0.13 ships with the new layout check, faster stages, and a redesigned editor toolbar</p></div>`,
    );
    const rotator = page(
      ".rot{display:inline-block;height:1.2em;line-height:1.2em;overflow:hidden;vertical-align:bottom} .rot__list{display:block;animation:rot 6s infinite} .rot__list span{display:block} @keyframes rot{0%,30%{transform:translateY(0)}33%,63%{transform:translateY(-1.2em)}66%,96%{transform:translateY(-2.4em)}}",
      `<h1>We build <span class="rot"><span class="rot__list"><span>websites</span><span>apps</span><span>brands</span></span></span></h1>`,
    );
    // At rest the ticker's line is cut: the raw measurement reports it.
    expect((await measure(ticker)).result.clipped.map((c) => c.selector)).toEqual([".ticker"]);
    const server = serve({
      "/ticker": () => htmlResponse(ticker),
      "/rot": () => htmlResponse(rotator),
    });
    try {
      for (const path of ["/ticker", "/rot"]) {
        const layout = await layoutOf(`${server.base}${path}`);
        if (layout.kind !== "measured") throw new Error(layout.message);
        const w1280 = layout.widths.find((w) => w.width === 1280);
        expect(w1280?.measurement.clipped).toEqual([]);
      }
    } finally {
      server.stop();
    }
  }, 60_000);

  it("measures text in decorative repeating motion at rest when the cut is larger than the motion", async () => {
    if (!browser) return;
    const floating = page(
      ".float{animation:float 4s ease-in-out infinite;width:260px;padding:16px} @keyframes float{50%{transform:translateY(-6px)}} .float code{display:block;overflow-x:auto;white-space:nowrap}",
      `<div class="float"><code>$ caelo branch create pricing-refresh --sandbox</code></div>`,
    );
    const pulsing = page(
      ".btn{display:inline-block;width:140px;padding:10px 12px;overflow:hidden;white-space:nowrap;animation:pulse 2s infinite} @keyframes pulse{50%{transform:scale(1.05)}}",
      `<a class="btn" href="#">Start your free trial today</a>`,
    );
    const server = serve({
      "/float": () => htmlResponse(floating),
      "/pulse": () => htmlResponse(pulsing),
    });
    try {
      for (const [path, selector] of [
        ["/float", ".float code"],
        ["/pulse", ".btn"],
      ] as const) {
        const layout = await layoutOf(`${server.base}${path}`);
        if (layout.kind !== "measured") throw new Error(layout.message);
        const w1280 = layout.widths.find((w) => w.width === 1280);
        expect(w1280?.measurement.clipped.map((c) => c.selector)).toEqual([selector]);
      }
    } finally {
      server.stop();
    }
  }, 60_000);

  it("waits again for a web font that text revealed on scroll starts loading", async () => {
    if (!browser) return;
    const font = readFileSync(
      require.resolve("@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2"),
    );
    const revealed = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
@font-face{font-family:Wide;src:url(/font.woff2) format("woff2")}
body{margin:0;font:16px serif} .spacer{height:2400px}
.t{display:none;font:16px Wide, serif;width:150px;overflow:hidden;white-space:nowrap} .t.on{display:block}
</style></head><body><div class="spacer"></div><div id="s">.</div><div class="t">${"i".repeat(20)}</div><script>
const io = new IntersectionObserver((entries) => entries.forEach((e) => {
  if (e.isIntersecting) document.querySelector(".t").classList.add("on");
}));
io.observe(document.getElementById("s"));
</script></body></html>`;
    const server = serve({
      "/": () => htmlResponse(revealed),
      "/font.woff2": () =>
        new Promise<Response>((resolve) =>
          setTimeout(
            () => resolve(new Response(font, { headers: { "content-type": "font/woff2" } })),
            1500,
          ),
        ),
    });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      const w1280 = layout.widths.find((w) => w.width === 1280);
      // In the serif fallback the line fits; in the web font it is cut.
      expect(w1280?.measurement.clipped.map((c) => c.selector)).toEqual([".t.on"]);
      expect(w1280?.settled).toBe(true);
    } finally {
      server.stop();
    }
  }, 60_000);

  it("gives no finding for a script tween still moving, and leaves that width unsettled", async () => {
    if (!browser) return;
    const filler = Array.from(
      { length: 4 },
      (_, i) => `<p style="height:300px">Section ${i}</p>`,
    ).join("");
    const tween = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:0;overflow-x:hidden;font:16px sans-serif} .container{padding:0 16px} .reveal{transform:translateX(60px)}
</style></head><body><section class="container">${filler}
<p class="reveal">We design, build and run websites for companies that want their site to work as hard as they do, with clear copy, fast pages and measurable results.</p>
<p style="height:300px">After</p></section><script>
const io = new IntersectionObserver((entries) => entries.forEach((e) => {
  if (!e.isIntersecting) return;
  io.unobserve(e.target);
  const t0 = performance.now();
  const el = e.target;
  (function step(t) {
    const k = Math.min(1, (t - t0) / 4000);
    el.style.transform = "translateX(" + 60 * (1 - k) + "px)";
    if (k < 1) requestAnimationFrame(step);
  })(t0);
}));
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
</script></body></html>`;
    const server = serve({ "/": () => htmlResponse(tween) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      const mobile = layout.widths.find((w) => w.width === 412);
      expect(mobile?.measurement.clipped).toEqual([]);
      expect(mobile?.settled).toBe(false);
    } finally {
      server.stop();
    }
  }, 60_000);

  it("measures a reveal that hides again out of view as nothing seen, not as cut", async () => {
    if (!browser) return;
    const filler = Array.from(
      { length: 4 },
      (_, i) => `<p style="height:300px">Section ${i}</p>`,
    ).join("");
    const toggle = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:0;overflow-x:hidden;font:16px sans-serif} .container{padding:0 16px}
.reveal{opacity:0;transform:translateX(60px);transition:opacity .6s,transform .6s} .reveal.in{opacity:1;transform:none}
</style></head><body><section class="container">${filler}
<p class="reveal">We design, build and run websites for companies that want their site to work as hard as they do, with clear copy, fast pages and measurable results.</p>
${filler}</section><script>
const io = new IntersectionObserver((entries) => entries.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)));
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
</script></body></html>`;
    const server = serve({ "/": () => htmlResponse(toggle) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      for (const w of layout.widths) expect(w.measurement.clipped).toEqual([]);
    } finally {
      server.stop();
    }
  }, 60_000);

  it("measures in a world of its own: page scripts cannot hide what it finds or break it", async () => {
    if (!browser) return;
    const hostile = clippedHomepage().replace(
      "</body>",
      `<script>
Range.prototype.getClientRects = function () { return []; };
Element.prototype.checkVisibility = function () { return false; };
window.getComputedStyle = function () { throw new Error("no styles for you"); };
document.getAnimations = function () { throw new Error("no animations for you"); };
</script></body>`,
    );
    const server = serve({ "/": () => htmlResponse(hostile) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      for (const w of layout.widths) {
        expect(w.measurement.clipped.map((c) => c.selector)).toEqual([".feature-card__code code"]);
      }
    } finally {
      server.stop();
    }
  }, 60_000);

  it("judges a reveal that hides again off screen where it is in view, above and below the screen (#1906 review)", async () => {
    if (!browser) return;
    // AOS `mirror` / an IntersectionObserver without `once`: off screen the
    // text is back in its hidden state, shifted 60px right by a transform
    // only (opacity stays), which reads as text cut at the page's edge
    // wherever it is not in view. A visitor sees it only in view, revealed.
    const PARA =
      "Our team plans, designs and ships websites for small companies across the region, from the first sketch to the launch and beyond, with clear prices and no surprises along the way.";
    const sections = [1, 2, 3, 4, 5]
      .map(
        (n) =>
          `<section data-caelo-module-id="5555555${n}-5555-4555-8555-555555555555"><p class="aos">${PARA}</p></section>`,
      )
      .join("");
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title>
<style>body{margin:0;overflow-x:hidden;font:18px/1.5 sans-serif}section{padding:40px 24px;min-height:900px}
.aos{transition:transform .5s}.aos.pre{transform:translateX(60px)}.aos.pre.in{transform:none}</style></head><body>
${sections}
<script>(function(){
  var els = document.querySelectorAll('.aos');
  els.forEach(function(e){ e.classList.add('pre'); });
  var io = new IntersectionObserver(function(es){ es.forEach(function(e){ e.target.classList.toggle('in', e.isIntersecting); }); });
  els.forEach(function(e){ io.observe(e); });
})();</script></body></html>`;
    const server = serve({ "/": () => htmlResponse(page) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      expect(layout.widths.map((w) => [w.width, w.measurement.clipped])).toEqual([
        [412, []],
        [1280, []],
      ]);
    } finally {
      server.stop();
    }
  }, 60_000);

  it("still finds a cut that shows in view: the incident's pill far down a long page", async () => {
    if (!browser) return;
    // The pill lies below several screens of text, so only a step that
    // scrolled to it sees it.
    const filler = `<div style="height:3000px"></div>`;
    const page = clippedHomepage().replace("<body>", `<body>${filler}`);
    const server = serve({ "/": () => htmlResponse(page) });
    try {
      const layout = await layoutOf(`${server.base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      for (const w of layout.widths) {
        expect(w.measurement.clipped[0]?.selector).toBe(".feature-card__code code");
        expect(w.measurement.truncated).toBe(false);
      }
    } finally {
      server.stop();
    }
  }, 60_000);

  /** One width's measurement of `html` (layout-width.ts), timed. */
  async function widthOf(html: string, at: (typeof LAYOUT_WIDTHS)[number]) {
    const server = serve({ "/": () => htmlResponse(html) });
    try {
      const started = Date.now();
      const r = await measureLayoutWidth(browser as MeasuringBrowser, `${server.base}/`, at);
      if (!r.ok) throw new Error(r.message);
      return { ...r.width, ms: Date.now() - started };
    } finally {
      server.stop();
    }
  }
  const PHONE = LAYOUT_WIDTHS[0] as (typeof LAYOUT_WIDTHS)[number];
  const PARA =
    "Our team plans, designs and ships websites for small companies across the region, from the first sketch to the launch and beyond, with clear prices and no surprises along the way.";

  it("measures a clean 100-paragraph article in full on the phone, with no limit reached (#1906 review)", async () => {
    if (!browser) return;
    // About 33,700px at 412px: every paragraph 60 words in spans.
    const article = page(
      "main{padding:16px;font:18px/1.5 sans-serif}",
      `<main>${Array.from(
        { length: 100 },
        (_, i) =>
          `<p>${Array.from({ length: 60 }, (_, k) => `<span>w${i}x${k}</span>`).join(" ")}</p>`,
      ).join("")}</main>`,
    );
    const w = await widthOf(article, PHONE);
    expect(w.measurement).toMatchObject({ clipped: [], truncated: false, pageOverflow: null });
    expect(w.settled).toBe(true);
  }, 120_000);

  it("leaves a listing of 80 cards with ellipsis titles clean, settled and complete", async () => {
    if (!browser) return;
    const listing = page(
      ".card{margin:16px;padding:16px;height:280px;border:1px solid #ccc}.card h3{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      `<main>${Array.from(
        { length: 80 },
        (_, i) =>
          `<div class="card"><h3>Product ${i}: a very long product title that does not fit the card</h3><p>Short text.</p></div>`,
      ).join("")}</main>`,
    );
    const w = await widthOf(listing, PHONE);
    expect(w.measurement.clipped.filter((c) => c.severity !== "info")).toEqual([]);
    expect(w.measurement.truncated).toBe(false);
    expect(w.settled).toBe(true);
  }, 120_000);

  it("measures the rest of a page past its steps in one final pass, so a cut there is still found", async () => {
    if (!browser) return;
    const html = clippedHomepage().replace("<body>", `<body><div style="height:240000px"></div>`);
    const w = await widthOf(html, PHONE);
    expect(w.measurement.clipped[0]?.selector).toBe(".feature-card__code code");
    expect(w.measurement.truncated).toBe(false);
  }, 180_000);

  it("judges a fixed bar that shows only after the hero is scrolled past", async () => {
    if (!browser) return;
    const html = page(
      ".bar{position:fixed;top:0;left:0;right:0;height:56px;background:#fff;display:none}.bar.on{display:block}.bar .t{display:block;width:240px;overflow:hidden;white-space:nowrap;padding:16px 0;margin-left:16px}main{padding:16px}",
      `<div class="bar"><span class="t">Book a free 30-minute strategy call with our team today</span></div><main>${`<p>${PARA}</p>`.repeat(24)}</main>`,
    ).replace(
      "</body>",
      "<script>addEventListener('scroll',function(){document.querySelector('.bar').classList.toggle('on',scrollY>300)},{passive:true});</script></body>",
    );
    for (const at of LAYOUT_WIDTHS) {
      const w = await widthOf(html, at);
      expect(w.measurement.clipped.map((c) => [c.selector, c.overflow])).toEqual([
        [".t", "hidden"],
      ]);
    }
  }, 120_000);

  it("judges a reveal that runs only well up the screen once it ran (rootMargin -30%)", async () => {
    if (!browser) return;
    // A footer below lets every paragraph reach the upper 70% of the screen,
    // so each one is revealed where a visitor reads it.
    const html = page(
      "body{overflow-x:hidden}main{padding:0 24px}.r{transform:translateX(60px)}.r.in{transform:none}footer{height:1200px}",
      `<main>${Array.from({ length: 30 }, (_, i) => `<p class="r" style="margin:0 0 ${37 + (i % 7) * 11}px">${PARA} ${i}</p>`).join("")}</main><footer>Footer</footer>`,
    ).replace(
      "</body>",
      "<script>var io=new IntersectionObserver(function(es){es.forEach(function(e){e.target.classList.toggle('in',e.isIntersecting)})},{rootMargin:'0px 0px -30% 0px'});document.querySelectorAll('.r').forEach(function(e){io.observe(e)});</script></body>",
    );
    for (const at of LAYOUT_WIDTHS) {
      const w = await widthOf(html, at);
      expect(w.measurement.clipped).toEqual([]);
    }
  }, 120_000);

  it("confirms each box on its own: a box a script still moves never hides a steady cut of its selector (Codex on fb4403518)", async () => {
    if (!browser) return;
    // Two pills of one selector in one module: the first one's text is
    // moved by a script on every frame, the second is cut by a steady 20px
    // or so.
    const html = page(
      ".pill{display:block;width:200px;overflow:hidden;white-space:nowrap;margin:16px;font:16px monospace}",
      `<div data-caelo-module-id="${CARD_MODULE_ID}"><span class="pill"><span class="moving">$ caelo branch create pricing-refresh</span></span><span class="pill">$ caelo branch create x</span></div>`,
    ).replace(
      "</body>",
      "<script>var m=document.querySelector('.moving');m.style.display='inline-block';requestAnimationFrame(function f(t){m.style.marginLeft=Math.round(40*Math.sin(t/37))+'px';requestAnimationFrame(f)});</script></body>",
    );
    const w = await widthOf(html, PHONE);
    const pills = w.measurement.clipped.filter((c) => c.selector === ".pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]?.count).toBe(1);
    expect(pills[0]?.px).toBeGreaterThan(10);
    expect(w.settled).toBe(false);
  }, 120_000);

  it("leaves a large heading pulled out by its side bearing alone, and still finds a real start-edge cut", async () => {
    if (!browser) return;
    // Optical alignment: 6px of a 72px heading's line box, no ink.
    const optical = page(
      ".wrap{overflow:hidden}.wrap h1{font-size:72px;margin:0 0 0 -6px;line-height:1.1}main{padding:24px}",
      `<main><div class="wrap"><h1>Websites</h1></div></main>`,
    );
    expect((await widthOf(optical, PHONE)).measurement.clipped).toEqual([]);
    const pulled = optical.replace("margin:0 0 0 -6px", "margin:0 0 0 -30px");
    expect((await widthOf(pulled, PHONE)).measurement.clipped.map((c) => c.selector)).toEqual([
      ".wrap",
    ]);
  }, 120_000);
});

describe("scrollSteps — the measurement's steps through a page", () => {
  it("measures a page of one screen in one step that judges every line", () => {
    expect(scrollSteps(800, 0)).toEqual({
      steps: [{ at: 0, top: -1e9, bottom: 1e9 }],
      capped: false,
    });
  });

  it("gives every line of a longer page one band, the first open upwards and the last downwards", () => {
    const { steps, capped } = scrollSteps(800, 1700);
    expect(capped).toBe(false);
    expect(steps.map((s) => s.at)).toEqual([0, 280, 560, 840, 1120, 1400, 1680, 1700]);
    expect(steps[0]?.top).toBe(-1e9);
    expect(steps.at(-1)?.bottom).toBe(1e9);
    for (let i = 1; i < steps.length; i += 1) {
      expect(steps[i]?.top).toBe(steps[i - 1]?.bottom as number);
    }
    // A middle band is the upper part of the screen, 120px to 400px of it,
    // where a reveal that waits until its element is well up has run.
    expect(steps[1]).toEqual({ at: 280, top: 400, bottom: 680 });
  });

  it("reaches 100,000px on the phone in its steps, and says when a page goes on past them", () => {
    expect(scrollSteps(823, 100_000).capped).toBe(false);
    const { steps, capped } = scrollSteps(800, 200_000);
    expect(capped).toBe(true);
    expect(steps).toHaveLength(400);
    // The rest is measured by the final pass, from where the last band ends.
    expect(steps.at(-1)?.bottom).toBeLessThan(1e9);
  });
});
