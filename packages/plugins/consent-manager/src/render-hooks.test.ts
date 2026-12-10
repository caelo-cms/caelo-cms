// SPDX-License-Identifier: MPL-2.0

/**
 * #1214, #1843 — the render hooks read no table of their own: the
 * verdicts, settings, categories and tags come with each render chunk
 * (`renderOwnRows`), read once per chunk by the host. A context whose
 * every handle throws stands in for the host here, so a read would fail
 * the test. The host's side (one read per table and chunk, on the
 * render's branch) is pinned by
 * `admin-core/src/__tests__/consent-manager.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import {
  type PluginContextTier1,
  type RenderOwnRows,
  renderDistinctKey,
} from "@caelo-cms/plugin-sdk";
import { DEFAULT_CATEGORIES } from "./categories.js";
import consentPlugin from "./index.js";

function moduleId(n: number): string {
  return `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** A context whose storage and core handles refuse every call. */
function noReads(): PluginContextTier1 {
  const refuse = () => {
    throw new Error("a render hook read on its own");
  };
  return {
    adminQuery: new Proxy({}, { get: () => refuse }),
    cms: { call: refuse },
    consentPurposes: { list: async () => [] },
  } as unknown as PluginContextTier1;
}

type Op = (ctx: PluginContextTier1, args?: unknown) => Promise<unknown>;
const ops = consentPlugin.operations as unknown as Record<string, Op>;

const settings = {
  id: "s",
  policy_version: 3,
  retention_days: 365,
  placeholder_module_slug: "consent-placeholder",
  declaration_updated_at: "2026-01-01T00:00:00.000Z",
};
const categories = DEFAULT_CATEGORIES.map((c, i) => ({
  id: `c${i}`,
  key: c.key,
  display_name: c.displayName,
  description: c.description,
  required: c.required,
  position: c.position,
}));

function guard(n: number, status: string, category: string, hosts: string[]) {
  return {
    id: `g${n}`,
    module_id: moduleId(n),
    category_key: category,
    detected_hosts: hosts,
    status,
    decided_by: status === "gated" ? "vendor-table" : "",
  };
}

/** What the host hands a deferrals chunk (renderOwnRows.deferrals). */
function deferralRows(guards: { module_id: string }[]): RenderOwnRows {
  return {
    ownRows: { module_guards: guards as never, settings: [settings], categories },
    distinct: {},
    // #1880 — what each table's rows cover: the chunk's modules' verdicts.
    ownRowsCover: {
      module_guards: [{ column: "module_id", values: guards.map((g) => g.module_id) }],
      settings: [{ all: true }],
      categories: [{ all: true }],
    },
  };
}

/** What the host hands a list-sources chunk (renderOwnRows.listSources). */
function listRows(gated: string[], tags: unknown[] = []): RenderOwnRows {
  return {
    ownRows: { categories, settings: [settings], tags: tags as never },
    distinct: {
      [renderDistinctKey({
        table: "module_guards",
        column: "category_key",
        where: { status: "gated" },
      })]: gated,
    },
    ownRowsCover: { categories: [{ all: true }], settings: [{ all: true }], tags: [{ all: true }] },
  };
}

const YOUTUBE = '<iframe src="https://www.youtube.com/embed/x"></iframe>';
const UNKNOWN = '<iframe src="https://widgets.unknown-vendor.example/x"></iframe>';

function candidate(n: number, html: string) {
  return { moduleId: moduleId(n), html, css: "", js: "", fields: [], contentValues: [] };
}

describe("render hooks read nothing themselves (#1214, #1843)", () => {
  it("withholds a gated embed behind its category's placeholder from the chunk's rows", async () => {
    const d = (await ops.consent_deferrals?.(noReads(), {
      modules: [candidate(1, YOUTUBE)],
      ...deferralRows([guard(1, "gated", "marketing", ["www.youtube.com"])]),
    })) as { deferrals: Record<string, { reason: string; placeholderModuleSlug?: string }> };
    expect(d.deferrals[moduleId(1)]).toMatchObject({
      reason: "marketing",
      placeholderModuleSlug: "consent-placeholder",
    });
  });

  it("keeps an unclassified vendor withheld, and an edit the verdicts have not caught up with", async () => {
    const d = (await ops.consent_deferrals?.(noReads(), {
      modules: [candidate(2, UNKNOWN), candidate(3, UNKNOWN)],
      ...deferralRows([
        guard(2, "pending", "marketing", ["widgets.unknown-vendor.example"]),
        // A stored verdict about other hosts says nothing about these.
        guard(3, "allowed", "marketing", ["player.vimeo.com"]),
      ]),
    })) as { deferrals: Record<string, { reason: string; omit?: boolean }> };
    expect(d.deferrals[moduleId(2)]).toMatchObject({ reason: "unclassified", omit: true });
    expect(d.deferrals[moduleId(3)]?.reason).toBe("unclassified");
  });

  it("fails loudly when the rows it declared did not come", async () => {
    await expect(
      ops.consent_deferrals?.(noReads(), { modules: [candidate(1, YOUTUBE)] }) as Promise<unknown>,
    ).rejects.toThrow();
  });

  it("offers the categories a verdict gates or a tag uses, and only those", async () => {
    const lists = (await ops.consent_data_lists?.(noReads(), {
      pageIds: ["p1"],
      ...listRows(
        ["marketing"],
        [
          {
            id: "t1",
            name: "ga",
            vendor: "Google",
            category_key: "analytics",
            enabled: true,
            cookies: [],
            vendor_info: {},
          },
        ],
      ),
    })) as { sources: Record<string, { consent_categories: Array<{ id: string }> }> };
    expect(lists.sources.p1?.consent_categories.map((c) => c.id)).toEqual([
      "necessary",
      "analytics",
      "marketing",
    ]);
  });

  it("offers nothing for a pending verdict: nobody has decided what it needs", async () => {
    const lists = (await ops.consent_data_lists?.(noReads(), {
      pageIds: ["p1"],
      ...listRows([]),
    })) as { sources: Record<string, { consent_categories: Array<{ id: string }> }> };
    expect(lists.sources.p1?.consent_categories.map((c) => c.id)).toEqual(["necessary"]);
  });
});
