# international-site

i18n for Caelo, entirely as a plugin (epic #380; CMS_REQUIREMENTS §7).
Core has no locale concept: this plugin owns the locale registry, the
page variant groups, URL prefixes / hosts, hreflang, the language
switcher source, chrome variants and — since epic #1107 — the
translation of lists. Everything lives in its private schema
`plugin_international_site` (branch-aware, #508: a write from a chat
lands on the chat's branch and goes live with its Stage). The plugin's
manifest is format 2 (epic #1893): each table is declared once in
`tables`, admin-only with a draft (`direction: { adminOnly: { draft: true } }`),
with its indexes on the table ([docs/plugin-tables.md](../../../docs/plugin-tables.md)).

This file documents the list translation (epic #1107 part G), what a
page translation covers, and the plugin's own checks of a staged build.
The list model is in `src/list-translation.ts` (pure), the I/O in
`src/list-translation-ops.ts`, the `list-resolve` answer in
`src/list-resolve.ts`; core's side is `docs/lists.md` §9.

## How lists are translated

Core gives every stored value an address and lets this plugin answer
the `list-resolve` composition point with an overlay per language:
values by address, plus hidden entries. The site's lists keep their one
structure; a language only replaces texts and hides entries. A build
asks for every language of the whole site; the editor preview asks for
the previewed page's language with a `scope` (the shared lists, the
page's content instances, the pages whose properties it shows), and the
plugin then reads only those sources and their stored translations
(#1223).

What is translated (a *unit*):

| source | address | stored in |
|---|---|---|
| shared list entry field | `list/<listId>/item/<itemId>/<field>` | `list_value_translations` |
| vocabulary entry `name` / `slug` (categories, tags) | `list/<listId>/item/<itemId>/name\|slug` | `term_translations` (slug unique per list and language) |
| local list in a content instance (a module's `list` field) | `instance/<ciId>/<field>/item/<itemId>/<itemField>` — only for the languages of the pages the instance is placed on | `list_value_translations` |

A language version's **page properties** are no list text (#1819): they
are the page's own core fields, translated with the page
(`translate_variant`, below). Until #1819 they were stored in
`page_prop_translations` and laid over the page; that table is read only
by the one-time move into the pages (`src/page-prop-move.ts`), which
`translate_all_stale` and `translate_variant` run before they translate.
A stored translation reaches a page only as the old overlay showed it: a
text property escaped, a rich text property as prose or on its source's
markup; any other row is left out and its page marked out of date, a
translation of an older source keeps the page out of date, and rows of a
page in the trash are kept (counting toward no notice), and rows of a
page deleted for good are dropped.

Each table holds one row per language and address (or entry, or page
property). Every write goes through `ctx.adminQuery.upsert`, so two chats
translating the same text at once, or a chat and the draft feed's
`missing` placeholder, leave one row: in the shared draft the later
write meets the earlier one as a draft conflict, clears it with the read
the conflict names, and wins (#1659,
[docs/branch-aware-plugin-storage.md](../../../docs/branch-aware-plugin-storage.md)).
Rows that came to share a key before read as one — a stored translation
before a placeholder, then the current status, then the later insert —
and the next write of the key deletes the others (`src/translation-rows.ts`).

A field is translated when it is `text` or `richtext` and its list type
does not say otherwise: `ext: { "international-site": { translate: false } }`
on the field (the plugin declares this attribute through `listExt`;
core validates it). Text and rich text default to translated — the
plugin's default suggestion; the AI sets `translate: false` in the same
type upsert for values that are the same in every language (SKUs,
codes, brand names). Media alt texts are not translated here: core has
no per-variant address for a media asset's alt text yet.

A rich text (an inline SVG, a table) keeps its source's markup: the
translator gets only its readable texts (core's segment helper,
`packages/shared/src/markup-segments.ts`, through
`src/segment-strings.ts`) and the translation is rebuilt on the source's
markup. A rich text without a readable text (a graphic only) is no unit:
the stored value renders in every language. The host lets a translated
list text through when its texts fit the places of its core source's
(the same number of texts and attributes, in order): it rebuilds it on
the source's markup, so only the source's bytes reach the page — after a
source markup edit too, until the translation is redone. One that does
not fit is refused when written (`apply_translations`) and when it
renders, and a source with `<script>`, `<style>` or `on*` frames no
plugin text at all. Another graphic per language belongs in an image
from the media library or in a field the language page holds itself (a
page property or module field).

A layout placement's local list lives in the module's field defaults,
which have no address; its entries are translated with the placement's
chrome variant (`src/chrome-ops.ts`), field by field from the list type
— the same `translate` rule, no guessing from key names. A shared
content instance's local lists go through addresses; its chrome variant
keeps rendering the current entries so an added entry shows up there.

## Share images per language

`set_locale_share_image` stores a language's default link-preview image
in `settings` (one `locale_share_image:<code>` row per language), on the chat's branch like every
write here. The plugin answers core's `share-images` composition point
(`share_images`) with each page's language default; core's rule is the
page's own image, then this, then the site default ([themes.md](../../../docs/themes.md)).
A language without an image is absent from the answer, so its pages take
the site default.

## Change handling

Statuses (`translated | needs_update | missing | orphaned`) are computed
from the source and the stored `source_hash` on every render, so a
chat's preview, the build and the draft feed agree; the draft feed's
handler (`src/draft-feed.ts`: list, instance, module and page changes of
the main line, handed over by the content feed, #1843) persists them.

| change | what happens |
|---|---|
| entry added, or `translate` switched on | `missing`; an entry whose REQUIRED translated field is missing is **hidden** on that language's pages (never shown in the source language); a missing optional field renders empty |
| source text changed | `needs_update`; the old translation stays visible until it is redone |
| entry moved | nothing (addresses do not depend on position) |
| entry removed, list deleted, field dropped | `orphaned` — kept, so an undo restores it; deleted once a production build that started after the removal succeeded (`deploy.list_runs`) |
| `translate` switched off | the translation is kept, but no longer applied |
| link to a page without a version in that language | the entry is hidden there, and a finding names it |
| query / system source node | nothing stored: core scopes queries by variant; only the node's own fields (a heading) are units |
| external link in an entry | optional: without a value of its own the language shows the source's link, so its edits flow through; a value replaces only the `href`, and writing the source's address back removes it (`apply_translations`, `kind: "addresses"`) |
| text of a plugin list source | see below: never hidden, and shown only as a translation of the current source text |

The operator can hide an entry in one language on purpose
(`list_item_visibility`, tool `set_list_item_visibility`).

### Texts of plugin list sources

A plugin offers a field of a list source by marking it
`ext: { "international-site": { translate: true } }`; consent-manager does
that for a category's `label` and `description`. Core hands those values
over (`lists.plugin_source_texts`, `scope.sources` of `list_resolve`), this
plugin stores translations under `source/<name>/item/<entryId>/<field>`,
and `translate_chrome` offers them with the other chrome texts. A visitor
may decide on such a text, so the rules are stricter than a menu label's:

- only a translation of the CURRENT source text shows; a missing or
  outdated one renders the source text and is a `list-translation-missing`
  finding, because a stale sentence would describe what the site no longer
  does;
- the entry is never hidden, and core applies nothing but the marked
  fields, so `key`, `required` and which entries exist stay the source
  plugin's;
- the prompt asks for the same purpose and scope, and an empty answer is
  refused;
- a current translation that reads like its source ("Marketing") counts as
  translated in `chrome-untranslated`;
- while the source plugin is off or failing, its stored translations are
  left alone.

## Tools and surfaces

- `translate_chrome` — one AI pass per language over chrome AND every
  missing / stale list text (paths are addresses); over the Power-MCP it
  returns a work item answered through `apply_translations`.
- `apply_translations` — work item answers, or `kind: "addresses"` with
  `{ address, value }` pairs for a dictated wording. All values are
  checked (field length, required, slug uniqueness) before anything is
  written.
- `set_list_item_visibility` — hide / show entries per language.
- `list_translation_status` — per list and language: counts, per-entry
  states, hidden entries and findings. Feeds the list editor's
  **Languages** tab (`apps/admin/.../content/lists/[slug]/languages`,
  shown while the plugin is active).
- `intl_status` carries `lists` and `listFindings` next to pages and
  chrome; with `pageId`, `pageFields`: per field of the language page
  `automatic`, `own` or `untranslated`, and `sourceChanged` (#1819).
  `pagePropertyMoves` counts the page property translations still
  waiting for the move (`translate_all_stale` does it).
- The checks below reach the Stage audit two ways (#1843,
  docs/content-feed.md "international-site's Stage audit on the
  feed"): `content_feed` (the plugin's `contentFeed` handler,
  `src/feed.ts`) answers each staged page's findings from what Caelo hands
  it, whole language groups per call, and reads nothing; `site_audit`
  (core's `siteAuditOperation`, `src/site-audit.ts`) answers once per
  audit what needs the whole site: the site rules, the language links and
  the list warnings `plugin.international-site/list-translation-missing`,
  `…/list-link-target-missing` and `…/page-property-translations-not-moved`.
- `write_hints` (core's `writeHintsOperation`) tells the AI in the tool
  result when a module or content write hardcodes a link into another
  language (`src/write-hints.ts`).
- Skill `international-qa` says how to fix each finding.
- `language_links` is the language switcher's list source; see
  [The language switcher](#the-language-switcher).
- hreflang and sitemap alternates name each version by its page id;
  core builds their URLs with the builder that makes the page's
  canonical (#1729), so the plugin writes no URL into a head.
  Inside a static build that builder uses the build's origin, so a Stage
  on its own staging host links staging, exactly like its canonical
  (#650). A host-strategy locale keeps its configured `url_host` on
  staging too.
- `editor_languages` answers the plugin's place in the live editor's
  toolbar (`editorToolbar`, `docs/plugin-editor-toolbar.md`): the shown
  page's language code, its other versions (each opens in the editor),
  and the out-of-date ones counted. A language without a version reads
  "Not translated" without a tone: that URL is a clean 404 by design.
  The state is computed in `src/editor-toolbar.ts` (pure).

Without the plugin running there are no variants: lists render their
stored values everywhere.

## The language switcher

The switcher is data, not plugin code (epic #1893, `src/switcher.ts`,
[docs/plugin-page-data.md](../../../docs/plugin-page-data.md)):

- `language_links` is a declared list source over `page_variants`, keyed
  by the page's variant group (`key: { group: "group_id", page: "page_id" }`).
  Each entry: `href` (a page link to the version), `label` (its
  language's display name), `locale` (the language code), `is_current`.
  Entries come in the order the versions joined the group, the source
  first: the order of hreflang. A page in no group has none.
- Core reads it when it builds a page and drops a page link to a page the
  build does not ship, so the switcher on the published site lists only
  published versions. The editor preview shows the draft and links every
  version the chat sees.
- `page_variants` has a draft, so the switcher on the live site changes
  only with Publish live, like the pages it links: a new version, an
  unlinked one or a renamed language shows after the next Stage and
  Publish live. There is no region and no plugin-data tick for it.
- The module template `language-switcher` (kind `chrome`) shows the
  source; the AI copies it with `insert_module_template`, target layout,
  once per layout, and adapts the copy to the site's design (skill
  `add-language`, step 6). Its CSS hides the switch on a page with fewer
  than two entries (`.language-switcher:not(:has(li + li))`).
- Each variant row carries its language's display name in `label`
  (`src/variant-labels.ts`): a new row takes it, `set_locales` relabels a
  renamed language's rows on the same branch, the draft feed relabels on
  main what a rename on another branch could not see, and `onActivate`
  fills, once, the rows written before the column existed. A built page
  whose row still shows no name, or an older one, is the finding
  `variant-label-stale`.
- Links are root-relative paths (core's page links). Links between hosts
  of the `subdomain` / `domain` strategies are not covered yet.

## What a page translation covers

`translate_variant` (`src/page-translation.ts`) offers the translator
every text the page shows, read through `page_module_content.list_for_page`:

- the stored values of each placement;
- the defaults of fields the placement stores no value for. The module
  extractor turns literal copy (button labels, form labels, menu
  entries) into such defaults, so this is where a module's "fixed" text
  lives;
- the entries of the page's own local lists (paths `field[<entry>].key`,
  as for chrome);
- nested content (`module` / `module-list` values, also inside list
  entries), one slot per nested instance, at its path (`cards[2]`);
- the page's properties (#1819): the text and rich text properties its
  page type translates (the `translate` attribute, as for list fields),
  written into the language page with its title (`pages.update`).

Every rich text goes to the translator as its readable texts only, each
with the element or attribute it sits in (`body#t1`, …), and comes back
rebuilt on the source's markup: an SVG's paths, classes and links never
reach the model, and an answer that misses a segment or names one that
was not offered is refused before anything is written. A plain text
field is read the same way, since core substitutes it raw: its answer is
written as text (a `<` stays `&lt;`), so a model's answer can never become
markup on the page. An update lists the existing translation under the
source's ids, one numbering.

**Own versions** (`src/field-writes.ts`). An editor or the AI may give a
language version its own value on purpose — an SVG with other text or
another graphic (`update_pages_many`, `set_page_module_content_many`). The
plugin records per field what it last wrote (`translated_fields`: the
source's digest and the written value's; create_variant records the
copy). The row is written before the page and settled after, naming the
page's previous value meanwhile, so a page write that fails leaves no
false own version. Before it writes, the translation reads the page
again: a field someone set while the model ran is kept as own
(`changedMeanwhile`), and the rest is merged over the page as it is then.
A rich text with markup that runs or styles anything (`<script>`,
`<style>`, `on*`) is never offered; the language page keeps its own
value of it. A translated title is plain text: an answer with markup in
the title or short title is refused. A field whose value differs from that is an own version: never
offered to the translator, never overwritten, shown as `own` in
`intl_status({ pageId })`, with `sourceChanged` once the source changed
since. `translate_variant({ variantPageId, resumeAutomatic: [ref] })`
hands it back. A field written before the ledger existed counts as
automatic until its next translation records it.

The translation is written into the content the variant shows: a
default becomes a stored value, a list takes the source's entries with
the variant's text. `create_variant` copies nested content
(pages.duplicate deep-copies it), so a new variant owns its tree.

A write never changes what another language renders, and never ends
sharing inside the target language (#1309, #1453). The line runs between
languages, not pages, because pages of one language share content on
purpose: tool data on two English comparison pages stays one instance.

- Only a slot whose text changes is written. An unchanged slot, omitted
  or answered with the same text, keeps its instance, whatever it is
  shared with.
- A changed instance that renders only in the target language is written
  in place, also when other pages show it. Those pages get the new text.
- A changed instance another language renders (the source above all; a
  page in no group is a page of the default language), or that renders
  in layout chrome or a shared list, gets a copy for this page. So does
  every instance above it on the way to the placement that another
  language renders. An instance above it that only the target language
  renders keeps its id and points at the copy.

The plugin decides from `content_instances.rendered_on_many` and its own
page languages; core has no language concept. `placement.fork_paths`
copies exactly the named instances (unlike `placement.fork_content`,
which copies the placement's whole tree), and both it and
`page_module_content.set` take `alsoChangesPages`: a write that reaches a
page not named there is refused.

Slots pair by identity, not position: a placement is the k-th placement
of its module in its block, nested content its placement plus its path
and module. A variant whose sections are in another order gets each
text in its own section.

## Checks of the staged build

`src/audit-rules.ts` (the rules, pure), `src/feed.ts` (the content-feed
handler, pure), `src/site-audit.ts` (the whole-site call). Since #1843 the
checks come two ways (docs/content-feed.md, "international-site's
Stage audit on the feed"):

- **Per language group, from the content feed.** Caelo hands the handler
  the staged pages with the facts core extracted from the rendered pages
  (`docs/quality-checks.md`, "Page facts"), whole language groups per
  call: each page with its variant row and its group's, and the other
  pages of the group the build ships. Page language, hreflang, canonical,
  untranslated text, glossary and number format are judged from the call
  alone and stored per page; a page whose group did not change keeps its
  findings, and a group is judged again whenever one of its pages changes.
  The handler reads nothing: the languages, the glossary, the neutral
  terms and the settings come with the run. The glossary has an allowance
  of its own there (16 MB; the 256 KB a run's inputs share hold about
  1,360 terms), and a page's words are looked up in an index of the
  terms, so a glossary of 20,000 terms costs a page no more than one of
  twenty.
- **Once per audit, for the whole site** (`site_audit`). It reads every
  variant row, the site's shared content and the handler's notes of the
  pages that have any (`page_audit`: a page's links into another language
  or to an address no page answers yet, hreflang alternates outside its
  group, findings about shared markup) once, whatever the number of
  pages, and answers the site rules, the list findings, the language-link
  rules and `hreflang-target-broken` for an alternate outside the group.
  Every staged page's row also keeps the language the page was judged in:
  a page that comes with another language (it became another page's
  version and kept its address) asks for every page again, because links
  on other pages were judged by the language it had.

A module is shared content on a page when it sits in a layout, when the
page shows content that more than one published page shows, or when it
ships a language's version of such content; a page's own placement is
judged with the page. What core's `links` and `references` checks report
is not repeated; these rules name the language cause. A finding about
shared markup (a module, the page template) names no page and is filed
once.

`error` blocks Publish live (a visitor or a search engine gets something
broken or wrong), `warning` and `info` are reported. A missing
translation is never an error: it is a clean 404 by design.

The site's 404 page (`set_not_found_page`, shipped as `/404.html`) is
no language version (#1305): it answers every unknown URL and never its
own path, so it gets no hreflang, sitemap alternates or switcher entry,
the other pages of its language group do not name it, and the hreflang
rules expect nothing of it.

A noindex page takes no part in hreflang either (`src/hreflang.ts`, one
rule for the output and the checks). hreflang tells a search engine
which indexed page to show readers of another language; pointing it at
a page it must not index is what search engines discard and SEO tools
report. Some versions are noindex on purpose: site-search requires its
results page to be (`/de/suche`, `/en/search`). Such a page stays in
its language group and in `language_links`, and keeps its
variant links; it only gets no hreflang and no sitemap alternates, and
no other page names it. A page with no other indexable version gets
none, and x-default names the default language's version only while
that one is indexable. The plugin reads noindex with the publication
status (`pages.list_statuses`, the caller's SEO view: a chat's preview
sees its pending change, a build the main line); the checks read it
from each rendered page's robots meta.

| Rule | Severity | Finds |
|---|---|---|
| `hardcoded-language-link` | error | a language link (hreflang attribute, language name as text, or a language's home) that does not lead to the current page's version: fixed markup instead of `language_links` |
| `switcher-to-home` | warning | a language link to the other language's home although the page has a version there |
| `switcher-missing` | warning | pages with several published versions offer no link to them |
| `variant-label-stale` | error / warning | the switcher shows no language name (error) or an older one (warning) for a built page's version |
| `cross-locale-content-link` | warning | a content link into another language although the target exists in the page's own |
| `hreflang-self-missing` | error | the page is missing from its own hreflang set |
| `hreflang-missing-version` | error | a published, indexable version is missing from the set |
| `hreflang-not-reciprocal` | error | an alternate does not name the page back |
| `hreflang-target-broken` | error | an alternate is not a page of the build |
| `hreflang-target-not-indexable` | error | an alternate is canonical to another URL, or names a noindex page (a Caelo bug: the plugin leaves noindex pages out) |
| `hreflang-invalid-code` | error | not a BCP 47 tag, a wrong region (`en-UK`), or a code listed twice |
| `x-default-missing` | warning | no `x-default`, or not the default language's version (expected only while that version is indexable) |
| `canonical-cross-locale` | error | a version's canonical names another language's version |
| `sitemap-alternates-mismatch` | error | the sitemap's alternates differ from the head's |
| `html-lang-mismatch` | error | `<html lang>` is not the page's language |
| `og-locale-mismatch` | info | `og:locale` names another language |
| `content-wrong-language` | error | at least half of a version's text (200+ characters) is identical to its source |
| `content-mixed-language` | warning | some text of a version is still the source's |
| `chrome-untranslated` | warning | shared content shows the source language's text: a layout module (header, footer, menu), or a shared instance where the page places it synced |
| `alt-untranslated` | warning | image alt texts are the source's |
| `seo-untranslated` | error | title or meta description identical to the source's |
| `glossary-violation` | warning | a glossary term used where the glossary says otherwise |
| `locale-format` | info | numbers in another language's format (`1.234,56` on an English page) |
| `slug-untranslated` | info | a version's slug is its source's |
| `translation-stale` | warning | a published version whose source changed after translation |
| `chrome-translation-stale` | warning | the same for shared content |
| `locale-empty` | warning | a registered language without published pages |
| `locale-home-missing` | error | a language with published pages but no published home |
| `variant-group-broken` | error | two pages of one language in a group, or a group without source |
| `coverage` | info | pages per language |

Text that is correct unchanged is not an untranslated text (#1449):

- `code`, `pre`, `kbd`, `samp`, `var` and `translate="no"` are never
  measured: core's page facts mark them as `literal`.
- URL-shaped tokens (URLs, e-mail addresses, paths, `robots.txt`,
  `example.com`) do not count as language.
- `set_neutral_terms` keeps a list of terms in the private table
  `neutral_terms`, for one language or for every language (`locale_code`
  `*`). A text is neutral when nothing is left once its neutral terms and
  URL-shaped tokens are taken out, so an untranslated sentence that
  contains a neutral term is still reported. Each translation gets the
  terms that occur in its source as glossary entries that stay as they
  are, unless the language's glossary pins that term.
- A glossary entry with a term as its own translation counts the same way.

Not covered yet: links between hosts of the `subdomain` / `domain`
strategies (only URLs on the site's own hosts have a path in the facts).
