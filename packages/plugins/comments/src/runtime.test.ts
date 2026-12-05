// SPDX-License-Identifier: MPL-2.0

/**
 * #1511 / epic #1893 — the browser side of the comments plugin: the
 * comment form. The module template, rendered the way the build renders
 * it (fields at their defaults, `{{page.id}}` the page, the approved
 * comments as the source's entries), runs under the real `runtime.js`. A
 * visitor who writes a comment sends it with its proof-of-work, sees that
 * it is being sent while the proof runs, and then reads the module's own
 * words. Nothing reads comments at runtime.
 */

import { describe, expect, it } from "bun:test";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { APPROVED_COMMENTS_SOURCE, COMMENT_SECTION, OPEN_COMMENTS } from "./data.js";
import plugin from "./index.js";
import { El, fakeDocument, parseInto } from "./test-dom.js";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE = APPROVED_COMMENTS_SOURCE.name;

/** `html` without the section `name` and everything in it. */
function withoutSection(html: string, name: string): string {
  const start = html.indexOf(`{{#${name}}}`);
  const close = `{{/${name}}}`;
  const end = html.indexOf(close);
  return start === -1 || end === -1 ? html : html.slice(0, start) + html.slice(end + close.length);
}

/**
 * The template as a page shows it: fields at their defaults, two approved
 * comments, so the open window shows both and the older one renders nothing.
 */
function renderedSection(html = COMMENT_SECTION.html): string {
  const entry = (n: number) =>
    `<article class="comment"><header><span class="comment-author">Author ${n}</span> <time datetime="2026-01-0${n}T00:00:00.000Z">January ${n}, 2026</time></header><div class="comment-body">Comment ${n}</div></article>`;
  const openWindow = `${SOURCE}.first_${OPEN_COMMENTS}`;
  const shown = withoutSection(html, `${SOURCE}.after_${OPEN_COMMENTS}`)
    .replace(`{{#${openWindow}}}`, "")
    .replace(`{{/${openWindow}}}`, "");
  const open = `{{#${SOURCE}}}`;
  const close = `{{/${SOURCE}}}`;
  const start = shown.indexOf(open);
  const end = shown.indexOf(close);
  const withEntries =
    start === -1 || end === -1
      ? shown
      : shown.slice(0, start) + entry(2) + entry(1) + shown.slice(end + close.length);
  const defaults = new Map(COMMENT_SECTION.fields.map((f) => [f.name, String(f.default ?? "")]));
  return withEntries
    .replaceAll("{{page.id}}", PAGE_ID)
    .replace(/\{\{([a-z_]+)\}\}/g, (_m, name: string) => {
      const value = defaults.get(name);
      if (value === undefined) throw new Error(`no field ${name}`);
      return value;
    });
}

function pageWith(section = renderedSection()): El {
  return parseInto(new El("html"), `<body><main><h1>Post</h1>${section}</main></body>`);
}

interface Visit {
  root: El;
  warnings: unknown[][];
  submits: Record<string, unknown>[];
  urls: string[];
  headers: Record<string, string>[];
  form: () => El;
  status: () => El;
  settle: () => Promise<void>;
  domReady: () => void;
}

/** Run the shipped `runtime.js` over `root`. */
async function visit(
  root: El,
  opts: {
    consentDecision?: string;
    holdDomReady?: boolean;
    /** Holds the challenge answer until released: the proof-of-work is still running. */
    challengeGate?: Promise<void>;
    /** The gateway's answer to a challenge request: a target prefix, or 204 (captcha off). */
    captcha?: { target: string } | "off";
    /** What the gateway answers a submit with. */
    submitAnswer?: () => { ok: boolean; data?: unknown; error?: { kind: string } };
  } = {},
): Promise<Visit> {
  const submits: Record<string, unknown>[] = [];
  const urls: string[] = [];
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
    expect(url).toBe("/api/plugin/comments/submit");
    submits.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
    return {
      json: async () => opts.submitAnswer?.() ?? { ok: true, data: { status: "pending" } },
    };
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
    root,
    warnings,
    submits,
    urls,
    headers,
    form: () => one("form[data-comment-form]"),
    status: () => one("[data-comment-status]"),
    settle,
    domReady,
  };
}

const fieldDefault = (name: string) =>
  String(COMMENT_SECTION.fields.find((f) => f.name === name)?.default ?? "");

function fill(v: Visit): void {
  (v.form().querySelector('[name="authorName"]') as El).value = "Ann";
  (v.form().querySelector('[name="content"]') as El).value = "Hallo";
}

describe("the comment form (#1511)", () => {
  it("binds to the template's form without a single warning, and reads nothing", async () => {
    const v = await visit(pageWith());
    expect(v.warnings).toEqual([]);
    expect(v.urls).toEqual([]);
    expect(v.form().hidden).toBe(false);
    const trap = v.form().querySelector(`[name="${HONEYPOT_FIELD_NAME}"]`);
    expect(trap?.getAttribute("tabindex")).toBe("-1");
    expect(v.form().querySelector('[name="authorName"]')?.maxLength).toBe(80);
    expect(v.form().querySelector('[name="content"]')?.maxLength).toBe(4000);
    // The approved comments are the page's own markup; the runtime leaves them be.
    expect(v.root.querySelectorAll("article")).toHaveLength(2);
  });

  it("does nothing on a page without a comment form", async () => {
    const root = parseInto(new El("html"), "<body><main><h1>About</h1></main></body>");
    const v = await visit(root);
    expect(v.warnings).toEqual([]);
    expect(v.urls).toEqual([]);
  });

  it("sends name, comment, honeypot and a proof solved for comments.submit, then says the module's words", async () => {
    const v = await visit(pageWith());
    fill(v);
    expect(v.form().dispatch("submit")).toBe(true);
    await v.settle();
    expect(v.submits).toHaveLength(1);
    const sent = v.submits[0] as Record<string, unknown> & {
      _caelo_captcha: { challenge: string; nonce: string };
    };
    expect(sent).toMatchObject({ pageId: PAGE_ID, authorName: "Ann", content: "Hallo" });
    expect(sent[HONEYPOT_FIELD_NAME]).toBe("");
    // The gateway's preimage (api-gateway `powPreimage`): challenge|slug.operation|nonce.
    const digest = new Bun.CryptoHasher("sha256")
      .update(`${sent._caelo_captcha.challenge}|comments.submit|${sent._caelo_captcha.nonce}`)
      .digest("hex");
    expect(digest.startsWith("0")).toBe(true);
    // Whatever the runtime sends, `submit`'s declared contract accepts.
    const contract = plugin.publicOperations?.find((o) => o.name === "submit")?.input;
    const { _caelo_captcha: _proof, ...body } = sent;
    expect(contract?.safeParse(body).success).toBe(true);
    const status = v.status();
    expect(status.getAttribute("data-state")).toBe("sent");
    expect(status.querySelector("[data-comment-sent]")?.hidden).toBe(false);
    expect(status.querySelector("[data-comment-sent]")?.textContent).toBe(
      fieldDefault("sent_text"),
    );
    expect(status.querySelector("[data-comment-error]")?.hidden).toBe(true);
    expect(status.querySelector("[data-comment-busy]")?.hidden).toBe(true);
    expect((v.form().querySelector('[name="content"]') as El).value).toBe("");
    expect((v.form().querySelector('[type="submit"]') as El).disabled).toBe(false);
    expect(v.form().getAttribute("aria-busy")).toBeNull();
  });

  it("shows that the comment is being sent while the proof-of-work runs (#1864)", async () => {
    let release: () => void = () => {};
    const challengeGate = new Promise<void>((r) => {
      release = r;
    });
    const v = await visit(pageWith(), { challengeGate });
    fill(v);
    v.form().dispatch("submit");
    await v.settle();
    const status = v.status();
    expect(status.getAttribute("data-state")).toBe("busy");
    expect(status.querySelector("[data-comment-busy]")?.hidden).toBe(false);
    expect(status.querySelector("[data-comment-busy]")?.textContent).toBe(
      fieldDefault("sending_text"),
    );
    expect(v.form().getAttribute("aria-busy")).toBe("true");
    expect((v.form().querySelector('[type="submit"]') as El).disabled).toBe(true);
    // A second click while busy sends nothing more.
    v.form().dispatch("submit");
    release();
    await v.settle();
    expect(v.submits).toHaveLength(1);
    expect(status.getAttribute("data-state")).toBe("sent");
    expect(status.querySelector("[data-comment-busy]")?.hidden).toBe(true);
    expect(v.form().getAttribute("aria-busy")).toBeNull();
  });

  it("sends no proof when the Owner turned the captcha off", async () => {
    const v = await visit(pageWith(), { captcha: "off" });
    fill(v);
    v.form().dispatch("submit");
    await v.settle();
    expect(v.submits[0]).not.toHaveProperty("_caelo_captcha");
  });

  it("tells the visitor in the module's words when the gateway refuses", async () => {
    const v = await visit(pageWith(), {
      submitAnswer: () => ({ ok: false, error: { kind: "TooManyToday" } }),
    });
    fill(v);
    v.form().dispatch("submit");
    await v.settle();
    expect(v.status().getAttribute("data-state")).toBe("error");
    expect(v.status().querySelector("[data-comment-error]")?.hidden).toBe(false);
    expect(v.status().querySelector("[data-comment-sent]")?.hidden).toBe(true);
    expect(String(v.warnings[0]?.[0])).toContain("TooManyToday");
    expect((v.form().querySelector('[type="submit"]') as El).disabled).toBe(false);
  });

  it("does not send a form the browser finds invalid", async () => {
    const v = await visit(pageWith());
    v.form().valid = false;
    expect(v.form().dispatch("submit")).toBe(true);
    await v.settle();
    expect(v.submits).toEqual([]);
  });

  it("names every missing part of the contract, and never lets the browser send the form", async () => {
    const broken = renderedSection()
      .replace(/<span data-comment-busy[^>]*>[^<]*<\/span>/, "")
      .replace(' name="content"', "")
      .replace(` data-page-id="${PAGE_ID}"`, "");
    const v = await visit(pageWith(broken));
    const text = v.warnings.map((w) => String(w[0])).join("\n");
    expect(text).toContain("[data-comment-busy]");
    expect(text).toContain('[name="content"]');
    expect(text).toContain("data-page-id");
    expect(v.form().hidden).toBe(true);
    expect(v.form().dispatch("submit")).toBe(true);
    await v.settle();
    expect(v.submits).toEqual([]);
  });

  it("makes the outcome a live region even when the module forgot to", async () => {
    const bare = renderedSection().replace(' role="status" aria-live="polite"', "");
    const v = await visit(pageWith(bare));
    expect(v.warnings).toEqual([]);
    expect(v.status().getAttribute("role")).toBe("status");
    expect(v.status().getAttribute("aria-live")).toBe("polite");
  });

  it("waits for the deferred scripts, so a consent provider after it is seen", async () => {
    const v = await visit(pageWith(), { holdDomReady: true, consentDecision: "functional" });
    expect(v.form().hidden).toBe(true);
    v.domReady();
    await v.settle();
    expect(v.form().hidden).toBe(false);
    fill(v);
    v.form().dispatch("submit");
    await v.settle();
    expect(v.headers.every((h) => h["x-caelo-consent"] === "functional")).toBe(true);
    expect(v.headers).toHaveLength(2);
  });

  it("works on a site without a consent provider: no header, and the comment still goes out", async () => {
    const v = await visit(pageWith());
    fill(v);
    v.form().dispatch("submit");
    await v.settle();
    expect(v.submits).toHaveLength(1);
    expect(v.headers.some((h) => "x-caelo-consent" in h)).toBe(false);
  });
});

describe("the template's markup", () => {
  it("puts every word field in an element, never an attribute", () => {
    // Module values are substituted raw: a quote in an attribute would break out of it.
    for (const f of COMMENT_SECTION.fields) {
      expect(COMMENT_SECTION.html).not.toContain(`="{{${f.name}}}"`);
      expect(COMMENT_SECTION.html).toContain(`>{{${f.name}}}`);
    }
  });

  it("ships behaviour CSS only: the honeypot off-screen, hidden parts hidden", () => {
    const assets = plugin.clientFiles as Record<string, string>;
    const css = assets["runtime.css"] ?? "";
    expect(css).toContain(`input[name="${HONEYPOT_FIELD_NAME}"]`);
    expect(css).toContain("[data-comment-busy][hidden]");
    expect(css).not.toMatch(/color|font|border|background/);
    // Inlined, not linked, below the 2 KB threshold (#1124).
    expect(css.length).toBeLessThan(2048);
  });

  it("ships no code that reads or builds comments", () => {
    const js = (plugin.clientFiles as Record<string, string>)["runtime.js"] ?? "";
    expect(js).not.toContain("list_approved");
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("<article");
  });
});
