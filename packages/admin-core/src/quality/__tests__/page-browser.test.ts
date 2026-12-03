// SPDX-License-Identifier: MPL-2.0

/**
 * The audit browser's one pass over a page (page-browser.ts), against a
 * local Bun.serve fixture in the repo's Playwright Chromium.
 *
 * Issue #1886 — it reads a page's module text after its scripts ran. The
 * pages are the cases the issue names: a split-flap board that rewrites
 * its cells and adds a header, rows built from a `fetch` (#1844), and a
 * page whose scripts only show, hide and reorder, next to a plugin region
 * and a banner outside every module. The same pass measures the layout
 * (the `layout` check; its cases are clipped-text.test.ts), loading each
 * page once per width and never once more for the text.
 *
 * When Chromium is not installed the suite skips LOUDLY locally and FAILS
 * under CI, whose test job installs it (as site-importer's
 * hidden-elements.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { launchBundledChromium } from "@caelo-cms/site-importer";
import { LAYOUT_WIDTHS } from "../layout-measure.js";
import type { MeasuringBrowser } from "../layout-width.js";
import { measurePageInBrowser } from "../page-browser.js";

const BOARD = "11111111-1111-4111-8111-111111111111";
const ROWS = "22222222-2222-4222-8222-222222222222";
const TABS = "33333333-3333-4333-8333-333333333333";
const INTRO = "44444444-4444-4444-8444-444444444444";

const page = (body: string, script: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title></head><body>${body}<script>${script}</script></body></html>`;

const FLAP_PAGE = page(
  `<section class="board" data-caelo-module-id="${BOARD}"><h2>Departures</h2><table><tbody>` +
    `<tr class="board__row"><td class="board__cell">About me</td><td>Boarding</td></tr>` +
    `</tbody></table></section>`,
  `(function () {
    var CHARS = " ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    var board = document.querySelector(".board");
    var head = document.createElement("div");
    "Flight|Destination|Gate|Status".split("|").forEach(function (h) {
      var s = document.createElement("span");
      s.textContent = h;
      head.appendChild(s);
    });
    board.prepend(head);
    document.querySelectorAll(".board__cell").forEach(function (cell) {
      var text = cell.textContent.toUpperCase();
      cell.textContent = "";
      for (var i = 0; i < text.length; i++) {
        var ch = text[i];
        var flap = document.createElement("span");
        flap.innerHTML = '<span class="top">' + ch + '</span><span class="bottom">' + ch + '</span>';
        flap.querySelector(".top").textContent = CHARS[(i * 7) % CHARS.length];
        cell.appendChild(flap);
      }
    });
  })();`,
);

const ROWS_PAGE = page(
  `<table class="pt" data-caelo-module-id="${ROWS}"><tbody class="pt-body"></tbody></table>`,
  `fetch("/plans.json").then(function (r) { return r.json(); }).then(function (rows) {
    var tb = document.querySelector(".pt-body");
    rows.forEach(function (r) {
      var tr = document.createElement("tr");
      var td = document.createElement("td");
      td.textContent = r.name;
      tr.appendChild(td);
      tb.appendChild(tr);
    });
  });`,
);

const CLEAN_PAGE = page(
  `<div class="tabs" data-caelo-module-id="${TABS}">` +
    `<section class="panel">First panel text</section><section class="panel">Second panel text</section>` +
    `<ul class="list"><li>Alpha</li><li>Beta</li></ul>` +
    `<div data-caelo-plugin="comments" data-page-id="x"></div></div>`,
  `(function () {
    var panels = document.querySelectorAll(".tabs .panel");
    panels[1].hidden = true;
    var list = document.querySelector(".tabs .list");
    list.appendChild(list.firstElementChild);
    document.querySelector('[data-caelo-plugin="comments"]').innerHTML = "<article>Great post, thanks</article>";
    var banner = document.createElement("div");
    banner.textContent = "We use cookies on this site";
    document.body.appendChild(banner);
  })();`,
);

/**
 * A script that writes its words only for visitors who did not ask for
 * reduced motion, as an intro animation would. A crawler asks for none, so
 * the text is read without it (and the layout measured with it, after).
 */
const MOTION_PAGE = page(
  `<section class="intro" data-caelo-module-id="${INTRO}"><p class="intro__line">Hello</p></section>`,
  `(function () {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    document.querySelector(".intro__line").textContent = "Hello animated world";
  })();`,
);

/**
 * A script that, at startup, sets a full-motion visitor's page in its
 * intro state (60px to the right, past the hidden overflow of the page)
 * and moves it home only much later; a visitor who asked for reduced
 * motion gets the page at rest. The layout is measured as that visitor
 * sees it: a load with reduced motion from the start (#1906 review).
 */
const STARTUP_MOTION_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Intro</title>
<style>body{margin:0;overflow-x:hidden;font:18px/1.5 sans-serif}.intro{padding:24px}.intro--start{transform:translateX(60px)}</style></head>
<body><section class="intro" data-caelo-module-id="${INTRO}"><p class="intro__copy">${"Our team plans, designs and ships websites for small companies across the region, from the first sketch to the launch and beyond, with clear prices and no surprises along the way. ".repeat(4)}</p></section>
<script>(function () {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var el = document.querySelector(".intro__copy");
  el.classList.add("intro--start");
  setTimeout(function () { el.classList.remove("intro--start"); }, 60000);
})();</script></body></html>`;

/** Document loads per path, to prove one load per measurement. */
const loads = new Map<string, number>();

let server: ReturnType<typeof Bun.serve>;
let base: string;
// biome-ignore lint/suspicious/noExplicitAny: opaque Playwright Browser handle (launchBundledChromium)
let browser: any = null;

beforeAll(async () => {
  const html = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      loads.set(path, (loads.get(path) ?? 0) + 1);
      if (path === "/flap/") return html(FLAP_PAGE);
      if (path === "/rows/") return html(ROWS_PAGE);
      if (path === "/clean/") return html(CLEAN_PAGE);
      if (path === "/motion/") return html(MOTION_PAGE);
      if (path === "/startup-motion/") return html(STARTUP_MOTION_PAGE);
      // Fails its second load only: the text read gets the page, the
      // 412px layout does not, the 1280px layout gets it again.
      if (path === "/flaky/") {
        return loads.get(path) === 2 ? new Response("busy", { status: 500 }) : html(ROWS_PAGE);
      }
      if (path === "/plans.json")
        return Response.json([{ name: "Starter plan" }, { name: "Agency plan" }]);
      return new Response("not here", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  const launched = await launchBundledChromium();
  if (launched.ok) {
    browser = launched.browser;
    return;
  }
  if (process.env.CI) {
    throw new Error(
      `[page-browser.test] Playwright Chromium unavailable in CI (${launched.message}) — the live assertions cannot run. The CI test job must install it.`,
    );
  }
  console.warn(
    "[page-browser.test] Playwright Chromium unavailable — SKIPPING the live rendered-text assertions. Install with `bun node_modules/playwright/cli.js install chromium`.",
  );
  // A cold Chromium start on a busy runner outlasts Bun's 5 s hook default.
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server.stop(true);
});

/** The rendered-text half of one pass over `path`. */
const captureRenderedText = async (path: string) =>
  (await measurePageInBrowser(browser as MeasuringBrowser, `${base}${path}`)).renderedText;

describe("measurePageInBrowser — rendered text (#1886)", () => {
  it("reports a split-flap board: the header it adds and the words its flaps take apart", async () => {
    if (!browser) return;
    const capture = await captureRenderedText("/flap/");
    expect(capture.ok).toBe(true);
    if (!capture.ok) return;
    expect(capture.differences).toHaveLength(1);
    const [d] = capture.differences;
    expect(d?.moduleId).toBe(BOARD);
    expect(d?.added).toEqual(expect.arrayContaining(["flightdestinationgatestatus"]));
    expect(d?.lost).toEqual(["about", "me"]);
  }, 60_000);

  it("reports rows a script builds from fetched data (#1844)", async () => {
    if (!browser) return;
    const capture = await captureRenderedText("/rows/");
    expect(capture).toEqual({
      ok: true,
      differences: [
        {
          moduleId: ROWS,
          added: ["starter", "plan", "agency"],
          addedCount: 3,
          lost: [],
          lostCount: 0,
        },
      ],
    });
  }, 60_000);

  it("reports nothing for scripts that only hide and reorder, a plugin region or a banner", async () => {
    if (!browser) return;
    expect(await captureRenderedText("/clean/")).toEqual({
      ok: true,
      differences: [],
    });
  }, 60_000);

  it("reads a page it cannot load as a failed capture, never as a clean one", async () => {
    if (!browser) return;
    const capture = await captureRenderedText("/gone/");
    expect(capture.ok).toBe(false);
    if (!capture.ok) expect(capture.message).toContain("HTTP 404");
  }, 60_000);
});

describe("measurePageInBrowser — one pass for both checks", () => {
  it("loads the page once for the text and once per layout width", async () => {
    if (!browser) return;
    loads.delete("/rows/");
    const measured = await measurePageInBrowser(browser as MeasuringBrowser, `${base}/rows/`);
    // The text without reduced motion, every width with it from the start.
    expect(loads.get("/rows/")).toBe(1 + LAYOUT_WIDTHS.length);
    expect(measured.layout.kind).toBe("measured");
    if (measured.layout.kind === "measured") {
      expect(measured.layout.widths.map((w) => w.width)).toEqual(LAYOUT_WIDTHS.map((w) => w.width));
    }
    expect(measured.renderedText.ok).toBe(true);
  }, 60_000);

  it("reads the text as a crawler renders it, without reduced motion", async () => {
    if (!browser) return;
    const capture = await captureRenderedText("/motion/");
    expect(capture).toEqual({
      ok: true,
      differences: [
        {
          moduleId: INTRO,
          added: ["animated", "world"],
          addedCount: 2,
          lost: [],
          lostCount: 0,
        },
      ],
    });
  }, 60_000);

  it("measures the layout as a reduced-motion visitor sees it, also when a script reads that once at startup", async () => {
    if (!browser) return;
    const measured = await measurePageInBrowser(
      browser as MeasuringBrowser,
      `${base}/startup-motion/`,
    );
    if (measured.layout.kind !== "measured") throw new Error(measured.layout.message);
    expect(measured.layout.widths.map((w) => [w.width, w.measurement.clipped])).toEqual([
      [412, []],
      [1280, []],
    ]);
  }, 60_000);

  it("runs every load whatever another gave: a failed 412px load is its own error", async () => {
    if (!browser) return;
    loads.delete("/flaky/");
    const measured = await measurePageInBrowser(browser as MeasuringBrowser, `${base}/flaky/`);
    expect(measured.renderedText.ok).toBe(true);
    if (measured.layout.kind !== "measured") throw new Error(measured.layout.message);
    expect(measured.layout.widths.map((w) => w.width)).toEqual([1280]);
    expect(measured.layout.failedWidths).toEqual([
      { width: 412, message: `${base}/flaky/ answered HTTP 500` },
    ]);
  }, 60_000);

  it("reports a page it cannot load as failed for both checks, never as a clean one", async () => {
    if (!browser) return;
    const measured = await measurePageInBrowser(browser as MeasuringBrowser, `${base}/gone/`);
    expect(measured.layout.kind).toBe("failed");
    expect(measured.renderedText.ok).toBe(false);
  }, 60_000);
});
