// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — international-site's manifest is format 2: every table once
 * in `tables` (admin-only, with a draft, as the format-1 private schema
 * was), no format-1 field, and the language switcher as a declared list
 * source over `page_variants` with one module template instead of
 * `staticRender` and a code source.
 */

import { describe, expect, it } from "bun:test";
import {
  adminTablesOf,
  checkManifestFormat,
  manifestFromDefinition,
  tableHasDraft,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import {
  LANGUAGE_LINKS_SOURCE,
  LANGUAGE_SWITCHER_TEMPLATE,
  languageLinksSource,
} from "./switcher.js";

describe("international-site manifest (format 2, #1893)", () => {
  it("passes the SDK's manifest checks", () => {
    // The manifest schema runs the format, tables, declared-source and
    // module-template checks; it throws on any issue.
    const manifest = manifestFromDefinition(plugin);
    expect(manifest.manifestFormat).toBe(2);
    const issues: string[] = [];
    checkManifestFormat(plugin, (path, message) => issues.push(`${path.join(".")}: ${message}`));
    expect(issues).toEqual([]);
  });

  it("declares no format-1 field", () => {
    const def = plugin as unknown as Record<string, unknown>;
    for (const field of [
      "adminSchema",
      "indexes",
      "tableKinds",
      "visitorProjection",
      "staticRender",
      "hasStaticRender",
      "bakedData",
      "listSourcesOperation",
    ]) {
      expect(def[field]).toBeUndefined();
    }
    expect(Object.keys(plugin.schema)).toEqual([]);
    expect(plugin.requestedCapabilities).not.toContain("cms_admin_schema");
    // The switcher reads core's page list; the capability stays.
    expect(plugin.requestedCapabilities).toContain("list_sources");
  });

  it("keeps every table admin-only with a draft, without host columns", () => {
    const tables = plugin.tables ?? {};
    expect(Object.keys(tables).length).toBe(13);
    for (const [name, decl] of Object.entries(tables)) {
      expect(`${name}: ${tableHasDraft(decl)}`).toBe(`${name}: true`);
      expect("adminOnly" in decl.direction).toBe(true);
      expect(decl.description.length).toBeGreaterThan(0);
      expect(Object.keys(decl.columns)).not.toContain("created_at");
    }
    expect(tables.page_variants?.columns.label).toBe("string");
  });

  it("resolves its table references against tables", () => {
    const own = adminTablesOf(plugin);
    expect(own.field).toBe("tables");
    for (const t of plugin.aiReadableTables ?? []) expect(own.tables[t]).toBeDefined();
    for (const t of plugin.linkResolveReads?.tables ?? []) expect(own.tables[t]).toBeDefined();
    const feed = plugin.contentFeed;
    for (const sub of feed?.subscriptions ?? []) {
      for (const r of sub.ownRows ?? []) expect(own.tables[r.table]).toBeDefined();
      for (const g of sub.goneFrom ?? []) expect(own.tables[g.table]).toBeDefined();
      for (const t of sub.tables ?? []) expect(own.tables[t]).toBeDefined();
    }
    for (const t of feed?.runInputs?.ownTables ?? []) {
      expect(own.tables[typeof t === "string" ? t : t.table]).toBeDefined();
    }
  });

  it("offers the switcher as a declared source and a module template", () => {
    expect(plugin.listSources).toEqual([languageLinksSource]);
    const from = languageLinksSource.from;
    expect(from).toMatchObject({
      table: "page_variants",
      key: { group: "group_id", page: "page_id" },
      order: [{ column: "created_at", dir: "asc" }],
    });
    expect(Object.keys(languageLinksSource.fields).sort()).toEqual([
      "href",
      "is_current",
      "label",
      "locale",
    ]);
    const template = plugin.moduleTemplates?.find((t) => t.name === LANGUAGE_SWITCHER_TEMPLATE);
    expect(template?.kind).toBe("chrome");
    expect(template?.sources).toEqual([LANGUAGE_LINKS_SOURCE]);
    expect(template?.html).toContain(`{{#${LANGUAGE_LINKS_SOURCE}}}`);
    // A page in one language shows no switch.
    expect(template?.css).toContain(".language-switcher:not(:has(li + li)){display:none}");
  });

  it("names the template and the layout in its skills, never add_plugin_to_page", () => {
    const bodies = (plugin.skills ?? []).map((s) => s.body).join("\n");
    expect(bodies).not.toContain("add_plugin_to_page");
    const addLanguage = plugin.skills?.find((s) => s.slug === "add-language")?.body ?? "";
    const qa = plugin.skills?.find((s) => s.slug === "international-qa")?.body ?? "";
    for (const body of [addLanguage, qa]) {
      expect(body).toContain("insert_module_template");
      expect(body).toContain(LANGUAGE_SWITCHER_TEMPLATE);
    }
    expect(addLanguage).toContain("Publish live");
  });
});
