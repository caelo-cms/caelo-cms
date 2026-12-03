// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the write hints say what the rating template's contract
 * needs, and the template itself gets none. A module with the 1.x
 * `<caelo-rating>` element is pointed at the template.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginWrite } from "@caelo-cms/plugin-sdk";
import { PAGE_RATING } from "./data.js";
import plugin from "./index.js";
import { ratingsModuleHints, writeHints } from "./write-hints.js";

const TEMPLATE = PAGE_RATING.html;
const PAGE = "11111111-1111-4111-8111-111111111111";
const module = (html: string): PluginWrite => ({
  kind: "module",
  moduleId: null,
  html,
  fields: [],
});

describe("ratings write hints (epic #1893)", () => {
  it("has nothing to say about the module template or an unrelated module", () => {
    expect(ratingsModuleHints(TEMPLATE)).toEqual([]);
    expect(writeHints([module("<section><h2>Hello</h2></section>")])).toEqual([]);
  });

  it("points the 1.x element at the template", () => {
    const hints = ratingsModuleHints(`<div><caelo-rating page-id="${PAGE}"></caelo-rating></div>`);
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("insert_module_template");
    expect(hints[0]).toContain("page-rating");
  });

  it("says when the rating, a star or a message is gone, or the page is pinned", () => {
    const noSummary = TEMPLATE.replace(/\{\{#rating_summary\}\}.*\{\{\/rating_summary\}\}/, "");
    expect(ratingsModuleHints(noSummary)[0]).toContain("shows no rating");
    const pinned = ratingsModuleHints(TEMPLATE.replace("{{page.id}}", PAGE));
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toContain('data-page-id="{{page.id}}"');
    const broken = TEMPLATE.replace('data-rating-score="3"', "").replace("data-rating-busy", "");
    const missing = ratingsModuleHints(broken).join(" ");
    expect(missing).toContain('data-rating-score="3"');
    expect(missing).toContain("data-rating-busy");
    const noVote = TEMPLATE.replace(
      /<div class="rating-vote"[\s\S]*<\/div><\/section>/,
      "</section>",
    );
    expect(ratingsModuleHints(noVote).join(" ")).toContain("no star buttons");
  });

  it("is wired as the plugin's write-hints operation, for module writes", async () => {
    expect(plugin.writeHintsOperation).toBe("write_hints");
    expect(plugin.writeHintsKinds).toEqual(["module"]);
    const op = plugin.operations.write_hints;
    if (!op) throw new Error("write_hints missing");
    const r = (await op({} as PluginContextTier1, {
      writes: [module(TEMPLATE.replace("{{page.id}}", PAGE))],
    })) as { hints: string[] };
    expect(r.hints).toHaveLength(1);
  });
});
