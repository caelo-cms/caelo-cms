// SPDX-License-Identifier: MPL-2.0

/**
 * The clipped-text measurement (@caelo-cms/shared `measureClippedText`)
 * and the audit browser's page measurement (layout-measure.ts) in a real
 * Chromium: layout is browser knowledge, so these tests render. The
 * repo's bundled Chromium runs them; without it they skip loudly locally
 * and FAIL under CI, whose test job installs it.
 *
 * The first cases are the real-AI suite's failure of 2026-12-02: the
 * feature cards' one-line command pills cut "pricing-refresh" and
 * "--sandbox" at 1280px (fixtures/clipped-homepage.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ClippedTextMeasurement, measureClippedText } from "@caelo-cms/shared";
import { launchBundledChromium } from "@caelo-cms/site-importer";
import { LAYOUT_WIDTHS, type LayoutBrowser, measurePageLayout } from "../layout-measure.js";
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

const page = (css: string, body: string) =>
  `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font:16px sans-serif} ${css}</style></head><body>${body}</body></html>`;

describe("measureClippedText — the 2026-12-02 homepage", () => {
  it("flags the published feature-card pills at 1280px with the pixels each box lacks", async () => {
    if (!browser) return;
    const { result, raw } = await measure(clippedHomepage(), DESKTOP, ".feature-card__code code");
    // Two of three pills do not fit their 302px box; the third does.
    expect(raw.filter((px) => px > 1)).toHaveLength(2);
    expect(raw[2]).toBe(0);
    expect(result.pageOverflow).toBeNull();
    expect(result.clipped).toHaveLength(1);
    const [item] = result.clipped;
    expect(item).toMatchObject({
      selector: ".feature-card__code code",
      moduleId: CARD_MODULE_ID,
      count: 2,
      severity: "error",
      overflow: "auto",
      text: "$ caelo branch create pricing-refresh",
    });
    // The measured line overshoot is the box's own scroll overflow (19px
    // in the incident's JetBrains Mono; any 0.6em monospace lands near it).
    expect(Math.abs((item?.px ?? 0) - Math.max(...raw))).toBeLessThanOrEqual(1);
    expect(item?.px).toBeGreaterThanOrEqual(15);
    expect(item?.px).toBeLessThanOrEqual(25);
  });

  it("flags them at Lighthouse's mobile width too, where the cards stack", async () => {
    if (!browser) return;
    const { result, raw } = await measure(clippedHomepage(), MOBILE, ".feature-card__code code");
    expect(result.viewportWidth).toBe(412);
    expect(result.clipped.map((c) => [c.selector, c.count])).toEqual([
      [".feature-card__code code", raw.filter((px) => px > 1).length],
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

  it("leaves carousels and scrollers that move whole items alone", async () => {
    if (!browser) return;
    const carousel = page(
      ".car{overflow:hidden;width:300px} .track{display:flex} .slide{flex:0 0 300px;padding:10px;box-sizing:border-box}",
      `<div class="car"><div class="track"><div class="slide">Slide one text that wraps inside its slide</div><div class="slide">Slide two text</div><div class="slide">Slide three</div></div></div>`,
    );
    const peeking = page(
      ".sc{overflow-x:auto;display:flex;gap:12px;width:320px} .card{flex:0 0 260px;border:1px solid #ccc;padding:8px}",
      `<div class="sc"><div class="card">Card one with a few words of text</div><div class="card">Card two with a few words of text</div></div>`,
    );
    const table = page(
      ".tw{overflow-x:auto;width:300px} td{padding:4px 12px;white-space:nowrap}",
      `<div class="tw"><table><tr><td>Column one</td><td>Column two</td><td>Column three</td><td>Column four</td></tr></table></div>`,
    );
    for (const html of [carousel, peeking, table]) {
      expect((await measure(html)).result.clipped).toEqual([]);
    }
  });

  it("leaves text without a box and screen-reader-only text alone", async () => {
    if (!browser) return;
    const { result } = await measure(
      page(
        ".sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap} .t{width:150px;overflow:hidden;white-space:nowrap;display:none}",
        `<span class="sr">Screen reader only text that is long</span><div class="t">A title that is far too long for its box</div>`,
      ),
    );
    expect(result.clipped).toEqual([]);
  });

  it("still measures a section that fades in on scroll (transparent until then)", async () => {
    if (!browser) return;
    const { result } = await measure(
      clippedHomepage(".feature-grid{opacity:0;transform:translateY(20px)}"),
    );
    expect(result.clipped.map((c) => [c.selector, c.count])).toEqual([
      [".feature-card__code code", 2],
    ]);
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

  it("reports text-overflow: ellipsis, overflow: clip, right-to-left text and inline tokens", async () => {
    if (!browser) return;
    const long = "A title that is far too long for its box";
    const cases: [string, string, string][] = [
      [
        ".t{width:150px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",
        `<div class="t">${long}</div>`,
        "ellipsis",
      ],
      [
        ".t{width:150px;overflow-x:clip;white-space:nowrap}",
        `<div class="t">${long}</div>`,
        "clip",
      ],
      [
        ".t{direction:rtl;width:150px;overflow:hidden;white-space:nowrap}",
        `<div class="t">${long}</div>`,
        "hidden",
      ],
      [
        "code{display:block;overflow-x:auto;white-space:nowrap;width:150px}",
        `<code><span class="k">caelo</span> <span class="k">branch</span> <span class="k">create</span> <span class="k">pricing-refresh</span></code>`,
        "auto",
      ],
    ];
    for (const [css, body, overflow] of cases) {
      const { result } = await measure(page(css, body));
      expect(result.clipped).toHaveLength(1);
      expect(result.clipped[0]?.overflow).toBe(overflow);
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
        [".feature-card__code code", 2],
      ]);
    } finally {
      await context.close();
    }
  });
});

describe("measurePageLayout — the audit browser's measurement", () => {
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
  });

  it("loads a served page at both widths and reports what each cuts", async () => {
    if (!browser) return;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/"
          ? new Response(clippedHomepage(), { headers: { "content-type": "text/html" } })
          : new Response("not found", { status: 404 }),
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const layout = await measurePageLayout(browser as LayoutBrowser, `${base}/`);
      if (layout.kind !== "measured") throw new Error(layout.message);
      expect(layout.widths.map((w) => w.width)).toEqual([412, 1280]);
      for (const w of layout.widths) {
        expect(w.measurement.clipped[0]?.selector).toBe(".feature-card__code code");
      }
      const missing = await measurePageLayout(browser as LayoutBrowser, `${base}/gone`);
      expect(missing).toEqual({
        kind: "failed",
        message: `${base}/gone answered HTTP 404 at 412px`,
      });
    } finally {
      server.stop(true);
    }
  });
});
