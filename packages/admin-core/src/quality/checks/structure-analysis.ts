// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #820 — the pure analysis behind the core `structure` check: read
 * the staged pages, attribute every element to the module template that
 * rendered it or to the free markup a field value injected, and collect
 * the patterns and class usage the rules judge (structure.ts).
 *
 * The staged HTML is the truth (it is what Publish live ships); the module
 * templates only say which parts of a module's output are the template's
 * own and which came in through a field value. Every module root carries
 * `data-caelo-module-id` (module-id-tag.ts tagModuleId) — page placements
 * via the composer, sub-modules in `module` / `module-list` fields via the
 * nested renderer (#1027) — so the walk needs no other mapping: each root,
 * nested ones included, is checked against its own template, and a parent
 * skips its nested roots.
 *
 * Link groups (epic #1107): per module root, the links it carries as its
 * own data — entries of its LOCAL lists (`data-caelo-list-item`
 * `instance/…` / `local/…`) and links hand-written in free markup. Links
 * of a SHARED list's entries (`<listId>/<itemId>`) are excluded: two
 * modules showing one shared list is the goal, not a copy. Links of
 * generated entries (queries, system sources) carry no stamp and sit in
 * the template's own markup, so they never count either.
 *
 * Listing links (#1256, structure-listing-links.ts): per OUTERMOST module
 * root, every internal link the page keeps by hand — the link groups'
 * links plus those of nested card modules and template-owned scalar
 * fields (`card1_href`) — resolved to site paths. A separate collection,
 * so `duplicate-navigation` keeps its meaning.
 *
 * #1885 — in two steps: `analysisPageFacts` takes what the rules need of
 * one page (JSON, kept by the page's bytes and the templates it noted),
 * and `foldStructure` folds every page's facts into the analysis. The fold
 * reads facts only, so kept facts and facts taken now give one analysis.
 */

import { createHash } from "node:crypto";
import {
  freeRegions,
  type MarkupNode,
  moduleRoots,
  outermostPatterns,
  parseMarkup,
  patternLabel,
  repeatedSiblingPatterns,
  type SubtreeShape,
  shapeTree,
  stripMustache,
} from "@caelo-cms/shared";
import type { StagedPage } from "./check.js";
import {
  type ListingLinkGroup,
  type ListingModule,
  type ListingTemplate,
  type ListingTemplates,
  listingLinkGroups,
  listingTemplateOf,
  listingTemplates,
} from "./structure-listing-links.js";
import { type ListRender, repeatedListRenders } from "./structure-weight-analysis.js";

/** A module as the structure check needs it. */
export interface StructureModule {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  /** The template body, Mustache tags included. */
  readonly html: string;
  /** The module's script (#1198: whose markup it drives, whether it builds content). */
  readonly js: string;
  /** The module's stylesheet (#1371: unused and duplicated rules). */
  readonly css: string;
  /** What the module is for (#1371: `chrome` modules are the frame every page carries). */
  readonly kind: "chrome" | "hero" | "content" | "cta" | "utility";
  /**
   * Modules its field defaults embed (`{moduleId, …}` in a `module` /
   * `module-list` default, at any depth) — #1371: a frame module's
   * sub-modules are frame too.
   */
  readonly defaultModuleIds: readonly string[];
  /**
   * Names of its `list` and `module-list` fields (#1256): a section over
   * one of them renders entries, any other section is a condition.
   */
  readonly listFields: readonly string[];
  /** The `module-list` fields among `listFields` (#1256): their entries are stored modules. */
  readonly moduleListFields: readonly string[];
  /** Names of all its declared fields (#1256): a section over none of them is generated. */
  readonly fieldNames: readonly string[];
  /**
   * Per `list` field, the keys its entries carry (#1256): the node fields
   * and children loop names of the field's list type. Inside an entry of
   * that field they resolve before anything else.
   */
  readonly entryKeys: Readonly<Record<string, readonly string[]>>;
}

/** A list type's definition as the entry keys need it. */
export interface ListTypeNodes {
  readonly nodes: Readonly<
    Record<
      string,
      {
        readonly fields: readonly {
          readonly name: string;
          readonly type?: string;
          readonly options?: readonly string[];
        }[];
        readonly children?: { readonly name: string };
      }
    >
  >;
}

/**
 * The keys the entries of a list type carry: node field names, the
 * `<select>_<option>` flags of select fields, and children loop names.
 */
export function entryKeysOfListType(definition: ListTypeNodes): string[] {
  return Object.values(definition.nodes).flatMap((n) => [
    ...n.fields.flatMap((f) => [
      f.name,
      ...(f.type === "select" ? (f.options ?? []).map((o) => `${f.name}_${o}`) : []),
    ]),
    ...(n.children ? [n.children.name] : []),
  ]);
}

/** The `kind`s of fields whose sections render entries (#1256). */
const LIST_KINDS = new Set(["list", "module-list"]);

/**
 * What a module's declared fields say of its template: which sections
 * render entries, and the keys those entries carry. One function for the
 * audit's read of the modules (structure-sources.ts) and for the Stage
 * pipeline's shard (stage-facts/consumer.ts), which has the stored
 * definition: both name a module's fields alike.
 *
 * @param entryKeysOf - list type slug → {@link entryKeysOfListType}.
 */
export function moduleFieldNames(
  fields: readonly { readonly name: string; readonly kind: string; readonly listType?: string }[],
  entryKeysOf: ReadonlyMap<string, readonly string[]>,
): Pick<StructureModule, "listFields" | "moduleListFields" | "fieldNames" | "entryKeys"> {
  return {
    listFields: fields.filter((f) => LIST_KINDS.has(f.kind)).map((f) => f.name),
    moduleListFields: fields.filter((f) => f.kind === "module-list").map((f) => f.name),
    fieldNames: fields.map((f) => f.name),
    entryKeys: Object.fromEntries(
      fields.flatMap((f) =>
        f.kind === "list" && f.listType ? [[f.name, entryKeysOf.get(f.listType) ?? []]] : [],
      ),
    ),
  };
}

/** A pattern found in free markup on one page. */
export interface PatternOccurrence {
  readonly pageId: string;
  readonly path: string;
  /** The module whose field value carried it. */
  readonly hostModuleId: string;
  readonly label: string;
  readonly shape: SubtreeShape;
}

/** A pattern written out side by side in one module's free markup (#1068). */
export interface SiblingRepeat {
  readonly pageId: string;
  readonly path: string;
  /** The module whose field value carried the copies. */
  readonly hostModuleId: string;
  readonly label: string;
  /** Copies side by side. */
  readonly count: number;
}

/** The links one module root carries as its own data on one page (epic #1107). */
export interface LinkGroup {
  readonly pageId: string;
  readonly path: string;
  readonly moduleId: string;
  /** Distinct hrefs as rendered, sorted. */
  readonly hrefs: readonly string[];
}

/** Fewer links than this are no navigation worth sharing (a CTA pair, a logo link). */
export const MIN_LINK_GROUP = 3;

/** Where a CSS class is used across the staged pages. */
export interface ClassUse {
  /** Modules whose TEMPLATE renders it. */
  readonly modules: Set<string>;
  /** Modules whose free markup (field values) carries it. */
  readonly freeIn: Set<string>;
  /** Used by the layout's own chrome, outside every module. */
  chrome: boolean;
}

export interface StructureAnalysis {
  readonly occurrences: readonly PatternOccurrence[];
  readonly siblingRepeats: readonly SiblingRepeat[];
  readonly linkGroups: readonly LinkGroup[];
  /** Hand-kept internal links per outermost module root (#1256). */
  readonly listingGroups: readonly ListingLinkGroup[];
  readonly classUse: ReadonlyMap<string, ClassUse>;
  /** Module id → the pages it is rendered on. */
  readonly placements: ReadonlyMap<string, ReadonlySet<string>>;
  /** Module id → its template's root shape (patterns only matter). */
  readonly templateShapes: ReadonlyMap<string, SubtreeShape>;
  /** Module id → the modules rendered inside its roots, at any depth (#1198). */
  readonly nested: ReadonlyMap<string, ReadonlySet<string>>;
  /** Lists rendered twice or more on one page (#1371). */
  readonly listRenders: readonly ListRender[];
}

/**
 * What a page's facts read of a module (the rest of {@link StructureModule}
 * is the rules', which judge facts): its template and its declared field
 * names. {@link moduleDigest} is the digest of exactly these.
 */
export type FactsModule = ListingModule;

interface ParsedModule {
  readonly module: FactsModule;
  readonly template: MarkupNode[];
}

/**
 * The module templates a page's facts ask for, each by its module's id.
 * An audit that reads pages parses every module's once
 * ({@link prepareStructure}); the Stage pipeline's shard parses a module
 * when a page first renders it ({@link prepareFactsModule}).
 */
export interface FactsStructure {
  readonly parsed: Pick<ReadonlyMap<string, ParsedModule>, "get">;
  readonly listing: ListingTemplates;
}

/** One module as a page's facts read it: parsed once, with the digest of what was read. */
export interface PreparedFactsModule {
  readonly parsed: ParsedModule;
  readonly listing: ListingTemplate | undefined;
  /** {@link moduleDigest}: kept facts that noted another are taken again. */
  readonly digest: string;
}

/** Parse one module's template for the facts of the pages that render it. */
export function prepareFactsModule(m: FactsModule): PreparedFactsModule {
  return {
    parsed: { module: m, template: parseMarkup(stripMustache(m.html)) },
    listing: listingTemplateOf(m),
    digest: moduleDigest(m),
  };
}

/**
 * #1885 — a pattern's shape as facts carry it: the edge set as a list (a
 * set does not survive JSON).
 */
export interface ShapeFacts {
  readonly signature: string;
  readonly nodeCount: number;
  readonly depth: number;
  readonly hasClass: boolean;
  readonly edges: readonly string[];
}

/** #1885 — what the check takes of one module root on a page. */
export interface RootFacts {
  readonly moduleId: string;
  /** Module ids of the roots inside it, at any depth. */
  readonly nested: readonly string[];
  /**
   * What its template says of it; absent when no module has this id (its
   * template is unknown, so nothing of it is free markup).
   */
  readonly known?: {
    /** Classes its template renders, and classes its free markup carries. */
    readonly templateClasses: readonly string[];
    readonly freeClasses: readonly string[];
    /** The outermost patterns of its free markup. */
    readonly patterns: readonly { readonly label: string; readonly shape: ShapeFacts }[];
    /** The links it carries as its own data, when they are a group ({@link MIN_LINK_GROUP}). */
    readonly hrefs: readonly string[];
    /** Patterns written out side by side in its free markup. */
    readonly siblingRepeats: readonly { readonly label: string; readonly count: number }[];
  };
}

/** #1885 — what the analysis takes of one page (structure.ts adds weight and JS). */
export interface AnalysisPageFacts {
  /** Classes of the layout's own markup, outside every module root. */
  readonly chromeClasses: readonly string[];
  /** Every module root, nested ones included, in document order. */
  readonly roots: readonly RootFacts[];
  /** Hand-kept internal links per outermost module root (#1256). */
  readonly listing: readonly { readonly moduleId: string; readonly targets: readonly string[] }[];
  /** Lists rendered twice or more (#1371). */
  readonly listRenders: readonly {
    readonly list: string;
    readonly renders: number;
    readonly byModule: readonly [string, number][];
    readonly inOneRoot: readonly [string, number][];
  }[];
}

/** The module templates of one audit, parsed once. */
export interface PreparedStructure {
  readonly parsed: ReadonlyMap<string, ParsedModule>;
  /** Module id → its template's root shape (patterns only matter). */
  readonly templateShapes: ReadonlyMap<string, SubtreeShape>;
  readonly listing: ReturnType<typeof listingTemplates>;
  /** Module id → the digest of what a page's facts read of it. */
  readonly digests: ReadonlyMap<string, string>;
}

/**
 * The digest of what a page's facts read of a module: its template and the
 * field names the listing rule's walk reads (#1885). A page's kept facts
 * noted it; another digest takes the page's facts again.
 */
function moduleDigest(m: FactsModule): string {
  return createHash("sha256")
    .update(JSON.stringify([m.html, m.listFields, m.moduleListFields, m.fieldNames, m.entryKeys]))
    .digest("base64url");
}

/** Parse every module template once for an audit. */
export function prepareStructure(modules: readonly StructureModule[]): PreparedStructure {
  const parsed = new Map<string, ParsedModule>();
  const templateShapes = new Map<string, SubtreeShape>();
  const digests = new Map<string, string>();
  for (const m of modules) {
    const template = parseMarkup(stripMustache(m.html));
    parsed.set(m.id, { module: m, template });
    digests.set(m.id, moduleDigest(m));
    const root = template[0];
    const shape = root ? shapeTree(root).get(root) : undefined;
    if (shape) templateShapes.set(m.id, shape);
  }
  return { parsed, templateShapes, listing: listingTemplates(modules), digests };
}

/**
 * The analysis' facts of one staged page: a function of its HTML, its URL
 * path (the listing links resolve against it) and the templates of the
 * modules rendered on it, each of which it passes to `note`.
 */
export function analysisPageFacts(
  page: StagedPage,
  roots: readonly MarkupNode[],
  prepared: FactsStructure,
  note: (moduleId: string) => void,
): AnalysisPageFacts {
  const chromeClasses = new Set<string>();
  markChrome(roots, (cls) => chromeClasses.add(cls));
  const out: RootFacts[] = [];
  for (const root of moduleRoots(roots)) {
    const id = root.moduleId as string;
    note(id);
    const inside = new Set<string>();
    nestedModuleIds(root, inside);
    const mod = prepared.parsed.get(id);
    if (!mod) {
      out.push({ moduleId: id, nested: [...inside] });
      continue;
    }
    const free = freeRegions(root, mod.template);
    const freeSet = new Set(free ?? []);
    const templateClasses = new Set<string>();
    const freeClasses = new Set<string>();
    walkModule(root, freeSet, (cls, inFree) => {
      if (inFree) freeClasses.add(cls);
      else templateClasses.add(cls);
    });
    const hrefs = ownLinks(root, freeSet);
    out.push({
      moduleId: id,
      nested: [...inside],
      known: {
        templateClasses: [...templateClasses],
        freeClasses: [...freeClasses],
        patterns: outermostPatterns(free ?? []).map((p) => ({
          label: patternLabel(p.node),
          shape: { ...p.shape, edges: [...p.shape.edges] },
        })),
        hrefs: hrefs.length >= MIN_LINK_GROUP ? hrefs : [],
        siblingRepeats: repeatedSiblingPatterns(free ?? []).map((r) => ({
          label: patternLabel(r.node),
          count: r.count,
        })),
      },
    });
  }
  // The listing walk reads the templates of the roots it meets, which are
  // the roots above: every one of them is noted.
  const listing = listingLinkGroups(page, roots, prepared.listing).map((g) => ({
    moduleId: g.moduleId,
    targets: g.targets,
  }));
  const listRenders = repeatedListRenders(page.pageId, page.path, roots).map((r) => ({
    list: r.list,
    renders: r.renders,
    byModule: [...r.byModule],
    inOneRoot: [...r.inOneRoot],
  }));
  return { chromeClasses: [...chromeClasses], roots: out, listing, listRenders };
}

/** A page's analysis facts with where it is. */
export interface AnalysedPage {
  readonly pageId: string;
  readonly path: string;
  readonly facts: AnalysisPageFacts;
}

/**
 * Fold every page's facts into the analysis the rules judge. A function
 * of the facts and the templates, nothing else: the same facts give the
 * same analysis however they were taken.
 */
export function foldStructure(
  pages: readonly AnalysedPage[],
  prepared: PreparedStructure,
): StructureAnalysis {
  const listingGroups: ListingLinkGroup[] = [];
  const occurrences: PatternOccurrence[] = [];
  const siblingRepeats: SiblingRepeat[] = [];
  const linkGroups: LinkGroup[] = [];
  const classUse = new Map<string, ClassUse>();
  const placements = new Map<string, Set<string>>();
  const nested = new Map<string, Set<string>>();
  const listRenders: ListRender[] = [];
  const use = (cls: string): ClassUse => {
    let u = classUse.get(cls);
    if (!u) {
      u = { modules: new Set(), freeIn: new Set(), chrome: false };
      classUse.set(cls, u);
    }
    return u;
  };

  for (const { pageId, path, facts } of pages) {
    for (const cls of facts.chromeClasses) use(cls).chrome = true;
    for (const g of facts.listing)
      listingGroups.push({ pageId, moduleId: g.moduleId, targets: g.targets });
    for (const r of facts.listRenders) {
      listRenders.push({
        pageId,
        path,
        list: r.list,
        renders: r.renders,
        byModule: new Map(r.byModule),
        inOneRoot: new Map(r.inOneRoot),
      });
    }
    for (const root of facts.roots) {
      const id = root.moduleId;
      let onPages = placements.get(id);
      if (!onPages) {
        onPages = new Set();
        placements.set(id, onPages);
      }
      onPages.add(pageId);
      const inside = nested.get(id) ?? new Set<string>();
      for (const n of root.nested) inside.add(n);
      nested.set(id, inside);
      const known = root.known;
      if (!known) continue;
      for (const cls of known.templateClasses) use(cls).modules.add(id);
      for (const cls of known.freeClasses) use(cls).freeIn.add(id);
      for (const p of known.patterns) {
        occurrences.push({
          pageId,
          path,
          hostModuleId: id,
          label: p.label,
          shape: { ...p.shape, edges: new Set(p.shape.edges) },
        });
      }
      if (known.hrefs.length > 0)
        linkGroups.push({ pageId, path, moduleId: id, hrefs: known.hrefs });
      for (const r of known.siblingRepeats) {
        siblingRepeats.push({ pageId, path, hostModuleId: id, label: r.label, count: r.count });
      }
    }
  }
  return {
    occurrences,
    siblingRepeats,
    linkGroups,
    listingGroups,
    classUse,
    placements,
    templateShapes: prepared.templateShapes,
    nested,
    listRenders,
  };
}

/** Adds the module ids of every root nested inside `root` (at any depth). */
function nestedModuleIds(root: MarkupNode, out: Set<string>): void {
  const walk = (n: MarkupNode) => {
    if (n !== root && n.moduleId !== null) out.add(n.moduleId);
    for (const c of n.children) walk(c);
  };
  walk(root);
}

// `<listId>/<itemId>` — a shared list's entry stamp.
const SHARED_ENTRY_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/i;

/**
 * The hrefs a module root carries as its own data (see the file header):
 * links inside its local list entries or its free markup, not inside a
 * shared list's entry, nested module roots skipped.
 */
function ownLinks(root: MarkupNode, freeSet: ReadonlySet<MarkupNode>): string[] {
  const out = new Set<string>();
  const walk = (n: MarkupNode, local: boolean, free: boolean, shared: boolean) => {
    if (n !== root && n.moduleId !== null) return;
    const item = n.listItem;
    const inShared = shared || (item !== null && SHARED_ENTRY_RE.test(item));
    const inLocal =
      local || (item !== null && (item.startsWith("instance/") || item.startsWith("local/")));
    const inFree = free || freeSet.has(n);
    const href = n.href?.trim() ?? "";
    if (
      n.tag === "a" &&
      href.length > 0 &&
      !href.startsWith("#") &&
      !/^javascript:/i.test(href) &&
      !inShared &&
      (inLocal || inFree)
    ) {
      out.add(href);
    }
    for (const c of n.children) walk(c, inLocal, inFree, inShared);
  };
  walk(root, false, false, false);
  return [...out].sort();
}

/** Classes on elements outside every module root (the layout's own markup). */
function markChrome(roots: readonly MarkupNode[], mark: (cls: string) => void): void {
  const walk = (n: MarkupNode) => {
    if (n.moduleId !== null) return;
    for (const c of n.classes) mark(c);
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
}

/** Classes inside one module root, split into template-owned and free. */
function walkModule(
  root: MarkupNode,
  freeSet: ReadonlySet<MarkupNode>,
  mark: (cls: string, inFree: boolean) => void,
): void {
  const walk = (n: MarkupNode, inFree: boolean) => {
    if (n !== root && n.moduleId !== null) return;
    const free = inFree || freeSet.has(n);
    for (const c of n.classes) mark(c, free);
    for (const c of n.children) walk(c, free);
  };
  walk(root, false);
}

/**
 * The class names a stylesheet's selectors reference. Comments, strings
 * and `url(…)` bodies are removed first so `url(a.png)` is no class.
 */
export function selectorClasses(css: string): Set<string> {
  const cleaned = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/url\([^)]*\)/gi, "")
    .replace(/"[^"]*"|'[^']*'/g, "");
  const out = new Set<string>();
  // Only selector text: within each `}`-delimited chunk, every segment
  // before the last `{` is a selector or an at-rule prelude (`@media …{
  // .a{`); the last one is declarations, where `1.5rem` must not count.
  for (const part of cleaned.split("}")) {
    const segments = part.split("{");
    for (const selector of segments.slice(0, -1)) {
      for (const m of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
        if (m[1]) out.add(m[1]);
      }
    }
  }
  return out;
}
