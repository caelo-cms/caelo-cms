# Build memory: Stage and Publish live without the site in memory (#1271)

On 2026-10-30 a 2 GiB admin on Cloud Run was OOM-killed while staging 122 pages. The build held every composed page until the end. It copied every referenced image and variant into the build directory, and `/tmp` is memory on Cloud Run. The Firebase publisher then gzipped every file of the build at once and kept all the bodies in the heap. Memory grew with the site, so a bigger instance would only have moved the limit.

The rule since #1271: **build memory is a batch of pages plus a small record per page, whatever the size of the site.** Media and font bytes never pass through the build.

## The generator (`apps/static-generator/src/generate.ts`)

- **Page batches, written in chunks of HTML.** `page-batch.ts` loads `PAGE_BATCH` (200) pages at a time: their placements, content variants (#592), nested modules and plugin list sources. The batch's pages are then composed one by one, and every `CHUNK_HTML_CHARS` (8 MB) of composed HTML the chunk goes through every per-page pass (media, SEO, plugin render, plugin assets, minify, write) and is released. Small pages still go 200 at a time; large pages go a few dozen at a time. Templates and layouts are loaded once, not repeated in every page row.
- **Per-page records, not pages.** Later steps need something from every page: the sitemap, the routing manifest, link warnings, output-path collisions and the parity digests. Each of these keeps a small record per page. `prepareSeoPass` (`seo-pass.ts`) loads the SEO rows, plugin contributions and public URLs once. It applies them per batch and writes `sitemap.xml` at the end. The render-failure gate collects failure lines (`renderFailuresOf`), not HTML. Composing continues after a failure so the error names every failure, but nothing more is written.
- **Media by stored digest.** `MediaPass` (`media-pass.ts`) resolves each media ref once, in one statement per batch. It names each file from `media_variants.content_sha256` (migration 0452) and never reads it. How the files reach the site depends on `mediaDelivery`:
  - `reference` (Firebase, GCS): each file is listed in `_caelo-asset-references.json` with its stored digests and storage key. A `stat` is the only check the build does on it.
  - `link` (self-hosted): each file is hard-linked into the build. The kernel copies it across filesystems. `syncContents` skips a content-hashed file that `current/` already has at the same size.
- **Fonts** are referenced the same way (`font-assets.ts`). A file's digests are taken once and kept next to it in the fonts cache (`<file>.digest.json`).
- **No second read of the build.** Since #1330 every build renders the live host and Publish live copies it, so no parity digest is taken; the staging slot sync hashes each file as the upload already has it in hand.
- **Parallel where the CPU is.** Minification runs through esbuild's service, so every distinct body of a batch is minified at once on all cores. Files are written 32 at a time, behind the composer (#1877, below). Composition itself is about 0.1 ms per page and stays on the main thread.

- **Files go where they are served, as they are written** (`build-output.ts`).
  - Self-hosted serves the build directory, so the build is written there (`DiskOutput`).
  - On an uploading publisher (Firebase, GCS), the generator hands each file to the admin over its stdio as it is written (`StreamOutput`), and the publisher's `BuildUpload` puts it into the provider's staging version right away. At most 64 files and 8 MB are unacknowledged at a time.
  - **#1877 — a write never waits for the destination**, only for room in that window (`FilesInFlight`). The admin acknowledges a file once its upload holds it, and the upload runs its requests behind that: the next chunk composes while this one uploads, and `flush` (the `generator.flush` phase) waits for the destination once, at the end. The first failed file fails the next write.
  - A file event's line is put together around its base64 body (`fileEventLine`): serialising it scanned all of it, 48 of the ~65 µs a 68 KB page cost the generator.
  - The admin holds a streamed file once while the upload takes it. Its stdout is split into lines as bytes (`deploy/stdout-lines.ts`), a file's base64 is decoded as its line is read, and the publishers take the bytes without copying them (`bytesOfUpload`). A few files grow with the site: the sitemap and the routing manifest (with the render deps that builds wrote until #1812, 6.4 MB together at 10k pages). Before, the admin held each of them about four and a half times: the line, kept alive by the rest of a string buffer that every chunk was appended to (Bun's `node:readline` keeps the last line too), the event's base64 text, the decoded bytes and the publisher's copy.
  - Nothing of the build lands on the admin's disk, which on Cloud Run is memory: since #1877 not even its description. The asset references go over the stream with the files (`BuildUpload.describe`, `deploy/build-upload-intake.ts`), and a streamed build creates no build directory at all.
- **A full garbage collection after every chunk.** The engine grows its heap with the allocation rate. Without the collection, the resident peak grew with the site although the live heap did not: 189 → 381 MB from 1k to 10k pages. With it, the peak goes from 129 to 170 MB, at about 10 ms per chunk spread across all cores.

## What a build remembers between pages (#1875)

Everything a build keeps from one page for the next is bounded, least recently used out, and is a pure function of its key, so a hit is exactly the work it replaces:

- **Compiled sections** (`template-sections.ts`): each distinct template text's tags and section pairs, 1 MiB of text.
- **Core-value verdicts** (`core-value-structure.ts`, #1748): the verdict of a value holding markup in element content, per place of a template's reading and value, 4 MiB of values. A value each page has of its own passes through; one placed on many pages (a shared instance, a default, chrome) is read once.
- **Plugin-value verifications** (`template-verification.ts`, #1822): the verdict per rendered text and checks, 2 MiB.
- **Chrome renders** (`chrome-renders.ts`): a layout module's render, kept for one batch of pages, per module, content values, block, refusal rule and variant, only when the render read nothing of the page itself.
- **Site head fragments** (`preview-compose.ts`): favicon, fonts, theme CSS and base CSS, per theme and fonts object (one pair per build).

## Large pages: the template engine and the chunk size (searchVIU, 2026-11-01)

The searchVIU admin (2 GiB, v0.11.7) was OOM-killed staging 162 English pages of ~280 KB: inline SVG illustrations, data-URI images, a script and a stylesheet per module. The generator peaked at 1.3 GB, next to an admin that sat at 0.6–1.3 GB itself. The #1271 fixtures did not show it: their pages are a few KB and render one identical module text on every page. Three causes:

- **Mustache's parse cache kept every render, in both processes.** Mustache caches the parsed tokens of every template text it renders, for the life of the process, and never evicts. The engine (`packages/shared/src/template-engine.ts`) hands it a different text on every call: its sentinels carry a per-call UUID, and list entries, nested modules and link references are pasted in before Mustache runs. So the cache never hit and kept every module of every page, ~30x its size. In the generator that grew the peak by ~3 MB per page. In the admin it kept every page that Live Edit, `inspect_page_render`, screenshots and the editor preview ever rendered: 2.5 GB after previewing 400 pages of the fixture below. The engine turns the cache off (`Mustache.templateCache = undefined`). Since #1873 it parses each distinct text once through a bounded cache of its own (1 MiB of text, least recently used out; tokens and text retain about 12 bytes per character, so about 12 MiB full): the per-render keys are swapped for a fixed form of the same length before the parse and back in the parsed text tokens, so two renders of one module read one text (`template-parse-cache.ts`). Since #1875 every parse goes through that module's own writer with its cache off, so the bound holds whatever Mustache's global cache is set to, and a text that sets other delimiters is parsed as given and never kept (a delimiter made of key characters would read the fixed form differently).
- **Mustache's parser allocates per character.** Before it squashes them, `parseTemplate` creates a token array for every character of literal text, so a module's 30 KB SVG was 30,000 arrays of garbage on every render. `shieldLiteralText` replaces each run of 256+ characters without `{`, `}` or a newline by an opaque key before Mustache parses, and puts it back right after. The output is unchanged (`template-engine-memory.test.ts` pins it against Mustache), and `renderTemplate` got about 5x faster on such modules.
- **A batch of 200 large pages is a lot of HTML.** Composing and rewriting a page (slot fills, head injections, media, SEO, page-data regions, minify) allocates about 10x its HTML in short-lived copies, and the engine collects them late. So the peak followed the HTML composed between two collections, which is 200 pages × page size. With `CHUNK_HTML_CHARS`, it follows a fixed 8 MB.

Measured with `stage-memory-rich-pages.integration.test.ts` (fixture pages of ~230 KB, `fixtures/rich-site.ts`), generator peak RSS:

| Pages | Before | After |
|---|---|---|
| 60 | 459 MB | 348 MB |
| 162 | 816 MB | 364 MB |
| 400 | 1,289 MB | 375 MB |

The admin's live heap after previewing all 400 pages: 2,487 MB before, 7 MB after.

`_caelo-asset-references.json` and `_caelo-parity.json` are `BUILD_INTERNAL_FILES`. No publisher serves them.

## Stored digests (`media_variants`, migration 0452)

`content_sha256` names the file. `gzip_sha256` and `gzip_size` are what Firebase Hosting knows the file by (`populateFiles`). `digest_profile` fingerprints the gzip that produced them (`published-digest.ts`), because a zlib upgrade can change gzip output; #1875 moved it from level 9 to level 6 (`gzip6-…`), so every stored media digest is taken again once. These are derived state (#1267 rule 3):

- **Write.** `runMediaPipeline` and the favicon rendition return each variant's digests. `media.upload` requires them, and `media.regenerate_variants` and `ensureFaviconRendition` store them.
- **Backfill and rebuild.** `media.rebuild_digests` handles both. It is system-only: no person or AI needs to call it. With scope `missing`, it digests the rows that have no digests or another profile's digests. Every Stage and Publish live rebuild runs it before the generator, the way the favicon rendition is made. With scope `all`, it recomputes every row and reports the rows it corrected. It runs step by step: files are read outside any transaction, streamed, 16 at a time.
- **Consistency.** `packages/admin-core/src/__tests__/media-digests.integration.test.ts` checks that every write path stores the digests of the file it stored.

A build that meets a row without digests fails and names the op. A build never digests a file on the fly.

## The publishers

All three publishers follow the same rule. AWS and Azure keep refusing until their publishers exist (#749/#750).

| Publisher | Built files (HTML, CSS, JS, manifests) | Referenced media and fonts |
|---|---|---|
| Firebase | The version is created when the build starts. Each file is gzipped (level 6, in one call: #1875) and hashed as it arrives and saved into the staging slot when the slot holds other bytes. `populateFiles` runs per batch of up to 1,000 files (Hosting's maximum per request), up to 10 at once, and the files Hosting lacks are uploaded as soon as a batch's answer is in, 200 at once across all batches (firebase-tools' numbers; #1877). `put` returns once the file is in a batch; the upload holds at most 32 MB of gzipped files, so it waits when Hosting falls that far behind. The config (redirects, rewrites, headers) is set when the version is finalized (`updateMask=status,config`, as firebase-tools does), because the redirects need every served path. | Named by `gzip_sha256` in batched `populateFiles` calls. Only the hashes Hosting lacks are streamed from the store, gzipped on the way, with `Content-Length` set to the stored `gzip_size`. Bytes that no longer match the stored digest fail with the repair. |
| GCS | #1877 — the staging slot the build fills is the staged build. CRC32C of the bytes in hand (eight bytes a step) against the slot's manifest; a file the slot does not hold is saved there in one request (`resumable: false`, the CRC32C sent along for Cloud Storage to check, the library's own pass off), 200 at once. Publish live copies from the slot what differs from the live manifest, holding the lease of that slot (`staging-slot-a`/`-b`, `deploy/staging-slot-pin.ts`) so no Stage refills it meanwhile while a Stage into the other slot goes ahead. Each copy's CRC32C, as Cloud Storage reports it, must be the slot manifest's, and the live manifest records those: no bucket is listed. Every write to a bucket is paced (1,000 a second at first, doubling after every 20 minutes of writing) and retried on 429/5xx (`deploy/provider-writes.ts`). Only a Stage builds on gcp: a dev or Owner production build is refused; gcp-firebase refuses the Owner production build, which it never released (#1923). | Named by their path in the slot's manifest (the name carries the content hash). One live has is copied into the slot server-side; the rest is streamed from the store into the slot. Publish live copies only what live lacks. |
| Self-hosted | Written once into `builds/<runId>/`. A Stage on an install is served from there by the staging gateway and mirrored nowhere; production (and a development checkout's staging) is mirrored into `current/` by hard links, a temporary name renamed over each file, never by copies (#1877). | Hard links in the build (the `link` delivery). |

Only referenced files reach a provider. Staging and live therefore never serve a media file their pages do not use.

## Measuring

Every Stage phase in `deploy_runs.phase_timings` carries two measurements next to its wall time `ms`:

- `peakRssMb`: the process's peak resident memory during the phase. When the phase raised the process's high-water mark (`resourceUsage().maxRSS`), that mark is the phase's peak, exactly; otherwise it is the highest of a reading at each phase boundary and a sample once a second (`memoryUsage.rss()`, which reads the resident set alone). Sampling `memoryUsage()` every 25 ms cost 5 % of a build (#1873).
- `cpuMs`: the process's CPU time during the phase, user plus system, counting every thread (zlib and the other runtime workers). `cpuMs / ms` is how many cores the phase kept busy.

The admin's phases are measured in the admin, and the generator's phases (`generator.*`) in the generator subprocess (`PhaseTimer.withMemory()`, `packages/shared/src/phase-timer.ts`). The generator also reports its whole-run peak (`peakRssMb` in its done event). Composition stays single-threaded: it measures about 0.075 ms per page.

- `packages/admin-core/src/__tests__/build-memory.integration.test.ts` stages 1k and 10k pages with media through the real generator, which streams into the Firebase publisher. It asserts:
  - both RSS peaks stay flat;
  - the admin keeps less than 4 KB alive per added page. The admin is the test runner, so its resident set carries the runner's own history and garbage (53–128 MB of growth on unchanged code, #1441). The test collects fully every 40 ms and reads the engine's heap size, which already counts the buffers and string contents outside the heap: adding `extraMemorySize` to it, as the test once did, counted every buffer and string twice. Two warm-up Stages put the media on Hosting and into both staging slots first, so the 1k and 10k Stages do the same work; before, only the 1k Stage uploaded the media, which read as up to 14 MB while it ran, and a sample that hit it took that much off the growth. Measured: 10–15 MB of growth from 1k to 10k pages, also with collections as slow as in CI's plan-log job (~280 ms), where an upload that keeps every page's bytes reads 70 MB. The test prints where in the Stage each peak was read (the checks before the build, the build streaming into the upload, or the publish);
  - neither measured Stage sends a media byte, to Hosting or into the staging slot;
  - the build writes no byte to disk (tmpfs on Cloud Run): not a page, not its description (#1877).
- `packages/admin-core/src/deploy/__tests__/generator-stream-intake.test.ts` streams a 24 MiB file through `runGenerator` from a stub generator and asserts that the admin holds it once while the upload takes it (2.3 times as much before). It reads the heap in a probe process of its own, never in the test runner: the unit tier runs some 220 files in one `bun test --coverage` process, which keeps earlier files' code resident and frees parts of it at moments no test controls (main run 42906984053 read 3.5 MB low half a second into the file). In the probe, loading the intake can start work that lands on later turns of the event loop (until #1579, fontverter instantiated wawoff2's WebAssembly modules with it, ~64 MB on the first turn), so it lets the loop run until two readings agree, and takes the file's share as the heap while the upload holds it minus the heap once the file is let go. `static-publisher-firebase-promote.test.ts` and `static-publisher-gcs.test.ts` pin that both uploads take the bytes without a copy.
- `packages/font-service/src/delivery-load.test.ts` pins that importing font-service loads no WOFF2 toolchain (#1579). fontverter and subset-font load when a face's delivery is derived (`on-first-use.ts`), so the admin, its build subprocess and the static generator start without wawoff2's two 16 MiB WebAssembly memories: on a laptop the build subprocess's settled heap after import went from 81 MB to 15.5 MB and its resident set from 79 MB to 63 MB. The probe imports the package, settles, then imports fontverter and settles again; the second import must add more than 30 MB, which it cannot when the package loaded the toolchain already.
- `packages/admin-core/src/__tests__/stage-memory-rich-pages.integration.test.ts` stages 220 and 440 pages of ~230 KB (`RICH_PAGES` overrides the sizes; keep both above `PAGE_BATCH`, or the comparison measures how full the first batch is). It asserts that the generator's peak grows by less than 100 MB between them, and that previewing every page in the admin keeps less than 24 MB of live heap.
- `packages/admin-core/src/__tests__/stage-scale.bench.ts` is the per-phase benchmark, with `BENCH_PAGES` and `BENCH_MEDIA`. Run it only against a throwaway database (see its header).
- `packages/admin-core/src/__tests__/upload-stream.bench.ts` (#1877) streams pages from a stub generator with a fixed compose cost through the real intake into the Firebase or GCS upload, against the publisher fakes with a latency per request. It prints when the last page was composed and when the upload ended, the requests and the most in flight, and the CPU per page the upload path costs. It needs no database.

## What still grows with the site

These are small records per page: the list render data (the page index that page queries read), the link index, SEO rows and public URLs, output paths and parity digests. At 10k pages they came to about 30 MB of live heap, the render deps that builds recorded until #1812 included. On disk, the parity digests take a few hundred bytes per page.

When a consent plugin withholds modules, the deferral check loads the content values of one module at a time, so the largest module's content is in memory at once. Without such a plugin, nothing is loaded for the check.
