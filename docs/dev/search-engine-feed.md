# Feed, WebSub and IndexNow

Search engines read a sitemap for the whole site and a feed for what is new.
Google recommends both. Since its sitemap ping went away (2023), WebSub is the
push path Google still names for telling it about changes. IndexNow is the
push path of Bing, Yandex, Seznam, Naver and Yep: one submission reaches all
of them. Caelo does all three for every site, and dates each page by when what
it shows changed live.

| Piece | Where |
|---|---|
| The live record per page | `live_page_versions` (migration 0710), `packages/admin-core/src/search-feed/live-versions.ts` |
| What a build changes | `ContentStates` (`apps/static-generator/src/content-states.ts`), fingerprint in `content-fingerprint.ts` |
| `/feed.xml` (Atom 1.0) | `apps/static-generator/src/atom-feed.ts`, written by `generate.ts` |
| Sitemap `<lastmod>` | `seo-pass.ts`, from the same record |
| `{{page.updated_at}}` in the page | token from shared `lists/page-updated.ts`; dated by `seo-pass.ts` (build) and `search-feed/live-dates.ts` (preview) |
| IndexNow key file `/<key>.txt` | `generate.ts`; key in `site_defaults.indexnow_key` |
| Queueing the pings | `search-feed/notifications.ts`, in the transaction that records the run |
| Sending them | `search-feed/notify.ts`, ops `search_notify.claim` / `search_notify.record` |
| Retries | scheduler task `core:search-notify`, every tick |
| Settings | `site_defaults.feed_enabled`, `indexnow_enabled` through `site_defaults.set_seo` (gated for the AI: `propose_set_site_seo`) |
| What the operator sees | Settings → SEO; the AI reads the same through `get_site_seo` |

## When a page changed

A page's date moves when what the page itself shows changes: the `<title>` a
search result shows (the page title, an own SEO title or what a title template
makes of them, #1752), its meta description, and the visible text, link
targets, image sources and alternative texts of its own body. The body is the
template with the page's modules, as it fills the layout's `content` slot
(`composePageWithLayout` returns it as `contentHtml`). The layout's header and
footer are not part of it: a footer edit on a 5,000-page site is not 5,000
changed pages, and a date that moves on every Publish live is soon ignored.
Markup, classes, styles and scripts do not count either, and neither does
navigation inside the body (`<nav>`: the breadcrumb trail, an in-page menu):
renaming the home page's label in the trail is not a change of every page
that shows it (#1900). The page title counts only where the page shows it,
in the `<title>` or as text in the body, so moving it into the SEO title
under the same `<title>` changes nothing.

The fingerprint's formula is versioned (`FINGERPRINT_VERSION` in
`packages/shared/src/search-feed.ts`; every row stores its
`fingerprint_version`, migration 1080). A new formula never dates a page on
its own: a build compares a page whose live row has an older version under
that version once more (`pageContentFingerprintV1`), and records the same
content as `rehashed` with its live date, never announced. When the record
itself compares two states of different versions (a Publish live after the
record moved, a rollback), the same date stands for the same content, since
a change would have dated the page anew. Version 1 hashed the page title and
the whole body; version 2 the `<title>` and the body without navigation.

The comparison under version 1 has the limit of version 1: a page whose live
row is still of version 1 and whose navigation or page title changed in the
same Publish live is dated once more. Telling that apart would need the
version-2 fingerprint of what is live, and nothing holds it: the live files
are not read back, and the build only knows what it renders now. After that
Publish live every row it wrote is of version 2.

## The date in the page

`{{page.updated_at}}` (and `{{page.updated_at.formatted}}`, a long date in
the site language) is this date: what a "Last updated" line shows matches
the sitemap's `<lastmod>`, the page's `dateModified` and its feed entry. A
render cannot know it yet (the build dates the page after comparing it), so
it writes a token per page and form (`lists/page-updated.ts` in shared), and:

- the build (`seo-pass.ts`, `recordStates`) replaces it with the date it
  gives the rendering page, and for any other page the page shows (a teaser
  list, a breadcrumb trail) the date that page had live when the build
  started; a page outside the record (noindex, the 404 page, one that goes
  live with this build) shows its first publication (for a page never live:
  its last content change, below);
- the editor preview and `preview_list_source` show the dates live now
  (`admin-core/src/search-feed/live-dates.ts`).

The token keeps the date out of the fingerprint: a date that moved the
fingerprint would date the page again on every Publish live.

A plugin-data release (below) moves a page's date in the record, the sitemap,
the feed and `article:modified_time`, but not yet the date the page shows:
the build wrote it as plain text, so the release cannot find it. The page
shows the new date with the next Publish live; the editor preview, which
reads the record, shows it at once. #1905 records the places a build writes
dates so the release can update them too. A page that
never went live and does not go live with the build has no date (an empty
value, `{{^page.updated_at}}` is true).

`pages.updated_at`, which the sitemap used before, moves on a draft edit of
the page row only. A text edit inside a module never moved it, and it is not
when the change went live.

## The live record

`live_page_versions` is append-only. Each row is one page's live state from a
production run on: its URL, the fingerprint, and `changed_at`. The newest row
per page is what production serves. Only the runs that change production
append, in the transaction that records the run:

- **Stage.** The build compares every indexable page with the record (the
  same set the sitemap lists: not noindex, not the 404 page, not excluded by
  a plugin). Unchanged pages keep their date. A changed, moved or new page is
  dated with its last content change (#1954, `notLiveDate` in shared
  `search-feed.ts`): `pages.updated_at`, never later than the run's start
  (`publishAt`; a page edited while the build runs shows the run's start).
  The same date is a never-live page's first publication everywhere the
  build shows one (`article:published_time`, JSON-LD `datePublished`, the
  news sitemap's publication date, the structured data plugins get, list
  data's `first_published_at`), and Publish live stores it as the page's
  `first_published_at` (`stampFirstPublished`: the `changed_at` of its
  `added` change, for a page the build did not record `least(updated_at,
  run start)`, which differs from what the build showed only for a noindex
  page edited between the Stage and Publish live). So the HTML, the feed, the
  sitemap and the database agree, and the date does not move from one Stage
  to the next: a page that is not live yet is built again only when it
  changes (epic #1872). A changed live page is dated with its content time
  (review of #1972, static-generator `content-times.ts`): the latest
  `updated_at` of the rows its render read that make up what it shows (its
  row, its SEO row and page type, its template and layout, the modules it
  renders with nested and override modules, their content instances, the
  lists it renders, the images it shows), never later than the run's
  start. So a change made in a content instance, a module, an SEO title or
  an alt text is dated when it was made, the same at every Stage. When no
  such row moved since the date the page has live (a linked page's
  address, a plugin's data: docs/dev/build-record.md lists what is not
  dated), Caelo cannot tell when it changed: the page is dated with the
  run's start, as before #1954, and moves with every Stage until Publish
  live (a clock page). A page's date in the feed and the sitemap is
  therefore its edit time, not the time it went live (maintainer decision
  on #1954). A full
  build also knows which live pages it no longer ships (`removed`). The Stage
  keeps this delta in `staged_page_changes`, with the record's head it was
  computed against (`deploy_runs.live_versions_base`). The two newest Stages
  keep their rows.
- **Publish live** appends the staged delta (`applyStagedRun`). When the
  record moved since the Stage (a rollback or an Owner's build in between),
  the delta no longer leads from what is live to what ships. The shipped state
  is then rebuilt (the record at the Stage's base, plus the delta) and
  compared with what is live now.
- **An Owner's production build** appends its own delta the same way.
- **Rollback** appends the restored build's state, read back from the record
  at that run's head (`deploy_runs.live_versions_head`). Each restored page
  keeps the date it had in that build, the date its restored feed and
  sitemap show, so the record describes the files served; a page the build
  did not ship is removed as of the rollback. IndexNow still gets the URLs
  that changed. When the content is the same but the restored files date it
  otherwise (it changed and changed back in between), a `redated` row gives
  the record that date; it is never announced. A Publish live of a Stage
  rebuilt against a moved record does the same for the pages it shows as
  they are live. A build from before
  the record began has no state to restore. Then nothing is appended until
  the next Publish live. A plugin-data release (#1155) appends its own
  rows and serves its base release's feed and key file, so a rollback to it
  restores its record too.

The first Publish live after the update records the `baseline`: every page
that was live already, dated as the sitemap dated it until then
(`pages.updated_at`, never before the page went live). Baseline rows are never
announced, because IndexNow asks not to submit changes from before it was set
up.

What plugins show on a page (approved comments, declared page data,
docs/plugin-page-data.md) is a second fingerprint next to it,
`plugin_fingerprint`: the visible content of every page-data region of the
finished page, header and footer included. Either fingerprint moving is a
change.

Plugin content takes a second road live. A Stage renders it like everything
else. Between Publish lives the plugin-data build (#1155) renders the
regions of the pages whose rows changed (a newly approved comment) into the
live files on the scheduler tick. It follows the same rule: it takes the plugin
fingerprint of each re-rendered page from its live file, appends a `changed`
row dated when the content went live for every page that moved, brings that
page's `<lastmod>` and feed entry up to date in the live sitemap (the part
that holds the page and that part's date in the index `sitemap.xml`, #1879)
and `feed.xml` (and, on an article page, its `article:modified_time`,
docs/dev/seo-head.md), and announces it like a Publish live, inside the
tick's request.
The entry's title and summary are the published ones the record holds,
never page rows nobody published. When several production targets serve
the same build, each target's copy gets the same entries. Those are the only bytes it writes besides the
regions (`search_feed.plan_plugin_data`, `applyPluginDataChanges`).

A build renders every published page (#1812), so it knows every page's
change, the removed pages included.

## The feed

`/feed.xml` lists up to 100 pages: those whose version went live last,
newest first, whatever their content dates say (review of #1972). An
entry's `updated` is its content date, but the feed is chosen and ordered
by when that version went live: the time its run began recording in the
live record (`live_page_versions.recorded_at`, the first of the run's rows,
so one run's pages share it), and a baseline's date. A page that goes live
today is in the feed today, though it was drafted last week and a hundred
pages edited since went live with it. Among the pages of one go-live, a
page first published then comes first (its publication and change dates
are one, #1954), so a run that changes more pages than the feed holds never
leaves its new pages out (#1900); then the newest content date; then the
URL.

Every writer keeps that order. A Stage ranks the pages it changes as going
live with it, after every run the record holds (its start, or just after
the record's newest run if that recorded after the Stage began), and the
rest by the record. A plugin-data release puts the pages it changes first
and leaves every other entry where it was (`updateAtomFeed`); the next
Stage, reading the record that release wrote, gives the same order. The
feed's own `<updated>` is the latest go-live it reflects: the Stage's when
it changes anything (a removal too), else the record's newest run, and the
release's when that is later. So it never goes back from one Publish live
or release to the next; a rollback serves the restored build's feed as it
was. Each entry
carries `urn:uuid:<page id>` (permanent across URL changes), the canonical URL
(made absolute against the site address when an override is relative),
`published` (first publication) and `updated` (the change date), the `<title>`
the page is published with as its title, and the meta description as the
summary. The feed is titled with the site's host. A build
always knows the host, so the feed never waits for authoring data. It names
Google's hub (`https://pubsubhubbub.appspot.com/`) as `rel="hub"`.

Every page links it (`<link rel="alternate" type="application/atom+xml">`,
also in the editor preview), and robots.txt lists it as a second `Sitemap:`
line, since search engines accept Atom as a sitemap of the latest URLs.
Staging's robots.txt lists nothing. On GCS the feed is served `no-cache`, so the
hub's fetch right after the ping never gets a copy a cache took before the
publish.

## The pings

The run's transaction queues one row per channel in
`search_engine_notifications`:

- **WebSub** when the feed changed: an announced page, or a feed this
  production run serves for the first time. A newer ping makes the older ones
  still waiting `skipped`, because the hub fetches the feed as it is when the
  ping arrives. A late answer for such a ping leaves it `skipped`, unless the
  ping did go out.
- **IndexNow** when the run announces pages and serves a key: every URL that
  changed, plus the URL a moved or removed page was live at before. The URLs
  are grouped by host (a submission names one host whose root serves the key
  file), at most 10,000 per request.

They are sent right after the commit, inside the request that published.
Publish live, a production build and a rollback all wait for the send (at most
10 seconds per request). An answer of 2xx is `sent`. 429, 5xx and no answer
are retried by the tick with backoff (2, 4, 8 … minutes, at least the
engine's `Retry-After`) up to 6 attempts. Any other 4xx is refused for good
(for example a key file the engine could not read). With several
submissions (one per host), a passing error retries the notification; else
one accepted submission makes it `sent`, with the refused hosts named in its
detail; else it is `failed`. An address that is not absolute is left out and
named. A notification the sender cannot even build is recorded `failed`,
so it never blocks the others. A send never fails or delays the publish
beyond the request.

The row is `skipped`, with the reason, when the site's address cannot be
reached from the internet (localhost, `.local`, `.test`, an IP address and the
like: `isPublicSiteHost`), and on installs with `CAELO_SEARCH_NOTIFY=off`. The
switch is checked again when sending, so turning it off also marks the queued
retries `skipped` instead of sending them. Test runs set it (`scripts/test-preload.ts`, the Playwright config, the scale
gate). The sender's own tests pass a fake `fetch`.

Nothing here builds or publishes: the tick's task only announces what a human
Publish live already put live (CLAUDE.md §2).
