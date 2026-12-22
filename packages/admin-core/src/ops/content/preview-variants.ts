// SPDX-License-Identifier: MPL-2.0

/**
 * #592 — the editor preview's side of the content-variants composition
 * point (plugin-host/content-variants.ts). Builds the same placement
 * payload the static generator builds (keys `layout:<block>:<index>` /
 * `page:<block>:<position>`, values = what core would render), asks the
 * contributing plugins, and hands back what to render instead:
 *
 * - page placements: replacement values (rendered through a synthetic
 *   content instance by the caller);
 * - layout placements: replacement values and/or another module, loaded
 *   here with the caller's branch visibility;
 * - problems, as missing-content markers — the build refuses to ship the
 *   same problems.
 *
 * Three steps (#1212), so the editor preview holds no transaction while the
 * plugins answer: {@link askContentVariants} (plugins, no database),
 * {@link loadVariantModules} (one read of the modules the answers name)
 * and {@link finishContentVariants} (pure).
 */

import {
  checkContentVariantValues,
  contentVariantProblemMarker,
  hasContentVariantContributors,
  type RenderScope,
  type ResolvedContentVariant,
  resolveContentVariants,
} from "@caelo-cms/plugin-host";
import type { ContentVariantPlacement } from "@caelo-cms/plugin-sdk";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";

/** The module row shape the preview loads (layout and page modules). */
export interface VariantModuleRow {
  block_name: string;
  position: number;
  module_id: string;
  slug: string;
  display_name: string;
  html: string;
  css: string;
  js: string;
  fields: unknown;
}

/** What the preview renders instead of the stored content. */
export interface PreviewContentVariants {
  /** `${block}#${position}` → values for page placements. */
  readonly pageValues: ReadonlyMap<string, Record<string, unknown>>;
  /** `layout:<block>:<index>` → module and/or values for layout placements. */
  readonly layout: ReadonlyMap<
    string,
    { module?: VariantModuleRow; values?: Record<string, unknown> }
  >;
  /** Missing-content markers, one per reported problem. */
  readonly markers: readonly string[];
}

interface PlacedField {
  name: string;
  kind: string;
  default?: unknown;
  listType?: string;
  bind?: "local" | "shared" | "source";
}

function fieldList(raw: unknown): PlacedField[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (
        f,
      ): f is {
        name: string;
        kind?: string;
        default?: unknown;
        listType?: unknown;
        bind?: unknown;
      } => {
        return !!f && typeof f === "object" && typeof (f as { name?: unknown }).name === "string";
      },
    )
    .map((f) => ({
      name: f.name,
      kind: f.kind ?? "text",
      default: f.default,
      ...(typeof f.listType === "string" ? { listType: f.listType } : {}),
      ...(f.bind === "local" || f.bind === "shared" || f.bind === "source" ? { bind: f.bind } : {}),
    }));
}

/** A field as the content-variants point hands it over: a list field with its type and binding. */
function pointField(f: PlacedField): ContentVariantPlacement["fields"][number] {
  return {
    name: f.name,
    kind: f.kind,
    ...(f.listType !== undefined ? { listType: f.listType } : {}),
    ...(f.bind !== undefined ? { bind: f.bind } : {}),
  };
}

function defaults(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fieldList(raw)) if (f.default !== undefined) out[f.name] = f.default;
  return out;
}

const NONE: PreviewContentVariants = { pageValues: new Map(), layout: new Map(), markers: [] };

/** What the preview asks the content-variant contributors about. */
export interface ContentVariantsInput {
  pageId: string;
  layoutId: string;
  layoutModRows: readonly VariantModuleRow[];
  modRows: readonly VariantModuleRow[];
  placementBindings: ReadonlyMap<string, { contentInstanceId: string; synced: boolean }>;
  valuesByInstance: ReadonlyMap<string, Record<string, unknown>>;
  chatBranchId: string | null;
  renderScope: RenderScope;
}

/** The contributors' answers, before the modules they name are loaded. */
export interface ContentVariantAnswers {
  /** Page placements' values, checked for their module's fields (#1729, §4.5). */
  readonly pageValues: ReadonlyMap<string, Record<string, unknown>>;
  /** Layout answers as the plugins gave them: checked once their module is known. */
  readonly layoutRaw: ReadonlyMap<
    string,
    {
      moduleId?: string;
      values?: Record<string, unknown>;
      answer: ResolvedContentVariant;
      placement: ContentVariantPlacement;
    }
  >;
  readonly markers: readonly string[];
  /** The modules layout variants render instead of the stored one. */
  readonly moduleIds: readonly string[];
}

const NO_ANSWERS: ContentVariantAnswers = {
  pageValues: new Map(),
  layoutRaw: new Map(),
  markers: [],
  moduleIds: [],
};

/**
 * Resolve this page's content variants. Costs nothing — no payload, no
 * plugin call — when no plugin contributes.
 */
export async function resolvePreviewContentVariants(
  tx: TransactionRunner,
  input: ContentVariantsInput,
): Promise<PreviewContentVariants> {
  const answers = await askContentVariants(input);
  if (answers === NO_ANSWERS) return NONE;
  return finishContentVariants(
    answers,
    await loadVariantModules(tx, answers.moduleIds, input.chatBranchId),
  );
}

/**
 * Ask the contributing plugins (no database access of its own; call it
 * with no transaction held, plugin answers take their own connections).
 */
export async function askContentVariants(
  input: ContentVariantsInput,
): Promise<ContentVariantAnswers> {
  if (!hasContentVariantContributors()) return NO_ANSWERS;

  const placements: ContentVariantPlacement[] = [];
  const indexInBlock = new Map<string, number>();
  for (const r of input.layoutModRows) {
    const index = indexInBlock.get(r.block_name) ?? 0;
    indexInBlock.set(r.block_name, index + 1);
    placements.push({
      key: `layout:${r.block_name}:${index}`,
      scope: "layout",
      layoutId: input.layoutId,
      blockName: r.block_name,
      position: index,
      moduleId: r.module_id,
      moduleName: r.display_name,
      contentInstanceId: null,
      shared: true,
      fields: fieldList(r.fields).map(pointField),
      values: defaults(r.fields),
    });
  }
  const pageKeyOf = new Map<string, string>();
  const placementOf = new Map<string, ContentVariantPlacement>();
  for (const m of input.modRows) {
    const bindingKey = `${m.block_name}#${m.position}`;
    const binding = input.placementBindings.get(bindingKey);
    if (!binding) continue;
    const key = `page:${m.block_name}:${m.position}`;
    pageKeyOf.set(key, bindingKey);
    placements.push({
      key,
      scope: "page",
      layoutId: null,
      blockName: m.block_name,
      position: m.position,
      moduleId: m.module_id,
      moduleName: m.display_name,
      contentInstanceId: binding.contentInstanceId,
      shared: binding.synced,
      fields: fieldList(m.fields).map(pointField),
      values: {
        ...defaults(m.fields),
        ...(input.valuesByInstance.get(binding.contentInstanceId) ?? {}),
      },
    });
  }

  for (const p of placements) placementOf.set(p.key, p);
  const resolved = (
    await resolveContentVariants([{ pageId: input.pageId, placements }], input.renderScope)
  ).get(input.pageId);
  if (!resolved) return NO_ANSWERS;

  const markers: string[] = [];
  const pageValues = new Map<string, Record<string, unknown>>();
  const layoutRaw = new Map<
    string,
    {
      moduleId?: string;
      values?: Record<string, unknown>;
      answer: ResolvedContentVariant;
      placement: ContentVariantPlacement;
    }
  >();
  for (const [key, res] of resolved) {
    for (const p of res.problems) markers.push(contentVariantProblemMarker(res.pluginSlug, p));
    const placement = placementOf.get(key) as ContentVariantPlacement;
    if (key.startsWith("page:")) {
      const bindingKey = pageKeyOf.get(key);
      if (bindingKey && res.values !== undefined) {
        pageValues.set(
          bindingKey,
          checkContentVariantValues({
            pluginSlug: res.pluginSlug,
            key,
            fields: placement.fields,
            stored: placement.values,
            values: res.values,
            ...(res.media ? { media: res.media } : {}),
          }),
        );
      }
    } else {
      layoutRaw.set(key, {
        ...(res.moduleId !== undefined ? { moduleId: res.moduleId } : {}),
        ...(res.values !== undefined ? { values: { ...res.values } } : {}),
        answer: res,
        placement,
      });
    }
  }

  const moduleIds = [
    ...new Set([...layoutRaw.values()].flatMap((v) => (v.moduleId ? [v.moduleId] : []))),
  ];
  return { pageValues, layoutRaw, markers, moduleIds };
}

/** The modules `moduleIds` names, in the caller's branch view (one query, none when empty). */
export async function loadVariantModules(
  tx: TransactionRunner,
  moduleIds: readonly string[],
  chatBranchId: string | null,
): Promise<ReadonlyMap<string, VariantModuleRow>> {
  const modulesById = new Map<string, VariantModuleRow>();
  if (moduleIds.length === 0) return modulesById;
  const branchScope = chatBranchId
    ? sql`AND (chat_branch_id IS NULL OR chat_branch_id = ${chatBranchId}::uuid)`
    : sql`AND chat_branch_id IS NULL`;
  const rows = (await tx.execute(sql`
    SELECT id::text AS module_id, slug, display_name, html, css, js, fields
    FROM modules
    WHERE id = ANY(${uuidArray(moduleIds)}) AND deleted_at IS NULL ${branchScope}
  `)) as unknown as Omit<VariantModuleRow, "block_name" | "position">[];
  for (const r of rows) modulesById.set(r.module_id, { ...r, block_name: "", position: 0 });
  return modulesById;
}

/** Turn the answers and their loaded modules into what the preview renders (pure). */
export function finishContentVariants(
  answers: ContentVariantAnswers,
  modulesById: ReadonlyMap<string, VariantModuleRow>,
): PreviewContentVariants {
  const markers = [...answers.markers];
  const layout = new Map<string, { module?: VariantModuleRow; values?: Record<string, unknown> }>();
  for (const [key, v] of answers.layoutRaw) {
    const module = v.moduleId !== undefined ? modulesById.get(v.moduleId) : undefined;
    if (v.moduleId !== undefined && !module) {
      // The variant names a module this chat cannot see (deleted, or on
      // another chat's branch): say so instead of rendering the source.
      markers.push(
        contentVariantProblemMarker(
          "core",
          `${key} renders module ${v.moduleId}, which does not exist (deleted or on another chat's branch) — point the variant at an existing module`,
        ),
      );
      continue;
    }
    // #1729 (§4.5) — checked for the module that renders them: the swapped
    // one (its own defaults are what core would render) or the placement's.
    const values =
      v.values === undefined
        ? undefined
        : checkContentVariantValues({
            pluginSlug: v.answer.pluginSlug,
            key,
            fields: module ? fieldList(module.fields) : v.placement.fields,
            stored: module ? defaults(module.fields) : v.placement.values,
            values: v.values,
            ...(v.answer.media ? { media: v.answer.media } : {}),
          });
    layout.set(key, {
      ...(module ? { module } : {}),
      ...(values !== undefined ? { values } : {}),
    });
  }
  return { pageValues: answers.pageValues, layout, markers };
}
