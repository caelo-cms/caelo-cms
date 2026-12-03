// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  checkAiChatOperations,
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginContextTier1,
  type PluginQueryFilter,
  pluginManifest,
  visitorVisibleLeaves,
} from "@caelo-cms/plugin-sdk";
import { clusterGaps, type FeedbackEvent, MIN_GAP_COUNT, questionWords } from "./gaps.js";
import plugin, {
  ANSWER_MARKUP,
  ASK_MARKUP,
  linkedPageId,
  SETTINGS_MARKUP,
  SITE_TEXT_KEYS,
  testQuestionsOf,
  WIDGET_MARKUP,
} from "./index.js";
import { RUNTIME_JS } from "./runtime.js";
import {
  answerCardMode,
  answered,
  answerParts,
  answerStoreKey,
  appendTurn,
  checkQuestion,
  conversationFull,
  keepConversation,
  keptConversation,
  parseSse,
  searchQueryOf,
  sourceHref,
  type WidgetSource,
} from "./widget-logic.js";

const manifest = manifestFromDefinition(plugin);

describe("the site assistant's declaration", () => {
  it("is a valid manifest", () => {
    const r = pluginManifest.safeParse(manifest);
    expect(r.success ? [] : r.error.issues).toEqual([]);
  });

  it("converses with site-search's search and read only, and needs the visitor AI", () => {
    const [op] = manifest.aiChatOperations ?? [];
    expect(op?.tools).toEqual([
      { plugin: "site-search", operation: "search" },
      { plugin: "site-search", operation: "read" },
    ]);
    expect(manifest.requires).toEqual(["visitor-ai"]);
    expect(manifest.requiresPlugins).toEqual(["site-search"]);
    expect(manifest.requestedCapabilities).toContain("visitor_ai");
    // No write reaches the model: the conversation has no code operation of its name.
    expect(Object.keys(plugin.operations)).not.toContain(op?.name);
    const issues: string[] = [];
    checkAiChatOperations(manifest as never, Object.keys(plugin.operations), (_p, m) =>
      issues.push(m),
    );
    expect(issues).toEqual([]);
  });

  it("composes its prompt only from released, visitor-visible settings", () => {
    const visible = visitorVisibleLeaves(manifest.config ?? {}).map((l) => l.path);
    expect(visible.sort()).toEqual(
      [
        "assistant.handoff",
        "assistant.persona",
        "assistant.scope",
        "feedback.enabled",
        "questions.enabled",
      ].sort(),
    );
    const [op] = manifest.aiChatOperations ?? [];
    expect(op?.prompt.fields).toEqual([
      "assistant.persona",
      "assistant.scope",
      "assistant.handoff",
    ]);
    // What visitors are told when it cannot help is the site's promise: approval-gated.
    const leaves = visitorVisibleLeaves(manifest.config ?? {});
    expect(leaves.find((l) => l.path === "assistant.handoff")?.field.gate).toBe("approval");
    expect(leaves.find((l) => l.path === "feedback.enabled")?.field.gate).toBe("approval");
    expect(leaves.find((l) => l.path === "questions.enabled")?.field.gate).toBe("approval");
  });

  it("keeps every question by default, behind the Owner's switch, without personal data (#1893)", () => {
    const [op] = manifest.aiChatOperations ?? [];
    expect(op?.questions).toEqual({
      table: "questions",
      onlyIf: { config: "questions.enabled", equals: true },
      drop: { patterns: ["email", "phone", "long-number"] },
    });
    const leaf = visitorVisibleLeaves(manifest.config ?? {}).find(
      (l) => l.path === "questions.enabled",
    );
    expect(leaf?.field.default).toBe(true);
    expect(manifest.tables?.questions?.direction).toEqual({ collect: { within: "1h" } });
    expect(manifest.tables?.questions?.visitors).toEqual({ insert: ["question", "lang"] });
    expect(manifest.tables?.questions?.retention).toEqual({ live: "30d" });
  });

  it("is manifest format 2 with no format-1 field (#1893)", () => {
    expect(manifest.manifestFormat).toBe(2);
    expect(manifest.schema).toEqual({});
    for (const field of ["adminSchema", "tableKinds", "indexes", "workers"])
      expect(Object.hasOwn(manifest, field)).toBe(false);
    expect(manifest.hasStaticRender).toBe(false);
    expect(manifest.requestedCapabilities).not.toContain("cms_admin_schema");
    expect(manifest.requestedCapabilities).not.toContain("background_workers");
    expect(manifest.tables?.gaps?.direction).toEqual({ adminOnly: { draft: false } });
  });

  it("shows the feedback switch to the pages as a config source, not a static render (#1893)", () => {
    expect(manifest.listSources).toEqual([
      expect.objectContaining({
        name: "assistant_settings",
        from: { config: { feedback: "feedback.enabled" } },
      }),
    ]);
    expect(SETTINGS_MARKUP).toBe(
      '{{#assistant_settings}}{{#feedback}}<div data-caelo-assistant-settings data-feedback="on" hidden></div>{{/feedback}}{{/assistant_settings}}',
    );
    expect(manifest.requestedCapabilities).toContain("list_sources");
  });

  it("keeps feedback only while it is on, without personal data in the question or the note", () => {
    const [op] = manifest.publicOperations ?? [];
    expect(op?.name).toBe("feedback");
    const run = op?.run as Record<string, unknown>;
    expect(run.onlyIf).toEqual({
      config: "feedback.enabled",
      equals: true,
      answer: { recorded: true },
    });
    expect(run.drop).toEqual({
      fields: ["question", "note"],
      patterns: ["email", "phone", "long-number"],
      answer: { recorded: true },
    });
    expect(run.honeypot).toEqual({
      field: "website",
      store: "nothing",
      answer: { recorded: true },
    });
    expect(manifest.tables?.feedback?.direction).toEqual({ collect: { within: "1h" } });
    expect(op?.writes).toEqual(["feedback"]);
  });

  it("gives the AI the widget and answer-card markup with every text as a site text", () => {
    const all = `${WIDGET_MARKUP}\n${ANSWER_MARKUP}\n${ASK_MARKUP}`;
    for (const key of Object.keys(SITE_TEXT_KEYS)) expect(all).toContain(`{{site_text.${key}}}`);
    // Every key a markup names is a documented site text.
    for (const m of all.matchAll(/\{\{site_text\.([a-z_]+)\}\}/g))
      expect(Object.keys(SITE_TEXT_KEYS)).toContain(m[1] as string);
    expect(WIDGET_MARKUP).toContain(SETTINGS_MARKUP);
    expect(WIDGET_MARKUP).not.toContain("data-caelo-plugin");
  });

  it("#1701 — both cards are the site's own markup, hidden until they answer, with the disclosure", () => {
    for (const card of [ANSWER_MARKUP, ASK_MARKUP]) {
      for (const contract of [
        "data-caelo-assistant-disclosure",
        "{{site_text.assistant_disclosure}}",
        "data-caelo-assistant-thread",
        "<template data-caelo-assistant-turn>",
        'data-field="question"',
        'data-field="answer"',
        'data-field="sources"',
        'data-rate="helpful"',
        "<template data-caelo-assistant-source>",
        "data-caelo-assistant-input",
        "data-caelo-assistant-new hidden",
        'data-text="handoff"',
        SETTINGS_MARKUP,
      ])
        expect(card).toContain(contract);
      // No floating panel, no Web Component: neither is the widget.
      expect(card).not.toContain("data-caelo-assistant-open");
      expect(card).not.toContain("<script");
      expect(card).not.toContain("data-caelo-plugin");
      // Several cards on a page: no fixed ids to collide.
      expect(card).not.toContain(" id=");
    }
    // The results page's card answers the query; its field waits for the follow-ups.
    expect(ANSWER_MARKUP).toMatch(/^<section data-caelo-assistant-answer="query" hidden>/);
    expect(ANSWER_MARKUP).toContain("<form data-caelo-assistant-ask hidden>");
    // The card for any page takes the visitor's own question at once.
    expect(ASK_MARKUP).toMatch(/^<section data-caelo-assistant-answer="ask" hidden>/);
    expect(ASK_MARKUP).toContain("<form data-caelo-assistant-ask>");
    expect(answerCardMode("query")).toBe("query");
    expect(answerCardMode(" Ask ")).toBe("ask");
  });

  it("#1701 — get_site_assistant_setup hands out the widget and both cards", async () => {
    const setup = (await (
      plugin.operations.setup as (c: unknown, a: unknown) => Promise<Record<string, unknown>>
    )({ config: { get: async () => ({}) } }, {})) as {
      widgetMarkup: string;
      answerMarkup: string;
      askMarkup: string;
    };
    expect(setup.widgetMarkup).toBe(WIDGET_MARKUP);
    expect(setup.answerMarkup).toBe(ANSWER_MARKUP);
    expect(setup.askMarkup).toBe(ASK_MARKUP);
  });
});

describe("the widget's logic (the code the browser runs)", () => {
  const src = (
    n: number,
    url: string,
    anchor: string | null = null,
    cited = true,
  ): WidgetSource => ({
    n,
    url,
    title: `Seite ${n}`,
    anchor,
    cited,
  });

  it("reads the event stream in pieces, skipping what is not JSON", () => {
    const a = parseSse('event: delta\ndata: {"text":"Das "}\n\nevent: delta\ndata: {"te');
    expect(a.events).toEqual([{ event: "delta", data: { text: "Das " } }]);
    const b = parseSse(`${a.rest}xt":"kostet"}\n\nevent: x\ndata: not json\n\n`);
    expect(b.events).toEqual([{ event: "delta", data: { text: "kostet" } }]);
    expect(b.rest).toBe("");
  });

  it("checks a question's length as the gateway does", () => {
    expect(checkQuestion("  Was kostet es?  ", 500)).toBe("Was kostet es?");
    expect(checkQuestion("   ", 500)).toBeNull();
    expect(checkQuestion("x".repeat(501), 500)).toBeNull();
  });

  it("keeps the signed turns in order and knows when the conversation is used up", () => {
    let h: string[] = [];
    h = appendTurn(h, "a.b");
    h = appendTurn(h, "not-signed");
    h = appendTurn(h, "c.d");
    expect(h).toEqual(["a.b", "c.d"]);
    expect(conversationFull(h, 2)).toBe(true);
    expect(conversationFull(h, 3)).toBe(false);
  });

  it("links a source only as a path on this site", () => {
    expect(sourceHref(src(1, "/preise/", "pakete"))).toBe("/preise/#pakete");
    expect(sourceHref(src(1, "/preise/", "bad anchor"))).toBe("/preise/");
    for (const url of [
      "//evil.example/x",
      "https://evil.example/",
      "javascript:alert(1)",
      '/a"onmouseover=x',
      "",
    ])
      expect(sourceHref(src(1, url))).toBeNull();
  });

  it("turns [n] into a link only to a source the gateway sent; the text stays text", () => {
    const parts = answerParts("Starter kostet 49 Euro [1]. Siehe [7] und <b>[x]</b>.", [
      src(1, "/preise/", "pakete"),
    ]);
    expect(parts).toEqual([
      { text: "Starter kostet 49 Euro " },
      { cite: 1, href: "/preise/#pakete", title: "Seite 1" },
      { text: ". Siehe [7] und <b>[x]</b>." },
    ]);
    // Built to backtrack, answered in linear time.
    const started = performance.now();
    answerParts(`${"[".repeat(50_000)}1`, [src(1, "/a/")]);
    answerParts("[1".repeat(30_000), [src(1, "/a/")]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("calls an answer without a cited source unanswered", () => {
    expect(answered([src(1, "/preise/")])).toBe(true);
    expect(answered([src(1, "/preise/", null, false)])).toBe(false);
    expect(answered([src(1, "https://evil.example/")])).toBe(false);
    expect(answered([])).toBe(false);
  });
});

describe("#1701 — the query the answer card asks", () => {
  it("reads the query as site-search does: #q= first, then ?q=", () => {
    expect(searchQueryOf("", "#q=Was+kostet+es%3F")).toEqual({
      query: "Was kostet es?",
      anchor: false,
    });
    expect(searchQueryOf("?q=Rabatte", "")).toEqual({ query: "Rabatte", anchor: false });
    expect(searchQueryOf("?q=alt", "#q=neu")).toEqual({ query: "neu", anchor: false });
    expect(searchQueryOf("", "#main")).toEqual({ query: "", anchor: true });
    expect(searchQueryOf("", "")).toEqual({ query: "", anchor: false });
  });
});

describe("#1701 — the cards' modes and kept conversations", () => {
  it("knows only the two modes: anything else asks nothing", () => {
    expect(answerCardMode("query")).toBe("query");
    expect(answerCardMode("ask")).toBe("ask");
    expect(answerCardMode("")).toBeNull();
    expect(answerCardMode(null)).toBeNull();
    expect(answerCardMode("chat")).toBeNull();
  });

  it("keeps each card's conversation apart: by page and by its id or place", () => {
    const keys = new Set([
      answerStoreKey("/produkt/", "", 0),
      answerStoreKey("/produkt/", "", 1),
      answerStoreKey("/kontakt/", "", 0),
      answerStoreKey("/produkt/", "sidebar", 0),
      answerStoreKey("/produkt/", "footer", 0),
    ]);
    expect(keys.size).toBe(5);
    // The same card on a reload: the same key.
    expect(answerStoreKey("/produkt/", "", 1)).toBe(answerStoreKey("/produkt/", "", 1));
    // An id may not pose as a place.
    expect(answerStoreKey("/p/", "n:0", 3)).not.toBe(answerStoreKey("/p/", "", 0));
  });

  it("shows a kept conversation again only for its language and query (review on #1742)", () => {
    const de = { lang: "de", query: "kosten", history: ["a.b"], messages: [{ q: "kosten" }] };
    const en = { lang: "en", query: "kosten", history: ["c.d"], messages: [{ q: "kosten" }] };
    const ask = { lang: "de", query: "", history: ["e.f"], messages: [{ q: "Was kostet es?" }] };
    const kept = [de, en, ask];
    expect(keptConversation(kept, "de", "kosten")).toBe(de);
    expect(keptConversation(kept, "en", "kosten")).toBe(en);
    expect(keptConversation(kept, "fr", "kosten")).toBeNull();
    expect(keptConversation(kept, "de", "versand")).toBeNull();
    expect(keptConversation(kept, "de", "")).toBe(ask);
    // A conversation without an answer is nothing to show.
    expect(keptConversation([{ ...de, messages: [] }], "de", "kosten")).toBeNull();
    expect(keptConversation(null, "de", "")).toBeNull();
  });

  it("keeps the conversations of earlier searches, the latest first, at most ten", () => {
    const conv = (query: string) => ({ lang: "de", query, history: [], messages: [{ q: query }] });
    let kept = keepConversation(null, conv("a"));
    kept = keepConversation(kept, conv("b"));
    // Back to A: A's conversation is still there.
    expect(keptConversation(kept, "de", "a")?.query).toBe("a");
    // Saving A again moves it to the front instead of adding a second one.
    kept = keepConversation(kept, { ...conv("a"), history: ["x.y"] });
    expect(kept.map((k) => k.query)).toEqual(["a", "b"]);
    expect(kept[0]?.history).toEqual(["x.y"]);
    for (let i = 0; i < 20; i++) kept = keepConversation(kept, conv(`q${i}`));
    expect(kept).toHaveLength(10);
    expect(kept[0]?.query).toBe("q19");
  });
});

describe("the browser script", () => {
  it("is valid JavaScript, ships the tested logic, and builds no markup from text", () => {
    expect(() => new Function(RUNTIME_JS)).not.toThrow();
    for (const name of [
      "parseSse",
      "answerParts",
      "sourceHref",
      "appendTurn",
      "checkQuestion",
      "searchQueryOf",
      "answerCardMode",
      "answerStoreKey",
      "keptConversation",
      "keepConversation",
    ])
      expect(RUNTIME_JS).toContain(`function ${name}(`);
    // #1701 — the answer card binds to the site's card, follows the query
    // and refuses to ask without the disclosure.
    expect(RUNTIME_JS).toContain('"[data-caelo-assistant-answer]"');
    expect(RUNTIME_JS).toContain('"hashchange"');
    expect(RUNTIME_JS).toContain('"disclosure-missing"');
    expect(RUNTIME_JS).not.toContain("innerHTML");
    expect(RUNTIME_JS).not.toContain("eval(");
    // The page's own credentials (the staging gate's cookie), never another origin's.
    expect(RUNTIME_JS).toContain('credentials: "same-origin"');
    expect(RUNTIME_JS).not.toContain('credentials: "include"');
    expect(RUNTIME_JS).toContain('attachShadow({ mode: "open" })');
    expect(RUNTIME_JS).toContain('"aria-live": "polite"');
  });
});

describe("the gap report", () => {
  const ev = (
    question: string,
    kind: FeedbackEvent["kind"] = "unanswered",
    day = "2026-11-01",
  ): FeedbackEvent => ({
    kind,
    question,
    note: null,
    lang: "de",
    day,
  });

  it("clusters questions about the same thing, ignoring helpful ratings", () => {
    const gaps = clusterGaps([
      ev("Liefert ihr in die Schweiz?"),
      ev("Versand in die Schweiz?", "unanswered", "2026-11-02"),
      ev("Was kostet der Versand in die Schweiz", "not_helpful"),
      ev("Versandkosten Schweiz?"),
      ev("Wo ist euer Büro?"),
      ev("Was kostet der Versand in die Schweiz?", "helpful"),
    ]);
    expect(gaps).toHaveLength(1);
    const g = gaps[0];
    expect(g?.words).toContain("schweiz");
    expect(g?.unanswered).toBeGreaterThanOrEqual(MIN_GAP_COUNT - 1);
    expect((g?.unanswered ?? 0) + (g?.notHelpful ?? 0)).toBeGreaterThanOrEqual(MIN_GAP_COUNT);
    expect(g?.suggestion).toBe("missing-page");
  });

  it("keeps languages apart and folds diacritics and stop words", () => {
    expect(questionWords("Wie lange dauert die Lieferung nach Österreich?")).toEqual([
      "lang",
      "dauert",
      "liefer",
      "osterreich",
    ]);
    const mixed = clusterGaps([
      ...[1, 2, 3].map(() => ev("Versand Schweiz")),
      ...[1, 2, 3].map(() => ({ ...ev("Versand Schweiz"), lang: "fr" })),
    ]);
    expect(mixed.map((g) => g.lang).sort()).toEqual(["de", "fr"]);
  });

  it("stays bounded and quick on many distinct questions", () => {
    const events = Array.from({ length: 20_000 }, (_, i) =>
      ev(`frage nummer${i} thema${i % 7000}`),
    );
    const started = performance.now();
    clusterGaps(events);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("test questions", () => {
  it("reads the list: a question, its page or none (off-topic), its language", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(
      testQuestionsOf([
        { values: { question: " Was kostet es? ", expect: { href: `caelo:page/${id}` } } },
        { values: { question: "Wie wird das Wetter?", lang: "de" } },
        { values: { question: "" } },
      ]),
    ).toEqual([
      { question: "Was kostet es?", expect: id, lang: null },
      { question: "Wie wird das Wetter?", expect: null, lang: "de" },
    ]);
    expect(linkedPageId(`caelo:page/${id}#x`)).toBe(id);
    expect(linkedPageId("/preise/")).toBeNull();
  });
});

type Row = Record<string, unknown> & { id: string };

/** The plugin's admin tables in memory, behind the host's read rule. */
function tables(seed: Record<string, Row[]> = {}) {
  const data: Record<string, Row[]> = { feedback: [], questions: [], gaps: [], ...seed };
  const collected: string[] = [];
  let seq = 0;
  const matching = (table: string, filter: PluginQueryFilter) => {
    const { limit: _l, orderBy: _o, orderDir: _d, since, before, ...equals } = filter;
    return (data[table] ?? []).filter(
      (r) =>
        Object.entries(equals).every(([k, v]) => (r[k] ?? null) === v) &&
        (typeof since !== "string" || String(r.created_at) >= since) &&
        (typeof before !== "string" || String(r.created_at) < before),
    );
  };
  const q = indexCheckedQuery(manifest, "tables", {
    list: async <T>(table: string, filter: PluginQueryFilter = {}) => {
      let rows = matching(table, filter);
      if (filter.orderBy === "created_at")
        rows = [...rows].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return rows.slice(0, filter.limit ?? 100) as unknown as T[];
    },
    readAll: async <T>(table: string, filter: PluginQueryFilter = {}) =>
      matching(table, filter) as unknown as T[],
    insert: async (table: string, row: Record<string, unknown>) => {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      data[table]?.push({ id, created_at: new Date().toISOString(), ...row });
      return { id };
    },
    update: async (table: string, id: string, patch: Record<string, unknown>) => {
      Object.assign(data[table]?.find((r) => r.id === id) ?? {}, patch);
    },
    delete: async (table: string, id: string) => {
      data[table] = (data[table] ?? []).filter((r) => r.id !== id);
    },
    collectNow: async (table: string) => {
      collected.push(table);
      return { collected: 0 };
    },
  });
  return { data, collected, q };
}

async function op(ctx: unknown, name: string, args: unknown = {}): Promise<unknown> {
  const fn = plugin.operations[name];
  if (!fn) throw new Error(`no operation ${name}`);
  return fn(ctx as PluginContextTier1, args);
}

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

describe("the tables the panels read (#1893)", () => {
  it("builds the gap report from the live ratings of the window, after collecting them", async () => {
    const rating = (question: string, environment: string, created_at: string): Row => ({
      id: crypto.randomUUID(),
      kind: "unanswered",
      question,
      note: null,
      lang: "de",
      day: created_at.slice(0, 10),
      environment,
      created_at,
    });
    const t = tables({
      feedback: [
        rating("Liefert ihr in die Schweiz?", "live", at(10)),
        rating("Versand in die Schweiz?", "live", at(20)),
        rating("Was kostet der Versand in die Schweiz", "live", at(30)),
        rating("Versandkosten Schweiz?", "live", at(40)),
        // Test data and ratings older than the window are no gap.
        ...[1, 2, 3].map(() => rating("Rabatt für Studenten?", "staging", at(5))),
        ...[1, 2, 3].map(() => rating("Öffnungszeiten am Sonntag?", "live", at(60 * 24 * 40))),
      ],
    });
    const r = (await op({ adminQuery: t.q }, "gaps", { trigger: "operator" })) as {
      ratings: number;
      added: number;
    };
    expect(t.collected).toEqual(["feedback"]);
    expect(r).toMatchObject({ ratings: 4, added: 1 });
    expect(t.data.gaps?.map((g) => g.status)).toEqual(["open"]);
    expect(String(t.data.gaps?.[0]?.words)).toContain("schweiz");
  });

  it("counts the live ratings and questions of the window", async () => {
    const t = tables({
      feedback: [
        { id: "f1", kind: "helpful", environment: "live", created_at: at(1) },
        { id: "f2", kind: "not_helpful", environment: "staging", created_at: at(1) },
      ],
      questions: [
        { id: "q1", question: "Preise?", lang: "de", environment: "live", created_at: at(2) },
        { id: "q2", question: "Test?", lang: "de", environment: "staging", created_at: at(2) },
      ],
    });
    expect(await op({ adminQuery: t.q }, "stats")).toEqual({
      helpful: 1,
      notHelpful: 0,
      unanswered: 0,
      openGaps: 0,
      questions: 1,
    });
  });

  it("lists the questions newest first, by environment, a page at a time, and deletes one", async () => {
    const t = tables({
      questions: [
        { id: "q1", question: "Erste", lang: "de", environment: "live", created_at: at(30) },
        { id: "q2", question: "Zweite", lang: "en", environment: "staging", created_at: at(20) },
        { id: "q3", question: "Dritte", lang: "de", environment: "live", created_at: at(10) },
      ],
    });
    const first = (await op({ adminQuery: t.q }, "list_questions", { limit: 2 })) as {
      untrusted: boolean;
      questions: { id: string; environment: string; created_at: string }[];
      hasMore: boolean;
    };
    expect(first.untrusted).toBe(true);
    expect(first.questions.map((q) => q.id)).toEqual(["q3", "q2"]);
    expect(first.hasMore).toBe(true);
    const next = (await op({ adminQuery: t.q }, "list_questions", {
      limit: 2,
      before: first.questions[1]?.created_at,
    })) as { questions: { id: string }[]; hasMore: boolean };
    expect(next.questions.map((q) => q.id)).toEqual(["q1"]);
    expect(next.hasMore).toBe(false);
    const live = (await op({ adminQuery: t.q }, "list_questions", { environment: "live" })) as {
      questions: { id: string }[];
    };
    expect(live.questions.map((q) => q.id)).toEqual(["q3", "q1"]);
    await op({ adminQuery: t.q }, "delete_question", {
      id: "00000000-0000-4000-8000-000000000001",
    });
    expect(t.data.questions).toHaveLength(3);
  });
});

describe("the Stage audit's legacy check (#1893)", () => {
  it("names modules that still hold the placeholder nothing fills any more", async () => {
    const modules = [
      {
        id: "m1",
        slug: "footer",
        html: '<div data-caelo-plugin="site-assistant" data-page-id="{{page.id}}"></div>',
      },
      { id: "m2", slug: "results", html: SETTINGS_MARKUP },
    ];
    const ctx = {
      config: { get: async () => ({}) },
      cms: { call: async () => ({ modules }) },
    };
    const r = (await op(ctx, "audit", { runId: crypto.randomUUID(), pages: [] })) as {
      findings: { rule: string; severity: string; message: string; fix?: { tool: string } }[];
    };
    expect(r.findings.map((f) => f.rule)).toEqual(["assistant-markup-outdated"]);
    // Blocks Publish live (only errors count at the gate).
    expect(r.findings[0]?.severity).toBe("error");
    expect(r.findings[0]?.message).toContain("footer");
    expect(r.findings[0]?.message).not.toContain("results");
    expect(r.findings[0]?.fix?.tool).toBe("update_modules_many");
  });
});
