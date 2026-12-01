# Page output for plugins

Epic #1644, R1 (issue #1647); the content feed, issue #1843. With the `page_output` grant, a plugin subscribes to the **content feed**: Caelo reads what the plugin wants once, for every subscribed plugin together, and hands each plugin its part. A search index, a link checker or a sitemap of its own are then derived from what the site really publishes, not from drafts, and no plugin fetches core content piece by piece.

```ts
contentFeed: {
  operation: "feed",
  subscriptions: [
    {
      name: "pages",
      feed: "stage",
      items: "pages",
      details: ["output", "settings"],
      ownRows: [{ table: "page_index", key: "page_id" }],
      // Optional: treat modules by how many pages show the same content.
      placementSteps: { thresholds: ["counting.full_max", "counting.reduced_max"], halfFrom: 11 },
    },
  ],
  runInputs: { lists: ["lists.synonyms"], ownTables: ["glossary"] },
},
```

## What a page carries (`output`)

`PageOutputFacts` per page:

- path, URL, language, title, short title, meta description, page type, properties, terms, breadcrumb;
- `noindex`, `notFoundPage`, `hasDeferredContent` (a withheld module or a baked plugin region: some visitors see other text), `truncated`;
- `modules`, each with its zone (`layout` chrome, `template` block or the page's own `page` placement), kind, content instance, `placementCount` (pages with the module) and `contentPlacementCount` (pages with the same content: the instance's pages, 1 for a page's own content);
- `texts`, one per visible run, each with its module, list entry, plugin region, source (`text`, an attribute, `literal`), heading level, section anchor, `inForm` and `inLink`;
- `links` with the path and target page id they resolve to.

A page carries at most 200,000 characters of text and 2,000 links (`truncated` says when it was cut), so one page always fits one call. Source: `packages/plugin-host/src/page-output-facts.ts` (extraction), `apps/static-generator/src/page-output.ts` (collection during the build).

## Content feed

### Why

On 2026-12-01 a full Stage audit on a 331-page site in two languages gave up three times (#1839). Every plugin fetched what it checked itself, again per batch and per retry: 724 and 603 reads of their own storage, 57 whole-site reads of shared content of up to 72 seconds each. The database swapped, and a Stage took 508 seconds instead of 50. The feed turns that around: Caelo reads once per chunk, with a few bulk reads that cover every subscription of every plugin, and the plugin receives. A plugin is cheap by design and loses no ability; there are no runtime limits on plugins and no list of written rules.

### Subscriptions

`contentFeed` (manifest and `PluginDefinition`, `packages/plugin-sdk/src/content-feed.ts`) names one handler operation and its subscriptions. It needs the `page_output` grant.

| Field | Values | Meaning |
|---|---|---|
| `name` | `[a-z][a-z0-9_]{0,39}`, unique | The subscription a call is for (`args.subscription`). |
| `feed` | `stage` | What the items are read from. `stage`: the staged build, exactly as Publish live ships it. Wave 3 adds `draft`: the shared draft, from the change journal. |
| `items` | `pages` | What one item is. Waves 3 and 4 add `modules`, `sharedContent` and `lists`. One subscription per `feed` and `items`. |
| `details` | `output`, `settings` | What each item carries. `output`: the page's facts (above). `settings`: the plugin's own settings for the page, its modules and its content instances (`entityConfig`). Wave 2 adds `audit` (the audit facts: headings, images, JSON-LD, social meta, alternates); wave 4 adds `languages` (the page's other language versions). |
| `ownRows` | up to 4 `{ table, key }` | The plugin's own rows that belong with each item: every row of the `adminSchema` table whose `key` column holds the item's id. One read per table per chunk; `key` must lead a declared index. |
| `placementSteps` | thresholds, `halfFrom` | A module whose placement count crosses a step makes every page it is on come again. |

`runInputs` is read once per run and handed to every call of it (`args.run`): `lists` names configuration paths whose values are list ids (the plugin's synonyms, say), read through the lists core; `ownTables` names `adminSchema` tables read whole, host-paged. Together they take at most 256 KB; past that the run fails with the next step (key the rows to items with `ownRows`).

### A call and its answer

`ContentFeedArgs`: `feed`, `subscription`, `runId` (the Stage whose build delivers the call, or null in a full pass), `pass` (the full pass's progress, or null), `pages` (the items, in calls of at most 200 pages and 768 KB), `run` (the run inputs), `more` (the answer to `needs`, below), `publishedPageCount`, and on the last call `final: true` with `removed` (pages the plugin saw before that are gone) and `placementChanges`.

Each `ContentFeedPage` carries `pageId`, its `output` and `settings` when subscribed, and `ownRows` per table.

The handler answers with a `ContentFeedAnswer`, and Caelo stores it in bulk:

| Answer | Stored by |
|---|---|
| `rows: { <table>: { upsert: [{ key, values }], delete: [key] } }` | `plugin_storage.upsert_many` and `plugin_storage.delete_many`, a few statements per table however many rows, on main, snapshotted like every private write. |
| `collections: { <name>: { upsert, delete, replace, profile } }` | The plugin's collections. In a Stage call they belong to that Stage's index; in a full pass to the next Stage's, as a batch's do. |
| `needs: { pages, ownRows }` | Not stored: the round trip below. |

Wave 2 adds `findings` (the plugin's audit findings for the call's pages, stored per plugin and page, replaced when the page comes again; the Stage audit reads them).

A handler may still write through its handles (`ctx.adminQuery`, `ctx.collections`): the answer is the cheap way, not the only one.

### "Needs more"

A handler that needs something it did not subscribe to names it in `needs`: other pages (`pages: [ids]`, at most 200, with the details of its subscription) or more of its own rows (`ownRows: { <table>: { column, values } }`, at most 1,000 values). Caelo collects the needs of every plugin of the chunk, fetches them in one read per kind for the whole chunk, and calls each plugin that asked once more with `more`. One round per chunk: a second `needs`, or one past the caps, fails the call with the next step (subscribe to the items, or keep what crosses pages in own rows).

### No core reads in a handler

A feed call (`invocation.origin === "feed"`) receives what its plugin subscribed to. `ctx.cms.call` is refused with the next step: add the data to the subscription, or name it in `needs` (`pluginCmsRefusal`, `packages/plugin-host/src/capabilities.ts`). Its own storage, configuration and collections stay readable: they are the plugin's own data. Chat tools, panels, workers and public operations keep reading on demand as before.

### Bulk storage operations

For every plugin, shipped or sandboxed, `ctx.adminQuery` has `readAll` (host-paged in one call, up to 100,000 rows), `readByKeys` (the rows whose column holds one of up to 10,000 values), `distinct` (the values of one column), `insertMany`, `upsertMany` and `deleteMany` (up to 1,000 rows a call). On main a bulk write is one change with one snapshot header; on a chat branch each row takes its lock and its snapshot as a single write does. Reads by a column need an index that leads with it, like `list` (docs/plugin-indexes.md).

### Delivery state

Per plugin and item, `plugin_feed_deliveries` (migration 0970) records what the plugin last received: the item's source hash (the staged HTML and page data), the plugin's item hash (the source with its page settings and module steps), the hash of what it received, and the digest it received it under. Per plugin, `plugin_feed_states` holds the digest it has received every item under and its full pass. The digest is the plugin's version and approved artifact, its subscriptions, its configuration without `immediate` fields, and its module, content-block and page-type settings.

A page comes again when its HTML or page data changes, when the plugin's settings for the page change, or when one of its modules crosses a placement step (with `halfFrom` a step also moves with the site's size alone). A page whose HTML changed but whose facts, settings and steps did not is recorded without a call.

### The staged page store

A Stage with at least one subscriber reads the facts of every page whose output changed and keeps them in `stage_page_facts`: each page's facts as the last Stage that read it built them, with the source hash they were read from. It is derived state: a Stage reads what is missing, and a page the Stage no longer builds leaves it. The full pass and `needs` read it; a Stage reads only the changed pages, as before.

### At a Stage

The generator, building a Stage, hashes each chunk's pages, and the host answers which pages it must read (the store's hash differs, or a plugin needs it). The host stores the facts it gets, then for that chunk:

1. reads the delivery state of every subscribed plugin in one statement, and each plugin's settings and own rows in one statement per plugin and table (each plugin's tables sit in its own schema behind its own row-level policy, so one statement cannot read two plugins' rows);
2. calls each plugin with its pages, then once more with `more` for those that asked;
3. stores the answers in bulk and records the deliveries of every plugin in one statement, pending for the run.

Deliveries are pending until the Stage succeeds: `collections.finish_stage` commits them in build order inside the build lease, and a failed build discards them (`content_feed.discard_run`), so the next Stage sends those pages again. A plugin whose handler failed records nothing of the run, and its collections' releases of the run fail, which Publish live refuses with the reason.

Only a plugin that is caught up is delivered to at a Stage. One that is not (newly active, a new version, new settings, or it asked) is skipped: its full pass catches it up.

### The full pass

"All pages again" runs in the background, in chunks, with progress. It is due when a plugin's digest differs from the one it has received every page under (activation, a new version or configuration, new module settings), or when the plugin asks (`ctx.feed.requestFullPass()`, op `content_feed.request_pass`).

It runs on the scheduler tick (`core:content-feed`, every tick, a slice of 90 seconds), inside the admin's request: it starts no execution, so it books nothing in the job capacity ledger. It walks the staged page store in page-id order for every plugin whose pass is due, sharing each chunk's reads between the plugins at the same place. Its cursor and counts sit in `plugin_feed_states`, so a pass interrupted (a tick cut off, the admin restarted) goes on from its last chunk. At the end it delivers what a Stage changed meanwhile, then the final call (`removed`, `placementChanges`), and commits the new digest. A handler failure is recorded for the plugin's health, and the next tick retries the chunk.

A pass waits while no Stage has filled the page store. Its collection writes go to the next Stage's index. `content_feed.status` reports each plugin's state: caught up, catching up (pages done of total), waiting for a Stage, or failed with the error.

### Cost

Per chunk, the core reads (the staged page store, the delivery state, the run's inputs once per run) do not grow with the number of subscribed plugins; each plugin adds one read per own-row table and one for its settings, whatever the number of its pages, batches or retries. `content-feed.integration.test.ts` measures it.

### Later waves (#1843)

- **Wave 2, the audit on the feed.** `details: ["audit"]` carries `PluginAuditPageFacts`; answers carry `findings`, stored per plugin and page; the Stage audit reads them and waits for a running full pass with its progress from `content_feed.status`. Whole-site checks keep one call per Stage. Entry points: `ContentFeedAnswer`, `storeAnswers` (`packages/plugin-host/src/content-feed/answers.ts`), `content_feed.status`.
- **Wave 3, the draft feed.** `feed: "draft"` reads the entity change journal (no new outbox) and hands each change with its content and the plugin's rows; answers land on the change's branch. Render points get the plugin's own rows with each chunk. Entry points: the `feed` enum, `readOwnRows` (`content-feed/reader.ts`).
- **Wave 4, international-site.** `details: ["languages"]`, the glossary as a run input, and its set questions through `needs`.
- **Wave 5, measurement before activation.** Every feed handler runs in the sandbox against generated sites of 50 and 5,000 pages; the cost per page goes on the approval card and blocks activation only when it grows with the site.

## What a handler may write

Only its collections and its private storage. A write to a public table is refused: visitors would see staged data before Publish live.
