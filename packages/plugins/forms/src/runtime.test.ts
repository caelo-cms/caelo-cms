// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — the browser side of the forms plugin, end to end without a
 * browser: the form the skill teaches, rendered (site texts resolved,
 * `{{page.id}}` the page's id), the shipped `runtime.js` over it, and its
 * submit answered by the real declared `submit` holding the data to the
 * definition `save_forms` reads from that same markup. A visitor fills
 * the form, sends it with its proof-of-work and reads the site's own
 * words; a choice from the address is preselected.
 */

import { describe, expect, it } from "bun:test";
import { HONEYPOT_FIELD_NAME } from "@caelo-cms/plugin-component-kit";
import { runDeclaredPublicOperation } from "@caelo-cms/plugin-host";
import {
  indexCheckedQuery,
  type PluginContextTier1,
  publicOperationOf,
} from "@caelo-cms/plugin-sdk";
import { extractForms } from "./contract.js";
import plugin from "./index.js";
import { formDataOf, prefillTicks, prefillValueOf } from "./runtime-logic.js";
import { El, fakeDocument, parseInto, skillMarkup } from "./test-dom.js";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";

function rendered(markup = skillMarkup()): string {
  return markup
    .replaceAll("{{page.id}}", PAGE_ID)
    .replace(/\{\{site_text\.([a-z_]+)\}\}/g, (_m, key: string) => `T:${key}`);
}

interface Visit {
  root: El;
  warnings: unknown[][];
  submits: Record<string, unknown>[];
  whileSending: { state: string | null; busyHidden: boolean | undefined; busy: string | null }[];
  inserted: Record<string, unknown>[];
  headers: Record<string, string>[];
  form: () => El;
  field: (name: string) => El;
  status: () => El;
  submit: () => Promise<boolean>;
}

/** Run the shipped `runtime.js` over a page with `markup`, its submit served by the declared operation. */
async function visit(
  opts: {
    markup?: string;
    search?: string;
    captcha?: "off" | { target: string };
    /** The definition the gateway holds; default: what save_forms reads from the skill's markup. */
    registered?: unknown;
    consentDecision?: string;
    /** The clock the runtime reads (`Date.now`); default: the real one. */
    now?: () => number;
  } = {},
): Promise<Visit> {
  const markup = opts.markup ?? skillMarkup();
  const root = parseInto(new El("html"), `<body><main>${rendered(markup)}</main></body>`);
  const declared = publicOperationOf(plugin.publicOperations, "submit");
  if (!declared) throw new Error("submit missing");
  const definition =
    opts.registered === undefined ? { fields: extractForms(markup)[0]?.fields } : opts.registered;
  const inserted: Record<string, unknown>[] = [];
  const ctx = {
    invocation: { origin: "visitor", actorId: "v" },
    adminQuery: indexCheckedQuery(plugin, "tables", {
      list: async (_t: string, filter: { slug?: string }) =>
        definition && filter.slug === "enquiry"
          ? [{ slug: "enquiry", schema_json: definition }]
          : [],
    }),
    query: indexCheckedQuery(plugin, "tables", {
      insert: async (_t: string, row: Record<string, unknown>) => {
        inserted.push(row);
        return { id: "44444444-4444-4444-8444-444444444444" };
      },
    }),
  } as unknown as PluginContextTier1;

  const submits: Record<string, unknown>[] = [];
  /** What the visitor saw while the message was on its way. */
  const whileSending: {
    state: string | null;
    busyHidden: boolean | undefined;
    busy: string | null;
  }[] = [];
  const headers: Record<string, string>[] = [];
  const warnings: unknown[][] = [];
  const captcha = opts.captcha ?? { target: "0" };
  const fetchStub = async (
    url: string,
    init: { body?: string; headers: Record<string, string>; method?: string },
  ) => {
    headers.push(init.headers);
    if (url === "/api/captcha/challenge") {
      if (captcha === "off") return { status: 204, ok: true, json: async () => ({}) };
      return {
        status: 200,
        ok: true,
        json: async () => ({ ok: true, data: { challenge: "ch-1", target: captcha.target } }),
      };
    }
    expect(url).toBe("/api/plugin/forms/submit");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    submits.push(body);
    const status = root.querySelector("[data-form-status]");
    whileSending.push({
      state: status?.getAttribute("data-state") ?? null,
      busyHidden: root.querySelector("[data-form-busy]")?.hidden,
      busy: root.querySelector("form[data-caelo-form]")?.getAttribute("aria-busy") ?? null,
    });
    // The gateway removes its own proof field before the operation sees the body.
    const { _caelo_captcha: _proof, ...args } = body;
    try {
      const data = await runDeclaredPublicOperation(
        declared,
        ctx,
        declared.input.parse(args),
        undefined,
        undefined,
        plugin.tables,
      );
      return { json: async () => ({ ok: true, data }) };
    } catch (e) {
      return {
        json: async () => ({
          ok: false,
          error: { kind: "Rejected", message: (e as Error).message },
        }),
      };
    }
  };
  const ready: (() => void)[] = [];
  const doc = fakeDocument(root, ready);
  const win = {
    location: { search: opts.search ?? "" },
    addEventListener: () => undefined,
    ...(opts.consentDecision
      ? { caeloConsent: { decisionHeader: () => opts.consentDecision } }
      : {}),
  };
  const assets = plugin.clientFiles as Record<string, string>;
  new Function("document", "window", "fetch", "console", "Date", assets["runtime.js"] as string)(
    doc,
    win,
    fetchStub,
    { warn: (...args: unknown[]) => warnings.push(args) },
    { now: opts.now ?? (() => Date.now()) },
  );
  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  for (const fn of ready.splice(0)) fn();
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
    whileSending,
    inserted,
    headers,
    form: () => one("form[data-caelo-form]"),
    field: (name) => one(`[name="${name}"]`),
    status: () => one("[data-form-status]"),
    submit: async () => {
      const prevented = one("form[data-caelo-form]").dispatch("submit");
      await settle();
      return prevented;
    },
  };
}

function fill(v: Visit): void {
  v.field("name").value = "Ada";
  v.field("email").value = "ada@example.org";
  v.field("enquiry_type").value = "sales";
  v.field("message").value = "Do you ship to Austria?";
}

describe("forms runtime", () => {
  it("shows the hidden form with its spam trap, both messages hidden", async () => {
    const v = await visit();
    expect(v.form().hidden).toBe(false);
    expect(v.field(HONEYPOT_FIELD_NAME).getAttribute("tabindex")).toBe("-1");
    expect(v.root.querySelector("[data-form-sent]")?.hidden).toBe(true);
    expect(v.root.querySelector("[data-form-error]")?.hidden).toBe(true);
    expect(v.warnings).toEqual([]);
  });

  it("sends the form with its proof-of-work, and the declared submit stores it", async () => {
    const v = await visit({ consentDecision: "functional=1" });
    fill(v);
    expect(await v.submit()).toBe(true);
    expect(v.submits).toHaveLength(1);
    const sent = v.submits[0] as Record<string, unknown>;
    expect(sent.formSlug).toBe("enquiry");
    expect(sent.pageId).toBe(PAGE_ID);
    expect(sent._caelo_captcha).toEqual({ challenge: "ch-1", nonce: expect.any(String) });
    expect(v.inserted).toEqual([
      {
        form_slug: "enquiry",
        page_id: PAGE_ID,
        data: {
          name: "Ada",
          email: "ada@example.org",
          enquiry_type: "sales",
          message: "Do you ship to Austria?",
        },
      },
    ]);
    // #1864 — while it was on its way the visitor saw it: busy, the sending text shown.
    expect(v.whileSending).toEqual([{ state: "sending", busyHidden: false, busy: "true" }]);
    expect(v.status().getAttribute("data-state")).toBe("sent");
    expect(v.root.querySelector("[data-form-sent]")?.hidden).toBe(false);
    expect(v.root.querySelector("[data-form-busy]")?.hidden).toBe(true);
    expect(v.form().getAttribute("aria-busy")).toBeNull();
    // Every call carries the visitor's consent decision (other plugins' visitor ids depend on it).
    expect(v.headers.every((h) => h["x-caelo-consent"] === "functional=1")).toBe(true);
    // The form is empty again for the next message.
    expect(v.field("message").value).toBe("");
  });

  it("sends without a proof when the Owner turned the captcha off", async () => {
    const v = await visit({ captcha: "off" });
    fill(v);
    await v.submit();
    expect(v.submits[0]?._caelo_captcha).toBeUndefined();
    expect(v.inserted).toHaveLength(1);
  });

  it("shows the error message when the site refuses the form (fields not registered)", async () => {
    const v = await visit({ registered: null });
    fill(v);
    await v.submit();
    expect(v.inserted).toEqual([]);
    expect(v.status().getAttribute("data-state")).toBe("error");
    expect(v.root.querySelector("[data-form-error]")?.hidden).toBe(false);
    expect(v.root.querySelector("[data-form-sent]")?.hidden).toBe(true);
    expect(String(v.warnings[0]?.[0])).toContain("was not sent");
  });

  it("gives up on a proof of work past the time limit and shows the error (#1864)", async () => {
    // Every reading of the clock is 31 s later than the one before.
    let t = 0;
    const v = await visit({ captcha: { target: "00000000" }, now: () => (t += 31_000) });
    fill(v);
    await v.submit();
    expect(v.submits).toEqual([]);
    expect(v.status().getAttribute("data-state")).toBe("error");
    expect(v.root.querySelector("[data-form-error]")?.hidden).toBe(false);
    expect(v.root.querySelector("[data-form-busy]")?.hidden).toBe(true);
    expect(v.form().getAttribute("aria-busy")).toBeNull();
    expect(String(v.warnings[0]?.[0])).toContain("took longer than 30 s");
  });

  it("sends nothing while the browser finds a field invalid", async () => {
    const v = await visit();
    v.form().valid = false;
    expect(await v.submit()).toBe(true);
    expect(v.submits).toEqual([]);
  });

  it("preselects a choice the address names, and only one the form offers", async () => {
    const offered = await visit({ search: "?type=support" });
    expect(offered.field("enquiry_type").value).toBe("support");
    const unknown = await visit({ search: "?type=press" });
    expect(unknown.field("enquiry_type").value).toBe("");
    expect(String(unknown.warnings[0]?.[0])).toContain("does not offer");
  });

  it("keeps a form hidden that lacks its messages, and names what is missing", async () => {
    const v = await visit({ markup: skillMarkup().replace(/<p data-form-status[\s\S]*<\/p>/, "") });
    expect(v.form().hidden).toBe(true);
    expect(String(v.warnings[0]?.[0])).toContain("[data-form-status]");
    expect(await v.submit()).toBe(true);
    expect(v.submits).toEqual([]);
  });

  it("keeps a form hidden that names no page, rather than send unattributed messages", async () => {
    const v = await visit({ markup: skillMarkup().replace(' data-page-id="{{page.id}}"', "") });
    expect(v.form().hidden).toBe(true);
    expect(String(v.warnings[0]?.[0])).toContain('data-page-id="{{page.id}}"');
  });

  it("stops at once on a page without a form", () => {
    const root = parseInto(new El("html"), "<body><p>Hi</p></body>");
    const assets = plugin.clientFiles as Record<string, string>;
    const fetchStub = () => {
      throw new Error("no call on a page without a form");
    };
    new Function("document", "window", "fetch", "console", "Date", assets["runtime.js"] as string)(
      fakeDocument(root, []),
      { location: { search: "" } },
      fetchStub,
      console,
      Date,
    );
  });
});

describe("runtime logic", () => {
  it("sends checkboxes as booleans, a radio group once, and skips buttons", () => {
    expect(
      formDataOf([
        { name: "consent", type: "checkbox", value: "on", checked: true },
        { name: "news", type: "checkbox", value: "on", checked: false },
        { name: "when", type: "radio", value: "morning", checked: false },
        { name: "when", type: "radio", value: "evening", checked: true },
        { name: "none", type: "radio", value: "a", checked: false },
        { name: "go", type: "submit", value: "Send", checked: false },
        { name: "msg", type: "textarea", value: "Hi", checked: false },
      ]),
    ).toEqual({ consent: true, news: false, when: "evening", none: "", msg: "Hi" });
  });

  it("reads the prefill from the named parameter, else the field's name", () => {
    expect(prefillValueOf("?type=sales&x=1", "type", "enquiry_type")).toBe("sales");
    expect(prefillValueOf("?enquiry_type=support", "", "enquiry_type")).toBe("support");
    expect(prefillValueOf("?other=1", "type", "enquiry_type")).toBeNull();
    expect(prefillTicks("yes")).toBe(true);
    expect(prefillTicks("0")).toBe(false);
  });
});
