// SPDX-License-Identifier: MPL-2.0

/**
 * #592 — the static build's side of the content-variants composition
 * point (plugin-host/content-variants.ts): which chrome and which shared
 * content each page ships.
 *
 * One batched resolution for the whole build, before composition. A
 * placement answer replaces the placement's values (layout chrome and
 * page placements) or — layout only — the module itself. Any problem a
 * plugin reports (e.g. no footer in the page's language) stops the build
 * with every problem listed: the editor preview flags the same problems,
 * so nothing here is a surprise, and shipping the source language in
 * their place is exactly the silent fallback CLAUDE.md §2 forbids.
 */

import {
  type BuildPluginServices,
  type ContentVariantPlacement,
  checkContentVariantValues,
  contentVariantProblemMarker,
  type ResolvedContentVariant,
  type ResolvedContentVariants,
} from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import type { ModuleFieldKind } from "@caelo-cms/shared";
import { BuildRefusal } from "./build-refusal.js";
import { type ModuleDefinition, ModuleDefinitions } from "./module-definitions.js";

/** A module as the composer consumes it (layout or page block entry). */
export interface VariantComposeModule {
  moduleId: string;
  slug: string;
  displayName: string;
  html: string;
  css: string;
  js: string;
  fields?: {
    name: string;
    kind?: ModuleFieldKind;
    default?: unknown;
    listType?: string;
    bind?: "local" | "shared" | "source";
  }[];
  contentValues?: Record<string, unknown>;
}

/** One page of the build as the pass needs it. */
export interface VariantPassPage {
  readonly pageId: string;
  readonly slug: string;
  readonly layoutId: string;
  readonly layoutBlocks: ReadonlyMap<string, readonly VariantComposeModule[]>;
  readonly pageBlocks: ReadonlyArray<{
    readonly blockName: string;
    readonly position: number;
    readonly module: VariantComposeModule;
    readonly contentInstanceId: string;
    readonly synced: boolean;
  }>;
}

/** Field defaults as a values object — what a layout module renders. */
function defaultsOf(m: VariantComposeModule): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of m.fields ?? []) if (f.default !== undefined) out[f.name] = f.default;
  return out;
}

/** The module's fields as the point hands them over; a list field with its type and binding. */
function fieldsOf(m: VariantComposeModule): ContentVariantPlacement["fields"] {
  return (m.fields ?? []).map((f) => ({
    name: f.name,
    kind: f.kind ?? "text",
    ...(f.listType !== undefined ? { listType: f.listType } : {}),
    ...(f.bind !== undefined ? { bind: f.bind } : {}),
  }));
}

/** The placement payload for one page — same keys the preview builds. */
export function variantPlacementsOf(page: VariantPassPage): ContentVariantPlacement[] {
  const out: ContentVariantPlacement[] = [];
  for (const [blockName, modules] of page.layoutBlocks) {
    modules.forEach((m, position) => {
      out.push({
        key: `layout:${blockName}:${position}`,
        scope: "layout",
        layoutId: page.layoutId,
        blockName,
        position,
        moduleId: m.moduleId,
        moduleName: m.displayName,
        contentInstanceId: null,
        shared: true,
        fields: fieldsOf(m),
        values: { ...defaultsOf(m), ...(m.contentValues ?? {}) },
      });
    });
  }
  for (const b of page.pageBlocks) {
    out.push({
      key: `page:${b.blockName}:${b.position}`,
      scope: "page",
      layoutId: null,
      blockName: b.blockName,
      position: b.position,
      moduleId: b.module.moduleId,
      moduleName: b.module.displayName,
      contentInstanceId: b.contentInstanceId,
      shared: b.synced,
      fields: fieldsOf(b.module),
      values: { ...defaultsOf(b.module), ...(b.module.contentValues ?? {}) },
    });
  }
  return out;
}

/** The composer's view of each override module's definition, built once per definition. */
const overrideViews = new WeakMap<ModuleDefinition, VariantComposeModule>();

/**
 * An override module as the composer takes it: its fields as stored (a
 * module that swaps in renders its own defaults), built once per definition.
 */
function overrideModuleOf(def: ModuleDefinition): VariantComposeModule {
  const hit = overrideViews.get(def);
  if (hit) return hit;
  const parsed = JSON.parse(def.fieldsJson) as unknown;
  const module: VariantComposeModule = {
    moduleId: def.moduleId,
    slug: def.slug,
    displayName: def.displayName,
    html: def.html,
    css: def.css,
    js: def.js,
    fields: Array.isArray(parsed) ? (parsed as VariantComposeModule["fields"] & object) : [],
  };
  overrideViews.set(def, module);
  return module;
}

/**
 * Resolve the whole build's variants and load every override module.
 * Throws when any plugin reported a problem — the message lists them all
 * with the page each one is on.
 *
 * @param modules the build's module definitions (#1876 S3): an override
 *   module (a translated footer, read for every page of its language) is
 *   read once while it stays the same. A call outside a build reads into
 *   a cache of its own.
 */
export async function resolveBuildContentVariants(
  tx: TransactionRunner,
  plugins: BuildPluginServices,
  pages: ReadonlyArray<VariantPassPage>,
  modules: ModuleDefinitions = new ModuleDefinitions(),
): Promise<{
  resolutions: ResolvedContentVariants;
  overrideModules: ReadonlyMap<string, VariantComposeModule>;
  /** Review of #1972 — each override module's `updated_at` (content-times.ts). */
  overrideTimes: ReadonlyMap<string, number>;
}> {
  const empty = { resolutions: new Map(), overrideModules: new Map(), overrideTimes: new Map() };
  if (pages.length === 0 || !(await plugins.hasContentVariantContributors())) return empty;
  const resolutions = await plugins.resolveContentVariants(
    pages.map((p) => ({ pageId: p.pageId, placements: variantPlacementsOf(p) })),
  );

  const problems: string[] = [];
  const overrideIds = new Set<string>();
  for (const page of pages) {
    for (const [key, res] of resolutions.get(page.pageId) ?? []) {
      for (const problem of res.problems) {
        problems.push(
          `page "${page.slug}" (${key}): ${contentVariantProblemMarker(res.pluginSlug, problem)}`,
        );
      }
      if (res.moduleId !== undefined) overrideIds.add(res.moduleId);
    }
  }
  if (problems.length > 0) {
    throw new BuildRefusal(
      `static-generator: ${problems.length} page placement(s) have no content to ship in their page's variant — ${problems.join("; ")}. ` +
        "The editor preview lists the same problems on the missing-content surface; fix them (e.g. ask the AI to translate the site chrome), then publish again.",
    );
  }

  const overrideModules = new Map<string, VariantComposeModule>();
  const overrideTimes = new Map<string, number>();
  if (overrideIds.size > 0) {
    // #1876 S3 — current versions, the code read only where the cache does not hold it.
    for (const [id, def] of await modules.current(tx, overrideIds)) {
      overrideModules.set(id, overrideModuleOf(def));
      overrideTimes.set(id, def.updatedAt);
    }
    const missing = [...overrideIds].filter((id) => !overrideModules.has(id));
    if (missing.length > 0) {
      throw new BuildRefusal(
        `static-generator: a content variant renders module(s) ${missing.join(", ")}, which no longer exist on the live site. Point the variant at an existing module, then publish again.`,
      );
    }
  }
  return {
    resolutions: checkedResolutions(pages, resolutions, overrideModules),
    overrideModules,
    overrideTimes,
  };
}

/**
 * #1729 (§4.5) — every value a variant hands a placement, checked for the
 * fields of the module that renders it (the swapped one, whose defaults are
 * then what core would render, or the placement's own), as the editor
 * preview checks it. A refused value renders raw and is recorded by the
 * page's render: the Stage ships it, Publish live refuses it (#1604).
 */
function checkedResolutions(
  pages: ReadonlyArray<VariantPassPage>,
  resolutions: ResolvedContentVariants,
  overrideModules: ReadonlyMap<string, VariantComposeModule>,
): ResolvedContentVariants {
  const out = new Map<string, Map<string, ResolvedContentVariant>>();
  for (const page of pages) {
    const perPage = resolutions.get(page.pageId);
    if (!perPage) continue;
    const checked = new Map<string, ResolvedContentVariant>();
    for (const [key, res] of perPage) {
      const own = placementModule(page, key);
      const module = res.moduleId !== undefined ? overrideModules.get(res.moduleId) : own;
      if (res.values === undefined || !module) {
        checked.set(key, res);
        continue;
      }
      const stored =
        res.moduleId !== undefined
          ? defaultsOf(module)
          : { ...defaultsOf(module), ...(module.contentValues ?? {}) };
      checked.set(key, {
        ...res,
        values: checkContentVariantValues({
          pluginSlug: res.pluginSlug,
          key,
          fields: fieldsOf(module),
          stored,
          values: res.values,
          ...(res.media ? { media: res.media } : {}),
        }),
      });
    }
    out.set(page.pageId, checked);
  }
  return out;
}

/** The module a placement key (`layout:<block>:<i>` / `page:<block>:<position>`) names on `page`. */
function placementModule(page: VariantPassPage, key: string): VariantComposeModule | undefined {
  const [scope, blockName, at] = key.split(":");
  const position = Number(at);
  if (scope === "layout") return page.layoutBlocks.get(blockName ?? "")?.[position];
  return page.pageBlocks.find((b) => b.blockName === blockName && b.position === position)?.module;
}

/**
 * Apply one page's resolutions: layout blocks (module swap and/or
 * values) and page placements (values). Returns new structures; the
 * build-wide layout map is shared between pages and must stay intact.
 */
export function applyContentVariants<P extends { block_name: string; position: number }>(
  pageId: string,
  layoutBlocks: ReadonlyMap<string, readonly VariantComposeModule[]>,
  pageRows: readonly P[],
  resolutions: ResolvedContentVariants,
  overrideModules: ReadonlyMap<string, VariantComposeModule>,
): {
  layoutBlocks: { blockName: string; modules: VariantComposeModule[] }[];
  pageValues: Map<P, Record<string, unknown>>;
} {
  const perPage = resolutions.get(pageId);
  const layout = [...layoutBlocks.entries()].map(([blockName, modules]) => ({
    blockName,
    modules: modules.map((m, position) => {
      const res = perPage?.get(`layout:${blockName}:${position}`);
      if (!res) return m;
      const base = res.moduleId !== undefined ? overrideModules.get(res.moduleId) : m;
      if (!base) {
        throw new Error(`content-variants: override module ${res.moduleId} was not loaded`);
      }
      return res.values !== undefined ? { ...base, contentValues: { ...res.values } } : base;
    }),
  }));
  const pageValues = new Map<P, Record<string, unknown>>();
  for (const row of pageRows) {
    const res = perPage?.get(`page:${row.block_name}:${row.position}`);
    if (res?.values !== undefined) pageValues.set(row, { ...res.values });
  }
  return { layoutBlocks: layout, pageValues };
}
