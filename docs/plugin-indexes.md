# Plugin table indexes (#1292)

A plugin's tables (declared in `tables`, [plugin-tables.md](./plugin-tables.md): each an admin twin in cms_admin, and for a collect, both or publish now table an outside twin in each public database) get a primary key from the host, the indexes the host needs and the indexes the manifest asks for. Every read of them goes through `ctx.adminQuery.list` (the `plugin_storage.*` operations) or, for a visitor's declared run on the gateway, through the host's handle on the outside twins (`plugin_public_storage.*`), and the host refuses a read no index can drive, so no plugin read turns into a full table scan as the site grows (#1003: 50k pages × languages; the visitor path takes untrusted traffic, where a scan per request is a DoS amplifier, #635).

## Declaring indexes

```ts
export default definePlugin({
  slug: "reviews",
  version: "1.1.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    reviews: {
      description: "Reviews visitors send, and whether they were approved.",
      columns: { page_id: "uuid", status: "enum:pending,approved", stars: "int" },
      direction: { collect: { within: "1h" } },
      visitors: { insert: ["page_id", "stars"] },
      retention: { live: "365d" },
      dailyCap: 500,
      // list("reviews", { page_id, status: "approved", orderBy: "created_at" })
      // list("reviews", { status: "pending", orderBy: "created_at", orderDir: "desc" })
      indexes: [["page_id", "status", "created_at"], ["status", "created_at"]],
    },
  },
  operations: { /* ... */ },
});
```

- `tables.<table>.indexes` indexes the admin twin. `{ columns, outside: true }` indexes the outside twin instead, for a visitor's declared reads of a collect, both or publish now table; its columns must be on the outside twin (visitor columns, checks or published columns).
- An index is a column list (`["status", "created_at"]`) or `{ columns, unique?: true, method?: "hash", outside?: true }`. At most 4 columns per index and 16 indexes per table.
- Columns must be declared on the table, or be `created_at` (the host's; not on the outside twin of a publish now table). Refused: `id` as the first column (it is the primary key; `["status", "id"]` is fine), a column twice, the same index twice, a `jsonb`, `fields` or list column (keep the value you read by in its own column).
- `unique` holds only on an outside twin (`outside: true`): the admin twin holds rows of both environments, and a row can change on a chat branch (as a snapshot, not as the row), where no index sees it until publish. For a row that exists once per key, write it with `ctx.adminQuery.upsert` instead, which keeps the key at one row on main and on every branch ([branch-aware-plugin-storage.md](./branch-aware-plugin-storage.md), "One row per key", #1659); a `list` followed by an `insert` does not.
- Indexed values go into a btree, which holds at most ~2.7 KB per entry — a longer stored value fails the index build (and with it the plugin's load). Bound the length of a text column you index, or, for an equality-only lookup on a value of unbounded length, declare `{ columns: [col], method: "hash" }`: a hash index stores the value's hash, serves `=` and `anyOf`, never an order, and covers exactly one column (not unique).

The validator checks the declaration with the rest of the manifest (`checkTables`, `packages/plugin-sdk/src/tables.ts`); the emitters build what it accepted.

## Indexes the host builds itself

| Index | Twin | Why |
|---|---|---|
| primary key on `id` | both | lookups and `orderBy: "id"` / `afterId` keyset paging |
| `(environment, created_at)` | admin, on a collect, both or publish now table | the panels and retention page a table by environment and age |
| each `ref:` column | admin | a core delete cascades by it (`ON DELETE CASCADE`), and reads by it are covered |
| `caelo_import_id` (partial) | admin | a data import's undo selects its rows by it |
| `caelo_chat_branch_id` (partial, `IS NOT NULL`) on a table with a draft, else `caelo_deleted_at` (partial) | admin | a chat's publish and discard select the chat's rows; the daily prune the soft-deleted ones |
| one `caelo_src_<source>` index per declared list source over the table | admin | the source reader's row filter and key ([plugin-page-data.md](./plugin-page-data.md)) |
| the collect's pending and claim indexes | outside | the collect, never a visitor's read |

Declared admin-twin indexes are partial on the main-line filter every host read carries (`caelo_chat_branch_id IS NULL AND caelo_deleted_at IS NULL`, `privateList`, [branch-aware-plugin-storage.md](./branch-aware-plugin-storage.md)). A chat's own state comes from `plugin_row_snapshots` (the overlay), so branch reads use the same index for the main-line half.

## Which reads are refused

A `list()` is refused unless an index can drive it:

- **Filtered** (`{ column: value }`, `anyOf`): one of the filter columns must be the first column of a declared or automatic index, or `id`. Ordering by an indexed column does not count — `orderBy: "id"` with an unindexed filter would walk the whole primary key and test every row.
- **Unfiltered but ordered or ranged** (`orderBy`, `since` / `before`): one of those columns must lead a btree index (a hash index cannot return rows in order). `since` and `before` range over `created_at`, so a table paged by time declares `["created_at"]` (or `[filter column, "created_at"]`). `orderBy: "id"` is always covered.
- **Only a `limit`**: allowed; it stops after `limit` rows.

Put the filter columns first and the order column last (`["status", "created_at"]`): one index then serves the filter and the order. The refusal names the index to declare:

```
plugin_storage.list: no index covers this read of "reviews" (it filters by page_id). Declare one on the table — tables.reviews.indexes: [["page_id"]] — and ship it as a new version. …
```

`id`-only reads and writes (`update`, `updateMany`, `delete`, `compareAndSwap`) go by the primary key and need nothing. An `upsert` reads its key like a filtered `list`, so one of its key columns must lead an index; `indexCheckedQuery` applies the same check to a fake's `upsert`.

The rule itself lives in the SDK (`packages/plugin-sdk/src/index-coverage.ts`), so the host and a plugin's tests apply the same code. The host check reads the table's indexes from the database catalog (`packages/plugin-host/src/index-coverage.ts`), not from the caller: the storage operations are reachable from plugin code (`ctx.cms.call`), so an index list passed in could claim indexes that do not exist. The catalog holds exactly what the emitters built from the manifest. A read with only a `limit` skips the catalog lookup. The leads of a table are read once per loaded plugin and kept with it (#1669): the catalog changes only when a plugin schema is provisioned or dropped, and each of those reaches every process as a new load of the plugin (an admin provisions on every load, the dispatch-only gateway attaches the new version), which starts with no leads. Before, every `list` read the catalog again.

## Testing a plugin's reads

A unit test that fakes the store with `{ list: async () => rows }` answers every read, including the ones the host refuses. Wrap the fake in `indexCheckedQuery` from the SDK instead: it derives the table's indexes from the manifest the way the emitters build them (`tableIndexLeads` for the admin twin: `id`, every declared index, `(environment, …)`, the `ref:` columns, `caelo_import_id` and the branch or soft-delete column; `outsideTableIndexLeads` for the outside twin: `id` and every `outside` index), and a read none of them drives throws the host's refusal.

```ts
import { indexCheckedQuery } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

const adminQuery = indexCheckedQuery(plugin, "tables", {
  list: async (table, filter) => rows.filter(/* … */),
});
```

international-site 0.12.2 shipped a read by `address` alone on a table indexed `["locale_code", "address"]` (#1536). Its unit test reached the read through a bare fake, so CI passed, and on the first install with a translated plugin text every Stage's audit errored. For the shipped plugins three tests now keep that from recurring:

- `scripts/plugin-test-stores-index-checked.test.ts` parses every test in `packages/plugins/*`. It fails on an object literal that defines `list` (as a property, a method or a shorthand) and is not handed to `indexCheckedQuery`, and on an assignment to `<handle>.list`, which would replace a checked `list` later.
- `packages/admin-core/src/__tests__/plugin-indexes-shipped.integration.test.ts` provisions every shipped plugin and checks that `tableIndexLeads` matches what the catalog holds for each table, so the unit-tier check refuses exactly what the host refuses. It also plans each listed read shape with sequential scans off.
- The integration tests that run two plugins together (for example `consent-category-translation.integration.test.ts`, which calls international-site's `site_audit` with a plugin text in the store) reach the reads only another plugin's data triggers.

A read that no test reaches is still unchecked. Each new read gets a unit test through a checked fake.

## Fixing a refused read

First check whether the read can carry the column the declared index leads with. The #1536 read wanted one language at a time anyway, so it now runs once per language with `locale_code` set. That changes code and leaves the manifest alone. A release-signed plugin's approval is bound to its manifest digest (`approved_manifest_digest`, #1332), so such a fix reaches installs with the next release and the Owner does not have to approve again. Declare a new index only when the read's shape needs one. That changes the manifest, and with it the digest, so the plugin stops on the next release until the Owner approves it.

## Names, evolution, existing installs

Index names are `caelo_ix_<table>_<columns>_<8 hex>`: the readable part is cut to fit Postgres' 63-byte limit, and the hash covers the whole definition (table, columns, uniqueness, predicate), so names are deterministic, two long definitions never truncate into one name, and a changed definition gets a new name.

Both emitters (`adminTablesFromSpec` / `outsideTablesFromSpec`, `packages/plugin-sandbox/src/tables-schema.ts`) emit `CREATE INDEX IF NOT EXISTS` for every index of a table and then drop each host-made index (`caelo_ix_`, `caelo_src_`) of the table they did not emit — like #1146 drops undeclared columns. The emitters run on every load of a plugin — at every admin boot for a release-shipped plugin, on activation and every load for an installed one — and provisioning applies their DDL whenever it differs from the digest recorded for the schema (`plugin_schema_provisions`, `packages/query-api/src/plugin-schema-provision.ts`). So an existing install gets a version's indexes the first time that version loads, and loses the ones it stopped declaring; nothing else has to run, and no migration is involved. The build takes a `SHARE` lock on the table while it runs (it is inside the provisioning transaction, so not `CONCURRENTLY`), which holds the plugin's writes for that time on a large table — once, on the first load of the version.

A table's `indexes` are part of the manifest, so changing them changes the artifact digest: a shipped plugin is re-signed with the release, an installed plugin's new version is a new artifact the Owner approves (CLAUDE.md §2, one plugin model). A version that does not declare what its reads need fails those reads with the message above — in its own tests, before it ships.
