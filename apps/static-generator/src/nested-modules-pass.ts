// SPDX-License-Identifier: MPL-2.0

/**
 * Nested modules in the static build: the modules a page reaches only
 * through a `module` / `module-list` field (a card inside a card grid,
 * a plan inside a pricing table). They have no `page_modules` row, so
 * the per-page placement query never sees them; this pass batch-loads
 * them for the composer's recursive renderer (the one the editor
 * preview uses — `nested-module-render.ts` in shared), and afterwards
 * refuses any page that still carries a render failure marker.
 *
 * Main-line rows only, the same rule as every other generator read: a
 * nested instance a chat created but has not staged yet is absent here,
 * which renders as `content-instance-missing` and fails the build loudly
 * (CLAUDE.md §2) instead of shipping the parent without it.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  type ComposeModuleFailure,
  collectNestedRefs,
  isCaeloFaultMarker,
  isLinkFailureMarker,
  type MarkupLeftOpen,
  type NestedContentInstanceResource,
  type NestedModuleResource,
  type NestedRefValue,
  type NestedRenderResolver,
  OPEN_MARKUP_RULE,
  PLUGIN_VALUE_REFUSED,
  type ReadKey,
  readKey,
  type TemplateField,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { ContentTimes } from "./content-times.js";
import {
  type ModuleDefinition,
  type ModuleDefinitions,
  nestedResourceOf,
} from "./module-definitions.js";

/**
 * The renderer stops at depth 8, so 8 rounds of reference-following is
 * enough to load everything it can reach.
 */
const MAX_LOAD_ROUNDS = 8;

/** A module as the composer receives it — what the pass reads refs from. */
interface ComposeModuleValues {
  readonly fields?: readonly (Omit<TemplateField, "kind"> & { readonly kind?: string })[];
  readonly contentValues?: Readonly<Record<string, unknown>>;
}

/**
 * The values a placed module renders with: its content values over its
 * field defaults (a layout module has only defaults; a list default can
 * hold nested refs too).
 */
function effectiveValues(m: ComposeModuleValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of m.fields ?? []) if (f.default !== undefined) out[f.name] = f.default;
  return { ...out, ...(m.contentValues ?? {}) };
}

/**
 * Batch-load every module and content instance reachable through nested
 * refs from `placed` (the composer-ready modules of every page in the
 * build, after content variants), following refs transitively.
 *
 * @param definitions the build's module definitions (#1876 S3): a nested
 *   module's code is read once while it stays the same, not once per batch.
 * @param listRefs modules embedded in shared list entries
 *   (`collectListModuleRefs`), which no placement's values carry.
 * @returns a resolver for `ComposeInput.nestedModules`. Refs that point
 *   at deleted or chat-only rows stay unresolved; the renderer reports
 *   them as `module-missing` / `content-instance-missing`.
 */
export async function loadNestedModules(
  tx: TransactionRunner,
  definitions: ModuleDefinitions,
  placed: Iterable<ComposeModuleValues>,
  listRefs: readonly NestedRefValue[] = [],
): Promise<LoadedNestedModules> {
  const modules = new Map<string, NestedModuleResource>();
  const definitionsRead = new Map<string, ModuleDefinition>();
  const modulesAsked = new Set<string>();
  const instances = new Map<string, NestedContentInstanceResource>();
  const times = new Map<ReadKey, number>();
  const tried = new Set<string>();
  let pendingModules = new Set<string>();
  let pendingInstances = new Set<string>();
  const enqueue = (values: Record<string, unknown>): void => {
    for (const ref of collectNestedRefs(values)) {
      if (!tried.has(`m:${ref.moduleId}`)) pendingModules.add(ref.moduleId);
      if (!tried.has(`ci:${ref.contentInstanceId}`)) pendingInstances.add(ref.contentInstanceId);
    }
  };
  for (const m of placed) enqueue(effectiveValues(m));
  enqueue({ listRefs });

  for (let round = 0; round < MAX_LOAD_ROUNDS; round += 1) {
    if (pendingModules.size === 0 && pendingInstances.size === 0) break;
    const moduleIds = [...pendingModules].filter(isUuid);
    const instanceIds = [...pendingInstances].filter(isUuid);
    for (const id of pendingModules) tried.add(`m:${id}`);
    for (const id of pendingInstances) tried.add(`ci:${id}`);
    pendingModules = new Set();
    pendingInstances = new Set();

    if (moduleIds.length > 0) {
      // #1876 S3 — the build's definitions at the modules' current
      // versions: the code is read only where the cache does not hold it.
      for (const id of moduleIds) modulesAsked.add(id);
      for (const [id, def] of await definitions.current(tx, moduleIds)) {
        modules.set(id, nestedResourceOf(def));
        definitionsRead.set(id, def);
        times.set(readKey.module(id), def.updatedAt);
      }
    }
    if (instanceIds.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT id::text AS id, module_id::text AS module_id, "values"::text AS values, updated_at
        FROM content_instances
        WHERE id = ANY(${uuidArray(instanceIds)})
          AND deleted_at IS NULL
          AND chat_branch_id IS NULL
      `)) as unknown as {
        id: string;
        module_id: string;
        values: string | null;
        updated_at: string | Date;
      }[];
      for (const r of rows) {
        times.set(readKey.instance(r.id), new Date(r.updated_at).getTime());
        const parsed = r.values === null ? null : (JSON.parse(r.values) as unknown);
        const values =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        instances.set(r.id, { id: r.id, moduleId: r.module_id, values, deletedAt: null });
        enqueue(values);
      }
    }
  }

  return {
    getModule: (id) => modules.get(id) ?? null,
    getContentInstance: (id) => instances.get(id) ?? null,
    modules: [...modules.values()],
    contentInstanceIds: [...instances.keys()],
    contentTimes: times,
    read: { definitions: definitionsRead, modulesAsked },
  };
}

/**
 * Epic #1872 (the Stage pipeline) — a batch's nested modules over rows
 * already read: a shard builds them from its chunk's instances and its
 * bundle's module definitions. `modules` lists the definitions the batch's
 * refs name, as {@link loadNestedModules} would have loaded them.
 */
export function nestedModulesOf(
  modules: ReadonlyMap<string, NestedModuleResource>,
  instances: ReadonlyMap<string, NestedContentInstanceResource>,
  contentTimes: ContentTimes,
): LoadedNestedModules {
  return {
    getModule: (id) => modules.get(id) ?? null,
    getContentInstance: (id) => instances.get(id) ?? null,
    modules: [...modules.values()],
    contentInstanceIds: [...instances.keys()],
    contentTimes,
  };
}

/**
 * A batch's nested modules: the resolver, plus what it loaded — the
 * batch's `list-resolve` scope reads which of them show lists (#1307).
 */
export interface LoadedNestedModules extends NestedRenderResolver {
  readonly modules: readonly NestedModuleResource[];
  readonly contentInstanceIds: readonly string[];
  /** Review of #1972 — the nested modules' and instances' dates (content-times.ts). */
  readonly contentTimes: ContentTimes;
  /**
   * Epic #1872 (the Stage pipeline) — what {@link loadNestedModules} read:
   * each nested module's definition at its version, and every module id the
   * refs named (one without a definition is gone). The coordinator writes a
   * chunk from them; absent on a resolver built over rows already read.
   */
  readonly read?: {
    readonly definitions: ReadonlyMap<string, ModuleDefinition>;
    readonly modulesAsked: ReadonlySet<string>;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A ref whose id is not a UUID can match no row; querying with it would
 * make Postgres reject the whole batch. Skipping it leaves the ref
 * unresolved, which the renderer reports as missing.
 */
function isUuid(id: string): boolean {
  return UUID_RE.test(id);
}

/**
 * Failure markers that leave the author's raw `{{…}}` text in place
 * instead of a `caelo:` comment. Visible on the page rather than silent,
 * and a placeholder can be legitimate copy (documentation showing the
 * template syntax), so they are reported by the editor's missing-content
 * surface and do not stop a deploy. `plugin-list-unavailable` is refused
 * separately, with plugin-specific guidance (assertNoPluginMarkers). A
 * dotted path into a field that exists (`field-path-unknown:`,
 * `field-value-empty:`, #1433) is no copy and stays a failure, and so is a
 * page property no page type declares (`page-prop-unknown:`, #1561) and a
 * `{{page.*}}` key or path the page cannot answer (`page-key-unknown:`,
 * `page-path-unknown:`, #1717).
 */
const LOUD_RAW_MARKERS = [
  "field-not-declared:",
  "theme-asset-unbound:",
  "plugin-list-unavailable:",
];

/**
 * A `caelo:` marker comment in finished HTML: the engine's
 * `caelo:missing reason=…` and the nested escape hatch
 * `caelo:module(-list) <name> needs recursive renderer`.
 */
const MARKER_COMMENT_RE = /<!--\s*caelo:(?:missing|module|module-list)\b[^>]*-->/g;

/** #1818 — whether a failure marker is a plugin value refused because part of the page ends outside content. */
function refusedForOpenMarkup(reason: string): boolean {
  return reason.startsWith(`${PLUGIN_VALUE_REFUSED}:`) && reason.endsWith(`:${OPEN_MARKUP_RULE}`);
}

/** #1818 — the open parts in a failure's line: `module "x" (nested in "y")`, `the template`. */
function openPartsText(parts: readonly MarkupLeftOpen[]): string {
  return parts
    .map((p) =>
      p.part === "template"
        ? "the page's template"
        : `${p.part === "placeholder" ? "the placeholder of module" : "module"} "${p.moduleSlug}"${p.nestedIn !== null ? ` (nested in "${p.nestedIn}")` : ""}`,
    )
    .join(", ");
}

/** How many failures the error lists before summarising the rest. */
const MAX_LISTED = 25;

/** One composed page as the render-failure gate inspects it. */
export interface RenderedPageForGate {
  readonly pageId: string;
  readonly pageSlug: string;
  readonly pageTitle: string;
  readonly pagePath: string;
  readonly html: string;
  readonly moduleFailures: readonly ComposeModuleFailure[];
  /**
   * Link failure markers of the layout's own HTML (the page frame, not a
   * module) — a reference there that could not resolve (#724).
   */
  readonly layoutLinkMarkers?: readonly string[];
  /**
   * #1818 — the parts of the page that do not end in plain content
   * (`ComposeOutput.markupLeftOpen`): each plugin value the page refused
   * for them names them.
   */
  readonly markupLeftOpen?: readonly MarkupLeftOpen[];
}

/**
 * One render failure: the page, the place, the marker and, for a link, the
 * page it points at. Structure, so the admin writes the operator's text from
 * titles and paths (#1240); `line` is the failure with its technical names,
 * for the AI and the log.
 */
export interface RenderFailure {
  readonly pageId: string;
  readonly pageTitle: string;
  readonly pagePath: string;
  /** The block it renders in; null for the layout's own HTML. */
  readonly blockName: string | null;
  readonly moduleSlug: string | null;
  readonly field: string | null;
  readonly reason: string;
  readonly target: {
    readonly pageId: string;
    readonly title: string;
    readonly path: string;
  } | null;
  /**
   * #1818 — for a plugin value refused because part of the page ends
   * outside plain content (`context-open-markup`): those parts, so the
   * repair names the module to rewrite. Absent for every other failure.
   */
  readonly markupLeftOpen?: readonly MarkupLeftOpen[];
  readonly line: string;
}

/** Looks up a link failure's target page. */
export type RenderTargetLookup = (pageId: string) => RenderFailure["target"];

const TARGET_PAGE_RE = /^link-[a-z-]+:page\/([0-9a-f-]{36})/;

/** The stopped build; {@link RenderFailureError.failures} says what stopped it. */
export class RenderFailureError extends Error {
  constructor(
    message: string,
    readonly failures: readonly RenderFailure[],
  ) {
    super(message);
    this.name = "RenderFailureError";
  }
}

/**
 * The render failures of one composed page: a module or nested module
 * whose content could not be rendered (malformed list item, missing or
 * deleted nested module, depth limit, cycle, …), a layout reference that
 * did not resolve, or any `caelo:` marker comment in the HTML. #1271 —
 * taken per page as it is composed, so the gate holds the failures, not
 * the pages.
 */
export function renderFailuresOf(
  page: RenderedPageForGate,
  targetOf: RenderTargetLookup = () => null,
): RenderFailure[] {
  const lines: RenderFailure[] = [];
  let structured = 0;
  const failure = (
    place: Pick<RenderFailure, "blockName" | "moduleSlug" | "field">,
    reason: string,
    line: string,
  ): RenderFailure => {
    const targetId = isLinkFailureMarker(reason) ? TARGET_PAGE_RE.exec(reason)?.[1] : undefined;
    return {
      pageId: page.pageId,
      pageTitle: page.pageTitle,
      pagePath: page.pagePath,
      ...place,
      reason,
      target: targetId === undefined ? null : targetOf(targetId),
      line,
    };
  };
  const leftOpen = page.markupLeftOpen ?? [];
  for (const f of page.moduleFailures) {
    if (LOUD_RAW_MARKERS.some((p) => f.reason.startsWith(p))) continue;
    structured += 1;
    const field = f.field.length > 0 ? ` field "${f.field}"` : "";
    const line = `page "${page.pageSlug}" module "${f.moduleSlug}" (block ${f.blockName})${field}: ${f.reason}`;
    const open = leftOpen.length > 0 && refusedForOpenMarkup(f.reason);
    const base = failure(
      {
        blockName: f.blockName,
        moduleSlug: f.moduleSlug,
        field: f.field.length > 0 ? f.field : null,
      },
      f.reason,
      open ? `${line} (${openPartsText(leftOpen)} does not end in plain HTML content)` : line,
    );
    lines.push(open ? { ...base, markupLeftOpen: leftOpen } : base);
  }
  for (const marker of page.layoutLinkMarkers ?? []) {
    structured += 1;
    lines.push(
      failure(
        { blockName: null, moduleSlug: null, field: null },
        marker,
        `page "${page.pageSlug}" layout HTML: ${marker}`,
      ),
    );
  }
  // Backstop for markers that did not come through the structured
  // channel (e.g. a marker comment stored inside module HTML).
  if (structured === 0) {
    for (const m of page.html.matchAll(MARKER_COMMENT_RE)) {
      lines.push(
        failure(
          { blockName: null, moduleSlug: null, field: null },
          m[0],
          `page "${page.pageSlug}": ${m[0]}`,
        ),
      );
    }
  }
  return lines;
}

/**
 * How many content failures a staging build reports with its result
 * (#1604). The run records them, the audit names them per page; the count
 * says how many more there are. Bounded so a header broken on every page of
 * a large site stays one small report.
 */
export const REPORTED_RENDER_FAILURES = 200;

/** What a staging build reports of the content it could not render (#1604). */
export interface StagedRenderFailures {
  /** The first {@link REPORTED_RENDER_FAILURES} failures, in build order. */
  readonly failures: readonly RenderFailure[];
  /** How many there were in all. */
  readonly total: number;
}

/**
 * #1604 — a staging build does not stop on the site's content: its pages
 * ship with the broken spot as the editor preview shows it, and the build
 * reports the failures, which Publish live refuses. A failure no content
 * edit can repair (a render without its context, a Caelo bug) still stops
 * the build, with every failure named.
 *
 * Exported for tests.
 */
export function stagedRenderFailures(lines: readonly RenderFailure[]): StagedRenderFailures {
  if (lines.some((l) => isCaeloFaultMarker(l.reason))) assertNoRenderFailures(lines);
  return { failures: lines.slice(0, REPORTED_RENDER_FAILURES), total: lines.length };
}

/**
 * Throw when any page would ship a render failure ({@link renderFailuresOf}
 * of every page). Before this gate those pages deployed with the section
 * silently empty — the HTML comment is invisible to visitors and to the
 * operator (CLAUDE.md §2). A full staging build reports them instead
 * ({@link stagedRenderFailures}, #1604); every other build stops here.
 *
 * Exported for tests.
 */
export function assertNoRenderFailures(lines: readonly RenderFailure[]): void {
  if (lines.length === 0) return;
  const listed = lines
    .slice(0, MAX_LISTED)
    .map((l) => l.line)
    .join("; ");
  const more = lines.length > MAX_LISTED ? `; …and ${lines.length - MAX_LISTED} more` : "";
  throw new RenderFailureError(
    `static-generator: ${lines.length} render failure(s) would ship as missing content — ${listed}${more}. ` +
      "Each names the page, the module and the field whose content could not be rendered. " +
      "Next step: open the page in the editor (the preview flags the same spots), then repair the field — " +
      "AI: get_content_instance on the module's content, then set_content_instance_values_many with a valid " +
      "{ moduleId, contentInstanceId } reference or without the broken item — and build again (a Stage reports these instead of stopping, and Publish live refuses it until they are repaired). " +
      "A `field-path-unknown:<path>` is a placeholder its field cannot answer: a `link` field has {{f}}, {{f.href}}, {{f.target}} and {{f.title}}, " +
      "so fix the module HTML with update_modules_many (a link's label is a text field of its own). " +
      "A `field-value-empty:<path>` is a link field with no value: set it, or wrap the markup in {{#f}}…{{/f}}. " +
      "A `page-prop-unknown:<name>` is a {{page.props.<name>}} (or {{props.<name>}} in a list of pages) no page type of the site declares (list_page_types shows each type's properties): " +
      "correct the name in the module HTML (update_modules_many) or declare the property on a page type (upsert_page_types_many). " +
      "A `page-key-unknown:<key>` is a {{page.<key>}} the page has no key for, a `page-path-unknown:<path>:<type>` a path below {{page.<path>}} its value (a <type>) cannot answer: " +
      "correct the module HTML with update_modules_many. " +
      "A `link-target-missing:page/<id>` (or `media/<id>`) is a link to a page (image) that was deleted: " +
      "set the link to an existing page's path from list_pages (or an existing image from find_media) or remove it; " +
      "a `link-ref-malformed:<text>` is a link written in a form no page or file matches — fix it the same way. " +
      "A `link-variant-missing:page/<id>:<variant>` is a link to a page with no version in this page's variant " +
      "(its language): give that page a version in it, or point the link at a page that has one. " +
      "A `nested-module-withheld:<moduleId>/<plugin>/<reason>` is a module the plugin withholds until visitors consent, placed inside another module's field, where it cannot wait for consent: " +
      "place it on the page directly (add_module) and remove it from that field (set_content_instance_values_many).",
    lines,
  );
}
