# The public/admin boundary

Caelo runs two sides that must stay apart (CLAUDE.md §2):

- **The admin side** holds the authoring database `cms_admin`. It runs as `admin_role` in the admin app and its in-process workers.
- **The public side** is the API gateway (`apps/api-gateway`), the only compute a visitor reaches. It uses `cms_public` as `public_role` and nothing else.
- **The staging side** (#1329, epic #763 E10) is the public side's twin for the staging site: the same gateway image with `CAELO_GATEWAY_ENVIRONMENT=staging`, on its own database `cms_public_staging` as `public_staging_role`. It is held to every rule below, and crosswise: neither gateway's login can open the other's database, neither database grants the other's login anything, and each gateway refuses to boot when its environment names the other's database or login. The staging gateway serves the staged site itself behind the gate on every host (#1330, [gateway-hardening.md](./gateway-hardening.md)); its gate key reaches it through `published_staging_site` in its own database only.

The rule: **assume the public side is fully compromised.** That covers the gateway process, its credentials and the whole `cms_public` database. Even then, the attacker must not be able to change anything on the authoring side.

Two consequences follow:

1. **The public side has no path to `cms_admin`** (issue #635). The gateway has no `cms_admin` login. It does not connect to it, and its environment holds no credential for it.
2. **Data from public to admin is untrusted.** Every row the admin reads from `cms_public` may have been written by an attacker. The admin validates it, renders it as text, and never lets it drive a privileged action on its own.

## How the gateway gets what it needs: the published projection

The gateway still needs some authoring state:

- its settings (cookie secret, body cap, captcha);
- the staging gate;
- rate-limit overrides;
- the active plugins;
- the visitor-readable parts of plugin private storage;
- approved comments.

The admin **publishes** exactly that into `cms_public` and, since #1329, into its staging twin `cms_public_staging`. Data flows one way, admin to public, and every publish writes both databases from the same read of `cms_admin`:

| Section | Source (`cms_admin`) | Published to | Kind |
|---|---|---|---|
| `settings` | `site_settings` (gateway columns; each environment its own cookie secret and mail link key) | `published_gateway_settings` | immediate |
| `staging` | `staging_access` | `published_staging_access` | immediate |
| `rate_limits` | `plugin_rate_limit_overrides`, `rate_limit_profiles` | `published_rate_limits` (profile already resolved) | immediate |
| `comments` | `comment_archive`, approved rows (moderated comments and team posts) | `published_comments` | immediate |
| `redirects` | `redirects` | `published_redirects`, staging database only (#1157: live redirects reach the provider at save) | immediate |
| `plugins` | `plugins`, `actors`, `plugin_capability_grants`, `plugin_installation_versions` | `published_plugins`, `published_plugin_grants` | release |
| `plugin:<id>` | the plugin's `visitorProjection` tables, or in manifest format 2 its `publish release` tables and their `columns` (main line only) | `published_plugin_rows` (readable only under that plugin's id) | release |

### Release sections are frozen per Stage (#1329, epic #763 E10)

An **immediate** section is published from the current state, to both databases, right after the write. A **release** section follows the release instead:

- **Stage** freezes it with the build (`deploy.start_trigger`, `freezeRelease` → `projection_releases`, keyed by the deploy run id) and points the staging database at it when the build finishes (`projection_release_pointers`). It is never read back from the staging database, which is no more trusted than the live one.
- **Publish live** points the live database at exactly the state the Stage froze (`deploy.finish_promote`); an Owner's production build at the state it froze; a **rollback** at the state of the build it puts back (`deploy_runs.projection_run_id`). These are the only writers of the live pointer, pinned in `scripts/no-automatic-production-deploy.test.ts`.
- The boot publish and the drain publish each environment's **pointed** state, never the main line. So a staged plugin change (a consent policy version, new plugin settings) cannot reach live visitors before Publish live (#763 N6). Activations, a runtime-installed plugin's new version with its grants, and plugin content follow the release.
- **Narrowing** reaches both databases at once (`narrowRelease`): a plugin deactivated or uninstalled and a grant revoked leave the published state on the next publish, whatever was frozen.
- **A release-signed plugin's approval** is published as the Owner holds it now, on every publish, narrower or wider than at the freeze (#1587). Its code is not part of the release state: each gateway runs the release in its own image, which a Caelo update replaces at once. The approval frozen with the last Stage names the release before the update, so publishing it kept a plugin the Owner had approved again detached on the live gateway (every visitor call a 404, consent-manager's `record_consent` among them) until the next Publish live. The approval decides only whether the code in the image may run; which plugins run, their data and their settings still follow the release.
- An install from before #1329 freezes its current state once as the first release of both environments (the bootstrap, in the admin's boot or the migration job, when it can read every active plugin's rows).
- **A plugin's actor is not frozen** (#1587). A Stage freezes in the transaction of the person or AI who asked for it, and row security on `actors` shows a session only its own row, so a freeze cannot see a plugin's actor. The publisher, a `system` session, adds each published plugin's actor from `actors` on every publish. The actor is the plugin's identity, one per plugin and never replaced, so nothing reaches visitors ahead of Publish live. Every Stage before the fix froze the plugins without an actor, and a gateway attaches no plugin without one ("active but has no actor row"). Such a state heals with the next publish, the admin's boot included. The release test helper (`releaseMainLineForTests`) freezes as a person for the same reason.
- At every Stage the staging inbox (plugin tables of kind `inbox`) is cleared (`stage/staging-inbox.ts`); visitor-state tables are kept.
- The staging database gets its own cookie secret (`site_settings.gateway_staging_cookie_secret`), so the `settings` section never copies the live one there (staging is same-site with live); `projection-releases.integration.test.ts` asserts the two databases share none. A rotation replaces both.

Where each piece lives:

- **What crosses** is declared in `packages/migrations/src/public-projection.ts`, column by column. For plugins, it is the plugin's `visitorProjection` (plugin SDK). Widening the projection is a reviewed change to one of those two places.
- **Freshness.** Triggers in `cms_admin` migration 0281 record every committed write to a source table in `public_projection_outbox`, in the same transaction as the write, and flag that transaction (`caelo.projection_dirty`).
  - **Before the admin call returns.** When a transaction of the admin's `DatabaseAdapter` (an op, or a worker's `withAdminTransaction`) commits with that flag, the adapter publishes the stale sections and waits for it before returning. A revoked grant, a deactivated plugin, an unapproved comment, a rotated cookie secret or a closed staging gate is live on the public side when the admin call returns. If that publish fails, the op reports "saved, but not live yet" instead of success.
  - **Backstop.** The admin also drains the outbox on every scheduler tick (admin-core `createPublicProjectionPublisher`'s `backstop`, the `core:projection-backstop` task of #1140), for writes from anywhere else and for publishes that failed. Until the boot publish succeeded, the backstop retries that instead. Two more paths publish everything: the migration job, after migrating `cms_public`, so a freshly rolled gateway finds its data; and the admin when it boots, but only when it adds something the migration job could not: the projection of a runtime-installed plugin, the first frozen release state that makes possible, or the staging gate key (`projection_boot_publish` records what the last one covered, #1633). Otherwise a booting admin drains, so a scale-out under load does not repeat the full publish on every new instance.
  - **Exactly what was read.** A drain deletes the outbox rows it read, by id, never a range: ids are taken at insert but become visible at commit, so a lower id can commit while a drain runs. Such a row stays for the next drain.
  - **Read under the lock, write without it** (#1594). Publishers read one at a time under a `cms_admin` advisory lock, and the lock ends with the read.
    - Each read takes a generation: the read transaction's id, which a later read always exceeds.
    - The writes to the public databases follow with no admin transaction open.
    - Each public database keeps the newest generation it was written from, per whole write unit (`published_projection_generations`, cms_public 0691). An older read leaves a unit alone, so it never overwrites a newer publish. The row is never deleted, so a section that was removed (a cleared cookie secret) cannot come back from an older read.
    - Comments are versioned one by one (`published_comment_generations`). Moderation publishes them individually, so a later publish need not carry the comments an earlier one did.
    - A publisher of the previous release does not claim. So before writing a unit, a publisher locks the section's row in `published_projection_sections`, which publishers of both releases mark. A mark later than this read, made by the previous release, makes it leave the unit alone.
    - The outbox rows a read covered are deleted after its writes, in a short transaction of their own. A failed write deletes nothing. A unit that was left alone keeps its rows for the next drain.

    Holding the lock across the public writes kept an admin connection idle in its transaction for as long as both public databases took. On 2026-11-11 Postgres ended one such connection at its 60 s idle-in-transaction timeout, and a Stage failed with it.
  - **Plugin rows follow the release.** A `plugin:<id>` outbox row (the plugin's own rows changed in the admin) is consumed without a publish: its content reaches a public database with the next frozen release. A publisher therefore needs no plugin definition to publish; only freezing does, and a freeze that cannot read an active plugin's rows leaves them out for a Stage (which then records the plugin as not running, and Publish live refuses it) or refuses for the bootstrap (#1077 is gone with it: no instance can withdraw what another published).
- **Notification.** After each publish the admin sends `NOTIFY caelo_gateway_settings` on `cms_public`, and the gateway drops its caches.
- **Not published yet is loud.** A section that was never published makes the gateway answer `503` with `ProjectionNotPublished`. That holds for the plugin registry too: while it is unpublished, a request for any plugin is a 503, not a 404 `PluginNotFound`. The gateway never serves an empty answer, so "nothing is active" and "nobody told us" cannot look the same.

On the gateway side, `ctx.adminQuery` is a **read-only** handle over the plugin's published projection (plugin-host `published-state.ts`). A table or column outside the declaration is unreachable, and every write throws.

## What the gateway owns: its own state in `cms_public`

The gateway writes these tables (all in `cms_public`, migration 0280):

- `gateway_request_log`
- `gateway_rate_limit_buckets`
- `gateway_pow_challenges`
- `gateway_plugin_op_events`

The gateway garbage-collects them itself. Every column is bounded by a `CHECK`. `public_role` can insert log and event rows but cannot read them back, and it may insert only their payload columns: `id` comes from the sequence and `created_at` from `now()`.

The admin reads `gateway_plugin_op_events` for one thing: hints for the plugin-data build (#1155, [plugin-baked-data.md](../plugin-baked-data.md)). A visitor call of an operation a plugin declares as a baked-data trigger records the page it changed (`page_id`, cms_public 0372). Since #1338 the gateway writes an op event for such a call only; any other visitor call writes none, because nobody reads it. The admin treats every row as untrusted, as below: a row counts only for a declared visitor trigger of a plugin the admin runs, under that plugin's own slug, and a main-line page that exists in `cms_admin`; it only marks that page for a re-render from authoritative state, and the build rewrites nothing but that plugin's own bake regions in the published files.

### Plugin tables in manifest format 2 (epic #1893)

A format-2 plugin's tables have an outside twin in each public database
when their direction needs one ([plugin-tables.md](../plugin-tables.md)):

- **collect and both:** visitors write here. The admin collects every row within the table's `within` (at most 24 hours): it claims the rows, validates each against the declaration as untrusted data, stores it in the admin twin and keeps only the checks of a both row outside. `environment` is the database the row came from, never a value of the row.
- **publish now:** the admin writes the published columns at once after each write (the `publish-now` consumer). The gateway only reads them.
- `plugin_table_door_counts` (migration 1063): the gateway counts each table's visitor inserts per UTC day and closes the door at `dailyCap`. The admin reads only `capped_at`, for plugin health, as untrusted data.

A compromised gateway can write whatever the visitor grants allow into an
outside twin. The collect parses every column; a row that does not fit is
dropped and counted, and nothing from outside becomes an instruction.

### The mail outbox (#1337)

Each public database has a `mail_outbox` (cms_public migration 0610): the visitor role may insert a row naming a declared mail template of an active plugin, one recipient and one token, and nothing more. The admin drains it on its scheduler tick and sends the mail with the transport configured in cms_admin, which the public side never holds. Text, link and link host come from the plugin's manifest and cms_admin; per-recipient and site-wide caps count a cms_admin ledger; mail from the staging database goes only to cms_admin users. Details: [mail-outbox.md](./mail-outbox.md).

The key that signs unsubscribe links (#1432) is created and held in cms_admin and published one way with the gateway settings, each environment its own. Details: [mail-outbox.md](./mail-outbox.md).

Plugin op records from visitor calls go to `gateway_plugin_op_events`. They never go to `audit_events`: the public side must not be able to forge entries in the admin's audit trail.

`public_role` may insert an op event only for a plugin listed in `published_plugins` (the active plugins the admin published), and only when the slug before the `.` in `operation` is that plugin's slug (cms_public migration 0300). A reader must still validate every row: a stale projection can list a plugin that `cms_admin` has since disabled or removed.

### The visitor-AI ledger and key (#1654)

`visitor_ai_calls` (cms_public 0740) is the spend ledger of visitors' AI conversations. The gateway may insert only a `reserved` row (its worst case, under one advisory lock that also checks every budget) and update only a `reserved` row to `settled` or `released`; ids and times come from defaults. The admin reads it for the cost dashboard and Settings → Visitor AI as untrusted data, row by row (`visitor_ai.spend`), and writes nothing. A forged row can only overstate the spend, or understate it to the gateway that wrote it; the provider's own spending limit, which Settings asks the Owner to set, bounds the key either way.

The visitor-AI key is in neither database. It is a secret of its own per environment, which the admin may add versions to (the Owner's paste) and never read, mounted only in that environment's gateway. The settings the gateway needs (provider, model and its prices, budgets, ceilings, which provider the stored key is for) are published one way with the `settings` section; a plugin's prompt is its visitor-visible configuration, frozen with the release (`published_plugin_visitor_config`). Details: [visitor-ai.md](./visitor-ai.md).

### Rate-limit buckets and the visitor's address

Every bucket is keyed by the client address, never by the visitor id in the `__session` cookie: a client sheds a cookie at will, so a cookie-keyed budget is no limit. (The id itself exists only for a plugin that declares the `visitor_id` consent purpose, and only with the visitor's consent; the captcha does not bind a challenge to it either — a challenge is redeemable once by whoever presents it, for the one operation its proof was solved for (#1332), and the per-address limit on `/api/captcha/challenge` bounds how many a client can collect.) That address is the `X-Forwarded-For` entry `CAELO_TRUSTED_PROXY_HOPS` places from the end (`packages/shared/src/client-address.ts`, re-exported by `apps/api-gateway/src/client-ip.ts`; the MCP-Auth-Proxy uses the same rule): proxies append, so earlier entries are the client's own and forgeable, and the last entry is the closest proxy, not the visitor, when there is more than one hop. The value is a property of each adapter's topology, declared once in `packages/provisioning/src/stack-contract.ts` (`GATEWAY_TRUSTED_PROXY_HOPS`): gcp 2 (external LB), gcp-firebase 1, self-hosted 1 (Caddy), azure 1, aws 2. On gcp-firebase the trusted entry for `/api/**` is a Google front-end proxy that changes from request to request, because the gateway is also reachable directly on `*.run.app` and any entry before Cloud Run's own is forgeable; IP-scoped buckets there bind almost nothing, so per-operation limits are the binding guard (measured in [firebase-hosting-behaviour.md](./firebase-hosting-behaviour.md), #1325). The gateway refuses to boot without the variable, and answers 503 `ClientAddressUnavailable` to a request carrying fewer entries than the topology always appends. Changing an adapter's path to the gateway means updating its entry.

## The one HTTP path to the admin: remote MCP (issues #806, #1328)

Remote MCP clients (claude.ai, ChatGPT, Claude Code over HTTP, Cursor, VS Code) reach the admin's MCP surfaces through the MCP-Auth-Proxy (`apps/mcp-auth-proxy/`), its own public service since #1328. It ran inside the visitor gateway before, where a hole in any visitor handler would have reached the operators' Google ID tokens. The visitor gateway now sends nothing to the admin. The proxy runs as its own service account, which may read only the Google sign-in client and the seal key, holds no project role, ships as a one-file bundle on a distroless image, and has its own process, image and backend on every provider. Its origin is its own where the provider allows it without changing an address connectors hold: on gcp-firebase the run.app URL connectors already use, on azure its Container App's FQDN. On self-hosted the Compose service runs without a public host until remote MCP is available there (it needs an identity proxy, CLAUDE.md §11.B); its `mcp.<domain>` vhost comes with that. On `gcp` it still answers on the site's host (its own load-balancer backend and Cloud Armor policy, the same paths as before), because moving it to a host of its own needs a DNS record, a certificate and a new redirect URI in the Owner's Google sign-in client — a follow-up to #1328, not something an update can do on its own. While remote MCP is unavailable on the provider or not set up, it answers a fixed 404 before it reads the request (E14 a). It gives a compromised proxy nothing:

- **No admin credential, no allowlisted identity.** The proxy is an OAuth broker for the user's own Google sign-in. The bearer it forwards to `/api/mcp/remote/<surface>` is the user's Google ID token (audience: the install's Google sign-in client, which the project's IAP settings list in `oauthSettings.programmaticClients`, #914), the token IAP's programmatic access documents. The client never holds that token bare: its bearer is the ID token sealed with the surface it was approved for (`access-token.ts`), and the proxy refuses it on the other surface. IAP still checks every request; the admin then reads the user from IAP's signed `x-goog-iap-jwt-assertion`. A proxy without a valid token of an allowlisted user is refused by IAP like anyone else.
- **Headers by allowlist, both ways.** Only `authorization`, `content-type`, `accept`, `mcp-session-id`, `mcp-protocol-version`, `last-event-id` and `user-agent` cross to the admin; `x-forwarded-host`/`-proto` are set fresh. An inbound `x-goog-iap-jwt-assertion`, `x-caelo-*` or `cookie` never reaches the admin. Back to the client go only `content-type`, `cache-control`, `mcp-session-id` and `mcp-protocol-version`, plus the proxy's own CORS headers; any 401 becomes the proxy's own `WWW-Authenticate` challenge.
- **No database, no admin code.** `apps/mcp-auth-proxy/src/no-db-imports.test.ts` allows only relative imports, `node:` builtins, `zod` and `@caelo-cms/shared`, and checks the shipped bundle for any database, admin or plugin module. The broker is stateless: what it must remember (the consent token, the Google `state`, the authorization code, the refresh token, a registered client) is sealed with AES-256-GCM under `CAELO_MCP_OAUTH_SEAL_KEY` (plus `CAELO_MCP_OAUTH_SEAL_KEY_PREVIOUS` during a key rotation), purpose-bound per kind. Its configuration is env plus the OAuth client file (a Secret Manager volume the admin writes, `{}` until an Owner sets it up). The routes are rate limited per client address in process (`rate-limit.ts`), by the same address rule as above.
- **Codes go only to known clients, and only after the user approves.** Registration (DCR, CIMD) is open, so the redirect-URI allowlist (`redirect-allowlist.ts`) decides where an authorization code may go: the listed vendor callbacks and RFC 8252 loopback. Because some allowlisted callbacks belong to platforms where anyone can own a callback id, `/authorize` first shows a consent page on the proxy's own origin (`consent.ts`: where the user is sent back to, the app's self-chosen name marked unverified, the surface). Approve is bound to a `__Host-` cookie in the user's browser, and Google's callback is refused in a browser that did not approve. CIMD documents are fetched only from `claude.ai` and `chatgpt.com`.
- **Grants are bounded.** The broker checks the PKCE verifier itself before calling Google, binds each grant to the resource it was authorized for (RFC 8707), and stops refreshing 30 days after the sign-in.

## Reading public data on the admin side

Everything the admin reads from `cms_public` crosses a trust boundary. The rules:

1. **Validate at the boundary.** Each row must match a strict, bounded Zod schema when it is read. A row that does not fit is dropped and counted, never coerced (`parseUntrustedRows`, admin-core `untrusted/public-data.ts`).
2. **Render as text.** Svelte interpolation only. Never `{@html}`, never a markdown renderer that turns links or images into live elements.
3. **Never drive a privileged action without a human or validator step.** A public row can be a *hint*. Example: a plugin op event can schedule a plugin-data build (#1155), but only for a declared trigger and a page that exists in `cms_admin`, and the build re-renders from authoritative state. A public row is never an instruction.
4. **Never instructions to the AI.** Every plugin tool result reaches the admin AI wrapped in `<untrusted-plugin-data>` (`untrustedToolResult` in `@caelo-cms/shared`), and the static system prompt says what that means. Prompts built from visitor text fence it the same way. The admin AI holds publish and deploy tools (#763 M8).

Every read path and how it meets these rules: [public-admin-read-paths.md](./public-admin-read-paths.md).
5. **No reverse sync.** The admin never copies public state into a table it trusts, unless a validator or a human decides first. Example: comment moderation archives a comment only through the Zod-validated `comment_archive.insert`, on an Owner or AI decision.

## Guardrails that keep it so

Each one fails loudly. Do not widen any of them to make a change pass: the change is what breaks the boundary.

Every role and database the guardrails name is the install's own (#1689): the names below are the defaults of the install's name map, and on a Postgres server several installs share, each guardrail checks that install's names and, where marked, that nothing reaches another install ([shared-postgres.md](./shared-postgres.md)).

| Guardrail | Where | Fails when |
|---|---|---|
| **Boot refusal (env)** | `apps/api-gateway/src/database-env.ts` (`adminDatabaseAccessInEnv`) | `CAELO_GATEWAY_ENVIRONMENT` is not `live` or `staging` (#1329), or the gateway's environment offers database access besides its own login: the live gateway's is public_role on cms_public, the staging gateway's public_staging_role on cms_public_staging, and a value naming the other environment's database or login is refused like a cms_admin name. Only `PUBLIC_DATABASE_URL` (public_role on cms_public) and `PUBLIC_DATABASE_PASSWORD` may be database-related. Refused: any other variable whose name has a database, `PG*`, DSN or password token (`DATABASE_URL`, `PGPASSWORD`, `DB_ADMIN_PASS`, …); any value holding a Postgres URL or a libpq keyword string (`host=… dbname=… user=…`) or naming `cms_admin`, `admin_role` or `gateway_role`; the same for the file a `*_FILE` variable names and for every file in `/run/secrets` and `/var/run/secrets`. Not detectable: a bare password under a name with no such token, or a secret file at a path nothing names; the database check below and the adapter tests cover those. The error names variables and files, never values. |
| **Boot refusal (database)** | `databaseIsolationProblems`, run by `server.ts` at boot | The gateway's login can `CONNECT` to cms_admin, (#1329) to the other environment's public database, or (#1689) to any other database on the server that is not open to every login, or its own database carries `dblink`, `postgres_fdw` or a foreign server. The REVOKEs that close it are migrations, so no install deploys a gateway before them: on Google Cloud the installer's first `pulumi up` withholds the gateway while it has never started, the migrations run, and the next `up` declares it (`packages/provisioning/src/gateway-bootstrap.ts`, `stack-gateways.ts`); self-hosted starts the gateways only after `migrate` (`self-hosted-start.ts`); `upgrade` migrates before it rolls a gateway. |
| **No admin pool** | `DatabaseAdapter({ adminDatabaseUrl: null })` | Code in the gateway reaches for cms_admin: `AdminDatabaseUnavailableError`. |
| **Role audit** | `packages/migrations/src/role-audit.ts`, run after every migration (install, `upgrade`, in-cloud upgrader, self-hosted) | `public_role`, `public_staging_role` or `PUBLIC` holds any privilege on a cms_admin object (table, column, schema, sequence, function, default privileges); either gateway login may connect to cms_admin or to the other's public database, belongs to a privileged group, or lacks its database limits; `PUBLIC` may connect to any of the three databases (#1329). Also fails when a public database holds a bridge to another database, or (#1329) grants anything (privilege or row-level policy) to the other environment's gateway login. Since #1689 also when a role of the install may connect to another install's database, or one of the install's databases holds anything (owner, privilege, policy, database grant) of another install's role. The migration job exits non-zero and nothing rolls. |
| **Import graph** | `apps/api-gateway/src/gateway-boundary.test.ts` | The gateway entry point or any shipped plugin reaches an admin-only package (`admin-core`, `migrations`, `provisioning`, …), or the gateway's operation registry holds an operation on cms_admin. |
| **Migration lint** | `packages/migrations/src/grant-lint.test.ts` | A cms_admin migration grants anything to `public_role`, `public_staging_role` or `PUBLIC`, or (after 0281) to `gateway_role`; a cms_public migration names `public_staging_role` (the staging run retargets `public_role`, runner.ts `installNameTokens`, #1329). A grantee computed at run time (`' TO ' \|\| role`, `format('… TO %I', …)`) fails unless the line carries a `-- caelo:dynamic-grantee <reason>` annotation. Also fails when any migration installs a cross-database bridge. |
| **Runtime grant check** | `packages/plugin-sandbox/src/schema.ts` (`grantStatement`) | The plugin schema DDL the admin runs at boot grants to a role outside the allowed set for its database: admin_role in cms_admin, public_role and admin_role in cms_public, public_staging_role and admin_role in cms_public_staging (#1329). The former `gateway_role` gets nothing; the provisioning DDL only revokes what it held. The emitters take the install's roles (`publicGrantTargets`, `adminGrantTarget`, from the adapter's `installNames`, #1689) and have no default. |
| **Directions → grants** | `packages/plugin-sandbox/src/tables-schema.ts` (`outsideTablesFromSpec`, epic #1893); test `packages/plugin-host/src/tables/tables.integration.test.ts` | A format-2 table's visitor privileges differ from its direction (collect: `INSERT(visitors.insert)`, `SELECT(id)`; both: `SELECT(id, checks)`, `INSERT`, `UPDATE(visitors.update)`, `DELETE` if declared; publish now: `SELECT(id, columns)`; others: no outside twin). The test also writes as `public_role` what a compromised gateway would. |
| **Table kinds → grants** | `packages/plugin-sandbox/src/schema.ts` (`publicTableGrants`, #1332); test `packages/plugin-host/src/table-kind-grants.integration.test.ts`, over both public databases (#1329) | A plugin table's visitor-role privileges differ from its declared kind (published: SELECT; inbox: INSERT; visitor-state: all four; private: none), or a public operation is declared to read an inbox or private table or write a published or private one (`checkPublicSurface`). Every load revokes the visitor role's privileges and grants the kind's; the test also connects as `public_role` and tries what a compromised gateway would. |
| **Public-operation contract** | plugin-host `public-contract.ts`, dispatch.ts (#1332); snapshot `public-surface.test.ts` | A visitor call reaches a handler without a proof-of-work bound to `<slug>.<op>` (unless the manifest declares `captcha: "none"`), with a body its `input` schema refuses, or reads a failure text the handler did not word for visitors. The snapshot fails on any undeclared change of a shipped plugin's surface. |
| **Adapter env** | `packages/provisioning/src/gateway-env-isolation.test.ts` | The gateway service on any adapter (gcp, gcp-firebase, self-hosted Compose, azure, aws) gets a cms_admin URL, role or credential, or (#1329) anything of the staging database, or its identity can read a secret that unlocks one (the staging login's password included): GCP secret bindings of the gateway SA, the AWS gateway task role's policy, Azure Key Vault access, the Compose service's secrets and mounts. It must also say it is the live gateway (`CAELO_GATEWAY_ENVIRONMENT=live`). |
| **Staging isolation** | `packages/migrations/src/staging-isolation.integration.test.ts` (#1329) | A live-gateway login opens cms_public_staging or the staging login opens cms_public or cms_admin (Postgres-enforced, connecting as each), the two public databases' visitor privileges differ, or a Cloud SQL-shaped staging database is not closed by migration 0530. |
| **Install isolation** | `packages/admin-core/src/__tests__/shared-postgres.integration.test.ts` (#1689) | On one server with a second install: a login of either install opens a database of the other, a role of one may `SET ROLE` to a role of the other, a plugin provisioned for one grants to the other's roles, the role audit passes a cross-install grant, CONNECT or policy, or a template copy differs in any owner, privilege, policy or database setting from the freshly migrated template. |
