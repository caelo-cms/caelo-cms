# Branch-aware plugin storage — design

**Status:** implemented (2026-10-01) — steps 1–5 shipped in #509, #510, #511 (steps 3 and 4) and #513; step 6 (the external-plugin stack, #473 → #478) builds on it. Where the implementation settled a detail differently from the first draft, this document records what was built. Implements CMS_REQUIREMENTS §14.7 ("writes never go straight to live") and closes the §14.13 items about live plugin writes and host-issued SQL.

## Problem

CMS_REQUIREMENTS §14.7 requires that no plugin writes the live state of `cms_admin` directly: authoring writes — to core data and to the plugin's own tables that have a draft — go through named operations that validate, audit and snapshot, and a write that originates in a chat lands on that chat's branch, is undoable with it, and reaches live only on publish.

Today none of that holds for plugins:

- **No invocation context reaches a plugin.** `runPluginOperation` and `makePluginContext` carry no caller actor, `chatBranchId` or `chatTaskId`. Chat tool calls, approval-gated tools, Power-MCP, workers, render hooks and the Owner panel all invoke plugins as the plugin's own actor, with no branch.
- **Private storage writes live, with SQL issued by the host.** `ctx.adminQuery` (`makeScopedQuery`, `plugin-host/src/capabilities.ts`) opens its own transaction per call and issues `INSERT`/`UPDATE`/hard `DELETE` directly — no audit, no snapshot, no lock, no branch.
- **Core writes by plugins go live too.** `ctx.cms.call` runs core operations with a branch-less plugin context, so e.g. `international-site`'s `translate_variant` (`page_module_content.set`, `pages.update`) and `create_variant` (`pages.duplicate`) change the live site from inside an unpublished chat, and plugin reads cannot see branch-created pages or modules.
- **Render-time plugin reads see no branch.** Preview passes a branch for core reads, but not to data lists, deferrals, head contributions, build assets or URL annotations.

Only `consent-manager` and `international-site` use private storage today; `comments` uses `ctx.cms` for its archive. The fix is still general: it defines the storage and write path every plugin gets.

## Design

### 1. Invocation context, plumbed everywhere

`runPluginOperation` gains a required `invocation`:

```ts
interface PluginInvocation {
  readonly origin: "chat" | "owner-panel" | "approved" | "worker" | "render" | "visitor" | "system";
  readonly actorId: string;          // who acts: AI actor, Owner, system, visitor
  readonly operatorActorId?: string; // the human the chat belongs to
  readonly chatBranchId?: string;    // set for origin "chat" (and chat previews)
  readonly chatTaskId?: string;
}
```

Every dispatch site fills it: chat tool dispatch (from `aiCtxWithBranch`), approval-gated plugin tools after the Owner's click (`origin: "approved"`, the approving Owner, no branch — an approved action applies live; the chat's branch instead when the approver cannot publish or the tool sets `approvedOnChatBranch` because it decides about the chat's draft), Power-MCP (already computes the branch and currently drops it), the Owner panel routes (the Owner's identity instead of the plugin actor), workers (`origin: "worker"`, no branch), render hooks (`origin: "render"`, the preview's branch or none for the static generator), and the gateway (`origin: "visitor"`). `ctx.invocation` is exposed read-only to the plugin.

### 2. Named operations instead of host SQL

Plugin storage becomes a core Query API operation family, executed with the invocation's context — so it inherits Validator, audit, snapshots, locks and branch handling like every other write:

| Operation | Purpose |
|---|---|
| `plugin_storage.list` | Read rows of one declared table (equality filters, `since`, order, limit) |
| `plugin_storage.insert` / `update` / `delete` | Single-row writes |
| `plugin_storage.update_many` | One patch on up to 1000 rows: every row or none, one snapshot header for all of them (#1391) |
| `plugin_storage.compare_and_swap` | One row, only while expected values still match |
| `plugin_storage.upsert` | THE row of a key: inserted when the key has none, else updated (#1659, private zone only; see "One row per key" below) |
| `plugin_storage.lock_url_tables` | Not a write: the per-plugin lock every write to a declared URL table takes inside the transaction its checks and the write share (#1729, `urlTables`; external-plugin-brokers.md §6.8) |
| `plugin_public_storage.*` | The same for the public zone (without `upsert`: a public table declares a `unique` index instead) |

- **Two zones, two families.** `plugin_storage.*` for the admin twins (the plugin's `cms_admin` schema) and `plugin_public_storage.*` for the outside twins (`cms_public.<slug>`), which since manifest format 2 (#1895) only the gateway's declared visitor runs reach. The one batch write is `update_many` (#1391): `international-site`'s staleness rebuild flags thousands of variants, and one write with its own snapshot per row took minutes of database time on a small instance, because the journal and draft-head triggers on the snapshot tables run once per statement. `ctx.adminQuery` keeps its SDK shape and is a thin broker over these operations (format 1's `ctx.query` was one too, until #1895 removed it); the host no longer issues SQL for plugins (§14.7).
- **Scoping is enforced twice:** the operation rejects tables not declared by the calling plugin, and RLS on `caelo.plugin_id` stays the backstop.
- **`ctx.cms.call` inherits the invocation's branch and task**, so core writes a plugin makes from a chat are branched, locked and snapshotted like the AI's own, and its core reads see branch state. Audit records the plugin and the operator it acted for.

### 3. Branch model for plugin rows — the core overlay pattern, generalised

The provisioner adds four host-owned columns to every private-zone table (plugins cannot declare or write them):

| Column | Meaning |
|---|---|
| `caelo_chat_branch_id uuid NULL` | Set on a row created on a branch; `NULL` = main |
| `caelo_deleted_at timestamptz NULL` | Soft delete; replaces the hard `DELETE` |
| `caelo_version int NOT NULL DEFAULT 1` | Optimistic version, bumped on every main write |
| `caelo_updated_at timestamptz NOT NULL DEFAULT now()` | Last write |

Writes follow the pattern `content_instances` and `modules` already use:

- **Branched insert:** the live row is inserted with `caelo_chat_branch_id = branch` — invisible to main and to other chats.
- **Branched update / delete:** the live row is **not** touched; the full new row state (or a tombstone) goes into a new snapshot table, `plugin_row_snapshots(site_snapshot_id, plugin_id, schema_name, table_name, row_id, state jsonb)`, tagged with the branch through `site_snapshots`.
- **Reads in branch context** return main rows plus this branch's own rows, overlaid with the latest branch snapshot per row. **Main reads** return `caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL`.
- **The overlay of a read** is every pending row of the table on the branch (the draft head), whatever the read's filter. A `list` therefore takes it from memory (`branch-overlay.ts`, #1669): one change journal check proves the remembered rows exact, and only a pending row of the table on the branch, or a Stage, undo or takeover, makes the next read fetch them again. Before, every `list` read them all; on the shared draft that grew with every variant the agents created (271 rows per read in a local gate run).
- **Without a branch** (Owner panel, worker, §11.A-approved execution) writes go to main, still through the operations — so they are audited and snapshotted.
- **Visitor and render calls** cannot write the private zone (the broker refuses them); visitor writes go to the public zone and stay live.
- **Rows travel as `to_jsonb`**, so main and branch reads return the same value shapes (the overlay comes from JSON snapshots).

**Tables without a draft (manifest format 2, epic #1893).** In
`tables`, only a `publish release` table and an `adminOnly: { draft: true }`
table are branch-aware as above. Every other table is operational data
(collect, both, publish now, `adminOnly: { draft: false }`): a write acts
at once on the main line, audited and without a snapshot, also from a
chat. Its rows never carry `caelo_chat_branch_id` (the
`caelo_never_branched` constraint). Collect and both rows also carry
`environment`: the live or the staging site a visitor sent them to
([plugin-tables.md](./plugin-tables.md) §2.7). A write to a publish now or
both table reaches the outside twin right after it commits (§2.8 there).
A data import's apply call writes every format-2 table that way, a draft
table included: its rows go to the main line stamped with the import,
whose own release holds them back until the Stage that ships it, and
whose undo removes them (§2.11 there).

### 4. Publish, stage, undo, locks

- **Publish / Stage:** `mergeBranchSnapshotsToMain` gains a `pluginRow` kind: latest branch state per row is applied to the live row (update, or soft delete for a tombstone), and branch-created rows get `caelo_chat_branch_id = NULL`. Plugin rows referencing core rows (`ref:pages`, `ref:modules`) are applied after the core entities they point at. `list_pending_changes`, `branch_change_count` and the stage picker list plugin rows, labelled by plugin and table. (`branch_edited_entities` serves the editor's page-element highlighting and does not list plugin rows.)
- **All plugin rows of a chat publish together.** A partial selection that includes some but not all of a chat's plugin rows is refused: plugin rows can shape page URLs, and the post-merge paths are composed from the branch view, which is only the post-merge state when every plugin row goes live.
- **Derived URLs follow the branch.** `current_path` is composed in the writer's scope: a page a chat creates (or duplicates — `pages.duplicate` now branches like `pages.create`) composes from that chat's plugin rows and persists it; a main page keeps its live URL until publish, when the merge recomposes main-line paths and 301s every page that moved. Plugin calls cannot see the merge's own uncommitted writes, hence the branch view. Until then the chat's views of such a page (link humanising and canonicalising, `pages.list`, the preview) show the branch URL: a pending row of a URL plugin that names the page in a `page_id` column makes it a candidate in the draft head (migration 0648), and a candidate composed differently from main is shown at its branch path (#1411, `branch-url-drift.ts`).
- **Locks:** a `pluginRow` lock kind keyed by the row id (a uuid, unique across plugin tables) — the chat lock plus the per-task lease, as for core entities; plugin actors are admitted to `entity_leases` on the same branch/task terms as the AI. Two unmerged chats cannot diverge on the same row (merge is last-writer-wins, as for core). Inside the shared draft a write over another chat's newer change is a conflict, as for core; it names `get_plugin_draft_rows`, the host read that records the chat has seen the change (#1387). It shows values only for tables the plugin lists in `aiReadableTables`. A plugin's own reads never count: preview renders and write tools make them too. One change does not count (#1705): the plugin's own change-journal batch or rebuild re-deriving its row from a committed change (consent-manager rewrites a module's verdict when its embed changes). Its snapshots name the system actor and no chat task (`snapshotActorId`, set by the host for journal work only), and nothing else is exempt: a change without a chat by anyone else still counts. It is no one's work a later write could overwrite unseen; the source change it follows is a chat's write, protected on its own entity. A plugin that needs its derived state current when it writes reads it in the same call or uses `compareAndSwap`. Before the Owner is asked to approve a draft-bound plugin tool (`approvedOnChatBranch`), the chat-runner and the MCP queue check the plugin's rows about the ids the call names (`plugins.unseen_draft_rows`): one another chat changed that this chat has not seen refuses the card, naming the `get_plugin_draft_rows` call, so an approval is not spent on a call that would refuse to apply (`ai/plugin-approval-staleness.ts`). A row the call writes that names none of the ids is still checked when the approved call writes it.
- **Undo before publish** is discarding the chat's branch state: nothing live changed. There is no branch-discard operation in core today (`chat.archive_session` only hides the chat); `chat.discard_branch` (human + system) soft-deletes every row the branch created — core pages, modules, templates, layouts, content instances and plugin rows — releases the chat's locks and closes the chat (`discarded_at`); a discarded chat can never be merged, since that would resurrect what the discard dropped. Whatever the chat already staged is on main and is undone with the snapshot revert.
- **Undo after publish** uses the main snapshots written at merge time.
- **Enums and lists to extend:** the `site_snapshots.op_kind`, `chat_branch_publish_marks.entity_kind` and `chat_entity_locks.entity_kind` CHECKs; the `SnapshotEntity`, `LockedEntityKind` and stage-picker unions; the kind lists in the merge loop, pending-changes and change-count queries.

### 4a. One row per key (#1659)

Many plugin rows exist once per key: a translation per language and address, a setting per name. The private zone cannot hold a unique index for that (a chat's change is a snapshot, which no index sees, [plugin-indexes.md](./plugin-indexes.md)), and a `list` followed by an `insert` does not keep it either:

- two chats in the shared draft both read before either insert commits, because a branch insert locks only its own new row;
- a chat's insert is invisible to the main line and to other branches. international-site's change consumer, which runs on main, gave a page property a `missing` placeholder although a chat had translated it unstaged; each Stage carried its row to main, and the duplicate made every later write of the key refuse with a step no tool could take.

`ctx.adminQuery.upsert(table, key, values)` (`plugin_storage.upsert`, `plugin-host/src/private-upsert.ts`) writes the key's row in one operation and keeps it at one row for every write through it:

- A transaction lock on the key serialises its upserts, so the later one finds the earlier one's row.
- **Inside the shared draft, the rule is the one every plugin row follows:** the key's row is one row for every chat, and a write over another chat's change this chat has not seen is a draft conflict. The error names `get_plugin_draft_rows`; the write repeated after that read goes through, so the later write wins after it has seen the earlier one. Two chats translating the same text therefore never leave two rows: the second one is told, reads, and overwrites.
- **One set of locks and one identity rule for every key-scoped write** (`plugin-host/src/upsert-key-locks.ts`, `plugin-host/src/key-merge.ts`): the upsert and the Stage take the same transaction locks, and of a key's live rows the one with the smallest id is the key's row — a write lands on it and deletes the others.
- **The locks are bounded.** An upsert takes its table's lock shared, then its key's lock. A Stage takes, per upserted table it lands rows of, the table's lock shared plus each key's lock while it lands at most 32 keys of the table (an upsert of any other key does not wait for it), and the table's lock alone, exclusive, when it lands more (every upsert of the table waits until it commits). Every advisory lock takes a slot of the server's shared lock table until commit: a 25-connection Postgres ran out between 5,000 and 7,000, so one lock per key would let the Stage of a site-wide translation run fail with "out of shared memory" and starve every other session meanwhile. Table locks come before key locks, each group in one order, so no two writers wait on each other in a cycle.
- **Across lines** (main and a branch, or two branches) the writes cannot see each other's rows, so each line can hold a row of the key until a Stage. Every upsert records the table's key (`plugin_storage_keys`, migration 0779), and the **Stage merge lands** each live branch state of such a table by the rule, under the key's locks: the candidates are the key's live main rows the merge has no state for, plus the merge's rows of the key; the branch's state goes onto the smallest id, the other candidates are deleted. The branch's state wins, as at every merge (last writer wins); when a merge holds several states of one key (rows two chats inserted before #1659), the one written last lands. No Stage leaves two rows of an upserted key, however many lines held one. The candidate set does not depend on the merged row's branch tag, so a Stage replayed after a failed build (`deferConsume` leaves the states pending) ends in the same rows, and a main-line upsert racing the Stage waits for it on the key's (or the table's) lock. The lookup is the key's equality read on main, which the key's declared index drives.
- The upsert itself never reads other lines' rows: no declared index covers a branch's rows (their predicate is the main-line filter), so a lookup could only walk every pending row of the table, the size of the draft rather than of the request (CLAUDE.md §2, `readScope: "request"`).
- Rows that already share a key in the caller's view (from before, or from `insert`) are folded: one is updated, the others are deleted, in the caller's scope.
- `ifExists: "keep"` writes only when the caller sees no row of the key: a placeholder never replaces a stored value.
- Key values take their column's type only (an integer for `int`, a uuid string for `uuid` and `ref:`, lowercased): two spellings of one value would take two locks and miss each other's rows. Timestamp and jsonb columns cannot be part of a key, and `id` is in neither key nor values: an upsert never writes a primary key.

The key must lead a declared index, like a `list` filter. A table has one key (the latest upsert's is what the Stage folds by; every upsert records it, nothing is cached), and a plugin that writes a key with `upsert` writes it with `upsert` only. A table read whole and written by id (international-site's `chrome_variants`, which declares no index) keeps the list-then-insert, and its reads and next write fold what two writers left. Nothing folds rows within one line without a write of their key: a fold chooses which content stays, and only the write that holds the key's lock can choose it without overwriting a change a Stage applied meanwhile.

### 5. Render-time reads

Data lists, deferrals, head contributions, build assets and URL annotations take a required `RenderScope` (`{ chatBranchId: string | null }`; `MAIN_RENDER` for main): the preview's branch in the admin preview, main in the static generator and for the live `current_path`. Required, so no call site can silently read main in a branch preview. A branch preview therefore renders plugin state exactly as it will look after publish, and the deployed site renders main only. A plugin's build data (`buildDataOperation`, #1729) is computed per preview branch; the deployed data comes from main. Its client files are the reviewed bytes on every branch.

A scope that lives for exactly one render pass may also carry a `renderId` (#1213; the editor preview sets a fresh one per render). It reaches every plugin call of the pass as `invocation.renderId`, so a plugin can read its rows once for all of the pass's composition points (international-site: the locale registry, the page's variant group, the published versions behind hreflang). A plugin must not keep such reads past the pass: nothing tells it when its rows or the pages changed in between. `MAIN_RENDER` carries none.

**A build names its pass too, with a marker of its own** (#1843): every plugin call of one build (a Stage, a production build) carries the same `invocation.buildPassId`, across its render points and its page batches (`localBuildPluginServicesFor`: the admin answers a generator subprocess with services scoped to the run's id). A plugin may share its reads the same way, with one difference a build forces: it asks about every page of the site, so a per-page memo must stay bounded (international-site keeps its most recent keys, `BATCH_MEMO_KEYS`). `buildPassId` is never a `renderId`: a render with a `renderId` is an editor preview and gets the preview's time budget in the sandbox (5 s; a build's call has 60 s, `sandboxKindOf`). A read that needs a pass of its own inside either (a kept link-resolve answer) gets one of the same kind (`ownPass`).

**Complete reads.** One `list` returns at most 1000 rows. To read more, page by id (`orderBy: "id", orderDir: "asc"`, then `afterId: <last id>` until a short page); to read the rows of a set of values, use `anyOf: { column: [values] }` (≤ 1000 values per column) instead of one read per value. Both apply to a chat's overlay rows exactly as to live rows. A plugin never plans with "the first 1000" rows (CLAUDE.md §2). A filtered, ordered or ranged read needs an index its manifest declares ([plugin-indexes.md](./plugin-indexes.md), #1292).

### 6. Plugin-side changes

- **No authoring writes outside authoring contexts.** Lazy seeding on first read (consent-manager's `settingsOf` / `categoriesOf`, reachable from visitor and render paths) moves to an `onActivate` hook. It runs every time the host brings the plugin up — at boot and on activation — on main with origin `system`, and must be idempotent; a throw fails the plugin's load.
- **Reads never write.** `list_embeds` stops running `syncGuards`; it reports the verdict each module would get from the hosts it reaches now (stored verdict if its hosts are unchanged, else vendor-table classification or pending) without persisting. `classify_embed` records the operator's decision even when no scan row exists yet.
- **Workers stay on main** by design. consent-manager's scan and international-site's staleness tick keep operating on published state; the staleness tick already ignores branch events.
- **Branch verdicts come from the write, not the worker (#1214, #1267).** consent-manager's render hooks read stored `module_guards` only. It follows the entity change journal through the content feed's draft subscriptions (docs/content-feed.md, "The draft feed"): the host hands it each committed module or content-instance change, with its content, in the writer's scope — a chat write's batch runs on that branch and the answer's rows are stored there, so the rewritten guards are branch rows that the merge carries to main; a main write's land on main. The draft feed's full pass is its rebuild.
- **Process-global caches** (international-site's `localeCache`) hold main state: the only locale write is the approval-gated `set_locales`, which applies on main, so a branch never changes locales. A future branch-writable input to such a cache must keep branch reads out of it.

## Rollout

Each step is its own PR, green on its own:

1. **Invocation context** through every dispatch site; `ctx.invocation`. (`ctx.cms.call` does NOT inherit the branch yet — see step 3.)
2. **`plugin_storage.*` operations**; `ctx.adminQuery` and (until #1895) `ctx.query` become brokers over them; host-owned columns added by the provisioner; soft delete. Behaviour on main unchanged.
3. **Branch semantics:** branched insert/update/delete, overlay reads, `plugin_row_snapshots`, locks, merge, stage and pending-change listings, `chat.discard_branch` — and `ctx.cms.call` inheriting the invocation's branch and task. The last two must switch together: if a plugin's core writes went to the branch while its own rows still wrote live (e.g. international-site's `create_variant` duplicating a page on the branch but linking it in `page_variants` on main), the live site would link to unpublished pages.
4. **Render hooks** receive the preview branch. (Shipped inside #511: a regression its E2E found needed the render scope.)
5. **Plugin conversions:** consent-manager (seeding to `onActivate` — in #511 — and read-only `list_embeds` — #513); international-site needed no change beyond the core fixes (its writes come from tools, workers and the approved `set_locales`; its render paths only read).
6. Then **#478** rebases onto this: external plugins get their own tables and tools through the same path; approval bindings are consumed once.

## Decisions (2026-09-30)

1. Owner-panel and worker writes go to main, audited and snapshotted, as core panel edits do today.
2. §11.A-approved plugin actions execute on main at approval, as the propose/execute engine does today — with origin `approved`, as the approving Owner.
3. `chat.discard_branch` covers all branch-tagged state — core entities and plugin rows alike.
