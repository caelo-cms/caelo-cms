# The build record and the incremental Stage

Epic #1872, steps B, C and E (#1878, #1879, #1881). A Stage builds the pages
its changes reach and keeps every other page's files from the last Stage. The
build record says what each page's build read; the change journal says what
changed; the planner joins the two.

## What is recorded

Per staging target (migration 1130):

| Table | Holds |
|---|---|
| `stage_build_state` | the run whose files the record describes (`base_run_id`), the site key and its parts, what plugins' per-page render points read, the build facts (`keyFacts`: placement counts and withheld-module verdicts by read key; `siteFiles`: the hash of each sitemap part) |
| `stage_page_records` | per page: its face digest and link digest, its stored set face, whether it is built, its files with their hashes, the page sets it showed (`page_sets`), whether it showed the run's time (`clock`), and its entries for the site files (`entries`). A row the Stage wrote as it was is not rewritten |
| `stage_page_deps` | per built page: the read keys its build read (GIN-indexed for the planner's join), rewritten only when they changed — a Stage rebuilds many pages whose keys stay the same |
| `stage_page_records_pending` | the rows a running Stage writes; `deploy.finish_trigger` applies them (`applyBuildRecord`), `deploy.fail_run` drops them |
| `stage_changed_keys` | the read keys the journal reports changed since the record's build, numbered; a Stage plans from them and clears what it read |
| `stage_run_pages` | per run, each page's change (added, changed, moved, same, removed) for the Publish live review |

`entries` (`apps/static-generator/src/build-record/entries.ts`) is what a page
gives the site-wide files: its sitemap entries, news and video entries, its
llms.txt line, its routing entry, the CSP facts of each of its files, the
media, share image and page scripts it references, its live-record state, the
Stage's reports about it, and what the page-output observers were offered of
it. A kept page's entries are folded into the site files unread
(`SiteFiles`), so every site file is built from the record and equals the file
a build of every page writes.

## What a page's build read

The renderer reports every read through a `RenderReads` sink
(`packages/shared/src/build-record/reads.ts`): pages, modules, instances,
templates, layouts, lists, list types, page types, media (by id and slug), a
link's target (`target:`, only what a link renders) and language group, and
plugin rows. A list or page query that scanned pages records its predicate
and window instead of every page it saw (`page-set.ts`): a page entering or
leaving the set, or sorting into a cut window, reaches the reader; a page the
set never matched does not. Plugin render points report the tables and core
operations they read (`packages/plugin-host/src/render-reads.ts`). A
plugin's declared page data (epic #1893, [plugin-page-data.md](../plugin-page-data.md))
is read by core, never by plugin code, so its keys are exact
(`packages/plugin-host/src/page-data/stage-keys.ts`): per source the page
shows, `pluginSource:<plugin>/<source>` and the key its rows were read by
(`pluginSourceKey:…/page:<page>`, and `…/group:<group>` for a language
group), the plugin's settings when the source depends on them
(`pluginTable:<plugin>/caelo_config`), and every page its entries link
(`target:`). A plugin's code render points (head and sitemap entries, code
list sources, content variants, share images, structured data, sitemap
entries, URL annotations, list resolve) declare what they read
(`renderOwnRows`, #1880, [content-feed.md](../content-feed.md) "Own rows with a
render chunk"): the host reads the declared rows with each call, refuses every
other read, and records per page the keys of what the page's answer read —
`pluginRow:<plugin>/<table>/<column>=<value>` for the rows read by the page,
its group, its language or a fixed key (`^<prefix>` for a key prefix,
`@<list unit>` for list addresses), `pluginReaders:<plugin>/<table>` beside
them, `pluginTable:<plugin>/<table>` for a table read whole, each group page's
face (`entry:`) for a core read of the group, the kind's catch-all for a
site-wide core read. A shared list's list-resolve overlays are compared from
build to build instead (`list:<id>` facts, one digest per list and every
language, `list-overlay-batches.ts`). A point without a declaration notes the
tables and core operations it read for its plugin as a whole
(`packages/plugin-host/src/render-reads.ts`), which makes the plugin opaque;
a core operation the planner cannot map to read keys (`core-op-reads.ts`)
makes any change build every page.

## The planner

`planStage` (`apps/static-generator/src/build-record/plan.ts`) builds every
page, and names why, when: there is no record; the site key moved (the
render epoch, the target, a setting every page shows, the theme or fonts, a
plugin activated, updated or newly approved, the media settings); the change
record was lost (a consumer rebuild); a plugin changed data its render points
read; or a person or the AI asked for it ("Build everything again",
`stage_changes` with `rebuildAll`, the Staging menu). Otherwise it builds the
pages whose face changed, the readers of every changed key, the readers of
page sets a changed page enters, leaves or sorts into, the pages that showed
the run's time, and new pages; built pages no longer shipped are removed.

Faces are compared for every page on every Stage (cheap digests), which
catches what the journal does not report as a change of the page itself.

## Precise only where proven

A read the recorder does not see would mean "nothing to rebuild", and a
stale page would ship with Publish live. So the Stage follows a kind of
change page by page only where that is proven (review of #1927, decision
A); a change of any other kind builds every page and names the kind.
A kind is precise when every path that reads it during a render records a
key and an oracle mutation test proves it: a page that reads the kind,
changed, builds to the same bytes and record as a build of every page.
`PRECISE_KINDS` (`packages/shared/src/build-record/journal-keys.ts`) names
the tests; `journal-keys.test.ts` fails on a name no oracle test has, and
each named test checks that its mutation wrote the kind.

| Kind | How a Stage follows it | Proof |
|---|---|---|
| `page` | page by page | short title, address, new child page, unpublish and delete |
| `page_seo` | page by page | a page's meta description |
| `page_layout`, `content_instance` | page by page | one page's content |
| `module` | page by page | one page's content, the header module's markup |
| `list` | page by page | the shared menu; a term's name only the JSON-LD shows (seo); a vocabulary's slug only the page-output observers are told |
| `page_terms`, `page_module_content`, `template`, `template_blocks`, `layout`, `layout_blocks`, `layout_module`, `list_type`, `page_type`, `media`, `media_variant`, `media_crop`, `site_defaults` | every page, the kind named | — (not yet proven) |
| `theme`, `font` | every page (the site key moves) | site key unit test |
| `plugin`, `plugin_installation`, `plugin_grant` | every page | — |
| `plugin_row`, `plugin_storage`, `plugin_file` | a row of a declared source's table: the pages that show it, by the key the row holds now (the drain reads the changed rows' key columns, `declaredSourceChangeKeys`); every page that shows the source when the row's earlier key is unknown (a row deleted for good, a changed key column) or the source is keyed by site. A row of a table a render point declares it reads: the pages that read it, by the render-read kind (below, `render-read-changes.ts`). Every page when an undeclared per-page render point read the table (any read operation: `list`, the bulk reads, `distinct`; `storage-read-notes.ts`, its test fails on an unclassified storage operation) | plugin oracle (an approved comment, an imported comment, an approved popular query, and the render-read kinds below) |
| `redirect`, `pending_redirect`, `static_file`, `site_settings` | none: site files every Stage writes | oracle (files compared) |

A plugin table a render point declares it reads is followed by how the
point reads it (`PRECISE_RENDER_READS`, `journal-keys.ts`; the plugin oracle
proves each kind with `preciseRead`, and a kind without a proof builds every
page and names it, `renderReadChangeKeys`'s `proofs` argument, tested in
plugin-host `render-reads.integration.test.ts`). A proof changes a table read
that way only (the render probe, `fixtures/render-probe-plugin.ts`, reads
one table per kind; international-site's chrome variants and list
translations for language and address), asserts exactly which pages the
Stage builds, and runs a negative control: the same change again with that
kind's mapping switched off (`setRenderReadMappingOffForTest`) must build
none of those pages and leave the Stage different from a build of every
page. The drain reads a changed row's key columns as they are
now: an insert, or an update of no key column, names the keys the row holds;
an update of only columns no point reads (`columns`) names nothing; a
delete, an update of a key column or a truncate names every page that read
the table by a key (`pluginReaders:`); every change names the table
(`pluginTable:`), which the pages that read it whole hold.

| Render-read kind | Declared as | A changed row reaches | Proof (plugin oracle) |
|---|---|---|---|
| `page` | `byItem.key` | the page it names | a page's own row (the probe page only) |
| `group` | `byItem.group` | every page of the group it names | a row joins a page group (a row of no shown page: the group's two pages only) |
| `language` | `byLanguage` | every page of the language it names | a language's own header (the German version only) |
| `value` | `byValue.equals` | every page that read that key | a row of a fixed key (the three pages showing the probe) |
| `prefix` | `byValue.prefix` | every page that read keys of that prefix | a row of a key prefix (the same three) |
| `table` | `tables`, `distinct`, `byKey` | every page that read the table | a row of a table read whole (the same three) |
| `address` | `byKey` with `as: "address"` (list resolve) | the pages that show the list, content or source the address names | a content's local list entry translated into German (the German version) |

A build's render pass (plugin-host `render-pass.ts`) hands every chunk the
plugin rows its first read found, though the build's plugin calls each run
in a transaction of their own (and its chunks too, #1942). That is safe for
the record: every read the pass keeps is made after the Stage's drain
mark, a page records the keys of the rows it was handed, and a change made
after the mark stays noted for the next Stage (`loadChanges` clears only
keys first noted up to the mark), which builds every page that recorded it.

A `byKey` read (plain) is recorded whole: which keys a call reads depends on
every page it is asked about, so a key-by-key record would differ between a
Stage that builds one page and a build of every page (the oracle compares
records too).

Beyond the journal:

- **Imports a Stage stamps** (docs/data-imports.md): a run that stamps an
  import, or its undo, shows its rows from then on, or no longer, though no
  row changed since the last Stage. The generator reads the keys of the
  stamped imports' rows in their plugin's declared sources
  (`stampedImportKeys`) and, through the admin's plugin host, in the tables
  render points read (`stampedImportRenderKeys`, #1880), and plans from them
  with the journal's keys. Proof: the plugin oracle's imported comment;
  plugin-host `render-reads.integration.test.ts` for the render-read tables.
- **Page-data regions of kept pages** stay with the run: a Stage copies the
  base build's regions and templates of the pages it keeps into its own run
  (`page-data-regions.ts`), so Publish live hands the plugin-data build every
  region its files carry, and a kept page's entries name the media its
  regions' templates name. Visitor rows are collected into the admin and
  journaled there (docs/plugin-tables.md), so a kept region shows the data of
  the Stage's start, as Publish live's rewind of the plugin-data build
  assumes. Proof: the oracle compares the run's regions with those of a
  build of every page.
- **A plugin's public tables** (`ctx.query`), which visitors write and the
  journal does not see: while an undeclared per-page render point read one,
  every Stage builds every page and names it; a declared point may not read
  one (its gate refuses it). A render point gets no private-files handle.
- **A list's overlays** (list resolve): a Stage asks the list-resolve
  plugins for the overlays of every shared list in every language before it
  plans, and keeps one digest per list in the build's facts (`list:<id>`): a
  list whose translations, hidden entries or linked versions changed builds
  the pages that show it, whichever data it came from. Proof: the plugin
  oracle's menu entry hidden in German.
- **A page's alternates** show other pages' addresses: the head point's host
  records each named page's face (`entry:`) for the page that names it, and
  the URL annotations' reads every page makes for its own address.
- **A Stage built while an active plugin did not run** (`deploy_runs.plugin_problems`,
  #1008), or whose run is gone, is never kept from: the next Stage builds
  every page.
- **A news sitemap entry** depends on the clock (the news window): its page
  is built at every Stage while it has one.
- **The site key** carries Caelo's release and a digest of the code that
  renders (`code-identity.ts`: the `.ts` and `.js` files of the generator
  and of every package it renders with): an update builds every page once,
  whether or not someone raised `RENDER_EPOCH`. Its settings part also
  carries the hosts the content feed hashes every page with (#1845): a kept
  page's recorded offer was hashed with them, so a public domain change
  builds every page.
- **The drain mark**: a Stage plans from every changed key first noted up to
  its own drain and clears only those last noted up to it; a key the tick
  notes again later stays for the next Stage, because the build may have
  read the data before it.
- **Kept entries** are read through a schema (`pageEntriesSchema`); one this
  Caelo cannot read builds every page in the same Stage and files a bug of
  its own; a record without its facts builds every page.
- **The sample check's bug** is filed only for the sampled pages none of
  whose own reads changed since the Stage's drain (`stage_build.later_changes_reach`):
  a chat that merged while the Stage built explains the others.

## The change consumer

`core:stage-build/<targetId>` is a journal consumer (CLAUDE.md §2) in
`packages/admin-core/src/stage/build-record.ts`. It turns journal rows into
read keys (`STAGE_CLASSES`, `packages/shared/src/build-record/journal-keys.ts`)
and writes them to `stage_changed_keys`. A Stage drains it under its staging
publication lease before it plans; the tick drains every target every 15
minutes so the journal's clean-up never waits on a site that stages rarely
(`core:stage-build-changes`). A consumer behind the horizon starts over and
notes a `full:` key, so the next Stage builds every page.

Each key keeps when it was first and last noted since a Stage cleared it. A
Stage plans from every key first noted up to its drain's mark and clears only
the keys last noted up to it: a key noted again between the Stage's drain and
its end (the tick drained a later change) stays, so the next Stage plans from
it again, and the earlier change is not lost to the later one.

- **Rebuild from source:** "Build everything again" writes the whole record
  from a build of every page.
- **Maintained == rebuilt:** the oracle tests below compare an incremental
  Stage's record with the record a build of every page writes.
- **Backfill:** none: without a record the first Stage builds every page and
  writes it.

## Keeping files

A Stage that keeps a page takes its files from the build staging serves,
unread: self-hosted hard-links them from `builds/<baseRunId>`, Google Cloud
Storage copies them server side from the served slot, Firebase Hosting lists
them by hash (`BuildOutput.keep`, `BuildUpload.keep`). The sitemap is an index
(`sitemap.xml`) over parts by page-id bucket (`sitemap-index.ts`): one part up
to about 2,000 URLs, then 16 (the id's first hex digit), then 256 (its first
two), so a part holds about 2,000 URLs at most. A part whose bytes the last
Stage shipped is kept too, so a one-page change writes its part and the index;
a Stage that crosses a size writes every part anew under its new name. Every reader of the sitemap follows the index
(`readWholeSitemap`, `sitemapPartOf`).

## Checks that keep it honest

- **The oracle** (`packages/admin-core/src/__tests__/incremental-stage*.integration.test.ts`):
  after each mutation of a catalogue and of a seeded random sequence
  (`CAELO_ORACLE_STEPS`, `CAELO_ORACLE_SEED`), a real Stage equals a build of
  every page from the same state, byte for byte and record for record, also
  with every shipped plugin active and a second language.
- **The sample check** (`build-record/sample.ts`): every incremental Stage
  builds kept pages again (3 at random, plus one per template, page type and
  plugin region, at most 24 more; `CAELO_STAGE_SAMPLE_PAGES` in tests) and
  compares their files and entries with the record. A difference stops the
  build before a file is kept and the admin builds every page in the same
  Stage; it files the bug unless the main line changed while the Stage built
  (then the build read a change the record could not have). Loud and filed,
  never a silent fallback.
- **The render epoch** (`RENDER_EPOCH`, `build-record/site-key.ts`): a release
  that changes how Caelo renders the same content raises it, and the next
  Stage builds every page. `render-epoch.integration.test.ts` builds a fixed
  site and fails when its bytes change while the epoch stays: raise the epoch
  and record the new digest in the same change. A change to what the record
  stores is such a change too.
- **Page-output observers**: a kept page an observer needs again (its rules or
  settings changed, it failed, it never received the page) is built, so the
  observer gets its facts (`PageOutputCollector.keptNeeds`).

## What a Stage reports

`deploy.trigger` answers `buildPlan`: `full` with its cause, or `incremental`
with the pages built (the reach), sampled, kept and removed and the reasons.
`stage_changes` prepends it to its answer (`describeBuildPlan`). The run
keeps it (`deploy_runs.build_plan`, migration 1132); the Publish live review
shows it.

## Not yet

- A content's local list in a language (list resolve) follows its
  translations by address, but the pages it is placed on and their languages
  by every page's placements (`placements:*`) and the whole variant table:
  pages that show such a list in a language other than the default are built
  again more often than they need (#1880 follow-up).
- A page's placement count is a fact of every module it shows (what the
  content feed's observers are told): a new page builds every page that
  shows the site's header (#1872).
- The whole-site reads outside the page loop (#1882): the reference check, the
  missing-description gate and the render fingerprint still read the site.
- The resumable full build with a transaction per chunk (#1883). The
  quality audit follows the record since #1885: it reads the pages whose
  file hash changed and keeps the facts of the rest
  ([quality-checks.md](../quality-checks.md), "Per-page facts").
