# The content feed

Epic #1644, R1 (issue #1647, the page-output observer this grew from); the content feed, issue #1843. With the `page_output` grant, a plugin subscribes to the **content feed**: Caelo reads what the plugin wants once, for every subscribed plugin together, and hands each plugin its part. A search index, a link checker or a sitemap of its own are then derived from what the site really publishes, not from drafts, and no plugin fetches core content piece by piece.

```ts
contentFeed: {
  operation: "feed",
  subscriptions: [
    {
      name: "pages",
      feed: "stage",
      items: "pages",
      details: ["output", "settings", "audit"],
      // `group`: the pages of one group come together; `linked`: the rows of linked pages too.
      ownRows: [{ table: "page_index", key: "page_id" }],
      // Optional: treat modules by how many pages show the same content.
      placementSteps: { thresholds: ["counting.full_max", "counting.reduced_max"], halfFrom: 11 },
    },
  ],
  runInputs: { lists: ["lists.synonyms"], listRoles: ["vocabulary"], ownTables: ["glossary"] },
},
// Checks that span pages (titles two pages share, test queries against
// the Stage's index): one call per Stage audit.
siteAuditOperation: "site_audit",
```

## What a page carries (`output`)

`PageOutputFacts` per page:

- path, URL, language, title, short title, meta description, page type, properties, terms, breadcrumb;
- `noindex`, `notFoundPage`, `hasDeferredContent` (a module a plugin withholds until consent, `data-caelo-deferred`: some visitors see other text; a page-data region is not withheld, and `data-caelo-plugin` only marks a plugin's scripts and styles or a 1.x placeholder nothing fills), `truncated`;
- `modules`, each with its zone (`layout` chrome, `template` block or the page's own `page` placement), kind, content instance, `placementCount` (pages with the module) and `contentPlacementCount` (pages with the same content: the instance's pages, 1 for a page's own content);
- `texts`, one per visible run, each with its module, list entry, the plugin and declared source of the page-data region it sits in (`pluginSlug`, `pluginSource`: rows a module shows between `<!--caelo-src:…-->` markers, [plugin-page-data.md](./plugin-page-data.md); null elsewhere), source (`text`, an attribute, `literal`), heading level, section anchor, `inForm` and `inLink`;
- `links` with the path and target page id they resolve to, and the same module and region attribution.

The audit facts (`details: ["audit"]`, `PluginAuditPageFacts`) attribute their links, texts, headings, images and JSON-LD the same way. A text run belongs to the region at its own place in the HTML, an element to the region it opens in; a start marker without its end marker is no region (the shared grammar's `sourceRegionLookup`, which the core links check uses too).

A page carries at most 200,000 characters of text and 2,000 links (`truncated` says when it was cut), so one page always fits one call. Source: `packages/plugin-host/src/page-output-facts.ts` (extraction), `apps/static-generator/src/page-output.ts` (collection during the build).

## Content feed

### Why

On 2026-12-01 a full Stage audit on a 331-page site in two languages gave up three times (#1839). Every plugin fetched what it checked itself, again per batch and per retry: 724 and 603 reads of their own storage, 57 whole-site reads of shared content of up to 72 seconds each. The database swapped, and a Stage took 508 seconds instead of 50. The feed turns that around: Caelo reads once per chunk, with a few bulk reads that cover every subscription of every plugin, and the plugin receives. A plugin is cheap by design and loses no ability; there are no runtime limits on plugins and no list of written rules.

### Subscriptions

`contentFeed` (manifest and `PluginDefinition`, `packages/plugin-sdk/src/content-feed.ts`) names one handler operation and its subscriptions. It needs the `page_output` grant.

| Field | Values | Meaning |
|---|---|---|
| `name` | `[a-z][a-z0-9_]{0,39}`, unique | The subscription a call is for (`args.subscription`). |
| `feed` | `stage`, `draft` | What the items are read from. `stage`: the staged build, exactly as Publish live ships it. `draft`: the content as editors and the AI change it, on each change's branch, from the change journal ("The draft feed" below). |
| `items` | `pages`; `modules`, `sharedContent`, `lists`, `pages` | What one item is. The stage feed has pages; the draft feed has modules, shared content (content instances), lists and pages. One subscription per `feed` and `items`. |
| `details` | `output`, `settings`, `audit` (stage only) | What each item carries (a draft item always carries its content, so a draft subscription declares no details). `output`: the page's facts (above). `settings`: the plugin's own settings for the page, its modules and its content instances (`entityConfig`). `audit`: the facts the Stage audit reads from the page's HTML (`PluginAuditPageFacts`: head signals, headings, images, JSON-LD, social meta, alternates and the sitemap's, links, texts; docs/quality-checks.md "Page facts"). |
| `ownRows` | up to 4 `{ table, key, group?, linked? }` | The plugin's own rows that belong with each item: every row of the table (declared in `tables`) whose `key` column holds the item's id. One read per table per chunk; `key` must lead a declared index. `group` and `linked` (staged pages only): "Groups" and "Linked pages" below. |
| `placementSteps` | thresholds, `halfFrom` | A module whose placement count crosses a step makes every page it is on come again. |

`runInputs` is read once per run and handed to every call of it (`args.run`): `lists` names configuration paths whose values are list ids (the plugin's synonyms, say), read through the lists core; `listRoles` names list roles (`vocabulary`) whose every list comes with its entries (`args.run.listsByRole`, each entry with its id, so a page's `terms` find it); `ownTables` names tables of `tables` read whole, host-paged. The lists are read as the plugin, with its `cms_admin` grant for `lists.get` or `lists.list`. Together they take at most 256 KB; past that the run fails with the next step (key the rows to items with `ownRows`).

**A table that grows with what editors enter has its own allowance.** A glossary cannot be keyed to pages, and 256 KB hold about 1,360 glossary rows. Such a table is declared `{ table: "glossary", maxBytes }` (at most 32 MB, shown to the Owner with the release): it is outside the shared limit, read once per run like every run input, and measured against its own allowance. A plugin running in the admin's process gets it by reference, so its calls keep their pages (the size of a call is counted without it). A runtime-installed plugin's call crosses the sandbox's line with its run inputs in it: there the run's inputs together stay under 384 KB, and a larger table is read in the handler (`ctx.adminQuery.readAll`, which pages on the wire). Chosen over delivery in parts (a handler is stateless between calls, and a check such as "is this term translated as itself" needs the whole table at once) and over the handler naming what it needs (a page's words would be thousands of keys per call).

### A call and its answer

`ContentFeedArgs`: `feed`, `subscription`, `runId` (the Stage whose build delivers the call, or null in a full pass), `pass` (the full pass's progress, or null), `pages` (the items, in calls of at most 200 pages and 768 KB), `linkedRows` (the plugin's rows of the pages these pages link to, "Linked pages" below), `run` (the run inputs), `more` (the answer to `needs`, below), `publishedPageCount`, and on the last call `final: true` with `removed` (pages the plugin saw before that are gone) and `placementChanges`. `removed` takes at most 5,000 ids a call (`FEED_REMOVED_PER_CALL`, fewer when the run inputs leave less room): an answer's delete list takes 10,000, so a Stage that removed more pages hands the rest over first, in calls of their own (no pages, `final: false`), and the final call carries what is left. A handler removes what it keeps of the pages gone on any call.

Each `ContentFeedPage` carries `pageId`, its `output`, `settings` and `audit` when subscribed, and `ownRows` per table.

The handler answers with a `ContentFeedAnswer`, and Caelo stores it in bulk:

| Answer | Stored by |
|---|---|
| `rows: { <table>: { upsert: [{ key, values }], delete: [key] } }` | `plugin_storage.upsert_many` and `plugin_storage.delete_many`, a few statements per table however many rows, on main, like every write to the plugin's tables (a table with a draft records a snapshot, one without acts at once). In a full pass at once; a Stage's are pending until it commits (`plugin_feed_rows_pending`, applied as the plugin inside the commit, one savepoint per plugin) and dropped when it fails: "A Stage counts only what it committed" below. |
| `collections: { <name>: { upsert, delete, replace, profile } }` | The plugin's collections. In a Stage call they belong to that Stage's index; in a full pass to the next Stage's, as a batch's do. |
| `findings: [{ pageId, rule, severity, message, fix? }]` | `plugin_feed_findings`, per plugin and page, one statement pair for every plugin of the chunk (`content_feed.store_findings`). The findings of the pages given to the plugin in a chunk replace what those pages had; a page given without a finding has none. See "The Stage audit" below. |
| `needs: { pages, ownRows }` | Not stored: the round trip below. |
| `requestFullPass: true` (any call of a Stage) | A full pass, as `ctx.feed.requestFullPass()` asks for it: what the plugin judges every page by changed in a way core cannot see (its vocabularies' topic pages; a page whose language changed under links that name it). Caelo asks once, when the Stage commits; a Stage that fails asks nothing. Ignored in a pass. |

A stage-feed handler may still write through its handles (`ctx.adminQuery`, `ctx.collections`): the answer is the cheap way, not the only one. A write through `ctx.adminQuery` lands at once, also from a Stage that later fails: rows that an audit, a full pass or a later Stage reads belong in the answer, which counts only at the Stage's commit. A draft-feed call writes its own tables only: `ctx.collections` refuses its writes, as the draft answer refuses `collections` (below), because a search index is built with a Stage and a draft call may carry a chat's unstaged text (the call names its feed in `ctx.invocation.feed`).

### Groups

Some checks compare a page with the pages that belong to it: its other language versions, the parts of a series. A subscription names what ties them together on one `ownRows` table: `{ table: "page_variants", key: "page_id", group: "group_id" }`. Then:

- each page carries, in `ownRows[table]`, its own rows and the rows that share the group column's value with one of them (its group's rows): two reads of the table per chunk, by page and by group, whatever the number of pages. A row names its page in the key column, so the plugin sees every member of the group, also one the build does not ship (a draft);
- **the pages of one group come together.** When a page is given to the plugin (it changed, or a full pass reached it), the other pages of its group that the build ships are given in the same call: those of the chunk, and the rest from the staged page store. A group is never split between two calls (a call may pass 200 pages or 768 KB by that one group); a group that ties more than 1,000 pages together (`FEED_GROUP_PAGES_MAX`) is refused for its plugin with the next step, and the other plugins of the chunk go on. The findings of a plugin given more pages in a chunk than one write takes are written in parts;
- every page of the call counts as given: its findings are replaced and its delivery is recorded. So a finding about the group ("this page names a version that does not name it back") is replaced for all its pages whenever one of them changes, and a full pass delivers each group once, at its first page;
- **a page that leaves the build takes its group through one more call.** A Stage knows which pages it no longer ships only at its end, and the staged page store holds a page until the Stage commits. So at the end of a Stage, before the final call, the pages that share a group with a page that left are given again, without it (`regroupAfterRemoval`, `stage.ts`): whatever the plugin judged about the group earlier in the build, it judges again from the pages the build ships.

Without a group, a finding of page A that depends on page B would stay as it was when B changes and A does not. A handler judges only from what the call carries; `needs.pages` fetches other pages, but answers no finding for them.

The group column must lead a declared index, like the key. One table per subscription may declare a group. A page belongs with the pages of the groups its own rows are in.

### Linked pages

`linked: true` on an `ownRows` table (the subscription needs `output`) hands the plugin its rows keyed to the pages a call's pages link to (`output.links[].targetPageId`): `args.linkedRows[table]`, one read per chunk and 10,000 pages linked, each call with the rows of its own pages' links. For a plugin that keeps something per page and judges a link by what it leads to (the language of the linked page, whether it is indexed). A page's facts name the page a link led to when they were taken: a plugin whose check must follow a page published at that address later keeps the link and decides in its whole-site call, as international-site does.

### "Needs more"

A handler that needs something it did not subscribe to names it in `needs`: other pages (`pages: [ids]`, at most 200, with the details of its subscription) or more of its own rows (`ownRows: { <table>: { column, values } }`, at most 1,000 values). Caelo collects the needs of every plugin of the chunk, fetches them in one read per kind for the whole chunk (pages in reads of 1,000, so no request is refused for its size), and calls each plugin that asked once more with `more`, in as many calls as the answer's bytes need beside the run inputs: the own rows first, in parts, then the pages, split like a chunk's (`stageMoreCalls`; one answer in one call could pass a sandboxed plugin's 1 MB line, and the chunk failed again on every try). The needs of a plugin's several calls in one chunk are merged: own rows per table and column, every value any call named; the caps hold over the chunk. One round per chunk: a second `needs`, or one past the caps, fails the call with the next step (subscribe to the items, or keep what crosses pages in own rows).

### No core reads in a handler

A feed call (`invocation.origin === "feed"`) receives what its plugin subscribed to. `ctx.cms.call` is refused with the next step: add the data to the subscription, or name it in `needs` (`pluginCmsRefusal`, `packages/plugin-host/src/capabilities.ts`). Its own storage, configuration and collections stay readable: they are the plugin's own data. Chat tools, panels, workers and public operations keep reading on demand as before.

### Bulk storage operations

For every plugin, shipped or sandboxed, `ctx.adminQuery` has `readAll` (host-paged in one call, up to 100,000 rows), `readByKeys` (the rows whose column holds one of up to 10,000 values), `distinct` (the values of one column), `insertMany`, `upsertMany` and `deleteMany` (up to 1,000 rows a call). On main a bulk write is one change with one snapshot header; on a chat branch each row takes its lock and its snapshot as a single write does. Reads by a column need an index that leads with it, like `list` (docs/plugin-indexes.md).

### Delivery state

Per plugin and item, `plugin_feed_deliveries` (migration 1121) records what the plugin last received: the item's source hash (the staged HTML and page data), the plugin's item hash (the source with its page settings and module steps), the hash of what it received, and the digest it received it under. Per plugin, `plugin_feed_states` holds the digest it has received every item under and its full pass. The digest is the plugin's version and approved artifact, its subscriptions, its configuration without `immediate` fields, and its module, content-block and page-type settings.

A page comes again when its HTML or page data changes, when the plugin's settings for the page change, or when one of its modules crosses a placement step (with `halfFrom` a step also moves with the site's size alone). A page whose HTML changed but whose facts, settings and steps did not is recorded without a call.

### The staged page store

A Stage with at least one subscriber reads the facts of every page whose output changed and keeps them in `stage_page_facts`: each page's facts as the last committed Stage built them, with the source hash they were read from (the page's HTML and page data, the site's hosts and the sitemap's alternates for the page, so a Stage that changes only a public domain or the sitemap setting reads the pages again) and its placements with their counts. It is derived state: a Stage reads what is missing, and a page the Stage no longer builds leaves it. A Stage writes the facts it reads once, as its facts sets (`stage_page_fact_sets`, kept in the row: a set is written once and read whole); a store row names the Stage whose set holds its page's facts, and the commit points the rows at the Stage's sets and drops the sets they replace, so it moves no facts (it used to copy them, #1845's flow budget). The store shows only what a committed Stage built: a Stage that failed leaves its pages to be read again by the next one. A page whose HTML is the same while its placement counts moved (a page that shows the same content came or went) keeps the counts the Stage built without being read again. The full pass reads the committed store; a Stage's `needs` and a group's other pages read its own facts first; a Stage reads only the changed pages, as before.

### At a Stage

The generator, building a Stage, hashes each chunk's pages, and the host answers which pages it must read (the store's hash differs, or a plugin needs it). The host stores the facts it gets, then for that chunk:

1. reads the delivery state of every subscribed plugin in one statement, and each plugin's settings and own rows in one statement per plugin and table (each plugin's tables sit in its own schema behind its own row-level policy, so one statement cannot read two plugins' rows);
2. calls each plugin with its pages, then once more with `more` for those that asked;
3. stores the answers in bulk and records the deliveries of every plugin in one statement, pending for the run.

Deliveries are pending until the Stage succeeds: `collections.finish_stage` commits them in build order inside the build lease, and a failed build discards them (`content_feed.discard_run`), so the next Stage sends those pages again. A plugin whose handler failed, or whose answer rows cannot be stored at the commit, records nothing of the run, and its collections' releases of the run fail, which Publish live refuses with the reason.

**A pass during the build wins.** The Stage records the plugins it delivers to as they are when it opens (`plugin_feed_run_plugins`: the digest, the end of the last full pass). At the commit a plugin whose digest moved, or whose full pass ran, started or was asked for meanwhile, records nothing of the run (its deliveries, findings, rows and collection writes): it judged those pages by what it knew when the Stage began, and the pass may have judged them since. The pages are owed: the running or asked-for pass delivers them, and when none runs a pass of what the plugin lacks starts at the commit (reason `stage`). The Stage's index and audit wait for it.

Only a plugin that is caught up is delivered to at a Stage. One that is not (newly active, a new version, new settings, or it asked) is skipped: its full pass catches it up.

### The full pass

"All pages again" runs in the background, in chunks, with progress. It is due when a plugin's digest differs from the one it has received every page under (activation, a new version or configuration, new module settings), or when the plugin asks (`ctx.feed.requestFullPass()`, op `content_feed.request_pass`).

An ask while the plugin's pass runs does not restart it: the asks made meanwhile come to one more pass after it, so a plugin that asks on every run still finishes each pass, and the audit's hold names the plugin with the next step once it asked during two passes in a row (deactivate it, or update it to a version that asks only when what it judges pages by changed). Run inputs that differ between the ticks of one pass (a glossary edit) bring one more pass the same way: the chunks before were judged by other inputs.

It runs on the scheduler tick (`core:content-feed`, every tick, a slice of 90 seconds), inside the admin's request: it starts no execution, so it books nothing in the job capacity ledger. It walks the staged page store in page-id order for every plugin whose pass is due, sharing each chunk's reads between the plugins at the same place. Its cursor and counts sit in `plugin_feed_states`, so a pass interrupted (a tick cut off, the admin restarted) goes on from its last chunk. At the end it delivers what a Stage changed meanwhile, then the final call (`removed`, `placementChanges`), and commits the new digest. What a Stage changed meanwhile is a page whose source differs from what the plugin received, a page it keeps settings for (each is offered again; only one whose settings moved is called), and, for a plugin with placement steps, a page whose modules crossed a step while its HTML stayed the same (`content_feed.sweep` compares the recorded item hash with the one delivery computes from the placements the Stage stored). The sweep reads the store one window of 1,000 pages per call, by its primary key, with the plugin's deliveries of those pages; only the call after the last window names the pages that left the store (one anti-join of the plugin's deliveries). A round that delivered anything is followed by one more, so the pass ends on a round that found every page received as it is. A handler failure is recorded for the plugin's health, and the next tick retries the chunk.

A pass waits while no Stage has filled the page store. It reads only what a committed Stage built. Its collection writes go to the next Stage's index. `content_feed.status` reports each plugin's state: caught up, catching up (pages done of total), waiting for a Stage, or failed with the error.

### The draft feed

A subscription with `feed: "draft"` hands the plugin modules, shared content, lists or pages as editors and the AI change them, each with its content as the change's branch shows it and the plugin's own rows for it (`ownRows`, keyed to the item's id). It needs the `change_journal` and `cms_admin` grants beside `page_output`: it delivers what a change consumer of those kinds would read. Every read Caelo makes for the plugin is checked as the plugin's own `ctx.cms` call of the same operation would be, for shipped and runtime-installed plugins alike (`draftReadRefusal`): the `cms_admin` grant, and for a receipt that names its operations, the read of each kind (`modules.list`, `content_instances.list`, `lists.list`, `pages.list`) and of each detail (`content`: `page_module_content.list_for_pages`; `shownOn`: `content_instances.rendered_on_many`; `layoutPlacements`: `pages.list_shared_content`; `module`: `modules.list`). A subscriber that fails the check is not called, and its drain records the reason with the next step. `needs` may name only the kinds the plugin subscribes to.

It is built on the entity change journal, with no outbox of its own (docs/dev/state-and-changes.md): every subscriber is a journal consumer (`feed:<plugin id>`) with its own cursor and claim, drained by the change-consumer drain on every journal wake-up, request start and scheduler tick (`packages/plugin-host/src/content-feed/draft.ts`). A drain first reads every subscriber's state in one statement; a subscriber this instance's last drain left with nothing to do is skipped before anything of it is claimed or read while nothing has been journaled since that drain read its settings, its state asks for nothing (no pass running or asked for, no failure recorded) and its consumer neither rebuilds nor pages a read, so an idle tick costs no statement per subscriber (#1845's flow budget). A drain round polls every subscriber's next batch, then per branch:

1. reads the changed items **once for every subscriber** (one read per kind and 1,000 ids, after the polls, so the content is at least as new as every change it answers; every list in one read);
2. reads each plugin's own rows for its items, one read per `ownRows` table;
3. calls the handler once per batch with every subscribed kind (`ContentFeedDraftArgs`: `feed: "draft"`, `branchId`, `modules`, `sharedContent`, `lists`, `pages`, each item `{ id, content, ownRows }`; `content` is null when the item is gone on that branch), at most `FEED_DRAFT_CALL_ITEMS` (500) items and 768 KB a call, its run inputs included (the items get what they leave, as a stage batch does);
4. stores the answer's `rows` on the change's branch (a chat's rows publish with it), then calls once more with `more` for the plugins that named `needs` (`modules`, `sharedContent`, `lists`, `pages` ids, or own rows by value), read together after the first answers were stored; the answer comes in as many `more` calls as its bytes need beside the run inputs: the own rows asked for by value first, in parts of those bytes (a table that matched nothing comes empty in the first), then the items, split like a batch's;
5. commits each plugin's cursor. A plugin whose handler failed keeps its batch (at least once) and waits out its backoff; the others commit.

A draft answer carries rows, `needs` and a pass request. Findings (the Stage audit reads the stage feed's) and collection entries (an index is a Stage's) are refused with the next step, and the batch comes again; a write through `ctx.collections` in a draft call is refused the same way, on main and on a chat's branch. A delete key `{ id }` names a row the handler was given: it is deleted without a read. `requestFullPass` on a batch's call asks for every draft item again, at the next drain after the batch (a change whose reach the plugin cannot name item by item, such as the site's languages); a full pass ignores it. The answers of a batch's calls that name own rows in `needs` are read together: one read per table, every value any of them named (at most 1,000).

**What a draft subscription says (wave 4c).** Each of these is declared in the manifest, read by Caelo once for the whole batch, and tested in `content-feed-draft-details.integration.test.ts`:

| Field | What it does |
|---|---|
| `lines` (required) | The lines of the site the subscription follows, in the change journal's words. `"main"`: what is live in the editor; a chat's change arrives when its Stage lands it. `"branches"`: what chats change before that, each call on its branch. `"all"`: both. A plugin whose subscriptions all follow main does not read the branches' journal rows at all. |
| `details: ["content"]` on pages | The page's placements (`blockName`, `position`, `moduleSlug`, `contentInstanceId`, the module's `fields`, the effective `values`, the `nested` content) and its own SEO texts (`seo`), as stored: links are `caelo:page/<id>` references. One `page_module_content.list_for_pages` read per 200 pages. |
| `details: ["shownOn"]` on sharedContent | The pages the content instance renders on, directly or through a parent (`content_instances.rendered_on_many`, one read per 1,000). A page's own copy is a content instance too: an edit of it arrives as shared content that shows on one page. |
| `details: ["layoutPlacements"]` on modules | Where the module sits in the site's layouts (`layoutId`, `layoutSlug`, `blockName`, `index`), one read for every module of the batch. |
| `ownRows[].group` | The rows that share the group column's value with one of the item's own rows come with it. A draft page also brings the other pages of its group in the same call (`reason: "group"`), as on the stage feed; a call never splits a group (wave 4c). |
| `ownRows[].keepWhenGone` | The end of a full pass removes own rows keyed to an item that no longer exists. A table whose rows outlive their item on purpose (a deleted page can be restored) says so and removes its rows itself. |
| `items: "ownRows"` with `tables` | The plugin's own written rows arrive as items (`args.ownRowChanges`: `{ table, id, row }`, `row` null when it is gone), on the line they were written: a tool's write on a chat's branch reaches a subscription to main when that chat's Stage lands it. A full pass does not walk them; its last call rebuilds what they decide. |
| `runInputs.listTypes`, `runInputs.pageTypes` | Every list type and page type of the site, read once per run as the plugin's own read gives them (`args.run.listTypes`, `args.run.pageTypes`). A change of one starts the draft feed's full pass of a plugin whose draft calls carry them (its derived state may depend on every list or page of the type). |
| `details: ["module"]` on sharedContent | The instance's module: id, slug, display name and field declarations as declared (`content.module`, null when the module is gone), one `modules.list` read per batch. |
| `runInputs.layoutPlacements` | Every placement of the site's layouts with its module's fields and the values it renders (the module's defaults), `pages.list_shared_content { layoutOnly: true }`: site chrome, a few rows whatever the number of pages. |
| `runInputs.pluginTexts` | The texts other plugins offer this plugin to translate (#1323), `lists.plugin_source_texts`, with the plugins whose texts could not be read. |
| `runInputs.liveBuild` | When the newest production build that succeeded started (`deploy.list_runs`), or null: what has reached the live site. |
| a run input's feed | `listTypes`, `pageTypes`, `layoutPlacements`, `pluginTexts` and `liveBuild` take `true` (both feeds) or the one feed whose calls carry them (`"stage"`, `"draft"`); a table of `ownTables` names one with `{ table, feed }`. A read the other feed's handler never uses is not made for it. |

**An item comes again when what it carries changes (wave 4c).** Each item says why it is in the call (`reason`, `DRAFT_ITEM_REASONS`): `changed` (the item itself), `shows`, `module`, `placed`, `group`, `pass` or `needed`; an item that came for several reasons carries the first of that order. Caelo resolves what a batch brings once per branch for every subscriber (`resolveFanOuts` in `draft.ts`):

| Carried | Comes again when | Read once per batch |
|---|---|---|
| a page with `content` (its placements' values) | a content instance it shows changes, directly or through a parent (`shows`) | `content_instances.rendered_on_many`, per 1,000 instances |
| an instance with `module` | its module's fields, display name or slug change, or the module is removed or restored (`module`); not a markup edit | `content_feed.draft_instances_of`, per 1,000 modules |
| an instance with `shownOn` | a page it is on changes its placements, appears, goes or comes back, or the plugin's own rows keyed to that page change (the key column of the pages subscription's `ownRows`; `placed`) | `page_module_content.list_for_pages`, per 200 pages |
| a page with an `ownRows` table that has a `group` | a page of its group comes (`group`): the group's other pages come in the same call, and a call never splits a group, as on the stage feed | the companions' content and rows, once per call batch |

A write on main journals its row and its snapshot; only the row says which columns changed, so the snapshot of a main write brings nothing (a title edit is no placement change, a markup edit no field change). On a branch the snapshot is all there is, and it brings what it may have changed. A full pass walks main's items of the kinds whose subscription follows main; a subscription to the branches alone has nothing on main to be given.

**The full pass over the draft** ("every draft item again") is the consumer's resumable rebuild: on first sight (activation), when the plugin's digest moved (a new version, new settings), when it asked (`ctx.feed.requestFullPass()`), or when its cursor fell behind the journal's horizon. It walks main's items in kind and id order, 200 per chunk, its cursor on the consumer and its progress in `plugin_draft_feed_states` (migration 1123), at most 10 chunks per drain, so it resumes after an interruption. Changes made while it runs come after it (the rebuild moved the cursor first). A subscriber that follows chats' branches first takes in the branch changes it has not received, each on its branch, and its pass begins once it is caught up: the pass walks main only, and moving the cursor first would skip them. At its end, own rows keyed to an item that no longer exists on main are deleted, then the handler gets its final call (`final: true`).

### Own rows with a render chunk: what every render point reads

A render point asks a plugin about a chunk of items: the pages of a head, list-source, content-variants, share-image, structured-data or sitemap call, the pages whose addresses a URL contribution annotates, the pages of a link-resolve call, the modules of a deferrals call, a language and the lists a page batch shows for list resolve. A Stage keeps a page only while nothing it showed changed (`docs/dev/build-record.md`), so each point declares, in the manifest the Owner approves, what its answers depend on (`renderOwnRows.<point>`, #1843 and #1880). One plugin model: the declaration is data the host enforces for a shipped and a runtime-installed plugin alike, never trust.

```ts
renderOwnRows: {
  contributions: {
    // The page's own row, and every row of the page's group.
    byItem: [{ table: "page_variants", key: "page_id", group: "group_id" }],
    // Small tables, whole.
    tables: ["locales"],
    // Rows of fixed keys, or of a key prefix.
    byValue: [{ table: "settings", column: "key", equals: ["prefix_default_locale"] }],
    // The columns that decide an answer: a change of others reaches no page.
    columns: { page_variants: ["page_id", "group_id", "locale_code", "created_at"] },
    // What the call asks core, and which pages its input names.
    core: [
      { operation: "pages.list_statuses", pages: "group" },
      { operation: "site_defaults.get" },
    ],
  },
  contentVariants: {
    byItem: [{ table: "page_variants", key: "page_id" }],
    // The rows of the page's language (its link-resolve variant).
    byLanguage: [{ table: "chrome_variants", column: "locale_code" }],
    core: [{ operation: "list_types.list", pages: "site" }],
  },
  deferrals: { byItem: [{ table: "module_guards", key: "module_id" }], tables: ["settings", "categories"] },
  listSources: {
    tables: ["categories", "settings", "tags"],
    distinct: [{ table: "module_guards", column: "category_key", where: { status: "gated" } }],
  },
},
```

The operation reads them from the call:

```ts
head_contributions: async (ctx, args) => {
  const q = renderRowsQuery(ctx.adminQuery, args); // answers from args.ownRows
  const mine = await q.list("page_variants", { anyOf: { page_id: args.pageIds } });
  const group = await q.list("page_variants", { anyOf: { group_id: mine.map((r) => r.group_id) } });
  …
},
```

**What a declaration says** (`packages/plugin-sdk/src/render-own-rows.ts`):

| Field | Rows | A page records |
|---|---|---|
| `byItem` | whose `key` column holds one of the chunk's ids; with `group`, also every row whose `group` column holds what an item's own row holds there | `pluginRow:<plugin>/<table>/<key>=<page>` and `…/<group>=<group>` |
| `byLanguage` | whose `column` holds the page's language (`contentVariants` only: the point Caelo asks with each page's language) | `pluginRow:…/<column>=<language>` |
| `byValue` | whose `column` equals one of `equals`, or starts with `prefix` | `pluginRow:…/<column>=<value>`, `…/<column>^<prefix>` |
| `tables`, `distinct` | the whole table (at most 256 KB with the value reads, `RENDER_OWN_ROWS_BYTES`) | `pluginTable:<plugin>/<table>` |
| `byKey` | rows the call finds itself, each read naming values of `column` (list resolve: the translations of the lists a batch shows; `as: "address"` for list addresses) | per list, content or plugin source the page shows |
| `core` | `pages.list_statuses`, `pages.resolve_public_urls` (`item`, `group`), `site_defaults.get`, `list_types.list`, `page_types.list` (`site`), `lists.list`, `modules.list`, `content_instances.list`, `pages.list`, `pages.list_shared_content` (`scope`, list resolve) | each named page's face (`entry:<page>`), or the kind's catch-all key |

Every page read by a key also records `pluginReaders:<plugin>/<table>`, and every page a declared point answered records the plugin's settings (`pluginTable:<plugin>/caelo_config`). A column a page reads by key leads an index of its table (the manifest check says which).

**The host** (`packages/plugin-host/src/render-own-rows.ts`) reads the declared rows once per chunk, as the plugin, on the render's branch and inside whatever transaction the render runs in, shares them across the points of one render pass (`render-pass.ts`; asked for more keys than one read takes, as when a preview composes every page's address, it reads the table whole), and passes them as `args.ownRows`, `args.ownRowsCover` (what each table's rows cover) and `args.distinct` (per `<table>.<column>` and its `where`, `renderDistinctKey`; `renderRowsQuery(...).distinct` answers from it). Add `...renderOwnRowsArgs` to a strict argument schema. While the call runs, its invocation carries a gate (`render-gate.ts`): a storage read outside the declaration, a read of a visitor table, a core operation the point does not declare and a core read whose pages leave its relation are refused with the next step, so the render point fails loudly (a build stops; a Stage records a render failure, which Publish live refuses). A declared site-wide core read (`site_defaults.get`, `list_types.list`, `page_types.list`) is made once per render pass. `renderRowsQuery` refuses a read the received rows cannot answer in full, never answering with fewer rows. A sandboxed plugin receives a call as one message: when the rows keyed to the items would take more than half of it, they stay behind and `renderRowsQuery` reads them through the handle, which the gate holds to the call's keys. So read declared rows through `renderRowsQuery`, not from `args.ownRows` directly.

**The Stage** (`docs/dev/build-record.md`): each page's record keeps the keys of what its points read (`PluginRenderReads.page`, taken by the generator per chunk; a list source's only on a page that shows one of the plugin's sources). The drain names, for a changed row, the keys its key columns hold now (`render-read-changes.ts`): an insert or an update of no key column reaches the pages that read those keys, an update of columns no point reads reaches none, a delete or an update of a key column reaches every page that read the table by a key. A shared list's overlays are compared from one build to the next (`list:<id>` facts), a content's local list follows its translations by list address. A point without a declaration keeps its old access, and its plugin is opaque: a change of data it read builds every page, and the Stage names the plugin.

### Cost

Per chunk, the core reads (the staged page store, the delivery state, the run's inputs once per run) do not grow with the number of subscribed plugins; each plugin adds one read per own-row table and one for its settings, whatever the number of its pages, batches or retries. `content-feed.integration.test.ts` measures it.

### The Stage audit

Page checks in the Stage audit come only from the feed's findings; checks across pages are one call per audit.

**Findings.** A handler answers its findings of the pages it was given (`findings`, each naming its page): the pages of the call, or on the call with `more` the pages of the call that asked. The host keeps them per page while the chunk runs and stores them at its end (`deliver.ts`): the findings of every page given to the plugin replace what the page had, a page given without findings has none, and a page recorded without a call (its facts, settings and steps did not change) keeps its findings. A page the Stage no longer builds loses its findings with its delivery, at the Stage's commit (`commitContentFeedRun`) or at a pass's end. Refused, so the plugin's part of the chunk fails and nothing of it is stored (its deliveries are not recorded, and the next Stage sends the pages again): a finding for a page the call did not give (it would never be replaced), more than `FEED_FINDINGS_PER_PAGE` (50) for one page (one finding per rule and page), more than `FEED_FINDINGS_PER_ANSWER` (10,000) in one answer, and findings on the final call. The page's `audit` facts are part of what the plugin received: a JSON-LD block that changes comes again although the output facts are the same.

**The audit facts.** The generator extracts them for every page a Stage reads, beside the output facts, with the extractor the audit's own checks use (`packages/plugin-host/src/audit-facts/`, re-exported by admin-core `quality/checks/page-facts.ts`): the HTML as it ships, the site's hosts (its origins and public domains) and the sitemap's alternates of the page (the seo pass's, before sitemap.xml is written). The staged page store keeps them (`stage_page_facts.audit_facts`), so a full pass and a plugin activated later read them too.

**What the audit reads.** For each active plugin on the feed's terms (`feedAuditContributors`: a subscriber to the staged pages, or a plugin with a `siteAuditOperation`; the audit calls no plugin for page checks), the audit's job adds one check `plugin.<slug>`:

- the stored findings (`feed-findings` report → `content_feed.audit_findings`, no plugin call): the most severe `MAX_FINDINGS_PER_CALL` of the staged pages, with the count, so the report says what it left out. The op also compares the plugin's deliveries with the staged page store: a staged page the plugin did not receive in its staged form fails the check with the pages and, when its handler failed on this Stage, the error (`plugin_feed_states.stage_error`). A partial set never reads as clean;
- its whole-site call (`siteAuditOperation`, report `plugin-findings`, label `site`), once per audit: `{ pages, runId, pageUrlStyle }` → `{ findings }`. It goes through the audit's call ledger (`quality_audit_plugin_calls`, #1842), so a later attempt of the audit gets its recorded answer instead of running it again.

**The audit waits for a plugin that is catching up.** While a subscriber's full pass runs or is asked for (`content_feed.status` `catching_up`), its findings of the staged pages are not all there. The audit's job is then not started: the audit stays `queued`, and the admin records for whom it waits and how far (`quality_audit_runs.feed_wait`, `quality_audits.set_feed_wait`): at the Stage's end (`startQualityAuditJob`) and on every tick (the reporting-job backstop's `listUnstarted`, which runs after the tick's `core:content-feed` slice, so the audit starts in the tick that ends the last pass). There is no time limit: the passes progress on the tick and the audit follows them. While it waits:

- Publish live refuses the Stage with `Publish live is blocked until the quality check of the staged build finishes. It waits for seo is re-checking 331 pages for its new settings, 120 done; it starts on its own when that is done, and Publish live follows its result.` (`decideGate`, the editor's toolbar and the Owner's quality settings show the gate's message);
- `get_quality_audit` and `list_quality_audits` say `Audit queued — it waits for …`, and `check_stage_audit` names the plugins re-checking every page before a Stage is suggested.

A pass that failed, or one that waits for a Stage to fill the store, does not hold the audit: the audit runs, and the plugin's check fails with the reason and the next step (fix the plugin and run the check again; Stage again for a plugin activated after the Stage). A pass that starts while the audit runs (its plugin's settings changed meanwhile) fails the plugin's check the same way: its findings are not complete.

**The audit waits for the draft feed too (review of #1845).** A plugin's whole-site check may read state its draft feed derives (consent-manager's verdicts of the embeds a build withholds: an unclassified embed blocks Publish live). Each audit records the change journal's position when it is queued, after its Stage merged (`quality_audit_runs.journal_mark`). While a draft subscriber of a plugin that declares a `siteAuditOperation` has not processed the journal up to that mark, or its pass over the draft runs, the audit holds the same way, in words (`consent-manager is taking in the changes made before the Stage`, `… is re-reading every draft item for its new version, 120 of 400 done`; `content_feed.draft_audit_wait`). Whether a cursor has processed the journal up to the mark is read by key, with both positions as statement parameters (`journalSeenBy`, query-api): a statement that took them from their columns read the whole journal on every audit wait. A subscriber whose last delivery failed (it backs off and retries; `plugin_draft_feed_states.delivery_error`) holds nothing: its plugin's check fails with the error and the next step, never passes on stale state, and the record clears once it delivers again.

**The search index waits too (wave 3).** A plugin that is catching up receives none of a Stage's pages, so the Stage's index of it waits for its full pass: its releases are recorded `waiting` (`collection_releases.state`, migration 1123), and while a run has one its index job does not start. Publish live refuses the Stage with `site-search's pages index waits for site-search is re-checking 331 pages for its new settings, 120 done: it is built when that is done, then Publish live opens`; `get_stage_status` says the same (`waitsFor`). The pass's end plans the waiting releases with its collection writes (`releaseWaitingCollections`, inside `content_feed.pass_step`), and the tick's content-feed task starts the run's index job: no second Stage is needed. A release waits only for a plugin that still runs: the tick's backstop (`collections.unstarted_runs`) ends the wait of a plugin that was deactivated or no longer runs, with the reason, so the run's other indexes are built. A newer Stage that finishes meanwhile supersedes an older one that waits: the older one's waiting and pending releases fail with `superseded: a newer Stage (run …) finished while this one waited`, and only the newest Stage's index takes the pass's writes. A plugin whose pass ended during the build (it was not caught up when the build began, and is now) gets a pass of what the Stage changed meanwhile (reason `stage`, in the sweep phase) when anything is owed; otherwise its releases are planned at once. Together with the audit's wait, Publish live never ships a Stage whose audit lacks a catching-up plugin's findings, or whose search index lacks its entries.

**A Stage counts only what it committed (wave 3, review of #1845).** A newer Stage that is still building, or one that fails, must change nothing an older Stage's audit, a full pass or another Stage reads. So everything the feed takes from a Stage counts only at its commit: the facts it read (its `stage_page_fact_sets`, named by no store row until the commit), its findings (`plugin_feed_findings_pending`; an empty list means the page has none now), the own rows its answers write (`plugin_feed_rows_pending`), the pages it no longer builds and its counts (`stage_page_store_pending`), and the passes its answers ask for. The commit applies them in one transaction, the rows as each plugin through its own storage operations; a failed or superseded Stage drops all of them (`content_feed.discard_run`), and its build forgets the host's run state. A Stage whose process died (out of memory, an instance replaced during a release) never runs that failure path: the orphan sweep that marks its run failed drops them in the same transaction (`failRunIfOrphanedInTx`), and the start of every site build drops what a run that failed before its commit left behind (`discardOrphanedFeedState`): its facts sets, which have no foreign key, so nothing else would, and its pending rows, deliveries, findings, module counts, plugin list and store end (a build the sweep marked failed while its process lived on, which then died before its commit; one that died after its last delivery may hold only the store end). One read, the runs found through the key of every table a run's feed state lives in and each candidate checked by key lookups the planner cannot turn into joins, so its cost does not grow with the sets in either plan mode; a run that committed (`stage_output_commits`) is never read again, so its named sets cost nothing at a build's start. A dead run's state then goes run by run, by key. The commit reads the pending rows in parts of 50 records, by plugin, so it never holds a large Stage's rows in memory at once; a plugin whose rows span parts is applied under one savepoint, so a part that fails takes the earlier parts back. The staged page store then holds what the last committed Stage built, which the audit's coverage check compares deliveries with.

The exclusive upsert lock a commit takes on a plugin table it lands more than 32 keys of (#1659, `upsert-key-locks.ts`) is held until the commit's transaction ends. Measured locally (M3 Pro, Postgres 17, one plugin writing a row per page, the store, deliveries and findings of every page committed with it): about 0.9–1.0 s at 3,620 pages and 3.2–4.9 s at 20,000, so about 8–12 s at 50,000 pages. It holds back only upserts into that same table, which shipped plugins write from their feed answers alone; a chat tool of an installed plugin that upserts into its own feed table waits for the commit. A lock per key instead would hold one shared lock-table slot per page until the commit, which #1659 bounded for good reason. A write a handler makes through `ctx.adminQuery` is not part of this (above).

**Cost.** Per chunk the findings add one statement pair for every plugin together. Per audit and plugin one read of its findings and one comparison of its deliveries with the store (`readScope: "site"`, once per audit), and one whole-site call. Before, a plugin's page checks were a call per batch of at most 200 pages, each reading what its pages needed, again on every attempt.

### consent-manager on the feed

Its embed verdicts and value hosts come from the draft feed (`feed.ts`, a pure function of the call: a changed instance's hosts replace its stored ones, and its module, when it did not change itself, comes in the `more` call with its rows read after they were stored). Its render hooks read nothing (`renderOwnRows`). Its audit is one `siteAuditOperation`: the verdicts still pending (one read) and their modules. There are no page findings: a module nobody ruled on is left out of the built page, so the page carries nothing a finding could point at, and one decision resolves it everywhere. Measured at searchVIU's shape (331 pages, 65 modules, an instance per placement; `consent-feed-measure.integration.test.ts`, the same file on main before the move), its storage operations: catch-up after activation 57 → 21, one change batch 8 → 8 (reads 5 → 5, bounded whatever the site's size), one editor preview 19 → 12, one Stage 27 → 16, the audit call 2 → 1 (and one read of the pending modules instead of every module).

### international-site's Stage audit on the feed

Before, core called the plugin once with every staged page and once per batch of a hundred pages with their facts, and every batch call read what its rules needed again: the glossary, the neutral terms, the site's home, the shared content of its pages, the variant rows of the pages its facts named and other plugins' texts (#1632, #1721 had already cut that to what a batch names). Now:

- **The page checks are feed findings** (`packages/plugins/international-site/src/feed.ts`, a pure function of the call). It subscribes to the staged pages with `audit` and `output`, its `page_variants` rows with `group: "group_id"` and `linked: true`, and its `page_audit` row; the languages, the glossary, the neutral terms and its settings are run inputs. A call carries whole language groups, so page language, hreflang, canonical, untranslated text, glossary and number format are judged from the call alone and replaced for the whole group when one version changes. Which text of a page is shared content comes from the page's output facts (a layout module; a page placement whose content more than one page shows, or that ships a language's version of shared content).
- **What a group cannot answer is the whole-site call's** (`site-audit.ts`, `siteAuditOperation`): where a link into another language should lead (the page it reaches, that page's versions, every language's home), whether an alternate outside the group is a page at all, and findings about shared markup, which name no page and are filed once. The handler keeps what that needs of each page in its `page_audit` row (every staged page has one, with the language it was judged in; `noted` marks the rows that carry something): the page's links into another language (the language of a linked page comes from `linkedRows`), alternates outside its group, shared-markup findings. The call reads the variant rows, the noted rows and the shared content once per audit, and answers the site rules and the list-translation findings as before.
- **Run inputs that change every page's findings** (the glossary, the neutral terms, the languages, the texts of other plugins a translation keeps as they are) are digested into a mark in the plugin's `settings`; a Stage's last call that finds another mark asks for a full pass. The glossary has its own allowance as a run input (below): 256 KB hold about 1,360 terms, and a glossary of 20,000 must not stop the plugin. The kept texts are judged on every call that judges pages, from the run input `pluginTexts` (the texts other plugins offer, read once per run) and the plugin's own translation rows of them (one read per language and call); they are stored nowhere. The whole-site call is read-only: core runs it as a render, which writes nothing (an earlier version stored the kept texts there, and the refused write failed the plugin's check on every bilingual site with consent-manager, #1845).

The findings are the same, rule for rule and page for page, as the older path's on a staged site with bent pages (`international-site-audit-parity.integration.test.ts`; its golden file was written by the older path). Three edges differ:

- a hreflang alternate that names a page outside the page's own language group was compared with that page's facts (noindex, its canonical, whether it names the page back) only when both happened to fall into one batch of a hundred. It is now judged for "is it a page of the build" alone, on every Stage alike;
- content counts as shared by the published pages that show it, where the older path counted placements: a block synced to one published page and one draft was shared before, and is the page's own text now;
- the language-link rules are judged by the whole-site call from the links each page's row notes, against the build as it is at the audit. So that no link's verdict goes stale while its page is not built again, a row notes every link into another language and every link whose address may still get a page of another language (no page answers there yet), and it keeps the language its page was judged in: **a page that comes with another language than it was judged in asks for every page again** (`requestFullPass` on that call of the Stage, asked once at the Stage's end; the audit waits for the pass). A published page keeps its address through a change of language until the Owner approves the move, so links that name it reach a page of another language without their own page changing (`international-site-audit-parity.integration.test.ts`, second test).

**Cost** (`international-site-feed-measure.integration.test.ts`: 175 language groups and 12 pages in one language, 362 pages, and five times that, 1,810; the same file on main before the move; every Query API operation run by the plugin or for it).

| | 362 pages, before | now | 1,810 pages, before | now |
|---|---|---|---|---|
| Activation and catch-up | 720 | 23 | 3,522 | 29 |
| The first Stage and the feed's catch-up | 96 | 104 | 338 | 385 |
| One change batch | 234 | 23 | 1,074 | 23 |
| One editor preview | 31 | 30 | 32 | 31 |
| One Stage | 110 | 78 | 352 | 235 |
| One Stage audit's plugin check | 65 | 23 | 246 | 23 |

The audit's check took one call and four fact batches before, each reading its inputs again. The change batch (a page's copy, a shared block on a fifth of the pages, the header) and the activation's rebuild compared each source page's fingerprint with two core reads per page (`pages_seo.get`, `page_module_content.list_for_page`); they read 200 pages per call now (`page_module_content.list_for_pages`, wave 4b), so the batch costs the same on both sizes and the rebuild grows by one read per 200 language groups. A preview is a page's own cost.

What still grows with the site is work per chunk, never per page. A Stage delivers its pages to the handler (twelve operations per hundred pages of a full pass, which the first Stage after activation is) and asks the render points per batch of 200 pages: at 1,810 pages a Stage builds nine batches, and each costs about five reads of the plugin's rows for URL annotations that core asks for while it resolves addresses (outside the build's pass), one each for hreflang, chrome variants and the link partition, and the list overlays' scoped reads. A Stage that rebuilds every page is the generator's known limit (#1003); nothing here adds work per page to it.

The same change batch flags 36 of 175 language versions: one for the page whose copy changed and 35 for the one shared block, which every page that shows it counts as its own text (#1862).

**Render points in a build (wave 4b).** A build's render points (hreflang, the language switch, URL annotations, chrome variants, the link partition, list overlays) each asked per page batch and read the plugin's rows again: the languages, the batch's variant rows, the published-version matrix. A build now names its pass (`invocation.buildPassId`, the same on every plugin call of one build, [branch-aware-plugin-storage.md](./branch-aware-plugin-storage.md)), and the plugin's per-pass memo, which shared these reads inside one editor preview, shares them across the points and batches of one build: what no batch changes is read once per build, a batch's rows once for all its points. The memo keeps its most recent keys, so it does not grow with the site. What a build renders is byte for byte what it rendered before (`international-site-render-parity.integration.test.ts`).

The marker is a build's own because a `renderId` means an editor preview to the sandbox: a build's list-overlay calls had carried their pass as a `renderId` since #1307, which gave a runtime-installed plugin 5 s instead of 60 s for a page batch, and a kept link-partition read minted a `renderId` for itself in a build as well. Both carry the build's marker now (`external-list-resolve.integration.test.ts`: a plugin that takes 8 s answers a build's call).

**Its derived state on the draft feed (wave 4c).** The plugin keeps three kinds of derived state: which language versions are out of date, which translations of shared content are, and the statuses of the list translations. Its change consumer (`translation_staleness_tick`, with a rebuild of its own) read the content of every change from core; it is gone, and the plugin declares draft subscriptions instead, all following main (a chat's change counts once its Stage lands it): pages with `content`, their `page_variants` rows by group and their `page_prop_translations`; shared content with `shownOn` and `module`; modules; lists; its own `page_variants` and `locales` rows as items. The handler (`packages/plugins/international-site/src/draft-feed.ts`) reads no core content:

- **Page staleness.** A source page comes when it changed or a content instance it shows did, with its language versions (its group) in the same call: an up-to-date version whose fingerprint no longer matches is flagged, except one that only lacks the source's first meta description (it has its own) or that was made before page properties joined the fingerprint and has them translated. A version's own change brings its source along, which is no change of the source. A change is compared exactly; a full pass as a rebuild compares (a backfilled fingerprint counts).
- **Chrome staleness.** A changed module or instance re-checks the layout chrome (a run input: every placement, so a removed module that shifts the others is seen) and the call's shared instances (with their module).
- **List translations.** The call's lists and instances (an instance comes when it changed, its module's fields changed, or a page it is on changed its placements or its language) are reconciled with the texts other plugins offer (a run input), per target as before (`list-reconcile.ts`). Orphaned rows a production build made live (`runInputs.liveBuild`) are collected in two calls: their targets come through `needs`, are reconciled first (an entry restored since keeps its rows), and the rest is deleted.
- **Every item again.** A change of the site's languages or a removed language version asks for a full pass of the draft (`requestFullPass`); a list or page type change starts one by itself. The pass walks every page, instance, module and list on main; its last call re-checks the layout chrome and the offered texts. A list or instance deleted while the plugin did not follow the journal comes to the pass's end as gone (`goneFrom`, below), so its rows are orphaned as a delivered deletion would orphan them.

The handler reads its own rows where they are not keyed to an item, each as one bulk read per call, never per item: the chrome variants (once per call), the list translations of the call's targets (by target, 1,000 per read), the languages of the pages the call's instances are on (one read), the orphaned rows (by status, once per production build). This is the rule for every handler ("Reads a handler makes of its own rows" below). Core content never.

What it derives is the same as before, step for step (`international-site-staleness-parity.integration.test.ts`, golden file written by the consumer at 8b57591a9: thirteen edits on a site in two languages, the three kinds after each). The same file resets what the plugin derived and has a full pass, resumed after every chunk, derive it again (maintained == full pass), and links a version and edits its source in a chat: main sees nothing until the chat's Stage. `content-feed-draft-fanout.integration.test.ts` covers the feed's side.

### A full pass ends where normal delivery ends (`goneFrom`)

A full pass is the rebuild from source: it must leave the plugin's derived state exactly as normal delivery would, also for an item deleted while the plugin did not follow the journal (it was not active, or its cursor fell behind the journal's horizon). A pass walks only the items that exist, so such an item never comes. A draft subscription therefore names the own columns that point at items of its kind, as they are or behind a prefix:

```ts
{ name: "draft_lists", feed: "draft", items: "lists", lines: "main",
  goneFrom: [
    { table: "list_value_translations", column: "target", prefix: "list:" },
    { table: "term_translations", column: "list_id" },
  ] }
```

At the pass's end Caelo reads each column's distinct values once, asks which of the items they name still exist on main (`content_feed.draft_exists`, 1,000 per read), and hands the gone ones to the handler with no content, in chunks, as their deletions would have come. Rows of `ownRows` tables declared `keepWhenGone` are handled the same way; other own rows of a gone item are removed by Caelo. international-site declares its list translations' targets, so a deleted list or instance has its rows orphaned by the pass (`international-site-lists.integration.test.ts`, "a list deleted while the plugin did not follow the journal").

### Reads a handler makes of its own rows

A handler receives the rows keyed to its call's items, and its run-input tables once per run. It may read other rows of its own storage when they are not keyed to an item (international-site's chrome variants, a target's list translations), as **one bulk read per call** (`readByKeys` with every key, `readAll` once, `list` with `anyOf`), never one read per item: the measurement before activation refuses a handler whose cost per page grows with the site, and the validator's writing hint names a read inside a loop.

### Measurement before activation

Decision 5 of #1843. Before a plugin runs, every content-feed handler is measured on two generated sites, of 50 and of 5,000 pages (`packages/plugin-host/src/cost-measure/`): pages with their output and audit facts, modules, shared content and lists. Each subscription gets a full pass twice, as the feed calls it (chunks, own rows and run inputs handed over, the needs round, the answers stored); the plugin's own storage and search collections are held in memory, so no database is touched. The second pass counts what the handler asked of its storage: calls, and rows handed back, per page. Then one ordinary Stage (or change batch) of a chunk with nothing else changed.

- **The call is a production feed call** (#1845): origin `feed`, the call's feed in `ctx.invocation.feed`, a Stage's run id on the Stage and none in a pass, and the handles the plugin's grants give a feed call. What would reach outside the plugin (`ctx.ai`, `ctx.imports`, chat tools, consent purposes, the public API, public-table reads) answers empty and counts as a call; what a production feed call refuses (a core read through `ctx.cms`, a public-table write, a mail) is refused with the host's words. No grant stands behind any handle.
- **What refuses.** A cost per page that grows with the site: more than twice the small site's on the large one and above a small allowance a page's own keyed reads stay under, or a full pass asked for (`requestFullPass`) on the ordinary Stage or change, which would re-read the whole site every time. The refusal names the handler, what grew, the call that read the most, and the next step. Besides growth: a feed rule a production call breaks too (a core read, a public-table write, a mail, asking for more than a chunk carries, an answer that is no feed answer), a handler that throws on a generated site, and own rows past 128 MB in memory (`MEMORY_STORE_BYTES`). Each refusal is in the host's words with the next step.
- **What leaves it unmeasured, not refused.** The measurement as a whole takes at most 10 minutes (`MEASURE_TIME_MS`), each call its sandbox budget. A full sandbox pool (`SandboxBusy`) or the time bound is no fault of the plugin: the result is `unfinished`, with the next step to measure again, and until a measurement finishes the plugin cannot be approved.
- **Runtime-installed plugins** are measured in the Deno sandbox when they are submitted (`plugins.stage_installation`, `submit_plugin`, an upload in Settings → Plugins → Installations), before any approval, against the in-memory model only: a check before activation, as the validator is. The result is stored with the submission (`plugin_installation_versions.feed_cost`, the row of exactly that artifact digest) and shown on the review; `submit_plugin` hands the verdict and the next step to the AI that wrote it. `plugins.approve_installation` refuses an artifact the measurement refused or did not finish; submitting the same package again measures an unfinished one again. Activation measures nothing.
- **Shipped plugins** are measured in CI (`packages/admin-core/src/quality/__tests__/shipped-feed-cost.test.ts`, all ten), and the release carries the result: `packages/plugins/<slug>/feed-cost.json`, bound to the release it measured (slug, version, and the digest of its manifest without its client files, whose text depends on the toolchain that built it: `feedCostDigest`); the test fails when the file is missing or differs from what the code measures (`CAELO_WRITE_FEED_COST=1` writes it). A shipped release that waits for the Owner (#1420) shows that measurement on its approval card (`plugins.preview_approve_release`, the proposal's preview, the Settings → Plugins dialog): "Measured before activation: what it reads per page does not grow with the site.", then per handler its own rows read per page on each site. The signed release manifest carries the same record per plugin (`plugins[].feedCost`, docs/dev/release-manifest.md), so the approval Settings → Updates offers before an update installs (#1894) shows it too. Nothing of the release runs in the admin to tell; a release whose record measured another release says it is not measured.
- **The writing hint.** The validator names a storage or core read inside a loop or an iterating callback (`ValidationResult.warnings`, kind `fetch-in-loop`); `submit_plugin` appends it to its result. It refuses nothing: the measurement decides.

What the measurement does not cover yet: the whole-site audit call and the render points (their reads are core reads through the broker, which the in-memory model does not answer), and a plugin's behaviour that depends on data the generated site lacks (international-site without languages judges nothing); #1869 extends it. The shipped plugins' measured costs are in PR #1845.

### Cancellation down to the statement

A caller that gives up stops the plugin's SQL it started. `withCancellation(signal, fn)` (query-api `cancellation.ts`) makes every transaction the adapter opens for `fn` cancellable: one asked for after the abort takes no connection, and a running one carries a tag of its own in `application_name` (`caelo/<op>#<id>`), so the abort cancels exactly its backend's statement (`pg_cancel_backend`); the transaction rolls back and the operation answers that it was cancelled. `runPluginOperation({ signal })` runs the handler in that scope, so every storage and broker call of the plugin (in-process or from the sandbox) stops with its caller.

The tag reaches the backend before the abort can act on it, so an abort as the transaction begins stops it before its work runs. What an abort does not stop: Postgres cancels only a statement that runs. An abort while the transaction is idle between two statements (its code awaits something else) cancels nothing; its further statements run and it commits. Only the scope's later transactions are refused.

Wired today: a Stage audit's whole-site call. Its call ledger renews the call's claim while it runs; a renewal that finds the claim gone (the audit ended: a newer Stage superseded it) aborts the call, and the plugin's running statement ends (`quality-audit-plugin-calls.integration.test.ts`, on a read waiting on a lock). An audit that ended while its plugin ran stops its job instead of running Lighthouse. Feed deliveries during a stopped Stage and plugin calls of a request that ended are the next callers to pass their signal (#1869).

### The journal consumer

Since #1843 a plugin follows the change journal only through its draft subscriptions: its consumer is `feed:<plugin id>`, drained with every other subscriber's (`change-consumer-loop.ts`). The declared `changeConsumer` is gone; a manifest that still names it, or the removed `auditFindingsOperation` or `pageOutputObserver`, is refused with the next step when it is staged. An installed plugin whose release the Owner approved before #1843 and that still names one of them is of manifest format 1, so it stops at its next load with the rebuild step, like every stored format-1 artifact ([plugin-tables.md](./plugin-tables.md) §1): the error is the plugin's (class `plugin`), its status stays the Owner's, and its version on the content feed, approved by the Owner, runs again. On an install updated from a release before #1843, the draft consumer retires the plugin's old `plugin:<id>` consumer when it is created; a later contract release deletes what is left, together with the page-output observer's four tables (#1868).

## What a handler may write

Its own `tables` and, in a Stage call, its collections. The answer's `rows` and writes through `ctx.adminQuery` go to the tables the plugin declares; a table only a person's approval changes (`writes: "approved"`) and a URL table (`urlTables`) refuse them with the next step. A write to a `publish: { when: "now" }` or `both` table reaches visitors at once, as every write to such a table does, so a row visitors may see only after Publish live belongs in a `publish: { when: "release" }` table ([plugin-tables.md](./plugin-tables.md) §2.1).
