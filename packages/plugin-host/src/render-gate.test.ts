// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — the render gate's core reads of list resolve stay inside the
 * call's scope, each operation by the ids its input names.
 */

import { describe, expect, it } from "bun:test";
import type { LoadedPlugin } from "./dispatch.js";
import { renderGate } from "./render-gate.js";

const gate = () =>
  renderGate({
    plugin: { slug: "langs", pluginId: "p1" } as LoadedPlugin,
    point: "listResolve",
    spec: {
      core: [
        { operation: "lists.list", pages: "scope" },
        { operation: "content_instances.list", pages: "scope" },
        { operation: "modules.list", pages: "scope" },
        { operation: "pages.list_shared_content", pages: "scope" },
      ],
    },
    itemPages: new Set(),
    groupPages: new Set(),
    scope: { listIds: ["list-1"], contentInstanceIds: ["ci-1"], pageIds: ["page-1"] },
  });

describe("#1880 — list resolve's core reads stay inside its scope", () => {
  it("takes the lists of the scope in lists.list and its contents in content_instances.list", () => {
    const g = gate();
    expect(() => g.coreRead("lists.list", { ids: ["list-1"] })).not.toThrow();
    expect(() => g.coreRead("content_instances.list", { ids: ["ci-1"] })).not.toThrow();
    expect(() => g.coreRead("lists.list", { ids: ["ci-1"] })).toThrow(
      "the lists of the call's scope",
    );
    expect(() => g.coreRead("content_instances.list", { ids: ["list-1"] })).toThrow(
      "the contents of the call's scope",
    );
    // Filtered by another page's placements: that page is outside the scope.
    expect(() => g.coreRead("content_instances.list", { ids: ["ci-1"], pageId: "page-2" })).toThrow(
      "the pages of the call's scope",
    );
    expect(() =>
      g.coreRead("content_instances.list", { ids: ["ci-1"], pageId: "page-1" }),
    ).not.toThrow();
  });

  it("refuses a scoped lists.list or content_instances.list that names no ids (the whole site)", () => {
    const g = gate();
    expect(() => g.coreRead("lists.list", { includeItems: true })).toThrow("pass ids");
    expect(() => g.coreRead("content_instances.list", { moduleIds: ["m"] })).toThrow("pass ids");
  });

  it("reads only the modules of the contents its content_instances.list answered", () => {
    const g = gate();
    expect(() => g.coreRead("modules.list", {})).toThrow("pass their moduleIds");
    expect(() => g.coreRead("modules.list", { moduleIds: ["m1"] })).toThrow(
      "the modules of the scope's contents",
    );
    g.coreAnswer("content_instances.list", { instances: [{ id: "ci-1", moduleId: "m1" }] });
    expect(() => g.coreRead("modules.list", { moduleIds: ["m1"] })).not.toThrow();
    expect(() => g.coreRead("modules.list", { moduleIds: ["m1", "m2"] })).toThrow(
      "the modules of the scope's contents",
    );
  });

  it("hands a scoped lists.list answer over without the lists' usage", () => {
    const g = gate();
    const answer = g.coreAnswer("lists.list", {
      lists: [{ id: "list-1", slug: "menu", usage: { modules: [{ id: "m" }], samplePages: [] } }],
    });
    expect(answer).toEqual({ lists: [{ id: "list-1", slug: "menu" }] });
  });

  it("hands a scoped pages.list answer over as the pages' link faces only", () => {
    const g = gate();
    const answer = g.coreAnswer("pages.list", {
      pages: [
        { id: "p", currentPath: "/p", status: "published", title: "T", properties: { a: 1 } },
      ],
    });
    expect(answer).toEqual({ pages: [{ id: "p", currentPath: "/p", status: "published" }] });
  });

  it("refuses a scoped pages.list_shared_content that names nothing of the scope (the whole site, the layouts)", () => {
    const g = gate();
    expect(() => g.coreRead("pages.list_shared_content", { layoutOnly: true })).toThrow(
      "the shared content of its scope only",
    );
    expect(() => g.coreRead("pages.list_shared_content", {})).toThrow(
      "the shared content of its scope only",
    );
    // Every layout's placements come with onPageIds: refused as well.
    expect(() => g.coreRead("pages.list_shared_content", { onPageIds: ["page-1"] })).toThrow(
      "the shared content of its scope only",
    );
  });

  it("holds every page-naming input of pages.list_shared_content to the scope's pages", () => {
    const g = gate();
    expect(() =>
      g.coreRead("pages.list_shared_content", { listInstanceIds: ["ci-1"] }),
    ).not.toThrow();
    for (const input of [{ listPageIds: ["page-2"] }])
      expect(() => g.coreRead("pages.list_shared_content", input)).toThrow(
        "the pages of the call's scope",
      );
  });

  it("refuses counts in a render's core read (no key follows how many pages a type has)", () => {
    const g = renderGate({
      plugin: { slug: "langs", pluginId: "p1" } as LoadedPlugin,
      point: "contentVariants",
      spec: { core: [{ operation: "list_types.list", pages: "site" }] },
      itemPages: new Set(),
      groupPages: new Set(),
    });
    expect(() => g.coreRead("list_types.list", { counts: false })).not.toThrow();
    expect(() => g.coreRead("list_types.list", { counts: true })).toThrow("without counts");
    expect(() => gate().coreRead("content_instances.list", { ids: ["ci-1"], usage: true })).toThrow(
      "without usage",
    );
  });

  it("notes a uuid key as PostgreSQL writes it, lowercase", () => {
    const g = renderGate({
      plugin: {
        slug: "langs",
        pluginId: "p1",
        definition: { tables: { hosts: { columns: { page_id: "uuid" } } } },
      } as unknown as LoadedPlugin,
      point: "listResolve",
      spec: { byKey: [{ table: "hosts", column: "page_id" }] },
      itemPages: new Set(),
      groupPages: new Set(),
    });
    g.storageRead("plugin_storage.read_by_keys", {
      table: "hosts",
      column: "page_id",
      values: ["ABCDEF00-0000-4000-8000-000000000001"],
    });
    expect([...g.noted]).toContain(
      "pluginRow:p1/hosts/page_id=abcdef00-0000-4000-8000-000000000001",
    );
  });

  it("lets a read its byKey declaration allows through when the item rows stayed behind", () => {
    const g = renderGate({
      plugin: { slug: "langs", pluginId: "p1", definition: {} } as unknown as LoadedPlugin,
      point: "contributions",
      spec: {
        byItem: [{ table: "notes", key: "page_id" }],
        byKey: [{ table: "notes", column: "id" }],
      },
      itemPages: new Set(["page-1"]),
      groupPages: new Set(["page-1"]),
      brokered: new Map([["notes", [{ column: "page_id", values: ["page-1"] }]]]),
    });
    expect(() =>
      g.storageRead("plugin_storage.read_by_keys", {
        table: "notes",
        column: "page_id",
        values: ["page-1"],
      }),
    ).not.toThrow();
    expect(() =>
      g.storageRead("plugin_storage.read_by_keys", {
        table: "notes",
        column: "id",
        values: ["n-1"],
      }),
    ).not.toThrow();
    expect([...g.noted]).toContain("pluginRow:p1/notes/id=n-1");
    expect(() =>
      g.storageRead("plugin_storage.read_by_keys", {
        table: "notes",
        column: "page_id",
        values: ["page-2"],
      }),
    ).toThrow();
  });
});
