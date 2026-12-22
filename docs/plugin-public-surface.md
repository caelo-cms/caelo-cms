# A plugin's public surface

What a visitor can reach of a plugin is declared in its manifest and enforced by the host and by Postgres, never left to the plugin's code (issue #1332, epic #763 decisions E4, E10, E12). Since #1340 (E2-B) it is also *done* by the host: a public operation is a declaration core code runs, and no plugin code ever answers a visitor — the API gateway carries no plugin code at all. The SDK half lives in `packages/plugin-sdk/src/public-surface.ts`, `public-run.ts` and `public-run-tables.ts`; the host half in `packages/plugin-host/src/public-contract.ts` (the contract), `public-run-host.ts` and `public-blocks/` (what runs) and `packages/plugin-sandbox/src/tables-schema.ts` (the outside tables and their grants). The tables are declared once in `tables` (manifest format 2, [plugin-tables.md](./plugin-tables.md)).

## Public operations are contracts

Each entry of `publicOperations` is an object:

| Field | Meaning |
|---|---|
| `name` | The operation's name (`/api/plugin/<slug>/<name>`). Not one of `operations`: a public operation is only its `run`. Anything not listed is refused a visitor call (default deny). |
| `kind` | `read` changes nothing; `write` stores visitor input. A `read` may not declare `writes`. |
| `input` | A Zod schema of the request body. The manifest carries its JSON Schema. |
| `captcha` | `required` (the default) or `none`. |
| `rateLimit` | `{ max, windowSeconds }` per client address. An Owner override still wins; without either the gateway default applies (30 per 60 s). |
| `reads` / `writes` | The tables the run reads and writes; they must cover what the run declares. A table it writes is not read unless it is in `reads`. |
| `run` | What the host does (below). |

Before the run, dispatch (`runPluginOperation`, so no entry point can skip it):

1. removes the gateway's proof field `_caelo_captcha` from the body;
2. refuses an operation whose captcha is `required` unless the gateway verified, for this request, a proof-of-work solved for exactly this operation, or the Owner turned the captcha off site-wide (`CaptchaRequired`, 403);
3. parses the body with `input` and refuses it on any mismatch (`InvalidInput`, 400; the logged detail lists paths and Zod's messages, never the values). The run receives the parsed value. On the gateway `input` is compiled from the manifest's JSON Schema, so a transform (`.trim()`) or a refinement does not reach it: say it in the run (`trim: true`, a check) instead.

While it runs, the host's handle on the outside tables (`PublicRunContext.query`, which only the gateway builds) reaches only the declared `reads` and `writes`. No plugin code holds it.

After it, a refusal and a failure are told apart: a failed check (and a block's own refusal) is a refusal (`Rejected`, 422) and is not recorded as a plugin error; anything else (a database error, a host error) is a failure (`OperationFailed`, 500). No error text reaches a visitor: the gateway answers every error with only `{ kind, requestId }` (#1326) and writes the detail, including a refusal's words and the validation issues, to its log under that id. Inside the host, `visitorSafeResult` also replaces a failure's text with one generic sentence, so no other entry point can leak it either.

A system caller (a seed, a test, a migration) may run a declaration too, its input checked against `input`; no other origin reaches a public operation except as a visitor.

`captcha: "none"` is a reviewed declaration in the signed manifest, not a runtime switch. Use it for reads and for writes a rate limit alone may guard, such as a consent click (`record_consent`) or a logout.

### The proof is bound to the operation

The challenge from `GET /api/captcha/challenge` is solved over `<challenge>|<slug>.<operation>|<nonce>` (`powPreimage` in the gateway, `attachCaptchaProof(slug, operation)` in the component kit). The gateway verifies it against the operation of the request it came with, so work done for one operation pays for no other. A challenge is still redeemable once.

## What a run does (#1340)

| `run.action` | Does | Options |
|---|---|---|
| `insert` | One row into a collect or both table, only into its `visitors.insert` columns. The table's `dailyCap` is the door: past it the insert writes nothing and answers `TooManyToday` (429). | `values` (at least one column), `checks`, `honeypot`, `onlyIf`, `drop`, `answer` |
| `list` | Rows of a publish release table (its released rows), a publish now table (its outside twin) or the checks of a both table: `id` plus the published columns or the checks. A collect table is never read. | `where`, `orderBy`, `orderDir`, `limit` (≤ 1000), `columns`, `as` (the answer's key) |
| `block` | A core building block, configured by `options`. | see the blocks below |

A value (`values`, `where`) comes `from` one of: `input` (a top-level field or `a.b`; `trim`, `optional` to leave an absent field out, `orElse` for the value an absent field stands for, `distinct` for an array), `visitor` (`key: "id"`, the consented visitor id or null, #677), `const`, `now` (ISO time) or `today` (UTC date).

An insert's extras, in the order the host applies them:

1. `honeypot` — a field bots fill; when it holds anything the visitor gets its `answer` and `store: "nothing"` stores nothing, `"marked"` stores the row with its `values` overriding (a form's `status: "spam"`).
2. `onlyIf` — a `column` of a row a visitor call may read must equal `equals`, or with `config: "<leaf>"` (#1655) the plugin's released value of a `visitorVisible` config leaf must; otherwise the visitor gets its `answer` and nothing is stored (a switch the Owner sets, such as counting searches or keeping the site assistant's feedback). A config switch is published with the release (`published_plugin_visitor_config`), so it goes live with the Publish live that ships it; where no released value is readable (an admin process), nothing is stored.
3. `drop` — any of its `fields` that looks like personal data (`email`, `phone`, `long-number`: six digits in a row or card/IBAN groups) answers its `answer` and stores nothing (`matchesDropPattern` in the SDK).
4. `checks` — `not-blank`, `equals-row` (the field equals a column of a published row: the current policy version), `all-in` (every element is a value of a published column: known consent categories). A failed check refuses with its `refusal` words.
5. the insert; every value is checked against its column kind first, and an answers column declared `{ fields: … }` against its released definition: no field the definition lacks, every `required` one filled, an `email` an address, a `number` a number, a `checkbox` true or false, and a field with `options` one of them (#1829). `answer` may name `{ from: "inserted-id" }`.

The manifest lint (`checkPublicSurface`, with `checkPublicRunTables` from `plugin-sdk/src/public-run-tables.ts`) refuses a run that reaches beyond the plugin: a table it does not declare (another plugin's, a core one), a column a table does not declare, a table whose direction the action may not touch, a column a visitor call cannot read, a block whose tables, indexes, mails or capability are missing, reads and writes that do not cover the run, and a public operation that is also a code operation. A run's `of` and the `form-fields` check of manifest format 1 are refused with their next step: the direction says where a table is read, and an answers column declared `{ fields: … }` is checked at every insert.

The core building blocks (`PUBLIC_BLOCKS`) and the tables each needs (`PUBLIC_BLOCK_TABLE_CONTRACTS`; the lint names what a table lacks):

| Block | Tables |
|---|---|
| `visitor-auth.signup`, `.verify-email`, `.login`, `.logout`, `.me`, `.request-password-reset`, `.reset-password` | Visitor accounts and sessions (#1334): mandatory e-mail verification, argon2id bounded per process, no account enumeration, single-use tokens, the per-account login throttle, cookie-only sessions; locked from AI regeneration (CLAUDE.md §2). `auth_config` (publish release: `signup_open`, `password_min_length`); both tables `accounts` (`email`, `email_hash`, `password_hash`, `confirmed_at`, `blocked`), `sessions`, `reset_tokens`, `verification_tokens`, `login_throttle`, found by hash only |
| `double-opt-in.*` | `options.table`, a both table with `email`, `email_hash`, `confirm_token_hash`, `confirm_expires_at`, `confirmed_at`; `options.mail` names the confirmation mail |
| `mail.unsubscribe` | The host-signed link of a mail the plugin sent (#1432): sets `options.column` (`timestamp_nullable`) of the row of `options.table` (both) the token names, once |

A block's mails are declared `on: { send: true }, to: { recipient: true }`.
The block names each mail on the visitor-write hook event (`blockMails`);
the gateway's mail hook sends it. `comment-thread.read` was removed
(#1895): comments are page data, and a run naming it is refused with that
next step.

An account's address reaches the admin with the next collect; outside
stay the hash, the password hash and the time it was confirmed. An
account is never found by its address.

## Every table has a direction

A table's `direction` ([plugin-tables.md](./plugin-tables.md) §2.1) decides whether it has an outside twin in each public database and what the visitor role may do there. The grants are generated from it on every load (`outsideTablesFromSpec`), after revoking what the role held, so a direction that narrows takes effect at once:

| Direction | Outside twin | Visitor role |
|---|---|---|
| `collect` | yes; the admin collects its rows | `INSERT (visitors.insert)`, `SELECT (id)` for `RETURNING` |
| `both` | yes; the admin collects what visitors change and publishes the checks | `SELECT (id, checks)`, `INSERT (visitors.insert)`, `UPDATE (visitors.update)`, `DELETE` if declared |
| `publish: { when: "now" }` | yes; the admin publishes each change | `SELECT (id, publish.columns)` |
| `publish: { when: "release" }` | no; the release carries `publish.columns` (`published_plugin_rows`) | read through the published reader only |
| `adminOnly` | no | nothing |

Postgres enforces this because the public side is assumed compromised ([dev/public-admin-boundary.md](./dev/public-admin-boundary.md)). Inserts into an outside twin choose the row id in the host.

The generator takes its target as a parameter (`PublicGrantTarget`: database, visitor role, admin role), so the staging database (#1329) gets the same grants from the same declaration. Rows visitors write on the staging site are the admin's test data (`environment = 'staging'`); nothing of either database is read back into cms_admin except through the collect, as untrusted data.

## Host requirements

`requires: ["email"]` says the plugin cannot work without a mail transport. `plugins.activate` and "Approve this release" refuse it while none is configured, `email_config.set` refuses to switch the transport off while it runs, and each error names the step (CLAUDE.md §2: no half-working plugin).

## Mails

A plugin mails only the mails it declares in `mails` (manifest format 2, [dev/mail.md](./dev/mail.md)): when each goes out, to whom, its subject and text. The gateway sends the mails declared on a visitor's insert or operation, and the ones a core block names (a sign-up confirmation, a password reset, a double opt-in), inside the visitor's request with its own key; plugin code never sends one there. The declarations are part of the public-surface snapshot below. `mailTemplates` and the public mail outbox were removed (#1896): a manifest that names `mailTemplates` is refused with the next step.

A mail to a list's recipients (`to: { recipient: true }`, sent with `ctx.email.send` from a worker or an approved call, such as a campaign) declares its unsubscribe link as `mailUnsubscribe` (#1432): a public write operation that requires `token` and nothing else. The host signs the token per recipient (the send's `unsubscribeRecipientId`) and refuses that operation without one, on every route; a mail client's one-click POST (RFC 8058) reaches it without a proof-of-work on that signature. It is in the snapshot too. See [dev/mail.md](./dev/mail.md).

## Approval is bound to the manifest

The Owner's approval of a shipped plugin records the digest of its whole manifest (`plugins.approved_manifest_digest`). A release that changes the manifest, including any of the above, stops the plugin in the admin and the gateway until the Owner clicks "Approve this release" at Settings → Plugins. Publish live refuses while it waits, and Settings → Plugins and Settings → Updates say so. The approval reaches the live and staging gateways with the admin's next publish, without a Publish live (#1587): they already run the new release from their images. The Owner can also approve before the update (#1894): Settings → Updates shows, for the release it offers, each shipped plugin whose manifest the release changes, with the same permissions and changes as the approval dialog, read from the release manifest. Approved there, the plugin runs in the admin and the gateways right after the update; the approval is bound to the manifest digest, so another manifest still stops (`docs/dev/release-manifest.md`, "Shipped plugins"). A changed public surface is pinned by `packages/plugin-host/src/public-surface.test.ts`, whose snapshot shows every change in review.

## Example

```ts
// SPDX-License-Identifier: MPL-2.0
import { definePlugin, z } from "@caelo-cms/plugin-sdk";

const submitInput = z
  .object({ pageId: z.string().uuid(), stars: z.number().int().min(1).max(5), body: z.string().max(2000) })
  .strict();

export default definePlugin({
  slug: "reviews",
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {
    reviews: {
      description: "Reviews visitors send.",
      columns: { page_id: "uuid", stars: "int", body: "text" },
      direction: { collect: { within: "1h" } },
      visitors: { insert: ["page_id", "stars", "body"] },
      retention: { live: "365d" },
      dailyCap: 500,
    },
    review_settings: {
      description: "Whether reviews are open.",
      columns: { open: "bool" },
      direction: { publish: { when: "release", columns: ["open"] } },
    },
  },
  publicOperations: [
    {
      name: "submit",
      kind: "write",
      input: submitInput,
      rateLimit: { max: 5, windowSeconds: 60 },
      reads: ["review_settings"],
      writes: ["reviews"],
      // Stored only while the Owner keeps reviews open; answered alike when closed.
      run: {
        action: "insert",
        table: "reviews",
        values: {
          page_id: { from: "input", field: "pageId" },
          stars: { from: "input", field: "stars" },
          body: { from: "input", field: "body", trim: true },
        },
        onlyIf: {
          source: { table: "review_settings" },
          column: "open",
          equals: true,
          answer: { accepted: true },
        },
        checks: [{ check: "not-blank", field: "body", refusal: "a review needs a text" }],
        answer: { accepted: true, id: { from: "inserted-id" } },
      },
    },
  ],
  // Admin-side code only; nothing here answers a visitor.
  operations: {},
});
```
