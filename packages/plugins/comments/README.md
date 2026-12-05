# Comments

Moderated visitor comments under pages. Manifest format 2 (epic #1893); see
[`docs/plugin-tables.md`](../../../docs/plugin-tables.md) and
[`docs/plugin-page-data.md`](../../../docs/plugin-page-data.md) for the
mechanisms it uses.

## How a comment travels

1. **A visitor sends it.** The comment form posts to the declared public
   operation `submit` (proof-of-work bound to `comments.submit`, honeypot,
   10 calls a minute per address, the table's daily cap). The gateway
   writes page, name and text into the outside twin of the `comments`
   collect table, nothing else.
2. **The admin collects it** within the hour (`within: "1h"`), from the live
   and the staging site. A comment from the staging site is test data:
   marked "Test data" in the panel, never shown on a page, deleted after
   7 days.
3. **The team moderates it** in Comments (permission `plugins.approve`) or
   through the chat (`list_pending_comments`, `moderate_comment`,
   `bulk_moderate_comments`, `ai_moderate_comment`). `status` is empty while
   a comment waits, then `approved`, `rejected` or `spam`. Visitors never
   write `status`: a compromised gateway cannot approve its own comment.
4. **The page shows it.** `approved_comments` is a page-keyed list source
   over the table (approved, newest first, at most 200 per page: the newest
   10 open, the older ones in a `<details>`, all in the HTML). The build
   renders it into every page that carries the comments section, and the
   plugin-data tick re-renders that region when a decision changes it, so
   an approval reaches the live page within minutes without Publish live.
5. **The team can answer.** A team post is a comment the team writes from
   the admin: the moderation panel's "Write as the team" form or the chat
   tool `post_team_comment` (operation `post_team`; the page is named by id
   or by words through `pages.search`). It goes straight into the table,
   approved, with `team_post` set and `posted_by` naming who wrote it, never
   through the outside twin, and the template shows it with a team badge
   (`team_label`). Visitors never write these two columns.
6. **The team hears about it.** The `new_comment` mail goes to the
   addresses in the `notify` setting (type `emails`, released with Publish
   live; changing it needs the Owner's approval) for each comment that
   waits, with its text marked as visitor input. The host sends it; at most
   500 mails a day.

## What the AI does

The skill `comments-setup` teaches the AI to copy the module template
`comment-section` with `insert_module_template` and place it on the pages
that should have comments (a template or layout placement covers every page
of a kind). The copy is the site's own module: the AI words its fields in
the site's language and adapts its look. The write hints
(`writeHintsOperation`, module writes) and the Stage check
`plugin-module-contract` name what a changed copy broke.

The template's contract (`src/data.ts`, `src/runtime.ts`):

- two windows over the source at the top level of the module, in element
  content: `{{#approved_comments.first_10}}` (the newest, open) and
  `{{#approved_comments.after_10}}` (the older ones, inside `<details>` with
  the `older_label` summary), each with its
  `{{#approved_comments}}…{{/approved_comments}}` loop over `author_name`,
  `content` and `submitted_at` (`{{submitted_at.formatted}}` is the date in
  the site's language). A copy may show more or fewer open by changing both
  numbers alike; the write hints say when windows leave comments out;
- `form[data-comment-form][data-page-id="{{page.id}}"]` (hidden until the
  runtime can send it) with fields `authorName` and `content`, a submit
  button and `[data-comment-status]` holding `[data-comment-busy]`,
  `[data-comment-sent]` and `[data-comment-error]`.

The runtime (`clientFiles`, every page) only drives that form: it solves the
proof-of-work, shows the busy message while it runs, adds the honeypot and
shows the outcome. It reads no comments.

## Imports

The import kind `comments` takes approved comments of another site
(WordPress, Disqus). `apply_comment_import` writes them into the same table
as approved comments with their original date in `submitted_at` and their
parent in `parent_id`; the storage handle stamps them with the import, so a
page shows them only once the import is released, and undoing the import
removes them. Text with HTML tags is refused.

## Data from comments 1.x

- Comments of the old public inbox are copied straight into the admin table
  by the loader's legacy step (the table keeps its name), each with its
  original time, its status (an old `pending` arrives as waiting), its
  `submitted_at` and its `parent_id`; the staging database's ones arrive as
  test data. A row the new table cannot hold is dropped, counted and logged.
- Approved comments lived in core's comment archive (`comment_archive`,
  retired with #1895). The contract
  migration 1076 copies them into `plugin_legacy_rows` (table `comments`,
  values named like the columns, plus `created_at` and `caelo_import_id`; a
  team post keeps `team_post` and `posted_by`), and the loader drains them
  into the table on the first load.
- A module that still carries `data-caelo-plugin="comments"` shows nothing.
  The Stage audit names each placed one (`comment-section-outdated`, an
  error, so Publish live waits) with the pages, layouts or modules that
  show it; the write hints and the skill tell the AI to replace it with a
  copy of the template in the same place and remove the old module. The
  audit (`siteAuditOperation`, `src/outdated-markup.ts`) reads the modules
  and where the matching ones show through `cms_admin`, held to exactly
  `modules.list` and `modules.list_usage` by its
  `capabilityConstraints.cms_admin.operations`.

## Behaviour changes from 1.x

- A page shows its newest 200 approved comments; there is no "older
  comments" button any more.
- Dates render in the site's language.
- The section's words are module fields, not site texts.
