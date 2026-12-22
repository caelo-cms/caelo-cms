# Data imports

One way in for every kind of data from another system: comments, rating totals, redirects, and whatever a plugin declares next. Caelo has no code for WordPress, Disqus or any other source. The AI is the adapter: it reads the old system's export, converts it into the target shape of a kind, and hands the file to Caelo. Caelo knows each kind's shape, checks every row, resolves pages and parents, keeps imports idempotent, reports, and decides when the rows reach visitors.

The rows never pass through the model. A local MCP agent converts the source with a script and uploads the file from disk (`caelo_upload_data`); an agent that cannot read the operator's disk asks for an upload link (`request_data_upload`). Inline rows are for short pasted lists only (at most 200 per call). The model sees the report: counts and a few examples per problem.

## Kinds

A kind is the target shape of one kind of data. Core declares its own (`packages/admin-core/src/data-imports/kinds-redirects.ts`); a plugin declares its kinds in `imports` of its definition (`packages/plugin-sdk/src/imports.ts`):

```ts
imports: [
  {
    kind: "comments",
    label: "Comments",
    description: "Approved comments of another site, each on the page it belongs to.",
    sources: "WordPress: Tools -> Export, /wp-json/wp/v2/comments, or wp_comments.",
    release: "stage",
    parents: true,
    fields: {
      page: { type: "pageRef" },
      authorName: { type: "string", maxLength: 256 },
      content: { type: "text", maxLength: 50_000 },
      submittedAt: { type: "datetime" },
    },
    apply: "apply_comment_import",
  },
],
```

- Field types (`packages/shared/src/data-import/fields.ts`): `string`, `text`, `int`, `number`, `bool`, `datetime` (ISO 8601 with a zone), `enum`, `pageRef` (at most one per kind), `path`, `url`. Every value may arrive as a string; a value that does not read cleanly is a problem of its row, never a default. Empty means absent.
- `sourceKey` (the row's stable id in the old system) and `parentKey` (on kinds with `parents`) belong to every kind; a kind cannot declare them.
- `release`: `stage` lets the import framework decide when rows reach visitors (below); `target` means the kind writes into storage with its own drafts (redirects).
- `apply` (optional): core hands each batch of checked rows to this operation before it keeps them. It may refuse single rows (`{ refused: [{ rowId, detail }] }`) and may store them in the plugin's tables too (below: core stamps them with the import and removes them on undo). `remove` takes away what `apply` stored anywhere else; a plugin whose `apply` writes only its tables needs none.
- Core always keeps the rows (`data_import_items`). A plugin reads its kinds' rows through `ctx.imports.rows(kind)` as the environment it works for shows them: a call in a build what the build carries, every other call (a worker, a chat tool, the Owner's panel) what Publish live shipped. Drafts never reach plugin code.
- A plugin with `imports` needs the `chat_runner_tools` grant (each kind is an AI tool). Two active plugins cannot declare one kind name. Runtime-installed plugins cannot declare `imports` yet (`EXTERNAL_UNAVAILABLE_DECLARATIONS`).

Adding `imports` to a plugin changes its manifest: the Owner approves the new release as for any declaration change (`manifest-changes.ts` labels it "Data it can import from another system").

## One import call

`runDataImport` (`packages/admin-core/src/data-imports/run.ts`):

1. Read the rows: inline, or from uploads (CSV with a header row of field names, `,` `;` or tab; JSON Lines; a JSON array; UTF-8). `packages/shared/src/data-import/formats.ts` parses them; a row it cannot read is a problem, a file it cannot trust is refused.
2. A column the kind does not take refuses the whole call. That is how an e-mail or IP address column stays out of Caelo.
3. Check every row against the kind's fields; a `sourceKey` that appears twice is a problem.
4. `data_imports.lookup`: what earlier imports hold (one active row per owner, kind and `sourceKey`), and which pages the `pageRef`s name. A reference is a page id, a path, or an old URL; a path no page has may be an old address a redirect (live or pending) or a site import knows.
5. Parents: in the same input, or held by an earlier import. A missing parent, a parent with a problem, and a loop are problems.
6. With problems and without `skipInvalid`, or on a `dryRun`: report, write nothing. Otherwise `data_imports.open`, the kind writes its rows parents first, `data_imports.record` keeps them and the report.

Row ids are UUID v5 of the import and the `sourceKey` (`ids.ts`): a retried call writes the same target rows again instead of new ones. A later call with the same keys leaves rows another import holds alone (`unchanged`); `mode: "update"` overwrites rows of the import it names (`importId`). An import a Stage has shipped takes no more rows.

Uploads that an import used without problems are deleted after it; every upload goes after 7 days (`core:data-upload-gc`).

## When imported rows reach visitors

Kinds with release `stage` follow the same path as every other change: nothing an import writes reaches the live site before a human's Publish live (CLAUDE.md §2).

| State | Meaning |
|---|---|
| draft | Written; editors see it, no environment does. |
| waiting-for-build | The Stage that ships its chat merged it (`mergeChatImports`, in `chat.merge_draft_to_main` and `chat.merge_to_main`); an import made outside a chat is taken by the next Stage. |
| staged | A Stage stamped it (`stampImportsForRun`, in `deploy.start_trigger`), and staging's release pointer names a run that started at or after the stamp. Only a Stage stamps: an Owner's production build publishes what is staged (#553), so it shows the imports Stages stamped before it started and leaves the rest for the next Stage. A run that fails takes its stamps back (#1959, `unstampImportsOfFailedRun`): the import waits for the next Stage again, which stamps it and builds the pages that show it, whether or not it continues the failed one. The stamp stays only while an environment shows the import by it, that is while a release pointer names a run that started at or after the stamp. The next Stage takes over every stamp no Stage holds alive: one a failed run kept, and one a production build made before production builds stopped stamping. It builds the import's pages; the stamp keeps its time, so the environments that show the import still do, and once that Stage succeeds no later one plans them again. A Stage that planned while another Stage held the stamp does not build those pages; Publish live refuses such a build until a Stage did (`importsUnbuiltIn`, below). |
| live | The live release pointer names a run that started at or after the stamp. |
| undo-pending / undone | The undo is a change of its own: it ships with the Stage of its chat and Publish live. |

The rule (`importShownSql`, `packages/plugin-host/src/import-rows.ts`): an environment shows an import while the run its release pointer names started at or after `staged_since`, and before `undo_staged_since`. A rollback only moves the pointer, so it takes the imports of the rolled-back release back with it.

The two columns of a stamp mean different things once a Stage took it over (`packages/admin-core/src/data-imports/release.ts`):

- `staged_since`: when the import began to show, the start of the Stage that first stamped it. It does not move while the stamp stays.
- `staged_run_id`: the Stage that builds the import's pages, the one that stamped it or a later one that took the stamp over. A Stage plans an import's pages by this column alone (`stampedImportKeys`, `packages/plugin-host/src/page-data/stage-keys.ts`).

`undo_staged_since` and `undo_staged_run_id` work the same way. Migration `0950_data_imports.sql` describes both as the stamping run and its start, which holds only until a takeover.

Publish live refuses a Stage that shows an import, or an undo, whose stamp is held neither by that Stage nor by a Stage that succeeded and ended no later than it did (`importsUnbuiltIn`, `deploy.start_promote`). Stages plan in turn under the staging-publication lease, so a Stage that ended first had ended before the other one planned; which one started first says nothing, since a later one can take the lease first. The refusal says who holds the stamp (a failed Stage, a Stage that ended later or still runs, a production build from before this rule) and to Stage again. It reads the stamps, not the pages, so it also refuses a Stage that built every page in that window; the next Stage builds the import's pages and clears it. A stamp names one Stage, not one per staging target: on an install with several staging targets, a Stage of one counts for the others, and a Stage never takes over another staging target's stamp (they would hand it back and forth).

Undo (`undoDataImport`): an import no build carried yet is removed now (the kind's `remove`, then its rows); one that shipped keeps its rows until the undo ships, its keys free for a new import at once. Kinds with release `target` always remove through their own storage (redirects: pending removals).

### Imports into plugin tables (epic #1893)

A plugin's `apply` writes the import's rows into its own `tables` ([plugin-tables.md](./plugin-tables.md) §2.11). Core calls it with the import on the invocation (`PluginInvocation.importId`, set by `pluginImportKind` in `kinds.ts`; a plugin never chooses it), and in that call (`packages/plugin-host/src/tables/imports.ts`):

- **Inserts only, on the main line.** `insert` and `insertMany` write each row with `caelo_import_id` = the import, without a branch, lock or snapshot, also from a chat: the release stamps above hold the rows back. Every other write is refused: an import changes no row it did not write.
- **Idempotent.** A row may name its `id`, the import's `rowId`: inserting it again replaces the import's own row, so a retried call and `mode: "update"` write the same rows. A row of that id the import did not write refuses the call, and nothing of it stays.
- **Not into a table visitors see without a release.** A `publish: { when: "now" }` or `both` table takes no imported row; the handle refuses before anything is sent. Collect, publish-release and `adminOnly` tables take them.
- **Checked by the database.** The import must be the plugin's, of release `stage`, neither shipped nor undone, and the table one of the plugin's admin tables. A kind with release `target` keeps its own drafts and cannot write plugin tables.

Every read applies the rule to each row with a stamp (`importedRowShownSql`); a row without one is always shown:

| Read | Shows an imported row while |
|---|---|
| The plugin's own reads (`list`, `readAll`, `readByKeys`, `distinct`) in a call a build makes (a code list source, a head contribution) | the build carries the import: every plugin call of a build carries the build's run as `invocation.importView` (`buildRenderScope`, `plugin-host/src/build-services.ts`) |
| The same in a Stage's content feed | that Stage's build carries it |
| The same in every other call: editor preview, chat, Owner's panel, worker, a full pass of the content feed | the import is not undone (the editors' draft) |
| The release freeze of a publish-release table (`freezeRelease`, `migrations/src/public-projection.ts`) | the run being frozen carries it; a Stage stamps its imports in the same transaction, a production build carries the ones Stages stamped before it |
| The page-data reader | its view does: a build's run, the live release, the preview's draft |

Only the page-data reader shows the live release: the plugin-data build renders the regions of the live pages with it (view `live`, `plugin-host/src/page-data/live-regions.ts`) and calls no plugin code, so no plugin call carries a live view.

A rollback moves the live pointer to an earlier run, whose frozen release and build view leave the import out. Undo before any build carried the import removes its rows from every table of the plugin by the stamp (`plugin_tables.remove_import_rows`, after the plugin's own `remove` if it declares one), so a plugin whose `apply` writes only its tables needs no `remove`. An undo after a build carried it leaves the rows; the reads hide them from the build that stamps the undo on.

The comments of a 1.x install, imported ones included, move from core's retired archive into the comments plugin's own table through `plugin_legacy_rows` (the contract migration 1184 fills it, the loader drains it, keeping each row's values, its import and a team post's mark).

**Known limits.** An import made in a chat into a table with a draft lands on the main line, so other chats see its rows before the Stage that releases it (no visitor does). A worker that copies imported rows into a publish `now` table would show them to visitors before their release; no shipped plugin does. A chat's edit of an imported row whose import is then undone before any build leaves a snapshot that names a removed row.

## Storage and operations

Migration `0950_data_imports.sql`:

- `data_uploads`: files handed over, in the private media store under `data-uploads/`. `awaiting` is a slot an operator fills.
- `data_imports`: one import: kind, source, chat, report, release stamps.
- `data_import_items`: its rows (values, page, parent, digest, what the kind called the stored row).

Operations (`packages/admin-core/src/ops/data_imports.ts`, `data_uploads.ts`): `data_imports.lookup`, `.open`, `.record`, `.list`, `.get`, `.item_refs`, `.mark_undone`, `.finish_removal`, `.plugin_rows` (the plugin host's, for `ctx.imports`); `data_uploads.create_slot`, `.record`, `.get`, `.forget`; `plugin_tables.remove_import_rows` (an undone import's rows in plugin tables).

## Tools and pages

- `import_<kind>`: one per kind that can be imported now, made from its declaration (`data-import-tools.ts`), so its schema names the exact fields. The registry reads them per call (`ToolRegistry.provide`); a kind's tool is absent while its plugin is not active.
- `list_data_imports`, `get_data_import`, `undo_data_import`, `request_data_upload`.
- MCP: `caelo_upload_data` (stdio Power shim only: reads the file, posts it to `/api/mcp/data-uploads`).
- Settings → Data imports (`/settings/data-imports`): imports, Undo, a file upload whose id goes to the AI. `/settings/data-imports/upload/<id>` is the page an agent's link opens.

Report examples quote the source data and reach the AI as untrusted data (`untrustedToolResult`).

## Kinds today

| Kind | Owner | Release | Where the rows go |
|---|---|---|---|
| `comments` | comments plugin | stage | its `comments` table, approved, dated; an imported reply keeps its `parent_id` |
| `rating_totals` | ratings plugin | stage | core keeps them; the worker `_refresh` adds the totals the live release carries to the votes it counts into `rating_aggregates` |
| `redirects` | core | target | pending redirect changes (`redirects.create_many`), Staged |

## Tests

`packages/shared/src/data-import/*.test.ts` (fields, formats, report), `packages/admin-core/src/__tests__/data-imports.integration.test.ts` (pipeline: checks, pages, parents, idempotency, dry run, a plugin's refusals, undo; the rows core keeps by release; a chat's Stage; redirects; `ctx.imports`), `incremental-stage-imports.integration.test.ts` (an import's pages against a build of every page: a Stage that failed, a stamp taken over, an Owner's production build, Publish live refusing a build without them) and `data-imports-tables.integration.test.ts` (plugin tables: a collect and a publish-release table hidden before the Stage that releases the import and shown after, rollback, undo before and after a build, `mode: "update"`, the refusal of a publish-now table).
