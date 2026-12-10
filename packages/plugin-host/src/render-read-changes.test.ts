// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — when the Stage may hold back a plugin table's key for an update
 * of columns no render point sees: only while every render point the
 * plugin answers declares its reads (an undeclared one sees every column).
 */

import { describe, expect, it } from "bun:test";
import type { LoadedPlugin } from "./dispatch.js";
import { rendersOnlyDeclared } from "./render-read-changes.js";

const plugin = (definition: object) => ({ definition }) as unknown as LoadedPlugin;
const head = { contributionsOperation: "head", contributes: ["head"] };

describe("#1880 — a plugin whose render points all declare their reads", () => {
  it("is one when each point it answers has a declaration", () => {
    expect(rendersOnlyDeclared(plugin({ ...head, renderOwnRows: { contributions: {} } }))).toBe(
      true,
    );
    // A declared list source (`from`) is read by core, no point of the plugin.
    expect(
      rendersOnlyDeclared(
        plugin({
          listSourcesOperation: "sources",
          listSources: [{ name: "x", from: { table: "t" } }],
        }),
      ),
    ).toBe(true);
  });

  it("is none with an answered point without a declaration, or with build data", () => {
    expect(rendersOnlyDeclared(plugin(head))).toBe(false);
    expect(
      rendersOnlyDeclared(
        plugin({
          ...head,
          shareImagesOperation: "images",
          renderOwnRows: { contributions: {} },
        }),
      ),
    ).toBe(false);
    expect(
      rendersOnlyDeclared(plugin({ urlContributions: [{ name: "lang" }], renderOwnRows: {} })),
    ).toBe(false);
    expect(
      rendersOnlyDeclared(
        plugin({ listSourcesOperation: "sources", listSources: [{ name: "code" }] }),
      ),
    ).toBe(false);
    expect(
      rendersOnlyDeclared(
        plugin({ ...head, buildDataOperation: "data", renderOwnRows: { contributions: {} } }),
      ),
    ).toBe(false);
  });
});
