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
| `stage_page_deps` | per built page: the read keys its build read, rewritten only when they changed — a Stage rebuilds many pages whose keys stay the same |
| `stage_page_dep_key_groups`, `stage_page_dep_group_keys`, `stage_page_dep_own_keys` | migration 1197 (#2001): the same keys as rows, the planner's readers of the changed keys: the sets of keys many pages share, stored once (`key_groups`, one row per key in `group_keys`), named by each page's `stage_page_deps.key_group`, and each page's keys outside its set (`own_keys`) (see "Readers of changed keys") |
| `stage_page_dep_keys` | migration 1192 (#1964): one row per key and page; written by v0.12.33 only, dropped by a later contract migration |
| `stage_page_records_pending` | unused since #1883 (the record is written per chunk); dropped by a later contract migration |
| `stage_build_progress` | migration 1150 (#1883): the build that has not ended yet — its runs (oldest first), its site key, whether its first run built every page |
| `stage_build_runs`, `stage_build_face_changes` | migration 1150 (#1883): per run of that build, the changed-key mark and the key facts it planned with, and the faces it saw change as it began (see "Continuing") |
| `stage_reference_pages`, `stage_reference_state` | migration 1152 (#1926): per page, its link issues and what its references read; per target, which Stage brought them up to date (see "The reference check") |
| `stage_reference_key_groups`, `stage_reference_group_keys`, `stage_reference_own_keys` | migration 1197 (#2001): what each page's references read, as groups and own rows the same way: the reference check's readers |
| `stage_reference_keys` | migration 1192 (#1964): one row per key and page; written by v0.12.33 only, dropped by a later contract migration |
| `stage_run_plugin_reads` | migration 1150 (#1883): per run, what its plugins' per-page calls read so far, for the Stage that continues it |
| `stage_changed_keys` | the read keys the journal reports changed since the record's build, numbered; a Stage plans from them and clears what it read |
| `stage_run_pages` | per run, each page's change (added, changed, moved, same, removed): what a continued build folds into the last run's (`foldLineagePageChanges`) and which pages a run built (`loadRunBuilds`). No view shows it: the Publish live review reads the snapshots and the render fingerprints (`deploy-publish-preview.ts`). A Stage of the pipeline writes none (docs/dev/stage-pipeline.md §12) |

`entries` (`apps/static-generator/src/build-record/entries.ts`) is what a page
gives the site-wide files: its sitemap entries, news and video entries, its
llms.txt line, its routing entry, the CSP facts of each of its files, the
media, share image and page scripts it references, its live-record state, the
Stage's reports about it, and what the page-output observers were offered of
it. A kept page's entries are folded into the site files unread
(`SiteFiles`), so every site file is built from the record and equals the file
a build of every page writes.

## One transaction per chunk; a stopped build continues (#1883)

The generator runs in one transaction per chunk, not one for the whole
build (`chunk-transactions.ts`): the setup before the first page batch, each
page batch, each chunk of kept pages and the end. A change that lands
between two chunks is seen by the later chunks only; it was noted after the
Stage's drain, so the next Stage builds the pages that read it.

Each chunk ends the same way (`chunkEnd` in `generate.ts`): the files of the
chunks before it are recorded at their destination (a staging slot's
checkpoint, below), the record rows of the chunk before it are written
(`writeRecordRows`: the run's page changes, the page's row when it differs,
its read keys when they changed, a removed page's row deleted, all under its
run) with those pages' page-data regions (`PageDataRegions.storePages`,
epic #1893), and the transaction commits. The Stage that ends the build
carries a kept page's regions from the build its files come from: the
base's template run, or the stopped run that recorded it. A
chunk's rows so wait one chunk, while its files upload behind the build; the
last end records every file and writes every row. A stopped build's record
therefore never names a file its destination lacks, and a stop loses at most
the chunk it was in.

### The progress row

Before its first page the build records itself, in its first transaction
(`writeProgress`): the progress (`stage_build_progress`: the runs of the
build that has not ended, oldest first, with this one last; its site key;
whether its first run built every page), the run's own row
(`stage_build_runs`: the changed-key mark it planned from and the key facts
it planned with) and the faces it saw change as it began
(`stage_build_face_changes`, below). All of it commits before any record row
of the run. `stage_build_state.base_run_id` stays the last Stage that ended,
so a reader of the record that must know what is built (the audit,
`stage_run_pages`) reads the progress row too: while one exists, the record
holds pages of runs that did not end. The quality audit (#1885) takes a
page's file, and keeps its facts, only from a row a Stage that ended wrote
(`deploy_runs.status = 'succeeded'`); a page a building or stopped Stage
recorded is read again from the audited build.

What the plugins' per-page calls of a run read is stored as it grows
(`stage_run_plugin_reads`, written by the admin before it answers the call
that read something new), so every page a run commits has its reads stored.
A note adds to what is stored (the union per plugin, in one statement):
plugin calls are answered concurrently, and a note of fewer reads may land
after one of more.

A chunk commits only while its run holds its lease (`assertRunHoldsLease`,
the generator's last statement before each commit, with a share lock on the
run's row): a run whose heartbeat stopped for longer than the lease is
marked failed by the next run's start, which continues the build, and a
chunk the stopped run committed after that would land in a build another
run plans from.

`deploy.finish_trigger` ends the build (`applyBuildRecord`): a build of every
page drops the rows of no run of it; the plugin reads of all its runs merge
into the record; the page changes of all its runs fold into the last run's
`stage_run_pages`, against the build staging served (a page an earlier run
built reads `same` in a later one); the rows the stopped runs wrote become
this run's (a row's run names the build that holds its files: the next
Stage keeps them from the build staging serves, this one); and the progress,
the runs' rows and their face changes go.

### Stopping

The request limit of a carried build and the operator's Stop are graceful
(`deploy/build-stop.ts`): the admin writes `stop` to the generator, which says
it is stopping, ends the chunk it is in and reports "N of the M pages it
planned were built" (M: the pages the plan renders; N: those whose record
committed). One that does not answer within 3 seconds, or does not end within
a minute, is killed. Only a Stage the request limit stopped gives the AI
`stage_changes` as its next step; an operator's Stop was a person's decision,
and a production build continues nothing. A lost lease, and a carrier that
went away, kill the generator at once, also while it ends its chunk.

### Continuing

The next Stage continues the build (`build-plan.ts`) when it is not told to
build every page and its site key is the stopped build's. Under another site
key, or after 99 runs, it builds every page. An incremental build continues
only while the record's base can be planned from; a build of every page does
not depend on the base, so it also continues the first Stage of a target (no
state yet) and a Stage whose base a plugin problem makes unusable. A plan
that builds every page begins a new build of its own run.

**The rule, page by page.** Each page the record holds is planned by the
build that last built it, its *builder*: the latest run of the stopped build
that built it (`stage_run_pages`: a row for every page a run built, one it
built as its record already was included) and whose files this Stage can
keep, else the last Stage that ended. A page is built again when

- a key it reads was last noted after its builder's mark (for the last
  Stage that ended: any key the record still holds; the keys it planned
  were cleared when it ended);
- a key fact it reads (a module's verdict, a placement count) differs from
  the facts its builder planned with;
- a face it reads differs from the face its builder saw (below); or
- it is not built: new, a row of a stopped run whose files this Stage
  cannot keep, or, while the build is one of every page, a row older than
  that build.

An import a run of the build stamped, or took the stamp of, as it began
(epic #1893, data imports) is a change no journal row records: its
declared sources' keys reach the pages of the builds that began before
that run, the base's and
the earlier runs' (`ChangedKey.byRun`). Its own face, clock pages,
observers and the sample check plan pages as for any Stage. Nothing else is carried from one run to the
next: no list of what a run planned, no mark or facts of the whole build.
So a change between two runs reaches only the pages built before it: a run
after the last change plans no page a run since that change built, and the
build ends (`incremental-stage-convergence.integration.test.ts`).

**Faces.** A face is not all in the journal (a never-published page's date is
derived from its `updated_at` and the run's start, the live date comes from
the live record, an update that only moves `updated_at` leaves no journal
row), so faces are compared, not keyed. Every run records, as it begins, each page whose face differs from
the face last seen (the face the latest run's change left, else the face its
row holds): the face before, the face it sees now (`face_before`,
`face_after`; NULL where there is no such page). A page built by run *b* saw
the faces as *b*'s own changes left them, so only changes of LATER runs
reach it: for page *P* built by *b* and a page *Q* it reads, the face *P*
saw of *Q* is the `face_before` of *Q*'s earliest change recorded by a run
after *b*, and no such change means *Q* looks as it did. The keys and the
page-set reach are then derived as for one Stage from *b* (`entry`,
`target` when the link digest moved, `path` and `group` of the face before
and now, every page set the page entered, left or moved within): a face
that went A, X, A between runs reaches the pages built under X, and a page
that moved reaches the readers of its old address. Every face a render reads
of another page comes from the run's setup (the list data, the link index,
the live record, all read before the plan), so a change during a run is
seen by its next run's changes, not by a page it renders after it. A page
whose own face differs from its row is built (`face`), as for any Stage.

The Stage that ends the build clears the changed keys up to its own mark (no
further than the reference check's records cover): every page it keeps has
nothing newer than its builder saw, so all of them are as of this run. A
Stage whose record holds rows of a run that neither ended nor belongs to the
build it continues (a sample-mismatch retry that failed before it wrote its
progress) builds every page: those rows replaced faces the last Stage's
pages saw, and no run recorded what they were (`runsNeitherEndedNorContinued`).
A build of every page does not check them: it keeps none of those pages and
reads no face the last Stage saw. The take-over at the end (measured: about
26 ms and 35,000 buffers for 2,400 rows at 3,620 pages, about 0.4 s and
0.5 M buffers at 50,000) costs a few per cent of a first Stage.

What the stopped runs delivered to the content feed is taken over by the run
that continues them (`content_feed.adopt_runs`), right after its plan and
before the observers are asked which kept pages they need (they answer from
what was delivered): it offers their pages without reading them again,
unless they changed, and their deliveries commit with it: their page sets
(`stage_page_sets`) and the chrome parts they wrote (`stage_chrome_part_sets`,
which those sets name; the commit refuses a part its run did not write). A
page read again over a set it took over is written with its own facts unless
the committed store (`stage_pages`) holds them as they are: a taken-over set
may carry facts the store does not hold. A plugin whose
state moved since gets nothing taken over. The takeover commits on its own,
before the run's first chunk: a run that dies in between holds what it took
over, no Stage continues it, and the next Stage delivers those pages again
(time, never a wrong page). What a Stage that is not continued left pending
is discarded by the run that does not continue it, or, when no plugin
subscribes then, by the feed backstop at the next site build's start
(`discardOrphanedFeedState`, with the run's collection changes), which never
drops a run a progress row still holds. A run that failed, not stopped,
discards its own at once.

### Staging slot checkpoints

A Stage fills the staging slot staging does not serve. Instead of rewriting
one checkpoint file, it writes one small object per chunk under
`<slot>.partial/` (`staging-slots.ts`): the files a run of the build wrote,
each with that run. One serialized writer writes them, each object once (a
bucket takes about one write per second per object). A file a checkpoint
names is written over only after a retraction is stored, many retractions to
one object. A continuing Stage keeps a file only from a run that wrote it
(`keepTaken`). A later run that writes bytes the slot holds already (the
sample check builds a stopped run's page again, a script two runs' pages
share) names itself too, and the folded checkpoints keep every run that
wrote those bytes: a record row of either run keeps the file. Files kept from the served build are not checkpointed (a
continuing Stage keeps them from the served build again), so a one-page
Stage writes a checkpoint of a few files. The checkpoints are deleted before
the slot's manifest is written, so a slot with a manifest has none.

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

### Readers of changed keys (#1964, #2001)

The pages whose record holds a changed key are found through rows an
equality on `(target_id, key)` reads, served by a btree: the read costs what
the changed keys' readers are, not the site. The arrays they were asked of
before (`deps && $keys`) could not use an index: `&&` is not leakproof, and
under the row security every table has forced, Postgres evaluates a
non-leakproof condition only after the policy, row by row (the GIN index
on the array was never used; about 11,000 buffers at 3,620 pages, 150,000
at 50,000, per Stage and per draft link check). Text equality is leakproof.
The reference check keeps its keys the same way.

**Groups and own keys** (`key-rows.ts`, migration 1197). #1964 stored one
row per key and page. A page that shows a mega menu, a footer and an
article reads about 270 keys, about 230 of them the same on every page, so
the first Stage of 50,000 pages wrote 13.6 million rows per table, in one
statement, and hit the statement timeout (#2001). Now a page's keys are an
exact union of two parts:

- its **group**: a set of keys stored once per target (`*_key_groups`, by
  the hash of its keys, and one row per key in `*_group_keys`), named by
  the page's row of the arrays (`key_group`);
- its **own keys**: the rest, one row per key (`*_own_keys`), keyed by
  page (`(target_id, page_id, key)`: a page's rows share a leaf, are read
  and dropped by that prefix, and a write in page order fills the index in
  sequence), and found by key through a hash index (a hash and a row
  pointer per entry: small enough to stay in memory while a first Stage
  inserts about 45 keys a page in no order of the key; a btree on the key
  text was 320 MB at 50,000 pages, and its random inserts spent most of a
  first Stage's write on the disk).

The readers of a key are the pages with an own row of it, the groups that
hold it and the pages naming those groups, each an equality lookup,
leakproof and indexed (`readersOf`). The own rows are asked by key alone,
behind a fence (`OFFSET 0`), and the target is checked on the few rows that
come back: with both conditions in one scan, Postgres 17 costs the
page-keyed primary key as if it could skip to each key and reads every own
row of the target (3,000 buffers for one reader at 3,620 pages, where the
hash index reads 3 to 6, with statistics or without). The pages naming the
groups are looked up per group, by its hash, in a fenced lateral
(`stage_page_deps_key_group_idx`): a plain join would be estimated from the
column's few distinct values and read every page's row. All three lookups
are one statement, so one snapshot: a check that read them in two could
miss the pages a Stage moved from one group to another in between. A
group is only ever a subset of the keys of each page that names it, and the
own keys are a page's keys outside its group, so the readers are exactly
the pages whose array holds the key, however the groups were chosen. Their
choice (`planKeyRows`) decides only how many rows are written:

- each write (a chunk of pages) proposes groups from the keys its pages
  share: for a half, a fifth and a twentieth of the write's pages, the keys
  that many pages read, where two or more pages have the same such keys
  (the chrome of every page, of one language, of one section);
- a proposed group is stored only when the own rows it saves outnumber its
  own rows, counting the write's other chunks (a build's later chunks find
  the group stored and name it);
- each page names the stored or proposed group that makes it write the
  fewest rows, among those that are a subset of its keys; it keeps its
  group while no other saves a row.

So a Stage that changes no key writes no row, a page whose own keys change
writes only those, a key the whole site gains (a menu entry) is one new
group and a changed `key_group` per page, not a row per page, and a group
no page names any more goes with the write that left it. At 3,620 pages of
the stage-time fixture, a first Stage writes about 300,000 rows for both
records, not 1.93 million; the rest are each page's own keys (mostly the
`instance:` keys of its nested content), which no page shares.

The rows are derived from the arrays, which stay each page's own list (the
per-page reads: the sample's strata, the later-changes check, the oracle).
A write of a chunk's arrays reads the pages' own rows and groups first (by
the primary key's page prefix: it never reads or detoasts an array), plans
the rows, writes each page's `key_group` with its array, then the groups
it stores, the own keys lost and gained (a plain insert: they are a diff
against what the rows hold, and a conflict check would double the insert's
cost), and drops the groups no page names. Every write is a chunk of pages
(a page batch of the build, a slice of the reference check), every own-row
statement at most 5,000 rows.

A write of every page over a target that holds no key rows yet (its first
Stage, the first after the update to them) or holds rows nobody kept
writes the arrays alone, chunk by chunk, and the key rows once at its end,
from the arrays in page order, a chunk of 500 pages per statement
(`rebuildKeyRows`): the build's run says so (`stage_build_runs.key_groups`
false), and `applyBuildRecord` writes them when the Stage ends; a check of
every page writes them after its records. In page order the own rows land
in sequence in their page-keyed index, which is what made #1964's bulk
write cheap per row, but no statement covers more than its chunk. A Stage
that continues such a stopped build rebuilds the rows before it reads
them.

Each writer says whether it kept the rows in step with the arrays: the
Stage that ended last (`stage_build_state.build_facts.keyGroups`), each run
of a build that has not ended (`stage_build_runs.key_groups`), the check
that wrote the reference records (`stage_reference_state.key_groups_at`,
the same instant as its `updated_at`; a writer that predates the rows moves
only `updated_at`). Migration 1197 sets no mark and writes no row, so
nothing vouches for rows a writer of another release may still change.
Rows nobody kept are written anew before anything reads or diffs them:

- a Stage that keeps pages rebuilds them from the arrays
  (`rebuildDepKeyRows`) when it plans, a range of rows deleted at a time,
  then a chunk of pages planned and written at a time, and marks the rows
  kept for the Stage that ended and the runs it continues; a build of every
  page writes them when it ends (above), which is the path of the first
  Stage after the update to 1197, whose site key carries the release;
- a reference check of the reached pages rebuilds them first
  (`rebuildReferenceKeyRows`); a check of every page writes them anew after
  its records; a branch's check does not plan from such records.

`stage_build.rebuild_read_keys` rebuilds both. That is what makes a
rollback safe both ways. v0.12.33 writes only the arrays and its own rows
(1192), and this release never sets v0.12.33's marks (`build_facts.keyRows`,
`stage_build_runs.key_rows`, `stage_reference_state.key_rows_at`), so after
a rollback v0.12.33 writes its rows anew from the arrays, and after the
update back this release does the same with its own.

The key tables have no foreign key to `deploy_targets`: one would check
every row written. A deleted deploy target takes its rows with it through
a statement trigger on `deploy_targets`
(`caelo_stage_key_rows_target_delete`, migrations 1192 and 1197), in the
deleting statement and under its caller's row security.
Maintained == rebuilt, by what the readers see (own rows and group rows
expanded, no own row its group also holds, no group without a page, no
group whose rows differ from its set): the oracle compares the rows with
the arrays after every Stage (`keyRowsDrift`), the reference test with a
rebuild, `key-rows.integration.test.ts` after each kind of write.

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
| `media`, `media_variant` | page by page: the pages whose record names the image (`media:<id>`; a variant is journaled under its asset), and the pages that named its slug before it existed (`mediaSlug:`, from the slug it has now); an upload no page shows builds nothing (#1960) | an upload no page shows, an image's alt text and a new rendition (each with a negative control: its keys taken from the Stage, the pages stay as they were and the Stage differs from a build of every page), a deleted share image, the CDN copy threshold (`incremental-stage-media`) |
| `media_crop` | none: no render reads a crop; the renditions it asks for are `media_variant` rows | — |
| `page_terms`, `page_module_content`, `template`, `template_blocks`, `layout`, `layout_blocks`, `layout_module`, `list_type`, `page_type`, `site_defaults` | every page, the kind named | — (not yet proven) |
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
an update of only columns no point sees (`renderVisibleColumns`: the
declared `columns`, the point's key columns, `id`, `created_at`) names
nothing; a delete, an update of a key column or a truncate names every page
that read the table by a key (`pluginReaders:`); every other change names
the table (`pluginTable:`), which the pages that read it whole hold. An
update of unseen columns names not even the table when every render point
the plugin answers declares its reads (`renderUnseenChanges`, applied by
the drain; an undeclared point sees every column), and a declared page-data
source likewise names nothing for an update of columns it does not read
(`declaredSourceChangeKeys`): a translation's status or fingerprint, which
the draft feed rewrites on every source edit, builds no page. The oracle's
negative control for it switches the rule off (`setUnseenColumnsOffForTest`)
and sees the language switcher's pages built.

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
in a transaction of their own, and its chunks commit one by one (#1883).
That is safe for the record: every read the pass keeps is made after its
run's drain mark, a page records the keys of the rows it was handed, and a
change made after the mark stays noted for the next Stage (`loadChanges`
clears only keys first noted up to the mark), which plans every page by
the keys its own build did not see.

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
  A run that fails takes its stamps back (#1959, `unstampImportsOfFailedRun`,
  from `deploy.fail_run` and the sweep of a run whose process died), so the
  next Stage stamps the import again and plans its pages, whether or not it
  continues the failed build (`incremental-stage-imports.integration.test.ts`).
  A stamp stays while an environment still shows the import by it; the
  next Stage takes it over, as it takes over a stamp a production build
  made before production builds stopped stamping, and plans the pages from
  it. Only a Stage stamps, since no Stage plans from a production run's
  stamp.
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
  oracle's menu entry hidden in German. A content's local list, a plugin
  source or a page's properties shown in a non-default language
  (`overlayUnit:<kind>/<id>`) takes the plugin's list-resolve reads, with
  its own translations by list address; where the declaration says what a
  kind's overlay reads (`renderOwnRows.listResolve.units`, #1970), only
  those, and the host holds the overlay to them: it asks a declared kind's
  units in a list-resolve call of their own, gated to that kind's tables,
  core operations and addresses (`listResolveCalls`, `unitRenderSpec`),
  and takes from each call only the addresses it was asked about
  (`answeredOutsideCall`): an overlay of a unit from wider reads would
  follow none of them.
  international-site's plugin sources read their translations, the
  language registry and the list types only, so a page that shows the
  language switcher does not take the scope's `pages.list` and
  `pages.list_shared_content` (every page's link face, `targets:*`, and
  every page's own rows, `placements:*`). Proof: the plugin oracle's
  "another page's title or address" (a title builds no German page with
  the switcher; an address builds the versions whose switcher links it and
  no other; with `setListUnitReadsOffForTest` the others are built too).
- **A page's alternates** show other pages' addresses: the head point's host
  records each named page's face (`entry:`) for the page that names it, and
  the URL annotations' reads every page makes for its own address.
- **A Stage built while an active plugin did not run** (`deploy_runs.plugin_problems`,
  #1008), or whose run is gone, is never kept from: the next Stage builds
  every page.
- **A news sitemap entry** depends on the clock (the news window): its page
  is built at every Stage while it has one.
- **Dates of what is not live yet** (#1954): a page that was never
  published, and a live page whose staged content differs, show their last
  content change (`notLiveDate`: `pages.updated_at`, never later than the
  run's start) as `dateModified`, first publication (`article:published_time`,
  JSON-LD `datePublished`, the news sitemap, the structured data plugins
  get) and list data's `first_published_at`, which is part of their face. The
  date moves only with the page, so such a page is built again only when
  something it reads changed. A changed live page shows its content time
  (review of #1972, `content-times.ts`): the latest `updated_at` of the
  dated rows its render read, which does not move between Stages. When no
  dated row moved since the date it has live, Caelo cannot tell when the
  change happened: the page shows the run's start and is a clock page
  (built at every Stage) until Publish live. So is a page edited while the
  build ran, until a Stage starts after the edit. Publish live stamps the
  date the build showed (docs/dev/search-engine-feed.md).
- **Which rows date a change** (review of #1972), each read with what it
  dates, so a batch pays no statement of its own for them:

  | Dated by | Where it is read |
  |---|---|
  | the page's row, its SEO row (`pages_seo.updated_at`: an SEO title or description) and its page type (its SEO defaults) | `seo-pass.ts`, the SEO bundle read (`ownRowsAt`) |
  | its template and layout | `readSiteContentTimes`, once per build |
  | every list it renders, by id, by slug and by type (the site texts: `listsOfType:`), and the list and page types it looks up | `readSiteContentTimes` |
  | the images it shows (`media_assets.updated_at`, migration 1193: the alt text, size, focal point, visibility and source writes set it; the use counter does not), by the media keys its render read (list data, a field's `{{f.alt}}`) and by the images its own HTML shows (the media pass's refs, `generate.ts`) | `readSiteContentTimes` |
  | the modules it renders, the chrome's, nested ones and a content variant's override module, and their content instances | `page-batch.ts`, `nested-modules-pass.ts`, `content-variants-pass.ts`, the layout modules' read in `generate.ts` |

  A change only these make takes the run's start, a clock page until
  Publish live: another page's address or title as a link, a teaser or a
  breadcrumb shows it (`target:`, `entry:`, `path:`, `group:`), what
  plugins render into the page (`plugin:`, `pluginSource:`,
  `pluginTable:`, …), a new rendition of an image (a `media_variants`
  row), an image edited before migration 1193 and untouched since (its
  date is NULL) and a list or page type removed (the rest of its kind does
  not move).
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

An output can also take a build as the build staging serves except for what
is written and removed after that (`BuildOutput.startFrom` / `remove`, epic
#1872), with no call per kept file; the pipeline builds that way when a
Stage keeps more pages than it renders ([stage-pipeline.md](./stage-pipeline.md),
section 12). Self-hosted makes the build directory a hard-linked copy of the
served one; for the two cloud publishers see
[the staging slots](./gateway-hardening.md#staging-storage-and-the-ab-slots).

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

## The reference check (#1926)

The check of every stored link before a build (missing targets, drafts,
language versions, literal paths; `links/reference-integrity.ts`) is kept per
page, next to the build record: `stage_reference_pages` (migration 1152) holds
each main-line page's issues (none for most) and what its references read, as
read keys in this record's vocabulary, recorded by scanning the page alone
through recording maps (`links/reference-page-scan.ts`: `module:`,
`instance:`, `template:`, `layout:`, `list:`, `listType:`, their `*` walks,
`target:`, `group:`, `media:`, `path:`, `mediaSlug:`, `lookup:path`,
`lookup:host`, and `page:` of the page itself; a literal path a permanent
redirect sends elsewhere notes the redirect's target path too), and what a
link to the page reads of it, its target face (path, status, language,
group). Drafts are checked too, and they are never built, which is why the
check keeps keys of its own instead of reading the build's.

A Stage brings the records up to date right after its drain, before its build
(`links.stage_references`, `links/reference-records.ts`): it joins its changed
keys with the pages' keys and checks those pages again, a chunk of pages at a
time, writing only the rows that changed; a changed page reaches the links to
it, the paths it answered and answers and the language groups it left and
joined only when its target face moved (an edit of the homepage's text
reaches no other page); a page that names a page an import still builds is
checked at every Stage; a change of the redirects, an import's planned pages
or the own hosts reaches the pages that asked. It
records the run's check under the Publish policy (`deploy_runs.reference_check`,
what the audit reports and Publish live refuses) and answers the Stage's
warnings and language-link notice. An Owner's production build keeps the
chunked check of every page at its start.

The same discipline as the build: a kind is followed page by page only where
a mutation test proves it (`REFERENCE_PRECISE_KINDS`, `reference-keys.ts`,
proofs in `reference-records.integration.test.ts`, enforced by
`reference-keys.test.ts`); a key any other kind gives, a `full:` key, records
that a Stage of an older image left behind, records another check wrote (the
state's fingerprint: Caelo's release, the digest of the check's code (every
file of its import closure across the workspace packages and the versions
of the packages it imports, `REFERENCE_CHECK_CODE`, which
`reference-code.test.ts` computes), the reference plugins it ran with, so a plugin that did not load on the Stage's
instance is noticed when it runs again), a stored issue this release cannot
read (they are read through a schema), or "Build everything again" check
every page, in chunks, and write the rows that changed (the backfill: none needed,
the first Stage finds no state). `links.rebuild_reference_records` (system)
writes them anew from source; maintained == rebuilt is tested. Images are
followed page by page since #1960: the pages whose references name an image
(`media:`) or its slug as it is now (`mediaSlug:`, which a reference to a
slug no image had yet recorded); an upload no reference names checks no
page. Data of a
plugin the check reads checks every page only when one of its link
locations changed (their digest: value, module, fields, label, area, where
it renders); the languages and groups it gives pages are compared page by
page with the faces the records keep. A record keeps only the keys a reach
can name (`STORED_KEY_PREFIXES`: modules, instances, lists, targets, paths,
groups, the lookup's digests); a kind that becomes precise adds its prefix
and raises `REFERENCE_CHECK_EPOCH`. Plugin values that name no
language belong to no page and are checked at every check; each value's place
is keyed by where it is stored (plugin, table, row, column). The state keeps
the changed-key mark the records cover, and the Stage that ends the build
clears no key past it.
What a finding says beyond its pages (shared, synced, nested content) is read
for the content places that have issues.

A chat branch's check (`check_links`, `links.publish_notice`) reads the
records without writing them: the pages that the main line's changes since the
last Stage (`stage_changed_keys`, and the journal rows not drained yet, read
without moving the consumer) and the branch's pending changes (the draft
head, read before the journal, so a change that leaves the head for the main
line in between is in one of the two) reach are checked again in the
branch's view, a chunk of pages at a time, keeping only their issues (the
pages that read an instance whose place may be shared are asked again for
that instance alone); every target's face is compared there, since a pending
move or rename recomposes the paths of pages with no pending change; when
the records cannot serve it, the whole branch is checked a chunk of pages at
a time.

## What a Stage reports

`deploy.trigger` answers `buildPlan`: `full` with its cause, or `incremental`
with the pages built (the reach), sampled, kept and removed and the reasons.
`stage_changes` prepends it to its answer (`describeBuildPlan`). The run
keeps it (`deploy_runs.build_plan`, migration 1132); the Publish live review
shows it.

## Not yet

- A page that shows, in a language other than the default, a plugin source
  (the language switcher), a content's local list or page properties follows
  the list-resolve plugin's reads by unit: its translations by address, but
  every page's placements (`placements:*`) and link faces (`targets:*`) too,
  so a content edit anywhere builds it again (#1970).
- A page's placement count is a fact of every module it shows (what the
  content feed's observers are told): a new page builds every page that
  shows the site's header (#1872).
- The whole-site reads outside the page loop (#1882): the missing-description
  gate and the render fingerprint still read the site; the reference check
  keeps per-page records (#1926).
- A plugin's render point that reads another page fresh through
  `ctx.cms.call`, rather than from the run's setup, can see a face part no
  journal records (its date, say) change and change back during the run:
  no run's face changes record that, so a page it rendered meanwhile is
  kept with what it saw.
- A build that loses its lease is killed, and the fence keeps it from
  committing after that; uploads to its slot it had in flight can still land
  after the run that took over read the slot. This predates #1883: the fence
  covers the record, not the slot writes.
- The quality audit follows the record since #1885: it reads the pages whose
  file hash changed and keeps the facts of the rest
  ([quality-checks.md](../quality-checks.md), "Per-page facts").
