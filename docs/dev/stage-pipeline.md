# The Stage pipeline

Epic #1872, rung 2. A Stage of a site with no active plugin is built by a
pipeline in which **the admin is the only process that talks to the
database**: it plans, reads content once in chunks, ingests one statement
group per chunk, takes in the files and commits. **Shards** render the chunks
and run the Stage's internal checks on the same batches. A shard has no
database access, no secret and no way to call the admin: it reads and writes
objects through the URLs its run's manifest names.

This page is the contract between the three parts: the coordinator (admin),
the shard, and whatever starts shards (a child process on a self-hosted
install, a container job on a cloud install). Status: **work in progress on
`program/stage-pipeline`**. The formats of sections 3 to 8 and the interfaces
of sections 9 and 10 are version 2 (version 1 kept a pack's files plain and
named the pack's digest in the result; the content object of section 6 keeps
a version of its own, 1) and fixed; a change to them raises the version and
is announced. Sections 11 to 13 describe the admin's own side and
still move.

The schemas live in `apps/static-generator/src/pipeline/formats.ts` (Zod),
and the content object's in `content-format.ts`: it is the one object a
later run reads, so it carries a version of its own (section 6). This page
describes them, the code decides.

## 1. When the pipeline builds

- A Stage (a staging target's build with a build record) of an install on
  which **no plugin is active** runs on the pipeline. With a plugin active the
  generator of `docs/dev/build-record.md` builds, as before. The two never
  share a record: which one builds is part of the site key, so a switch
  between them builds every page.
- While the program runs, the pipeline is switched on with
  `CAELO_STAGE_PIPELINE=1`; without it the old generator builds everything.
- Production builds, dev builds and the plugin-data build are not Stages and
  do not use it.

## 2. The parts

| Part | Runs | Holds |
|---|---|---|
| **Coordinator** | in the admin, inside the request that carries the build | the database (through named operations), the publisher, the run's store |
| **Shard** `i` of `N` | self-hosted: a child process of the admin; cloud: one task of a container job | nothing: the manifest's URL and its shard number |
| **Run store** | a directory (self-hosted) or a bucket prefix (cloud) | the run's objects: manifest, bundle, chunk inputs, packs, results |

One Stage:

1. **Plan** (coordinator): which pages to render, in how many chunks, on how
   many shards.
2. **Bundle** (coordinator): the run's shared inputs, written once.
3. **Manifest** (coordinator): names every object of the run by URL; the
   shards start with its URL.
4. **Content stream** (coordinator): one read of the planned pages in page-id
   order, a chunk at a time; each chunk input is written to the store.
5. **Render** (shards): per chunk, compose, run the passes and the consumers,
   write the pack and then the result.
6. **Ingest** (coordinator): per result, one statement group; the pack's files
   go to the publisher.
7. **Site files** (coordinator): sitemap, feed, robots, redirects, headers,
   routing, from the built pages' entries folded by segment (section 12).
8. **Commit** (coordinator): the record's generation moves; a run that fails
   leaves the record and the staged site as they were.

Steps 4 to 6 overlap: a shard waits for a chunk input that is not written yet,
and the coordinator ingests results as they appear. The intake overlaps its
own steps too: it reads the objects of the next two results while it takes
one in, and a chunk's statement group runs while the next chunk is taken in
(the groups one at a time, in the order their chunks were taken in). On a
bucket each object is a round trip, and the admin's one vCPU would otherwise
wait for them between chunks.

**The coordinator's memory budget.** What these windows hold is bounded in
bytes, not in chunks: a 2 GiB admin on Cloud Run peaked at 1.45 GB through
a cold Stage of 50,000 pages before any of them (0.12.38-rc.1). The intake
holds at most `INTAKE_BYTES` (48 MiB) of shard output, a chunk's pack, pack
index and attachments counted from the moment they are asked for until its
statement group has ended; the stream holds at most `STREAM_BYTES` (24 MiB)
of content objects being written. Each is a gate in the order of asking,
and one chunk always gets in alone, whatever its size (`ByteBudget` in
`coordinator.ts`). The intake's chunks ask in the order it takes them in,
whichever result comes back first: a later chunk holding the bytes an
earlier one waits for would stop the Stage for good.

**What the coordinator keeps per page** (#2053). Beside the windows, the
coordinator holds a small record per page until the site files are
written, about 5 KB in all:

- the page's row of the site's inputs (its page row, its face's inputs, the
  list data and link index the render context reads), as the generator
  holds them;
- its face digests for the record, and the ids the plan and the next
  record list it under;
- what the site assembly folds of it: its recorded state (the feed, the
  changes and the live record need every page's at the end), its sitemap
  entry (the parts are written once every page of their segments is in),
  its routing entry and its served paths. One copy of each string a state
  repeats is kept (`keepStringsOnce`, `site-assembly.ts`);
- a map entry or two per page in the upload and the staging slot.

The lines it writes by segment at the end are not among them: each built
page's entries for the next Stage (about 1.9 KB a page) and the record's
page rows (about 650 bytes) go to the run store as the chunks come in
(`runs/<run>/own/<kind>/<part>.jsonl`, `line-spill.ts`), which only the
coordinator writes, gathered into objects of about 2 MiB (some 60 at
50,000 pages, not one per chunk), and the end step reads them back in
eight groups of segments, one range of each object per group. Before, they were
held to the end: 7.3 KB a page.

`build-memory.integration.test.ts` measures it from 1,000 to 10,000 pages
on a Stage built as a Google Cloud install builds it: the Firebase upload,
a run store whose every call waits a bucket's round trip
(`scripts/scale-gate/fake-cloud.ts`), and shards that report nothing, so
the coordinator polls. Only there do results pile up as they do in the
cloud; with the windows unbounded on purpose the same Stage kept 10.3 KB
per page. It measures 4.9–5.4 KB a page and holds the pipeline to 6 KB.

**Why not the generator's 4 KB.** The generator keeps the same records in
a process of its own; the coordinator is the admin. The states and the
sitemap entries (about 1.3 KB a page) could leave memory too: the
assembly would fold the rendered pages from the spilled entries at its
end, a group of segments at a time, writing each group's sitemap parts and
feed heads and keeping only the run's changes. That is one more pass over
the spill at every full Stage's finish, about 2,000 range reads at 50,000
pages, for about 65 MB of a 2 GiB admin whose cloud peak is about 1.5 GB.
Speed comes first here, so the assembly keeps them.

## 3. Objects and URLs

Every object of a run is named in the manifest by a URL the shard uses as it
is. The URL's scheme picks the transport
(`apps/static-generator/src/pipeline/transports.ts`). Two ship with the shard:

| Scheme | Read | Write |
|---|---|---|
| `file://<absolute path>` | read the file; a missing file is "not there yet" | write `<path>.tmp-<random>` and link it to `<path>`, which fails when `<path>` is there |
| `https://…` (a signed URL) | `GET`; `404` is "not there yet"; any other status but `200` fails the chunk | `PUT` with `Content-Type: application/octet-stream` and no other header; any status but `200`/`201` fails the chunk |

**Every write is create-only.** An object that is there already fails the
write, unless it holds exactly the bytes being written (the same write tried
again after its answer was lost). Something else at a shard's output was put
there by someone else, and a shard that counted it as its own would hand it
to the coordinator as its work (section 8).

The set is open: a transport for another scheme is registered with
`registerTransport(scheme, transport)` before the shard starts (a bucket
scheme the job's own identity may read inputs from and create outputs under,
which needs no signature per object). A transport is two calls: `read(url)`
(the bytes, or null when the object is not there yet), `write(url, bytes)`
(create-only, above), and nothing else. The manifest schema accepts any scheme but plain `http`; a
shard that meets a scheme it has no transport for ends with exit 2 before its
first chunk. `PipelineStore` (section 10) hands out the URLs, so the scheme is
the store's choice.

A shard never builds a URL, never lists, and never deletes. All JSON is
UTF-8 without a byte order mark. Objects are not compressed, but for the
pack, which holds each file as its gzip member (section 7).

The coordinator's key names (`pipelineKeys` and `keyClass` in
`packages/admin-core/src/stage/pipeline/store.ts`; a shard does not depend on
them). A key's first segments say who writes it and how long it lives:

```
runs/<run>/in/manifest.json            coordinator writes, shards read; ends with the run
runs/<run>/in/bundle/<segment>.<sha256, 16 hex>
runs/<run>/in/chunks/<index>.json
runs/<run>/out/chunks/<index>.pack     shards write, the coordinator reads; ends with the run
runs/<run>/out/chunks/<index>.index.json
runs/<run>/out/chunks/<index>.result.json
runs/<run>/out/chunks/<index>.att.<owner>.<check>   a consumer's attachment (section 10)
runs/<run>/out/shards/<shard>.json
runs/<run>/out/failed/<shard>.txt      what a render task that failed said (gcp/render-task.ts):
                                       the one object a shard writes outside the manifest, under
                                       the prefix its launcher names (CAELO_SHARD_FAILURE_NOTES)
runs/<run>/own/<kind>/<part>.jsonl     the coordinator's own: the lines it writes by segment at
                                       the end (entries, record rows), spilled in objects of
                                       about 2 MiB as the chunks come in (line-spill.ts); no
                                       shard reads or writes them; end with the run
entries/<run>/<segment>.jsonl          the entries of one segment's built pages for the site
                                       files and their files' paths, a line per page; kept
                                       while the record names it
entries/<run>/summary.json             a Stage's summary of every segment and the build's
                                       shared assets; kept while the record names it
packs/<run>/<index>.<owner>.<check>    what a consumer's host part keeps of a chunk;
                                       kept while a page row names the chunk
faces/<run>/<segment>.json             what page sets read of the pages of one segment
                                       (a page id's first two hex digits) at that Stage;
                                       kept while the record names it
content/<run>/<index>.json             a content object (section 6): the coordinator writes
                                       it, shards of this and later runs read it; kept
                                       while a page row names it
record/<run>/<segment>.jsonl           the record's row of every page of one segment as
                                       the run's Stage left it (section 12); the
                                       coordinator's alone, kept while the record names it
runs/<run>/in/content/<index>.json     a content object for this run alone
```

A store hands out a write URL only for `runs/<run>/out/` keys and a read URL
only for `runs/<run>/in/` and `content/` keys. Everything under `runs/` may be deleted once
its run has ended (the coordinator does; a bucket's lifecycle rule is the
backstop); every other prefix outlives runs and is collected by the
coordinator alone. One run per staging target is in flight at a time (the
staging publication lease).

## 4. The run manifest

Written once, before the shards start. `RunManifest`:

| Field | Type | Meaning |
|---|---|---|
| `v` | `2` | format version |
| `runId` | string | the deploy run |
| `shards` | integer ≥ 1 | `N`. Shard `i` (0-based) renders the chunks with `index % N === i`, in ascending `index` |
| `bundle` | `SegmentRef[]` | the shared inputs (section 5) |
| `chunks` | `ChunkRef[]` | every chunk of the run, by `index` from 0 without gaps |
| `summaries` | string[] | per shard, the URL its summary is written to (section 8); length `N` |
| `inputWaitMs` | integer | how long a shard waits for a chunk input that is not there yet before it fails that chunk |
| `consumers` | string[] | `name@version` of every consumer the run's batches go through, in order (section 10). A shard that holds other consumers refuses the run (exit 2). A coordinator always writes it; a manifest without it is not checked |

`SegmentRef`: `{ name, url, sha256, bytes }`. `name` is one of `site`,
`targets`, `pages`, `media`, `verdicts`. `sha256` is the hex digest of the object; the
shard verifies it and fails before its first chunk when it differs. That
pins the rendered pages to the exact tables the coordinator shipped.

`ChunkRef`:

| Field | Meaning |
|---|---|
| `index` | the chunk's number |
| `pages` | how many pages its input holds (for progress; the input decides) |
| `input` | URL of the chunk's head (read; section 6) |
| `content` | URL of the content object its pages are in (read); written by this run or kept from an earlier one |
| `pack` | URL of the pack's files (write) |
| `packIndex` | URL of the pack's index (write) |
| `result` | URL of the chunk result (write, last) |
| `attachments` | per consumer that attaches, by name: the URL its attachment for this chunk is written to (write), when it answers one. Absent when no consumer attaches |

A chunk is at most 200 pages. The plan decides which pages a chunk holds; the
coordinator may write the inputs in any order and while shards already run.

A chunk whose pages are rendered from kept content names an earlier run's
content object and needs no read of the database (section 6, "Content
reuse").

## 5. The bundle

What every chunk needs and no chunk owns. Each segment is content-addressed:
a Stage whose segment did not change names the object the last Stage wrote.

| Segment | Format | Holds |
|---|---|---|
| `site` | one JSON object, `SiteSegment` | the target and the run's start, SEO settings, site language and home page, the active theme and its resolved fonts, templates, layouts and layout modules, every module's definition at its version, lists, list types and page types, the dates of the site's rows, media settings, the names of plugin list sources of installed plugins that are not active, the live record's head, the render settings |
| `targets` | JSON lines, one row per live main-line page (drafts too): `[id, path, published, title]` | **the valid-targets table**: what a link needs of a page. About 80 bytes a page |
| `pages` | JSON lines in the same page order; the first line names the page types and terms the rows refer to by number | what a page list, a breadcrumb and `{{page.updated_at}}` read of a page: short title, parent, page type, properties, terms, dates, summary, share image, canonical override, noindex, and what is live of it. A row carries no id: it belongs to the target at its place |
| `media` | JSON lines, one `MediaRow` per live asset | id, slug, alt, size, visibility, date, and its variants with their stored digests |
| `verdicts` | binary | the clean check verdicts of earlier builds: stored runs back to back, each `u32 LE count` then `count` × 32-byte keys, sorted |

**Link targets are behind one lookup** (`LinkTargets`, section 10). The
default implementation is the run-wide `targets` table. A lookup that is handed the
targets of one batch satisfies the same interface, so where targets come from
can change without touching the renderer.

## 6. The chunk input: a head and a content object

A chunk's render reads two objects beyond the bundle.

**The content object** (`ChunkContent`, `ChunkRef.content`) holds the own
rows of up to 200 pages, and nothing else:

```jsonc
{
  // The content object's own format version (`CONTENT_FORMAT`), not the run's.
  "v": 1,
  // The code of the read that wrote it (`CONTENT_READ_CODE`).
  "code": "aaee…",
  "pages": {
    "<page id>": {
      // The page's `pages` and `pages_seo` columns as the SEO pass reads
      // them, without what its page type adds; `page_rows_at` is the later
      // of the two rows' `updated_at`.
      "seo": { "page_id": "…", "slug": "…", "page_type_id": "…", "page_rows_at": "…" /* … */ },
      // Every placement of the page, whatever its module's state.
      "placements": [
        { "b": "content", "p": 0, "m": "<module id>", "i": "<instance id>",
          "u": "<updated_at>", "s": "unsynced", "n": false,
          "v": { /* the placement's content values, inline */ } }
      ]
    }
  },
  // The content instances those placements list in their stored values, at
  // any depth; one that several pages list is here once.
  "instances": { "<instance id>": { "m": "<module id>", "u": "<updated_at>", "v": { /* values */ } } }
}
```

**The head** (`ChunkHead`, `ChunkRef.input`) says which pages of the content
object this chunk renders, with what each page's row says now:

```jsonc
{
  "v": 2, "runId": "…", "chunk": 12,
  // The content object was read by an earlier run (below).
  "reuse": false,
  // Definitions that differ from the bundle's (a module changed after the
  // bundle was read): the chunk's pages render with these. Empty with reuse.
  "modules": [ /* ModuleDefinitionRow */ ],
  // Modules the bundle holds that are no main-line module any more.
  "gone": [ "<module id>" ],
  "pages": [
    { "id": "…", "slug": "…", "path": "/…", "title": "…", "status": "published",
      "templateId": "…", "layoutId": "…" }
  ]
}
```

A shard waits for the head; the content object is there before the head is.
The content object may hold more pages than the head names.

**What is never in a content object,** because it follows from a row another
page shares: the page type's SEO and its date (the bundle's `pageTypeSeo`;
the shard adds them to the page's SEO row), the content instances a module's
field default lists (the bundle's shared instances), every module's code
(the bundle, or the head's `modules`), and whether a placement's module is a
main-line module (a placement whose module the shard has no definition for
is not placed, as the generator's read leaves it out). So a content object
holds for a page exactly as long as none of the page's own rows changed.

### Content reuse

The coordinator keeps the content objects it writes
(`content/<run>/<chunk>.json`), and each page's row of the record names the
object that holds the page's content as last read (section 12). A later
Stage renders a page from its kept object, and asks Postgres nothing for it,
when all of this holds:

- the Stage has a record to plan from and was not asked to build everything
  again, and what changed since the last Stage can be followed page by page;
- the kept objects were written by this release's content read
  (`CONTENT_READ_CODE`, a digest of the files that decide what an object
  holds; `content-code.test.ts`). Those files include the object's schema
  and its version (`content-format.ts`, which imports nothing but zod), so
  an object the coordinator reuses always parses: a run format that changes
  only the pack or the result keeps the kept objects, and a change to the
  object itself is a new code, after which the next Stage reads every page
  again instead of failing on the objects it kept;
- none of the page's own keys changed: its `page:` key (the page's row, its
  SEO row, its terms, its placements) and the keys of the content instances
  it holds by structure. This is asked after the bundle is read, against
  every change journaled up to then, so a change that lands while the Stage
  starts is seen and its page is read from Postgres;
- its face is the one the record holds.

Chunks follow the content: the pages rendered from one kept object are one
chunk, whose head says `reuse: true`. The pages that are read are packed
into chunks of their own, by page id, and their content objects are kept in
turn. A kept object few of whose pages a Stage renders (fewer than 20, or a
quarter of a chunk) is not worth a chunk: its pages are read again, which
also keeps the kept content from fraying into small objects.

So a Stage that renders every page because of something every page shares
(the header menu, a module's code, the first Stage after a Caelo update)
reads no content from Postgres.

**Checked on every Stage that uses it:** a few of the pages rendered from
kept content (the sample check's count) are read from Postgres, and what
Postgres holds must equal what their kept object holds: the page's own rows
and the instances it holds. A difference stops the run before a shard
starts; `deploy.trigger` files the bug (unless a change that landed since
explains it) and builds every page in the same Stage, read from Postgres.
The pages the sample check builds again (section 12) are always read.

**The rebuild:** after `stage_pipeline.rebuild`, and when a person asks to
build everything again, every page is read from Postgres and kept anew; the
objects kept before go with that Stage's commit. `CAELO_PIPELINE_REUSE=0`
switches reuse off (tests compare a Stage with and without it).

**Where the objects are:** in the store that outlives runs. Shards read them
there by URL (`kept-in` keys: the one kind of kept object a shard reads). A
run whose shards read another store (a small Stage rendered beside the admin
on an install with a render job) gets a copy under its own prefix
(`runs/<run>/in/content/<chunk>.json`), and so does a build without a
record.

## 7. The pack

What one chunk's render produced, in two objects.

**`pack`** is the files' gzip members back to back, nothing else (format 2):
each file gzipped as Hosting keeps it (`gzipHostingBytes`, level 6), by the
shard. On a cloud install the coordinator's one vCPU used to compress every
file of the site before it could upload it; five shards share that work now,
and the coordinator inflates instead, several times cheaper. Every byte of
the pack is one file's member, each once (the coordinator refuses a pack
with a gap or an overlap), so nothing hashes the pack as a whole: each
member is hashed once, by the publisher, as Hosting's key.

**`packIndex`** is one JSON object, `PackIndex`:

| Field | Meaning |
|---|---|
| `v`, `runId`, `chunk` | as in the input |
| `shared` | `PackFile[]`: files no single page owns (page scripts named by their hash) |
| `pages` | `PackPage[]`, in the input's page order |

`PackFile`: `{ path, start, length, size, contentType? }`: the served path,
the file's gzip member in `pack`, and the file's own size (what the member
inflates to).

**What the coordinator does with a member** (`pack-member.ts`): it takes it
as untrusted input. It accepts one plain gzip only: the ten-byte header and
no field more (no FEXTRA, FNAME, FCOMMENT or header CRC), a DEFLATE stream
that ends where the trailer begins (no second member, no trailing bytes),
and a trailer whose CRC-32 and size are those of what it inflates to. It
inflates under the size the index names (a gzip bomb stops past it; the
sizes of a chunk's files are held to `SHARD_OBJECT_LIMITS.packPlain` before
any is inflated), and only then checks, hashes and writes the inflated
bytes. Hosting is handed the member's DEFLATE stream in the header the
coordinator's own Hosting gzip writes (MTIME 0, XFL 0, the OS byte of its
system), and the publisher computes the SHA-256 it is keyed by over exactly
the bytes it uploads; a shard names no hash of a member. A shard compresses
with the coordinator's own call (same release, same zlib-ng, level 6), so
its member is byte for byte the gzip the coordinator would have made: a
kept file Hosting no longer has, which the publisher gzips again from the
staging slot's plain bytes, hashes as Hosting's copy did. Nothing keeps a member once the output has it: beyond the pack, which
the intake's byte budget holds, the coordinator holds one file's inflated
bytes and gzip at a time (and what the publisher's upload window holds), so
a page the CSP scan reads (section 8) is inflated a second time for the
output rather than kept.

`PackPage`:

| Field | Meaning |
|---|---|
| `pageId` | the page |
| `files` | its files: page 1 first, then the follow-up pages of a paginated overview |
| `entries` | what it gives the site files (`PageEntries`, `build-record/entries.ts`): URL, sitemap entries, live state, media, scripts, CSP facts, the Stage's reports |
| `reads` | what its render read: `keys` (its read keys, without the content instances it holds by structure), `held` (those instances, by id: placed on it, or listed in a placed instance's stored values; their read keys are `instance:<id>`), `pageSets`, `clock` |
| `references` | the pages and media its render resolved a reference to: `{ pages: string[], media: string[] }` |
| `findings` | what the consumers found on it (`Finding[]`, section 10) |
| `consumers` | per consumer name, what that consumer keeps for the page (optional) |

The pack's files are needed until they are published, and a later Stage
never reads them: the files of a page it keeps come from the build staging
serves. The coordinator validates the index and takes from it what outlives
the run: the record's rows, and each page's entries and file paths, which go
into its segment's entries object (section 12). What a shard wrote ends with
the run.

## 8. The chunk result and the shard summary

**The result** is written after both pack objects, so a result that exists
means the pack is complete. `ChunkResult`:

```jsonc
// success
{ "v": 2, "runId": "…", "chunk": 12, "shard": 0, "ok": true,
  "pages": 200, "files": 203,
  "pack": { "bytes": 2641422 },
  "packIndex": { "bytes": 412004, "sha256": "…" },
  // only when a consumer attached something (section 10):
  "attachments": [ { "consumer": "quality:facts", "bytes": 204118, "sha256": "…" } ],
  "phases": [ { "phase": "compose", "ms": 412, "cpuMs": 398 } ] }
// failure
{ "v": 2, "runId": "…", "chunk": 12, "shard": 0, "ok": false,
  "error": { "kind": "refusal" | "failure", "message": "…" } }
```

`refusal` is the site's content (the message names what to change);
`failure` is anything else. A failed chunk fails the run.

**The summary** is written once per shard, after its last chunk:
`{ v, runId, shard, chunks: number[], peakRssMb, cpuMs, phases,
verdicts: { added, used } }`. `added` is the keys the checks found clean in
this shard that the bundle did not hold (base64 of sorted 32-byte keys);
`used` is one bit per shipped key, in the bundle's order (base64). `phases`
is what the shard did before its first chunk: `boot` (its runtime and the
modules it loads; absent for a shard in the caller's process), `bundle`
(read, verify and decode) and `context` (the site's context from the
bundle). The coordinator records the slowest shard's as
`shard.start.<part>`.

Packs and results are **untrusted input** to the coordinator. A shard runs
where the admin cannot see, and on a cloud install anyone holding the render
job's token can create objects under the run's `out/` prefix. So a shard can
spoil at most its own chunks' pages, and nothing it writes reaches further:

- **Size before bytes** (`shard-output.ts`). The coordinator asks the store
  for an object's size (`PipelineStore.stat`) before it reads it, holds it to
  a hard limit per kind (a result 1 MiB, a pack index 64 MiB, a pack
  256 MiB, an attachment 64 MiB, a shard summary 64 MiB) and to the size the
  chunk's result names, and then reads exactly that many bytes.
- **Age.** An object created before the launcher started the run's shards
  (`ShardRun.startedAt`, with a second of slack for file timestamps) was not
  written by them and is refused. One created after the start but before
  the shard's own write makes that write fail (create-only, section 3), and
  a shard that fails fails the run.
- **Files only where the plan puts them** (`pack-check.ts` in the
  generator). Every page file of a pack must be the file the plan derives for
  one of the chunk's own pages: page 1 at its planned path, follow-up page
  `n` at `<path>/page/<n>` in order and never another published page's
  file, with the content type the render gives it. A file no page owns must
  be a page script, `_assets/page-script.<16 hex>.js`, named by a page of the
  chunk, whose name is the hash of its bytes. A page's entries must name the
  same files. A path two chunks write must hold the same bytes. So a pack
  cannot write another chunk's page, a site-level file (`_redirects`,
  `robots.txt`, the manifests) or a file the build keeps for itself
  (`BUILD_INTERNAL_FILES`); and the site assembly refuses a site-level file
  a page sits at (a page published at `/robots.txt` in the no-extension
  style) with a refusal that names it.
- **What a page gives the site files is the plan's where it reaches beyond
  the page** (`entries-check.ts` in the generator). A page's entries go into
  files of the whole site, next to every other page's, so none of them is
  spliced in as the shard wrote it:
  - its slug and URL are the plan's: the URL resolved from its path and its
    canonical override as the render resolves it (`resolveCanonicalUrl`);
  - each sitemap entry must read back as an entry the SEO pass writes, byte
    for byte (`sitemap-entry.ts`: the fields are parsed and written again),
    page 1's at the page's URL, each follow-up page's at that follow-up's
    URL in order, without hreflang alternates (no plugin runs here), its
    images only the site's own published files, dated as the page's state.
    A part is the admin's own writing of entries it read back, so a block
    cannot close the part, break its XML or add another address;
  - its state names the page and its URL, its change is one the live record
    allows (a page live does not show is added; one live shows elsewhere
    moved, and names where live has it), with the page's own fingerprint,
    title and summary;
  - its llms.txt line names its own URL; it has no news or video entry
    (only a plugin makes those);
  - its CSP facts name its own files, have the form a scan writes them
    (origins that cannot end a header string or add a directive,
    `cspPageFactsSchema`), and every script it names is in its chunk's pack.
- **CSP sources from an untrusted shard are the admin's own scan.** A page's
  CSP facts widen the CSP of every page. So for a shard outside the admin's
  trust domain, a source (an origin by kind, an object origin, an inline
  script's hash, an origin-bound body) that neither the served build's
  facts (the record's segment summaries) nor an earlier page of the run
  holds makes the admin scan that file's HTML from the pack itself
  (`pageCspFacts`); facts that differ from the scan fail the Stage. A source
  is scanned once per run: a cold Stage scans the first page with each new
  source, a Stage of one page scans nothing unless the page brings one.
- **The rest:** every index and result is validated against the schema, each
  file's hash is taken from the bytes the coordinator publishes, and an
  attachment's bytes are checked against the digest its result names. What
  is inside an attachment is its consumer's host part's to check (section
  10, `keep`); the facts' reader caps what a chunk's facts may inflate to.

Any of these fails the Stage loudly, naming the chunk; nothing of it is kept.

**What an untrusted shard may and may not influence beyond its own chunk.**
"Untrusted" is every shard that does not run in the admin's own trust domain:
a cloud render task. A self-hosted shard is the admin's child process on the
same machine, started without a database or secret variable, and counts as
the admin's own (`ShardLauncher.addsVerdicts`).

| An untrusted shard … | |
|---|---|
| writes its own chunk's pages: what they show, their titles and descriptions (in the feed and the changes), their media and scripts, their findings, read keys and reports, and a consumer's per-page value and attachment | **may**: it renders them, so nothing can check them beyond their shape |
| gives the site files another address than its pages' (a sitemap entry, the routing manifest, llms.txt, the feed and the changes), markup in a sitemap part, or a change live does not allow | **may not** (`entries-check.ts`): every one is held to the plan, and the sitemap parts are the admin's writing of entries it read back |
| widens the CSP of every page (a source in its CSP facts) | **only with what its page holds**: a source new to the site is taken from the admin's own scan of the page; a form that could end the header or add a directive is refused for every shard. It can add a blocker for its own pages (enforce is then not offered), as markup on them could |
| writes another chunk's page, a site-level file, a file the build keeps for itself, a script under a name its bytes do not make | **may not** (`pack-check.ts`, the site assembly) |
| makes the admin read more than the limits, or take an object someone put there before the run | **may not** (`shard-output.ts`) |
| serves through a file's gzip anything but the bytes the coordinator checked: a header field, a second member, trailing bytes, a stream that inflates past or short of the size the index names, a CRC or size that is not the inflated bytes', or a hash of its choosing | **may not** (`pack-member.ts`): the member is inflated under the named size and checked, its stream is re-framed in the coordinator's header, and Hosting's hash is the publisher's own over the bytes it uploads |
| writes or reads the record's page rows (`record/<run>/<segment>.jsonl`), or any other object outside its run's `out/` | **may not**: a store hands a shard URLs only for `runs/<run>/out/` (write) and `runs/<run>/in/` and `content/` (read) (`keyClass`, the `record/` prefix is `kept`), and a render task's account may create objects under `runs/<run>/out/` alone (the render job's IAM condition, `render-job-setup.ts`). What a row says of a page the coordinator took from the pack it checked |
| adds a clean check verdict (`verdicts.added` in its summary) | **may not**: a verdict is a hash of the input it was found for, so the coordinator cannot check it, and every later build, production builds too, would skip the check for that input. What an untrusted shard reports clean is dropped; a shard still uses the verdicts it works out itself within its run. Which stored keys it used is taken (a lie there only re-checks a value or keeps a true verdict) |
| makes a consumer's host part keep something | only what that host part's `keep` accepts; the facts' reader caps what a chunk's facts may inflate to |
| compresses a file otherwise than the coordinator would (another level or encoder, a stream that still inflates to the checked bytes) | **may**, and nothing is served but the checked bytes; it only makes a later Stage that has to give Hosting that file again from the staging slot (Hosting no longer has it) fail with its next step, "Build everything again", because the gzip made again does not hash as the one Hosting was given. Checking every member against the coordinator's own gzip would cost the compression the shards took over |

**The accepted residual.** A shard that is not to be trusted can write
whatever it likes into its own chunk's pages, and can under-report their read
keys, so later incremental Stages keep those pages until something they did
report changes. The sample check (section 12) renders a few kept pages again
on every Stage and catches such a page at random; "Build everything again"
(`stage_pipeline.rebuild`) renders every page and clears all of them.

What not storing a cloud shard's verdicts costs: a value a Stage renders is
checked again on every Stage until a build in the admin (a production build)
stores its verdict; section 14 has the measurement.

## 9. The shard

The shard is the generator's (`apps/static-generator/src/pipeline/shard.ts`,
its command line in `shard-cli.ts`). What an install starts is an entry point
over it that registers the install's consumers first (section 10):
`packages/admin-core/src/stage/pipeline/shard-cli.ts`.

```
bun run packages/admin-core/src/stage/pipeline/shard-cli.ts --manifest <url> --shard <i>
```

An entry point of its own (a cloud install's render task) has the same
shape: register a transport if it needs one (`registerTransport`), call
`installStageConsumers()`, then `shardMain()` (or `runShardCommand()`, which
also answers the failure's message) from `@caelo-cms/static-generator/shard`,
and exit with what it answers.

- `--manifest` or `CAELO_SHARD_MANIFEST`: the manifest's URL.
- `--shard` or `CLOUD_RUN_TASK_INDEX`: its number, `0 ≤ i < manifest.shards`.
  When `CLOUD_RUN_TASK_COUNT` is set it must equal `manifest.shards`.
- It refuses to start (exit 2) when its environment holds a database URL
  (`ADMIN_DATABASE_URL`, `PUBLIC_ADMIN_DATABASE_URL`, `PUBLIC_DATABASE_URL`,
  the staging pair): a shard is started without them.

What it does: read and verify the bundle; then for each of its chunks in
order: wait for the input (poll every 250 ms, at most `inputWaitMs`), render,
run the consumers behind the batch, write `pack`, `packIndex`, the
consumers' attachments, then `result`; after the last chunk write its
summary. It prints one JSON line per chunk on stdout
(`{"kind":"chunk","index":12,"ok":true,"ms":1830}`) and nothing else there.

| Exit | Meaning |
|---|---|
| 0 | every chunk of this shard has an `ok: true` result, and the summary is written |
| 1 | a chunk failed; its result says why, when it could be written |
| 2 | bad invocation, unreadable manifest, a URL scheme without a transport, a bundle segment that does not match its digest, other consumers than the manifest names, a read or write of the run's objects its process may not make (a transport's `ObjectAccessRefusedError`: a missing grant, which no retry repairs, at any point of the run) |

A shard runs once per run. The coordinator deletes a chunk's input, pack,
index and result as soon as it has taken the chunk in, so a shard started
again would wait for an input that never comes back and fail only after
`inputWaitMs`. A launcher therefore starts each shard exactly once (the
render job runs with no task retries); a shard that dies fails the run at
once, and the next Stage discards what the run left.

Resources: one vCPU and 2 GiB. A shard holds the bundle, one chunk input and
the chunk it renders (in pieces of 8 MB of HTML), whatever the site's size.
It forces a full collection when its heap is twice what the last one left
plus 192 MB, not after every chunk: a collection walks the live heap, which
holds the bundle and so grows with the site (the generator's collection per
chunk was 17 % of a cold Stage at 50,000 pages).

## 10. Interfaces

### For whatever starts shards (`packages/admin-core/src/stage/pipeline/store.ts`, `launcher.ts`)

```ts
/** Where a run's objects live, and how a shard reaches them. */
interface PipelineStore {
  put(key: string, body: Uint8Array | string): Promise<void>;
  /** The object, or null when it is not there. */
  get(key: string): Promise<Uint8Array | null>;
  /** `length` bytes of an object from `start`. */
  getRange(key: string, start: number, length: number): Promise<Uint8Array>;
  /** Its size and creation time, without its bytes; null when it is not there (section 8). */
  stat(key: string): Promise<{ bytes: number; createdAt: Date } | null>;
  delete(keys: readonly string[]): Promise<void>;
  /** Everything under a key prefix (a run's objects when it ends). */
  deletePrefix(prefix: string): Promise<void>;
  /** The URL a shard reads `key` from, valid for the run. */
  readUrl(key: string): Promise<string>;
  /** The URL a shard writes `key` to, valid for the run. */
  writeUrl(key: string): Promise<string>;
}

/** Starts the shards of one run. */
interface ShardLauncher {
  /** How many shards this install may run for a Stage of `pages` pages (0: render in the coordinator's own child). */
  shardsFor(pages: number): Promise<number>;
  /** Optional: start shard 0's process now, before the run is planned; `start` hands it the run. */
  warm?(): void;
  /** Optional: end a process `warm` started that no run took. */
  release?(): void;
  start(args: {
    readonly runId: string;
    readonly manifestUrl: string;
    readonly shards: number;
    /** Where a shard that fails leaves its message, for a launcher that cannot see its output. */
    readonly failureNotesUrl?: string;
    /** Aborted when the run fails or is stopped: every shard ends. */
    readonly signal: AbortSignal;
  }): Promise<ShardRun>;
}

interface ShardRun {
  /** When the launcher started the shards: an output object older than this is refused (section 8). */
  readonly startedAt: Date;
  /** Resolves when every shard has ended, with each one's outcome. */
  readonly ended: Promise<readonly { shard: number; ok: boolean; message?: string }[]>;
  /** Optional: called for each result a shard reports written; without it the coordinator polls the store. */
  onChunk?(listener: (index: number) => void): void;
}
```

The coordinator (`coordinator.ts`, `runPipelineBuild`) takes the install's
store and launcher and, optionally, a local pair: when the install's
`shardsFor` answers 0, the run's objects stay in a directory on the admin's
own disk and the admin's child renders them; what outlives the run (the
entries object, the faces, the content objects, what consumers keep) goes to
the install's store. A launcher without `onChunk` is polled: one read per
shard and poll, for that shard's next result.

Self-hosted has both in this repo: a directory store with `file://` URLs and
a launcher that spawns the shard CLI (as many shards as the machine has
cores, at most 5). It starts shard 0's process when the coordinator begins
(`warm`, `shard-cli.ts --await-run`): the process loads its code (1.2 to
2.1 s on the 0.12.38-rc.1 cloud test, `shard.start.boot`) beside the site's
read and the plan, then reads its run as one line on stdin. A run that
renders elsewhere ends it (`release`). The same launcher is a cloud
install's local pair, which renders a Stage below the render job's
threshold. A Google Cloud install supplies a bucket store whose URLs
name the bucket's own scheme (`gs://`), read and written by the render job's
own identity with no signature per object, and a launcher that starts one
execution of its render job with `N` tasks and two overrides, the manifest
URL and where a failed task leaves its message; it books the execution in the job capacity ledger (class
`immediate`). A shard's writes there are create-only. The job, its bucket
and why its tasks sign no URL: [render-job.md](./render-job.md).

### Link targets (`packages/shared`)

```ts
/** The targets a render may link to. */
interface LinkTargets {
  page(id: string): { readonly id: string; readonly path: string; readonly status: "draft" | "published"; readonly title: string } | undefined;
  media(id: string): { readonly id: string; readonly slug: string } | undefined;
}
```

`createSiteLinkIndex` takes a `LinkTargets`. The run-wide table of the bundle
is one implementation.

### Consumers (`apps/static-generator/src/pipeline/consumers.ts`, `packages/admin-core/src/stage/pipeline/consumer-hosts.ts`)

The Stage's internal check runs in the shard, right behind each rendered
batch, through one interface. A consumer's input is the rendered batch and
what the render extracted; beside it a consumer reads the run's bundle and
nothing else: never the database, never another batch.

A consumer has two halves. The **consumer** runs in the shard and answers
findings, a small value per page and, if it declares so, one attachment per
batch. Its **host part** runs in the admin and takes what the consumer
answered: it says what is kept of a chunk in the store, and may write rows
in the chunk's statement group. A consumer that only finds things needs no
host part: findings are the coordinator's to store (section 12).

#### The consumer (in the shard)

```ts
// import from "@caelo-cms/static-generator/shard"

interface BatchConsumer {
  /** `<owner>:<check>`, lower case with dashes: `core:references`, `quality:facts`. */
  readonly name: string;
  /**
   * Moves when its answer for the same input would. Part of the site key:
   * a Stage after it moved renders every page, so every page has an answer
   * of this version.
   */
  readonly version: string;
  /** It may answer an attachment: every chunk gets a place for one. */
  readonly attaches?: boolean;
  consume(batch: readonly RenderedPage[], ctx: ConsumerContext): ConsumerOutput | Promise<ConsumerOutput>;
}

/** One rendered page as a consumer sees it. */
interface RenderedPage {
  readonly pageId: string;
  /** Its public path. */
  readonly path: string;
  readonly title: string;
  /** Its files as they are written: page 1 first (the 404 page's is `404.html`). */
  readonly files: readonly {
    readonly relPath: string;
    /** The file's text; its bytes on staging are this text in UTF-8. */
    readonly html: string;
    /** A follow-up page of a paginated overview. */
    readonly followUp: boolean;
    /** The hash the record keeps of the file's bytes; the first file's is the page's `output_hash`. */
    readonly hash: string;
  }[];
  readonly entries: PageEntries;
  /** What the render extracted while it rendered. */
  readonly extracted: {
    /** Every reference it resolved, with the outcome. */
    readonly links: readonly ObservedLinkResolution[];
    /** The spots it could not render. */
    readonly failures: readonly RenderFailure[];
    /** The read keys of its render. */
    readonly keys: readonly string[];
  };
}

interface ConsumerContext {
  readonly targets: LinkTargets;
  readonly env: "staging";
  /** The bundle's site segment: settings, target, theme, templates, layouts, modules, lists. */
  readonly site: SiteSegment;
  /**
   * A module's definition as the batch rendered with it: the bundle's, or
   * the chunk's own where the module moved since the bundle was read;
   * undefined when the module is gone.
   */
  readonly module: (id: string) => ModuleDefinition | undefined;
  /**
   * The text of a file of this batch that no single page owns (a page
   * script the batch's pages reference), by its served path; undefined for
   * any other path.
   */
  readonly sharedFile: (relPath: string) => string | undefined;
}

interface ConsumerOutput {
  readonly findings: readonly Finding[];
  /** A small JSON value per page (a few hundred bytes): in the pack index under `consumers[name]`. */
  readonly perPage?: ReadonlyMap<string, unknown>;
  /** One object for the batch, in the consumer's own format; needs `attaches`. */
  readonly attachment?: Uint8Array;
}

interface Finding {
  readonly pageId: string;
  readonly consumer: string;
  /** Stable, e.g. `missing-target`, `unpublished-target`, `render-failure`. */
  readonly code: string;
  /** `block`: Publish live refuses the Stage while the finding stands. */
  readonly severity: "block" | "warning";
  readonly target?: { readonly kind: "page" | "media" | "list" | "term" | "module"; readonly id: string };
  readonly message: string;
  readonly detail?: unknown;
}
```

**Where a consumer's output goes.**

| Output | Travels | Reaches |
|---|---|---|
| findings | pack index, `pages[].findings` | the coordinator stores them (`stage_pipeline_findings`, by generation); they are the Stage's check |
| `perPage` | pack index, `pages[].consumers[name]`; parsed with the index, so keep it small | the host part, per page (`ConsumerChunk.pages[].value`) |
| `attachment` | an object of its own beside the pack (`runs/<run>/out/chunks/<chunk>.att.<owner>.<check>`), named in the chunk result with its size and SHA-256 | the host part, as bytes the coordinator checked against the digest and did not read |

**Registration.** `registerConsumer(consumer)` adds a consumer to the ones
this process runs behind every batch (the built-in ones first, then the
registered in order). Both sides of a Stage must hold the same list: the
coordinator puts every consumer's `name@version` into the site key and into
the run manifest (`consumers`), and a shard whose list differs refuses the
run with exit 2. So a consumer is registered in one module both sides load:

- `packages/admin-core/src/stage/pipeline/stage-consumers.ts`,
  `installStageConsumers()`: one line per consumer. The coordinator calls it
  before it plans. It is loaded in shards: it and the consumers it names
  import nothing that opens a database.
- `packages/admin-core/src/stage/pipeline/shard-cli.ts` is the shard an
  install starts: it calls `installStageConsumers()` and then the
  generator's shard (`shardMain`). The self-hosted launcher starts it
  (`resolveShardCli`); a cloud install's render task is an entry point of
  the same shape that registers its transport first.

A consumer outside the generator's package imports its types from
`@caelo-cms/static-generator/shard`, which loads the shard and nothing of
the generator beside it.

**What a consumer costs** is in every chunk result: one phase per consumer,
`consumer.<name>`, with its wall time and the process's CPU meanwhile. The
coordinator sums them with the shard's other phases, so a Stage's timings
carry `shard.consumer.<name>`.

#### The host part (in the admin)

```ts
// packages/admin-core/src/stage/pipeline/consumer-hosts.ts

/** One chunk of a run as a consumer's host part takes it. */
interface ConsumerChunk {
  readonly targetId: string;
  readonly runId: string;
  /** The generation the run writes; it is the target's once the Stage commits. */
  readonly gen: number;
  readonly chunk: number;
  readonly pages: readonly {
    readonly pageId: string;
    readonly path: string;
    /** The record's hash of the page's own file. */
    readonly outputHash: string | null;
    /** The consumer's `perPage` value for the page. */
    readonly value: unknown;
  }[];
  /** The consumer's attachment for the chunk; null: none. */
  readonly attachment: Uint8Array | null;
}

interface ConsumerHost {
  /** The consumer's name. */
  readonly name: string;
  keep?(chunk: ConsumerChunk): Uint8Array | null | Promise<Uint8Array | null>;
  ingest?(tx: TransactionRunner, chunk: ConsumerChunk): Promise<void>;
  removed?(tx: TransactionRunner, pages: { targetId: string; runId: string; gen: number; pageIds: readonly string[] }): Promise<void>;
  committed?(tx: TransactionRunner, run: { targetId: string; runId: string; gen: number }): Promise<void>;
  discarded?(tx: TransactionRunner, run: { targetId: string; runId: string }): Promise<void>;
  dropped?(tx: TransactionRunner, target: { targetId: string }): Promise<void>;
}
```

A host part is registered with `registerConsumerHost(host)` in
`consumer-hosts-install.ts` (`installConsumerHosts()`, one line per host),
which only the admin loads.

| Call | When | For |
|---|---|---|
| `keep` | as a chunk is taken in, outside any transaction, before a row of the record names the chunk | What is kept of the chunk in the store, as one object in the consumer's own format. It also checks what the shard answered: a throw fails the run like an invalid pack. |
| `ingest` | in the chunk's statement group (the transaction that writes the chunk's rows of the record) | Rows of its own. They belong to a Stage that has not committed: a reader must not see them yet, or must not care (rows addressed by the file's hash). |
| `removed` | in the statement group that takes pages out of the record | Pages that are deleted or no longer published. |
| `committed` | in the transaction that records the Stage (`deploy.finish_trigger`) | From here on the run's answers are the target's. |
| `discarded` | when the next Stage removes what a run that never committed left | Undo what `ingest` wrote for that run. What `keep` kept of it is deleted by the coordinator. |
| `dropped` | in `stage_pipeline.rebuild` | Empty what it derived; the next Stage renders every page and hands everything over again. |

**What `keep` returns is kept by the coordinator** at
`packs/<run>/<chunk>.<owner>.<check>` in the store that outlives the run
(`pipelineKeys.consumerKept`). The object lives exactly as long as a page
row of the record names its run and chunk (its row's `runId` and `chunk`,
section 12: the chunk a page was last rendered in). A page a Stage keeps is not
handed over again and its row keeps naming the old chunk, so what was kept
of it stands; a page rendered again names the new chunk, and the old object
is deleted once no row names it. The object holds every page the chunk
rendered then, so a reader takes from it only the pages whose row names it.

**Reading it from outside the Stage** (the quality audit): the claim
(`quality_audits.claim`) names the committed record's segments when the
audited Stage is the one the record describes (`readCommittedSegments`,
`record.ts`), and the admin's `start` (`quality/audit-job-kind.ts`) reads
them after the claim's transaction (`readRecordRows`) and hands the job,
per page, its `chunk` and `outputHash`. A Stage that is building writes its
segments under its own run, and nothing names them until it commits; a
segment a newer Stage has since collected leaves the audit reading every
page, as it does for a Stage the record no longer describes. The kept
object is read from `pipelineKeptStore(repoRoot, target)` by its key.
Nothing reads the store by listing it.

**A sampled page** (section 12) is rendered again and handed over like any
rendered page.

#### Built-in consumers

| Consumer | Finds | From |
|---|---|---|
| `core:references` | links to a page or medium that is gone, to a page that is not published, to a page with no version in the linking page's language | the references the render resolved, against the run's `LinkTargets` |
| `core:render` | content that could not render: a broken nested module, a missing image or variant, a list that is gone, markup left open | the render's failure markers |
| `core:lists` | a page list cut at the query cap, a paginated overview that cannot render | the list context |
| `core:output` | the page's output paths | its files; uniqueness across the site is the coordinator's (section 12) |

What CLAUDE.md fixes stays where it is: a Stage refuses a page it builds
without a meta description before it renders anything.

## 11. The coordinator's database steps

Every step is one short transaction of the admin, named by its holder (the
name its statements carry in `pg_stat_statements`' accounting and the pool's
guard). None is open while a shard renders or a file uploads.

| Holder | Reads / writes |
|---|---|
| `stage_pipeline.gate` | whether a plugin is active (`stage-build.ts`) |
| `stage_pipeline.read_site` | the bundle's inputs: settings, theme, templates, layouts, modules, lists, every page's face, the media table, the verdicts, the live record |
| `stage_pipeline.open` | locks the target's state row and names the run that writes the next generation |
| `stage_pipeline.discard`, `stage_pipeline.collect` | what an unfinished run left, and what a commit superseded, a few chunks of the run's log at a time |
| `stage_pipeline.plan` | the key groups, the changed keys, the readers of changed keys (own key rows, and the groups that hold a key), the pages without a meta description; the page rows are read from the store before it (section 12) |
| `stage_pipeline.read_order` | where each page's placements lie on disk (`page_modules`, one pass), when a Stage reads 1,000 pages or more from Postgres: those pages are cut into chunks in that order (section 14, "The cloud's bounds") |
| `stage_pipeline.read_chunk` | one chunk's pages, their placements with values and the instances they nest |
| `stage_pipeline.ingest_chunk` | **the statement group**: the read keys that changed, its findings, its line of the run's log (the chunk's page rows go to the record's segments at the end of the Stage) |
| `stage_pipeline.reference_check` | the reference findings that stand, written to the run as its link check |
| `stage_pipeline.site_files` | static files, redirects, the security policy |
| `stage_pipeline.store_verdicts` | the clean check verdicts the shards found |

The meta description check (CLAUDE.md §2, SEO fill-once) is the plan's, by
reach: a Stage refuses a page it builds without one, and a page it keeps had
one when a Stage last built it. `deploy.trigger` checks every page at its
start only for a target without a record; the pipeline's record counts as
one (`hasPipelineRecord`), so a Stage of the pipeline reads no page's SEO
row before its plan.

They are transactions under a holder, as the generator's own were
(`static-generator.build`), not registered operations: each works on state
the run holds in memory (the module definitions, the record session). The
commit is part of `deploy.finish_trigger` (`commitPipelineRecord`), and the
one registered operation is the rebuild, `stage_pipeline.rebuild`.

## 12. The record (lean bookkeeping)

Postgres keeps what an incremental Stage must look up by key; each page's
row is in the store by segment, and everything else about a page lives in
its pack index (migration 1240, `packages/admin-core/src/stage/pipeline/record.ts`,
`record-segments.ts`).

| Table | Row | Holds |
|---|---|---|
| `stage_pipeline_state` | per target | the committed generation, the run that built it, the site key and facts, the run that writes the next generation, the code of the content read the kept content was written by, and the store keys a commit left to delete (`purge`) |
| `stage_pipeline_key_groups`, `stage_pipeline_group_keys` | per set of keys many pages share | the keys, once (the shape of migration 1197) |
| `stage_pipeline_keys` | per page and key outside its group, and generation span | the readers of a changed key |
| `stage_pipeline_findings` | per finding and generation span | only pages that have one |
| `stage_pipeline_run_chunks` | per run and chunk | the pages the chunk wrote: the run's log |
| `stage_pipeline_changes` | per page that differs from what is live, and generation span | what the Stage changes for that page against the live record (`docs/dev/search-engine-feed.md`): kind, URL, fingerprint, title, summary, date |
| `stage_pipeline_gens` | per Stage of the two newest generations | its generation and the live record's head its changes are against |

A pipeline Stage writes no `stage_run_pages` (the generator's per-run page
changes, which its continuation folds): nothing reads them for a pipeline
run. The pages it rendered to the files the record held are counted on the
run (`deploy_runs.build_plan.same`).

Beside them, in the store, and never read by a shard:

| Object | Holds | Lives |
|---|---|---|
| `record/<run>/<segment>.jsonl` | the record's row of every page of one segment (`record-segments.ts`): face digest, link digest, built, clock, its page sets (few pages have any), the hash of its own file, the digests of its files, of their paths and of its read keys, the key group it names, the run and chunk it was last rendered in (where what a consumer kept of it lies), and the run and chunk of the content object that holds its own rows as last read; a line per page (`<page id>`, a tab, JSON), by page id. The record's facts name, per segment, the run whose object holds it (`facts.segments.record`), and how many built pages name each key group (`facts.groupPages`, the route's estimate). A Stage reads every named segment before it plans (outside the plan's transaction: the run holds the staging publication) and writes again only the segments with a row it changed or dropped; `storedKb.record` is what it wrote. The plan's readers of a key group, the clock pages and the page sets are answered from these rows | while the record names it; a rewritten segment's old object goes on the purge list. `stage_pipeline.rebuild` keeps them named: the next Stage reads them to collect what their rows name, and rewrites every segment |
| `entries/<run>/<segment>.jsonl` | the entries of one segment's built pages for the site files (`PageEntries`) and their files' paths, a line per page (`<page id>`, a tab, JSON), by page id. The record's facts name, per segment, the run whose object holds it (`facts.segments.entries`). A Stage reads the segments it renders or removes pages of (and a sampled page's, for the sample check), and writes again only the first: their kept pages' lines as they were and a line per page it rendered | while the record names it; a rewritten segment's old object goes on the purge list |
| `entries/<run>/summary.json` | `SiteSummary` (`build-record/segments.ts`): every segment's summary (below) and the build's shared assets (the page scripts and the delivered media and fonts, by path). Every Stage writes it (`facts.segments.summary`) | while the record names it |
| `faces/<run>/<segment>.json` | what page sets read of the pages of one segment (the first two hex digits of a page id, the sitemap's buckets: 256 segments) when the run's Stage was built: the next plan's "before" for a page whose face changed. The record's facts name, per segment, the run whose object holds it (`facts.segments.faces`). A Stage reads only the segments of pages whose face changed, and writes only the segments where a face moved or a page came or went; `storedKb.faces` is what it wrote | while the record names it; a rewritten segment's old object goes on the purge list, and so does every named one when the record is dropped |
| `content/<run>/<chunk>.json` | a content object (section 6) | while a page row names it |
| `packs/<run>/<chunk>.<owner>.<check>` | what a consumer's host part keeps of a chunk (section 10) | while a page row names the chunk |

**Deleting from the store survives a crash.** The store is not part of a
transaction. So the keys a Stage leaves without a row naming them (kept
indexes, content objects, consumers' objects, the faces of the Stage before)
are written to the target's `purge` list in the transaction that commits the
Stage, deleted afterwards, and taken off the list once they are gone. A
deletion that was cut short is finished by the next Stage before it plans.
What a run that never committed wrote is deleted by its prefixes when the
next Stage discards it.

**What is stored of a page's read keys.** All of them but two kinds whose
readers the site's own data names:

- its own `page:` key, whose only reader is the page itself;
- the keys of the content instances it holds by structure: the instances
  placed on it and the ones those list in their stored values, at any depth
  (`heldInstancesOf`; the shard names them in the pack as `reads.held`, not
  as keys). When such an instance changes, the planner
  finds the page by walking up `content_instance_refs` (who lists it) to the
  placements in `page_modules` (`structuralReaders`). A page that no longer
  holds the instance lost a placement or had a parent's values changed, and
  either is a changed key that reaches the page by itself. On the
  measurement's fixture this takes a page's stored keys from 37 to fewer
  than one.

An instance a page reaches another way (a module field's default, a shared
list's entry, the layout's chrome) keeps its key. The keys many pages share
(the chrome's modules, the menu's link targets) are a group, stored once and
named by each page's row; the groups are chosen by the build record's own
`planKeyRows`. A page that reads the same keys again (its `keys_digest`)
writes no key row and reads none.

**Generations.** A Postgres row is valid from `gen_from` until `gen_to`
(null: still valid). The record a reader sees is the rows valid at the
target's committed generation and the segment objects its state row names.
A Stage writes generation `gen + 1`: a page whose read keys it rewrites gets
new key rows and its old ones are closed; its page row goes into the
segments it writes under its own run at the end; a page it keeps is not
touched. Commit is one update of the state row, in the transaction that
records the Stage. A run that fails leaves rows and objects no reader sees;
the next Stage removes the rows, by the failed run's log, and the objects,
by the run's prefix, before it writes. So a failed Stage never costs a
build of every page, and nothing is copied.

**Why the page rows are in the store.** In Postgres a Stage that renders
every page closed, wrote and later deleted a row per page, with its index
entries, WAL and the autovacuum after it, on the smallest install's
0.06 vCPU: at 50,000 pages 150,000 row changes, about 380,000 index entries
and most of 110 MB of WAL a Stage, the update's statement groups 136 s of
its 159 s of chunks in the cloud model (stage-time run 50282138596). Every
Stage read every row back to plan anyway. A segment object is written
whole by the one process that reads it.

Rows a commit supersedes (`gen_to` at or below the committed generation) are
collected after it, by the committed run's log, a few chunks per transaction,
off the Stage's path; a Stage that finds some left (the collection was cut
short) collects them before it writes. The kept objects no row names any
more go with them. The collection runs after the commit's transaction has
released the staging publication, beside the next Stage, so it removes
nothing a Stage reads: the key groups no page row of the new generation
names (`retireGroups`) go in the commit's own transaction. Taken after it,
a group the next Stage had planned with (it takes a stored group whose keys
its pages read, without storing it again) would go from under its rows
(`pipeline-record-groups.integration.test.ts`).

**A record whose page rows cannot be read** (a segment the state names is
gone or is no segment) builds every page without them, which leaves the
Stage without the old rows' account of what left the site. The pages that
Postgres's key and finding rows still name come from Postgres instead
(`pagesWithRows`), and those that left are closed as gone: a deleted page's
finding stops standing in the link check Publish live refuses on. The
unread segments go on the purge list, and so does what the runs the record
named kept (their packs and content objects): this Stage keeps none of it.

**What a Stage changes against live** (the set Publish live ships with it)
is kept by generation too (`staged-changes.ts`, migration 1242). The
generator's Stage writes the whole set per run, one row per page that
differs from live, which on a site that was never published is every page
at every Stage. A pipeline Stage writes a row only for a page whose change
is another one than the Stage before recorded. Which pages can have another
change: the ones it rendered or dropped, and the ones live shows that the
build does not hold (their `removed` follows live). A kept page cannot,
even when live moved in between: its face carries what live holds of it, so
a Publish live or a rollback that changed that renders it again. The Stage
names those pages (`touched`) and reports their changes; a Stage that
rendered every page names none, reports every page's change, and every
page's is compared. The invariant, held by
`pipeline-staged-changes.integration.test.ts` and the Stage tests: a Stage's
run reads back exactly the set a build of every page reports. The two newest Stages keep their sets
(the Stage before the newest may still be going live), and so does a Stage
a running Publish live ships.

**The plan** is the build record's planner (`build-record/plan.ts`,
`docs/dev/build-record.md`): the same faces, changed keys, page sets and
clock pages decide which pages a change reaches. The pipeline changes where
the record is kept, not what reaches what. A Stage builds every page when the
record's run is not the build staging serves (the generator built in between,
or a Stage was rolled back).

**The link check** is read from the findings: the references consumer's
findings that stand for every built page, rendered now or kept, are the run's
`deploy_runs.reference_check` (what the quality audit reports and Publish
live refuses), one issue per problem and target with the pages that show it.
No walk over stored values runs before the build. A target whose link face
moves (its path, its status) re-renders the pages that link to it, by their
`target:` read keys, so a kept page's findings are never stale.

**The sample check** (#1881) is the generator's: a few kept pages at random
and one of every template and page type are built again, in the run's first
chunks, and must come out as the record says (the same files by their
digest, the same entries as its segment's object holds). A difference stops the
run before a file is kept; `deploy.trigger` files the bug and builds every
page in the same Stage. The sampled pages' reads go with the mismatch, so a
change that landed while the Stage built is told apart from a planner miss.

**A build that starts from the served one.** A Stage that keeps most pages
does not take their files over one by one. It asks the output to start from
the build staging serves (`BuildOutput.startFrom(baseRun)`): every file of
that build is part of the new one until it is written or removed. The
coordinator then hands over the files of the pages it rendered, each path
once, and names what is gone (`remove`): the files of pages that left the
build, a file a page rendered again no longer has (from the paths its
segment's entries object holds, once every page is written, so a path
another page took over stays), a site-level file the base had and this
build has not (the record's facts hold every site-level file's hash; one
whose bytes the base holds is not written again), a page script no page
names any more (the summary names the build's shared assets). Media and fonts are not
the output's files: a publisher delivers what the asset references name;
in a local build directory the assembly drops the links that are gone. A
publisher's upload carries the served build's file list over. Where an
output cannot start from the base, and in a Stage that renders most pages,
every kept file is taken over by a `keep`, as before.

**The site files by segment.** A Stage that starts from the served build
does not read every page's entries to write the site files. The assembly
(`pipeline/site-assembly.ts`) folds the segments the Stage renders or
removes pages of, every built page of each, into a summary per segment
(`SegmentFold`), and takes every other segment's summary from the served
build's. A summary holds what the site files need of a segment without its
pages: how many pages, files and sitemap entries it has, the latest
`<lastmod>` of those and whether one lists an image, the pages without a
state (noindex, the 404 page: live may show one, and then it is removed),
how many pages are a change against live, what its pages add to the CSP (a
scanner's partial: the sets, the smallest 50 blockers with their page count
and first 5 pages, the smallest 50 origin-bound bodies), the media, share
images and scripts its pages reference, the Stage's reports about its pages
(by path), and the head of its feed candidates. Each part merges in any
order and gives what taking every page at once gives, so the files are a
build's of every page:

- **Sitemap.** The parts are the sitemap index's buckets: one part up to
  2,000 URLs, then 16 (a page id's first hex digit), then 256 (its first
  two: a segment). A part with a segment that changed is written from the
  entries of every segment in it, so at 16 parts the Stage also reads the
  other 15 segments of that part, and below 2,000 URLs all of them. A part
  without one is the served build's (its hash from the record's facts); the
  index lists every part with the latest `<lastmod>` of its segments. A
  Stage that moves the site across 2,000 or 32,000 URLs reads every segment
  once and writes every part.
- **Feed.** The feed holds the 100 pages whose version went live last, by
  `feedEntryOrder`, so ranking needs every page. Each segment keeps the head
  of its candidates (`build-record/segment-feed.ts`): those in the feed, the
  ones whose entry can still move (never published and changed after their
  Stage began: their publication date follows the run's start), and the
  first other one, the sentinel; every candidate left out ranks below the
  sentinel then and at every later Stage. The order a head is kept in puts
  a change that goes live with the Stage that ships it above every page that
  went live already, which the feed's own order agrees with for every page
  a later Stage does not render. A Stage ranks the full lists of the
  segments it folded with the heads of the others; a segment whose sentinel
  makes the feed while it has more is read and folded too, and the ranking
  runs again. A Stage that folds every segment checks that the feed by
  segment is the feed of every page (`ContentStates.finish`) and stops
  loudly if not.
- **Changes against live.** A Stage by segment reports the changes of the
  pages it folded and of the pages live shows that the build does not hold
  (their change is `removed`), and names those as the pages whose change
  it compares (`touched`: the pages it rendered or dropped and the pages
  live shows outside the build). A kept page's change cannot move: it
  shows what it showed, and its face carries what live holds of it, so a
  Publish live or a rollback that changed that renders the page again. A
  sampled page of a segment taken by its summary is a kept page: it is
  built only for the sample check, folds nothing, and is not named, or
  its recorded change would be closed with nothing in its place
  (`pipeline-stage.integration.test.ts`, "a Stage that samples kept pages").
- **Routing manifest.** `routing-manifest.json` is the served build's,
  read through the output (`BuildOutput.readBase`: the disk output reads
  the base's directory, an upload the served staging slot), with the
  routing entries of the folded segments' pages put in anew and sorted by
  slug, path and page id: one read and one write of the whole file per
  Stage, no change of its format. Its page count must be the build's.
  The output-path checks (a page that others need as a folder, a page
  where an overview's follow-up pages go) and `_content-types.json` (a
  page file without `.html` in the no-extension style) are worked out from
  it, so they cover every page. `llms.txt` is never written on the
  pipeline: only a plugin switches it on.
- **CSP, media, scripts and reports** are merged from every segment's
  summary: the partials into one scanner, the sets united, the reports by
  path.

A build without a record, one that renders most pages, and one whose
output did not start from the served build fold every segment and write
every summary; the files are the same either way. The Stage tests
(`pipeline-stage.integration.test.ts`) compare both ways with a build of
every page.

**The disk output takes an older directory over.** Making the new directory
a copy of the served one, every file a hard link (`cp -al`), is one pass,
but it makes a directory and a link per page: 0.94 s at 7,240 pages, about
6.5 s at 50,000, for a Stage that changes one page. And a self-hosted
target keeps five build directories, so each Stage also deleted the oldest
tree. So the disk output does neither where it can. Every build writes
beside its directory what it changed against its base
(`builds/<runId>.base.json`: the base's run and the paths written, removed
or, for media and fonts, linked and dropped; a build that wrote or kept
every file says the paths are not known). A build that starts from the
served one follows these records back from the served build to the newest
older directory that is still there, renames it into its own (one
operation) and repairs only the paths recorded in between: each is linked
from the served build's directory, or removed when the served build has no
such file. After that the directory is the served build's tree, and the
Stage's own writes and removals go on as above. No directory is added, so
the pruning deletes none; two directories take turns. The build whose
directory was taken is gone, as it would be once pruned: staging serves the
base, and an older build's audit is superseded once staging serves a newer
one. Where no such directory exists (the base wrote every file, or a Stage
that took a directory over failed and lost it) the tree is copied as links,
once. A directory removed with its last file goes too, so a tree that is
taken over again and again collects no empty directories. Where a page
became a folder of pages or a folder became a page (URLs without an
extension), what the base has in the way of a written file goes with the
write, and the repair removes every recorded path before it links any.
Neither way writes into a file the base holds.

**The build's file list.** The assembly knows every file of a local build
directory (the pages' files, the scripts, the site-level files, the media
and fonts linked into it) and returns the list (`AssembledSite.files`).
`deploy.trigger` hands it to the publisher (`publishStaging({ files })`),
and the self-hosted publisher writes the manifest staging is served by from
it instead of walking a directory per page. The Stage tests compare the
manifest with a walk of the directory after every Stage.

**Derived state** (CLAUDE.md §2): rebuilt from source by a build of every
page (`stage_pipeline.rebuild` empties the record; "Build everything again"
does it for one Stage); maintained == rebuilt is
`pipeline-stage.integration.test.ts`, which compares the record after a
series of incremental Stages with the one a build of every page writes; no
backfill: without a record the first Stage builds every page.

**Not yet:** what a Stage of one page still does for every page of the
site. Seconds are at 50,000 pages on the smallest install's caps (section
14).

- The site read, the plan and the bundle: every page's row is read from
  Postgres (1.2 to 1.4 s), every face is digested and every row of the
  record is read to compare them (1.2 to 1.6 s), and the bundle is encoded
  and written again (0.2 to 0.7 s). The way out is the one content reuse
  took: keep each page's site row with the record and read only the pages
  the journal names. Parked (decision 2026-12-17: a Stage of one page at
  50,000 pages is about 7 s without it, under the 10 s target). Why it is
  more than a change of the read: the coordinator holds the whole site in
  memory, and about fifteen of its parts use that: the site read, the site
  context (`siteContextOf`: list data, link index, targets), the faces and
  the planner's view (`facesOf`, `planNowOf`), the record's rows
  (`loadRecordedPages`), the bundle (`encodeBundle`), the chunk plan and
  the kept pages, the sample's strata, the page files a pack may not take
  (`pack-check.ts`), the record's loops over every face, the assembly's
  page set and the pages live shows outside the build. Four steps, each
  green and measured on its own; the estimates are for a Stage of one page
  at 50,000 pages on the smallest install:
  - **A1, the site rows kept by segment.** Each page's row (what
    `PageFaceRow` and `PageRow` hold, with its face digests) kept as
    `rows/<run>/<segment>.json`, named by the record as the entries are.
    A Stage drains the journal first, reads from Postgres only the pages
    `stage_changed_keys` names (`page:<id>`: the page's row, its SEO row,
    its terms) and the live states recorded after the record's live head,
    and rereads every page where a change reaches them wholesale (the site
    language, by the site key). Safety net as for content reuse: a sample
    of kept rows read from Postgres and compared on every Stage, a
    difference files the bug and reads every page; the rebuild op empties
    the record; a maintained == rebuilt test. On its own it still reads
    every segment's rows from the store (about 25 MB at 50,000 pages). Saves
    the Postgres scans of the site read: about 0.8 to 1.0 s, and most of a
    one-page Stage's Postgres CPU.
  - **A2, the bundle by segment.** The `targets` and `pages` segments of
    section 5 split by page-id segment, content-addressed; a Stage names
    the kept objects of segments without a changed row and encodes and
    writes only the others. A format change of section 5 (announce it; the
    render job reads 256 references per segment kind). About 0.2 s.
  - **A3, the plan by generation.** Faces digested and compared only for
    the pages whose row changed; record rows read for those and for the
    readers of changed keys (`recordReader` is indexed already). About 1.0
    to 1.4 s.
  - **A4, the coordinator without the whole site.** The parts that use
    every page take it from summaries instead (the sample's strata per
    segment, the page files from the routing manifest, counts), and the
    rows of unchanged segments are no longer read. About 0.3 to 0.6 s, and
    the coordinator's memory no longer grows with the site in a small
    Stage.
- The files that list every page in one file: the routing manifest is
  read from the served build and written whole (one read and one write of
  it per Stage, decision 2026-12-16), the summary of every segment is
  written whole (`storedKb.entries` counts it with the segments a Stage
  wrote), and the media of every segment's summary are resolved again for
  the CDN manifest and the asset references, which list every asset. The
  entries are kept by segment since step 4 (a Stage of one page reads and
  writes its segment and the summary).
- The shard of a small Stage is a process start: 1.6 s for six pages, 0.8
  of it loading its modules. A shard loads about 500 modules, the plugin host, the AI SDK, the search
  model loader and the Query API's adapter with its driver module among
  them. It holds no address to open a connection with (section 13). The
  plugin host's render helpers themselves pull in 370 of these modules, so
  slimming a shard is an untangling inside the plugin host and the Query
  API's entry, not a second entry point.
- `deploy.trigger`'s start writes the render fingerprint with an entry per
  published page into the run row (0.9 to 1.1 s at 50,000 pages, #553:
  `page:<id>`, the digest of its template, in
  `ops/quality/render-fingerprint.ts`). Publish live's gate compares it
  with main page by page (a page published, deleted or given another
  template is named). Keeping the page part per segment would make it one
  read of the changed segments, but the gate then needs the page detail of
  a changed segment from somewhere else (the Stage's record); a design of
  its own, about 0.9 s. Parked.
- The quality audit lists every page of the committed record when it
  starts (0.9 s after the run at 50,000 pages, `storedFactsOf` in
  `ops/quality/lifecycle.ts`, pages of 2,000): its findings checks judge
  every page on every Stage (#727). An audit of what a Stage changed, with
  the other pages' findings kept, is the audit's own design; about 0.9 s.
  Parked.
- The chrome splice: a change every page shows (the header menu) and the
  first Stage after an update render every page again, from kept content.
  At 50,000 pages with three shards that is 102 s.
- The coordinator holds about 20 KB a page in memory: 1.3 GB at its peak
  in a cold Stage of 50,000 pages, in an admin started for it (0.3 GB
  before the Stage).

**Not yet: the quality facts taken again for every page a Stage renders.**
The `quality:facts` consumer (#2012) parses every rendered page. After the
facts steps were made to share one parse for all four readers (the page
weight and the JSON-LD included), it costs about 1.1× compose in the shard
(paired run 49912825524 against 1.8× in 49908815092). A Stage that renders
every page from kept content (the header menu, the first Stage after an
update) pays it for every page: at 50,000 pages with three shards the
header menu projects to about 149 s (the 2-minute target) and about 115 s
with five. Of the shared parse, the htmlparser2 tokenizer is two thirds
(0.28 of 0.41 ms a page on a laptop); the readers are 0.13 ms. So taking
the chrome's facts once per part hash within a run saves little while its
bytes are still tokenized (about 13 % with them skipped: the chrome is a
third of the body). What would make a header-menu Stage's facts nearly
free is taking a page's own facts across runs, by stretch:

- **Stretches.** The render marks the page's body and each layout
  placement (`markParts`, `page-parts.ts`, as the content feed's build
  does); the marks are removed before the file is written, so the bytes do
  not change. A page is a sequence of frame stretches (head, the layout's
  own markup) and part stretches (each layout placement, the body).
- **Skipping a stretch exactly.** The parse writes the frame and skips a
  part's bytes only where skipping cannot change what any reader reads:
  the stretch is balanced (the open-element stack is the same at both ends
  and never goes below its start), no text runs across either edge (the
  stretch starts with `<` and ends with `>` after a `>`), the page has no
  page-data region (readers look regions up by offset), and no reader's cap
  is reached by what it would add (links, nodes, JSON-LD blocks and
  characters). Otherwise the whole page is parsed as now.
- **Readers in parts.** Each reader gets three calls: its context at a
  point (the open elements' scope: module, list entry, region, `svg`,
  `template`, `body`), a reader started in that context for a stretch, and
  a splice of a stretch's contribution into the page's reader. The
  analysis runs per module root within a stretch; the page's aggregates
  (rendered classes, the chrome's classes, the listing groups' URLs, which
  resolve against the page's address, list renders, link dedupe, JSON-LD
  problems, the module script) are taken when the stretches are put
  together. A property test holds the facts put together from stretches to
  the facts of the whole page, on the stage-time fixture and on adversarial
  pages (unbalanced chrome, text at an edge, caps, regions).
- **Across runs.** A page's own stretches (everything but the layout
  placements) keyed by their bytes, their context and the digests of the
  module templates in them, kept beside the chunk's facts. A shard reads
  the kept facts of the chunks its pages were last rendered in (the record
  names them) and reuses only the same page's own stretches, never another
  page's, so a shard still spoils at most its own chunk. The new chrome is
  parsed once per shard and spliced into each page.
- **Cost and gain.** About 2 to 3 days with the property test. A
  header-menu Stage's facts fall to about 0.2× compose (about 110 s at
  50,000 pages with three shards); the update scenario, whose article
  bytes change, gains only the chrome. Deferred (decision 2026-12-16) until
  after the site read by generation and a measurement on the real cloud
  with five shards.

## 13. Parity and tests

- **Byte-for-byte parity:** `pipeline-parity.integration.test.ts` builds the
  same site with the generator and with the pipeline (one shard in process,
  two as child processes without a database variable) and compares every
  file and the build's report.
- **Stages against the oracle:** `pipeline-stage.integration.test.ts` runs
  real Stages through `deploy.trigger` on the pipeline and compares each with
  the generator's build of every page from the same state: the first Stage, a
  Stage without a change, one page's content, a title, the shared menu, a
  link to an unpublished page, a new and a deleted page, a build that fails,
  content nested in a placed section, the rebuild, a planted sample mismatch.
  Content reuse in the same file: a Stage that renders every page reads no
  content and equals the oracle; a page whose own rows changed is read and
  the others are not; the same Stage with reuse switched off builds the same
  files; a kept content object that differs from Postgres stops the Stage,
  files the bug and reads everything; every kept content object is named by
  a row and none is left over.
- **No database in a shard:** the shard CLI refuses to start with a database
  URL in its environment (`shard-cli.test.ts`); the passes' one transaction
  handle in a shard throws on use; the child launcher strips every database
  and secret variable; `shard-imports.test.ts` follows every module the
  shard's entry loads and fails on a database driver other than the Query
  API adapter's, or on a second module that loads one.
- **Consumers:** `consumers.test.ts` (the registry, attachments);
  `pipeline-consumers.integration.test.ts` runs real Stages with a consumer
  from outside the generator and its host part: the per-page value and the
  attachment reach the host with the record's hash of each file, what the
  host keeps is found through the page rows and deleted with them, a kept
  page is not handed over again, and a shard that does not know the consumer
  refuses the run.
- **A build that starts from the served one:** `build-output-base.test.ts`
  (the disk output: the base stays intact, a copy while no older directory
  can be repaired, then a takeover; a chain through a build whose directory
  is gone; links the build made itself; a build of every page and an
  unreadable record end the chain; a page that became a folder and back).
  In `pipeline-stage.integration.test.ts`
  consecutive small Stages (an edit, a new page, its deletion) each take a
  directory over and equal a build of every page.
- **Untrusted output:** `pack-check.test.ts` (every file a pack may and may
  not write), `entries-check.test.ts` (a sitemap entry read back, and every
  entry a page may and may not give the site files), `transports.test.ts`
  (create-only writes), `shard-output.test.ts` (size before bytes, age), and
  `pipeline-untrusted-output.integration.test.ts`: real Stages whose shard
  output is changed between the shard's write and the coordinator's read
  (another chunk's page, `_redirects`, `robots.txt` and
  `_content-types.json` on a Stage from the served build, a page script
  under another's name, a pack too large to read, an object older than the
  run, sitemap entries that close the part or name another page, a state of
  another URL, a CSP source the page does not load), each refused with the
  record and the served build as they were; and a page that loads from a
  new origin, whose facts the admin's own scan confirms.
- **Site files by segment:** `segment-feed.test.ts` (the feed ranked by
  segment equals the feed of every page, Stage after Stage, on random
  sites), `security-headers-pass.test.ts` (CSP partials merged in any order
  give the facts of every page), and the Stage tests, whose Stages of few
  pages fold only their segments and equal a build of every page; they also
  check that the entries objects in the store are exactly the ones the
  record names, and that a Stage wrote only the segments of the pages it
  rendered.
- **Formats:** `formats.test.ts`, `bundle.test.ts`, `store.test.ts`.

### The staging slots after a Stage (epic #1872)

On gcp and gcp-firebase a Stage fills the staging slot staging does not
serve (`_slots/a` or `_slots/b`, [gateway-hardening.md](./gateway-hardening.md)).
A Stage of the pipeline starts from the build staging serves and carries
every file it did not write over into its slot: a file the slot holds
already costs nothing, one it lacks is copied server-side, at Cloud
Storage's pace of 1,000 writes a second per bucket (`provider-writes.ts`).
The slot used to stay one Stage behind, so a one-page Stage right after a
Stage that rebuilt every page copied all 50,000 files: 54.6 s on the
0.12.38-rc.1 cloud test (`publish.base-files`), and 50 s however cheap each
copy, by the pace alone.

So a Stage levels the other slot once it is recorded (`GcsSlotSync.level`,
deploy-trigger.ts `levelIdleSlot`): `deploy.finish_trigger` takes that
slot's lease in the transaction that records the run, the tail copies
exactly the files whose hash differs, deletes what the build lacks and
writes the served manifest there (the same run: a twin), then gives the
lease up. It renews that lease through the copies and the deletes, and
renews it once more right before the manifest, and only while it still
holds it unexpired (`deploy.renew_staging_slot`: a lease that lapsed is
never taken back, since another run may have filled the slot meanwhile).
A renewal that fails stops it there: nothing more is deleted and no
manifest is written. The next Stage finds its slot
identical but for its own changes.

| | Before | Levelled (now) |
|---|---|---|
| One-page Stage after one that rebuilt 50,000 pages | 50,000 copies on its path, >= 50 s | none |
| A Stage's own tail | none | the copies of what it changed: a handful for one page; 50,000 copies, 50.0 s at the pace (measured against the pacing code with a test clock, `staging-slot-base.test.ts`), after a Stage that changed every page |
| Who waits for the tail | | a carried Stage: nobody, its carrier's request keeps the CPU after the order's outcome is recorded (`deploy/slot-tail.ts`); the Live Edit chat's Stage (`stage_changes`, `deploy_staging`): the AI gets the result at once and works on beside the tail, and the turn waits for whatever of it still runs before it ends (`chat-runner/turn-held-work.ts`; not after its `done`: the editor reads a turn's stream until it closes, and a stream held open past `done` would overlap the operator's next message); a Stage in its caller's request: that request, before it answers (a few copies after a small Stage) |
| A Stage that starts while the tail runs | | waits for the slot's lease, its status saying "the previous Stage is still bringing the other staging slot up to date" (`deploy.note_stage_wait`, `deploy.stage_status` `waitingFor`); its time counts from its own start |
| A tail cut off (its request ended) | | the slot keeps no manifest (the sync deletes it first), so the next Stage reads it as not levelled and copies what it needs, as before |

Readers, the manifest format and the grants do not change: the staging
gateway, the quality audit (`staged-origin.ts`), Publish live and the next
Stage read a levelled slot like any other.

**The later root fix: content-addressed slots.** Files stored once as
`_blobs/<sha256>` (create-only), the two slots only manifests (path → type,
hash). Carrying over is then no write at all, and a Stage that changed every
page pays its 50,000 writes once instead of twice (its build and its
levelling). It needs a strong key on gcp (its slot hash is CRC32C, 32 bits:
collisions are near certain at 50,000 files), manifest version 2, every
reader above changed (the gateway maps a manifest entry to its blob key,
validated as `_blobs/<64 hex>`), and garbage collection of blobs no
manifest names, off any Stage's path in bounded batches (they are writes
under the same pace). **Rollout constraint:** the readers ship one release
before the writers. During an update the admin and the gateways roll
seconds apart, and a gateway that reads only version 1 would answer every
staged file of a version 2 manifest with a 404 until it rolled.

## 14. Measurements

All on GitHub's standard runners with the smallest install's caps: Postgres
at 0.2 vCPU and 614 MB, the admin at 1 vCPU and 2 GiB, each shard in a
container of its own at 1 vCPU and 2 GiB without a network, no plugin
active, the stage-time fixture (`--history searchviu --header-menu
--article-kb 14`: pages of about 66 KB). The Stages go through
`deploy.trigger`. Runners of one label differ by a third in CPU, so only
two Stages of one job compare: `stage-time.yml` with `paired` runs the
generator's pass and then the pipeline's on one runner and one database.

**Paired, 7,240 pages, 3 shards** (run 49302676481, AMD EPYC 9V74, the head
with content reuse):

| Stage | generator | pipeline | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|---|
| cold | 131.8 s | 30.2 s | 17.2 → 5.4 | 62.1 → 11.6 | 36.0 |
| update (a module every page shows) | 97.6 s | 22.1 s | 11.9 → 1.9 | 54.1 → 8.3 | 38.8 |
| header menu | 95.0 s | 21.3 s | 11.3 → 1.8 | 52.7 → 7.7 | 37.7 |
| one page | 7.4 s | 7.5 s | 1.0 → 0.7 | 3.7 → 2.8 | 2.6 |

In the update and header-menu Stages every page was rendered from kept
content. Shard peak RSS 552 to 582 MB.

**Paired, 50,000 pages, 3 shards** (run 49310150766, Intel Xeon 6975P-C,
head 1741d9f6a: with content reuse, before the directory takeover and the
publisher's file list):

| Stage | generator | pipeline | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|---|
| cold | 879.1 s | 176.4 s | 111.0 → 32.6 | 479.7 → 56.0 | 161.4 |
| update | 632.0 s | 103.2 s | 73.4 → 5.6 | 378.0 → 37.3 | 195.8 |
| header menu | 648.8 s | 101.8 s | 74.7 → 5.3 | 385.7 → 37.7 | 192.9 |
| one page | 29.0 s | 20.9 s | 3.4 → 1.1 | 14.8 → 10.8 | 0.4 |

What bounded them. Cold: the content read in Postgres (32.6 s of CPU at a
fifth of a core is 163 s; the chunk loop waited 154.7 s of its 155.9 s for
content). Update and header menu: the shards (compose 128 s, the CSP scan
25 s, of 193 s of CPU over three shards) and the admin's intake of their
files (30 s); they read no content. The one-page Stage, in seconds: the
copy of the served tree 4.6 and the kept entries 1.0, the deletion of the
oldest build directory 3.1 (the generator's four builds were in the same
directory, so this Stage was the first to delete one), the publisher's walk
1.6, the plan 1.6, its shard 1.6, the mirror into `current/` 1.5, the site
read 1.4, `deploy.trigger`'s start 1.1, the bundle 0.7, after the run 1.3.
The copy, the deletion and the walk are what the directory takeover and the
file list remove (the next table). Shard peak RSS 726 to 820 MB (268 MB in
the one-page Stage); the generator's child peaked at 1,020 to 1,863 MB.

**After the directory takeover and the file list, 50,000 pages, 5 shards**
(run 49328099529, pipeline only, Intel Xeon 6975P-C, head 278d0530b; the
runner has four cores, so five shards, the admin and Postgres share them):

| Stage | wall | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|
| cold | 180.8 s | 34.0 | 56.4 | 257.1 |
| update | 92.1 s | 5.4 | 34.4 | 220.6 |
| header menu | 88.7 s | 4.9 | 34.3 | 217.0 |
| one page, the first (it copied the served tree) | 16.4 s | 1.0 | 8.5 | 0.5 |
| one page, the second (it took a directory over) | 13.1 s | 0.9 | 7.0 | 0.4 |
| one page, the third (the same) | 13.0 s | 0.9 | 7.0 | 0.4 |

Five shards on four cores cost more CPU for the same pages (217 s against
193 s with three) and gain about 7 s; the publisher's walk that is gone
was another 6 s of the earlier run. The cold Stage waits for Postgres
either way.

The one-page Stage, in seconds, first against second: take the served
build over 5.07 (a copy) against 0.02 (a takeover), the kept entries 0.5
against 1.0, the mirror into `current/` 2.4 against 4.6, its shard 1.7
against 1.6 (0.8 of it the process loading its modules, 0.2 its bundle,
0.1 its context), the plan 1.6 against 1.2, the site read 1.3 against 1.2,
`deploy.trigger`'s start 0.9, after the run 1.0, publish 0.1. Without the
mirror, which only a development checkout runs, the second and the third
took 8.5 and 8.3 s. The mirror relinks only changed files after a takeover
as after a copy (checked on a small tree); it and the entries step were
slower in the later Stages because the admin of this measurement also runs
the audit, whose heap (1.1 GB) was still there when they began.

What these Stages keep for the next one: the entries object 76.5 MB (1.6 KB
a page) and the faces 10.4 MB. The coordinator's process, started for the
cold Stage, held 305 MB before it and 1,330 MB at its peak.

**Entries by segment, paired, 7,240 pages, 3 shards** (run 49946542092,
AMD EPYC 9V74, head 38f2470ae: the entries kept by segment, the site
files from segment summaries, every entry held to the plan; trusted
shards):

| Stage | generator | pipeline | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|---|
| cold | 128.1 s | 30.5 s | 17.4 → 5.0 | 62.2 → 11.9 | 50.1 |
| update | 97.4 s | 25.8 s | 12.2 → 1.6 | 50.2 → 7.6 | 51.4 |
| header menu | 90.1 s | 26.2 s | 11.9 → 1.1 | 49.7 → 7.0 | 51.8 |
| one page, three in a row | 6.7, 6.5, 8.4 s | 6.0, 4.5, 3.7 s | about 1.0 → 0.4 | 3.5 → 2.2, 1.1, 1.0 | 0.5 |

What a Stage writes for the next one: a Stage of one page 256 to 263 KB
(its segment and the summary of every segment, about 210 KB at this size),
against 11 MB before; a Stage that renders every page 11.5 MB. Reading the
entries took 3 to 10 ms and writing them 2 to 8 ms, the site files without
the mirror 40 to 90 ms (the routing manifest patched, 20 to 63 ms). What is
left of a Stage of one page here: its shard (1.7 to 2.2 s, a boot of about
1 s), the audit's page list after the run (0.46 to 0.96 s), the site read
(0.21 to 0.30 s), the plan (0.19 to 0.24 s: faces 62 to 71 ms, record rows
16 to 102 ms), the mirror into `current/` (0.27 to 0.31 s, a development
checkout only). The first of the three copied the served tree (1.06 s).

**The same with untrusted shards, as a cloud render job runs**
(paired, 7,240 pages, 3 shards, run 49949404361, AMD EPYC 9V45, head
38f2470ae: no clean verdict a shard reports is stored, and the Stages
start with none; a CSP source new to the run is taken from the admin's
own scan):

| Stage | generator | pipeline | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|---|
| cold | 93.8 s | 29.4 s | 12.3 → 4.8 | 49.1 → 11.0 | 58.0 |
| update | 67.0 s | 25.9 s | 8.8 → 1.0 | 40.0 → 6.4 | 56.3 |
| header menu | 67.8 s | 25.4 s | 8.6 → 1.1 | 40.5 → 6.1 | 53.4 |
| one page, three in a row | 4.9, 6.4, 6.8 s | 4.2, 2.8, 2.6 s | about 0.8 → 0.3 | about 3.1 → 1.5, 0.8, 0.7 | 0.5 |

What untrusted shards cost is the verdict store: the shards' compose took
29 to 32 s of CPU against about 18 s with their verdicts stored, so every
Stage that renders every page checks every value again. The admin's scans
of new CSP sources do not show: the fixture brings few sources, and the
intake took no longer than with trusted shards.

**Untrusted shards, paired, 50,000 pages, 3 shards** (run 49949408474,
Intel Xeon Platinum 8573C, about a fifth slower than the runner of the
50,000-page runs above; head 38f2470ae):

| Stage | generator | pipeline | Postgres CPU s | admin CPU s | shard CPU s |
|---|---|---|---|---|---|
| cold | 1051.8 s | 259.5 s | 130.7 → 43.9 | 547.4 → 70.4 | 456.6 |
| update | 739.6 s | 206.4 s | 86.0 → 7.7 | 426.8 → 43.5 | 466.4 |
| header menu | 747.6 s | 196.7 s | 84.8 → 7.2 | 431.5 → 40.0 | 465.4 |
| one page, three in a row | 42.1, 34.4, 57.6 s | 26.1, 10.0, 10.6 s | about 4.0 → 1.0 | about 15.6 → 9.1, 4.5, 5.2 | 0.6 to 0.7 |

Against the targets of epic #1872 at 50,000 pages, core only: cold
259.5 s holds 5 minutes; update and header menu, 206 and 197 s, hold the
hard limit of 5 minutes and miss the 2 and 3 minutes; a Stage of one page
10.0 and 10.6 s, 8.2 and 8.3 s without the mirror into `current/` that only
a development checkout runs. The first Stage of one page after a build of
every page copied the served tree once (8.2 s) and pruned old build
directories (5.8 s): 26.1 s. Update and header menu are bound by the
shards: compose 267 s of CPU (the value checks again on every Stage: an
untrusted shard's verdicts are not stored), the quality facts 129 s and
the CSP scan 27 s, over three shards; the admin's intake took 35 to 38 s.
Cold is bound by the content read in Postgres (the stream 221 s of the
chunk loop's 223 s). What a Stage of one page still spends: its shard 2.1
to 2.3 s (a boot of 1.0 s), the site read 1.5 s, the plan 1.4 s (faces 0.5
s, record rows 0.4 s), `deploy.trigger`'s start 1.0 s (the run row 0.7 s,
the render fingerprint 0.35 s), the site files 0.25 to 0.5 s without the
mirror (the routing manifest 0.15 to 0.39 s), the bundle 0.2 s, after the
run 0.7 to 0.8 s. It wrote 501 to 527 KB for the next Stage, against 78.6
MB a Stage that renders every page writes.

**A Stage of one page, part by part** (pipeline only, 7,240 pages, run
49325193375, AMD EPYC 7763; three such Stages in a row, 5.8 s, 5.2 s and
6.3 s):

| part | first | second | third | grows with the site |
|---|---|---|---|---|
| the shard for its 6 pages (`chunks`; a container start here, a child process on an install) | 1,970 ms | 1,959 | 1,911 | its bundle read and context |
| take the served build over (`kept-pages`) | 877 (a copy: 754) | 73 | 83 | the copy: 0.1 ms a page; a takeover: no |
| site read | 309 | 406 | 526 | yes |
| mirror into `current/` (a development checkout only) | 389 | 346 | 367 | yes |
| plan (faces 80, record rows 90, reach 30) | 235 | 328 | 319 | yes |
| `deploy.trigger`'s start (the run row with the render fingerprint) | 165 | 242 | 354 | yes |
| site files without the mirror | 170 | 146 | 72 | yes |
| record, entries | 77 | 81 | 114 | yes |
| publish | 11 | 9 | 12 | no |
| after the run (the audit's page list) | 952 | 1,094 | 1,165 | yes |

The first of the three copied the served tree (the Stage before it had
written every file); the two after it took a directory over. Before the
publisher took the build's file list from the Stage, `publish` was 307 ms
here.

**The content read alone** (locally, 7,240 pages): 215 MB of content, about
30 KB a page. Its cost in Postgres follows the bytes of values turned into
text; the placements statement and the nested-instances statement share it.

**A shard's collections** with the heap-growth rule: 0.3 to 0.4 s per Stage
at 7,240 pages and about 2 s at 50,000, of 228 to 300 s of shard CPU.

### The cloud's bounds (gcp-firebase, 2026-12-18)

The same Stages on a scratch gcp-firebase install of 0.12.38-rc.1 (50,000
pages, `--history searchviu --history-factor 0.1 --plugins none
--header-menu --article-kb 14`, a 5.8 GB database on db-f1-micro, 5 render
tasks) took 4 to 8 times what the harness measured (run 49949408474, 3
shards):

| Stage | cloud | harness | where the cloud's time went |
|---|---|---|---|
| cold | 1,992 s | 259.5 s | the content stream 1,890 s against 221 s |
| update | 510 s | 206 s | the intake 386 s against 38 s; 225 s of admin CPU in the chunk loop against 32 s |
| header menu | 484 s | 197 s | the intake 376 s against 35 s; 220 s of admin CPU against 31 s |

Phase by phase, besides those: the shards' compose, quality facts and CSP
scan took 1.5 to 1.6 times the CPU (Cloud Run's vCPU against the runner's
Xeon Platinum 8573C); the record's statement groups 230 ms a chunk against
59 ms; the faces and the entries segments 13.5 and 13.7 s (256 bucket
writes each, one after another), the bundle, the heads of reused chunks
and the publish a few seconds each. Nothing of that is in the harness: its
store is a directory, its output a disk, its Postgres 17 has a fifth of a
runner core to itself.

**Cold: Postgres on db-f1-micro.** Cloud SQL's CPU sat at 17–18 % through
the cold Stage's read and at 13–14 % through the update's (10–11 % with the
database idle): of the f1-micro's sustained fifth of a core, Cloud SQL's
own processes take about half. The first three minutes ran at 26–30 % (the
shared core's burst) and read 17,600 pages; then 1,200 pages a minute. The
read itself, measured locally on the same fixture (Postgres 16 at 0.2
vCPU and 614 MB, caches dropped, the read alone):

| chunks cut | wall | Postgres CPU per page | blocks per page from outside shared buffers | disk reads per page |
|---|---|---|---|---|
| by page id | 471 s | 1.87 ms | 14.2 | 6.6 (3.4 GB) |
| in the order the pages' placements lie on disk | 319 s | 1.27 ms | 3.6 | 1.9 (1.2 GB) |

By page id every chunk touched about 400 random blocks of `page_modules`
and of `content_instances`, so a 24 MB table was read 40 times over and
the 729 MB heap 3.5 times. In the order of the rows on disk the heap is
read about once. Both runs were Postgres-CPU-bound (CPU = 0.2 × wall).

Where a chunk's Postgres time goes (warm, `EXPLAIN (ANALYZE, BUFFERS)`, a
chunk in disk order, per 200 pages): the placements 41 ms (the joins 13 ms,
the rest detoasting and writing out the articles' values), the nested
instances 33 ms (6,400 primary-key probes 23 ms), the SEO rows 5 ms, the
withheld contents 1.5 ms, planning 1 to 2 ms per statement. The floor of
any design that reads the same columns, a sequential pass over everything
a cold Stage needs: 0.30 to 0.37 ms a page locally (`content_instances`
without values 0.06, its values' detoast 0.06 with pglz and 0.02 with lz4,
`jsonb_out` and sending the text the rest, `page_modules`, `pages` and
`pages_seo` 0.01). `jsonb_out` costs more than the detoast: the article
bodies as raw strings (`->>`) took 1.8 s of Postgres user CPU against 4.1
s as `values::text`.

**The 270 write IOPS** during the read are not the read's: after a vacuum
the local read wrote nothing (`wal_fpi` 0, no backend writes). What wrote
on Cloud SQL is open; the next cloud run takes these around a Stage (as
the `postgres` user, before and after, the difference):

```sql
SELECT backend_type, object, context, reads, writes, writebacks, extends, evictions, fsyncs
  FROM pg_stat_io WHERE reads + writes + extends + writebacks > 0;
SELECT wal_records, wal_fpi, wal_bytes, wal_write, wal_sync FROM pg_stat_wal;
SELECT checkpoints_timed, checkpoints_req, buffers_checkpoint, buffers_clean, buffers_backend
  FROM pg_stat_bgwriter;
SELECT datname, temp_files, temp_bytes, blks_read, blks_hit FROM pg_stat_database
 WHERE datname LIKE 'cms_%';
SELECT name, setting FROM pg_settings
 WHERE name IN ('shared_buffers', 'effective_cache_size', 'work_mem', 'checkpoint_timeout',
                'max_wal_size', 'wal_log_hints', 'data_checksums', 'full_page_writes',
                'default_toast_compression', 'effective_io_concurrency');
```

and Cloud SQL's `database/disk/{read,write}_ops_count`,
`database/memory/components` and `database/cpu/reserved_cores` over the
same minutes.

**What the next cloud run captures to settle Postgres's CPU share.** The
cold budget rests on Postgres getting about 0.075 vCPU of the f1-micro
(0.2 sustained, less Cloud SQL's own processes) on a core 1.6 times slower
than the runner's. Each of these, 60 s aligned, from ten minutes before
each Stage to ten minutes after it:

- `cloudsql.googleapis.com/database/cpu/usage_time` (CPU seconds per
  second, no denominator to guess), `cpu/utilization` and
  `cpu/reserved_cores` (what utilization divides by on a shared core);
- the same over 15 minutes with the database idle: the admin at zero
  instances and no scheduler tick (Cloud SQL's own share);
- a CPU probe inside Postgres, as the `postgres` user, before the Stages:
  `SELECT clock_timestamp(), sum(i) FROM generate_series(1, 20000000) i`
  in a loop for 15 minutes, one line each. Its duration against the same
  statement on the runner gives the burst and the sustained share
  Postgres gets, and the core's speed, in one number each;
- `database/memory/components` (`cache`, `usage`, `free`): how much of the
  614 MB is left for the page cache;
- `database/disk/{read,write}_{ops,bytes}_count` and `disk/bytes_used`,
  `disk/quota` (the disk's size: autoresize may have grown it);
- the pg_stat SQL above, before and after each Stage, and
  `pg_stat_statements` (`total_exec_time`, `shared_blks_read`,
  `blk_read_time` per statement) reset before each.

**Update and header menu: the admin's intake.** The admin took chunks in
one at a time, 1.54 s each: eight sequential bucket round trips for the
chunk's result, pack index, pack and facts, then the files (each gzipped
at Hosting's level, hashed, written to the staging slot through
`@google-cloud/storage` and uploaded to Hosting), then the statement
group's transaction and the deletes. The render tasks were busy about 150
s of a 433 s loop. A scratch measurement of the slot's library writes: 150
ms of CPU per 200 files against 30 ms for the same bytes through `fetch`
(about 0.6 ms a file, 0.35 to 0.45 s a chunk on a Cloud Run vCPU).

### The harness as Google Cloud runs it (`stage-time.yml` `cloud`)

With `smallest_install` and `cloud`, each part is set and read back:

| Part | Setting | From |
|---|---|---|
| Postgres | `postgres:16-alpine` | Cloud SQL's `POSTGRES_16` (the stacks) |
| Postgres's CPU | 0.2 × (1 − 0.5) / 1.6 vCPU, on systemd's 1 % steps 0.06 (`cpu.max` 6000 100000) | the f1-micro's sustained share, less Cloud SQL's own processes (`CLOUD_SQL_OWN_SHARE`), on a core 1.6 times slower (`CLOUD_CPU_FACTOR`) |
| Postgres's disk | `io.max` 600 reads and 600 writes a second, 9.6 MiB/s each way (`scripts/scale-gate/cap-postgres-disk.sh`) | a 20 GB Cloud SQL SSD (`CLOUD_SQL_DISK_GB`) at Persistent Disk SSD's rates per GB |
| Admin and shards | 1 / 1.6 vCPU each, 0.62 on the 1 % steps, 2 GiB | Cloud Run's vCPU against this runner's (the shards' compose and facts CPU, 1.5–1.6x) |
| Bucket and Hosting | `CAELO_BENCH_CLOUD`: each store call a round trip to `scripts/scale-gate/fake-cloud.ts` (a write 55 ms, a read or stat 30 ms, a delete 30 ms, 100 MB/s), each file gzipped, hashed and sent twice as the Firebase upload sends it (`cloud-emulation.ts`); the shards report nothing, so the coordinator polls | the Stages' bucket writes on gcp-firebase (the faces' 256 in 13.5 s, a chunk head 61 ms) |

Still missing from the model: TLS on every call, the slot's
`@google-cloud/storage` writes (the emulation sends both uploads through
`fetch`, as the slot will once it is changed), the shared core's burst,
and Cloud SQL's smaller page cache (the container's 614 MB are Postgres's
alone). `pipeline-bench.ts --cloud <origin>` runs the coordinator against
the same emulation in one process, to profile it.

`baseline` measures two commits on one runner: the baseline's admin
(built in a worktree of its own) stages the cold Stage and the sequence,
then this commit's admin, after Postgres started again with its caches
dropped, stages them again from a rebuild (`rebuild`: the cold Stage's
change with "Build everything again"). The shards run this commit's code
in both passes.

**Paired, 50,000 pages, 5 untrusted shards, in the cloud model** (run
50282138596, 2026-12-18): baseline ff5a56e7c, head 1f27b006e (the intake
overlapping itself, cold reads in disk order, the byte budgets):

| Stage | gcp-firebase (0.12.38-rc.1) | model, baseline | model, head |
|---|---|---|---|
| cold | 1,992 s | 811.5 s | 575.3 s (a rebuild, below) |
| update | 510 s | 336.2 s | 245.1 s |
| header menu | 484 s | 312.3 s | 248.7 s |
| one page | – | 36.3 s | 45.3 s |

| Phase, s (baseline → head) | cold | update | header menu |
|---|---|---|---|
| content stream | 702.6 → 500.3 | 14.1 → 8.0 | 14.3 → 7.0 |
| intake (busy) | 226.1 → 125.9 | 222.9 → 149.3 | 215.7 → 149.0 |
| statement groups | 67.5 → 130.1 | 56.5 → 136.4 | 46.9 → 138.3 |
| chunks | 705.9 → 502.8 | 253.8 → 159.1 | 246.1 → 159.7 |
| entries | 15.5 → 1.0 | 15.2 → 1.1 | 15.3 → 1.0 |
| admin's own memory, peak MB | 1,084 → 1,390 | 1,377 → 1,462 | 1,348 → 1,530 |
| shard steps, ms a page | 5.96 → 6.05 | 7.19 → 8.52 | 7.35 → 8.27 |

How far to read it:

- **The model is faster than the cloud.** Its baseline took 41 % of the
  cloud's cold Stage (the content stream 703 s against 1,890 s) and 65 % of
  its update and header menu. Its Postgres spent 0.70 ms of CPU a page
  where Cloud SQL's spent about 2 ms: the f1-micro's core is slower than
  `CLOUD_CPU_FACTOR` says, or Cloud SQL keeps more of it. The next cloud run
  measures it (below); until then the model ranks changes, it does not
  predict the cloud's seconds.
- **Five shards do not fit the runner.** Five at 0.62 vCPU, the admin at
  0.62 and Postgres at 0.06 are 3.8 vCPU on a 4-vCPU runner, with Docker
  and the far end beside them. The head's busier admin took CPU from the
  shards: the same shard code took 18 % longer a page in its update. A
  render task has its own vCPU. Four shards fit.
- **The head's first Stage is a rebuild**, not a cold Stage: it reads every
  page as the cold one does and, with a record there, closes and collects
  every page's row as well (statement groups 130 s against 68 s).
- **The one-page Stage's 9 s are the runner's disk**:
  `site-files.prune-builds` removes the baseline's builds from the local
  output (9.5 s; 16–17 s in the head's update and header menu). A Google
  Cloud install has no such step; `site-files.mirror-into-current`
  (about 10 s a Stage) is the self-hosted output's too.
- **The statement groups are the update's bound now.** With the intake's
  round trips overlapped, the groups run back to back for 136–138 s of
  the 159 s of chunks, on Postgres's 0.06 vCPU: what they write is the
  next step (the record, §12).

### A seed by dump and restore

Seeding the fixture on the scratch install's Cloud SQL took 11 h 16 min.
`scripts/scale-gate/seed-dump.sh <dir>`, run from a checkout of the release
the install runs, seeds the same fixture into a Postgres 16 container and
writes `cms_admin.dump`, `cms_public.dump`, `cms_public_staging.dump`
(`pg_dump -Fc`, 586 MB for cms_admin at 50,000 pages) and the
`fixture.json` the scenarios drive (its MCP tokens work on the install
the dumps go to; its AI provider and mail transport are sealed with the
fixture's key, which the install cannot open, and a Stage reads neither).

Into a scratch install's Cloud SQL, from a VM in the install's network
(the seeding VM of the 2026-12-17 run: `e2-small`, `postgresql-client-16`),
for each of the three databases, as `admin_role` (it owns them and every
object in them; its password is the install's secret):

```sh
psql "$URL" -c 'DROP SCHEMA public CASCADE' -c 'CREATE SCHEMA public'
pg_restore --no-owner --exit-on-error --jobs 2 -d "$URL" "$db.dump"
psql "$URL" -c 'ANALYZE'
```

No step needs a superuser: the tables, policies, `FORCE ROW LEVEL
SECURITY`, triggers and `pg_trgm` (a trusted extension) are created by
their owner, and the data is copied before the policies and triggers
exist. Checked locally: the 50,000-page dump restored as `admin_role` in
3 min 22 s with all 339 policies and 337 triggers. On db-f1-micro the
index builds take longer; a restore during a temporary larger tier is an
option the maintainer decides. The dump's `__drizzle_migrations` must
equal the install's (the same release); the install's own settings live
in its environment and secrets, not in these tables, and the fixture
brings an Owner (its login is in `fixture.json`), so the install's Owner
setup link is not used. Then roll the admin (a new revision) so it reads
the restored rows.
