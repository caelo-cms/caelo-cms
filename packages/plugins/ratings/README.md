# Ratings

1 to 5 star ratings of pages. Manifest format 2 (epic #1893); see
[`docs/plugin-tables.md`](../../../docs/plugin-tables.md) and
[`docs/plugin-page-data.md`](../../../docs/plugin-page-data.md) for the
mechanisms it uses.

## How a vote travels

1. **A visitor votes.** The star buttons post to the declared public
   operation `submit` (proof-of-work bound to `ratings.submit`, 20 calls a
   minute per address, the table's daily cap). The gateway adds a row to
   the outside twin of the `ratings` collect table: page, score and, when
   the visitor allowed functional cookies, their anonymous visitor id. It
   cannot read, change or delete a vote, and no average lives outside.
2. **The admin collects it** within the hour, from the live and the staging
   site. A staging vote is test data: listed marked in the panel, never
   counted, deleted after 7 days.
3. **The worker recounts** every five minutes (`_refresh`, also "Refresh
   now" in the panel and `refresh_rating_aggregates` in the chat). It
   collects what is waiting, counts each consented visitor's newest live
   vote per page (their older votes are deleted) and every anonymous live
   vote, adds the imported totals the live release shows, and writes
   `rating_aggregates` (admin only, no draft) for the pages whose numbers
   changed. A collected score outside 1-5 is not counted and is deleted.
4. **The page shows it.** `rating_summary` is a page-keyed list source over
   `rating_aggregates` (one entry: votes, whole and tenth of the average,
   filled half stars). The build renders it into every page that carries
   the rating module, and the plugin-data tick re-renders a page's rating
   after a recount changed it, without Publish live.

## What the AI does

The skill `ratings-setup` teaches the AI to copy the module template
`page-rating` with `insert_module_template` and place it on the pages that
should be rated. The copy is the site's own module: the AI words its fields
(heading, vote count word, decimal separator, prompt and the three status
messages) in the site's language and adapts its look. The write hints and
the Stage check `plugin-module-contract` name what a changed copy broke.

The template's contract (`src/data.ts`, `src/runtime.ts`):

- `{{#rating_summary}}…{{/rating_summary}}` with `count`, `average_whole`,
  `average_tenth` and `half_stars`, at the top level, in element content;
- `[data-rating-vote][data-page-id="{{page.id}}"]` (hidden until the runtime
  can send a vote) with `button[data-rating-score="1"]` to `"5"` and
  `[data-rating-status]` holding `[data-rating-busy]`, `[data-rating-sent]`
  and `[data-rating-error]`.

The runtime (`clientFiles`, every page) solves the proof-of-work, shows the
busy message while it runs, posts the vote and shows the outcome. It reads
no rating and builds no markup.

## Consent

Ratings declares the `visitor_id` consent purpose (`functional`) and
requires the consent-manager plugin (docs/visitor-privacy.md). Because it
declares a purpose, core parks its script until the visitor allows
functional cookies (`plugin-host/src/client-assets.ts`): before that the
page shows the rating but no stars. Once allowed, a second vote of the same
browser replaces its first.

## Imports

The import kind `rating_totals` takes a page's totals from another site
(votes and star sum). `check_rating_totals` refuses a sum no 1-5 votes can
make and stores nothing: core keeps the rows, and the recount adds them
once Publish live has shipped the import.

## Data from ratings 1.x

- Votes of the old public inbox are copied straight into the admin table
  by the loader's legacy step (the table keeps its name), each with its
  original time; the staging database's ones arrive as test data. A vote on
  a page key that is no page id is dropped, counted and logged.
- The old public `rating_aggregates` table is copied into the admin table
  once and dropped from both public databases; the first recount fills the
  new display columns.
- A module with the old `<caelo-rating>` element shows nothing. The Stage
  audit names each placed one (`page-rating-outdated`, an error, so Publish
  live waits) with the pages, layouts or modules that show it; the write
  hints and the skill tell the AI to replace it with a copy of the template
  in the same place and remove the old module. The audit
  (`siteAuditOperation`, `src/outdated-markup.ts`) reads the modules and
  where the matching ones show through `cms_admin`, held to exactly
  `modules.list` and `modules.list_usage` by its
  `capabilityConstraints.cms_admin.operations`.
- `list_aggregates` (the visitor read) is gone: the rating is in the HTML.
