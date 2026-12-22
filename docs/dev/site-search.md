# The site search plugin

Epic #1644, issue #1651. `packages/plugins/site-search` is the visitors' search for sites with up to 50,000 pages. It is the first user of page output (`content-feed.md`), collections and collection operations (`plugin-collections.md`), batch jobs (`plugin-batches.md`), configuration (`plugin-config.md`) and embedding models (`dev/embedding-models.md`). The operator says "we need a search, mostly for products"; the skill `site-search-setup` tells the AI how to build and tune it.

## What counts

`src/rules.ts`, by the content feed's facts:

| Where and what | Counts |
|---|---|
| content on up to `counting.full_max` pages (10) | fully, on each |
| up to `counting.reduced_max` pages (49) | reduced (`counting.reduced_weight`), on each |
| on more, or on more than half of all pages (from 11) | only on its home page (module setting `home_page`); without one, not at all |
| header, navigation, footer (layout chrome) | text only on its home page; links describe their targets |
| a link's words | fully for the target (anchor text), reduced on the page that carries them |
| form fields, labels, buttons | never |
| template blocks (the page's own values) | always |
| a plugin's page data (a page-data region: approved comments, ratings) | never, nor its links |
| noindex, 404, the results page, excluded pages | never; their links still count as anchor text |

"Pages" means pages showing the same content (`contentPlacementCount`): a text module with each page's own words counts on each page; a synced teaser on 300 pages counts only on its home page. An explicit mode wins over the automatic rule, first the content instance's, then the module's (`auto`, `full`, `reduced`, `home`, `never`). The thresholds are placement steps the host knows: a block crossing one makes the same Stage deliver every page it is on again.

## Documents

- `pages`: title, short title, description, breadcrumb, `sections` (heading, text and the anchor a result links to; vectors when semantic search is on), `reduced` (reduced text), `url`, `site_path` (the address in links' spelling, what anchors name), `page_type`, `terms`, and `digest` / `anchors_digest` (change detection).
- `anchors`: one link text to one target from one source. The target is the address the link names (its canonical site path, `canonicalSitePath`), matched against the pages' `site_path` when the visitor searches (`targetField`), so a link counts for whatever page is at that address then: one published or created there after the link was written included, without the linking page being delivered again. The source is a page (`p:<id>`), or a navigation block (`m:<id>`, counted once, weighted by its placement count). `search` joins them: a page found only by the words other pages link it with is a hit, ranked by the text's score times 1 + log10(sources). A link text stays with its source as long as the source says it: a page taken offline loses its own links, but the links pointing at it stay (the search ignores a target the pages index does not hold), so they count again when it comes back without any source being rewritten.

An unchanged page is not written again: the feed handler compares its document's digest with the index (`getMany`), unless the index has changes it does not hold yet. A navigation block's links are replaced only when they differ from what the index holds: the block has a state document in `anchors` (id `b:<module>`, no text, so never a hit) that carries its link set's digest and is rewritten in the same change as the links. A failed Stage's discarded change takes it along, so the next Stage writes the links again. Editing the footer writes nothing. A navigation block's links are the same on every page, so its link to the page being read counts like the others and any single page yields the block's whole set; a page's own link to itself says nothing and stays out. A layout block whose links differ per page (a section menu) yields only the delivered page's set: keep such links in the page's own modules, where each page contributes its own.

Each placement counts by its own settings: one module design placed twice with two content instances is two blocks (`placementKey`), so excluding one instance leaves the other. The generator tells them apart by a content-instance stamp on the module root while the content feed reads the page; it is stripped before the file is written.

## Profile and lists

`src/profile.ts` builds the search profile at the end of every Stage from the configuration and five plugin-owned list types:

- `site-search-synonyms`: equivalent words, or one-way (the first word finds the others);
- `site-search-best-bets`: query → page shown first;
- `site-search-suggestions`: start questions for the empty field;
- `site-search-test-queries`: checked by the Stage audit;
- `site-search-protected-terms`: never stemmed.

An entry the profile cannot use (a pinned link that names no page, a synonym with one word) becomes a note in `get_search_index_report`.

## The browser side

`src/runtime.ts`, a client asset. It binds to markup the AI writes into the site's own modules: `form[data-caelo-search]` with `[data-caelo-search-input]` and `[data-caelo-search-suggestions]`, and on the results page `[data-caelo-search-results]` with a `template[data-caelo-search-hit]`. The field is an ARIA 1.2 combobox. Its list opens only on the visitor's own input (focus, typing after a 120 ms pause, ArrowDown). Whatever closes it (a search, a choice, Escape, leaving the field, the results page putting its query into the field) also drops the suggestion still to come, the last keystroke's and an answer on its way, so none opens over a page the visitor did not type into. Focus warms the gateway up (`/release`, answered once the release, its index and its query model are loaded) and asks for suggestions at once; later searches name the release, so the CDN answers them. A search or suggestion that fails without an answer or with a 5xx is sent once more (`searchRetryDelayMs`, 1 s or `Retry-After` up to 5 s) before the page shows its error state. Requests send no cookie. Highlights are ranges turned into `<mark>`, never HTML from the index.

### One header for every language (#1817)

The form's `action` names the results page. On a multilingual site the header is one module for every language, so the action is a site text the language plugin supplies per language: `action="{{site_text.search_path}}"`, the key `search_path` holding each language's results page (`/de/suche/`, `/en/search/`). The skill sets the default language's in the `site-texts` list and the others by address (international-site's `apply_translations`, kind `addresses`), since a path is not translated. A plugin's value may stand in a form's target only as the whole attribute value and only as a path of this site (`external-plugin-brokers.md` §4.5); a value that names another address, or text around the placeholder, is refused, the form keeps the raw placeholder and the preview and the Stage flag it. With a real `action`, a field on any page offers the popular queries of its results page (`popularQueries` fetches that page when the current one is not it) and hash mode opens it. A form without `action` sends to the current page, so its field finds popular queries only on the results page itself: that is what the workaround of #1817 (the path in a data attribute, read by the site's own script) ran into, and why the action is the way to do it.

### The query in the address (#1707)

The results page reads its query from the fragment's `q` (`/suche/#q=kosten`) and, when the fragment has none, from the query string's (`?q=kosten`). `src/runtime-logic.ts` holds both readings as self-contained functions whose source text the runtime ships, so the unit tests run the code browsers run.

- **Hash mode.** A form with `data-caelo-search-mode="hash"` opens `<action>#q=…` on submit (a query suggestion too). The fragment is not part of any request, so the query reaches no server or CDN log, no analytics hit and no Referer; the AI leaves `name` off the field, so a submit before the script runs sends no query either. The only request that carries the query is the search call to the gateway, which is the API. `?q=` keeps working, for links from elsewhere and sites that want it.
- **No reload.** A search on the results page itself changes only the fragment; the page searches again on `hashchange`, back and forward included, and puts the query into every field (an empty field when the address has none) without opening suggestions. A fragment without `q` (a skip link, `#main`) leaves the results alone; an empty `#q=` clears them. A newer query discards an older answer still on its way.
- **Loading state.** While a search runs the results root carries `aria-busy="true"` and `data-caelo-search-state="loading"`, then `done` or `error` (`data-caelo-search-error="true"` too, as before). It fires `caelo-search-start` (detail `{ query, page }`) when a search starts, the next page of results included, and `caelo-search-results` (detail: the answer) when it ends, from the summary when there is one, else from the root. Both bubble.

The site assistant's answer card (`site-assistant.md`) reads the same query the same way.

## Visitors' queries

Counting is off until the Owner approves `popular_suggestions`. The plugin is manifest format 2 (epic #1893, [plugin-tables.md](../plugin-tables.md)); its tables, sources and template are in `src/tables.ts` and `src/template.ts`.

- **The switch.** `popular_suggestions` is a visitor-visible setting with scope `release`. The staging site counts from the next Stage on, the live site from the next Publish live on, and each gateway reads the value its own release published (`record`'s `onlyIf: { config }`). The results page carries a counting marker only while the switch is on (below), and the runtime sends nothing without it.
- **What is stored.** The `record` operation stores a submitted search, a click on a result or a reformulation (a search right after another in the same tab) with text, language, day and result count. It stores no address, no visitor id and no cookie. Text that looks like an e-mail address, a phone number or a long number is dropped before storage (`src/learn.ts`).
- **Where.** `search_events` is a collect table: `record` inserts into its outside twin of the site the visitor is on, the admin collects within the hour (an Owner-panel or chat read collects first), keeps live rows 30 days (`retention`) and caps visitor inserts at 100,000 a day. Rows from the staging site carry `environment: staging`. They are test data: listed and marked, never learned from.
- **Learning.** The daily `learn` batch folds the live site's last 30 days into popular-query candidates (5 searches on 3 days, mostly with results) and insights: queries that keep finding nothing, and reformulations. It reads what the tick collected: a batch has no `collectNow` yet, and a day's learning does not need the last hour. The AI reads the insights as untrusted data (`list_search_insights`).
- **Moderation.** In `ai` mode the hourly `moderate` worker lets the AI moderate candidates, and anything not clearly harmless is rejected. In `human` mode a person decides in the panel or with `decide_popular_query`. The worker deletes nothing: old counts go by retention.
- **Admin tables.** `popular_queries`, `insights`, `module_counting` and `index_report` live only in the admin, without a draft. The report is rewritten by every Stage, and moderation is the team's operational work, not site content waiting for a Stage.
- **Known queries (#1785).** On its last call of a Stage or a full pass the feed handler puts the approved popular queries (up to 200 per language) into the pages collection's profile as `knownQueries`. With semantic search the index job embeds them, with the suggestions and the pinned results' queries, and the release carries their vectors: a visitor who picks a popular query, or follows a link to one, is answered without the gateway loading its query model ([plugin-collections.md](../plugin-collections.md)).
- **Showing them.** Two declared list sources are page data of the results page ([plugin-page-data.md](../plugin-page-data.md)): `search_popular_queries` (the approved queries, most searched first, with `when: { config: "popular_suggestions", equals: true }`) and `search_counting` (one entry from the setting). The shipped module template `search-results` shows both: a hidden `<span data-caelo-search-counting>` while counting is on, and a hidden `<ul data-caelo-search-popular>` with one `<li data-lang>` per query. A source with `when` gets no region, so an approval reaches visitors with the next Stage and Publish live, not within minutes. The runtime reads the rendered entries as text (`readPopular`) and never builds content from fetched data; a field on another page fetches the results page and reads the same list.
- **Write hints.** `write_hints` (kind `module`) tells the AI what a results section it wrote lacks (the list, the hit template, the counting marker, the popular list), that the format-1 placeholder `data-caelo-plugin="site-search"` shows nothing any more, and when a search form has no field to read. The Stage's `plugin-module-contract` check asks the same of copies of an older template.

## Checks and the AI's view

- **Stage audit.** The `audit` operation runs the test queries against the audited Stage's index. A pinned result that is not first is an error and blocks Publish live. An expected page outside the first results is a warning. While the index is still building, the audit waits up to 45 s, then reports an error with `retry_quality_audit`. The same call names every placed module that still holds the 1.x placeholder `<div data-caelo-plugin="site-search">`, which nothing fills any more (no popular searches, no search counted): `search-results-outdated`, an error, with the template `search-results` as the fix (`src/outdated-markup.ts`).
- **Preview.** `preview_site_search` searches the staged (or live) index and says where each hit comes from.
- **Index report.** `get_search_index_report` shows per block how it counts and why. Every feed call reports the blocks of its pages, so a Stage that delivers the whole site reports the chrome once per call; a block's row is written only when what the report shows of it changed, and rows that change alike go in one `updateMany` (`src/report.ts`). Before, a full delivery on searchVIU rewrote about 2,400 rows per Stage, each a private-storage write with its own snapshot (2026-11-26).
- **Panel.** Settings → Plugins → Site search shows the same report, the popular queries with approve and reject, the insights, and "Search queries": the collected searches newest first, with the Live/Test filter (`environments`), a "Found nothing" filter and pages of 50. The cursor is `<millisecond>|<id>` (`src/searches.ts`): timestamps come back at millisecond precision and many rows can share one, so a page never ends at an arbitrary row of a millisecond. `list_site_searches` gives the AI the same rows, marked untrusted.
