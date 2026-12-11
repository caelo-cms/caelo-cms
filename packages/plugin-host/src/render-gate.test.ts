// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — the render gate's core reads of list resolve stay inside the
 * call's scope, each operation by the ids its input names.
 */

import { describe, expect, it } from "bun:test";
import { refusedInDeclaredRender } from "./capabilities.js";
import type { LoadedPlugin } from "./dispatch.js";
import { renderGate } from "./render-gate.js";

const UUID = "7b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c";

/** A gate of a page point whose plugin reads `notes` by key and `versions` by page. */
const keyed = () =>
  renderGate({
    plugin: {
      slug: "probe",
      pluginId: "p1",
      definition: {
        tables: {
          notes: {
            columns: { page_id: "uuid", seq: "int", on: "bool", tag: "string", hidden: "text" },
          },
          versions: { columns: { page_id: "uuid", lang: "string", status: "string" } },
        },
      },
    } as unknown as LoadedPlugin,
    point: "contributions",
    spec: {
      byKey: [
        { table: "notes", column: "page_id" },
        { table: "notes", column: "seq" },
        { table: "notes", column: "on" },
        { table: "notes", column: "tag" },
      ],
      byItem: [{ table: "versions", key: "page_id" }],
      columns: { versions: ["lang"] },
    },
    itemPages: new Set([UUID]),
    groupPages: new Set([UUID]),
    brokered: new Map([["versions", [{ column: "page_id", values: [UUID] }]]]),
  });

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
        values: [UUID.toUpperCase()],
      }),
    ).not.toThrow();
    // The host's id is a uuid: recorded as PostgreSQL writes it.
    expect([...g.noted]).toContain(`pluginRow:p1/notes/id=${UUID}`);
    expect(() =>
      g.storageRead("plugin_storage.read_by_keys", {
        table: "notes",
        column: "page_id",
        values: ["page-2"],
      }),
    ).toThrow();
  });
});

describe("#1880 — the gate takes a key only as the column's text writes it", () => {
  const read = (column: string, value: unknown) => () =>
    keyed().storageRead("plugin_storage.list", { table: "notes", filter: { [column]: value } });
  it("takes a hyphenated uuid in either case, an integer, a boolean, any text", () => {
    expect(read("page_id", UUID)).not.toThrow();
    expect(read("page_id", UUID.toUpperCase())).not.toThrow();
    expect(read("seq", 10)).not.toThrow();
    expect(read("seq", "-10")).not.toThrow();
    expect(read("on", true)).not.toThrow();
    expect(read("on", "false")).not.toThrow();
    expect(read("tag", "01")).not.toThrow();
  });
  it("refuses the other spellings the column would match", () => {
    expect(read("page_id", `{${UUID}}`)).toThrow("no uuid as PostgreSQL writes one");
    expect(read("page_id", UUID.replaceAll("-", ""))).toThrow("no uuid");
    for (const v of ["01", "0x10", "1_000", "+1", " 1", 1.5])
      expect(read("seq", v)).toThrow("no integer as PostgreSQL writes one");
    for (const v of ["t", "tr", "ye", "yes", "fa", "of", "1", 0])
      expect(read("on", v)).toThrow("no boolean as PostgreSQL writes one");
  });
  it("records every refusal, which fails the call even when the plugin caught it", () => {
    const g = keyed();
    expect(() =>
      g.storageRead("plugin_storage.list", { table: "notes", filter: { seq: "01" } }),
    ).toThrow();
    expect(g.refusals).toHaveLength(1);
    expect(() => g.coreRead("modules.list", {})).toThrow();
    expect(g.refusals).toHaveLength(2);
  });
});

describe("#1880 — a point sees only the columns it declares", () => {
  it("refuses a read that filters or orders by a column it leaves out", () => {
    const g = keyed();
    expect(() =>
      g.storageRead("plugin_storage.list", {
        table: "versions",
        filter: { anyOf: { page_id: [UUID] } },
      }),
    ).not.toThrow();
    expect(() =>
      g.storageRead("plugin_storage.list", {
        table: "versions",
        filter: { anyOf: { page_id: [UUID] }, status: "draft" },
      }),
    ).toThrow('names "status"');
    expect(() =>
      g.storageRead("plugin_storage.list", {
        table: "versions",
        filter: { anyOf: { page_id: [UUID] }, orderBy: "status" },
      }),
    ).toThrow('names "status"');
  });
  it("hands the rows of a gated read without the columns it leaves out", () => {
    const g = keyed();
    const row = {
      id: "r1",
      created_at: "2026-01-01T00:00:00Z",
      page_id: UUID,
      lang: "de",
      status: "x",
    };
    expect(g.storageAnswer("plugin_storage.list", { table: "versions" }, [row])).toEqual([
      { id: "r1", created_at: "2026-01-01T00:00:00Z", page_id: UUID, lang: "de" },
    ]);
    expect(
      g.storageAnswer(
        "plugin_storage.read_all",
        { table: "versions" },
        { rows: [row], next: null },
      ),
    ).toEqual({
      rows: [{ id: "r1", created_at: "2026-01-01T00:00:00Z", page_id: UUID, lang: "de" }],
      next: null,
    });
    // A table without declared columns: every column.
    const note = { id: "n", page_id: UUID, hidden: "h" };
    expect(g.storageAnswer("plugin_storage.list", { table: "notes" }, [note])).toEqual([note]);
  });
  it("reads a declared prefix of a table whose rows stayed behind", () => {
    const g = renderGate({
      plugin: {
        slug: "probe",
        pluginId: "p1",
        definition: { tables: { notes: { columns: { page_id: "uuid", key: "string" } } } },
      } as unknown as LoadedPlugin,
      point: "contributions",
      spec: {
        byItem: [{ table: "notes", key: "page_id" }],
        byValue: [{ table: "notes", column: "key", prefix: "shared:" }],
      },
      itemPages: new Set([UUID]),
      groupPages: new Set([UUID]),
      brokered: new Map([
        [
          "notes",
          [
            { column: "page_id", values: [UUID] },
            { column: "key", prefix: "shared:" },
          ],
        ],
      ]),
    });
    expect(() =>
      g.storageRead("plugin_storage.list", { table: "notes", filter: { key: "shared:notice" } }),
    ).not.toThrow();
    expect(() =>
      g.storageRead("plugin_storage.list", { table: "notes", filter: { key: "other" } }),
    ).toThrow("by the call's keys only");
  });

  it("makes a declared distinct read whose values stayed behind, as declared only", () => {
    const g = renderGate({
      plugin: {
        slug: "probe",
        pluginId: "p1",
        definition: { tables: { tags: { columns: { category: "string", on: "bool" } } } },
      } as unknown as LoadedPlugin,
      point: "listSources",
      spec: { distinct: [{ table: "tags", column: "category", where: { on: true } }] },
      itemPages: new Set(),
      groupPages: new Set(),
      brokeredDistinct: ['tags.category?{"on":true}'],
    });
    expect(() =>
      g.storageRead("plugin_storage.distinct", {
        table: "tags",
        column: "category",
        filter: { on: true },
      }),
    ).not.toThrow();
    expect(() =>
      g.storageRead("plugin_storage.distinct", { table: "tags", column: "category", filter: {} }),
    ).toThrow();
  });

  it("reads withheld item rows by the call's keys, looked up once per read", () => {
    const g = keyed();
    expect(() =>
      g.storageRead("plugin_storage.list", {
        table: "versions",
        filter: { anyOf: { page_id: [UUID.toUpperCase()] } },
      }),
    ).not.toThrow();
    expect(() =>
      g.storageRead("plugin_storage.list", {
        table: "versions",
        filter: { anyOf: { page_id: ["5b3c0a52-1d2e-4f5a-9b8c-0d1e2f3a4b5c"] } },
      }),
    ).toThrow("by the call's keys only");
  });
});

describe("#1880 — list resolve reads the list addresses of its scope only", () => {
  const scoped = () =>
    renderGate({
      plugin: { slug: "langs", pluginId: "p1", definition: {} } as unknown as LoadedPlugin,
      point: "listResolve",
      spec: { byKey: [{ table: "texts", column: "address", as: "address" }] },
      itemPages: new Set(),
      groupPages: new Set(),
      scope: {
        listIds: ["list-1"],
        contentInstanceIds: ["ci-1"],
        pageIds: ["page-1"],
        sourceNames: ["badges"],
      },
    });
  const read = (address: string) => () =>
    scoped().storageRead("plugin_storage.list", {
      table: "texts",
      filter: { anyOf: { address: [address] } },
    });
  it("takes an address of a list, content, page or source the scope names", () => {
    expect(read("list/list-1/item/e/label")).not.toThrow();
    expect(read("instance/ci-1/links/item/e/label")).not.toThrow();
    expect(read("page/page-1/props/title")).not.toThrow();
    expect(read("source/badges/item/e/text")).not.toThrow();
  });
  it("refuses one outside it", () => {
    for (const a of [
      "list/list-2/item/e/label",
      "instance/ci-2/links/item/e/label",
      "page/page-2/props/title",
      "source/other/item/e/text",
    ])
      expect(read(a)).toThrow("which the call's scope does not name");
  });
});

describe("#1880 — collections, chat tools and imports refuse in a declared render", () => {
  it("keeps the handles' names and refuses every method, recording the refusal", async () => {
    const g = keyed();
    const handles = refusedInDeclaredRender(
      {
        collections: { pages: { query: async () => [], get: async () => null } },
        chatTools: { run: async () => ({}) },
      },
      g,
    );
    expect(Object.keys(handles.collections)).toEqual(["pages"]);
    expect(() => handles.collections.pages.query()).toThrow(
      "ctx.collections.pages.query() is not read in a render that declares its reads",
    );
    expect(() => handles.chatTools.run()).toThrow("ctx.chatTools.run()");
    expect(g.refusals).toHaveLength(2);
  });

  it("#1970 — names the part of the declaration a call about one kind of list unit is held to", () => {
    const g = renderGate({
      plugin: { slug: "langs", pluginId: "p1" } as LoadedPlugin,
      point: "listResolve",
      declaration: "listResolve.units.source",
      spec: {},
      itemPages: new Set(),
      groupPages: new Set(),
    });
    const handles = refusedInDeclaredRender({ chatTools: { run: async () => ({}) } }, g);
    expect(() => handles.chatTools.run()).toThrow(
      'render point listResolve.units.source of plugin "langs": ctx.chatTools.run()',
    );
    expect(g.point).toBe("listResolve");
  });
});
