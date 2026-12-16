// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1256 — the links a page keeps BY HAND, per outermost module root:
 * the input of `structure/manual-page-listing` (structure-listing.ts).
 *
 * An overview page built as cards is caught only if every way of writing
 * the cards counts, and the right way never does:
 *
 * - counted: entries of a LOCAL list (`data-caelo-list-item`
 *   `instance/…` / `local/…`), links in free markup (field values), links
 *   in template-owned scalar fields (`<a href="{{card1_href}}">`), and all
 *   of these inside nested modules — a `module-list` of card modules is
 *   one listing of the module that holds it;
 * - never counted: entries of a SHARED list (`<listId>/<itemId>`: menus),
 *   entries a source generates (a page query, `children`, `term_pages`, a
 *   source node's `items`, a plugin source such as a language switcher)
 *   and the page's own term loops (`page.…`).
 *
 * Stored entries carry the stamp, generated ones do not, and a scalar link
 * carries none either. What tells a scalar link from a generated entry is
 * the template: a link inside a section over a `list` / `module-list`
 * field renders per entry; a link inside a section over no declared field
 * (a plugin source, `page.…`) or an entry's reserved `items` loop is
 * generated; a link outside any section, or inside a condition over a
 * declared field, is the template's own. So each rendered
 * node is matched to the template node that rendered it — the template
 * parsed with its sections kept as marker elements (`stripMustache`
 * `markSections`). When a rendered node could come from a list section or
 * from a scalar spot, the list section wins: an unstamped link then does
 * not count, so a source binding is never mistaken for hand-kept cards.
 */

import {
  type MarkupNode,
  PARTIAL_MARKER_TAG,
  PLACEHOLDER_MARK,
  parseMarkup,
  SECTION_MARKER_TAG,
  stripMustache,
} from "@caelo-cms/shared";
import type { StagedPage } from "./check.js";
import type { StructureModule } from "./structure-analysis.js";

/** The hand-kept internal links of one outermost module root on one page. */
export interface ListingLinkGroup {
  readonly pageId: string;
  readonly moduleId: string;
  /**
   * Distinct http(s) targets, resolved against the page URL, without
   * query or fragment, sorted. Which hosts are the site is decided by the
   * rule (the staged origin AND the public domains, structure-listing.ts).
   */
  readonly targets: readonly string[];
}

/** Fewer hand-kept links than this are never a listing (a CTA pair). */
export const MIN_LISTING_LINKS = 3;

/** Where a template node sits: the template's own, a stored entry, generated. */
type Kind = "scalar" | "list" | "generated";

/** The nearest list entry stamp above a rendered node. */
type Entry = "none" | "own" | "shared";

/** Where a template node sits, and inside the entries of which list field. */
interface Scope {
  readonly kind: Kind;
  /** The list field whose entry renders it (kind `list`), else null. */
  readonly field: string | null;
}

const MODULE_SCOPE: Scope = { kind: "scalar", field: null };
const GENERATED: Scope = { kind: "generated", field: null };

/** A module's declared field names (all, list-like) and the keys each list field's entries carry. */
interface FieldNames {
  readonly all: ReadonlySet<string>;
  readonly list: ReadonlySet<string>;
  /** The `module-list` fields among `list`: their entries are stored modules. */
  readonly moduleList: ReadonlySet<string>;
  readonly entry: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Values the template engine gives every entry (`docs/lists.md` §8):
 * scalars, so a section over one is a condition.
 */
const SYSTEM_ENTRY_KEYS = new Set(["id", "node", "index", "depth", "first", "last"]);

/** One module's template as the listing walk matches rendered markup against it. */
export interface ListingTemplate {
  readonly root: MarkupNode;
  readonly rootScope: Scope;
  readonly fields: FieldNames;
}

// `<listId>/<itemId>` — a shared list's entry stamp.
const SHARED_ENTRY_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/i;

/** What the listing walk reads of a module: its template and its declared field names. */
export type ListingModule = Pick<
  StructureModule,
  "id" | "html" | "fieldNames" | "listFields" | "moduleListFields" | "entryKeys"
>;

/**
 * The listing templates a page's walk asks for, each by its module's id:
 * every module's, parsed once for an audit ({@link listingTemplates}), or
 * one parsed when a page first renders it (the Stage pipeline's shard).
 */
export type ListingTemplates = Pick<ReadonlyMap<string, ListingTemplate>, "get">;

/**
 * One module's template, sections kept as markers; undefined when the
 * template has no root element.
 */
export function listingTemplateOf(m: ListingModule): ListingTemplate | undefined {
  const fields = {
    all: new Set(m.fieldNames),
    list: new Set(m.listFields),
    moduleList: new Set(m.moduleListFields),
    entry: new Map(Object.entries(m.entryKeys).map(([f, keys]) => [f, new Set(keys)])),
  };
  const forest = parseMarkup(stripMustache(m.html, { markSections: true }));
  // The root is the first element, never a placeholder marker.
  const first = flatten(forest, MODULE_SCOPE, fields, false).find(
    (c) => c.node.tag !== PARTIAL_MARKER_TAG,
  );
  return first ? { root: first.node, rootScope: first.scope, fields } : undefined;
}

/** Parse every module template once, sections kept as markers. */
export function listingTemplates(
  modules: readonly ListingModule[],
): ReadonlyMap<string, ListingTemplate> {
  const out = new Map<string, ListingTemplate>();
  for (const m of modules) {
    const template = listingTemplateOf(m);
    if (template) out.set(m.id, template);
  }
  return out;
}

/**
 * The listing link groups of one staged page: one per outermost module
 * root with at least {@link MIN_LISTING_LINKS} same-site targets.
 */
export function listingLinkGroups(
  page: StagedPage,
  roots: readonly MarkupNode[],
  templates: ListingTemplates,
): ListingLinkGroup[] {
  let base: URL;
  try {
    base = documentBase(page.url, roots);
  } catch {
    return [];
  }
  const out: ListingLinkGroup[] = [];
  const walk = (n: MarkupNode) => {
    if (n.moduleId !== null) {
      const hrefs = new Set<string>();
      collectModule(n, templates, hrefs);
      const targets = new Set<string>();
      for (const href of hrefs) {
        const key = absoluteTarget(href, base);
        if (key !== null) targets.add(key);
      }
      if (targets.size >= MIN_LISTING_LINKS) {
        out.push({ pageId: page.pageId, moduleId: n.moduleId, targets: [...targets].sort() });
      }
      return;
    }
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return out;
}

/**
 * The URL relative links resolve against: the first `<base href>`, resolved
 * against the page URL (as a browser does), else the page URL. Throws when
 * the page URL itself does not parse.
 */
function documentBase(pageUrl: string, roots: readonly MarkupNode[]): URL {
  const page = new URL(pageUrl);
  const find = (n: MarkupNode): string | null => {
    if (n.tag === "base" && n.href !== null) return n.href;
    for (const c of n.children) {
      const found = find(c);
      if (found !== null) return found;
    }
    return null;
  };
  for (const r of roots) {
    const href = find(r);
    if (href === null) continue;
    try {
      return new URL(href, page);
    } catch {
      return page;
    }
  }
  return page;
}

/** The http(s) URL a link leads to without query or fragment, or null (fragment only, other scheme). */
function absoluteTarget(href: string, base: URL): string | null {
  const raw = href.trim();
  if (raw === "" || raw.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname}`;
}

/** Adds the hand-kept hrefs of one module root (nested modules included). */
function collectModule(root: MarkupNode, templates: ListingTemplates, out: Set<string>): void {
  const tpl = root.moduleId === null ? undefined : templates.get(root.moduleId);
  // A root of another element than its template's cannot be attributed:
  // nothing in it counts. Only the tag is compared — a root class the
  // template renders conditionally (`cards{{#featured}}--featured{{/featured}}`)
  // must not hide the whole module.
  if (!tpl || tpl.root.tag !== root.tag) return;
  const visit = (r: MarkupNode, t: MarkupNode | null, scope: Scope, entryAbove: Entry) => {
    const entry = entryOf(r, entryAbove);
    if (r.tag === "a" && r.href !== null && counts(scope.kind, entry)) out.add(r.href);
    const candidates = t === null ? [] : flatten(t.children, scope, tpl.fields, false);
    // The engine stamps only the FIRST element of an entry's body; its
    // siblings rendered by the same list section belong to the same entry.
    let run: { readonly field: string | null; readonly entry: Entry } | null = null;
    const entryIn = (c: MarkupNode, cand: Candidate | null): Entry => {
      const base = cand?.reset ? "none" : entry;
      if (cand?.scope.kind !== "list" || cand.scope.field === scope.field) {
        run = null;
        return base;
      }
      if (c.listItem !== null) {
        const own = entryOf(c, base);
        run = { field: cand.scope.field, entry: own };
        return own;
      }
      const current = run as { readonly field: string | null; readonly entry: Entry } | null;
      return current !== null && current.field === cand.scope.field ? current.entry : base;
    };
    for (const c of r.children) {
      if (c.moduleId !== null) {
        // A nested module (module / module-list field) is stored content,
        // part of this listing — unless the slot it renders in is generated
        // or a list's entry that is not stored (see nestedSlot).
        const slot = t === null ? null : nestedSlot(candidates);
        const slotEntry = entryIn(c, slot);
        if (nestedCounts(slot?.scope ?? scope, entryOf(c, slotEntry), tpl.fields)) {
          collectModule(c, templates, out);
        }
        continue;
      }
      if (t === null) {
        visit(c, null, scope, entry);
        continue;
      }
      const match = pickTemplateChild(c, candidates);
      // A module-level list iterated inside an entry starts its own
      // entries: they never borrow the enclosing entry's stamp.
      visit(c, match?.node ?? null, match?.scope ?? scope, entryIn(c, match));
    }
  };
  visit(root, tpl.root, tpl.rootScope, "none");
}

/**
 * Where a nested module root renders: the partial markers (`{{>f}}`) among
 * the template children, the most cautious one when there are several
 * (generated, then a list's entry, then anything else). Null when the
 * children hold none — a `module-list` section renders its modules in place.
 */
function nestedSlot(candidates: readonly Candidate[]): Candidate | null {
  const rank = (c: Candidate) =>
    c.scope.kind === "generated" ? 2 : c.scope.kind === "list" ? 1 : 0;
  let best: Candidate | null = null;
  for (const c of candidates) {
    if (c.node.tag !== PARTIAL_MARKER_TAG || !c.node.classes[0]?.startsWith("p:")) continue;
    if (!best || rank(c) > rank(best)) best = c;
  }
  return best;
}

/**
 * Whether a nested module in `slot` is hand-kept: never in a shared or
 * generated entry; inside a `list` field's entry (a page query's
 * `{{>props.teaser}}`) only when the entry is stored; elsewhere (a
 * `module` field, a `module-list`) always.
 */
function nestedCounts(slot: Scope, entry: Entry, fields: FieldNames): boolean {
  if (entry === "shared" || slot.kind === "generated") return false;
  if (slot.kind === "list" && slot.field !== null && !fields.moduleList.has(slot.field)) {
    return entry === "own";
  }
  return true;
}

/** Shared entries and generated links never count; list links only in a stored entry. */
function counts(kind: Kind, entry: Entry): boolean {
  if (entry === "shared" || kind === "generated") return false;
  return kind === "scalar" || entry === "own";
}

function entryOf(n: MarkupNode, above: Entry): Entry {
  const stamp = n.listItem;
  if (stamp === null || above === "shared") return above;
  if (SHARED_ENTRY_RE.test(stamp)) return "shared";
  if (stamp.startsWith("instance/") || stamp.startsWith("local/")) return "own";
  return above;
}

interface Candidate {
  readonly node: MarkupNode;
  readonly scope: Scope;
  /** Rendered inside a new iteration nested in an entry (see {@link sectionKind}). */
  readonly reset: boolean;
}

/**
 * Template children with section markers dissolved: each element carries
 * the kind of the innermost section around it.
 */
function flatten(
  nodes: readonly MarkupNode[],
  scope: Scope,
  fields: FieldNames,
  reset: boolean,
): Candidate[] {
  const out: Candidate[] = [];
  for (const n of nodes) {
    if (n.tag !== SECTION_MARKER_TAG) {
      out.push({ node: n, scope, reset });
      continue;
    }
    const inner = sectionScope(n, scope, fields);
    out.push(...flatten(n.children, inner.scope, fields, reset || inner.boundary));
  }
  return out;
}

/**
 * The scope inside a section marker (`s:<name>` iterates or tests, `i:<name>`
 * is inverted), and whether it starts a new iteration inside an entry.
 *
 * Names resolve the way the template engine resolves them (a dotted name
 * by its head), cautiously where they cannot be resolved statically: inside
 * an entry a module list field's name is always a new iteration; then the keys of F's
 * entries (node fields and children loop, from F's list type — conditions
 * or stamped children, the scope stays) and the engine's per-entry values
 * (`index`, `depth` …: conditions), then the reserved `items` (a source
 * node's generated entries), then the module's fields — a list field
 * iterated there is a new iteration (`boundary`: its entries carry their
 * own stamp or none, never the enclosing entry's), any other field is a
 * condition. Then engine-provided values: `page.terms.<vocabulary>` iterates the
 * page's terms (generated); other `page.…`, `site_text.…` and the
 * `is_` / `has_` / `count_` flags are conditions. Any other name is a
 * plugin source (`{{#language_links}}`): generated, at any depth.
 */
function sectionScope(
  marker: MarkupNode,
  outer: Scope,
  fields: FieldNames,
): { readonly scope: Scope; readonly boundary: boolean } {
  const cls = marker.classes[0] ?? "";
  const same = { scope: outer, boundary: false };
  const generated = { scope: GENERATED, boundary: false };
  if (!cls.startsWith("s:") || outer.kind === "generated") return same;
  const name = cls.slice(2);
  // `link.href` resolves its head (`link`) and reads into the value: a
  // condition on that key, never an iteration of its own.
  const head = name.split(".")[0] ?? name;
  const inEntry = outer.kind === "list";
  if (inEntry) {
    if (name === "items") return generated;
    // A name that is both an entry key of SOME node kind and a module list
    // field cannot be resolved statically (a leaf entry falls through to
    // the module field). Taken as a new iteration: stored children carry
    // their own stamp and still count, generated entries never borrow one.
    if (fields.list.has(name)) return { scope: { kind: "list", field: name }, boundary: true };
    const keys = outer.field === null ? undefined : fields.entry.get(outer.field);
    if (keys?.has(head) || SYSTEM_ENTRY_KEYS.has(head)) return same;
  }
  if (fields.list.has(name)) return { scope: { kind: "list", field: name }, boundary: inEntry };
  if (fields.all.has(head)) return same;
  if (name.startsWith("page.terms.")) return generated;
  return isCondition(name) ? same : generated;
}

/**
 * The rendering context's heads (`CONTEXT_HEADS` in shared
 * template-sections.ts): `page` and `site_text`, bare or dotted.
 */
const CONTEXT_HEADS = new Set(["page", "site_text"]);

/** Engine-provided values that only test truthiness (never iterate entries). */
function isCondition(name: string): boolean {
  return CONTEXT_HEADS.has(name.split(".")[0] ?? name) || /^(is|has|count)_/.test(name);
}

/**
 * The template node that rendered `c`: the exact class set first, then the
 * most classes in common, then the per-entry kinds (see the file header),
 * then template order.
 *
 * When no template element accounts for `c` but one with the same tag, or
 * a placeholder that may emit markup (`{{props.card_html}}`), sits in an
 * entry or a generated section, `c` is taken as rendered there (the most
 * cautious such scope): a class the template only renders sometimes
 * (`card{{#summary}}--summary{{/summary}}`) or markup a source entry's
 * value carries must not turn a page query's entries into free, hand-kept
 * markup — also when a scalar element accounts for `c` only partly (a
 * classless `<a>` accounts for any classes). Only an element no section
 * could have rendered stays scalar or falls back to the parent's scope.
 */
function pickTemplateChild(c: MarkupNode, candidates: readonly Candidate[]): Candidate | null {
  const weight = { generated: 2, list: 1, scalar: 0 } as const;
  let best: { readonly cand: Candidate; readonly rank: readonly number[] } | null = null;
  for (const cand of candidates) {
    if (!accounts(cand.node, c)) continue;
    const rank = [
      cand.node.classes.length === c.classes.length ? 1 : 0,
      cand.node.classes.length,
      weight[cand.scope.kind],
    ];
    if (!best || outranks(rank, best.rank)) best = { cand, rank };
  }
  // An exact class match, or one in an entry or generated section, stands.
  if (best && (best.rank[0] === 1 || best.cand.scope.kind !== "scalar")) return best.cand;
  let loose: Candidate | null = null;
  for (const cand of candidates) {
    const slot = cand.node.tag === PARTIAL_MARKER_TAG;
    if ((cand.node.tag !== c.tag && !slot) || cand.scope.kind === "scalar") continue;
    if (!loose || weight[cand.scope.kind] > weight[loose.scope.kind]) loose = cand;
  }
  // A partial scalar match (a classless template element accounts for any
  // classes) loses to a section that could have rendered `c`.
  return loose ?? best?.cand ?? null;
}

function outranks(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * Whether a template element can have rendered `rendered`: same tag, every
 * template class present. A class built from a placeholder
 * (`card--{{type}}`, marked by `markSections`) matches any rendered class
 * with the same text around it; a class that is only a placeholder may
 * render empty.
 */
function accounts(template: MarkupNode, rendered: MarkupNode): boolean {
  if (template.tag !== rendered.tag) return false;
  return template.classes.every((k) => {
    if (!k.includes(PLACEHOLDER_MARK)) return rendered.classes.includes(k);
    const parts = k.split(PLACEHOLDER_MARK);
    if (parts.every((p) => p === "")) return true;
    const head = parts[0] ?? "";
    const tail = parts[parts.length - 1] ?? "";
    return rendered.classes.some(
      (r) => r.length >= head.length + tail.length && r.startsWith(head) && r.endsWith(tail),
    );
  });
}
