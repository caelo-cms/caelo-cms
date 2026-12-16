# Architecture

This is the deep-dive companion to [`CLAUDE.md`](./CLAUDE.md). CLAUDE.md is the engineering-rules file (read first, kept short). This file answers *"how does Caelo fit together?"* — broken into four focused diagrams plus a guide to where things live in the repo.

For the *why* behind every choice (RLS, two databases, snapshots, no-fallbacks, etc.) see [`CMS_REQUIREMENTS.md`](./CMS_REQUIREMENTS.md). End-user documentation (install, editing, plugins, MCP) lives in the CMS at [caelo-cms.com/docs](https://caelo-cms.com/docs/), built in Caelo itself; the developer docs are indexed in [`docs/README.md`](./docs/README.md) (CLAUDE.md §10).

---

## 1. System overview — what runs where

```mermaid
graph TD
  subgraph edge["Edge"]
    Caddy["Caddy proxy<br/>:8081 staging · :8082 production"]
  end

  subgraph apps["apps/"]
    Admin["apps/admin<br/>SvelteKit + adapter-node (on Bun)<br/>authoring UI · /edit · /settings · API"]
    StaticGen["apps/static-generator<br/>subprocess invoked at deploy<br/>emits HTML to output/&lt;env&gt;/"]
    Gateway["apps/api-gateway<br/>public plugin writes<br/>public_role on cms_public only<br/>no cms_admin login"]
  end

  subgraph pkgs["packages/"]
    AdminCore["packages/admin-core<br/>ops registry · AI tools · chat-runner<br/>audit · snapshot emitter"]
    QueryApi["packages/query-api<br/>defineOperation · Validator · Adapter<br/>the chokepoint"]
    Shared["packages/shared<br/>Zod schemas · two-pass composer<br/>list types · list resolver"]
    Migrations["packages/migrations<br/>SQL migrations · drizzle-kit"]
    Provisioning["packages/provisioning<br/>Pulumi + Compose<br/>self-hosted · GCP (AWS/Azure planned)"]
    PluginSdk["packages/plugin-sdk<br/>P11+ · definePlugin · sandbox SDK"]
  end

  subgraph dbs["Databases · FORCE RLS on every table"]
    CmsAdmin[("cms_admin<br/>admin_role<br/>authoring · pages · modules<br/>plugin tables · visitor data<br/>snapshots · chat · audit")]
    CmsPublic[("cms_public<br/>public_role · declared columns only<br/>visitor writes until collected<br/>check values · published state")]
  end

  Caddy --> Admin
  Caddy --> Gateway
  Caddy -. serves built HTML .-> StaticGen

  Admin --> AdminCore
  AdminCore --> QueryApi
  AdminCore --> Shared
  Gateway --> QueryApi
  StaticGen --> AdminCore
  StaticGen --> Shared

  QueryApi -- admin_role --> CmsAdmin
  QueryApi -- public_role --> CmsPublic
  Gateway -- "public_role only" --> CmsPublic
  AdminCore -. "publishes the declared projection (one way)" .-> CmsPublic
  AdminCore -. "collects visitor rows (within 24 h)" .-> CmsPublic

  Migrations -. apply on boot .-> CmsAdmin
  Migrations -. apply on boot .-> CmsPublic

  Provisioning -. provisions .-> Caddy
  Provisioning -. provisions .-> CmsAdmin
  Provisioning -. provisions .-> CmsPublic
```

**Key invariants** (see [CLAUDE.md §2](./CLAUDE.md#2-non-negotiable-invariants)):

- **The public side has no path to cms_admin** (#635). The API gateway connects to cms_public only, as `public_role`; it holds no cms_admin login of any role and refuses to boot when its env offers any database access besides `PUBLIC_DATABASE_URL`. Its own state (request log, rate-limit buckets, captcha challenges, its mail ledger, each plugin table's daily door count) lives in cms_public. What it needs from authoring state (its settings, the staging gate, rate limits, the active-plugin registry, the rows of each plugin table declared `publish`, the mail design and templates) the admin **publishes** into cms_public, one way, kept current by an outbox the source tables' triggers write in the same transaction (`packages/migrations/src/public-projection.ts`). Its plugin host is dispatch-only and reads only that projection (`packages/plugin-host/src/published-state.ts`). What visitors write is only in transit there (epic #1893): each plugin table is declared once with a direction, and the admin collects a collect or both table's rows into the plugin's tables in cms_admin within the declared window (at most 24 hours, the scheduler tick at the latest) and deletes them outside, leaving only declared check values (hashes, tokens, expiry times, flags) while they are valid ([docs/plugin-tables.md](./docs/plugin-tables.md)). The gateway also sends the mails a visitor's write triggers, with its own key per environment ([docs/dev/mail.md](./docs/dev/mail.md)). Everything the admin reads back from cms_public, a collected row included for as long as it is kept, is **untrusted input**: Zod-validated at the boundary, rendered as text, never an instruction or a privileged trigger on its own. Details and the guardrails that keep it so: [docs/dev/public-admin-boundary.md](./docs/dev/public-admin-boundary.md). Every role has its own password secret, so the gateway's service account cannot read admin_role's. Staging has its own twin database, `cms_public_staging`, with its own gateway login (`public_staging_role`) that reaches no live data and the reverse (#1329); the admin publishes the projection to both, its plugin data frozen per Stage and promoted to live only by Publish live.
- RLS is `FORCE`d on every table in both databases — role isolation alone is not enough.
- **Role and database names are the install's own** (#1689). The names above are the defaults of one name map per install (`CAELO_INSTALL_NAMES`, `@caelo-cms/shared` install-names.ts). The migration runner renames them in every migration file, and the adapter, the gateway, plugin schema DDL and the role audit all check or write the install's names. So several installs can share one Postgres server. No login of one connects to another's databases, and the role audit refuses any grant across installs. A new install can be copied from a template in seconds instead of migrated: [docs/dev/shared-postgres.md](./docs/dev/shared-postgres.md).
- The static generator runs as a subprocess at deploy time. It is not a long-running service. It has no plugin host of its own: every plugin answer a build needs (code list sources, head contributions, public URLs, content variants, withheld modules, client assets) is a call back over its stdio to the admin's plugin host (`packages/plugin-host/src/build-services.ts`, #605), so the published site gets what the preview shows. Plugin page data is no call: the generator reads each declared source a batch of pages shows from the plugin's tables itself, one statement per source and batch, and renders it through the site's modules; no plugin code runs ([docs/plugin-page-data.md](./docs/plugin-page-data.md)).

---

## 2. Content composition — how a page becomes HTML

Four primitives wired top-down. A **layout** owns site-wide chrome; a **template** defines a page-type's blocks; a **page** binds to one template and references modules; **modules** are the leaf content units. Composition is two-pass: template fills first, then the layout wraps it.

```mermaid
flowchart LR
  subgraph primitives["Content primitives"]
    Layout["LAYOUT<br/>site-wide chrome<br/>html with named &lt;caelo-slot&gt;<br/>blocks: header · content · footer"]
    Template["TEMPLATE<br/>page-type structure<br/>fills layout's `content` slot<br/>blocks: hero · body · sidebar · …"]
    Page["PAGE<br/>the URL surface<br/>slug · parent page · title · status<br/>path = parent chain + slug"]
    Module["MODULE<br/>html + css + js<br/>live-referenced · reused"]
  end

  Template -->|templates.layout_id| Layout
  Page -->|pages.template_id| Template

  subgraph attachments["Module attachment rows"]
    PageModules["page_modules<br/>(page, block, position) → module<br/>per-page slot fills"]
    LayoutModules["layout_modules<br/>(layout, block, position) → module<br/>site-wide slot fills"]
  end

  Page --> PageModules
  Layout --> LayoutModules
  PageModules -->|module_id| Module
  LayoutModules -->|module_id| Module

  subgraph composer["Two-pass composer · packages/shared/preview-compose.ts"]
    Pass1["pass 1<br/>applySlotReplacements(template.html, page_modules)<br/>→ inner body"]
    Pass2["pass 2<br/>applySlotReplacements(layout.html,<br/>{ content: inner, header / footer / nav: layout_modules })"]
    Pass1 --> Pass2
  end

  Page -. composed by .-> Pass1
  Layout -. composed by .-> Pass2

  subgraph lists["Lists · packages/shared/lists"]
    Resolver["list resolver<br/>shared / local lists, page queries,<br/>system + plugin sources"]
  end
  Theme["active theme<br/>emits :root{--token:value} into &lt;head&gt;"]

  Resolver -. list fields read entries .-> Pass1
  Resolver -. list fields read entries .-> Pass2
  Pass2 -. injects at render .-> Theme

  Pass2 --> Output["composed HTML<br/>used by /edit preview AND apps/static-generator"]

  SiteDefaults[("site_defaults<br/>singleton row<br/>default_layout_id")]
  SiteDefaults -. consulted at create-time only .-> Template
```

**No-fallback rule** (see [CLAUDE.md §2](./CLAUDE.md#2-non-negotiable-invariants)): missing layout `content` slot, an unbound or missing list (`list-unbound` / `list-missing` markers), missing template/layout where required → `ComposeError` / structured `HandlerError`. Never silent recovery. `site_defaults` is a *create-time* resolver, NOT a render-time fallback.

**One `add_module` tool with three targets, picked by intent:**

| user says… | tool | blast radius |
|---|---|---|
| "add a CTA on this page" | `add_module` (`target: 'page'`) | one page |
| "add a hero on every blog post" | `add_module` (`target: 'template'`) | all pages on the template |
| "add a footer on every page" | `add_module` (`target: 'layout'`) | all pages on the layout |
| "move the hero to the header" | `move_module` (`toBlockName`; `fromBlockName` + `fromPosition` when the module is placed twice+) | same page, cross-block; one placement, its content moves with it |
| "show testimonials before gallery" | `move_module` (no `toBlockName`) | same page, same block |
| "remove the second CTA" | `remove_module_from` (`blockName` + `position` when the module is placed twice+; `allPlacements: true` only for "remove all of them") | one placement; the others keep their content |
| "duplicate this page" | `duplicate_page` | modules carry by reference |
| "switch this page to landing-tpl" | `repoint_page_template` | modules migrate; orphan disposition required |
| "add Careers under Company" | `patch_list_items_many` | the shared menu list; every module bound to it |
| "make the primary brighter" | `set_theme_tokens` | the active theme |

Whatever the target, `add_module` writes through ONE op, `pages.place_module`: a minted module, the placement(s) and their initial `values` commit in one transaction (every page of a template included), so a value that does not fit leaves nothing behind (#1246).

Mutations on layouts and site_defaults are Owner-only (`actorScope: ["human","system"]`); AI calls return `ActorScopeRejected` and the chat surfaces a permission message instead of retrying.

---

## 3. Write path — from user click to Postgres row

Every mutation — form action, AI tool call, deploy trigger — traverses the same chain. The Validator is the chokepoint; the adapter binds the actor identity to the transaction so RLS policies see the right scope.

```mermaid
graph TD
  Click["user click /<br/>AI tool call /<br/>deploy trigger"] --> Op{"defineOperation<br/>registry lookup"}
  Op -->|name unknown| Reject1["fail: UnknownOperation"]
  Op -->|known| ActorCheck["actor scope check<br/>actorScope: human / ai / system"]
  ActorCheck -->|out of scope| Reject2["fail: ActorScopeRejected<br/>chat surfaces 'ask Owner'"]
  ActorCheck -->|in scope| Validate["Zod Validator<br/>shape · types · enum membership"]
  Validate -->|invalid| Reject3["fail: ValidationError<br/>structured field paths"]
  Validate -->|valid| Begin["Adapter opens transaction<br/>BEGIN"]
  Begin --> SetActor["set_config('caelo.actor_id', …, true)<br/>set_config('caelo.actor_kind', …, true)<br/>(local to this tx → drives RLS)"]
  SetActor --> Branch{"chat-branch<br/>aware?"}
  Branch -->|yes| BranchSet["set_config('caelo.chat_branch_id', …)<br/>writes tagged with chat_branches.id"]
  Branch -->|no| Handler["handler runs<br/>SQL via Drizzle / Bun SQL"]
  BranchSet --> Handler
  Handler --> Audit["recordAudit(tx, op, actor, ok, inputHash)<br/>same transaction"]
  Audit --> Snapshot["emitSnapshot(tx, entity, opKind)<br/>page · module · template · pageLayout snapshots<br/>same transaction"]
  Snapshot --> Commit["COMMIT"]
  Commit --> Effects["post-commit effects<br/>afterCommit(tx, …) — in-process follow-ups<br/>(plugin host stop/resume, schema drops)"]
  Effects --> Result["Result&lt;T, E&gt;<br/>returned to caller"]

  Handler -.->|throws| Rollback["ROLLBACK<br/>audit + snapshot rolled back atomically"]
```

**Branch-aware writes.** Every chat writes to a branch, not to main. By default that is the site's one shared draft (`site_draft`, `packages/admin-core/src/draft.ts`): all chats bind to it and see each other's unstaged changes. An experiment or a site migration moves its chat onto an isolated branch first (`start_isolated_branch`). Snapshots emitted from a chat are tagged with the branch's `chat_branch_id` and stay pending until a Stage merges the selected chats' snapshots into main and rebuilds staging (`packages/admin-core/src/stage/stage-chats.ts`). Publish live — promoting staging to production — is a separate human click. Two chats editing the same entity do not block each other: the later write takes over the earlier chat's lock and its unstaged change (`locks.ts`, `lock-takeover.ts`), and both chats are told. Inside the shared draft a write over another chat's newer change is a conflict instead (optimistic per-entity versioning, `draft_entity_observations`): the error names the exact read tool to call (`read_content`, `get_content_instance`, `inspect_page_render`, …), and that read records that the chat has seen the change, in a transaction of its own, so the redone write goes through even when a bulk write rolled back (#1260). Only the AI's read tools record (each declares `draftReads`, the dispatcher records it), and `page_module_content.list_for_page` for plugin translation flows; an op read inside a write path does not, so it cannot mask a stale write. A plugin's private row works the same way through the host's `get_plugin_draft_rows` (#1387): a plugin's own reads cannot count, because preview renders and write tools make the same `plugin_storage.list` calls, and the refused write's own observation rolls back with its abort. A plugin's own change-journal batch re-deriving its row on the branch (recorded as the system actor) is no one's change to conflict with (#1705), and a draft-bound approval card is refused before it is shown while another chat's unseen change of the plugin's rows about the call's ids would refuse the apply. A page's SEO fields belong to the page: they ride its page snapshot (`state.seo`), so an SEO edit in a chat is a pending page change like a title edit, merged into `pages_seo` by the Stage (`packages/admin-core/src/seo/page-seo.ts`).

**Step-wise ops hold no transaction.** An op whose body waits on foreign work for minutes — a Stage runs the generator subprocess and the provider upload — is defined with `defineStepwiseOperation` (`packages/query-api/src/operation.ts`, #1211). `execute()` checks its actor scope and input like any op, then runs its body without opening a transaction; every database step is an op of its own, committed on its own. Holding one transaction across that work pinned a pooled connection while the run's own progress writes took more from the same pool — the pool deadlock of #1209. `deploy.trigger` (Stage, `packages/admin-core/src/ops/deploy-trigger.ts`), `deploy.promote` (Publish live, `ops/deploy-promote.ts`, #1225), `deploy.rollback` (`ops/deploy-rollback.ts`, #1250) and `deploy.build_plugin_data` (`plugin-data/build.ts`, #1220) have this shape: each run row carries a lease renewed by a heartbeat (a run whose process died is marked failed once its lease lapses), and the publish order is a lease row in `deploy_leases` instead of a transaction-scoped advisory lock — `staging-publication` for what the staging host serves (`deploy/staging-publication-lock.ts`), `live-release` for every release on the live channel (`deploy/live-release-lock.ts`), and on gcp `staging-slot-a`/`staging-slot-b` for the staging slot a Stage fills or a Publish live copies from (`deploy/staging-slot-pin.ts`, #1877). A run claims a lease and waits outside any transaction while it is held; short transactions (the CDN purge) lock the row only while no run holds it, and the redirect sync claims it for the seconds of its push. Right before an irreversible provider step a run proves it still holds its leases (one renewal, the fence). A caller that stops the run kills its generator, and the run ends failed with every lease released. An approved card or "publish anyway" runs Publish live as an op of its own: the proposal is claimed in one short step (`claimed_by_run_id`, against a double click) and marked applied in another.

**Post-commit effects.** A write whose twin lives in the running process (stopping a plugin whose grant was revoked, resuming a re-enabled one, removing an uninstalled one) registers that twin with `afterCommit(tx, effect)` (`packages/query-api/src/post-commit.ts`). The adapter runs it only after the COMMIT and drops it on rollback, so process state never runs ahead of the database (#585). A failing effect is loud: an error log, a failed `<op>.post_commit` audit row, and an error result that says the change itself is saved.

**One change journal** (#1267). Every committed change to a journaled `cms_admin` table leaves a row in `entity_changes`, written by registered table triggers (so an op, a Stage, an undo, a lock takeover and a migration all count), attributed to the operation and the chat from transaction-local settings `execute()` sets. Whatever needs to know "what changed" reads it — the preview's site view and the font scan prove their in-memory caches current against it, plugins react through declared change consumers, and the live fan-out turns it into the editor's `draft` topic on every instance, woken by a NOTIFY. Every derived structure is rebuildable from source. The contract, cursors, retention and the rows-read guard: [`docs/dev/state-and-changes.md`](./docs/dev/state-and-changes.md).

**One connection per call chain** (#1210). A transaction must never wait for a second connection of its own pool: with every pooled connection held that way, nothing is ever released and the admin hangs while the database idles (production, 2026-10-28). The adapter marks each transaction's async call chain (`AsyncLocalStorage`, `packages/query-api/src/pool-guard.ts`) and throws `NestedPoolCheckoutError` when that chain enters the same pool again — another op through `execute()`, `withAdminTransaction`, the raw pool handles. Compose ops inside a transaction with `op.handler(ctx, input, tx)`. An op that orchestrates other ops around long foreign work (a chat turn, a tool call, downloads) is **detached** (`transaction: "none"`): it holds no transaction, runs each step as its own op or as `tx.transaction(fn)` (one short transaction of its own), and never sits idle in a transaction while the model or the network works. Every checkout waits at most 10 s for a free connection (`PoolAcquireTimeoutError`), and the databases end a statement after 60 s, a lock wait after 15 s and a transaction idle for 60 s (migration 0392). The guard keeps two allowlists (#1220): holders that still nest, each with the FIXME issue that removes it, and holders whose one transaction legitimately outlasts the 0392 timeouts (a static build runs in one transaction for as long as it takes) — those run without the timeouts but may not nest. A cross-process lock that has to outlive a transaction is a committed lease row, not a transaction held open around foreign work: `deploy_leases` (Stage), `plugin_activation_leases` (a plugin's `onActivate`, migration 0403).

**Read operations hold no transaction.** A read whose work is mostly not database work — the editor preview (`pages.render_preview`) asks plugins, resolves fonts and composes the page — is a `defineReadOperation` (`packages/query-api/src/operation.ts`, #1212): it reads in short transactions (`reads.read(tx => …)`, each under the caller's identity, after one branch-visibility check) and holds no pooled connection in between. A transactional op that awaited a plugin held its connection while every plugin storage access took another from the same pool, and N such ops on a pool of N deadlocked for good (#1209). The preview's whole-site reads come from one site view per branch (`packages/admin-core/src/site-view.ts`), cached in memory and proved current against the change journal on every render; a change, whoever made it, re-reads only the rows the journal names since the cached read (#1270).

**Static-generator parity.** Both the admin's `/edit` preview AND `apps/static-generator` (deploy) call `composePageWithLayout` from `packages/shared/preview-compose.ts`. Same input → byte-identical output. There is no separate "production renderer". Plugin input reaches both through the same resolvers: the preview calls the plugin host in-process, the generator subprocess calls it through the admin (`BuildPluginServices`, #605). One deliberate divergence after composition: the static build minifies the composer's own inline `<style data-source=…>` / `<script data-source="modules">` bodies as its last pass (`apps/static-generator/src/minify-pass.ts`, #158), so the preview stays readable and the deployed page ships minified. Markup and every other byte are unchanged by that pass. A second one follows it: the module script moves into a content-hashed file (`page-scripts-pass.ts`, #1454), so the site's CSP needs no `unsafe-inline` in `script-src` ([`docs/dev/site-security-headers.md`](./docs/dev/site-security-headers.md)).

**Build memory is flat in the site's size** (#1271). The generator composes, rewrites and writes pages in batches of 200, and keeps a small record per page for the steps that need every page (sitemap, manifests, parity digests). It never reads a media or font file. Files are named by the digests stored with each `media_variants` row (migration 0452, `media.rebuild_digests`), and the build references them in `_caelo-asset-references.json`. The uploading publishers deliver only what the provider lacks, streamed from the store. Self-hosted hard-links them into the build. On an uploading publisher (Firebase, GCS), the generator streams every page to the provider's staging version as it is written, so nothing of the site lands on the admin's disk (`/tmp` is memory on Cloud Run). Details: [`docs/dev/build-memory.md`](./docs/dev/build-memory.md).

**Page-wide CSS/JS bundles.** Every module's CSS joins one `<style data-source="modules">` and its JS one `<script data-source="modules">` per page, each module once however often it is placed (#158). Module CSS is scoped by convention under the module's root class; the authoring tools flag unscoped selectors (`packages/shared/src/css-scope-scan.ts`). Accordions, tabs, carousels and the nav menu's mobile toggle come from a vetted interaction kit (`packages/shared/src/interactions.ts`, #160): markup carrying `data-caelo-ui="<id>"` pulls that interaction's functional CSS and delegated JS into the page once.

---

## 4. Data model — what's in `cms_admin`

Foreign keys are shown only where they cross domain boundaries. Every box has FORCE RLS.

```mermaid
erDiagram
  %% Auth
  users ||--o{ user_roles : "has"
  roles ||--o{ user_roles : "has"
  roles ||--o{ role_permissions : "has"
  permissions ||--o{ role_permissions : "has"
  users ||--o{ sessions : "has"
  actors ||--o{ users : "is"

  %% Content
  layouts ||--o{ layout_blocks : "declares"
  layouts ||--o{ layout_modules : "fills"
  templates ||--o{ template_blocks : "declares"
  pages ||--o{ page_modules : "fills"
  templates }o--|| layouts : "templates.layout_id"
  pages }o--|| templates : "pages.template_id"
  page_modules }o--|| modules : "module_id"
  layout_modules }o--|| modules : "module_id"
  site_defaults }o--|| layouts : "default_layout_id"

  %% Snapshots
  site_snapshots ||--o{ page_snapshots : "groups"
  site_snapshots ||--o{ module_snapshots : "groups"
  site_snapshots ||--o{ template_snapshots : "groups"
  site_snapshots ||--o{ page_layout_snapshots : "groups"
  site_snapshots ||--o{ theme_snapshots : "groups"
  chat_branches ||--o{ chat_branch_publish_marks : "merged via"

  %% Themes (v0.11.0, #45)
  themes ||--o{ theme_pending_actions : "gated via"
  themes }o--o| media_assets : "logo / favicon / social-share FKs"

  %% Chat
  chat_sessions ||--o{ chat_messages : "has"
  chat_sessions ||--o{ ai_calls : "spawns"
  chat_sessions }o--o| pages : "chat_sessions.page_id (nullable)"
  chat_sessions }o--o| templates : "chat_sessions.template_id (nullable)"
  chat_sessions }o--|| chat_branches : "chat_branch_id"
  site_ai_memory ||--o{ site_memory_proposals : "proposed via"

  %% Deploy
  deploy_targets ||--o{ deploy_runs : "has"

  %% Sideband
  list_types ||--o{ lists : "defines"
  page_types ||--o{ pages : "types"
  pages ||--o{ page_terms : "terms from vocabulary lists"
  lists }o--o{ pages : "links as caelo:page/<id> references"
  pages ||--o{ pages : "parent_page_id (nested URLs)"
  redirects }o--o| pages : "from_path"
  audit_events }o--|| actors : "by"
  rate_limit_buckets ||--|| actors : "scoped"
```

**Domain boundaries.**

| Domain | Tables (representative) | Notes |
|---|---|---|
| **Auth** | `users`, `sessions`, `actors`, `roles`, `permissions`, `user_roles`, `role_permissions` | Argon2id passwords. Sessions hold a CSRF token consumed by every form action. |
| **Content** | `layouts`, `layout_blocks`, `layout_modules`, `templates`, `template_blocks`, `pages`, `page_modules`, `modules` | Two-pass composer: layout wraps template; both have block/module attachment rows. |
| **Snapshots** | `site_snapshots`, `page_snapshots`, `module_snapshots`, `template_snapshots`, `page_layout_snapshots`, `chat_branch_publish_marks` | Every write emits a snapshot. Reverting `site_snapshots` restores the full set atomically. |
| **Chat** | `chat_sessions`, `chat_branches`, `site_draft`, `chat_messages`, `ai_calls`, `site_ai_memory`, `site_memory_proposals` | Sessions bind to the shared draft, or to an isolated branch for experiments and migrations. AI memory proposals queue for Owner review. |
| **Deploy** | `deploy_targets`, `deploy_runs` | `deploy_runs.progress jsonb` updated by the static generator subprocess. |
| **Lists** (epic #1107) | `list_types`, `lists`, `page_types`, `page_terms` | Schema-free lists defined by list types; page types with properties and vocabularies. See [`docs/lists.md`](./docs/lists.md). |
| **Sideband** | `redirects`, `pending_redirects`, `redirect_release_log`, `site_defaults`, `audit_events`, `rate_limit_buckets`, `user_preferences` | `site_defaults` is a singleton row. Redirects are draft state (#1550): `redirects` is the live table, `pending_redirects` holds at most one Draft or Staged change per address, and only a release or Go live now writes the live table ([`docs/dev/redirects-and-settings-sync.md`](./docs/dev/redirects-and-settings-sync.md)). |
| **Themes** (v0.11.0, #45) | `themes`, `theme_snapshots`, `theme_pending_actions` | DTCG-shaped jsonb `tokens` (color / dimension / typography composite / shadow composite / motion / breakpoint, plus DTCG aliasing). Exactly one `is_active=true` row enforced by partial unique index. Four media FKs for logo / logo-dark / favicon / social-share. Create / activate / delete go through the §11.A propose/execute gate (`theme_pending_actions`). The renderer reads the active theme via `ComposeInput.theme` and emits Tailwind 4-namespaced CSS vars under `<style data-source="theme">`. Zod source of truth: `packages/shared/src/themes.ts`. |

**Snapshot semantics.** A snapshot is a content-addressed copy of an entity at a point in time, grouped under a `site_snapshots` row tagged with the originating chat branch (or `NULL` for system / direct-admin writes). Reverting walks the group and restores every member in one transaction. Chat-keyed Undo (the primary history surface) drops the current chat's pending snapshots, plus any later pending snapshot built on them (`draft.ts`); the other chats affected are reported before the undo is confirmed.

---

## Repo guide — where things live

| Path | What lives here |
|---|---|
| `apps/admin/` | SvelteKit admin app + every authenticated route (`/edit`, `/content/*`, `/settings/*`). |
| `apps/static-generator/` | Subprocess invoked by `deploy.trigger`; reads composed pages + emits HTML to `output/<env>/`. |
| `apps/api-gateway/` | Public `/api/*` endpoints for plugin writes (forms, comments, ratings, newsletter) with rate limits, proof-of-work captcha and honeypots, and the mails those writes trigger, sent with its own key; connects to cms_public only, as `public_role`, and holds no cms_admin login (#635). |
| `apps/mcp-auth-proxy/` | The MCP-Auth-Proxy (#1328): signs external AI apps in with the install's Google sign-in client and streams their MCP requests through IAP to the admin. Its own public service, origin, service account and minimal image; no database code (an import lint enforces it). The MCP tools run in the admin. |
| `packages/admin-core/` | Ops registry + AI tool dispatch + chat-runner + audit + snapshot emitter. The orchestrator. The work that leaves the admin process on GCP, each as a short-lived Cloud Run job running the admin image: a Stage's whole quality audit, which reports back by request (`reporting-jobs/`, `quality/`, [docs/dev/reporting-jobs.md](./docs/dev/reporting-jobs.md), #1359), its Lighthouse runs (#875), every server-side browser render (`capture/`, [docs/dev/capture-job.md](./docs/dev/capture-job.md), #1217) and the pages of a large Stage, rendered in 3 to 5 tasks that hold no database access (`stage/pipeline/`, [docs/dev/render-job.md](./docs/dev/render-job.md), epic #1872). Periodic work and plugin workers run on the scheduler tick (`scheduler/`, [docs/dev/scheduler-tick.md](./docs/dev/scheduler-tick.md), #1140). |
| `packages/query-api/` | `defineOperation`, the Validator, the Database Adapter. Every DB call goes through here. |
| `packages/shared/` | Zod schemas, the two-pass composer, the slot scanner, list types and the list resolver. Shared between admin and static-gen. |
| `packages/migrations/` | SQL migrations for both `cms_admin` and `cms_public`; applied in order at boot. |
| `packages/plugin-sdk/` | P11+ — `definePlugin`, `defineComponent`, the Deno-sandbox SDK injected into plugin code. |
| `packages/provisioning/` | The `cms-provision` CLI: self-hosted Docker Compose and the GCP stacks (`gcp`, `gcp-firebase`) via Pulumi, plus lifecycle commands (upgrade, backup, status, …). AWS and Azure stacks exist but their install wizard is not implemented yet. |

---

*This document is hand-edited. A future `apps/admin/scripts/generate-architecture-doc.ts` could regenerate the diagrams from the ops registry + migration files; see the deferred items in the master plan.*


### External installation boundary

External packages are immutable `(manifest, source)` artifacts identified by SHA-256. `plugin_installation_versions` holds pending updates independently of `plugins`, and `plugin_capability_grants` records each authenticated `plugins.install` decision. Approval records receipts; host preparation then finalizes the exact reviewed state. An old source keeps running during preparation. Table storage (`ctx.adminQuery`) and chat-tool brokers run through Deno RPC and the same SDK storage implementation as bundled plugins. A plugin's own declared `tables` need no grant: an installed plugin gets `ctx.adminQuery` only when it declares tables, and there is no admin-side `ctx.query` (epic #1893). A stored format-1 artifact stops at its next load and is listed as refused with the rebuild step (#1008: its status stays the Owner's). Runtime receipt checks and a shared registry-row lock serialize commits under a grant against revocation. Render invocations only read, and no plugin code runs for a visitor. A capability without a broker fails closed (`EXTERNAL_CAPABILITY_STATUS`).
