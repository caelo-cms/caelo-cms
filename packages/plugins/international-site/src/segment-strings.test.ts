// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — rich texts reach the translator as their readable texts only,
 * and an answer becomes a value again on the source's markup; a wrong or
 * missing segment id is refused before anything is written (page
 * translations and chrome / list translations alike).
 */

import { describe, expect, it } from "bun:test";
import { type ListTypeDef, segmentMarkup } from "@caelo-cms/plugin-sdk";
import type { PreparedChromeTranslation } from "./chrome-ops.js";
import { parseChromeTranslationAnswer } from "./chrome-ops.js";
import type { LocaleRow } from "./index.js";
import {
  type PreparedPageTranslation,
  pageSlotsOf,
  parsePageTranslationAnswer,
} from "./page-translation.js";
import {
  decodeAnswers,
  existingTranslation,
  offeredStringLines,
  segmentStrings,
} from "./segment-strings.js";
import { alignSlots, buildSlotIndex, slotKeyOf } from "./translation.js";
import { NO_HEAD_TEXTS } from "./translation-contract.js";

const ICON =
  '<svg role="img" aria-label="Schnell" viewBox="0 0 10 10"><title>Schnell</title><path d="M0 0h10v10z"/></svg>';
const PROSE = "<p>Hallo <strong>Welt</strong></p>";

describe("segmentStrings / decodeAnswers", () => {
  const segmented = segmentStrings([
    { path: "heading", text: "Jetzt testen", kind: "verbatim" },
    { path: "icon", text: ICON, kind: "rich" },
    { path: "body", text: PROSE, kind: "rich" },
    { path: "graphic", text: '<svg><path d="M0 0h1"/></svg>', kind: "rich" },
  ]);

  it("offers plain texts whole and rich texts as their readable texts, with where each sits", () => {
    expect(segmented.offered.map((o) => o.path)).toEqual([
      "heading",
      "icon#t1",
      "icon#t2",
      "body#t1",
      "body#t2",
    ]);
    const all = segmented.offered.map((o) => o.text).join(" ");
    expect(all).not.toContain("<");
    expect(all).not.toContain("M0 0");
    expect(segmented.offered.find((o) => o.path === "icon#t1")?.context).toBe("aria-label of svg");
    expect(offeredStringLines(segmented.offered[1] as (typeof segmented.offered)[number])).toBe(
      "(aria-label of svg)\nicon#t1:\n```\nSchnell\n```",
    );
  });

  it("rebuilds every answered rich text on the source's markup, and keeps a graphic as it is", () => {
    const out = decodeAnswers(
      segmented,
      {
        heading: "Try it now",
        "icon#t1": "Fast",
        "icon#t2": "Fast",
        "body#t1": "Hello",
        "body#t2": "world",
      },
      "slot s0",
    );
    expect(out).toEqual({
      heading: "Try it now",
      icon: ICON.replaceAll("Schnell", "Fast"),
      body: "<p>Hello <strong>world</strong></p>",
      graphic: '<svg><path d="M0 0h1"/></svg>',
    });
  });

  it("an answer's markup stays text: it is escaped, never parsed", () => {
    const out = decodeAnswers(
      segmented,
      { "icon#t1": '"><script>x</script>', "icon#t2": "a < b" },
      "slot s0",
    );
    expect(out.icon).not.toContain("<script>");
    expect(out.icon).toContain("&lt;script&gt;");
    expect(segmentMarkup(out.icon as string).segments.map((s) => s.text)).toEqual([
      '"><script>x</script>',
      "a < b",
    ]);
  });

  it("refuses a rich text answered as a whole, and missing, unknown or empty segments", () => {
    expect(() => decodeAnswers(segmented, { icon: ICON }, "slot s0")).toThrow(
      'slot s0: "icon" holds markup',
    );
    expect(() => decodeAnswers(segmented, { "icon#t1": "Fast" }, "slot s0")).toThrow(/t2/);
    expect(() =>
      decodeAnswers(segmented, { "icon#t1": "Fast", "icon#t2": "Fast", "icon#t9": "x" }, "slot s0"),
    ).toThrow(/t9/);
    expect(() =>
      decodeAnswers(segmented, { "icon#t1": "Fast", "icon#t2": "  " }, "slot s0"),
    ).toThrow(/t2/);
  });
});

describe("#1821 review — a core field's plain text can never become markup", () => {
  const segmented = segmentStrings([
    { path: "note", text: "Hinweis", kind: "core-text" },
    { path: "teaser", text: "Klick <b>hier</b>", kind: "core-text" },
    { path: "fine", text: "AGB &amp; Datenschutz", kind: "core-text" },
  ]);

  it("one text is offered whole under its own path; one with markup by its texts", () => {
    expect(segmented.offered.map((o) => [o.path, o.text])).toEqual([
      ["note", "Hinweis"],
      ["teaser#t1", "Klick"],
      ["teaser#t2", "hier"],
      ["fine", "AGB & Datenschutz"],
    ]);
  });

  it("an answer with markup is written as text", () => {
    const out = decodeAnswers(
      segmented,
      {
        note: "Note <img src=x onerror=alert(1)>",
        "teaser#t1": "Click",
        "teaser#t2": "<script>here</script>",
        fine: "Terms & privacy",
      },
      "slot s0",
    );
    expect(out).toEqual({
      note: "Note &lt;img src=x onerror=alert(1)&gt;",
      teaser: "Click <b>&lt;script&gt;here&lt;/script&gt;</b>",
      fine: "Terms &amp; privacy",
    });
  });

  it("verbatim strings stay as they are (the host checks them where they render)", () => {
    const v = segmentStrings([{ path: "label", text: "A & B", kind: "verbatim" }]);
    expect(decodeAnswers(v, { label: "C <b>& D" }, "target c0")).toEqual({ label: "C <b>& D" });
  });
});

describe("#1821 review — an update lists the existing translation under the source's ids", () => {
  const source = segmentStrings([{ path: "icon", text: ICON, kind: "rich" }]);

  it("per source id when the translation has the source's texts", () => {
    const en = ICON.replaceAll("Schnell", "Fast");
    expect(existingTranslation(source, { icon: en })).toEqual([
      { path: "icon#t1", text: "Fast", context: "aria-label of svg" },
      { path: "icon#t2", text: "Fast", context: "text in svg > title" },
    ]);
  });

  it("left out when it has other texts (it is translated anew)", () => {
    const other = '<svg role="img" aria-label="Fast"><path d="M0 0"/></svg>';
    expect(existingTranslation(source, { icon: other })).toEqual([]);
  });
});

const de = {
  id: "l-de",
  code: "de",
  display_name: "Deutsch",
  url_strategy: "subdirectory",
  url_host: null,
  is_default: true,
} as unknown as LocaleRow;
const en = { ...de, id: "l-en", code: "en", display_name: "English", is_default: false };

describe("a page translation answer is held to its segments", () => {
  const listTypes = new Map<string, ListTypeDef>();
  const placement = {
    blockName: "main",
    position: 0,
    moduleSlug: "hero",
    contentInstanceId: "ci-hero",
    values: { title: "Willkommen", graphic: ICON },
    fields: [
      { name: "title", kind: "text" },
      { name: "graphic", kind: "richtext" },
    ],
    nested: [],
  };
  const source = pageSlotsOf([placement], listTypes);
  const slot = source.slots[0];
  if (!slot) throw new Error("fixture");
  const segments = segmentStrings(
    Object.entries(slot.values).map(([path, text]) => ({
      path,
      text: text as string,
      kind:
        source.rich.get(slotKeyOf(slot))?.has(path) === true
          ? ("rich" as const)
          : ("core-text" as const),
    })),
  );
  const prepared: PreparedPageTranslation = {
    variantPageId: "page-en",
    variantRowId: "v-en",
    sourceLocale: de,
    targetLocale: en,
    mode: "full",
    prompt: { system: "", user: "" },
    sourceTitle: "Start",
    variantTitle: "Start",
    sourceShortTitle: "Start",
    variantShortTitle: "Start",
    sourceMetaDescription: "",
    variantMetaDescription: "",
    sourceHeadTexts: NO_HEAD_TEXTS,
    variantHeadTexts: NO_HEAD_TEXTS,
    sourceSlots: source.slots,
    variantSlots: source.slots,
    sourceBases: source.bases,
    variantBases: source.bases,
    alignment: alignSlots(source.slots, source.slots),
    glossary: [],
    styleGuide: null,
    offeredSlots: [
      { ...slot, values: Object.fromEntries(segments.offered.map((o) => [o.path, o.text])) },
    ],
    slotSegments: new Map([[slotKeyOf(slot), segments]]),
    sourceProperties: {},
    variantProperties: {},
    propertySegments: segmentStrings([]),
    ownFields: new Set(),
    resumedFields: new Set(),
  };
  const id = [...buildSlotIndex(prepared.sourceSlots).keys()][0] as string;
  const answer = (values: Record<string, string>) => ({
    title: "Home",
    shortTitle: "Home",
    slots: [
      { slot: id, values: Object.entries(values).map(([field, value]) => ({ field, value })) },
    ],
  });

  it("decodes a complete answer onto the source's markup", () => {
    const payload = parsePageTranslationAnswer(
      answer({ title: "Welcome", "graphic#t1": "Fast", "graphic#t2": "Fast" }),
      prepared,
      "retry",
    );
    expect(payload.slots[0]?.values).toEqual({
      title: "Welcome",
      graphic: ICON.replaceAll("Schnell", "Fast"),
    });
  });

  it("refuses a missing segment id, an unknown one, and a rich text sent as markup", () => {
    expect(() =>
      parsePageTranslationAnswer(answer({ "graphic#t1": "Fast" }), prepared, "Re-run it."),
    ).toThrow(/graphic: .*t2.*Re-run it\./);
    expect(() =>
      parsePageTranslationAnswer(
        answer({ "graphic#t1": "Fast", "graphic#t2": "Fast", "graphic#t3": "x" }),
        prepared,
        "retry",
      ),
    ).toThrow(/graphic#t3/);
    expect(() => parsePageTranslationAnswer(answer({ graphic: ICON }), prepared, "retry")).toThrow(
      /"graphic", which was not offered/,
    );
  });
});

describe("a chrome / list translation answer is held to its segments", () => {
  const segmented = segmentStrings([{ path: "list/l1/item/i1/svg", text: ICON, kind: "rich" }]);
  const prepared = {
    locale: en,
    sourceLocale: de,
    upToDate: 0,
    skippedIndependent: 0,
    nothingToTranslate: 0,
    offered: [],
    offeredLists: [{ id: "c0", label: "Icons", strings: segmented.offered, units: [] }],
    listState: null,
    segments: new Map([["c0", segmented]]),
    variants: [],
    glossary: [],
    styleGuide: null,
    prompt: { system: "", user: "" },
  } as unknown as PreparedChromeTranslation;

  it("decodes the segments and refuses a missing one", () => {
    const ok = parseChromeTranslationAnswer(
      {
        targets: [
          {
            target: "c0",
            strings: { "list/l1/item/i1/svg#t1": "Fast", "list/l1/item/i1/svg#t2": "Fast" },
          },
        ],
      },
      prepared,
      "retry",
    );
    expect(ok.targets[0]?.strings).toEqual({
      "list/l1/item/i1/svg": ICON.replaceAll("Schnell", "Fast"),
    });
    expect(() =>
      parseChromeTranslationAnswer(
        { targets: [{ target: "c0", strings: { "list/l1/item/i1/svg#t1": "Fast" } }] },
        prepared,
        "Re-run translate_chrome.",
      ),
    ).toThrow(/missing path "list\/l1\/item\/i1\/svg#t2"/);
  });
});
