// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — when the Stage may hold back a plugin table's key for an update
 * of columns no render point sees: only while every render point the
 * plugin answers declares its reads (an undeclared one sees every column).
 */

import { describe, expect, it } from "bun:test";
import type { LoadedPlugin } from "./dispatch.js";
import { mayHoldBackTableKey, rendersOnlyDeclared } from "./render-read-changes.js";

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
      rendersOnlyDeclared(
        plugin({
          urlContributions: [{ name: "lang" }],
          urlAnnotationsOperation: "annotate",
          renderOwnRows: {},
        }),
      ),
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

describe("#1880 review — tables core reads itself outside a render point", () => {
  // A runtime-installed plugin that claims the host through URL tables and
  // declares a head point reading its values table's `value` column only.
  const urlTables = {
    pages: { table: "page_hosts", valueColumn: "value" },
    values: { table: "hosts", valueColumn: "value", hostColumn: "host" },
  };
  const declared = { ...head, renderOwnRows: { contributions: {} } };

  it("never holds back a URL table's key: core composes every address from all its columns", () => {
    const p = plugin({ ...declared, urlContributions: [{ name: "host" }], urlTables });
    expect(mayHoldBackTableKey(p, "hosts")).toBe(false);
    expect(mayHoldBackTableKey(p, "page_hosts")).toBe(false);
    // Its other tables only declared render points read.
    expect(mayHoldBackTableKey(p, "notes")).toBe(true);
  });

  it("holds back the same table of a plugin that declares no URL tables (the negative control)", () => {
    expect(mayHoldBackTableKey(plugin(declared), "hosts")).toBe(true);
  });
});
