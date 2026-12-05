# seo

The shipped `seo` plugin (epic #1751, CMS_REQUIREMENTS §14.11): the SEO
knowledge that changes with search engines, as a plugin under the same
rules as every other one (CLAUDE.md §2: one plugin model).

## Core writes, the plugin answers with data

Core writes everything that reaches a page: the head, the JSON-LD, the
sitemap, robots.txt, every file at a path. This plugin returns typed data
only, and core checks, escapes or refuses it:

- schema nodes for the page's JSON-LD graph (the `structured_data`
  composition point),
- findings for the Stage audit: objective rules only; an error blocks
  Publish live until it is fixed or accepted,
- write hints after the AI writes: rules of thumb (lengths, style,
  "link this page?"), never findings,
- proposals for gated changes (robots.txt rules), which the Owner approves.

Plugin code has no network and owns no routes (#1729). Since PR #1732 a
plugin's head entries are limited to hreflang alternates and `og:locale`
for every plugin, so nothing here writes a `<meta>` or `<link>`.

## Features

**Structured data (#1753, #1756, #1761).** Each page type maps to one
schema.org type (`set_schema_mappings_many`; `get_schema_mapping` shows the
mapping, every type's roles and what each page type offers). A mapping is a
row of one of the plugin's `tables` (admin-only, with a draft; manifest
format 2, [`docs/plugin-tables.md`](../../../docs/plugin-tables.md)), so one
set in a chat is a draft of that chat until Publish live. Roles read the page record: its title, description,
share image and dates, and its page-type properties (`prop:<name>`).
`structured_data` answers the nodes per page; core joins them into the
page's one graph ([`docs/dev/structured-data.md`](../../../docs/dev/structured-data.md)).

- Articles (`Article`, `BlogPosting`, `NewsArticle`): authors from a page
  property of kind `page` (several, in order), each a `Person` node of its
  author page; `reviewedBy` and `lastReviewed` on the WebPage. The review
  date must be visible on the page; the companion skill says how.
- Author pages: a page type mapped to `ProfilePage` is the WebPage of a
  `Person` (`#person`), with role, bio, portrait, `sameAs` links and the
  organization. Its list of articles is a page query `refers_to` the page.
- Topic pages (`CollectionPage`): an `ItemList` of the pages its lists show, in
  their order (the first 50, the most an array value holds).
- Special templates: `LocalBusiness` (address, opening hours, geo),
  `Event`, `JobPosting`, `Product` (offers from page properties) and
  `VideoObject`.
- `sitemap_entries`: news articles of the last 48 hours and video pages,
  which core writes to `sitemap-news.xml` and `sitemap-video.xml`. News
  needs the site name (Settings → Site identity).

**Topic pages and internal links (#1759).** Read from the published site
of the last Stage (the content feed keeps the `page_index`):

- `list_topic_terms`: how many published pages carry each term, which term
  has enough (`topic_page_threshold`, 5) and no topic page yet, and
  near-duplicate terms with the one to keep.
- `merge_terms`: merges duplicate terms in one call (core's
  `lists.merge_terms`): pages re-tagged, the merged terms removed, a
  merged term's topic page redirected to the kept term's (or made the kept
  term's, when it has none). A draft change of the chat.
- `suggest_internal_links`: pages to link from or to a page, each with its
  reasons (shared terms, page type, no inbound links), and the page's
  inbound links and click depth.
- A write hint names the topic page a write mentions, unless the write
  links it; the backlink rule warns when a page carrying a term does not
  link its topic page.

Companion skills: `seo-schema-mapping`, `seo-author-pages`,
`seo-topic-pages`, `seo-audit`, `crawler-policy`.

## Layout

| Path | What |
|---|---|
| `src/index.ts` | the definition: capabilities, hooks, settings, tools, skills |
| `src/operations.ts` | every operation by name; hooks and tools name them |
| `src/checks/` | the Stage audit: `SEO_AUDIT_RULES`, one file per rule family |
| `src/hints/` | write hints: `SEO_WRITE_HINT_RULES`, one file per family |
| `src/tools.ts` | the AI's tools (`SEO_TOOLS`) |
| `src/skills.ts` | the companion skills (`SEO_SKILLS`), live with the plugin |
| `src/config.ts` | the settings (`SEO_CONFIG`), core's plugin configuration |
| `src/rules/` | page checks, crawler policy, duplicates, write hints on SEO and alt texts, the overview panel, the previews, the llms.txt switch |
| `src/rule-sets.ts` | the audit rules and write hints of every family, joined (the validator allows imports into the same folder or below only) |
| `src/schema/` | schema mapping, the nodes per page type, the news and video sitemap entries, the structured data checks |
| `src/topics/` | the page index, topic terms, term merging, link suggestions, the backlink rule and the topic hint |

A feature adds files of its own and one entry in each list it uses.

### The audit runner

`checks/index.ts` holds the rule families. Since #1843 the page rules run
in the content-feed handler (`feed.ts`) on the audit and output facts of
each delivered page, and their findings are stored per page; the rules
across pages are the plugin's one whole-site call per Stage audit
(`siteAuditOperation`). The audit never calls the plugin for page checks.

## Checks and write hints (#1757)

The rules and their fix tools are listed in `docs/quality-checks.md`
("The seo plugin's checks"). The findings are objective: one `<h1>`, no
skipped heading level, alt text, link texts, placeholder text, share
image, duplicate titles and descriptions among indexable self-canonical
pages, a noindex page robots.txt hides, a crawler policy that contradicts
itself. Everything else is a write hint after the AI writes
(`writeHintsKinds`: modules, values, page SEO texts, media alt texts,
robots rules): result-list width in pixels (`rules/serp-width.ts`, Arial
widths at 20 / 14 px), a page unchanged for a year, a similar title, alt
text style.

## Crawler policy (#1758)

`plan_crawler_policy` turns a choice per purpose (search, AI answers,
training, user fetch) into the robots rules core accepts, from the
crawler table in `rules/crawler-table.ts` (each crawler with its operator,
purpose, robots token and a source). It writes nothing: the AI passes the
rules to `propose_set_site_seo`, the Owner approves the card, and the
card carries this plugin's caveats (a write hint of kind `robots_rules`):
robots.txt is a request, user fetches often ignore it, Google-Extended
and Applebot-Extended are no crawlers, a block shows only on the next
fetch. The Stage check `crawler-policy-contradiction` finds a policy that
refuses a use and lets its crawler in. Core's side (the training token,
Content-Signal, strict validation): `docs/dev/robots-rules.md`.

## Overview and previews (#1760)

- Admin panel `overview` (Plugins → SEO overview): every page with the
  title and description search engines get, where each comes from (#1752
  origins), robots, canonical and the last Stage's findings; filters by
  page type (`overview_page_types`), origin and finding; each row opens the
  page in the editor. Core's read is `pages_seo.overview`.
- Editor toolbar place `search-preview`: the shown page as a desktop and a
  phone result (cut at the same pixel widths as the hint) and as a shared
  link with its share image, from the chat's view of the page, plus
  prompts for the composer.
- Companion skills `seo-audit` and `crawler-policy` (`skills-checks.ts`).

## llms.txt (#1763)

Setting `llms_txt` (off by default, release scope: it goes live with the
Stage that builds it). The plugin's `agent_files` operation only answers
whether the file is wanted; core builds it from the indexing state
(`docs/dev/llms-txt.md`). The setting's description says it plainly:
Google needs no special file, and most sites that publish one get no
request for it.

## Tests

`bun run test` from the repository root runs `src/*.test.ts`. The
plugin-host suite checks the built definition through the disk-load
pipeline (`shipped-plugins-validate.test.ts`) and pins its public surface
(`public-surface.test.ts`: none).
