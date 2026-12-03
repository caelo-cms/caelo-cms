# Lists, list types and page types

Epic #1107. This is the developer reference for Caelo's structured data:
**lists** (menus, link groups, categories, tags, any repeated data), the
**list types** that define their shape, **page types** with properties and
vocabularies, and the **sources** a list's entries can come from. It
replaced structured sets, the `text-list` / `link-list` module field kinds
and `templates.kind`.

## 1. The model in one paragraph

A list is a tree of entries. A list type defines which entry kinds
(*nodes*) exist, which fields each has, what may hang under what, and
whether a node is filled from a source instead of stored children. A
module reads a list through a field of kind `list` and iterates it with
`{{#field}}…{{/field}}` — the same syntax whether the list is local to the
module, shared, the result of a page query, a system source
(breadcrumbs …) or a plugin source. Pages carry a page type, properties
and terms (entries of vocabulary lists), which is what page queries filter
on. Core knows no languages: translation is done by a plugin through
neutral hooks (section 9).

Words the AI and the operator use map onto this one concept: a *menu*,
*navigation*, *footer links*, *categories* and *tags* are shared lists of a
fitting type. There are no menu-specific tools.

## 2. Field system

`packages/shared/src/lists/fields.ts`. One set of field types for list
nodes and page-type properties.

| type | stored value | template | notes |
|---|---|---|---|
| `text` | string | `{{f}}` | `maxLength` (default 500) |
| `richtext` | string (sanitised HTML, same rules as module richtext) | `{{f}}` | `maxLength` (default 5000) |
| `link` | `{ href: string, target?: "_self" \| "_blank" }`; `href` is `caelo:page/<id>…` or an absolute/relative URL | `{{f}}` = href, `{{f.href}}`, `{{f.target}}`, `{{f.title}}` (internal page title, else "") | `href` canonicalised to a reference on write (epic #724) |
| `media` | `caelo:media/<id>` string | `{{f}}` = url, `{{f.url}}`, `{{f.alt}}`, `{{f.width}}`, `{{f.height}}` | |
| `select` | one of `options` | `{{f}}`, and `{{#f_<option>}}` is true when selected | `options: string[]` (snake_case values) |
| `boolean` | boolean | `{{#f}}…{{/f}}` | |
| `number` | number | `{{f}}` | `min`, `max` |
| `date` | ISO date `YYYY-MM-DD` | `{{f}}` = ISO, `{{f.formatted}}` (site language) | |
| `icon` | icon name (`[a-z0-9-]+`) | `{{f}}` = name | the module maps names to its own sprite / icon font |
| `module` | `{ moduleId, contentInstanceId }` | `{{>f}}` | `accepts?: string[]` module types; the entry is the content holder, so this works in site chrome |
| `term` | `string[]` of `caelo:term/<listId>/<itemId>` | `{{#f}}{{name}}{{/f}}` iterates the referenced vocabulary entries | `list: <vocabulary list slug>`, `multiple: boolean` |
| `page` | `string[]` of `caelo:page/<id>`, in order, each once, ≤ 50 | `{{#f}}<a href="{{link}}">{{title}}</a>{{/f}}` iterates the named pages as page-shaped entries (§6) | page properties only (#1754); `pageType?: <page type slug>`, `multiple: boolean` |

Field definition (Zod `fieldDefSchema`):

```ts
{
  name: string;            // snake_case, ^[a-z][a-z0-9_]{0,63}$, not reserved
  label: string;           // human label, 1..128
  type: FieldType;
  required?: boolean;      // default false
  default?: unknown;       // validated against the type
  ext?: Record<string, unknown>; // plugin-declared attributes, keyed by plugin slug (section 9)
  // per type: maxLength (text, richtext), options (select), min/max (number),
  // accepts (module), list + multiple (term), pageType + multiple (page)
}
```

`module` is a list-entry field only (a page places a module instead), and
`page` a page property only (a list entry points at a page with a `link`
field): `checkPageTypeDef` and `checkListTypeDef` refuse them elsewhere.

Reserved names (cannot be field, node or children names): `id node index
depth first last items page recurse`, and any name starting `is_`, `has_`,
`count_`.

## 3. List types

`packages/shared/src/lists/list-type.ts`, Zod `listTypeDefSchema`.

```ts
{
  slug: string;              // ^[a-z0-9-]+$
  name: string;
  purpose: string;           // why this type exists (CLAUDE.md §1A), 1..1000
  role: "navigation" | "vocabulary" | "content";
  root: { allow: string[]; max?: number };   // node kinds at the top level
  nodes: Record<string, NodeDef>;            // key = node kind, snake_case
  max_depth?: number;        // 1..8; REQUIRED when any node allows itself (directly or via a cycle)
}

NodeDef = {
  label: string;
  fields: FieldDef[];        // may be empty (a separator)
  children?: { name: string; allow: string[]; max?: number }; // name = loop name in templates
  current_from?: string;     // name of a link field: drives is_current / is_ancestor
  source?: SourceDef;        // node gets generated children named `items`; no stored children
}

SourceDef =
  | { kind: "query"; editable: QueryKnob[]; defaults: Partial<PageQuery> }
  | { kind: "system"; name: SystemSourceName }
  | { kind: "plugin"; name: string }   // a list source an active plugin declared
```

Static rules (`checkListTypeDef`, returns AI-actionable issues):
unknown node kind in any `allow`; a recursive kind without `max_depth`;
`current_from` naming a non-link field; duplicate field names in a node;
reserved names; `children` and `source` together; a `page` field (#1754);
vocabulary types (`role: "vocabulary"`) must have exactly one node kind with
a `text` field named `name`, a `text` field named `slug` and a `link` field
named `landing_page` (`TERM_OVERVIEW_FIELD`, the term's overview page, §6
"A term's overview page").

### Shipped types

Seeded as stored data (migration 0352), editable like any other type:

| slug | role | nodes |
|---|---|---|
| `texts` | content | `text` {text: text required} |
| `links` | content | `link` {label: text required, link: link required} |
| `menu` | navigation | `entry` {label, link} → children `children` allow `entry`; `max_depth: 3`; `current_from: link` |
| `categories` | vocabulary | `category` {name, slug, description: richtext, landing_page: link} → children `children` allow `category`; `max_depth: 6` |
| `tags` | vocabulary | `tag` {name, slug, color: text, landing_page: link} |

`packages/shared/src/lists/default-types.ts` exports them (the migration
and tests use the same objects). Migration 0896 (#1754) gave every stored
vocabulary type, `tags` and the site's own included, a `landing_page` link
field ("Overview page") on each top-level entry kind that had none, in the
live rows and every list-type snapshot.

Migration 0358 (#1142) adds a sixth type, `site-texts` (content, `text`
{key: text required, text: text required}, exported as `SITE_TEXTS_TYPE`),
and one shared list of it, `site-texts` ("Site texts"). Its entries are the
fixed interface strings of the website — a breadcrumb `aria-label`, "Read
more" — that module HTML reads by key with `{{site_text.<key>}}` (§8). They
are shared-list values, so `list-resolve` overlays translate them per
variant like any other list.

### Changing a type that has lists

`list_types.upsert_many` validates the new definition against every list
of that type, local lists inside modules included, in the same
transaction. A new required field needs a `default` (applied to existing
entries). Removing a node kind or field that still has values is refused
with the affected lists named, unless the input sets `dropValues: true`.
Every change snapshots and is undoable.

## 4. Lists and entries

Shared list (`lists` table) and local list (a module field value) store
the same entry array:

```ts
ListItem = {
  id: string;                     // uuid, assigned on write when absent, never changes
  node: string;                   // node kind
  values: Record<string, unknown>;// per the node's fields
  children?: ListItem[];          // stored under the node's children; key name is ALWAYS "children" in storage
  query?: Partial<PageQuery>;     // only on source nodes of kind query; only `editable` knobs
}
```

Storage keeps children under `children` regardless of the loop name; the
loop name (`children.name`) is a template concern. Validation
(`validateListItems(type, items)`): node allowed at its position, required
fields, value shape per field type, depth ≤ `max_depth` (≤ 8), ≤ 500
entries per list, `max` per level, query knobs only from `editable`,
`limit` ≤ 50, no `module` field that embeds a module rendering the same
list (checked by the op with DB access). Errors carry the entry path
(`items[2].children[0].values.label`) and the next step.

## 5. Page types, properties, terms

`packages/shared/src/lists/page-type.ts`, Zod `pageTypeDefSchema`:

```ts
{
  slug: string; name: string; purpose: string;
  collection: boolean;            // many similar pages to list or query (blog, news, products, jobs, docs) vs standalone pages
  templates: string[];            // template ids allowed for pages of this type (non-empty)
  defaultTemplate: string;        // one of templates
  properties: FieldDef[];         // no `module` fields
  vocabularies: { list: string /* list id */; cardinality: "one" | "many"; required?: boolean }[];
}
```

`pages.page_type_id` (NOT NULL), `pages.properties` (jsonb, validated
against the type), `pages.first_published_at` (set by the first Publish
live, never by the AI), `page_terms(page_id, list_id, item_id)` — draft
state of the page, part of the page snapshot.

**Every page has a chosen page type (#1276).** There is no stored default
type or template (`site_defaults` keeps only the default layout). Each
create path —
`pages.create` / `build_page`, `pages.duplicate` / `duplicate_page`,
`imports.accept_page(s)` / `accept_import_pages`, the admin "New page"
form and the import panel's Accept — names `pageType`; `templateId` is
optional (one of the type's templates, omitted = its `defaultTemplate`).
A create that names only a template gets the ONE type listing it (a
deterministic choice by the caller); none, several, or neither is refused
with every type's slug, purpose and page count plus how to create one
(`lists/page-type-resolve.ts`). A duplicate keeps the source's type unless
it names another.

**`collection`** (required, no default) says whether the type's pages are
many similar pages meant to be listed or queried — blog, news, products,
jobs, docs — or standalone pages — home, about / team / contact, legal,
landing, utility. The AI sets it with the type (`upsert_page_types_many`,
`create_template` `newPageType`), the panel asks for it, `list_page_types`
shows it. Only collection types count for `structure/manual-page-listing`:
a footer linking About, Team and Contact is navigation, a hand-kept list of
blog posts is a listing. Migration 0450 backfilled existing types (true for
the 0351 kinds blog, doc, product and any type with vocabularies or a
`date` property, false otherwise) and their snapshots (maintainer decision
2026-10-30).

A type needs at least one template, so a new kind of content is ONE call:
`templates.create` with `newPageType: {slug, name, purpose, collection,
properties?, vocabularies?}` creates the template and the type (template as
`defaultTemplate`) in one transaction; `pageType` instead adds the
template to an existing type. A template names exactly one of the two.

**Duplicate guard.** `page_types.upsert_many` (and `newPageType`) refuses a
NEW type whose slug normalises to one the caller sees, or to another new
type of the same batch — case, `-`/`_`, a trailing plural `s`, the suffix
words `page` / `post` / `article` (`blogs`, `blog-post` = `blog`) — unless
`distinctFrom` names it. A small edit distance (`news` / `new`, `faq` /
`fab`) only returns a hint (`hints` in the result), the #820 split of
exact = block, near = hint (`lists/page-type-similar.ts`).

**`pages.page_type_confirmed`** (boolean NOT NULL, no column default: an
INSERT outside the ops states it) says someone chose the type. Migration
0443 set it false only for pages on the old stored default type, true for
every other page, and backfilled page snapshots the same way. It is part
of the page snapshot state, so merge, `revert_page` / `revert_site`,
`pages.duplicate` (the copy inherits it) carry it. Any write that names
`pageType` sets it true — also the current type (`update_pages_many`,
the page settings' type picker), which is how a page on the old default
type is confirmed. The structure check reports the rest as one Stage
warning, `structure/unconfirmed-page-type`, with paths and the type list;
the manual-page-listing rule treats unconfirmed pages as ordinary pages and
looks only at collection types.
Migration 0351's write-time trigger (an out-of-op INSERT without
`page_type_id` gets the one type listing its template) stays: it never
consulted the default.

Page types replace `templates.kind`: the AI reads "this module sits on
three News pages" from the page type (CLAUDE.md §1A).

### Page references (#1754)

An author, a reviewer, a speaker, a venue, a manufacturer is a normal page
of a page type of its own (maintainer decision, epic #1751: no separate
author concept, no author = login account). The page that names it carries
a `page` property:

```ts
{ name: "authors", label: "Authors", type: "page", pageType: "author", multiple: true }
{ name: "reviewed_by", label: "Reviewed by", type: "page" }      // one page, any type
```

Why a field type of its own, not `link` with "many": a link is an address
(`{href, target}`, external URLs, anchors) a template prints; a page
reference is a relation to a page whose data the template shows (title,
image, `props.role`) and that page queries match on. It stores bare page
ids in order, can ask for a page type, and so is checkable, indexable and
renderable as pages — none of which a list of hrefs is.

Writes (`pages.create` / `build_page`, `pages.update(_many)`,
`pages.duplicate`, and the re-check of a type's pages in
`page_types.upsert_many`) take each page as a path (what reads show:
`withHumanisedLinks` turns every `caelo:page/<id>` into the path), a
`caelo:page/<id>` or a bare page id, and store `caelo:page/<id>`
(`admin-core/src/lists/page-refs.ts`, called from `fitPageToType`). The
named pages are read in the caller's view by id and path through
`pages.list` — exactly those pages, never the site. Refused, each with the
fix: a page that does not exist, a page of another type than `pageType`,
the page itself, a page twice, more than one without `multiple`. A
reference is an id, so it survives renames and moves (#724); the reference
integrity check reports a deleted target like any other link
(`references/missing-page`, fix `update_pages_many`). `page_types.upsert_many`
refuses a `pageType` that names no page type (one created in the same call
counts), and `page_types.delete_many` refuses to delete a type a `page`
property asks for.

Rendering: `{{#page.props.authors}}<a href="{{link}}">{{title}}</a>{{/page.props.authors}}`
(and `{{#props.authors}}…` on any page-shaped entry) iterates the named
pages in stored order as page-shaped entries (§6). Like every generated
page entry, a page the build does not ship (a draft author) is left out; a
named page that is gone renders `list-missing:page/<id>`, which the
preview lists and Publish live refuses. With the `link-resolve` partition,
a named page shows in the rendering page's language: its version in that
variant (same group) when there is one, else the page itself, whose link
then fails as `link-variant-missing` like every link to an untranslated
page. The named pages are render dependencies of the page (`pages` in
`render-deps.json`): editing an author's title or role rebuilds every
article that shows it. An overlay cannot replace a `page` value (it is
structure, like `module` and `term`).

## 6. Sources

```ts
PageQuery = {
  page_type?: string;             // page type slug
  terms?: string[];               // caelo:term/<listId>/<itemId>
  terms_mode?: "any" | "all";     // default any
  parent?: string;                // caelo:page/<id> — direct children only
  refers_to?: { property: string; page: "self" | string }; // #1754, below
  exclude_current?: boolean;      // default true
  order: "published_desc" | "published_asc" | "title_asc" | `prop_desc:${string}` | `prop_asc:${string}`;
  limit: number;                  // 1..50
}
QueryKnob = "page_type" | "terms" | "terms_mode" | "parent" | "refers_to" | "exclude_current" | "order" | "limit"
SystemSourceName = "breadcrumbs" | "children" | "siblings" | "page_terms" | "term_pages" | "pagination"
```

A query matches pages that are published in the build being rendered
(preview: the draft view of pages whose status is `published`, plus the
rendering page itself excluded by default). When the `link-resolve`
composition point partitions pages into variants, a query only returns
pages in the rendering page's variant.

Every generated entry (query and the page-shaped system sources) exposes:
`title`, `short_title` (`pages.short_title`, the page's label in
breadcrumbs and navigation), `link` (`caelo:page/<id>`), `published_at`, `updated_at`,
`summary` (SEO description), `image` (social image, media), `page_type`,
`props.<name>`, `terms.<vocabulary slug>` (iterable), `is_current`.
`page_terms` and term-shaped entries expose the vocabulary entry's values
(`name`, `slug`, …) plus `link` = its `landing_page` when set (empty
otherwise: wrap the chip's anchor in `{{#link}}…{{/link}}`).

**`refers_to` (#1754)** keeps the pages whose `page` property `property`
names `page`: `"self"` is the rendering page (the articles of this author,
the talks of this speaker), `caelo:page/<id>` a fixed page (any page can
show "articles reviewed by Ben"). It combines with every other filter, the
order and `paginate` like any query knob, and a placement may set it when
the source makes it `editable`. Like `parent`, the page may be written as
its path (reads show paths): a module field's source, a list type's
source node, an entry's or a placement's knobs and `preview_list_source`
store or resolve it as `caelo:page/<id>` (`canonicaliseQueryRefs`); the
query that runs takes references only (`pageQuerySchema` vs. the written
`pageQueryPartialSchema`). Another language version of `page` (same
`link-resolve` group) counts as `page` too, so a translated article that
still names the original author shows on the author's page in its own
language. A `property` no page type declares as a `page` property renders
`list-malformed:<field>[query.refers_to.property]` with the fix (a typo
never matches nothing silently). An author page that lists ALL their
articles is an overview: `paginate:{}` and a pager, not a `limit`:

```ts
{ name: "articles", kind: "list", listType: "links", bind: "source",
  source: { kind: "query", editable: [], defaults: {
    page_type: "article", refers_to: { property: "authors", page: "self" }, order: "published_desc" } },
  paginate: {} }
```

The resolver answers it from a reverse index over the render's page data
(target page → property → the pages naming it), built once per render
context on the first `refers_to` query, so the query costs its matches,
never a scan of every page per author page. Page queries run over the page
data each preview and build loads anyway; there is no database filter by
reference, so nothing reaches the query index gate. Writes stay
request-sized: they read only the pages they name.

**A term's overview page (#1754).** A term never makes a page by itself
(epic #1751): an important topic gets a curated page of its own, and the
term entry's `landing_page` link names it. Every vocabulary type has that
field (§3), so this works for categories, tags and the site's own
vocabularies alike. Term chips link there through `link`; a `breadcrumbs`
source given the vocabulary (`list: "caelo:list/<id>"` on the module
field, as for `page_terms`) leads through it (below).

`system` sources: `breadcrumbs` (home → root → current via
`parent_page_id`, current page included, pages not in the build left
out — see "Breadcrumbs" below),
`children` / `siblings` of the current page
(published, title order; `siblings` includes the current page, marked
`is_current`, so a sub-navigation needs no special case), `page_terms`
(on a module field, `list` names the vocabulary as `caelo:list/<id>`; on
a source node, the vocabularies of the node's `term` fields; neither =
all of the page's terms), `term_pages` (published pages of the rendering
page's variant carrying any of the terms, title order, at most 50; the
terms come from the placement value's `terms` on a module field, from
the node's `term` field values on a source node). `pagination` is the
pager of the page's paginated list (below).

A list cut at its limit is never cut silently (#1257): the resolver
records it (`ListPageContext.truncatedLists()`), `preview_list_source`
answers `total` next to `count` ("shows 50 of 63"), and a build reports
every list cut at the query cap of 50 (`GenerateResult.truncatedLists`,
`deploy/truncated-lists.ts`) as a Stage warning in the stage tool, the
Stage toast and Draft changes. A smaller `limit` someone chose ("latest
3 news") is a teaser, not a defect, so a Stage does not report it; the
tool still shows its total.

### Pagination (#1257)

An overview page — a guides hub, a category landing page — lists every
page its query matches, however many: its list field is **paginated**.
Code: `lists/pagination.ts` (settings, URL shape), `lists/resolve.ts`
(slice, pager), `lists/paginated-render.ts` (render passes), the
generator's `pagination-pass.ts` and `seo-pass.ts`, the preview op.

```ts
// module list field
{ name: "guides", kind: "list", listType: "links", bind: "source",
  source: { kind: "query", editable: [], defaults: { page_type: "guide", order: "title_asc" } },
  paginate: { per_page?: 1..50 /* default 50 */, follow_ups?: "index" /* default */ | "noindex" } }
// placement value (content instance): the source's knobs plus, optionally,
{ paginate: { per_page?, follow_ups? } }   // overrides the field's settings for this overview
// the pager, a second list field (any module on the page)
{ name: "pager", kind: "list", listType: "links", bind: "source",
  source: { kind: "system", name: "pagination" } }
```

Rules (module field schema `content.ts`, placement values
`admin-core/src/lists/field-values.ts`): `paginate` only on a
`bind: "source"` field with a query or `term_pages`; a paginated query
has no `limit` in `defaults` or `editable` (the page size replaces it);
at most one paginated field per module, and at render time one per page
— a second, different paginated list renders
`list-pagination-conflict:<field>`. A placement value carrying `paginate`
on a field that is not paginated is refused with the fix.

Decisions (maintainer, #1257), with the reason:

| Decision | Why |
|---|---|
| Page 1 at the page's own URL; page `n` ≥ 2 at `<path>/page/<n>/` (`/page/<n>` in the no-extension style; `/page/2/` under the home page). `/page/1/` is never emitted. | A static host serves files: `?page=2` would serve page 1 for every page. One URL per page of content, no duplicate of page 1. |
| Follow-up pages are self-canonical and indexable by default; `follow_ups: "noindex"` (field or placement) gives them `<meta name="robots" content="noindex">` and keeps them out of the sitemap. | Google indexes paginated series page by page and advises against canonicalising page 2… to page 1 (their entries would be invisible); some operators still want only page 1 in search. A page that is `noindex` itself keeps its follow-ups `noindex` too. |
| Page size configurable, default 50 = `LIST_QUERY_MAX_LIMIT`. | Static HTML costs nothing per entry; fewer follow-up pages are fewer thin pages. |
| One paginated list per page. | One page number per URL. |
| No `rel=prev/next` in the head; a visible pager is required instead. | Google ignores `rel=prev/next`; crawlers and visitors follow the pager's links. |
| Title and meta description of follow-up pages are page 1's. | Core knows no language to word "Page 2" in (§9); the self-canonical URL already distinguishes them. |
| Follow-up pages carry no hreflang alternates (plugin head entries with `hreflang` are dropped, sitemap entries have no `xhtml:link`). | The alternates name the overview's twins in other languages — equivalents of page 1, not of page `n`. |

The `pagination` source returns one entry per page — `number`, `link`
(the URL in the target's style), `is_current`, `is_prev`, `is_next`,
plus `index` / `first` / `last` — and nothing while everything fits on
one page, so the pager disappears by itself:

```html
<nav aria-label="{{site_text.pagination_label}}">
  {{#pager}}{{#is_prev}}<a rel="prev" href="{{link}}">←</a>{{/is_prev}}{{/pager}}
  {{#pager}}{{#is_current}}<span aria-current="page">{{number}}</span>{{/is_current}}{{^is_current}}<a href="{{link}}">{{number}}</a>{{/is_current}}{{/pager}}
  {{#pager}}{{#is_next}}<a rel="next" href="{{link}}">→</a>{{/is_next}}{{/pager}}
</nav>
```

A page that splits its list over several pages but renders no pager is
refused: the build throws (`assertPaginationRenderable`), the preview
flags `list-pager-missing:<field>`. The 404 page cannot paginate (it has
no URL of its own).

Rendering. The page count is known only once the list resolved, so a
pager rendered before the list (above it, or in an earlier module) gets
it on a second pass: `renderFirstPage` renders page 1 again when the
context reports `pagerEarly`; follow-up pages render with
`ListPageOptions.pagination = { page, pageCount }` directly. The generator
renders every page (`renderEveryPage`) and writes them next to page 1;
the routing manifest lists them per page (`followUpOutputPaths`), so the
plugin-data build re-renders their page-data regions too. A page whose path
is `<overview>/page` or below collides with the follow-up URLs: the build
fails and names it. In the `no-extension` URL style a page is a file
(`guides`), so nothing can be served below it — neither nested pages nor
follow-up pages (only the home page, `index.html`, can paginate there):
the build refuses such a site before writing a file
(`outputPathCollisionError`) and says to switch the target to the
`directory` style. The editor preview serves `<path>/page/<n>` (and
`pages.render_preview` takes `pageNumber`); a page number beyond the
sequence is "page not found".

SEO pass: a follow-up page's canonical (and `og:url`, JSON-LD `url`) is
the overview's own public URL — never its canonical override — plus
`/page/<n>/`; indexable follow-ups follow page 1 in `sitemap.xml`.
Render dependencies: the overview's entry in `render-deps.json` is the
union of all its pages' reads (`mergeListRenderDeps`), so a new page of
the type rebuilds the whole sequence. The `link-resolve` variant
partition applies as everywhere: a query only matches pages of the
overview's variant, and the follow-up pages are the overview's, in its
variant. The quality audit fetches the published pages; the links
check probes the pager's links on page 1 against the staged build like
any other same-site URL.

### Breadcrumbs (#1142)

The `breadcrumbs` source reads the page tree at render time, so a move or
a renamed short title reaches every trail on the next render, and the
page-tree render dependency rebuilds every page that shows one. The home
page is not a parent in the tree, yet every trail starts there: the
source prepends `site_defaults.home_page_id` unless the chain already
holds it. A variant page's trail starts at the home page's version in
that variant (same `link-resolve` group); a variant without one shows no
home crumb (never the other language's page). Crumbs other than the last
are `is_ancestor`, the last `is_current`. Label crumbs with
`{{short_title}}` — the home page's short title is the "Start" crumb, so
it is translated with the home page.

**Through a term's overview page (#1754).** A breadcrumbs field that names
a vocabulary (`list: "caelo:list/<id>"`) leads through the overview page
of the rendering page's first term in it that has one: the term entry's
own `landing_page`, else its nearest parent entry's (a "Technical"
category without a page under "SEO" with one). Then the trail is the
overview page's own trail plus the page: Home → Topics → SEO → Article,
for an article filed under `/blog/`. A page the page tree already puts
below the overview page keeps its tree trail; an overview page the build
does not ship, one in another language than the page (the home crumb's
rule), or a term without one leaves the tree trail as it is. The
vocabulary list is a render dependency, so setting a term's overview page
rebuilds the pages that show such a trail; the JSON-LD follows the visible
trail as always.

Like every generated page entry (queries, `children`, `siblings`,
`term_pages`), a crumb names only a page that is in the build being
rendered (preview: published in the draft view), because every crumb but
the last links its page (#1598). A draft ancestor, or a draft home page,
is left out, and the walk climbs on through it: Home → Docs → API (draft)
→ Auth shows as Home → Docs → Auth, still the page's path. The crumb is
dropped, not shown as text: the JSON-LD below can name a crumb without a
URL only in the last position, so a text crumb would split the visible
trail from the structured data, and every template that writes
`<a href="{{link}}">` would ship an empty link. The rendering page itself
always shows (a draft in the editor preview too). Publishing the ancestor
changes the page tree, so the next build re-renders every trail. These
links are stored nowhere, so the stored-reference check (`check_links`,
the reference gates of Stage and Publish live) cannot see them: the
resolver is what keeps them off pages the build does not ship.

The render records the trail (`ListPageContext.breadcrumbTrail()`), and
the SEO pass emits a `BreadcrumbList` JSON-LD from it with each crumb's
short title and public URL (`breadcrumbJsonLdItems` + `renderSeoHead` in
`shared/src/seo.ts`; the generator's `seo-pass.ts` and the preview's
`preview-breadcrumbs.ts` build the items alike), so it names the same
crumbs as the visible trail. A page that shows no trail gets none; a
trail page without a public URL (in the editor preview of a draft: the
page itself) is left out of the JSON-LD. The 404 page never carries one.

A breadcrumb module:

```html
<nav aria-label="{{site_text.breadcrumb_label}}"><ol>
  {{#crumbs}}<li>{{#is_current}}<span aria-current="page">{{short_title}}</span>{{/is_current}}{{^is_current}}<a href="{{link}}">{{short_title}}</a>{{/is_current}}</li>{{/crumbs}}
</ol></nav>
```

with the field `{name: "crumbs", kind: "list", listType: "links", bind:
"source", source: {kind: "system", name: "breadcrumbs"}}`.

Plugin sources (they replaced the manifest's `dataLists`): a plugin
declares `listSources: [{ name, label, description, node: NodeDef }]`
and names a `listSourcesOperation` (grant `list_sources`). The node is
data only — no children, no source, no `module` / `term` fields. The
operation takes `{ pageIds, pageUrlStyle }` and returns
`{ sources: Record<pageId, Record<name, { id, values }[]>> }`; the host
(`plugin-host/src/list-source-resolution.ts`) calls it once per preview,
and in a build once per 1000 pages (#1729, `render-points.ts`), and
checks the answer before anything renders: only pages that were asked
about, only names the plugin claimed, at most 500 entries per page and
source, ids that are stable tokens (`[A-Za-z0-9_.:-]{1,128}`, unique),
values valid for the node's fields and no undeclared key, at most 4 MiB
serialized per call. A violation throws (in a preview and in a build); a
failing call is reported as `plugin-render-failed:<slug>` in a preview
and throws in a build. Then every value, the plugin's own and a
translation overlay's, is checked for the page (#1729,
`plugin-host/src/plugin-values.ts`, for every plugin): `text`, `select`
and `icon` are HTML-escaped, `richtext` must be prose (`p`, `a`,
`strong`, `em`, `ul`, `ol`, `li`, `h2`-`h6`, `blockquote`, `code`, `br`,
`span`, no `on*` or `style`), a `link` keeps to https, http, mailto, tel,
a relative URL or a `caelo:` reference, and `media` must be a library
image. A refused value is never cleaned: the spot stays raw and the
render records `plugin-value-refused:<plugin>.<source>.<field>:<rule>`,
which the preview lists and Publish live refuses (the rest of the source
still renders). The entries reach `forPage` as `pluginSources`. A
runtime-installed plugin answers through its `$listSources` reserved
entry, with read-only access to its private storage. A section name no module
field declares but an installed plugin does (`{{#language_links}}`)
reads that plugin source too; module fields always win. Names of an
installed-but-inactive plugin render `list-source-unavailable:<name>
plugin=<slug>`.

**Declared sources (manifest format 2, epic #1893).** A source with
`from` is data, not code: no `listSourcesOperation` runs. The host reads
the plugin's own table (or configuration) with one statement per source
and batch of pages (`plugin-host/src/page-data/read.ts`), keyed by page,
group or site, at most `max` rows per key; a cut at `max` is a Stage
warning. The values pass the same checks as an operation's
(`plugin-values.ts`); a page link to a page the build does not ship is
dropped. The editor preview and `preview_list_source` read the draft view
(the chat's pending rows where the table has a draft), a build the live
rows. A top-level section over a source whose table has no draft becomes a
region the plugin-data tick refreshes between releases. A long source shows
in windows, its first entries open (`{{#name.first_N}}`) and the rest
collapsed in a `<details>` (`{{#name.after_N}}`, §8 "Windows"); the source is still read once,
and every entry up to its `max` is in the HTML. Details:
[plugin-page-data.md](./plugin-page-data.md).

## 7. Module field kind `list`

Replaces `text-list` and `link-list` (`module-list` stays: it composes
modules, lists carry data).

```ts
{ name, label, kind: "list",
  listType: string;                       // list type slug
  bind?: "local" | "shared" | "source";   // default "local"
  list?: string;                          // shared: caelo:list/<id>; fixed for every placement when set
  source?: SourceDef;                     // bind: source
  paginate?: { per_page?: number; follow_ups?: "index" | "noindex" }; // §6 "Pagination"
  min?: number; max?: number;
  default?: ListItem[] | string;          // local: items; shared: caelo:list/<id>
}
```

Value per placement (content instance value or chrome placement default):
`local` → `ListItem[]`; `shared` → `caelo:list/<id>` when the module did
not fix `list`; `source` → `Partial<PageQuery>` overrides within the
source's `editable` knobs. A shared field with neither `list` nor a value
renders the loud marker `list-unbound:<field>`.

Validation is split: the module field schema (`content.ts`) checks the
shape — the binding's parts fit together (`source` only with `bind:
"source"`, `list` only on shared fields or as a `page_terms` vocabulary,
a local default is entries, a shared default a list reference) — while
whether entries fit the named list type needs the type, which is stored
data: the module and content ops validate that with `validateListItems`
(and assign entry ids) on write. Rendering reports a type that is gone
as `list-type-missing:<slug>`; a `bind: "source"` field renders without
reading its type.

When the AI decides local vs shared (tool descriptions + skill carry it):
only this module, flat → local; needed in more than one place, navigation
of the site, edited by people without module context, or assigning pages
(vocabulary) → shared. `lists.promote_local` turns a local list into a
shared one and rebinds the field in one call.

Shared fixes the DATA, not the DOM (epic #1371): each list is rendered
once per page. A header iterates its menu field once — one `<nav>`
serves every width, the interaction kit's `mobile-nav` collapses it —
and a footer binds its own short list instead of the whole menu. The
structure check reports a list rendered twice on one page
(`structure/repeated-render`, docs/quality-checks.md), and the module
write tools hint at a field iterated twice or a shared list two modules
show where one is chrome.

Neither the HTML extractor (`ops/content/extract-module-lists.ts`, run by
`modules.create` / `modules.update` when no fields are passed) nor
moduleize (`ai/moduleize.ts`) ever mints a list type: types are
site-wide stored data whose writes need `content.structure`, the
extractor is a pure fallback and moduleize is a structured-output call
without tools. Both make repeated siblings ONE local list field of a
shipped type (moduleize by instruction, checked on its output; the
extractor by rule) — plain-text `<li>` (or 3+ same-class `<p>` / `<span>`) →
`texts`, link rows (3+ `<a>`, or `<li><a>`) → `links`, entries with one
level of sub-lists → `menu` — and leave entry ids to the module op.
A group no shipped type holds (cards of image + heading + text, entries
whose markup differs) keeps scalar fields; moduleize keeps a hinted
custom-type list field and takes its entries from the hint. The
authoring AI that wants such a collection editable creates the type
first (`upsert_list_types_many`) and authors the field, or makes the card
its own module and the section a `module-list`.

## 8. Template syntax

`packages/shared/src/template-engine.ts` keeps its Mustache-subset
grammar, the loud-raw invariant and raw (unescaped) substitution. List
sections are parsed with balanced matching, so a children name may repeat
inside itself.

Raw, but never structure-changing (#1748): an entry's value (any value
the engine substitutes) may hold its own balanced inline markup and
entities, but nothing that changes the markup around its placeholder: a
`<?` or `<!--` in element content, a `</template>` it did not open, a
quote inside the attribute it sits in. A list write that would store such
an entry for a module that renders the list is refused with the entry,
the spelling and the fix (`&lt;` for a `<` meant as text); one stored
before renders as written and fails as `value-breaks-markup:<field>[<entry
id>].<key>:<rule>`, which the preview lists, a Stage records and Publish
live refuses (`docs/quality-checks.md`, check `render`).

| syntax | meaning |
|---|---|
| `{{#f}}…{{/f}}` | iterate list `f` (any binding); over a non-list value: conditional (unchanged) |
| `{{^f}}…{{/f}}` | inverted: renders when the list is empty or the value is absent/false |
| `{{#f.first_N}}…{{/f.first_N}}`, `{{#f.after_N}}…{{/f.after_N}}` | a window over list `f` (N = 1–999): the body once when the first N entries / the entries after them exist (`{{^…}}`: when none do); inside it `{{#f}}` iterates only the window (below) |
| `{{#kids}}` inside an entry | iterate that entry's children (name from `children.name`) |
| `{{#items}}` inside a source node | iterate the generated entries |
| `{{>recurse}}` | inside a children section of a recursive type: render the current entry's children with the enclosing section's block (bounded by `max_depth`) |
| `{{x.y}}` | dot access into compound values (`link`, `media`, `date`, `icon`, `props`, `page`); a module field of kind `link` reads the same outside any list (`{{cta}}`, `{{cta.href}}`, `{{cta.target}}`, `{{cta.title}}`, #1433) |
| `{{>f}}` inside an entry | render the entry's `module` field |
| `{{#is_<node>}}` | true when the entry's node kind is `<node>` |
| `id node index depth first last` | system values (`index` 0-based, `depth` 1-based) |
| `is_current`, `is_ancestor` | from `current_from` and the page being rendered |
| `has_<children>`, `count_<children>` | per children / items list |
| `{{page.title}}`, `{{page.props.x}}`, `{{#page.terms.tags}}` | the page being rendered (any module) |
| `{{#page.props.authors}}{{title}}{{/page.props.authors}}` | the pages a `page` property names, in order, as page-shaped entries (#1754) |
| `{{site_text.<key>}}` | the site text with that key in the rendering page's variant (any module, #1142) |

**Windows: newest open, the rest collapsed (epic #1893 decision 10,
`lists/windows.ts`).** A long list keeps every entry in the HTML (crawlers
and LLMs read no script output) but shows only the first ones open. A
window section names part of any list a section iterates (a module list
field, a plugin's source, a query, `page.terms.tags`, an entry's
children): `f.first_N` the first N entries, `f.after_N` the entries after
them. It renders its body once when its part holds entries, so the wrapper
around the older entries appears only when there are any, and inside the
body `{{#f}}` iterates only that part, with `index`, `first` and `last`
counted inside it. No script is needed: `<details>` opens by itself.

```html
{{#comments.first_10}}<ol>{{#comments}}<li>{{text}}</li>{{/comments}}</ol>{{/comments.first_10}}
{{#comments.after_10}}<details><summary>{{older_label}}</summary>
  <ol>{{#comments}}<li>{{text}}</li>{{/comments}}</ol></details>{{/comments.after_10}}
```

The split is the template's, never the data's: the list is resolved and a
declared plugin source read once whatever windows its sections take, and
a cap is reported for the list (a plugin source at its `max`, a query at
50), never for a window. A window over a plugin source's region-capable
section becomes a region of its own (docs/plugin-page-data.md §2). A
window over a field that is no list is a path the field cannot answer
(`modules.create` refuses it). The write hint and the Stage check for a
list rendered twice count the entries a window writes, so `first_10` with
`after_10` is one render.

Lookup inside an entry: the entry's own keys first, then the enclosing
entries outwards, then the module's fields. A key found nowhere stays raw
and pushes `field-not-declared:<f>.<key>` (`<f>` = the module field the
outermost section iterates). A declared but empty entry field is empty,
never looked up further out.

A dotted path whose head exists and whose rest does not (`{{link.nope}}`,
`{{cta.label}}` on a `link` field, `{{title.text}}` on a text field) stays
raw too, but it is no copy: it pushes `field-path-unknown:<path>`, a path
into a `link` field with no value pushes `field-value-empty:<path>`, and a
`link` value of no link shape `field-value-malformed:<field>` (#1433). All
three show in the preview's missing list and block Publish live, unlike
`field-not-declared`, because an unknown `{{name}}` can be literal copy. A
Stage goes through and reports them (#1604): staging shows the raw
placeholder, the Stage's audit names each one (`render/*`), and Publish
live refuses the build until they are repaired.
`modules.create` and `modules.update` refuse the first kind at write, with
the form that works; inside a list section only the render knows the keys.

**A page property the page's own type does not declare (#1561).** One
module often sits on pages of several types: a help-page head that shows
its review date with `{{#page.props.stand}}…{{/page.props.stand}}` is
placed on the home page too. What `{{page.props.<name>}}` (and
`{{props.<name>}}` on a page-shaped entry) reads there depends on the
site's other page types (maintainer decision 2026-11-24,
`lists/page-props.ts`):

- **Another page type declares `<name>`:** the property is absent, exactly
  like a declared property without a value: its section renders nothing,
  an inverted section `{{^page.props.<name>}}` renders its body,
  `{{page.props.<name>}}` is empty, and a path into it reads the empty
  value of that declaration (`{{page.props.cta.href}}` is empty for a
  `link`). No marker, no finding: the module needs no guard field. When
  several types declare the name with different types (`cta` a link on
  one, text on another), the absent value is empty on every path any of
  them has. A `select` property's option flag (`{{#page.props.layout_wide}}`
  for `layout`, §2) is true on a page of its own type when selected, and
  false where the page's type lacks the property.
- **No page type declares `<name>`** (a typo, or a property that was
  removed): never falsy. The tag or the whole section stays raw and
  pushes `page-prop-unknown:<name>`, a path through it names the
  property, not the key after it. Like `field-path-unknown` it shows in
  the preview's missing list (and `inspect_page_render`'s next steps),
  a Stage ships the spot as the preview shows it and records it, the
  audit files `render/page-prop-unknown` (fix: `list_page_types`, then
  `update_modules_many` or `upsert_page_types_many`), and Publish live
  and a production build refuse it, so the raw placeholder never reaches
  visitors. The write tools do not refuse the name: the page type may be
  created after the module.

The lookup reads only the loaded page types (every page type of the site
is in the render data, in the preview and in a build), never a page.
Changing a page type rebuilds the whole site, so no render dependency
tracks it.

**A `{{page.*}}` key or path the page cannot answer (#1717,
`lists/page-paths.ts`).** The page object has a fixed set of keys (`id`,
`title`, `short_title`, `link`, `published_at`, `updated_at`, `summary`,
`image`, `page_type`, `props`, `terms`, `is_current`, `is_ancestor`), and
each value answers fixed paths (a `link` its `href`, `target`, `title`; a
`media` its `url`, `alt`, `width`, `height`; a `date` its `formatted`).
Anything else is a broken placeholder, never copy, so it fails like an
unknown property: `page-key-unknown:<key>` for `{{page.titel}}`, and
`page-path-unknown:<path>:<type>` for a path the value at `page.<path>`
cannot answer (`{{page.props.stand.formatted}}` on a `text` property is
`page-path-unknown:props.stand:text`) or a value with no text used as a
tag (`{{page.props}}`, `{{page.terms.tags}}`). The `<type>` is the page
key's, the property's declared type (`link|text` when page types
disagree), or the kind of a value further down. The tag or section stays
raw; the preview lists it, the audit files `render/page-key-unknown` /
`render/page-path-unknown` (fix: `update_modules_many`), and Publish live
refuses the build. Outside a page render (no rendering page) `{{page.*}}`
keeps `field-not-declared`. On a page a list iterates (a query, the
breadcrumbs, the children) `{{props.<name>…}}` gets the same
`page-path-unknown:props.<name>:<type>` and repair (#1727); a wrong path
into such a page's `link` (`{{link.label}}`) stays `field-path-unknown`,
like any link field's.

Details the table leaves open:

- `items` is reserved: on a node without a source it is an empty list, so
  a block shared by mixed node kinds needs no `{{#is_<node>}}` guard.
- `is_current`: the entry's `current_from` link resolves to the rendering
  page (same page id, or the same resolved URL without query / fragment
  for literal hrefs). `is_ancestor`: some descendant entry is current or
  an ancestor, or the entry links a page above the rendering page in the
  page tree. Nodes without `current_from` (a column) are never current
  but can be ancestors.
- `{{>recurse}}` renders the innermost iterated entry's stored children
  with the block of the section that iterates it, so one block draws a
  tree of any depth; the depth is bounded by the stored data, which
  validation bounds by `max_depth` (≤ 8).
- `{{>f}}` for an entry's `module` field asks the caller's partial
  resolver for key `list:<moduleField>/<itemId>/<f>` with the ref; the
  nested renderer resolves it through its usual depth / cycle guards and
  attributes failures to `<moduleField>[<itemId>].<f>`.
- Media render as their reference (`caelo:media/<id>`); like page links,
  references resolve in the finished HTML through the page's link
  resolver. `{{f.formatted}}` uses `Intl.DateTimeFormat(siteLanguage,
  { dateStyle: "long", timeZone: "UTC" })`.
- Query and system entries expose `id`, `index`, `first`, `last`,
  `depth` (always 1) and `is_ancestor` besides the page keys.
- Values are data: every value the section pass pastes is wrapped in the
  engine's sentinels (#1053), so `{{…}}` inside content stays literal.

New markers: `list-pagination-conflict:<field>` and
`list-pager-missing:<field>` (§6 "Pagination"), `list-unbound:<field>`, `list-missing:<listId>` (and
`list-missing:<listId>/item/<itemId>` for a term whose vocabulary entry is
gone), `list-type-missing:<slug>`, `list-source-unavailable:<name>
plugin=<slug>` (`plugin=unknown` when no installed plugin declares the
name), `list-malformed:<field>[<path>]`, and
`site-text-missing:<key>` / `site-text-duplicate:<key>` for a key no
`site-texts` entry carries or several do, and
`list-context-unavailable:<field>` / `…:page` / `…:site_text` for a list,
`{{page.*}}` or `{{site_text.*}}` rendered by a caller that passed the engine no list context (never
legitimate output). The template keeps the section raw in each case.

## 9. Translation: core enables, the plugin translates

Core has no locale concept and no "translatable" flag (epic #380). It
provides five neutral hooks:

1. **Addresses** (`packages/shared/src/lists/address.ts`): every stored
   value has a stable string address:
   `list/<listId>/item/<itemId>/<field>`,
   `instance/<contentInstanceId>/<field>/item/<itemId>/<itemField>`,
   `page/<pageId>/props/<field>`, `list_type/<typeId>/node/<node>/<field>`,
   `source/<name>/item/<entryId>/<field>` (a plugin list source's entry).
2. **Definition extensions**: a plugin manifest declares `listExt:
   { field?: JSONSchema, node?: JSONSchema }` (the safe subset tool
   schemas use; no grant — core never interprets it); values live under
   `ext.<pluginSlug>` on list-type field and node definitions and on
   page-type properties. `list_types.upsert_many` and
   `page_types.upsert_many` validate them against the RUNNING plugin's
   schema (`plugin-host` `activeListExt`, `admin-core/src/lists/ext.ts`).
   With the plugin not running (inactive, disabled, unknown) they stay as
   inert data: a write that keeps them unchanged passes, one that adds or
   changes them is refused with "activate the plugin first";
   `list_types.list` / `get` name inert attributes in `inertExt`.
   A plugin list source's node fields may carry another plugin's attribute
   too, in the manifest (hook 3, #1323); core reads only whether it is
   there.
3. **Composition point `list-resolve`**: before a build (and per preview)
   the host asks every plugin that answers it for an overlay per output
   variant: `{ [variant]: { values: Record<address, unknown>; hidden: address[] } }`.
   The resolver applies the overlay of the rendering page's variant
   (from `link-resolve`'s page variants). An overlay can replace values
   and hide entries; it cannot add, remove or reorder entries (enforced by
   the resolver: unknown addresses are dropped and reported as plugin
   errors). Wiring (`plugin-host/src/list-resolve.ts`): a plugin names a
   `listResolveOperation` (grant `list_resolve`), called with
   `{ variants, scope? }` (plugin-sdk `listResolveArgs`) as a read-only
   render invocation in the render's scope (a chat's preview sees the
   chat's plugin storage). The editor preview (#1223) asks for the
   rendered page's variant only, with `scope = { listIds,
   contentInstanceIds, pageIds }` — every shared list, the instances the
   page renders, and the pages whose `props` it can show
   (`shared/src/lists/overlay-scope.ts`) — so the answer costs what the
   page costs; a page that renders no list field and reads no `page.*` /
   `site_text.*` asks nothing. A build (#1307, the generator's
   `list-overlay-batches.ts`) asks the same way per page batch, once per
   variant of the batch's pages, with the union of their scopes: the
   shared lists and the pages a query or system source generates are asked
   once per variant and kept for the build, the batch's instances and own
   pages per batch, and every call of one build carries one pass id
   (`invocation.buildPassId`, #1843: never a `renderId`, which marks an
   editor preview and its time budget) so a plugin reads its
   scope-independent rows once per build. A build never asks without a scope; only a list's source preview
   (`lists.preview_source`) still does (the whole site). A scoped answer must hold the
   whole-site answer's values for every address in the scope (it may
   hold more). Both pass the merged overlays as `ListRenderData.overlays`
   (with `overlaySources`, who sent what). An
   answer for a variant that was not asked about, two plugins setting one
   address, or more than 16 MiB throws. After the render the preview and
   the generator hand `overlayIssues` to `reportListOverlayIssues`: one
   `plugin_errors` row per plugin (phase `render`, class `plugin`), shown
   in `list_plugins` / Settings → Plugins — never a reason to switch the
   plugin off (#1008).
   **Overlay values are plugin values** (#1729): each is held to its
   field's rule (`pluginOverlayValue`, `shared/src/lists/resolve.ts`;
   [`dev/external-plugin-brokers.md`](./dev/external-plugin-brokers.md)
   §4.5). A rich text overlay that breaks the prose rule passes when its
   texts fit the places of the core value stored at its address — the
   same number of texts and attributes, in order (#1819, #1821 review):
   the host rebuilds the core value's markup with the overlay's texts,
   escaped (`onSourceMarkup`, `shared/src/markup-segments.ts`), so only
   core's bytes reach the page and the value meets core's structure check
   (#1748) like the core value; a core value with `<script>`, `<style>` or
   `on*` frames no plugin text, and anything else is refused as before.
   Core's segment helper (`segmentMarkup` / `rebuildMarkup`, re-exported
   by the plugin SDK) is what lets a translator change only the words: it
   reads the tree a browser builds and splits markup into its readable
   texts — Text nodes outside script, style, raw-text and template
   content; `alt`, `title`, `aria-label`, `aria-description`,
   `placeholder` on real elements; in SVG the `<title>`, `<desc>`,
   `<text>` / `<tspan>` content and `aria-label` — each with a stable id
   and the element or attribute it sits in, and copies everything else
   byte for byte.
   international-site sends no `page/<id>/props/…` overlay since #1819: a
   language version's properties are that page's own fields, which it
   translates with the page (`translate_variant`); the point still takes
   page property overlays from any plugin, under the same rules.
   **Plugin list source entries** (#1323,
   `plugin-host/src/list-source-overlays.ts`) have no stored value and
   belong to another plugin, so a contributor cannot read them. A source
   offers a field to a contributor by marking it `ext.<contributorSlug>`.
   `resolveListSources` then asks that contributor with
   `scope.sources` (the marked fields' values only) and applies the
   answer per page variant, by `source/<name>/item/<entryId>/<field>`, in
   every render path. An answer can replace a marked field's value and
   nothing else: no entry is added, removed or hidden, and a refused value
   goes to `plugin_errors` like any other. Outside a render (tools, audit,
   worker) the contributor reads the same values through
   `lists.plugin_source_texts`, in its chat's view. A source with marked
   fields promises one entry id means one entry on every page.
   **Plugin list types**: a manifest may ship `listTypes` (slugs start
   with `<pluginSlug>-`, grant `list_types`). The host stores them through
   `list_types.sync_plugin_types` (system-only; the same checks as
   `upsert_many`) each time the plugin loads; `list_types.plugin_id`
   (migration 0357) records the owner. Such a type is available exactly
   while the plugin is (`plugin_list_type_available`, like a plugin's
   skills): every list read and render leaves it out otherwise, and a
   person or the AI cannot change or delete it (`ownerPlugin` in
   `list_types.list`). Uninstalling the plugin keeps the type as a site
   type (`ON DELETE SET NULL`) so the operator's lists survive.
4. **Change journal** (#1267, `docs/dev/state-and-changes.md`): every
   committed list, list type, page type, page and term change is a
   journal row with its chat branch; a snapshot row names the snapshot it
   replaced, so a consumer diffs the two states — `diffListItems` gives the
   per-entry `added | updated {fields, before} | moved | removed`. A plugin
   follows them through the content feed's draft subscriptions (#1843,
   docs/content-feed.md: lists come with their entries and ids; the
   `change_journal` and `cms_admin` grants). Plugins read list data through the
   named ops of the `lists` read domain (`lists.list` with
   `includeItems`, `lists.get`, `list_types.list` / `get`,
   `page_types.list` / `get`) and `pages.list_shared_content`
   (`listInstances`: which pages each local list is placed on — for
   given instances with `listInstanceIds`, or for the instances on given
   pages with `listPageIds`, so a consumer asks about what a change
   names, #1269; and the shared content some pages show with
   `onPageIds`: the layout placements and the shared instances placed on
   those pages, so a Stage-audit batch asks about its own pages, #1632).
   A plugin reads rows of its own tables that a change names by
   `anyOf: { id: [...] }`.
5. **Audit contributions** (#1843): a plugin's page findings are answers
   of its content-feed handler (`findings`, each naming one of the call's
   pages), stored per page; its checks across pages are one call per
   Stage audit (`siteAuditOperation`, a render invocation on the main
   line — what the staged build was rendered from):

   ```ts
   // args (PluginSiteAuditArgs): the published pages of the staged build
   { pages: { pageId: string; path: string }[]; runId: string; pageUrlStyle: "directory" | "no-extension" }
   // returns (pluginSiteAuditAnswer, at most 499)
   { findings: {
       rule: string;                         // ^[a-z][a-z0-9-]{0,59}$, e.g. "translation-missing"
       severity: "error" | "warning" | "info";
       pageId?: string;                      // one of the pages passed in; absent = site-wide
       message: string;                      // ≤ 1000, "Label: what is wrong — what to do"
       fix?: { tool: string; hint: string }; // the AI tool that fixes it, ≤ 80 / ≤ 500
     }[] }
   ```

   Core files each finding as `plugin.<slug>/<rule>` in the same report as
   its own checks (`quality/checks/plugin-findings.ts`); an `error` blocks
   Publish live until fixed or accepted by the Owner. A failing call, a
   malformed answer or a page outside the staged build fails the audit
   loudly. Details: `docs/quality-checks.md` → *Plugin contributions*.

`international-site` builds on these: the `translate` attribute, its
branch-aware storage, the change handling table (added → `missing`,
source changed → `needs_update`, moved → nothing, removed → `orphaned`
and garbage-collected after the removal is live, link target without a
variant → entry hidden + finding, query nodes scoped by variant), its AI
tools (`translate_chrome`, `apply_translations` with `kind: "addresses"`,
`set_list_item_visibility`, `list_translation_status`), its
`site_audit` contribution and the "Languages" tab in the list editor
(`/content/lists/[slug]/languages`). See
`packages/plugins/international-site/README.md`.

## 10. Rendering, preview, builds

- `packages/shared/src/lists/resolve.ts` exports
  `createListRenderContext(data, { dormantPluginSources })` and
  `resolveListField(field, value, pageCtx, holder)`.
  `ctx.forPage(pageId | null, { linkResolver, pluginSources })` returns
  the `ListPageContext` the template engine takes as
  `RenderTemplateInput.lists` (with `listHolder: { contentInstanceId }`
  naming the stored instance a local list belongs to); the composer takes
  it as `ComposeInput.lists` and threads it to every placed, nested and
  chrome module.
  The context is built once per preview / per build from batch-loaded
  data (`ListRenderData`: list types, lists, page index for queries,
  media index, vocabulary index, plugin sources per page, overlays per
  variant) and cut per rendering page (`ctx.forPage(pageId)`), the same
  way `SiteLinkIndex` works. Everything after loading is pure and sync.
- Preview composer and static generator build the context identically;
  the preview loads the draft overlay of lists, list types, pages,
  properties and terms.
- Render dependencies: the per-page context records `lists` (ids),
  `listTypes` (slugs), `queries` (normalised filters) and `pageTree`,
  lazily — only what the render reached. The generator writes
  `render-deps.json` (`lists/render-deps.ts`) into the build directory
  and next to the target's builds (`<outDir>/render-deps.json`, merged
  across incremental builds):

  ```json
  {
    "version": 4,
    "pages": { "<pageId>": { "lists": [], "listTypes": [], "queries": [{ "pageType": "article", "terms": [], "parent": null, "refersTo": { "property": "authors", "pages": ["<pageId>"] } }], "pageTree": false, "pages": [] } },
    "index": { "<pageId>": { "pageType": "article", "terms": [], "parent": null, "refs": { "authors": ["<author id>"] }, "title": "…", "shortTitle": "…", "inBuild": true } }
  }
  ```

  An incremental build (`deploy.trigger` with `changedPageIds`,
  `changedListIds`, `changedListTypeIds`) adds every page whose deps intersect the
  change: a changed list or type, a page whose filter attributes before
  (the file's `index`) or after match a recorded query — `refs`, the pages
  each `page` property names, included, so an article that starts or stops
  naming an author rebuilds the author's page (#1754) — every page whose
  render showed a changed page as an entry (`pages`: the named authors, the
  crumbs, the children), and every page-tree reader when a changed page's
  title, parent or build membership changed. Without a deps file, or with
  one of an older `version`, the build renders every page.
  A list-domain write whose audit row names no entity, and every page
  type write, rebuild every page.
- Limits: depth ≤ 8, ≤ 500 entries per list, ≤ 50 per query (per page
  of a paginated list, §6 "Pagination"), embedded
  module recursion limited by the nested renderer's existing depth guard.
- Interaction: modules use the interaction kit (`data-caelo-ui`, e.g.
  `mobile-nav` with the markup in `INTERACTION_MARKUP_CONTRACT`); there
  is no built-in menu renderer.
- Listed pages (#1759): `ListPageContext.listedPages()` returns the pages
  the render's page queries showed, in the order shown (the paginated
  list's current slice when the page has one, else every query list's
  entries, each page once). The structured-data pass hands them to plugins
  as `StructuredDataPage.listed`, so an overview page's `ItemList` names
  the pages it shows, in their order (the `seo` plugin lists the first 50).
- Overlays: refused overlay entries (unknown address, a structural
  `module` / `term` value, a value failing its field) are collected on
  the context (`overlayIssues`); the preview and the generator report
  them to the sending plugin's error channel (`plugin_errors`, §9.3).

## 11. Draft, snapshots, integrity

List types, lists and page types are entities with draft overlay,
snapshot, `version` for optimistic writes and entity locks, like content
instances. Properties and terms are part of the page snapshot. Reference
integrity (#724, `links/reference-integrity.ts` + `reference-lists.ts`)
follows lists the way they render — a module's `list` field renders its
shared list (and that list type's source defaults) on the module's pages,
an entry's `module` field renders that module there, a vocabulary renders
on the pages carrying its terms — and checks there: `caelo:list/<id>`
(field `list`, defaults, placement values, `page_terms` vocabularies →
`references/missing-list`), `caelo:term/<listId>/<itemId>` (page terms,
query `terms` in entries, list type source defaults and `source` field
values, `term` field values in entries and page properties →
`references/missing-term`), embedded modules (`references/missing-module`)
and page / media references inside shared and local entries and page
properties. A break blocks Stage and Publish live with a concrete fix
(`patch_list_items_many`, `update_pages_many`, `set_page_module_content_many`,
`update_modules_many`, `upsert_list_types_many`). A list nothing renders ships
nowhere and is not reported. A list that is still bound cannot be deleted
(the error names the modules); the integrity check catches what a race
between branches lets through. In a migration chat a list write keeps a
link to a page the import run will still build literal and records it
against the list (`import_run_links`, entity kind `list`);
`imports.resolve_links` rewrites the list once the page exists. The
structure check reports two modules keeping the same links as their own
copies (`structure/duplicate-navigation`, see `docs/quality-checks.md`), and
an overview of pages kept as hand-written cards or links instead of a source
binding (`structure/manual-page-listing`, #1256): links to at least half of a
collection page type's published pages are a page query, never cards. All writes are routine (no §11.A gate).
Writing list or page types needs `content.structure`, granted by default
to every role that holds `content.write`.

## 12. Query API operations and AI tools

| op | tool | notes |
|---|---|---|
| `list_types.list` | `list_list_types` | purpose, role, nodes (compact: fields, children, sources), list count |
| `list_types.get` | `list_list_types` with `slug` | + the shared lists and local lists of the type |
| `list_types.upsert_many` | `upsert_list_types_many` | `dropValues` |
| `list_types.delete_many` | `delete_list_types_many` | refused while lists use it |
| `lists.list` | `list_lists` | filter `type`, `role`, `query`; usage: modules (`module.field`), placements, sample pages, vocabulary use, `updatedAt` |
| `lists.get` | `get_list` | draft view, humanised links, entry tree with ids |
| `lists.upsert_many` | `upsert_lists_many` | create or replace; returns `caelo:list/<id>` for binding |
| `lists.patch_items_many` | `patch_list_items_many` | `add {parentId?, position?, item}`, `update {itemId, values}`, `move {itemId, parentId?, position}`, `remove {itemId}`; always loaded (core tool) |
| `lists.delete_many` | `delete_lists_many` | refused while bound |
| `lists.merge_terms` | — (the `seo` plugin's `merge_terms`; human, plugin and system only) | merges terms of one vocabulary in one call (#1759): pages re-tagged, `term` property values on the vocabulary re-pointed (pages of the page types that declare one), a merged term's overview page becomes the kept term's or is deleted with a 301 to it, the merged terms removed; each step through the op that owns it, so a draft of the caller's branch |
| `lists.promote_local` | `promote_local_list` | module field → shared list + rebind |
| `lists.preview_source` | `preview_list_source` | what a query / system / plugin source returns for a page (below) |
| `page_types.list` | `list_page_types` | templates, properties, vocabularies, page count |
| `page_types.get` | `list_page_types` with `slug` | + sample pages |
| `page_types.upsert_many` | `upsert_page_types_many` | `dropValues`, `distinctFrom` (duplicate guard, §5); near slugs return `hints`; a `page` property's `pageType` must exist (or come in the same call) |
| `page_types.delete_many` | `delete_page_types_many` | refused while pages use it or a `page` property asks for it; a tool because the AI creates page types (§11 parity) |
| `pages.update_many` (extended) | `update_pages_many` | `pageType`, `properties`, `terms` |
| `pages.build_page` (extended) | `build_page` | `page.pageType` (required on create unless the template has one type), `page.properties`, `page.terms` |
| `pages.duplicate` (extended) | `duplicate_page` | `pageType` (omitted = the source's) |
| `imports.accept_page(s)` (extended) | `accept_import_pages` | `pageType` |
| `templates.create` / `templates.propose_update` | `create_template` / `propose_update_template` | `pageType` or `newPageType` on create (one required); `pageType` on update |

The tools take the op's own input schema (`ai/tools/_list-tool-kit.ts`),
so the JSON Schema a provider sees is generated from the shared Zod
definitions; the recursive entry tree comes out as `$defs` + `$ref`
(docs/internal/google-models.md). Module authoring tools embed list entries
inside the `fields` schema, where a root-relative `$ref` cannot resolve, so
they declare three fixed levels instead (enough for `menu`). Op error hints
that name ops are rewritten to tool names (`toolNamesIn`,
`ai/op-tool-names.ts`) — centrally, in `describeError` and for every
failed result of the tool registry's dispatch (#1264). Every list tool
repeats the alias (menus, navigation, footer links, categories and tags are
shared lists; a list only one module shows stays local); the module tools
carry the list field contract (template keys, the three bindings and their
values).

`lists.preview_source` input, exactly one of:

- `source` (a `SourceDef`) with optional `value` (the placement's overrides:
  query knobs within `editable`, or `{terms}` for `term_pages`) and
  `vocabulary` (`caelo:list/<id>` for `page_terms`);
- `list` (slug) + `itemId`: a source node stored in a shared list, with its
  saved `query`;
- `list` (slug) + `node` (+ `value`): a source node KIND of the list's type
  with the knobs an entry would store — the list editor's live preview of an
  entry being edited;
- `moduleId` + `field` (+ `contentInstanceId`): a module's `bind: "source"`
  field with that placement's value.

`pageId` names the rendering page (breadcrumbs, children, siblings,
page_terms need one; a query leaves it out by default). The answer is
`{ source, count, total, pagination?, items }` — `total` is every match
(more than `count` for a cut list), `pagination` (`perPage`,
`pageCount`, `followUps`) is set for a paginated module field, whose
`items` are page 1 — each item `{id, title?, name?, label?, slug?,
link?, published_at?, updated_at?, page_type?, summary?, is_current?}` with
links as paths. It runs the render's own resolver over
`loadListRenderData` in the caller's draft view; plugin sources are asked
per page like in the preview.

## 13. Admin UI

One area, *Content → Menus & lists* (`/content/lists`): lists grouped by
type, tree editor generated from node definitions (drag and drop, page
and media pickers, query preview, "Used in"), tab **Structure** (edit this
list's type; shows how many lists share it) and tab **Types** (all list
types and page types). Without `content.structure` both tabs are
read-only. Page settings carry page type, properties and terms. Rendered
entries carry `data-caelo-list-item` so click-to-chat attaches a chip for
the list entry, not the module. The engine stamps it on the root element
of each rendered stored entry — the first opening tag, when the entry's
markup starts with one (an entry that starts with text has no root and
stays unstamped), the same way the composer stamps `data-caelo-module-id`
on a module root:

- shared list entry: `<listId>/<itemId>`;
- local list entry of a stored placement: `instance/<contentInstanceId>/<field>/<itemId>`;
- local list entry rendered from a field default (site chrome):
  `local/<field>/<itemId>` (the module root's `data-caelo-module-id`
  names the module).

Generated entries (queries, system and plugin sources) carry none — they
are no stored entry. The Live Edit preview's in-place editing marks a
local entry's text values as `<field>.<itemId>.<key>` (a link target
`….<key>.href`), and `page_module_content.patch_fields` takes
`{ field, item, key, part? }`.
