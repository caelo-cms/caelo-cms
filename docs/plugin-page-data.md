# Plugin page data and module templates (manifest format 2)

Epic #1893 part B (#1895). A format-2 plugin does not render pages. It
declares the data its pages show (`listSources[].from`, over its own
`tables`), and it can ship ready-made modules (`moduleTemplates`) the AI
copies into the site. Core reads the data, renders it with the site's own
modules, and keeps it current between releases. No plugin code runs while
a page is built or while its data is refreshed.

The declarations themselves (fields, checks, limits) are in
[plugin-tables.md](./plugin-tables.md) §3 and §4. This page is how they
run. The render points that stay code (head and sitemap entries, content
variants, link and list resolution, share images, structured data, URL
annotations, code list sources) declare what they read instead
(`renderOwnRows`, #1880, [content-feed.md](./content-feed.md) "Own rows with a
render chunk"), so a Stage follows their data page by page too. Since #1895 it is the only way plugin data reaches a page: the
format-1 static render (`staticRender`, `metaSignature`, `bakedData`) and
its bake cache are gone, and a manifest that names `hasStaticRender` or
`bakedData` is refused with this next step.

## 1. Reading declared sources

`readDeclaredSources` (`plugin-host/src/page-data/read.ts`) is the one
reader. The editor preview, `preview_list_source` and the build all use it.

- **One statement per source and batch.** The build reads the sources a
  batch of pages shows (`apps/static-generator/src/page-data-pass.ts`:
  only the section names its modules and list types use), never per page.
- **Keys.** A page key reads the rows whose page column names a page of
  the batch; a group key the rows of each page's group; a site key one cut
  for every page.
- **Rows.** `where` constants, `order` with `id` as the tie-break, and at
  most `max` rows per key. The rows of `view: "live"` are the live
  environment; `view: "draft"` (the preview) adds the chat branch's
  pending rows for tables that have a draft.
- **A cut is reported.** The reader reads `max + 1` rows; a key with more
  shows `max`, and the Stage warns (`truncatedLists` with `pluginSource`,
  `deploy/truncated-lists.ts`), once per site source, once per page
  otherwise.
- **Long lists: everything up to the cap in the HTML, the newest open,
  the older collapsed** (decision 10). A plugin declares one source with
  the cap it can show; the module template splits it with windows
  (`{{#approved_comments.first_10}}`, `{{#approved_comments.after_10}}`
  around a `<details>`, [lists.md](./lists.md) §8 "Windows"). The split is
  the template's: the source is still read with one statement per batch,
  each row once, and the cut above is the source's, whatever windows show
  it. No script builds or reveals the older entries.
- **Values are checked** like every plugin value (`plugin-values.ts`):
  text is escaped, links keep to safe schemes. A page link to a page the
  build does not ship is dropped, never rendered as a broken link.
- **Rows the plugin imported** (`imports`) show where their import is
  released: a build reads the imports it carries, the live view what the
  live release carries, the preview every import not undone
  (`importedRowShownSql`, [data-imports.md](./data-imports.md)). A rollback
  takes them back with its release.

`resolveListSources` takes a fourth argument, `"read"` or `"skip"`: the
preview reads declared sources, a caller that renders without them says
so.

## 2. Regions

A section over a declared source whose rows change between releases
(approved comments, a rating) becomes a **region** in the built page, so
a plugin-data build can refresh it without a Publish live.

**When a section becomes a region** (`template-sections.ts`,
`regionSection`): the section is top-level in the module (not inside
another list's entry or a window), sits in element content (never in an
attribute), and iterates a source that reads a table without a draft and
has no `when`. A window over such a source (`{{#approved_comments.after_10}}`)
is a region the same way, with the source's own sections inside it kept in
its template, so a page that split its comments has two regions over one
source (the open part and the `<details>`), each re-rendered from the same
rows, and the `<details>` appears with the first older comment. Every
other section renders in place, as before.

**What the region stores.** The section's body as a template, with every
outer value it uses frozen in: page fields (`{{page.title}}`), site texts
and the module's own fields. Only the entry keys stay placeholders (the
source's fields, `id`, `index`, `first`, `last`, `depth`). A section whose
frozen values hold `{{`, `}}`, a `caelo:` reference or a region marker
renders in place instead: the re-render resolves no links.

**Markers and the stand-in.** The page is composed with an unguessable
stand-in where each region goes. Then every marker-shaped comment in the
page is neutralised (`neutraliseSourceMarkers`), and only then are the
stand-ins replaced by the wrapped regions
(`apps/static-generator/src/page-data-regions.ts`):

```html
<!--caelo-src:comments:approved_comments:<pageId>:<tplHash>-->…<!--/caelo-src:comments:approved_comments:<pageId>-->
```

**One renderer.** A region renders on its own through `renderSourceRegion`
(`shared/src/page-data-regions.ts`) at build time and on every re-render,
so the same rows give the same bytes. Region contents skip the page-level
link pass; that is why a region cannot hold a `caelo:` value. The media
pass reads them like the rest of the page, and the build gives each stored
template the same rewrite before it stores it (`MediaPass.rewriteTemplates`,
`PageDataRegions.rewriteTemplateMedia`): a site image the template names
(module HTML from before #724 keeps a literal `/_caelo/media/…` URL)
renders at its published `/_assets/…` file on every re-render, and the
build publishes it even when no row showed it yet. A plugin's row value
gets no such rewrite on a re-render: declared sources have no image field.

**Stored with the run.** `deploy_source_templates(run_id, tpl_hash,
plugin_id, source, source_digest, site_language, template)`,
`deploy_source_regions(run_id, plugin_id, source, page_id, tpl_hash,
key_value)` and `deploy_runs.source_template_run_id` (migration 1177).
`tplHash` is the first 16 hex digits of sha256 over source, declaration
digest, site language and template. A run stores every region its files
carry: the ones it rendered and, on an incremental Stage that keeps a
page's files from its base build (#1878, [dev/build-record.md](./dev/build-record.md)),
the base run's regions of that page, with their templates. A kept page's
build record names the media its regions' templates name, so the Stage
keeps publishing them. Publish live copies the staged run's
`source_template_run_id` onto the production run (`deploy-promote.ts`).

**Incremental Stages** follow page data by its keys: a page records, per
source it shows, `pluginSource:<plugin>/<source>` and the key its rows were
read by; the Stage's drain reads the key columns of the changed rows of a
source's table and names the same keys, so an approved comment builds its
page and no other (`plugin-host/src/page-data/stage-keys.ts`). A change
whose earlier key the row cannot show (a row deleted for good, a changed
key column), a site-keyed source and an import the Stage stamps name the
whole source. An update of only columns no source of the table reads (its
key, `where`, `order` and fields) names nothing (#1880): a translation's
status changes no language switcher.

**Fingerprint.** A region counts in the page's plugin fingerprint, never in
its body digest (`content-fingerprint.ts`): a refreshed region moves the
page's `<lastmod>`, and the plugin-data build brings the live sitemap and
feed entries of that page up to date.

## 3. Keeping regions current

**Marks.** The `page-data` journal consumer
(`admin-core/src/plugin-data/page-data-marks.ts`,
`plugin_data.drain_page_data`, drained by the plugin-data tick) reads the
main-line changes of tables behind region sources. It maps each changed
row to its key value and the key value to the live pages whose regions
show it (`deploy_source_regions` of the live runs' template runs; a site
key marks every region of the source), and marks them in
`plugin_data_stale_pages` with source `page-data`. A new consumer, or one
behind the journal's horizon, marks every live region page once. A row
deleted for good names no key and marks nothing (a soft delete does).

**Re-render (#1155, the plugin-data build).** Nothing reaches production
except a human Publish live (#1154), with one exception: the plugin-data
build, which puts changed rows into the live HTML and publishes nothing
else. `runPluginDataBuildIfDue` (`plugin-data/worker.ts`) is the one entry
point; the scheduler tick (`core:plugin-data-build`) calls it every 5
minutes. It drains the marks and runs `deploy.build_plugin_data`
(`plugin-data/build.ts`), which takes every pending mark into one build.
For each marked page it finds the page's regions in the live files and
asks `page_data.render_regions` (`plugin-host/src/page-data/live-regions.ts`)
for their new text: the stored template, the live rows (`view: "live"`),
and page links from the live build's routing manifest, so a region links
only pages the live build ships, at the paths it shipped them (#1495).
Only the bytes between the markers change.

It does not run the generator: `main` holds staged, unpublished and
live-written changes, and drafts sit on the shared draft branch. The input
is the build that is live (the newest succeeded run on the production
target: a Publish live, a rollback or an earlier plugin-data build), read
back through the provider's publisher:

| Provider | Reads the live files from | Publishes |
|---|---|---|
| self-hosted | `<outDir>/builds/<build_id>/` | a copy as `builds/<runId>/`, mirrored into `current/` |
| gcp | the live static bucket | the replaced objects (keeping their Content-Type), then the live manifest |
| gcp-firebase | the live channel | a new version: the live version's config verbatim, every file by its hash except the replaced ones |
| aws, azure | not implemented (their publishers are stubs, #749 / #750) | — |

The result is a deploy run with `build_kind = 'plugin_data'` and
`base_run_id` = the live run, audited as `deploy.build_plugin_data`. When
no region changed, it publishes nothing and records no run. "When did a
human last publish" skips plugin-data runs. The build is refused
(`blocked`) while the live build was rendered by another Caelo version,
and the publisher refuses when the live release is not the one the live
run recorded. No quality gate and no SEO gate apply: the template the
audited build stored renders into the region it already carried, with
more or fewer rows; the only `<head>` change is an article page's
`article:modified_time`.

Publish live of a Stage built before a plugin-data build, and a rollback,
can take rows out of the HTML again. `deploy.promote` (`rewindBakesToRun`)
and `deploy.rollback` (`forgetAllBakes`, `plugin-data/stale-pages.ts`)
make those marks pending again, so the next tick renders them.

**A region waits** (keeps its published bytes, and its page's mark stays
pending until the next Publish live) when the live build stored no
template for it, when the plugin's declaration changed since that build
(another digest: the template may name fields the rows no longer have),
when the plugin does not run, or when the render records a failure. The
tick's message says how many pages wait and why.

## 4. Module templates

A template is a module the plugin ships: name, description, kind, HTML,
CSS, optional JS, fields, the sources it shows and the page types it fits.
The AI copies it; the copy belongs to the site.

**Checked before the plugin runs.** A template must pass the checks
`modules.create` runs on a module's code: the module input's shape,
script syntax, a section over nothing declared inside a tag, a
placeholder path its field cannot answer, and script that builds content
the markup should carry. admin-core sets the checks
(`setModuleTemplateValidator`, `ops/content/module-templates.ts`); the
loader runs them before it registers the plugin, and the submission of a
runtime-installed plugin runs them before the Owner is asked. Links and
values are checked when a copy is made, against this site. Templates are
part of the manifest digest.

**Copy.** `insert_module_template` (op
`modules.insert_from_plugin_template`) creates the module through
`modules.create` and, with a target (page, template or layout), places it
through `pages.place_module` in the same transaction. The copy's slug is
`<plugin>-<template>`, then `-2`, `-3`. Its row remembers where it came
from (`modules.source_plugin_id`, `source_template`, `source_version`,
`source_digest`, migration 1178), written with the row. Every module
snapshot carries it (`ModuleState.origin`), and the paths that write a
snapshot back (`revert_module`, `revert_site`, the Stage's merge) restore
it, so a reverted or merged copy keeps its offer and its contract check
(`snapshots/module-origin.ts`). A template without fields is copied like
any module written without fields: its literal text becomes fields.

**Updates are offered, never applied.** `list_module_templates`,
`get_plugin` and the module library (badge "From <plugin>", "Update
offered") compare a copy's digest with the running template's. A copy is
never changed by a plugin update. `list_module_templates` shows the
current code of a template a copy is offered, and the AI either merges it
into the copy with `update_modules_many` and `followsTemplateVersion: true`
on that item, or sends the flag alone to keep the copy as it is. Either
clears the offer: the server records the running template's version and
digest as the copy's origin (`ops/content/module-template-follow.ts`); the
caller never names them. The flag is refused for a module that is no copy,
for a plugin that does not run, and for a template the plugin no longer
ships. It is snapshot state like the rest of the origin, so a revert brings
the old version and the offer back.

**Contract check.** The core Stage check `plugin-module-contract`
([quality-checks.md](./quality-checks.md)) shows each copy made from an
older plugin version to that plugin's `writeHintsOperation` (kind
`module`); what the plugin says is a finding with the next step.

**The operator never hears "module".** The tools tell the AI to say what
now shows where ("comments under every post"), not how it was built
(CLAUDE.md §1A).

## 5. Example

A guestbook: visitors sign, the Owner approves, approved entries show
under the page. The table and source are as in
[plugin-tables.md](./plugin-tables.md); the template shows the source.

```ts
// SPDX-License-Identifier: MPL-2.0
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";

export default definePlugin<PluginContextTier1>({
  slug: "guestbook",
  version: "2.0.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  operations: {},
  tables: {
    entries: {
      description: "Guestbook entries.",
      columns: { page_id: "uuid", author: "string", status: "enum:new,approved" },
      direction: { collect: { within: "1h" } },
      visitors: { insert: ["page_id", "author"] },
      retention: { live: "365d" },
      dailyCap: 1000,
    },
  },
  listSources: [
    {
      name: "guestbook_entries",
      label: "Guestbook entries",
      description: "The approved entries of this page, newest first.",
      from: {
        table: "entries",
        key: { page: "page_id" },
        where: { status: "approved" },
        order: [{ column: "created_at", dir: "desc" }],
        max: 50,
      },
      fields: { author: { column: "author", type: "text", label: "Author" } },
    },
  ],
  moduleTemplates: [
    {
      name: "entry-list",
      description: "The approved guestbook entries under a page, newest first.",
      kind: "content",
      html: `<section class="guestbook"><h2>{{heading}}</h2><ul>{{#guestbook_entries}}<li>{{author}}</li>{{/guestbook_entries}}</ul></section>`,
      css: ".guestbook ul{list-style:none;padding:0}",
      fields: [{ name: "heading", kind: "text", label: "Heading", default: "Guestbook" }],
      sources: ["guestbook_entries"],
    },
  ],
});
```

The section `{{#guestbook_entries}}` is top-level, in element content,
over a table without a draft: it becomes a region, and an approved entry
reaches the live page with the next plugin-data tick.

## 6. Code map

| Piece | Where |
|---|---|
| Reader, uses, digests | `packages/plugin-host/src/page-data/{read,declarations,registry}.ts` |
| Stage keys (incremental Stage) | `packages/plugin-host/src/page-data/stage-keys.ts`, `admin-core/src/stage/build-record.ts` |
| Preview | `plugin-host/src/page-data/preview.ts`, `list-source-resolution.ts` |
| Region recorder and freezing | `packages/shared/src/template-sections.ts`, `lists/resolve.ts` |
| Region renderer | `packages/shared/src/page-data-regions.ts` |
| Build | `apps/static-generator/src/{page-data-pass,page-data-regions,page-batch,generate}.ts` |
| Re-render | `plugin-host/src/page-data/live-regions.ts`, `admin-core/src/plugin-data/build.ts` |
| Marks | `admin-core/src/plugin-data/page-data-marks.ts`, `plugin-data/stale-pages.ts` |
| Module templates | `plugin-host/src/page-data/module-templates.ts`, `admin-core/src/ops/content/module-templates.ts`, tools `insert-module-template.ts`, `list-module-templates.ts` |
| Contract check | `admin-core/src/quality/checks/plugin-module-contract{,-source}.ts` |
| Schema | `cms_admin` 1177 (regions), 1178 (module origin) |
| Tests | `plugin-host/src/page-data/read.integration.test.ts`, `shared/src/page-data-regions.test.ts`, `admin-core/src/__tests__/{page-data-regions,page-data-build,page-data-media,module-templates}.integration.test.ts`, `admin-core/src/ops/content/module-templates.test.ts`, `apps/admin/e2e/module-template-badge.browser.ts` |
