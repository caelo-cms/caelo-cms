// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the switcher label on each variant row: a new row takes its
 * language's name, a rename relabels its language's rows, the rows written
 * before the column existed are filled once (by the column's index), and a
 * built page whose row shows no name or an older one is a Stage finding.
 */

import { describe, expect, it } from "bun:test";
import { indexCheckedQuery, type PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import plugin, { type LocaleRow } from "./index.js";
import {
  fillMissingLabels,
  type LabelledRow,
  labelOf,
  labelUpdates,
  relabelLocales,
  variantLabelFindings,
} from "./variant-labels.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function locale(code: string, name: string, isDefault = false): LocaleRow {
  return {
    id: id(900 + code.charCodeAt(0)),
    code,
    display_name: name,
    url_strategy: isDefault ? "none" : "subdirectory",
    url_host: null,
    is_default: isDefault,
  };
}

const LOCALES = new Map([
  ["en", locale("en", "English", true)],
  ["de", locale("de", "Deutsch")],
]);

const row = (n: number, code: string, label: string | null): LabelledRow => ({
  id: id(n),
  page_id: id(100 + n),
  locale_code: code,
  label,
});

/** page_variants in memory, behind the host's read rule for format-2 tables. */
function store(seed: LabelledRow[]) {
  const rows = seed.map((r) => ({ ...r }));
  const reads: Record<string, unknown>[] = [];
  const q = indexCheckedQuery(plugin, "tables", {
    list: async (_table: string, filter: Record<string, unknown> = {}) => {
      reads.push(filter);
      const after = filter.afterId as string | undefined;
      return rows
        .filter((r) =>
          Object.entries(filter).every(([k, v]) =>
            ["limit", "orderBy", "orderDir", "afterId"].includes(k)
              ? true
              : (r as unknown as Record<string, unknown>)[k] === v,
          ),
        )
        .filter((r) => after === undefined || r.id > after)
        .map((r) => ({ ...r }));
    },
    updateMany: async (_table: string, ids: string[], patch: Record<string, unknown>) => {
      for (const r of rows) if (ids.includes(r.id)) Object.assign(r, patch);
    },
  });
  return { q: q as unknown as PluginAdminQuery, rows, reads };
}

describe("variant labels (#1893)", () => {
  it("a new row takes its language's name; an unknown language is refused with the next step", () => {
    expect(labelOf(LOCALES, "de")).toBe("Deutsch");
    expect(() => labelOf(LOCALES, "fr")).toThrow(/"fr" is not registered — call set_locales/);
  });

  it("plans one write per name, skipping correct rows and unregistered languages", () => {
    const updates = labelUpdates(
      [
        row(1, "en", "English"),
        row(2, "de", null),
        row(3, "de", "German"),
        row(4, "fr", null),
        row(5, "en", null),
      ],
      LOCALES,
    );
    expect([...updates]).toEqual([
      ["Deutsch", [id(2), id(3)]],
      ["English", [id(5)]],
    ]);
  });

  it("a rename relabels its language's rows and fills rows without a label", async () => {
    const s = store([row(1, "en", "English"), row(2, "de", "Deutsch"), row(3, "en", null)]);
    const renamed = new Map([...LOCALES, ["de", locale("de", "German")]]);
    expect(await relabelLocales(s.q, renamed, ["de"])).toBe(2);
    expect(s.rows.map((r) => r.label)).toEqual(["English", "German", "English"]);
  });

  it("fills the rows written before the column once, reading languages only when it must", async () => {
    let registryReads = 0;
    const readLocales = async () => {
      registryReads++;
      return LOCALES;
    };
    const s = store([row(1, "en", null), row(2, "de", null), row(3, "de", "Deutsch")]);
    expect(await fillMissingLabels(s.q, readLocales)).toBe(2);
    expect(s.rows.map((r) => r.label)).toEqual(["English", "Deutsch", "Deutsch"]);
    expect(registryReads).toBe(1);
    // Every later boot: one read by the label index, nothing else.
    expect(await fillMissingLabels(s.q, readLocales)).toBe(0);
    expect(registryReads).toBe(1);
    expect(s.reads.at(-1)).toMatchObject({ label: null });
  });

  it("a built page's row without a name blocks, an older name warns, other pages are not judged", () => {
    const findings = variantLabelFindings(
      LOCALES,
      [row(1, "en", "English"), row(2, "de", null), row(3, "de", "German"), row(4, "de", null)],
      new Set([id(101), id(102), id(103)]),
    );
    expect(findings.map((f) => [f.pageId, f.rule, f.severity])).toEqual([
      [id(102), "variant-label-stale", "error"],
      [id(103), "variant-label-stale", "warning"],
    ]);
    expect(findings[0]?.message).toStartWith("Language name missing:");
    expect(findings[1]?.message).toContain('"German"');
  });
});
