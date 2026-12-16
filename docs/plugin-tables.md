# Plugin tables, page data and mails (manifest format 2)

Epic #1893, parts B (#1895) and C (#1896). This page describes manifest
format 2: the manifest fields, the storage they create, the checks that
refuse a wrong declaration, the hooks, the AI tool inputs, the migrations
and where the code lives.

The SDK holds the types and checks, plugin-sandbox the DDL emitter,
shared the constants and the tool input schemas, plugin-host the hook
registries. The loader provisions a plugin's `tables`; the collect,
publish now, the door and retention run over them; visitor operations
and the core blocks work over them; data imports write into them
(§2.6–§2.11). How page data is read (declared sources, regions, module
templates) is in [plugin-page-data.md](./plugin-page-data.md).

## 1. Manifest format 2

Every manifest declares `manifestFormat: 2`; it is required (#1895). A
manifest of format 1 (no `manifestFormat`, or `1`) gets one issue,
nothing else: "manifest format 1: rebuild this plugin against the
current @caelo-cms/plugin-sdk, which writes manifest format 2". The
fields format 1 used are refused one by one, each with its next step:
`schema`, `adminSchema`, `tableKinds`, `visitorProjection`, the
manifest-level `indexes` and `workers[].publicDatabases` (`z.never`),
and the `cms_admin_schema` capability (a plugin's own tables need no
grant). A public run's `of` and the `form-fields` check are refused the
same way (`plugin-sdk/src/public-run.ts`). `mailTemplates` is refused
(#1896): mails are declared in `mails`. `hasStaticRender` and
`bakedData` are refused (#1895): page data is a declared list source and
a module template ([plugin-page-data.md](./plugin-page-data.md)).

| Field | SDK file | Check |
|---|---|---|
| `tables` | `plugin-sdk/src/tables.ts` | `checkTables` |
| `listSources[]` with `from` | `plugin-sdk/src/page-data.ts` | `checkDeclaredSources` |
| `moduleTemplates` | `plugin-sdk/src/page-data.ts` | `checkModuleTemplates` |
| `mails` | `plugin-sdk/src/mails.ts` | `checkMails` |
| config leaf `type: "emails"` | `plugin-sdk/src/config.ts` | `checkLeaf` |

The format check runs first (`manifestFormatRefusal`, a gate in front of
the manifest body). `manifestFromDefinition` carries every field from the
plugin definition into the manifest.

Run references (`aiReadableTables`, `linkResolveReads`,
`contentFeed.ownRows`, `contentFeed.goneFrom`, `renderOwnRows`,
`urlTables`, `consentProvider.policyVersion`) resolve against `tables`.
Their messages name the field they read.

**Stored format-1 artifacts.** A runtime-installed plugin an older release
approved as format 1 stops at its next load: the error is recorded as
the plugin's (`plugin_errors`, class `plugin`, no bug-intake report),
its status stays the Owner's (#1008), and the message names the rebuild
and `submit_plugin` (`ExternalDeclarationUnavailableError`). The
installation reviews and Settings → Plugins → Installations list such a
package as refused with the same text (`storedManifestOf`), and approving
it is refused. That includes a release approved before #1843 that still
declares `changeConsumer`, `pageOutputObserver` or
`auditFindingsOperation`: it is of format 1, so nothing of it runs (no
part of a release ever runs without the rest). A shipped plugin is
rebuilt with its release.

**Content-feed pages come in parts (S3, #1876).** A stage-feed page's
`output` and `audit` carry its own facts (its body, and everything of the
page as a whole); its layout's header, breadcrumb and footer facts come
once per call in `args.chrome`, named by `page.chrome`
([content-feed.md](./content-feed.md) "Chrome parts"). A plugin rebuilt
against this SDK compiles unchanged, but a handler that reads
`pages[].output.texts` or `.links` (or the audit's lists) as the whole
page no longer sees the chrome's. Such a handler calls
`withWholePages(args)` first (or `wholePageFacts(page, args.chrome)` per
page), which puts each page back as a whole-page read gives it. A
subscription that keeps the chrome apart declares `chrome: "items"`.
This needs #1944's plugin model: it is not cherry-picked to 0.12.x.

## 2. Tables

Each table is declared once. Its `direction` decides where its rows live
and who may write them.

```ts
tables: {
  submissions: {
    description: "What visitors sent through a form.",
    columns: { form_id: "uuid", answers: { fields: { … } }, contact: "email", status: "enum:new,spam" },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["form_id", "answers", "contact"] },
    team: { update: ["status"], delete: true },
    retention: { live: "365d" },
    dailyCap: 5000,
    indexes: [["form_id", "created_at"]],
  },
  recipients: {
    description: "Who gets a mail for each new message of a form.",
    columns: { form_id: "uuid", addresses: { list: "email", max: 5 } },
    direction: { adminOnly: { draft: false } },
    writes: "approved",
    indexes: [["form_id"]],
  },
}
```

### 2.1 Directions

| Direction | Draft | Admin twin | Outside twin (cms_public and staging) | Visitor role |
|---|---|---|---|---|
| `collect: { within }` | no | declared + host columns + `environment` | `visitors.insert` columns, claim columns | `INSERT(visitors.insert)`, `SELECT(id)` |
| `both: { within, checks }` | no | same as collect | visitor columns, checks, `caelo_rev`, `caelo_pending`, claim columns | `SELECT(id, checks)`, `INSERT`, `UPDATE(visitors.update)`, `DELETE` if declared |
| `publish: { when: "now", columns }` | no | declared + `environment` | `publish.columns` + `id` | `SELECT(id, columns)` |
| `publish: { when: "release", columns }` | yes | declared, branch-aware | none: frozen into `published_plugin_rows` | through the published reader |
| `adminOnly: { draft }` | as declared | declared | none | none |

A table without a draft is operational data: a write acts at once on the
main line, audited, without a snapshot, also from a chat. A table whose
every change must be a person's decision declares `writes: "approved"`
(§2.12).

`within` is at most 24 hours. The admin collects everything outside within
that time, so no visitor row stays outside longer.

### 2.2 Columns

| Type | Stored as | Notes |
|---|---|---|
| `uuid`, `string`, `text`, `int`, `bool`, `jsonb` | as today | `jsonb` is admin-written only |
| `timestamp`, `timestamp_nullable` | `timestamptz` | |
| `email` | text, at most 254, lowercase, `EMAIL_COLUMN_SQL_PATTERN` | |
| `hash` | text, `HASH_COLUMN_RE` | sha-256 hex or an argon2 PHC string |
| `enum:a,b` | text with a CHECK | |
| `ref:<table>[:cascade]` | uuid with a foreign key in the admin | refused on collect and both tables |
| `{ list: "string" \| "int" \| "uuid" \| "email", max, maxLength? }` | array with a size CHECK | `max` at most 100 |
| `{ fields: { table, key, definition, rowKey } }` | jsonb object, at most 64 KB | checked against a form definition |

A plugin never declares `id`, `created_at`, `environment` or a name that
starts with `caelo_` (`isPluginColumnName`). The host columns are in
`PLUGIN_TABLE_HOST_COLUMNS` (`shared/src/plugin-tables.ts`).

### 2.3 Checks and declaration rules

`checkTables` refuses:

- visitor columns of type `jsonb` or `ref:`;
- `visitors` on a table that is not collect or both; `visitors.update` or `delete` on a collect table;
- a collect or both table without `visitors`, `retention` or `dailyCap`;
- a check of type `string`, `text`, `email`, `fields`, `list` or `jsonb`;
- a check `{ until }` that does not name a timestamp column that is itself a check;
- `publish.columns` or `team.*` that name undeclared columns, and `team` on a table with a draft;
- `writes: "approved"` on a collect or both table, or on a table with a draft, and on any table of a plugin that offers no way to make the change (no tool with `approvalMode: "user-approval"` and no admin page) (§2.12);
- `retention` on a table without an environment, and `dailyCap` on a table that is not collect or both;
- a `fields` column whose definition table is not `publish release`, or whose key, definition or row key is not declared or published;
- indexes on `jsonb`, `list` or `fields` columns, a duplicate index, an index led by `id`, `unique` or `outside` where there is no outside twin, and `hash` with more than one column or with `unique`;
- `urlTables` that name anything but `adminOnly: { draft: true }` tables.

### 2.4 `dailyCap` and retention

`dailyCap` is a door limit. The gateway counts a table's
visitor inserts per environment and UTC day and refuses the insert beyond
the cap with a structured "too many today" error. Plugin health shows
`cap-reached` with the time. The admin still collects everything that is
outside.

The count lives in `plugin_table_door_counts` of each public database
(migration 1063): accepted, refused and the time the door closed, per
table and UTC day. The rate-limit buckets do not fit it: they count per
client from its first request. The count is one statement in the
insert's own transaction, so the cap holds under concurrent inserts and
a failed insert takes its count back. A refused insert writes nothing and
answers `TooManyToday` (HTTP 429). Like every visitor error, the answer
carries only the kind and the request id.

`retention.live` keeps live rows for a duration or `"forever"`. Staging
rows are deleted after `STAGING_RETENTION_DAYS` (7).

### 2.5 DDL

`plugin-sandbox/src/tables-schema.ts` emits the statements and grants.

- `adminTablesFromSpec` builds the admin twins in cms_admin `plugin_<slug>`.
  - Tables with an environment get `environment NOT NULL` with no default. An existing table gets the column from the legacy step first, filled `live` (§2.10).
  - Collect and both tables get `caelo_collected_at`. Every table gets `caelo_import_id`.
  - Tables without a draft get the `caelo_never_branched` constraint; a table with a draft has it dropped.
  - Automatic indexes: `(environment, created_at)`, ref columns, `caelo_import_id`, the branch index of a draft table, and one `caelo_src_<source>` index per declared source over the table.
- `outsideTablesFromSpec` builds the outside twins and the visitor grants.
  - A both table gets the `caelo_row_pending` trigger, which calls `public.caelo_plugin_row_pending()` (cms_public migration 1062).
  - Undeclared columns are dropped, so the legacy step copies old rows into the admin before it runs (§2.10).
- `declaredSourceRowPredicate` and `declaredSourceIndexColumns` are the row filter and index lead of the page-data reader (`plugin-host/src/page-data/read.ts`), so its reads hit the index.

### 2.6 Provisioning

The loader provisions a format-2 plugin's tables at every load
(`plugin-host/src/tables/provision.ts`), in this order:

1. The admin twins in cms_admin `plugin_<slug>`, journaled as `plugin_storage`.
2. The outside twins in cms_public and, where the admin reaches it, cms_public_staging.
3. The legacy step (§2.10), before any undeclared column is dropped.

The outside DDL never drops a table. A both table's `caelo_row_pending`
trigger calls `public.caelo_plugin_row_pending()` (migration 1062).

### 2.7 Collect

Code: `plugin-host/src/tables/collect.ts`, operations in `collect-ops.ts`.
One batch claims at most `COLLECT_BATCH_ROWS` (1000) rows outside, stores
them in the admin and releases the claim. A drain repeats batches until
the table is empty or its deadline passes.

- Every row from outside is untrusted. Each column is parsed against its declaration; a row that does not fit is dropped and counted.
- `created_at` is clamped to the window `within` allows. `environment` is the database the row came from, never a value of the row.
- A both row: a new id is inserted; an existing id gets only its `visitors.update` columns.
- After the collect only the checks of a both row are left outside.

It runs:

- **On read:** an admin read of a collect or both table from an owner panel, a chat or an approved call first collects one batch per environment. Render, feed and visitor calls never collect. A failed collect fails the read, loudly.
- **`ctx.adminQuery.collectNow(table)`** drains the table fully.
- **The tick** (`core:plugin-collect`, every 5 minutes, a 90-second slice) drains each table whose outside twin is due: at its last full drain plus `within` less 15 minutes. A table it could not finish goes first next time.

`plugin_collect_state` (migration 1175) keeps, per table and environment,
the last full drain, the backlog, today's counts, when the door closed and
the last error. Plugin health shows it (§2.9).

### 2.8 Publish

- **release:** the freeze builds the projection map from `tables` (`publish.when === "release"` and its `columns`, `releaseProjectionOf`, `migrations/src/public-projection.ts`). The gateway reads the rows through the published reader.
- **now** and the checks of **both** tables: a change-journal consumer per plugin (`publish-now:<plugin id>`, `tables/publish-now.ts`) brings each row's outside twin in its own environment up to date. A deleted admin row is deleted outside. The broker drains the consumer right after a write to such a table commits, before the write returns. The tick drains every plugin's consumer as the backstop.
- A both row a visitor changed since its last collect keeps the visitor's values of the checks visitors may update until the collect brings them in.
- **Check lifetimes:** a `row` check lives while the admin row does. A duration counts from `created_at`, `{ until }` up to that column. The tick expires them: an outside row whose checks all ran out is deleted, otherwise only the expired values become NULL.
- **Retention** (`core:plugin-retention`, daily): live rows past `retention.live`, staging rows after 7 days, soft-deleted rows after a day, and door counts of past days.

### 2.9 Visitor operations, blocks and health

**Reads.** A visitor run reads each table where its direction says: the
released rows for a publish release table (the published reader), the
outside twin for a publish now or both table (the gateway's handle on
them, `PublicRunContext.query`, which only the public side builds). A
run never reads a collect table, and no plugin code holds either handle:
a public operation is a declaration core runs (#1340).

**Run checks** (`plugin-sdk/src/public-run-tables.ts`, called by
`checkPublicSurface`):

- an insert goes into a collect or both table, and only into `visitors.insert` columns;
- a `list`, check or `onlyIf` source reads only the columns visitors can read: `id` plus `publish.columns`, or `id` plus the checks of a both table;
- `source.of` and `run.list.of` were removed: the direction decides;
- the `form-fields` check was removed: declare the answers column as `{ fields: … }`;
- `writes` names every table a run writes, and `reads` every table it reads. A table it writes is not read unless it is in `reads`.

At run time the host checks every insert value against its column kind and
a `fields` column against its released definition, before the database
sees it (`public-run-host.ts`).

**Blocks.** `PUBLIC_BLOCK_TABLE_CONTRACTS` names the tables, columns,
grants, outside indexes and mails each core block needs; the lint names
what a plugin's table lacks.

- `visitor-auth.*` (`public-blocks/visitor-auth-tables.ts`): `auth_config` (publish release), `accounts`, `sessions`, `reset_tokens`, `verification_tokens` and `login_throttle` (both tables). An account is found by `email_hash` only; the address goes to the admin with the next collect. The security primitives are the #1334 ones, moved unchanged into `visitor-auth-core.ts` (maintainer approval of 2026-12-02, E5). The format-1 forms of this block and of the double opt-in are gone (#1896): a format-1 manifest that names one is refused.
- `double-opt-in.subscribe` / `.confirm` (`public-blocks/opt-in-tables.ts`): one both table with `email`, `email_hash`, `confirm_token_hash`, `confirm_expires_at` and `confirmed_at`. The token is stored only as its hash, so a repeated sign-up issues a new one and the earlier link stops working.
- `mail.unsubscribe` (`public-blocks/mail-blocks.ts`): sets the column of the row the host-signed token names. `comment-thread.read` was removed (#1895): comments are page data.

A block's mails must be declared `on: { send: true }, to: { recipient: true }`.
A block does not send them itself: it names each one on the visitor-write
hook event (`blockMails`: mail, address and the token a link carries), and
the mail hook sends them (§6).

**Site assistant questions.** An `ai-chat` operation may declare
`questions: { table, onlyIf?, drop? }`. The gateway inserts each question
into that collect table (a `question` column visitors insert, and `lang`
when declared) while it answers the turn: through the Owner's released
switch, the drop patterns and the table's door
(`tables/visitor-question.ts`). The answer never waits for it.

**Health.** `list_plugins`, `get_plugin` and Settings → Plugins show, per
collect or both table and environment, a failed collect, rows still
outside after the last run, and when the door closed in the last 24 hours.

**Panels.** A table section over a collect or both table declares
`environments: { arg }`. The generic renderer marks each staging row "Test
data" and adds a Live/Test filter whose choice goes to `arg`. A Stage does
not clear the staging rows: retention deletes them after 7 days.

### 2.10 Legacy data

A one-time step in the loader moves format-1 data
(`tables/legacy.ts`, `tables/legacy-history.ts`, `tables/block-legacy.ts`). It does nothing once done.

- **Before the admin DDL**, an existing admin table that now needs `environment` gets the column, filled `live`. A table that loses its draft has its branch rows moved to the main line, so the never-branched constraint can hold.
- **Old inbox and visitor-state tables keep their history.** After the admin DDL and before the outside DDL, every collect or both table whose old table of the same name has not been altered yet (no `caelo_claim`) has its rows copied straight into the admin twin by id, in each public database. The collect is not used: its window would date a months-old row to the update, and the outside DDL drops every column visitors never wrote. Each copied row keeps:
  - its time as `created_at`: the old `created_at`, or, where format 1 gave the table none, its one `timestamp` column (`timestamptz NOT NULL DEFAULT now()`, the time format 1 wrote the row: forms' and comments' `submitted_at`). A time in the future, or a table with no such column, gives the copy's time;
  - every declared column the old table has, also those only the team wrote (forms' `status`, comments' `status`, `submitted_at` and `parent_id`);
  - `environment` from the database it came from: the staging database's rows are test data, as the collect marks them, and go after the staging retention.

  Every value is untrusted (#635) and checked against its declared column, as the collect checks it. A row whose visitor or check value does not fit is dropped and counted, as the collect drops it (ratings' votes on a page key that is no page id, a consent record whose `granted` is no list). A value of a column visitors never wrote that format 2 cannot hold is cleared and counted: NULL, or the row's time for a required `timestamp`. That is how an old status `new` (forms) or `pending` (comments) arrives: format 2 reads NULL as new. A column the old table lacks gets the same value.

  A collect table's rows are then deleted from the old table (the dropped ones too), and the outside DDL alters an empty table. A both table's rows stay outside, because they hold the check values the gateway reads; the outside DDL marks them pending, and the collect brings in only what visitors may change, so the copied time stays. Rows are deleted only after the admin holds them, so a load that stopped part way is finished by the next one without duplicates.
- **A list column format 1 kept as jsonb** (consent's `granted`) is converted to the declared array type on every outside twin, before the outside DDL, which never changes a column's type: a new column with the declared CHECK, filled from the jsonb array where every element and the list fit (else NULL), the old column dropped, in one transaction. Without it the gateway, which binds the declared `text[]`, could store no decision after the update.
- Old public tables that now live in the admin are copied in once, validated as untrusted, then dropped.
- An old public table that now publishes with the release (`publish: { when: "release" }`) was what visitors read. Before it is dropped, its rows are carried into the release state each public database serves (the frozen state its pointer names): the live database's rows into the live state, the staging database's into the staging state (when both serve one state, live's rows win). The drain then publishes that state, so visitors are served as before the update until the next Publish live replaces it. No pointer moves and nothing is frozen; it is the one write to a frozen state after its freeze, and it adds only rows that were live already (auth's `auth_config`).
- Rows core holds for a plugin (`plugin_legacy_rows`, migration 1176) are drained into its table. A row's `caelo_import_id` in its values carries over, so imported comments keep following their import's release (§2.11). A row from a public table never brings one.
- **visitor-auth:** after the outside DDL, `public_users`, `visitor_sessions`, `password_reset_tokens` and `email_verification_tokens` move into `accounts`, `sessions`, `reset_tokens` and `verification_tokens` by id, with their `created_at`, in each public database. An account's `email_hash` is its #1334 `email_key`, or the hash of its normalised address for an older account, so it can still log in. Before the old rows are deleted, the moved ones are copied into the admin twins as the history copy copies an old row, so an account keeps when it signed up (the Accounts panel's date); a load that stopped part way copies them again by id. A login throttle row gets its `expires_at`.
- **double-opt-in:** format 1 kept a 64-bit address hash and the address as typed. Before the history copy, every row of a subscriber table still in format-1 shape that has its address gets the SHA-256 of the normalised address the format-2 block looks up, and the normalised address where the format-2 `email` column takes it (the collect would drop an address with a capital letter). The copy therefore takes the hash the gateway reads: a team change publishes the admin's check values outside. A pending confirmation link from format 1 stops working (format 1 stored the raw token).
- A row the new table refuses (an address its CHECK refuses, a second spelling of one address) stays in the old table, is counted and logged. The old table is dropped only when it is empty.

### 2.11 Imports

A data import (docs/data-imports.md) writes into a format-2 plugin's tables through its kind's `apply` operation. Core calls it with `PluginInvocation.importId`; in that call (`tables/imports.ts`):

- `insert` and `insertMany` write on the main line, stamped with `caelo_import_id`, without branch, lock or snapshot, also from a chat. A row may name its `id` (the import's `rowId`); inserting it again replaces the import's own row. Every other write is refused.
- A `publish now` or `both` table takes no imported row: its rows reach visitors without a release. Collect, publish-release and `adminOnly` tables take them.
- The database checks the import: the plugin's, release `stage`, neither shipped nor undone.

Every read applies `importedRowShownSql` (`import-rows.ts`) to stamped rows: the handle's reads by the call's view (`importViewOfTableRead`: a build's render what the build carries, a Stage's content feed that Stage, every other call the editors' draft), the release freeze by the run it freezes, and the page-data reader by its view. A rollback therefore takes imported rows back with the release. Undo before any build removes the stamped rows from every table of the plugin (`plugin_tables.remove_import_rows`); undo after one leaves them for the reads to hide.

### 2.12 Writes a person approves

`writes: "approved"` says that every change of a table is a person's
decision: who receives visitors' messages, say, where a wrong address hands
visitor data to a stranger. The plugin only declares it; the host holds
every plugin to it, so a plugin carries no origin check of its own
(`plugin-host/src/tables/approved-writes.ts`).

- **Who writes.** The storage handle takes a write only from a call a
  person approved on its card in the chat (origin `approved`, a tool with
  `approvalMode: "user-approval"`) or from the plugin's admin page
  (`owner-panel`). It refuses every other origin: a chat (the AI acting
  alone), a worker, a batch job, the content feed, a render, a visitor and
  `system`. A data import is refused from every origin, the Owner panel's
  too.
- **Every method.** `insert`, `update`, `updateMany`, `delete`,
  `compareAndSwap`, `upsert`, `insertMany`, `upsertMany` and `deleteMany`,
  in-process, from the Deno sandbox, from a batch job (each call is a
  report the admin answers with the same handle) and from the content feed
  (a Stage's answer rows are refused already when they are kept).
- **Why `system` is refused.** The host's own steps never write through
  the handle: the legacy step, the drain of `plugin_legacy_rows`,
  uninstall, the collect, publish now, retention and the removal of an
  import's rows run their own operations. A `system` call that reaches
  the handle is the plugin's own code acting for nobody: its setup
  (`onActivate`), a prompt-context or consent hook.
- **Where it fits.** Only on tables without a draft that visitors do not
  write: `adminOnly: { draft: false }` and publish `now`, where a write
  acts at once. Visitors write collect and both tables outside, and a
  table with a draft changes again by an undo, a revert or a branch merge,
  without asking. Page addresses have their own gate (`urlTables`).
- **A way to ask.** The plugin offers an approval-gated tool or an admin
  page that makes the change; a draft content feed does not own the
  table's rows without `keepWhenGone` (the end of a pass would delete
  them on its own).
- **The error** names the call, the table, the refused origin and the
  next step: the plugin's approval-gated tools by name and its admin
  pages by title and address. Nothing is written.
- **What the Owner reads.** The declaration is part of the manifest and its
  digest. A release's manifest changes list "Tables only a person's
  approval changes" on their own line (a table that loses it shows as
  removed), and the pinned public surface names the tables.

The forms plugin declares it on `form_notifications`: the AI asks with
`set_form_notifications` (approval-gated), the Owner's panel writes with
`set_form_notifications_panel` and `clear_form_notifications`.

### 2.13 Tables an external source fills

A plugin with the `external_data` grant can have Caelo keep a table equal to a document on another website (`externalSources`, #1990, [plugin-external-sources.md](./plugin-external-sources.md)). Such a table is `adminOnly` or `publish` with `when: "release"`, has an index that leads with the source's key column, and is written by the source alone: the storage handle refuses every other write of it, an import's included, because the next fetch would undo the write without anyone noticing. The plugin's operation never writes it either: it answers rows, and the host's `plugin_storage.sync_rows` writes the difference.

## 3. Page data: declared list sources

A list source with `from` is data, not code. No plugin code runs when it
is read.

```ts
listSources: [{
  name: "approved_comments", label: "Comments", description: "Approved comments of the page.",
  from: { table: "comments", key: { page: "page_id" }, where: { status: "approved" },
          order: [{ column: "created_at", dir: "desc" }], max: 100 },
  fields: { author: { column: "author", type: "text", label: "Author" } },
}]
```

- `key` is `{ page }`, `{ group, page }` or `"site"`. A page column is `uuid` or `ref:pages`.
- `where` holds constants only, checked against the column type.
- `when: { config, equals }` is evaluated at build time.
- `order` has at most `DECLARED_SOURCE_MAX_ORDER` (3) columns; the host adds `id` as the tie-break.
- `max` is 1 to `DECLARED_SOURCE_MAX_ROWS` (500).
- `from: { config }` makes one site-wide entry from config leaves.
- `fields` shows a column (`text`, `number`, `boolean`, `date`), a page link or "is the current page". A field never shows an `email` or `hash` column.

The `list_sources` capability is still requested. `codeListSources` and
`declaredListSources` split the array; only code sources need
`listSourcesOperation`.

### 3.1 Regions

Only sources over tables without a draft, and without `when`, get regions
in the built page, and only for a top-level section in element content
(how they are made, stored and refreshed:
[plugin-page-data.md](./plugin-page-data.md) §2 and §3).

```
<!--caelo-src:<slug>:<source>:<pageId>:<tplHash>-->…<!--/caelo-src:<slug>:<source>:<pageId>-->
```

`tplHash` is 16 lower-case hex digits. The helpers live in
`shared/src/plugin-tables.ts`: `sourceRegionStart`, `sourceRegionEnd`,
`wrapSourceRegion`, `findSourceRegions`, `replaceSourceRegions` and
`neutraliseSourceMarkers`. Text that did not come from the template engine
is neutralised (`<!--caelo-src:` becomes `<!-- caelo-src:`), so it can
never open or close a region. The first matching end marker closes a
region; a start marker without an end marker is skipped.

## 4. Module templates

`moduleTemplates` (at most 10 per plugin) ship ready-made modules: name,
description, kind, `html` (64 KB), `css` (32 KB), optional `js` (32 KB),
`fields`, the plugin `sources` they read, and optional `pageTypes`.

`checkModuleTemplates` refuses duplicate names and fields, sizes over the
limits, a list field fed by a plugin source that is not in `sources`, a
source the plugin does not declare, and duplicate page types.

`insert_module_template` copies a template into the module library and can
place it in the same call. The copy belongs to the site; a newer version is
offered, never forced. A template must also pass the checks
`modules.create` runs before its plugin runs
([plugin-page-data.md](./plugin-page-data.md) §4).

## 5. Mails

`mails` declares every mail a plugin sends. The `email` capability,
`requires: ["email"]` and a daily cap,
`capabilityConstraints.email.maxDailySends` (1 to 100,000, #1735), are
needed: the Owner approves the cap with the artifact and the admin's
ledger holds the plugin to it, or to a lower cap the Owner sets at
Settings → Plugins ([dev/mail.md](./dev/mail.md)).

- `on`: `{ insert: table, unless? }`, `{ operation }` or `{ send: true }`.
- `to`: `{ team: leaf }` (a config leaf of type `emails`, or a table lookup), `{ field }`, `{ request }` or `{ recipient: true }` (only with `send`). A team lookup never reads a collect or both table: a visitor would choose the recipients.
- `replyTo` and `rowValues` only for team mails. A `rowValues` switch reads a `bool` column.
- `link` names a public write operation whose input requires `token`.
- `template`: `subject`, `text[]` and optional `html` (`MAIL_HTML_MAX_BYTES`, 100 KB).
- `values`: send-time slots, only with `on: { send: true }`.

Placeholders are `{{site.name}}`, `{{site.url}}`, `{{link.url}}`,
`{{mail.unsubscribe_url}}`, `{{row.<column>}}`, `{{values.<name>}}` and
`{{visitor_input}}`. Only a team mail with `rowValues` may use `row.*` or
`visitor_input`: they carry visitor content, which never goes to a visitor
address. `link.url` needs `link`; `mail.unsubscribe_url` needs the plugin's
`mailUnsubscribe` and a `recipient` mail. Triple braces are refused.

The config leaf `type: "emails"` holds up to 10 addresses, unique ignoring
case. It must have `scope: "release"` and is never visitor-visible.

Who sends which mail, how the site's frame and templates are released,
the caps and the gateways' keys: [dev/mail.md](./dev/mail.md). The
shipped plugins' declarations are in `packages/plugins/<slug>/src/mails.ts`
(forms, comments, newsletter, auth).

## 6. Hooks

Two registries keep the after-success work out of the dispatcher. Each
name has one owner: registering another function under a taken name
throws; registering the same function again does nothing.

- **`plugin-host/src/operation-hooks.ts`** runs after a plugin operation succeeded in the admin (`dispatch.ts`). A failed hook is recorded under the plugin (`plugin_errors`) with the text it threw; the caller still gets the success. The admin registers its mail sender as the `mail` hook (`apps/admin/src/hooks.server.ts`): it sends the team mails declared `on` the operation, never for a render, feed, batch or chat call ([dev/mail.md](./dev/mail.md)). Page data needs no hook: the change journal tells the admin which pages a row change touches ([plugin-page-data.md](./plugin-page-data.md)).
- **`plugin-host/src/visitor-write-hooks.ts`** runs on the gateway after a visitor's public write stored a row or ran a block, before the answer (`public-run-host.ts`). A honeypot, an `onlyIf` switch or a `drop` pattern stores nothing and fires nothing. A failed hook is logged and returned; the visitor's answer never changes. The gateway registers its mail sender here as the `mail` hook (`apps/api-gateway/src/server.ts`); its sends share a 5-second bound. The event carries `blockMails`: the mails a format-2 block asked for, each with its address and the token its link carries. The sender sends exactly these and signs each link over the token, the operation and the environment ([dev/mail.md](./dev/mail.md)).

## 7. AI tool inputs

The input schemas live in `shared/src/ai-tools.ts`. They are flat strict
objects; cross-field rules are refinements with messages that name the
missing part.

| Tool | Schema | Area |
|---|---|---|
| `insert_module_template` | `insertModuleTemplateToolInput` | module templates |
| `list_module_templates` | `listModuleTemplatesToolInput` | module templates |
| `get_mail_design` | `getMailDesignToolInput` | mail |
| `set_mail_frame` | `setMailFrameToolInput` | mail |
| `set_mail_templates_many` | `setMailTemplatesManyToolInput` | mail |
| `preview_mail` | `previewMailToolInput` | mail |
| `send_test_mail` | `sendTestMailToolInput` | mail |
| `propose_set_gateway_mail` | `proposeSetGatewayMailToolInput` | mail |

## 8. Migrations

| Database | Numbers | Area | Content | Type |
|---|---|---|---|---|
| cms_admin, cms_public | 1030–1039 | release pre-approval (#1894) | approving a release's plugin changes before it installs | expand |
| cms_admin | 1040–1041 | reserved for PR #1898 | | |
| cms_public | 1062–1065 | tables | the `caelo_plugin_row_pending` trigger function (1062), `plugin_table_door_counts` (1063) | expand |
| cms_public | 1066–1071 | mail | `gateway_mail_deliveries` (1066), the gateways' mail settings, `published_mail_frame` and `published_staging_mail_team` (1067) | expand |
| cms_public | 1072–1075 | removals | drop `mail_outbox` (1072), `published_comments` and its generations (1073), `gateway_plugin_op_events` (1074), comments 1.x's `comment_meta` (1075) | contract |
| cms_admin | 1175–1176 | tables | `plugin_collect_state` (1175), `plugin_legacy_rows` (1176) | expand |
| cms_admin | 1177–1178 | page data, module templates | `deploy_source_templates`, `deploy_source_regions` and `plugin_data_stale_pages.source` (1177), module provenance (1178) | expand |
| cms_admin | 1179–1183 | mail | `themes.mail_frame` (1179), `gateway_mail_config` (1180), ledger columns (1181), each plugin's daily mail cap (1182), the Owner's lower mail cap per plugin (`plugin_mail_caps`, 1183, #1735) | expand |
| cms_admin | 1184–1187 | removals | `comment_archive` into `plugin_legacy_rows`, then drop it (1184); drop `static_bakes`, the hint watermark and the bakes' stale marks (1185); drop `mail_delivery_caps.staging_per_hour`, the `core:mail-outbox` task row and site-search 1.x's `public_settings` (1186); retire the `cms_admin_schema` grant receipts and pending revocations (1187) | contract |

The cms_admin files sit above 1174 because v0.12.28 shipped cms_admin 1140
before they were released: a migration numbered below a released one would
run before it on a fresh install and after it on an upgraded one, and the
release cut refuses that.

The staging database runs the cms_public files. Plugin twin tables are
provisioned by the loader, not by migrations.

## 9. Where the code lives

| Area | Code |
|---|---|
| Tables | plugin-sandbox `tables-schema.ts`, `schema.ts` and `validate.ts`; plugin-host `tables/*`, storage, capabilities, loader, `public-run-host.ts`, the public contract and `public-blocks/*`, `published-state.ts`; SDK `tables.ts`, `public-run.ts`, `public-surface.ts`; the collect and retention tasks |
| Page data and module templates | SDK `page-data.ts`; plugin-host `page-data/*`, `list-sources.ts`, `render-points.ts`; the shared template engine and preview; the static generator's page batch; admin-core `plugin-data/*`, `ops/content/module-templates.ts` and the module template tools |
| Mail | SDK `mails.ts`, `mail-links.ts`; plugin-host `mail/*`, `email-handle.ts`; the gateway's `mail/*`; admin-core `email/*`, the mail operations and tools; provisioning; each plugin's `mails.ts` |
| Plugins | `packages/plugins/<slug>/` |
