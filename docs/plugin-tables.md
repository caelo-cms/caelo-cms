# Plugin tables, page data and mails (manifest format 2)

Epic #1893, parts B (#1895) and C (#1896). This page is the contract the
work packages build on. It names the manifest fields, the storage they
create, the checks that refuse a wrong declaration, the hooks, the AI tool
inputs, the migration numbers and who owns which file.

**State on `epic/1893-bc`.** The shared contract commit (C0) ships the SDK
types and checks, the DDL emitter, the shared constants, the hook
registries and the tool input schemas. The runtime lands with the
packages: until package A wires the emitter into the loader, a format-2
manifest passes every check but the host provisions no `tables`.

## 1. Manifest format 2

A plugin declares `manifestFormat: 2` to use `tables`, `mails`,
`moduleTemplates` or a declared list source. Without it, any of these
gets one issue: "set manifestFormat: 2".

With format 2, the format-1 fields are refused, each with its next step:
`schema` (when not empty), `adminSchema`, `tableKinds`,
`visitorProjection`, the manifest-level `indexes`, `hasStaticRender: true`,
`bakedData`, `mailTemplates`, `workers[].publicDatabases` and the
`cms_admin_schema` capability. Own tables need no grant.

Package D makes `manifestFormat` required and removes the old fields from
the SDK.

| Field | SDK file | Check |
|---|---|---|
| `tables` | `plugin-sdk/src/tables.ts` | `checkTables` |
| `listSources[]` with `from` | `plugin-sdk/src/page-data.ts` | `checkDeclaredSources` |
| `moduleTemplates` | `plugin-sdk/src/page-data.ts` | `checkModuleTemplates` |
| `mails` | `plugin-sdk/src/mails.ts` | `checkMails` |
| config leaf `type: "emails"` | `plugin-sdk/src/config.ts` | `checkLeaf` |

`checkManifestFormat` runs first. `manifestFromDefinition` carries all new
fields from the plugin definition into the manifest.

Run references (`aiReadableTables`, `linkResolveReads`,
`contentFeed.ownRows`, `contentFeed.goneFrom`, `renderOwnRows`,
`urlTables`, `consentProvider.policyVersion`) resolve against `tables` in
format 2 and against `adminSchema` in format 1 (`adminTablesOf`). Their
messages name the field they read.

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
main line, audited, without a snapshot, also from a chat.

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
- `retention` on a table without an environment, and `dailyCap` on a table that is not collect or both;
- a `fields` column whose definition table is not `publish release`, or whose key, definition or row key is not declared or published;
- indexes on `jsonb`, `list` or `fields` columns, a duplicate index, an index led by `id`, `unique` or `outside` where there is no outside twin, and `hash` with more than one column or with `unique`;
- `urlTables` that name anything but `adminOnly: { draft: true }` tables.

### 2.4 `dailyCap` and retention

`dailyCap` is a door limit (amendment 2). The gateway counts a table's
visitor inserts per environment and UTC day and refuses the insert beyond
the cap with a structured "too many today" error. Plugin health shows
`cap-reached` with the time. The admin still collects everything that is
outside.

`retention.live` keeps live rows for a duration or `"forever"`. Staging
rows are deleted after `STAGING_RETENTION_DAYS` (7).

### 2.5 DDL

`plugin-sandbox/src/tables-schema.ts` emits the statements and grants.

- `adminTablesFromSpec` builds the admin twins in cms_admin `plugin_<slug>`.
  - Tables with an environment get `environment NOT NULL` with no default, so a legacy table fails loudly until package A has migrated it.
  - Collect and both tables get `caelo_collected_at`. Every table gets `caelo_import_id`.
  - Tables without a draft get the `caelo_never_branched` constraint; a table with a draft has it dropped.
  - Automatic indexes: `(environment, created_at)`, ref columns, `caelo_import_id`, the branch index of a draft table, and one `caelo_src_<source>` index per declared source over the table.
- `outsideTablesFromSpec` builds the outside twins and the visitor grants.
  - A both table gets the `caelo_row_pending` trigger, which calls `public.caelo_plugin_row_pending()`. Package A's migration 1062–1065 creates that function.
  - Undeclared columns are dropped, so package A copies legacy rows in before it runs.
- `declaredSourceRowPredicate` and `declaredSourceIndexColumns` are the reader's row filter and index lead. Package B's reader uses the same ones, so its reads hit the index.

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

Only sources over tables without a draft get regions in the built page.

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
offered, never forced.

## 5. Mails

`mails` declares every mail a plugin sends. The `email` capability,
`requires: ["email"]` and a daily cap,
`capabilityConstraints.email.maxDailySends` (1 to 100,000, #1735), are
needed: the Owner approves the cap with the artifact and the admin's
ledger holds the plugin to it ([dev/mail.md](./dev/mail.md)).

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

- **`plugin-host/src/operation-hooks.ts`** runs after a plugin operation succeeded in the admin (`dispatch.ts`). A failed hook is recorded under the plugin (`plugin_errors`) with the text it threw; the caller still gets the success. The baked-data re-bake marks moved here (`baked-data-operation-hook.ts`, registered in `bootstrap()`). Package B replaces them with the page-data marks. Package C registers the admin's mail sender as the `mail` hook: it sends the team mails declared `on` the operation, never for a render, feed, batch or chat call ([dev/mail.md](./dev/mail.md)).
- **`plugin-host/src/visitor-write-hooks.ts`** runs on the gateway after a visitor's public write stored a row or ran a block, before the answer (`public-run-host.ts`). A honeypot, an `onlyIf` switch or a `drop` pattern stores nothing and fires nothing. A failed hook is logged and returned; the visitor's answer never changes. Package C registers the gateway's mail sender here; its sends share a 5-second bound, and an operation that runs a core block sends its own mails with `ctx.email.send({ mail, to, token })` instead ([dev/mail.md](./dev/mail.md)).

## 7. AI tool inputs

The input schemas live in `shared/src/ai-tools.ts`. They are flat strict
objects; cross-field rules are refinements with messages that name the
missing part.

| Tool | Schema | Package |
|---|---|---|
| `insert_module_template` | `insertModuleTemplateToolInput` | B |
| `list_module_templates` | `listModuleTemplatesToolInput` | B |
| `get_mail_design` | `getMailDesignToolInput` | C |
| `set_mail_frame` | `setMailFrameToolInput` | C |
| `set_mail_templates_many` | `setMailTemplatesManyToolInput` | C |
| `preview_mail` | `previewMailToolInput` | C |
| `send_test_mail` | `sendTestMailToolInput` | C |
| `propose_set_gateway_mail` | `proposeSetGatewayMailToolInput` | C |

## 8. Migration numbers

| Database | Numbers | Package | Content | Type |
|---|---|---|---|---|
| cms_admin, cms_public | 1030–1039 | part A (#1894) | its own PR | |
| cms_admin | 1040–1041 | PR #1898 | | |
| cms_admin | 1042–1049 | A | `plugin_collect_state`, `plugin_legacy_rows`, consumer rows | expand |
| cms_admin | 1050–1055 | B | `deploy_source_templates`, `deploy_source_regions`, module provenance, `plugin_data_stale_pages.source` | expand |
| cms_admin | 1056–1061 | C | `themes.mail_frame`, `gateway_mail_config`, ledger columns | expand |
| cms_public | 1062–1065 | A | the `caelo_plugin_row_pending` trigger function | expand |
| cms_public | 1066–1071 | C | `gateway_mail_deliveries`, mail settings, `published_mail_frame`, `published_staging_mail_team` | expand |
| cms_public | 1072–1075 | D′ | drop `mail_outbox`, `published_comments`, `gateway_plugin_op_events.page_id` | contract |
| cms_admin | 1076–1079 | D′ | `comment_archive` into `plugin_legacy_rows`, drop `static_bakes` and hint state | contract |

The staging database runs the cms_public files. Plugin twin tables are
provisioned by the loader, not by migrations.

## 9. Who owns what

| Package | Owns |
|---|---|
| A: tables | `tables-schema.ts`, `schema.ts` and `validate.ts` of plugin-sandbox; plugin-host `tables/*`, storage, capabilities, loader, `public-run-host`, public contract and blocks, published state; SDK `public-run.ts`, `public-surface.ts`; the collect and retention tasks |
| B: page data and module templates | plugin-host `page-data/*`, list sources, render points, `baked-data*` (deleted); shared template engine and preview; the static generator's page batch; admin-core `plugin-data/*` and the module template tools |
| C: mail | SDK `mails.ts`, `mail-templates.ts`; plugin-host `mail/*`; the gateway's mail; admin-core `email/*`, mail ops and tools; provisioning; the plugins' `mails.ts` |
| D: plugins and removals | `packages/plugins/**` except `mails.ts`; the SDK's old fields; capability info; the contract migrations; CLAUDE.md and the architecture docs |
