# External data sources of plugins

Issue #1990. With the `external_data` grant, a plugin declares documents on the public web that Caelo keeps one of the plugin's tables equal to: a changelog in a public repository, a price list, an event calendar. The plugin's lists then show that data on pages like any other row of the plugin ([plugin-page-data.md](./plugin-page-data.md)).

Plugin code never reaches the network (CLAUDE.md §2). The work is split three ways:

| Who | Does what |
|---|---|
| Caelo | Fetches the address the Owner approved, on the declared schedule, through the SSRF guard. Compares the document with the last one. |
| The plugin | Reads the format: its operation gets the document and answers rows. In that call it has the document and its own settings and no other handle. |
| Caelo | Checks every row against the table, compares the rows with the table and writes the difference in one transaction. Holds a result that would remove most of the table. |

## Declaring a source

```ts
import { definePlugin } from "@caelo-cms/plugin-sdk";

export default definePlugin({
  slug: "search-updates",
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  requestedCapabilities: ["external_data", "list_sources"],
  capabilityReasons: {
    external_data: "Show the updates we publish in our public repository",
    list_sources: "Offer the updates as a list for modules",
  },
  tables: {
    updates: {
      description: "One row per update of the feed.",
      columns: {
        entry_id: "string",
        title: "text",
        summary: "text",
        published_at: "timestamp",
        topics: { list: "string", max: 8 },
      },
      // Without a draft: lists over it are refreshed on the live site within minutes.
      direction: { adminOnly: { draft: false } },
      indexes: [["entry_id"], ["published_at"]],
    },
  },
  externalSources: [
    {
      name: "updates",
      description: "Search updates from our public repository.",
      url: "https://raw.githubusercontent.com/example/updates/main/dist/updates.json",
      schedule: "17 * * * *", // once an hour
      maxBytes: 4_000_000,
      operation: "read_updates",
      fills: "updates",
      key: "entry_id",
      mode: "mirror",
      maxRows: 5_000,
    },
  ],
  operations: {
    read_updates: async (ctx) => {
      const feed = JSON.parse(await ctx.source.text());
      return {
        rows: feed.entries.map((e) => ({
          entry_id: e.id,
          title: e.title,
          summary: e.summary ?? null,
          published_at: e.date,
          topics: e.topics ?? [],
        })),
      };
    },
  },
});
```

| Field | Meaning |
|---|---|
| `name` | The source's name inside the plugin (snake_case, at most 40 characters). |
| `description` | What the source is, for the Owner who approves it. |
| `url` | The address Caelo fetches. `https`, a public host name (no IP address), the default port, no user name or password, no key in the query, written as a URL parser prints it. The Owner approves this exact address. |
| `schedule` | A cron expression (5 fields, or a nickname such as `@hourly`). At most every 15 minutes. It runs on the scheduler tick, so it starts up to one tick after the minute named. |
| `maxBytes` | The largest document accepted, at most 8 MiB. A larger answer fails the run. |
| `operation` | The operation that turns the document into rows. |
| `fills` | The table Caelo keeps equal to the result. |
| `key` | The column that names a row across fetches: a stable id of the entry. |
| `mode` | `mirror`: the document is the whole stock, so a row it no longer names is removed. `append`: rows are added and changed, never removed. |
| `maxRows` | The most rows a result may carry, at most 20,000. A larger result fails the run. |

A plugin declares at most 4 sources. A new address, schedule or table is a new version of the plugin, which the Owner approves again; the approval dialog shows each source as one line (address, schedule, limits, table).

## The table a source fills

- **Direction.** `adminOnly` (with or without a draft) or `publish` with `when: "release"`. A table visitors write (`collect`, `both`) and a `publish` table with `when: "now"` are refused.
- **Only the source writes it.** Every other write of the table (`ctx.adminQuery.insert`, an import, a team write) is refused, because the next fetch would undo it without anyone noticing. Keep the plugin's own data in another table.
- **One source per table**, and no `writes: "approved"`, no `team`, no URL table, no `ref:` or `fields` column: a document from outside cannot name rows of this site.
- **An index that leads with the key** (`indexes: [["entry_id"]]`): Caelo finds every stored row by it on each fetch.
- **No mail.** No declared mail may fire on the source's operation or on the table's rows, read its recipients from the table or be switched by it: what another website publishes must not make this one send mail.

How fast new rows reach visitors follows from the table's direction, as for every plugin row:

| Table | New rows are live |
|---|---|
| `adminOnly` with `draft: false` | Within minutes: the plugin-data build (#1155) refreshes the list regions of the live pages. |
| `adminOnly` with `draft: true`, `publish` with `when: "release"` | With the next Stage and Publish live. |

A table with a draft records a row snapshot for every row a run writes (undo and revert work on it); for data that changes every hour, a table without a draft is the lighter choice.

A source builds and publishes nothing itself (CLAUDE.md §2: one path to live). Building and publishing approved pages on their own when only a plugin's data changed is a separate feature (#2017).

## The operation

The source's operation is called with the document on `ctx.source` whenever the document changed:

```ts
ctx.source.name; // "updates"
ctx.source.bytes; // the document's size
ctx.source.contentType; // "application/json", or null when the server named none
await ctx.source.text(); // the whole document, decoded as UTF-8
```

The call has origin `source`. Its context holds `ctx.source`, the plugin's own settings (`ctx.config.get()`, when the plugin declares `config`; the settings of a page, module or page type are refused) and the base handles, and nothing else: no `ctx.adminQuery`, `ctx.cms`, `ctx.ai`, `ctx.email`, no files, no collections. So a hostile document can reach the site only as rows that pass Caelo's checks.

It answers `{ rows: [...] }`: one object per row with the table's declared columns. A row may leave out a column that can be empty (stored as NULL). A `timestamp` column cannot be empty, so every row names it; declare `timestamp_nullable` when an entry may have none. The answer may take at most 16 MiB as JSON.

An installed plugin's operation runs in the Deno sandbox like all its code: 60 seconds, 256 MB, and the document arrives in parts it does not see.

## What Caelo checks

Before a row reaches the table (`checkSourceRows`, plugin-host `external-sources/rows.ts`):

- the answer is `{ rows }` with at most `maxRows` rows;
- every row names only declared columns (never `id`, `created_at` or a host column);
- every value fits its column: length, number range, enum value, list size, timestamp, e-mail;
- every row has a key, and no two rows share one.

One problem refuses the whole result: the run fails, names the first problems (row number and reason), and the table stays as it was. A table that is kept equal to a document is never half of it.

## Applying the result

`plugin_storage.sync_rows` (plugin-host `source-sync.ts`) compares the result with the table's rows by the key and writes only the difference, in one transaction:

- a row with a new key is inserted;
- a row whose values differ is updated;
- in `mirror` mode a row whose key the result no longer names is removed;
- a row whose values are the same is not touched: its version, its change-journal entry and whatever is derived from it stay as they were.

The comparison is typed (`IS DISTINCT FROM` on the columns' own types), so two spellings of one timestamp or one JSON object are one value. On a table with a draft every written row gets a row snapshot, as with every main-line write of a plugin.

Before all that, a scheduled run compares the document itself: its SHA-256 against the one the table equals, read by the same reader. The reader is the plugin's version, the source's declaration and the plugin's settings: a new version or other settings can make the same document stand for other rows, so the document is then read again. The run reads the settings once, before it fetches, and the call's `ctx.config.get()` answers that same value: the rows are always read with the settings they are recorded and confirmed under, also when the settings change while the document is on its way. The same document and reader end the run without calling the plugin. When the server sent an `ETag`, the next scheduled run asks with `If-None-Match` and takes `304` as "unchanged".

Where the source stands (`plugin_source_state`) is written in the same transaction as the rows, so it never names a document the table does not equal. Two runs of one source at once decide one after the other (the source's row is locked): the second finds that a document was applied since it looked, writes nothing and answers `superseded`.

## A result that would remove most of the table

A source's website can publish an empty or broken document. So a `mirror` result is **held**, and nothing is written, when it

- is empty while the table has rows, or
- would remove more than half of the stored rows, from 20 stored rows on. Every row the run would remove counts, also the further rows of a key that has more than one.

Caelo keeps the held result as the document's digest, the reader that produced it and its counts (how many rows would stay, be removed, added and changed, and the first keys removed), not as rows. A person then decides:

- **Apply the result** (Settings → Plugins, or the approval card of `propose_apply_plugin_source_result`): the next run, started at once, applies that very document as that reader reads it. The decision names the document and the reader whose counts the person saw (the page's form and the card's proposal both carry them). Should the document, the plugin's version or its settings have changed in between, the result is another one: a click on a page loaded before, or an approval of an older card, finds nothing to confirm, and the new result waits for its own decision. A confirmation never covers counts the person did not see.
- **Keep the entries as they are** (discard): scheduled runs skip the document until it or the reader changes. A discarded result takes no later confirmation; "Fetch now" holds it anew with current counts.

The sync operation itself reads the confirmation from the source's row under its lock. No caller can tell it to apply a shrinking result, and it takes the table, the key and the mode from the plugin's declaration, never from the call.

The AI cannot apply a held result on its own. It reports the counts and asks with the approval card, or discards the result when the operator says so.

## Runs, failures and pausing

| Run | Started by | Behaviour |
|---|---|---|
| Scheduled | The scheduler tick's task `core:plugin-sources`, every 5 minutes: each source that is due: at its schedule's next occurrence after its last run started, and no sooner than 14 minutes after that start. The two are taken independently, so a run that starts minutes after its occurrence (as every run on a tick does) still serves the next occurrence. A declared schedule's occurrences are at least 15 minutes apart (checked when the plugin is reviewed); the 14 minutes are the run's own floor, a minute less so a tick that comes a few seconds early does not push a quarter-hourly source to the tick after. A source that never ran is due at once. | Ends at an unchanged document. Skips a paused source and a discarded document. |
| Fetch now | A person in Settings → Plugins, or the AI (`fetch_plugin_source`). | Reads the document again whatever its digest. Runs a paused source too. |
| Trial run | The same, with "Try without saving" or `dryRun: true`. | Fetches, reads and compares; writes nothing and records nothing; answers what a run would add, change and remove, and whether it would be held. Available once the plugin is active: nothing of a plugin runs before the Owner approved it. |

A run that fails (the address does not answer 200, answers a redirect, sends more than `maxBytes`, the operation throws, a row does not fit) is recorded on the source with its reason and counted. The table keeps its rows, the next scheduled run tries again, and a failure never changes the plugin's status (#1008). Plugin health shows it: `list_plugins`, `get_plugin`, `list_plugin_sources` and Settings → Plugins.

**Pause** stops the scheduled runs of one source until someone resumes it (Settings → Plugins, or `set_plugin_source`). The rows stay.

The request Caelo makes carries nothing of the install: no cookie, no credential, a fixed client name. It follows no redirect, and the address is checked again at connect time for every address its name resolves to, so a name that points at a private network after approval is refused.

## Tools and operations

| AI tool | Does | Operation |
|---|---|---|
| `list_plugin_sources` | Every source of the active plugins and where it stands. | `plugin_sources.list` |
| `fetch_plugin_source` | Fetch now, or a trial run (`dryRun`). | `plugin_sources.request_run`, then the run |
| `set_plugin_source` | Pause or resume; discard a held result. | `plugin_sources.set_paused`, `plugin_sources.discard_held` |
| `propose_apply_plugin_source_result` | Ask the operator to apply a held result (approval card). | `plugins.propose_apply_source_result` → `plugins.execute_proposal` |

`plugin_sources.confirm_held` is the person's own click in Settings → Plugins. Where each source stands is kept in `plugin_source_state` (migration 1230), one row per plugin and source.

## Limits

| Limit | Value |
|---|---|
| Sources per plugin | 4 |
| Document size (`maxBytes`) | at most 8 MiB |
| Rows per result (`maxRows`) | at most 20,000 |
| Answer of the operation | at most 16 MiB as JSON |
| Shortest schedule | every 15 minutes |
| Request | 30 seconds, no redirect |
| The operation's run (installed plugin) | 60 seconds |

Declared list sources show at most 500 rows per key (#1989); a list over more rows needs paging.

## Not in version 1

- Addresses that need a key or a login.
- A source filling more than one table, or a page-keyed table (`ref:` columns).
- A webhook or "ping" that starts a fetch from outside.
- Building and publishing approved pages on their own when only the plugin's data changed (#2017).

## Source

- Declaration and manifest checks: `packages/plugin-sdk/src/external-sources.ts`
- Schedule check: `packages/plugin-sandbox/src/validate.ts` (`externalSourceScheduleProblem`)
- Run, row checks, state, tick: `packages/plugin-host/src/external-sources/`
- Sync: `packages/plugin-host/src/source-sync.ts`
- The call's context and the document: `packages/plugin-host/src/capabilities.ts`, `source-document.ts`
- Fetcher, operations, tools: `packages/admin-core/src/external-sources/`, `ai/tools/plugin-source-tools.ts`
- Tick task: `packages/admin-core/src/scheduler/plugin-sources.ts`
