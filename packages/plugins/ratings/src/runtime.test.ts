// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the browser side of the ratings plugin: the star buttons.
 * The module template, rendered as the build renders it (fields at their
 * defaults, `{{page.id}}` the page, the page's rating as the source's
 * entry), runs under the real `runtime.js`. A visitor's click sends the
 * vote with its proof-of-work, shows that it is being sent while the proof
 * runs, and then the module's own words. Nothing reads a rating at runtime.
 */

import { describe, expect, it } from "bun:test";
// The comments plugin's test DOM: the little of the DOM both runtimes touch.
import { El, fakeDocument, parseInto } from "../../comments/src/test-dom.js";
import { PAGE_RATING, RATING_SUMMARY_SOURCE } from "./data.js";
import plugin from "./index.js";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE = RATING_SUMMARY_SOURCE.name;

function renderedSection(html = PAGE_RATING.html): string {
  const open = `{{#${SOURCE}}}`;
  const close = `{{/${SOURCE}}}`;
  const start = html.indexOf(open);
  const end = html.indexOf(close);
  const entry = html
    .slice(start + open.length, end)
    .replaceAll("{{half_stars}}", "9")
    .replaceAll("{{average_whole}}", "4")
    .replaceAll("{{average_tenth}}", "3")
    .replaceAll("{{count}}", "12");
  const defaults = new Map(PAGE_RATING.fields.map((f) => [f.name, String(f.default ?? "")]));
  return (html.slice(0, start) + entry + html.slice(end + close.length))
    .replaceAll("{{page.id}}", PAGE_ID)
    .replace(/\{\{([a-z_]+)\}\}/g, (_m, name: string) => {
      const value = defaults.get(name);
      if (value === undefined) throw new Error(`no field ${name}`);
      return value;
    });
}

const pageWith = (section = renderedSection()) =>
  parseInto(new El("html"), `<body><main><h1>Recipe</h1>${section}</main></body>`);

async function visit(
  root: El,
  opts: {
    holdDomReady?: boolean;
    consentDecision?: string;
    challengeGate?: Promise<void>;
    captcha?: { target: string } | "off";
    submitAnswer?: () => { ok: boolean; error?: { kind: string } };
  } = {},
) {
  const urls: string[] = [];
  const votes: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  const warnings: unknown[][] = [];
  const captcha = opts.captcha ?? { target: "0" };
  const fetchStub = async (
    url: string,
    init: { body?: string; headers: Record<string, string> },
  ) => {
    urls.push(url);
    headers.push(init.headers);
    if (url === "/api/captcha/challenge") {
      if (opts.challengeGate) await opts.challengeGate;
      if (captcha === "off") return { status: 204, ok: true, json: async () => ({}) };
      return {
        status: 200,
        ok: true,
        json: async () => ({ ok: true, data: { challenge: "ch-1", target: captcha.target } }),
      };
    }
    expect(url).toBe("/api/plugin/ratings/submit");
    votes.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
    return { json: async () => opts.submitAnswer?.() ?? { ok: true, data: { recorded: true } } };
  };
  const ready: (() => void)[] = [];
  const doc = fakeDocument(root, ready);
  const win = {
    ...(opts.consentDecision
      ? { caeloConsent: { decisionHeader: () => opts.consentDecision } }
      : {}),
    addEventListener: () => undefined,
  };
  const assets = plugin.clientFiles as Record<string, string>;
  new Function("document", "window", "fetch", "console", assets["runtime.js"] as string)(
    doc,
    win,
    fetchStub,
    { warn: (...args: unknown[]) => warnings.push(args) },
  );
  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  const domReady = () => {
    for (const fn of ready.splice(0)) fn();
  };
  if (!opts.holdDomReady) domReady();
  await settle();
  const one = (selector: string) => {
    const el = root.querySelector(selector);
    if (!el) throw new Error(`no ${selector}`);
    return el;
  };
  return {
    urls,
    votes,
    headers,
    warnings,
    settle,
    domReady,
    control: () => one("[data-rating-vote]"),
    status: () => one("[data-rating-status]"),
    star: (n: number) => one(`button[data-rating-score="${n}"]`),
  };
}

const fieldDefault = (name: string) =>
  String(PAGE_RATING.fields.find((f) => f.name === name)?.default ?? "");

describe("the star buttons (epic #1893)", () => {
  it("binds to the template's control without a warning, and reads nothing", async () => {
    const v = await visit(pageWith());
    expect(v.warnings).toEqual([]);
    expect(v.urls).toEqual([]);
    expect(v.control().hidden).toBe(false);
  });

  it("does nothing on a page without a rating", async () => {
    const v = await visit(parseInto(new El("html"), "<body><p>About</p></body>"));
    expect(v.warnings).toEqual([]);
    expect(v.urls).toEqual([]);
  });

  it("sends the clicked score with a proof solved for ratings.submit, then says the module's words", async () => {
    const v = await visit(pageWith());
    v.star(4).click();
    await v.settle();
    expect(v.votes).toHaveLength(1);
    const sent = v.votes[0] as {
      pageId: string;
      score: number;
      _caelo_captcha: { challenge: string; nonce: string };
    };
    expect(sent).toMatchObject({ pageId: PAGE_ID, score: 4 });
    const digest = new Bun.CryptoHasher("sha256")
      .update(`${sent._caelo_captcha.challenge}|ratings.submit|${sent._caelo_captcha.nonce}`)
      .digest("hex");
    expect(digest.startsWith("0")).toBe(true);
    const contract = plugin.publicOperations?.find((o) => o.name === "submit")?.input;
    const { _caelo_captcha: _p, ...body } = sent;
    expect(contract?.safeParse(body).success).toBe(true);
    expect(v.status().getAttribute("data-state")).toBe("sent");
    expect(v.status().querySelector("[data-rating-sent]")?.textContent).toBe(
      fieldDefault("sent_text"),
    );
    expect(v.star(4).getAttribute("aria-pressed")).toBe("true");
    expect(v.star(5).getAttribute("aria-pressed")).toBe("false");
    expect(v.star(1).disabled).toBe(false);
  });

  it("shows that the vote is being sent while the proof-of-work runs (#1864)", async () => {
    let release: () => void = () => {};
    const challengeGate = new Promise<void>((r) => {
      release = r;
    });
    const v = await visit(pageWith(), { challengeGate });
    v.star(2).click();
    await v.settle();
    expect(v.status().getAttribute("data-state")).toBe("busy");
    expect(v.status().querySelector("[data-rating-busy]")?.hidden).toBe(false);
    expect(v.control().getAttribute("aria-busy")).toBe("true");
    for (const n of [1, 2, 3, 4, 5]) expect(v.star(n).disabled).toBe(true);
    v.star(5).click();
    release();
    await v.settle();
    expect(v.votes).toHaveLength(1);
    expect(v.status().getAttribute("data-state")).toBe("sent");
    expect(v.control().getAttribute("aria-busy")).toBeNull();
  });

  it("sends no proof when the Owner turned the captcha off", async () => {
    const v = await visit(pageWith(), { captcha: "off" });
    v.star(3).click();
    await v.settle();
    expect(v.votes[0]).not.toHaveProperty("_caelo_captcha");
  });

  it("tells the visitor when the gateway refuses", async () => {
    const v = await visit(pageWith(), {
      submitAnswer: () => ({ ok: false, error: { kind: "TooManyToday" } }),
    });
    v.star(3).click();
    await v.settle();
    expect(v.status().getAttribute("data-state")).toBe("error");
    expect(v.status().querySelector("[data-rating-error]")?.hidden).toBe(false);
    expect(String(v.warnings[0]?.[0])).toContain("TooManyToday");
    expect(v.star(3).getAttribute("aria-pressed")).toBeNull();
  });

  it("names every missing part and keeps the stars hidden", async () => {
    const broken = renderedSection()
      .replace(/<button type="button" data-rating-score="5">.*?<\/button>/, "")
      .replace(/<span data-rating-sent[^>]*>[^<]*<\/span>/, "");
    const v = await visit(pageWith(broken));
    const text = v.warnings.map((w) => String(w[0])).join("\n");
    expect(text).toContain('button[data-rating-score="5"]');
    expect(text).toContain("[data-rating-sent]");
    expect(v.control().hidden).toBe(true);
  });

  it("waits for the deferred scripts and states the visitor's consent decision on the vote", async () => {
    const v = await visit(pageWith(), { holdDomReady: true, consentDecision: "functional" });
    expect(v.control().hidden).toBe(true);
    v.domReady();
    await v.settle();
    v.star(5).click();
    await v.settle();
    expect(v.headers).toHaveLength(2);
    expect(v.headers.every((h) => h["x-caelo-consent"] === "functional")).toBe(true);
  });
});

describe("the template's markup", () => {
  it("puts every word field in an element, never an attribute", () => {
    for (const f of PAGE_RATING.fields) {
      expect(PAGE_RATING.html).not.toContain(`="{{${f.name}}}"`);
      expect(PAGE_RATING.html).toContain(`{{${f.name}}}`);
    }
  });

  it("has a CSS rule for every half-star value the recount stores", () => {
    for (let n = 0; n <= 10; n += 1)
      expect(PAGE_RATING.css).toContain(`.rating-stars[data-half-stars="${n}"]`);
  });

  it("ships behaviour CSS only and no code that reads or builds a rating", () => {
    const assets = plugin.clientFiles as Record<string, string>;
    expect(assets["runtime.css"]).not.toMatch(/color|font|border|background/);
    expect(assets["runtime.js"]).not.toContain("list_aggregates");
    expect(assets["runtime.js"]).not.toContain("innerHTML");
  });
});
