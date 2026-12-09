// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1895) — manifest format 1 stays removed. A plugin declares
 * each table once in `tables` (manifest format 2, docs/plugin-tables.md);
 * its direction decides what exists outside the admin and what visitors
 * may do with it. Gone with format 1: the `schema` / `adminSchema` maps and
 * their emitters, the manifest-level `indexes`, `tableKinds` and the
 * visitor grants they generated, `visitorProjection`,
 * `workers[].publicDatabases`, the `cms_admin_schema` capability, a public
 * run's `of` and the `form-fields` check, the format-1 public-run lint and
 * block contracts, the format checks that only existed while both formats
 * loaded, and the admin-side `ctx.query` plumbing (`publicTarget`).
 *
 * This scan fails when one of those names reappears in source (code and
 * JSON under apps/, packages/ and scripts/; migration SQL and Markdown are
 * history and prose). The names that must stay are listed in
 * {@link ALLOWED} with the reason; an allowance whose name no longer occurs
 * in its file fails too, so the list stays the truth.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SELF = "scripts/removed-storage-paths.test.ts";

/** Each removed name, as the scan matches it. */
const REMOVED: Readonly<Record<string, RegExp>> = {
  adminSchema: /\badminSchema\b/,
  tableKinds: /\btableKinds\b|\bPluginTableKinds?\b|\bpluginTableKinds?\b|PLUGIN_TABLE_KINDS/,
  visitorProjection: /\bvisitorProjection(Of)?\b|VisitorProjection/,
  publicDatabases: /\bpublicDatabases\b/,
  cms_admin_schema: /cms_admin_schema/,
  "format-1 emitters":
    /\bschemaFromSpec\b|\badminSchemaFromSpec\b|VISITOR_TABLE_PRIVILEGES|publicTableGrants|provisionPluginPublicSchemas|dropPluginPublicSchemas|public-schemas\.js/,
  "format-1 column maps":
    /\bpluginSchemaMap\b|\bPluginSchemaMap\b|\bpluginColumnSpec\b|\bpluginColumnType\b/,
  "format-1 indexes":
    /\bpluginIndexes\b|\bPluginIndexes\b|\bPluginIndexMap\b|\bnormalizePluginIndexes\b|\bautomaticIndexColumns\b|\bcheckPluginIndexes\b|\bdeclaredIndexLeads\b|\bPluginStorageZone\b/,
  "run of": /\bof:\s*["'](schema|adminSchema)["']/,
  "form-fields check": /["']form-fields["']/,
  "format-1 public-run lint":
    /PUBLIC_BLOCK_CONTRACTS|\bPublicBlockContract\b|\bcheckPublicRun\b|\brunTables\b|\bblockTables\b/,
  "format switches":
    /\bformat2Tables\b|\bcheckManifestFormat\b|\badminTablesOf\b|\bholdsOwnStorage\b/,
  publicTarget: /\bpublicTarget\b/,
};

type RemovedName = keyof typeof REMOVED;

/** Files that must still name a removed thing, by name, and why. */
const ALLOWED: Readonly<Record<string, Partial<Record<RemovedName, string>>>> = {
  "packages/admin-core/src/__tests__/contract-1187-cms-admin-schema-grants.integration.test.ts": {
    cms_admin_schema:
      "replays the contract migration 1187 that deletes the retired capability's receipts",
  },
  "packages/plugin-sdk/src/index.ts": {
    adminSchema: "the manifest refuses the field with its next step (z.never)",
    tableKinds: "the manifest refuses the field with its next step (z.never)",
    visitorProjection: "the manifest refuses the field with its next step (z.never)",
    publicDatabases: "the worker schema refuses the field with its next step (z.never)",
    cms_admin_schema: "the capability enum refuses the name with its next step",
  },
  "packages/plugin-sdk/src/public-run.ts": {
    "form-fields check": "the check union refuses the removed check with its next step",
  },
  "packages/plugin-sdk/src/removed-storage-fields.test.ts": {
    adminSchema: "tests that the manifest refuses it",
    tableKinds: "tests that the manifest refuses it",
    visitorProjection: "tests that the manifest refuses it",
    publicDatabases: "tests that the manifest refuses it",
    cms_admin_schema: "tests that the manifest refuses it",
    "run of": "tests that a run naming it is refused",
    "form-fields check": "tests that the run schema refuses it",
  },
  "packages/admin-core/src/ops/plugins/manifest-changes.ts": {
    adminSchema:
      "a key of the manifest type (refused), labelled so an older approved manifest's diff names it",
    tableKinds:
      "a key of the manifest type (refused), labelled so an older approved manifest's diff names it",
    visitorProjection:
      "a key of the manifest type (refused), labelled so an older approved manifest's diff names it",
  },
  "packages/admin-core/src/ops/plugins/manifest-tables.ts": {
    adminSchema:
      "an uninstall preview reads a stored format-1 manifest's tables, which its schemas still hold",
  },
  "packages/admin-core/src/ops/plugins/manifest-tables.test.ts": {
    adminSchema: "tests the preview of a stored format-1 manifest",
  },
  "packages/admin-core/src/__tests__/external-format-one-refusal.integration.test.ts": {
    adminSchema: "builds the format-1 manifest whose refusal it tests",
  },
  "apps/admin/src/routes/(authed)/settings/plugins/installations/format-one-refusal.integration.test.ts":
    {
      adminSchema: "builds the format-1 manifest whose refusal the page shows",
    },
  "packages/migrations/src/role-audit.ts": {
    publicDatabases: "the role audit's own field: the public databases a login may open",
  },
  "packages/migrations/src/role-audit.test.ts": {
    publicDatabases: "the role audit's own field: the public databases a login may open",
  },
};

const ROOTS = ["apps", "packages", "scripts"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".svelte-kit", "test-results"]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else out.push(path);
  }
  return out;
}

const SCANNED = ROOTS.flatMap((root) => sources(resolve(REPO_ROOT, root)))
  .map((path) => relative(REPO_ROOT, path))
  .filter((path) => /\.(ts|js|mjs|cjs|svelte|json)$/.test(path) && !path.endsWith(".d.ts"))
  .filter((path) => !path.startsWith("packages/migrations/migrations/") && path !== SELF)
  .map((path) => ({ path, text: readFileSync(resolve(REPO_ROOT, path), "utf8") }));

/** Every (file, removed name) the scan finds. */
function hits(): { path: string; name: RemovedName }[] {
  const out: { path: string; name: RemovedName }[] = [];
  for (const { path, text } of SCANNED) {
    for (const [name, re] of Object.entries(REMOVED) as [RemovedName, RegExp][]) {
      if (re.test(text)) out.push({ path, name });
    }
  }
  return out;
}

describe("manifest format 1 stays removed (#1895)", () => {
  it("scans the real sources", () => {
    expect(SCANNED.length).toBeGreaterThan(2000);
    expect(SCANNED.some((s) => s.path === "packages/plugin-sdk/src/index.ts")).toBe(true);
    expect(SCANNED.some((s) => s.path === "packages/mcp-server/power-catalogue.json")).toBe(true);
  });

  it("names a removed thing only where an allowance says why", () => {
    const found = hits()
      .filter(({ path, name }) => ALLOWED[path]?.[name] === undefined)
      .map(({ path, name }) => `${path}: ${name}`)
      .sort();
    expect(found).toEqual([]);
  });

  it("keeps no allowance whose name is gone from its file", () => {
    const present = new Set(hits().map(({ path, name }) => `${path}: ${name}`));
    const stale = Object.entries(ALLOWED)
      .flatMap(([path, names]) => Object.keys(names).map((name) => `${path}: ${name}`))
      .filter((entry) => !present.has(entry))
      .sort();
    expect(stale).toEqual([]);
  });

  it("recognises the names it guards against", () => {
    const named = (text: string) =>
      (Object.entries(REMOVED) as [RemovedName, RegExp][])
        .filter(([, re]) => re.test(text))
        .map(([name]) => name);
    expect(named("adminSchema: { notes: { body: 'text' } }")).toEqual(["adminSchema"]);
    expect(named('requestedCapabilities: ["cms_admin_schema"]')).toEqual(["cms_admin_schema"]);
    expect(named('source: { table: "settings", of: "adminSchema" }')).toEqual([
      "adminSchema",
      "run of",
    ]);
    expect(named('{ check: "form-fields", field: "answers" }')).toEqual(["form-fields check"]);
    expect(named("const t = format2Tables(def) ?? {};")).toEqual(["format switches"]);
    // Format-2 names that only share a prefix are not the removed ones.
    expect(named("adminSchemaMapOf(tables); blockTablesOf(run.block, run.options)")).toEqual([]);
    expect(named("the forms audit's rule form-fields-differ")).toEqual([]);
  });
});
