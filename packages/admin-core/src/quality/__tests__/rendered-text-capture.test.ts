// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1886 — the audit browser reads a page's module text after its
 * scripts ran, against a local Bun.serve fixture in the repo's Playwright
 * Chromium. The pages are the cases the issue names: a split-flap board
 * that rewrites its cells and adds a header, rows built from a `fetch`
 * (#1844), and a page whose scripts only show, hide and reorder, next to a
 * plugin region and a banner outside every module. When Chromium is not
 * installed the suite skips LOUDLY locally and FAILS under CI, whose test
 * job installs it (as site-importer's hidden-elements.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { launchBundledChromium } from "@caelo-cms/site-importer";
import { captureRenderedText } from "../rendered-text-capture.js";

const BOARD = "11111111-1111-4111-8111-111111111111";
const ROWS = "22222222-2222-4222-8222-222222222222";
const TABS = "33333333-3333-4333-8333-333333333333";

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
      if (path === "/flap/") return html(FLAP_PAGE);
      if (path === "/rows/") return html(ROWS_PAGE);
      if (path === "/clean/") return html(CLEAN_PAGE);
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
      `[rendered-text-capture.test] Playwright Chromium unavailable in CI (${launched.message}) — the live assertions cannot run. The CI test job must install it.`,
    );
  }
  console.warn(
    "[rendered-text-capture.test] Playwright Chromium unavailable — SKIPPING the live rendered-text assertions. Install with `bun node_modules/playwright/cli.js install chromium`.",
  );
  // A cold Chromium start on a busy runner outlasts Bun's 5 s hook default.
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server.stop(true);
});

describe("captureRenderedText", () => {
  it("reports a split-flap board: the header it adds and the words its flaps take apart", async () => {
    if (!browser) return;
    const capture = await captureRenderedText(browser, `${base}/flap/`);
    expect(capture.ok).toBe(true);
    if (!capture.ok) return;
    expect(capture.differences).toHaveLength(1);
    const [d] = capture.differences;
    expect(d?.moduleId).toBe(BOARD);
    expect(d?.added).toEqual(expect.arrayContaining(["flightdestinationgatestatus"]));
    expect(d?.lost).toEqual(["about", "me"]);
  }, 30_000);

  it("reports rows a script builds from fetched data (#1844)", async () => {
    if (!browser) return;
    const capture = await captureRenderedText(browser, `${base}/rows/`);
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
  }, 30_000);

  it("reports nothing for scripts that only hide and reorder, a plugin region or a banner", async () => {
    if (!browser) return;
    expect(await captureRenderedText(browser, `${base}/clean/`)).toEqual({
      ok: true,
      differences: [],
    });
  }, 30_000);

  it("reads a page it cannot load as a failed capture, never as a clean one", async () => {
    if (!browser) return;
    const capture = await captureRenderedText(browser, `${base}/gone/`);
    expect(capture.ok).toBe(false);
    if (!capture.ok) expect(capture.message).toContain("HTTP 404");
  }, 30_000);
});
