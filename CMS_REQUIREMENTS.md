# Caelo CMS — Project Requirements Document

**Version:** 1.4
**Status:** Complete (Initial Draft)
**Type:** Open Source
**Licence:** MPL 2.0 (Mozilla Public License 2.0) — maximum freedom for developers, hosting providers, and AI-generated modules; modifications to core files must stay open; patent protection included; one licence, no dual-licensing complexity. Same licence used by Firefox, Brave, and LibreOffice.
**Website:** caelo-cms.com
**GitHub:** github.com/caelo-cms

---

## 1. Project Vision

An open-source, AI-first Content Management System that enables users to design, create, and deploy complete websites through natural language interaction with AI. The system is vendor-agnostic, self-hostable, and deployable with minimal setup on any major cloud provider. Plugins are built in-house by AI, running in a secure sandbox — no external plugin ecosystem.

---

## 2. Core Goals

- Allow users to manage the full website lifecycle (design, content, images, deployment) via AI interaction
- Maintain consistency and stability across pages through a structured module and template system
- Separate AI capabilities by layer so the system stays secure and predictable
- Generate clean, static HTML at deployment for maximum SEO and LLM discoverability
- Render plugin data (comments, ratings, etc.) into the static HTML as declared page data, refreshed between releases without a client fetch (§6.1)
- Keep visitor data in the admin: the public databases only hold what visitors write until the admin collects it, at most 24 hours (§14.6)
- Support multiple AI providers interchangeably (Claude, Google, OpenAI, custom/local models)
- Support full i18n — language and country/language targeting, mixed URL strategies, AI-assisted translation — via the first-party `international-site` plugin on a locale-agnostic core (§7)
- Be simple to set up — one-click provisioning on AWS, GCP, Azure, or self-hosted
- Be fully open source (MPL 2.0) and avoid vendor lock-in
- Let the AI grow with the site through a Claude-style Skills system — named, versioned, revertible AI behaviours the AI itself can author, with human Owner confirmation for activation
- Use managed cloud services where available instead of self-managed infrastructure
- All plugins are built by AI against a strict SDK — no raw database or SQL access ever

---

## 3. Architecture Overview

### 3.1 Layered Permission Model

| Layer | AI Access | Description |
|---|---|---|
| Module Layer | Full | AI can create and edit reusable HTML/CSS modules |
| Template Layer | Restricted | AI can edit designated template zones (header, footer, nav, content area) |
| Page Layer | Module-only | AI assembles pages using existing modules only — no raw HTML allowed |
| Content Layer | Structured | AI writes content inside predefined fields/blocks, no free-form markup |
| SEO Layer | Structured fields + auto-fill | AI can set meta titles, descriptions, OG tags per page — no raw HTML head injection; auto-fills defaults, user edits become persisted overrides |
| Redirect Layer | Query API only | AI can create and manage redirects via Query API — no direct config file access |
| Plugin Layer | SDK-only, submit-for-activation | AI builds plugins using Plugin SDK only — no direct DB or SQL access; activation always requires human Owner confirmation |
| Skill Layer | Author + propose | AI can draft/update skills and submit behaviour-learned proposals; activation of new skills requires human Owner confirmation |
| Media Layer | Upload + reference | AI can upload to media library and reference assets — no direct storage access |
| i18n Layer | Structured translation (plugin-provided, §7) | Provided by the `international-site` plugin. AI can create and update language variants via translation modes — no structural changes between variants; locale/URL-strategy config is §11.A-gated |
| Security Layer | None | Authentication, user management, access control, custom roles, AI provider config — no AI access |
| Deployment Layer | Trigger-only | AI can request a deploy via admin panel — cannot modify deployment logic, scripts, or targets |

### 3.2 Module System

- AI can create new reusable modules (HTML + CSS + optional JS)
- Modules are stored centrally and referenced by pages
- Pages always use the latest version of each module — live references, not pinned versions
- When AI proposes a module change, the admin panel shows which pages will be affected before confirming
- Modules are included in site snapshots alongside pages — full rollback safety at site and individual module level
- Pages are built by composing modules — AI cannot write raw HTML directly onto a page
- Every module has a stable **`type`** (its reusable class, e.g. `button`) distinct from its unique **`slug`** (e.g. `button-mpqxq3ch`, which carries a uniqueness suffix). The `type` is what nested-composition constraints match against; the `slug` is row identity. New modules derive `type` from their display name unless the AI authors one explicitly (so a second `button` variant can share `type: "button"`).
- A nested-module field (kind `module` / `module-list`) may declare **`allowedModuleTypes`** — a whitelist of module `type`s permitted in that slot, matched against the referenced module's `type` (never its slug). This is the standard parent-declares-allowed-children composition constraint (cf. Gutenberg `InnerBlocks.allowedBlocks`). The op-layer Validator is the single enforcement site; the renderer does not enforce it.

**Template grammar (Mustache subset):**

- `{{fieldName}}` — primitive substitution (text, richtext, url, image, …)
- `{{>fieldName}}` — single nested module reference (field kind = `module`)
- `{{#fieldName}}…{{/fieldName}}` — section: iterates a `list` field (any binding: local, shared, query, system or plugin source; nested children by their loop name, `{{>recurse}}` for recursive types) or a `module-list`; over a scalar it is a conditional
- `{{^fieldName}}…{{/fieldName}}` — inverted section (empty list / absent value)
- `{{a.b}}` — dot access into compound values (`link.href`, `image.alt`, `page.props.author`)
- Lists, list types, page types and sources: see §3.4 and `docs/lists.md`
- **Reserved theme-asset placeholders (v0.11.1):** `{{theme_logo_url}}`, `{{theme_logo_dark_url}}`, `{{theme_favicon_url}}`, `{{theme_social_share_url}}` resolve to the active theme's bound asset URLs at render time (operators bind via `themes.set_asset`; AI authors don't need to declare these as fields). Unbound slots stay loud-raw in output AND emit a `theme-asset-unbound:<slot>` marker — silent empty-src would mask a broken `<img>` tag.

### 3.4 Lists, list types and page types (epic #1107)

- A **list** is a tree of entries. A **list type** defines the entry kinds, their fields (text, richtext, link, media, select, boolean, number, date, icon, module, term), which kinds may hang under which, and nodes whose children come from a **source** instead of storage. Lists impose no shape of their own.
- Lists are **shared** (an entity: menus, navigation, footer links, vocabularies) or **local** (the value of one module's `list` field). Both iterate with the same syntax.
- **Sources**: a query over pages (page type, terms, parent, the page a page property names, order, limit ≤ 50) resolved at build time, system sources (breadcrumbs, children, siblings, page terms, pages of a term) and plugin sources. A page whose render reads a list or a query is rebuilt when that list or the query's result changes.
- Every page has a **page type** (purpose, allowed templates, properties, vocabularies). Pages carry properties and terms from vocabulary lists (categories, tags). Page types replace the former template `kind`.
- A page property of type **page** names other pages in a fixed order (an article's authors, its reviewer; #1754). An author, speaker or manufacturer is a normal page of its own page type, never a separate concept; the named page lists the pages naming it with a page query. Every vocabulary entry can name its **overview page** (a curated topic page; a term never creates a page by itself): term links and breadcrumbs lead there.
- List types, lists and page types are draft state with snapshots, locks and undo like every other content; writes are routine (no §11.A gate). Writing types needs `content.structure`, granted by default to every role with `content.write`.
- Core has no locale concept for lists: it exposes value addresses, plugin-declared definition attributes, the `list-resolve` composition point, the change journal and audit contributions; a translation plugin does the translating (§7).

### 3.3 Module Versioning

- Pages use live references to modules — always reflect the latest module state
- Every AI-initiated module change saves a module snapshot as part of the site snapshot
- Reverting a site snapshot reverts all modules to the state they were in at that snapshot
- A single module can also be reverted independently without affecting the rest of the site
- Before any module change is applied, the admin sees an impact preview showing all affected pages

```
Site snapshot #42
├── Page: homepage      (html state at snapshot)
├── Page: about         (html state at snapshot)
├── Module: hero-banner (state at snapshot)
├── Module: nav-bar     (state at snapshot)
└── Timestamp: 2026-04-11T14:00:00Z
```

### 3.4 Template System

- A global site template defines the overall layout (header, footer, navigation, content zones)
- The template is editable but structured into named blocks
- AI can edit within defined blocks (e.g. "update the navigation links", "change the footer color")
- The overall template structure is not fully replaceable by AI in a single action

---

## 4. Admin Interface

- Web-based admin panel built with SvelteKit + Bun
- User interacts with AI via natural language — AI provider brand never surfaces in the editor chat UI (editors see only "AI"; brand appears in the Owner security panel and cost dashboard)
- **Editor UX — Draft → Live:** editors see a two-state flow (Draft ↔ Live). The underlying three-environment model (dev / staging / production) is hidden from editors and exposed in a separate **Ops view** for users holding the `ops_view` permission
- **Live preview + batched publish:** AI edits auto-apply to a live preview pane by default; a persistent "Publish changes" pill batches pending diffs, one confirm per publish event. Destructive / high-impact changes (per severity heuristic) force an inline confirm before auto-apply
- Every AI change tracked as a version snapshot (pages + modules together)
- **Chat-keyed Undo/Redo** is the primary history surface — one backwards/forwards control scoped to the current editing session
- **Task-grouped timeline** collapses consecutive AI actions inside the same chat task into one expandable entry ("Rebuilt homepage hero — 12 changes"); per-action snapshots still emitted for revert fidelity
- **Visual impact preview for module changes:** thumbnails with before/after diffs grouped by severity (low/medium/high); raw-list view hidden behind "Show all affected pages"
- Per-site and per-module revert available in an **Advanced History drawer** for power users
- "Publish / Deploy" button triggers static HTML generation and deployment pipeline
- One path to live: nothing reaches production except a human Publish live (or an Owner-initiated production build) — there is no automatic redeploy (§6.2)
- Security control panel (fully separate from AI): login, user roles, **Owner-defined custom roles over a fixed permission catalog**, AI provider config, domain settings, API cost controls (per text / per image independently), **Advanced URL routing toggle**, skill activation queue, skill proposal review queue
- Media library: browse, upload, manage assets; **usage tracking + optional deploy-time CDN copy** toggle
- Redirect manager: create, edit, delete URL redirects
- SEO manager: per-page meta titles, descriptions, Open Graph tags — AI fills once before first publish and never silently overwrites afterwards; a dedicated "Optimize SEO" AI action takes user-supplied context (e.g. keyword analysis) and proposes changes across one or many pages with preview + confirm
- Translation dashboard (provided by the `international-site` plugin, §7): per-page, per-locale status — **one primary "Bring up to date" button per row** (dispatches to Mode 1 or Mode 2 based on status), plus a single top-level "Auto-translate everything stale" for bulk. Granular controls in an Advanced actions drawer
- AI usage dashboard: token usage and estimated cost per provider over time, with independent text / image series
- Form submissions and plugin data viewable in admin — AI can summarize and analyze on request (via the `summarize-plugin-data` skill → `analyze_plugin_data` tool with per-plugin field redaction)
- **Per-site AI memory panel (Owner-only):** brand voice, tone, banned phrases, recurring instructions — prepended to every AI call across sessions
- **Chat sessions — multi-conversation UX:**
  - **"New chat"** button starts a fresh conversation with a clean skill engagement set
  - **Chat history sidebar** lists prior sessions (auto-titled from the first user message, renameable); click any entry to continue it
  - **Engaged skills panel** is visible in every chat — shows which skills are currently augmenting the AI's system prompt, which were auto-engaged by the AI, and which the user toggled manually
  - **Manual toggle:** any site-active skill can be manually engaged or disengaged in the current chat; manual overrides persist for the life of that chat and are not clobbered by auto-engagement
  - **Resuming a chat** restores its engaged-skill set so the AI behaves consistently with where the conversation left off
  - **Ephemeral chat branches:** each chat session operates on its own throwaway preview branch of the site so two editors can work in parallel without collisions. Changes merge into the main branch only when the user publishes from that chat
- **Click-to-chat element references:**
  - Every rendered element in the preview pane exposes an "Edit in chat" affordance (inline pencil icon on hover)
  - Clicking it appends a chip to the current chat composer that references the element (stable selector + module id + current content snippet) — **it does not open a new chat**
  - Multiple clicks add multiple chips; the user can click five elements and then send a single message ("make them all green") that operates on every referenced element in one AI turn
  - Chips are removable before sending; the AI sees the full element context on send
  - The `scoped-edit` skill auto-engages whenever chips are present
- **Visual content diff in preview:**
  - When the AI proposes changes, the preview pane overlays a red/green diff on the rendered page (not just the code)
  - Toggle between visual diff and code diff
  - Reuses the impact-preview thumbnailer so non-technical users can review AI edits at a glance

---

## 5. Version Management

- Simple snapshot-based versioning (not Git)
- Each AI-initiated change creates a snapshot of affected pages AND modules with a timestamp
- Snapshots carry a `chat_task_id` so consecutive changes inside the same chat task group into a single timeline entry while remaining individually revertible
- Snapshots stored in cms_admin database
- User can step forward and backward through snapshots — full site state restored including modules
- **Primary surface is chat-keyed Undo/Redo**; per-site and per-module revert remain available in an Advanced History drawer
- No merge or branch support — single linear history per site
- Fast reads/writes via PostgreSQL with appropriate indexing on snapshot tables (`(entity_id, site_snapshot_id)`, `(chat_task_id)`, `(site_snapshot_id)`)

---

## 6. Deployment & Hosting

At deploy time the static generator:
- Renders one HTML file per page at its composed path — the parent-page chain plus the page's own slug (`/seo-monitoring/alerts`); plugins reshape URLs on top via the §7.1 URL composition point
- Reads the page data each page shows (sources the plugins declare over their own tables in cms_admin, live rows only) and renders it through the site's modules into plain static markup (§6.1)
- Generates redirect files in provider-appropriate format from the redirects table
- Generates sitemap.xml from all published pages; hreflang entries and per-language sitemap additions arrive via the §7.1 head/sitemap contribution points
- Generates robots.txt from admin settings (staging always noindexed by default)
- Uploads all static files to provider-appropriate hosting, respecting the composed URL shape

### 6.1 Plugin page data (epic #1893)

What a page shows from a plugin (approved comments, a rating, popular
search queries, the language switcher) is **page data**: data the plugin
declares, never markup or code it runs at build time. One framework way for
every plugin, shipped or runtime-installed.

- **Declared sources.** A plugin declares a list source over one of its own
  tables (`listSources[].from`: the table, a key — the page, the page's
  language group, or the whole site —, constant filters, an order and a cap).
  Modules bind it like any list source (§3.4, `docs/lists.md`). A value
  computed from many rows (a score, an average) is stored as a column
  beforehand, never computed while a page is built.
- **Read with the pages.** The build reads each source a batch of pages shows
  with one statement per source and batch, never per page, and only live
  rows: staging test data never reaches a page. No plugin code runs. The HTML
  comes from the module.
- **Placement decides where it shows** (a page, a template, a layout). The
  plugin's skill names the page types it fits.
- **Module templates.** A plugin may ship module templates, checked like any
  module and part of its approved artifact. The AI copies one into the site
  and adapts it; the copy belongs to the site. A newer template is offered,
  never applied, and when a plugin update breaks what a copy relies on, the
  Stage reports the copy with the next step.
- **Long lists.** Everything up to the source's cap is in the HTML (crawlers
  and LLMs read no script output): the newest open, the older ones collapsed
  (a `<details>`, the template's own windows). A page at the cap is reported
  by the Stage. "Load more", if it ever comes, is static HTML the build
  writes, and an exception.
- **No client fetch of plugin content.** A plugin's script in the page only
  drives its own forms and controls (a comment form, the rating stars); it
  never builds or fetches the content the HTML carries.

**A change between two publishes (#1155).** Visitor and operational data
have no draft (CLAUDE.md §2): approving a comment acts at once in the admin.
It reaches the live HTML without a Publish live, the same way for every
plugin:

1. The build turns each section over a source whose table has no draft into
   a **region**, wrapped in markers (`<!--caelo-src:<slug>:<source>:<pageId>:<hash>-->`
   … `<!--/caelo-src:…-->`; marker-shaped text anywhere else in the page is
   neutralised, so only the build can open or close a region), and stores the
   region's template, with every value from outside the section frozen in,
   with its run.
2. The change journal names the changed rows, and their keys name the live
   pages whose regions show them.
3. A **plugin-data build** runs at most once per scheduler tick and batches
   every marked page. It does not build the site: it reads the files of the
   build that is live (the last succeeded production run) and re-renders only
   the marked regions, from their stored templates and the current live rows.
   Every other byte, file, header, redirect and setting is the published
   build's. It is a deploy run of its own kind (`plugin_data`, with its base
   run), audited apart from Publish live.

A source over a table with a draft (the language versions behind the
language switcher) gets no region: it changes with Publish live only. A
region is refreshed only while its plugin runs (§14, #1008), while the
plugin's declaration is the one the live build used, and while the running
Caelo version rendered the live build; otherwise it waits for the next
Publish live. It is not gated by the quality audit (#553): the audited
build's template renders into the region it already carried, with more or
fewer rows. A Publish live of an older Stage, or a rollback, marks the
affected regions again, so the next tick refreshes them. Design and code:
`docs/plugin-page-data.md`.

### 6.2 One Path to Live (no automatic redeploy)

Nothing reaches production except through a human **Publish live** (or an
Owner-initiated production build from the Ops view). No background job, timer,
plugin hook or AI action builds or publishes production; the deploy operations
refuse every non-human production request (maintainer decision 2026-10-26,
#1154).

The automatic redeploy this section used to describe (approved plugin item →
10–15 s debounce → production rebuild) is removed. It was specified before
editorial content became draft-until-Stage (#620) and before comments and
ratings became plugins (#380); what remained was a path that rebuilt production
from `main` without a click, shipping whatever `main` held.

Visitor-generated plugin data (comments, ratings, …) reaches the static HTML
through its own mechanism, which publishes nothing else: a plugin-data build
re-renders the regions of declared page data in the HTML of the last
published build (#1155, §6.1). That build is the one background publish
there is, and by construction it contains no draft, staged or `main`-only
change: its input is the live build's files, the templates that build stored
and the live rows of plugin tables without a draft, and it rewrites only
those regions.

---

## 7. Internationalisation (i18n)

> **Status (epic #380, v0.12):** i18n is **not a core capability**. The former core
> implementation — locale registry, per-locale URL strategies, translation modes, hreflang
> emitter, language-selector set — was removed in the v0.12 plugin-system cleanup
> (#381–#385). It returns as the first-party **`international-site` plugin** built on the
> §14 composition-point SDK. This section therefore specifies two things: the small set of
> locale-agnostic **core guarantees** the plugin builds on, and the **behavioural
> requirements** the plugin must satisfy. The behavioural bar is unchanged from v1.x —
> what moved is who implements it.

### 7.1 Core guarantees (what the kernel provides)

Core is locale-agnostic. It ships exactly the primitives an i18n plugin composes:

- **Page identity is the page id; the URL path is unique.** A page's composed path
  (parent chain + slug, plus plugin URL contributions) is unique per branch; its slug is
  one path segment and may repeat under different parents or prefixes (`/a/alerts` next to
  `/b/alerts`, `/about` next to `/de/about`). Core has no locale column. Every surface that
  addresses a page takes its id or path; a bare slug is accepted only while it names
  exactly one page and fails loudly, naming the candidates' paths, when it is ambiguous.
  A move or rename that would land on a taken path is refused with the clash named (pass a
  new slug in the same call). Language variants of a page are plugin data — the plugin
  groups pages into variant sets in its own schema (§14).
- **Nested page URLs (epic #690).** A page may sit under a parent page (`pages.parent_page_id`,
  at most 6 levels); its path is the ancestor slugs plus its own slug, composed by the
  single core resolver before plugin contributions apply (`/de/seo-monitoring/alerts`).
  Renaming or moving a page moves its whole subtree in one transaction, with a 301 per
  moved URL for links from outside the site. Links on the site are page references
  (epic #724) and follow the move without any stored text being rewritten. The homepage neither
  has nor is a parent. Moves of 10+ URLs in one call pass the §11.A in-chat approval.
- **Homepage designation in `site_defaults.home_page_id`.** One designated site root; the
  static generator, preview composer, and SEO pass all resolve the root from this single
  pointer.
- **URL composition point** (§14). Plugins contribute declarative, typed URL-shape
  contributions (e.g. a `/de/` path prefix). Core owns the single resolver; slot conflicts
  between plugins fail at activation, never silently at runtime. Any contribution-set
  change (activate / deactivate / reconfigure) is a **migration event**: core materialises
  `pages.current_path`, diffs old vs new URLs, and routes the change through a §11.A
  proposal with blast-radius preview and redirect fan-out — the diff works even after the
  causing plugin is gone.
- **Head + sitemap contribution points** (§14). hreflang link tags and per-language
  sitemap entries are plugin contributions composed by core at deploy time. The
  vocabulary is closed for every plugin (#1729): alternates name the other version by
  page id and core builds the URL, `meta` is only `og:locale` / `og:locale:alternate`,
  at most 20 entries per page; anything else is refused and blocks Publish live.
- **Generic redirect engine** (§8). Source path → destination path, no locale awareness;
  the plugin creates redirect rows through the same Query API ops as every other actor.

### 7.2 Plugin requirements (behavioural bar for `international-site`)

These requirements bound the plugin, not core. They are the acceptance criteria the v1.x
spec demanded of core i18n and remain non-negotiable:

- **Locale targeting** — language-only (`en`, `de`) and language + country (`de-AT`,
  `en-GB`) variants, coexisting on one site.
- **URL strategy per locale** — subdirectory is the recommended default (`site.com/de/…`),
  with the default locale served bare (no prefix). Subdomain and separate-domain
  strategies are advanced options that must surface their SSL/CDN/hreflang implications
  before activation. Mixed configurations are allowed but linted.
- **hreflang** — generated across all published language variants of a page with absolute
  URLs respecting the active URL strategy; only locales with a published variant appear.
- **Missing translations = clean 404, never a fallback.** No file is emitted for an
  unpublished variant URL, the URL stays out of that locale’s sitemap, and there are no
  `noindex` placeholder pages. Google must never find untranslated content under a locale
  URL. (This is the §2-invariant "no fallbacks" applied to i18n — it survives the move
  into the plugin unchanged.)
- **Links stay in their language.** A page links only to pages in its own language, and a
  link whose target has no version in that language never reaches production. Publishing
  such a page warns, Stage reports it (the staging build links the target in its own
  language so the staged site stays clickable for review), and Publish live refuses until
  the target has a version or the link changes (#1240).
- **Context-aware translation — never sentence-by-sentence.** New translations (Mode 1)
  receive the full source page, target-locale context, site glossary, and tone guide.
  Updates (Mode 2) receive the full current source, the full existing translation, and a
  structured block-level diff of what changed — only changed blocks are retranslated, so
  existing translation quality is preserved.
- **Translation-status visibility** — hash-based staleness tracking (source change flags
  dependent variants as needing update) surfaced per page × locale, with bulk
  "bring up to date" actions.
- **Linking between variants** — the plugin maintains the variant grouping and exposes it
  to the AI (which page is the `de` counterpart of `/about`) and to the language-selector
  surface it renders.
- **Review-gated publication** — AI translations go through the standard preview →
  confirm → snapshot path and are fully revertible.
- **Retrofit as a migration** — activating the plugin on an existing single-language site
  moves URLs through the §11.A proposal + redirect fan-out described in §7.1; no page may
  silently change its URL.

### 7.3 AI boundaries in i18n

- Locale/URL-strategy configuration is **hard-to-revert** and follows §11.A: the AI
  drafts the proposal (locale row, URL strategy, fan-out preview); a human Owner approves
  each instance in chat. The AI can never apply locale config directly.
- The AI cannot change page structure between language variants — modules are shared,
  only content fields differ.
- The AI cannot publish a translation without user review and confirmation.

---

## 8. Redirects

- Redirect rules stored as a table in cms_admin: source path, destination path, status code (301/302)
- AI can manage redirects via Query API
- At deploy time, static generator outputs the provider-appropriate redirect file:

| Provider | Format |
|---|---|
| Cloudflare Pages | `_redirects` file |
| AWS CloudFront | Lambda@Edge rules or JSON redirect map |
| GCS / Nginx | Server config rules |
| Self-hosted (Caddy) | Caddy redirect rules |

- Redirects included in site snapshots and fully reversible
- URL-shape migrations (slug changes, plugin contribution changes per §7.1) create their redirect fan-out automatically

---

## 9. User Management

### 9.1 Admin Users (CMS Access)

Managed entirely in the security control panel — completely isolated from AI.

| Role | Permissions |
|---|---|
| Owner | Full access — settings, deploy, content, user management, skill activation, custom-role definition |
| Editor | Create and edit content, manage modules — cannot deploy or change settings |
| Reviewer | Approve plugin items (comments, submissions) — cannot edit content or deploy |

Additional custom roles can be defined by the Owner over a **fixed permission catalog**. Routes check permissions (not role names) so custom roles integrate uniformly. Built-in roles cannot be deleted. A dedicated `ops_view` permission unlocks the Ops view that exposes the underlying dev / staging / production environments and promote controls (see §16.5); without it, users see only the editor Draft → Live abstraction.

### 9.2 Public Users (Site Visitors)

Handled by the pre-built, hardened **Authentication Plugin**:
- AI cannot modify core authentication logic — only configure it (protected pages, roles)
- Supports email/password and OAuth2 (Google, GitHub via Arctic library)
- Provider credentials stored in secrets manager, accessed via injected config interface
- Accounts live in the admin (the auth plugin's tables). Outside, in the public database, stays only what the gateway checks while it is valid: the hash of the e-mail address, the password hash, the confirmed and blocked flags, and the hashes of session, reset and verification tokens with their expiry. The e-mail address itself lives only in the admin (maintainer approval of 2026-12-02, epic #1893, E5), and the visitor's own `me` answers the account id and the confirmed flag, no address
- The team sees accounts in the admin (Accounts: block, unblock, delete); a block or a delete acts on the site at once
- Additional OAuth2 providers addable by contributors as config entries

---

## 10. Media Management

- Central media library stored in provider-appropriate object storage (S3, GCS, Azure Blob, or local volume)
- AI can upload images and reference them by URL — cannot access storage directly
- Uploads go through a dedicated endpoint with type validation (MIME sniffing, not header trust) and size limits
- Image optimization (resize, compress, convert to WebP) applied automatically on upload
- Admin panel provides a visual media browser
- Browser chat supports image selection, clipboard paste and drag-and-drop. Connected MCP clients can upload the same raster images and attach returned asset references to chat messages (at most four images, 5 MiB each). Uploads use the shared media pipeline and current actor permissions.
- **Usage tracking** on every media asset (`usage_count`, `last_referenced_at`), incremented by the Query API write path whenever a module or SEO field references the asset
- At deploy time, **frequently used assets are optionally copied to the static hosting CDN for faster delivery**, driven by a usage-threshold + an admin "CDN copy" toggle

---

## 11. SEO Management

- Per-page structured SEO fields in cms_admin: meta title, meta description, Open Graph title/description/image, canonical URL, robots directives
- Title templates per page type and site-wide, as stored data (`{page_title} | {site_name}`): a page without its own SEO title renders its page type's template, else the site's; og:type comes from the page type (`article` pages carry their published and modified dates from the live page record). Every value the AI and the editor see carries its origin — the page's own (written by a person, by the AI, or by the AI and reviewed by a person), a template, or shared from another field — so the AI fills only real gaps (#1752, `docs/dev/seo-head.md`)
- AI can set these fields via Query API — cannot inject raw HTML into `<head>`
- **Fill-once, never auto-overwrite:** AI populates every SEO field automatically **before the first publish of a page** (via the `seo-autofill` skill). After that point the AI never silently changes an SEO field — even when the page content changes. This protects user-curated SEO from being clobbered by unrelated edits
- **Explicit "Optimize SEO" action:** the Owner/Editor can ask the AI to (re-)optimize SEO for one or many pages at any time via the `seo-optimize` skill. The request carries user-supplied context — for example *"here is a keyword analysis for these 5 t-shirt pages, optimize titles and descriptions"* — and the AI produces a cross-page preview batched in the Publish pill for one-shot confirm
- No per-field override flag is exposed; the model is simply: AI writes the initial value, the user (or the AI via an explicit optimize request) rewrites it, and it stays written until someone rewrites it again
- Fields rendered into static HTML `<head>` by the static generator at deploy time
- Sitemap.xml auto-generated at deploy from all published pages; language variants + hreflang are plugin contributions (§7.1). A plugin may add news and video entries through the `sitemap_entries` composition point: core writes `sitemap-news.xml` and `sitemap-video.xml` from them and robots.txt names them (#1761). Each URL lists the library images the page shows (`<image:image>`, never media used only by reference, #1762)
- **One JSON-LD graph per page, written by core** (#1753, `docs/dev/structured-data.md`): Organization, WebSite, WebPage and BreadcrumbList with fixed `@id`s, built from the site settings and the page record. A plugin adds typed nodes through the `structured_data` composition point (schema.org types and properties only, `@id`s under the page's URL, references only to nodes of the page or core's, images by media id); core validates, joins and escapes them, and refuses a dangling or duplicate node as a render failure. The `structured-data` Stage check blocks Publish live on a page whose graph does not resolve (a module's own JSON-LD pointing nowhere, say)
- The shipped `seo` plugin (§14.11) maps page types to schema.org types (a draft change until Publish live), writes author pages as ProfilePage + Person, reviews (`reviewedBy`, `lastReviewed`, with the date visible on the page), topic pages as CollectionPage + ItemList, and LocalBusiness, Event, JobPosting, Product and VideoObject from page properties. Only objective rules block; no FAQ or HowTo rich results
- robots.txt generated from admin settings (staging always noindexed, enforced at the provisioning layer via `X-Robots-Tag: noindex` on the staging vhost). The Owner's rules may carry the AI training preference token and Cloudflare's Content-Signal line, strictly validated; the `seo` plugin turns a choice per purpose (search, AI answers, training, user fetch) into such rules, proposed through the same gated card (#1758, `docs/dev/robots-rules.md`)
- A page removed on purpose answers 410 Gone where the hosting provider can serve it without compute, else a clean 404; a removed page that has a redirect keeps it (#1762, `docs/dev/gone-pages.md`)
- `llms.txt` is optional, off by default: core builds it at the Stage from the indexing state (published, indexable, self-canonical pages, grouped by page type, title, URL and description) when the `seo` plugin's setting asks for it; no Markdown versions of pages (#1763, `docs/dev/llms-txt.md`)

---

## 12. Database Architecture

### 12.1 Single PostgreSQL Installation, Two Databases

```
PostgreSQL Instance
├── cms_admin    (internal access only)
└── cms_public   (API gateway access only)
```

### 12.2 Database Responsibilities

| | cms_admin | cms_public |
|---|---|---|
| Stores | Content, modules, templates, snapshots, redirects, SEO fields, media metadata, admin users, config, and every plugin's tables (`plugin_<slug>`: locale config of `international-site`, and the visitor data collected from the public side: form submissions, comments, votes, consent records, accounts, subscribers) | A transit buffer, live and staging alike (§14.6): what visitors wrote until the admin collects it (at most 24 hours), the declared check values the gateway needs (hashes, tokens, expiry times, flags), what the admin publishes to the gateway, the gateway's own state |
| AI access | Read + structured write via Query API | Reads through admin operations only (the gateway's request log, its mail health), marked untrusted; visitor data it reads in cms_admin once collected, untrusted too |
| Public access | None — never reachable from internet | Via API endpoints only |
| Direct SQL | Never | Never |
| PostgreSQL role | admin_role (dedicated) | public_role (dedicated) |

### 12.3 Access Isolation

- Two separate PostgreSQL roles — `admin_role` and `public_role`
- `admin_role` has no privileges on `cms_public` tables and vice versa
- API Gateway only ever holds `public_role` credentials
- **Row-Level Security (RLS) enabled and `FORCE`d on every table in both databases** — role isolation alone is not enough. Per-actor scoping in `cms_admin` (policies read `current_setting('caelo.actor_id')`); per-plugin scoping in `cms_public` (policies read `current_setting('caelo.plugin_id')`). The Database Adapter sets these session variables on every connection checkout; they cannot be overridden from inside a query
- No direct SQL access from AI or plugin code — all access via Query API

### 12.4 Database Abstraction Layer

```
AI / Plugin Code → Query API → Validator → Database Adapter → PostgreSQL
```

**Query API** — predefined, typed named operations. Undefined operations do not exist.

**Validator** — enforces schema conformity, scope limits, rate limiting, injection prevention.

**Database Adapter** — translates Query API calls into PostgreSQL queries. Swapping database engine requires only changing this layer.

---

## 13. Database Replication & High Availability

### 13.1 Cloud Deployments

| Provider | Strategy |
|---|---|
| GCP Cloud SQL | High availability with automatic failover (enabled in Pulumi config) |
| AWS RDS | Multi-AZ deployment with automatic failover |
| Azure Database | Zone-redundant high availability |

### 13.2 Self-Hosted Deployments

**Default — pgBackRest WAL streaming backup:**
Continuous WAL streaming to object storage. Point-in-time recovery, zero extra infrastructure.

**Optional — Patroni:**
Full primary/replica with automatic failover. Opt-in, documented as upgrade path — not default.

---

## 14. Plugin System

### 14.1 Overview — Caelo as a plugin host

Caelo is a **plugin host**. Almost every feature beyond the irreducible kernel — translation, SEO, media, scheduled publish, comments, forms, kits, typed content, analytics, even authentication — is a plugin built against the same SDK. The kernel is small on purpose: auth state machine, RLS, the Query API chokepoint, the snapshot system, the chat-runner, the deploy trigger, the plugin host itself.

There is **no external plugin marketplace**. A plugin either ships with a Caelo release (`packages/plugins/<slug>/`) or is installed at runtime — written by the AI or pasted by an Owner — with its source stored in `plugins.source_code`.

### 14.2 One plugin model — who wrote it grants nothing

Every plugin is the same kind of thing, whoever wrote it and however it arrived. **Authorship and delivery path never determine what a plugin may do.** Most code — shipped plugins included — is AI-written; a distinction by author would be a formality, not a security boundary.

- **Provenance is evidence, not permission.** A shipped plugin's release signature proves which artifact is installed and that it came with a Caelo release. It is shown to the Owner at approval time. It does not unlock a single capability.
- **Everything beyond the base (§14.4) is an explicit Owner grant (§14.5)**, bound to the exact artifact (content digest). A new version of the plugin is a new artifact and needs a new approval; a revoked grant takes effect before the next operation.
- **The rules in this chapter bind every plugin identically.** A shipped plugin may not do anything a runtime-installed plugin with the same grants could not.

### 14.3 Execution

- **Target: one sandbox for all plugins.** Plugin backend code runs in a Deno subprocess with `--no-read --no-write --no-net --no-env --no-prompt --no-npm --no-remote`, bounded time and memory, talking to the host only through a validated broker (every call Zod-checked, authorization re-checked per call). Shipped plugins run there too; running in-process is an optimisation that must never widen what a plugin can do.
- **Bundling happens in the host and must itself be closed:** the bundler resolves only the plugin's own entry and the SDK packages; any other import or `require` fails.
- **The validator (§14.9) runs for every plugin** before it is loaded.
- **The frontend** runs in the visitor's browser as Web Components (§14.10) regardless of where the backend runs.

### 14.4 Base capabilities — no grant needed

Every active plugin gets exactly this:

- **Its own tables** (`tables`, §14.6 and `docs/plugin-tables.md`), each declared once with its columns, who may write which column and its direction, read and written through `ctx.adminQuery` (a plugin that declares no tables gets none; there is no admin-side `ctx.query`, and the former `cms_admin_schema` grant is gone). The host builds each table in cms_admin and, where the direction says, a table outside in each public database with the visitor role's grants. RLS scopes every row to the plugin; no other plugin can reach them, and a visitor reaches only the declared columns of the outside tables.
- `ctx.theme` (read-only tokens), `ctx.visitor` (opaque visitor id — only for a plugin that declares the `visitor_id` consent purpose, and only with the visitor's consent to it; public user id, IP hash — **never** the session bearer token), `ctx.captcha` (proof verification), `ctx.api` (the plugin's own public read surface), `ctx.invocation` (who the call acts for — origin, actor, the chat's human, the chat branch).
- Declaring `operations`, a Web Component, and module templates (§6.1).
- **Visitor-facing operations** declared in `publicOperations` (default deny; §14.7): each one a declaration core code runs, never plugin code (#1340), and a contract the host enforces before it runs — its input schema, a proof-of-work bound to that operation unless it says `captcha: "none"`, its rate limit, and the tables it may read and write.
- **Declared mails** (`mails`, §14.7) with the `email` grant (§14.5). A plugin that cannot work without mail says `requires: ["email"]` and cannot be activated without a mail transport.
- **Admin panels** (`adminPanels`): declarative admin pages (tables, statistics, forms, settings) over the plugin's own operations. Core renders them under the admin's Plugins navigation only while the plugin is active, each behind a permission from the fixed catalog; a plugin ships no admin UI code, so a runtime-installed plugin gets the same pages a shipped one does.
- **Editor toolbar places** (`editorToolbar`): up to two declared places per plugin next to the page address in the live editor's top bar — an icon, a short label and count, and a popover with entries and "ask the AI" prompts — filled by a read-only operation on the editor's chat branch for the shown page. Data only, rendered by core only while the plugin is active and for viewers holding the declared permission; a prompt only fills the chat composer.
- **Plugin dependencies** (`requiresPlugins`): the plugin activates only while each listed plugin is active, and a required plugin cannot be disabled or uninstalled while a dependent runs. A dependency grants no access to the other plugin.
- **Consent purposes** (`consentPurposes`): what the plugin needs the visitor's consent for, under which category (`functional`, `analytics` or `marketing` — never `necessary`, which would set a cookie unasked), and the cookies it sets. Declaring the `visitor_id` purpose is the only way the API gateway stores a visitor id (an entry of its `__session` cookie, the one cookie Firebase Hosting forwards; see `docs/visitor-privacy.md`), and it does so only for visitors who granted that category. Core itself keys nothing to the visitor id: rate limits use the client address, the captcha proof only its single use.

### 14.5 Grants — Owner-approved, per artifact

A plugin requests grants in its manifest; the Owner approves them at activation, seeing for each grant what it allows. Grants are recorded as receipts bound to the artifact digest and are re-checked on every broker call. Every grant is brokered by the host; a plugin never receives a credential, connection or raw handle.

| Grant | Allows | Constraints |
|---|---|---|
| Core data — per domain, read | Named Query API **read** operations of one domain (e.g. media: `media.list`, `media.get`) | Never a table, never SQL; one grant per domain |
| Core data — per domain, write | Named Query API **write** operations of one domain | Same path as any human/AI write: validator, audit, snapshot, chat branch (§14.7) |
| Chat tools | The plugin's operations offered to the AI as tools | The Owner sees every tool name and description in readable form; descriptions are length-limited and part of the approved artifact |
| Companion skills | Skills that ship with the plugin, live with it, archive with it | Shown readably at approval; part of the artifact |
| AI provider / image generation | Model calls brokered by the host | Budgeted and metered; the plugin never sees a key |
| Background workers | Scheduled or queued work | Scheduled and run by the host; same capability set as the plugin's operations |
| Email | Sending the mails the plugin declares (`mails`) | Capped per recipient, per site and per plugin (the daily cap approved with the artifact, or the Owner's lower one in Settings → Plugins); no transport credentials; no free-form mail |
| Private files | Immutable author-side files | Own files only; size quotas |
| Client assets | A site-wide browser runtime on every page (§14.10) | Widest blast radius of any grant; shown as such at approval |
| Consent provider | Reading the consent purposes every active plugin declares (`ctx.consentPurposes`), to ask visitors about them | Read-only, host-tagged with the declaring plugin; the provider decides what consent means for the whole site, so it is a conscious grant |
| Contributions (head, sitemap, URL slots, list sources, change consumers, deferrals) | Structured contributions core validates and renders | Never raw HTML into `<head>`; URL-shape changes are §11.A-gated (CLAUDE.md) |

Hard-to-revert actions a plugin performs (e.g. a URL-strategy change) additionally go through the in-chat approval gate of CLAUDE.md §11.A, per call.

### 14.6 Data zones

1. **The plugin's own data** — its tables (§14.4, below) and, with the grant, its private files. Only this plugin reaches them.
2. **Core data** (pages, modules, content, media, themes, layouts, …) — **never directly**. Only through the named Query API operations of a granted domain, with the same validation, audit, snapshots and branch rules as every other writer.
3. **Another plugin's data** — never.

#### Plugin tables: visitor data lives in the admin (epic #1893)

Maintainer decisions of 2026-12-02. The public databases (live and staging)
are a short transit buffer, never a store: what visitors write is collected
into the admin, and what the gateway needs to answer visitors is published
to it.

- **One declaration per table** (`tables`; it replaced `schema`,
  `tableKinds`, `adminSchema` and `visitorProjection`, and a plugin in the
  old manifest format stops with the next step: a runtime-installed one at
  its next load, listed as refused with the rebuild step, its status left
  to the Owner). Every shipped plugin uses
  it; there is no legacy path.
- **Four directions.** *collect*: visitors write outside; the admin collects
  the rows on read and through the scheduler tick at the latest when the
  table's window (at most 24 hours) is due, then deletes them outside.
  *publish*: what the gateway needs, with the release for content (Stage,
  Publish live), at once for data derived from visitor data. *both*:
  collected, and then only the declared check values stay outside. *admin
  only*: with a draft for site content, without one for operational data.
  There is no "stays outside" direction: nothing readable stays outside
  longer than 24 hours.
- **Columns visitors write are typed** (`email`, `hash`, lists, form answers
  checked against the released form), never free JSON, and a visitor writes
  only the columns the table declares for visitors, enforced by the
  database. `id`, `created_at` and the environment are the host's.
- **Check values** are the only data that stays outside while valid:
  password and session hashes, tokens, expiry times, flags, each with a
  lifetime. Never text and never an e-mail address: an account's address
  lives only in the admin, outside only its hash (§9.2).
- **No draft for visitor and operational data:** a change acts at once,
  audited, without a snapshot (CLAUDE.md §2), also from a chat.
- **Staging rows are collected too**, marked as test data, shown as such in
  the admin, never on a page, and deleted after 7 days. Each table declares
  a retention for live rows and a daily cap per environment, beyond which
  the gateway refuses new rows with "too many today" and plugin health says
  so.
- **Collected rows stay untrusted** (#635): each one is checked against its
  declared columns when it is collected, reaches the AI marked as untrusted
  data, and is rendered as text in the admin.
- **The team sees what visitors sent** in the plugins' admin pages: form
  submissions, comments, search queries, questions to the site assistant
  (every question, kept by default; the Owner can turn it off, and the
  privacy page says so), accounts, newsletter subscribers. Ratings are
  collected hourly.
- **A table only a person's approval changes** (`writes: "approved"`: the
  addresses a form's entries are mailed to, say) takes writes only from an
  approved call or the plugin's admin page, held by the host for every
  plugin (CLAUDE.md §11.A).

### 14.7 Writes never go straight to live

- **No plugin writes the live state of `cms_admin` directly.** Authoring writes — core data and the plugin's own tables that have a draft alike — go through named operations that validate, audit and snapshot. A write that originates in a chat lands on that chat's branch, is undoable with the chat, and reaches live only when the branch is published.
- **Visitor and operational data are the exception** (§14.6): a table without a draft (a moderation status, a blocked account, a computed average) changes at once on the main line, audited, without a snapshot, also from a chat. Its page data reaches the live HTML through the plugin-data build (§6.1).
- **A visitor write** goes only into the declared visitor columns of the plugin's outside tables (a form submission, a comment, a rating) through a declared `publicOperation`. Those are runtime data, not authoring, and follow CLAUDE.md §7 (CAPTCHA/PoW, rate limit, honeypot).
- **No raw SQL** — not in plugin code, and not in the host code that brokers for plugins. Every database access is a named operation behind the Validator.
- **Approved actions apply live — for someone who could publish them.** A gated plugin tool (§11.A) runs after the click as the human who approved. If that person may publish (`deploy.trigger`), the click is the publishing decision and the action applies on main; otherwise it stays on the chat's branch and goes live when the chat is published. Owner-panel and worker writes go to main, audited, and snapshotted where the table has a draft.
- **Derived URLs follow the branch.** A page a chat creates composes its `current_path` from that chat's plugin rows (e.g. a locale prefix); a main page keeps its live URL until publish, when the merge recomposes main paths and 301s every page that moved.
- **Render calls never write the plugin's tables**, and no plugin code runs for a visitor. They are not authoring contexts. Create-time defaults (a settings row, seed categories) are written by the plugin's `onActivate` hook, which runs on main whenever the host brings the plugin up; read paths never seed.

#### Plugin mail (epic #1893, #1896)

- **Declared, never free-form.** A plugin declares every mail it sends
  (`mails`): the trigger (a row inserted, an operation, or a send from its
  code), the recipients (team addresses from its settings or a table only an
  approval changes, a field of the row, the address in the visitor's request,
  or a list's recipient) and a default template. The framework renders and
  sends it. There is no other way for a plugin to mail: no free-form mail,
  no public outbox.
- **The site's design.** The AI designs the site's mail frame once, to match
  the theme, and may override every template (subject, text, HTML), with a
  preview and a test mail to the person asking. The frame and the templates
  are site content: draft state until a Stage, on staging with the Stage, on
  the live gateway with Publish live. HTML keeps inline CSS and images over
  https or from the site's media; no script, form, iframe, event handler or
  `javascript:`; at most 100 KB; always a text part. Placeholders are
  declared values only, escaped.
- **Visitor text never goes to a typed address.** A mail to an address a
  visitor typed carries only the template's text and site values, and each
  such address has a daily cap: otherwise a form becomes a spam relay. A team
  mail may carry the visitor's input, marked as unverified, and a form
  decides whether its answers go into the mail.
- **Who sends.** Mail a visitor's write triggers goes out from that
  environment's gateway, inside the request, with the gateway's own
  send-only key (CLAUDE.md §11.B Tier 3); the staging gateway mails only the
  team. Mail from team actions, workers, approved calls and campaigns goes
  out from the admin with its own transport. Caps: per recipient, per site
  and hour, a team budget against floods, and per plugin a daily cap
  approved with the artifact or the Owner's lower one.
- **The stated risk.** Whoever takes over the gateway can send from the
  site's domain with its key until the key is revoked; only the provider
  limits that hard. So Settings → Email asks for a send-only key, a sending
  subdomain of its own and a daily limit at the provider. AWS and Azure send
  no visitor mail until their gateways have a key (#749, #750).
- Mail templates in every site language come later, through
  `international-site` (#1897).

### 14.8 Activation and lifecycle

- **Activation is a hard state for every plugin.** Until an Owner activates it, nothing of the plugin is loaded (see CLAUDE.md §2). Shipped plugins are no exception.
- **Lifecycle:** `draft` → `validated` → `awaiting_activation` → `active` / `disabled`. The AI may submit and propose; only a human Owner activates and grants.
- **Updates** (a new Caelo release shipping a new plugin version, or a new runtime submission) produce a new artifact; its grants are re-approved before it runs. Disabling never drops data.

### 14.9 Validation — oxc-parser

A validator built on oxc-parser runs for every plugin before load and rejects, with a structured error the AI can act on: imports other than the SDK, `require` in any spelling, `import.meta`, dynamic `import()`, `fetch`/`XMLHttpRequest`/`WebSocket`, `Deno.*`, raw SQL strings, `eval`/`new Function`, and top-level `globalThis` writes.

### 14.10 Plugin Frontend — Web Components

- Native browser Web Components — no framework dependency.
- **Shadow DOM is mandatory** on every plugin Web Component. Open mode by default, closed mode configurable per plugin.
- Theme tokens injected as CSS custom properties on the shadow root; the API client is injected by the SDK and cannot construct arbitrary HTTP calls.

#### Client assets — the site-wide runtime channel (#449, #1729)

With the client-assets grant, a plugin ships `clientFiles`: `.js` / `.css` files that are part of its reviewed artifact (the manifest), so the Owner approves their bytes and the artifact digest binds them. The generator writes them under `_caelo/plugin/<slug>/` with the content hash in the name and references them from every page. The same rules hold for every plugin, shipped or installed (one plugin model).

- **Reviewed files, data per build.** A build may change only a JSON object (`buildDataOperation`, at most 64 KB): core embeds it in each page as `<script type="application/json" data-caelo-plugin-data="<slug>">` with `<` escaped and refuses `__proto__`, `constructor` and `prototype` keys. The files read it; it never becomes code. A static site cannot afford a blocking fetch, so the data comes with the page.
- **The review** refuses a client script that turns text into code or markup (`eval`, `Function`, string timers, dynamic `import()`, `document.write`, `innerHTML` and the other markup sinks, workers) or names a URL of another site, and CSS with `@import` or a `url()` to another site.
- **Network.** What the files may reach beyond the site's own origins is in the grant (`capabilityConstraints.client_assets.origins`), shown on the approval card; the build's CSP allows exactly that for the plugin. Only the consent provider adds sources per build: its tags, each an Owner approval of its own.
- **Consent.** A plugin that declares consent purposes has its scripts parked until the visitor granted every category they name; the consent provider's runtime starts them. Nothing of them loads before.
- **Content hash in the filename** — long CDN TTL and immediate change landing both hold.
- **One resolver, two surfaces.** The deploy links the files; the admin preview inlines the identical bytes.
- **Loud, per CLAUDE.md §2.** A throwing plugin, a refused answer and an over-budget payload fail the build.

#### Deferred modules — withholding content until a plugin allows it (#450)

A plugin with the deferrals contribution declares `deferralsOperation`, receives every module of the render pass **with the content about to ship**, and returns a verdict per withheld module (`reason`, `placeholderModuleSlug`, optional `placeholder` — or the omit form below). A verdict carries no markup (#1729): `placeholder` and `editorNotice` name one of the plugin's reviewed `deferralPlaceholders` (manifest markup in which nothing loads or runs) and hand text for its `{{name}}` slots, which core escapes. Core emits:

```html
<div data-caelo-deferred="<plugin>" data-reason="<key>" data-module="<slug>">
  <div data-caelo-deferred-placeholder>…placeholder…</div>
  <template data-caelo-deferred-content>…the real module, its CSS and JS…</template>
</div>
```

- **`<template>` is the mechanism.** Nothing inside it is fetched. The module's CSS and JS travel inside the template too; the plugin's client runtime runs the JS once, after cloning the markup in.
- **Only what loads with the page counts.** A gate judges page-load requests (embeds, images, stylesheets, fonts, scripts); a link contacts nobody until clicked.
- **Per module, not per placement**, including modules placed in a layout.
- **The placeholder is an ordinary module** by slug; while the site has none, the plugin's declared placeholder renders instead, so a page never fails because a placeholder was not designed yet. Without either, the render fails loudly.
- **Omitted when the visitor cannot release it.** A verdict of the form `{reason, omit: true, editorNotice}` (a consent vendor nobody has classified yet) makes a build emit nothing in the module's place — no placeholder, no parked copy. Only the editor preview shows `editorNotice` there (attributed to the module, with a `data-caelo-ask-ai` button that adds the module to the current chat), and the plugin's Stage-audit finding blocks Publish live until the question is resolved, so a missing header never ships unnoticed.
- **Generic by design** — core learns "withheld by plugin X for reason Y", nothing about consent.

#### The content feed — Caelo reads once, plugins subscribe (#1647, #1843)

A plugin that works with site content (a search index, SEO and language checks, consent verdicts, translation staleness) does not fetch it piece by piece: it subscribes to the **content feed** (`contentFeed` in the manifest, the `page_output` grant; docs/content-feed.md). Caelo reads what the subscribers want once per chunk, with a few bulk reads covering every subscription, and hands each plugin its part; the plugin answers with its own rows, search entries and audit findings, which Caelo stores in bulk.

- **Two feeds.** The *stage* feed hands over the staged pages of a Stage (their output facts, audit facts, settings, the plugin's own rows keyed to them, its group's pages together). The *draft* feed hands over what changed on the draft, read from the entity change journal (no outbox): pages, modules, shared content, lists and the plugin's own written rows, with the details asked for, on the branch where the change is; its answers land on that branch.
- **A feed handler reads no core content.** It receives what it subscribed to; for more it names what it needs in its answer (`needs`), and Caelo fetches it for the whole chunk. A core read in a feed call is refused with that next step. Chat tools, panels and public operations keep reading on demand.
- **Page checks in the Stage audit come only from feed findings**, stored per page; unchanged pages keep theirs. Checks across pages are one call per audit (`siteAuditOperation`). The audit never calls a plugin for page checks.
- **"All pages again" runs in the background**, in chunks, with progress, on activation, a new version or settings, or the plugin's request, and resumes after an interruption; the audit waits for it and says so. A full pass ends where normal delivery ends: an item deleted while the plugin did not follow the journal is handed over as gone (`goneFrom`).
- **A caller that gives up stops the plugin's SQL** down to the running statement (a superseded audit; cancellation is in the Query API and reaches every transaction the plugin's call opened).
- **Complete by construction**: the journal is written by table triggers, so an op, a Stage, an undo, a takeover and a migration all count; each subscriber's cursor is persisted, so a change made while an instance was down is still delivered. A failure is recorded against the plugin and the batch comes again; the journal's garbage collection never passes a live cursor, and a cursor behind it runs the full pass.

The declared `changeConsumer` and the per-page audit call (`auditFindingsOperation`) of earlier releases are gone; a manifest that still names either is refused with the next step.

#### Measurement before activation (#1843)

Before a plugin runs, every content-feed handler is measured on two generated sites of 50 and 5,000 pages, called as a production feed call (origin `feed`, the handles its grants give, anything that reaches outside the plugin a counted stub, no grant behind any of it), its own storage held in memory: what it reads per page. The cost per page goes on the approval card in the Owner's words. **Activation is refused when the cost per page grows with the site** (rows or calls per page, or a full pass asked for on every Stage), with the handler, what grew and the next step. Besides growth, the measurement refuses only what a production feed call would refuse too (a core read, a public-table write, a mail, an answer that is no feed answer, asking for more than a chunk carries), a handler that fails on a generated site, and own rows past the in-memory bound; a full sandbox pool or the time bound leaves the plugin unmeasured (measure again), never refused. Runtime-installed plugins are measured in the sandbox when they are submitted, before any approval, and the result is stored with that artifact; approval refuses one it did not clear. Shipped plugins are measured in CI and the release carries the result bound to its version and declarations; nothing of a waiting release runs in the admin to show it. The validator gives the authoring AI a writing hint when it reads storage or core data inside a loop. There are no runtime limits on plugins and no rule list: plugins are cheap by design and lose no ability.

### 14.11 Shipped plugins

Shipped with the release under `packages/plugins/<slug>/`, subject to every rule above:

- **`international-site`** — the i18n feature of §7; locale-config writes are §11.A-gated.
- **`consent-manager`** — consent categories, tag manager, deferred embeds, proof of consent.
- **`comments`**, **`forms`**, **`newsletter`**, **`ratings`** — visitor features.
- **`auth`** — pre-built, hardened. **AI cannot regenerate core logic.** OAuth2 providers added via config entries + secrets.
- **`seo`** — structured data per page type through the `structured_data` composition point (§11), author pages, reviews, curated topic pages with term merging and link suggestions, special templates, news and video sitemaps, and the SEO audit and write hints (epic #1751). Core writes every byte of page output; the plugin returns typed data.
- Planned on the same model: `media`, `scheduled-publish`, `kits`, `typed-content`, `edge-analytics`.

Each ships companion skills as its natural-language entry point.

### 14.12 Source location and upgrade path

- **Shipped:** `packages/plugins/<slug>/` — `package.json` (`@caelo-cms/plugin-<slug>`, MPL-2.0, depends on `@caelo-cms/plugin-sdk`), `src/index.ts` (`definePlugin`), a signed `manifest.json`. A Caelo upgrade that changes a shipped plugin produces a new artifact whose grants are re-approved (§14.8).
- **Runtime-installed:** `plugins.source_code`, submitted via `submit_plugin` (AI) or the Owner panel.
- **Schema changes** apply transactionally when the new artifact is activated; failure keeps the previous version active and surfaces the error in `/settings/plugins`.

### 14.13 Implementation status

The model above is normative. Where the code does not meet it yet, this list is the source of truth, and each item is a tracked defect, not an accepted exception:

- **Runtime-installed plugins can be granted only private files, image generation, read access to the font library (`font_assets`), read access to site media (`site_media_read`, #530), the consent provider's purpose list (`consent_provider`), chat tools, companion skills, collections, page output, batch jobs, external data sources (`external_data`: the host fetches the approved address, the plugin's code only reads the document), visitor AI, background workers, list types, list sources, core operations (`cms_admin`: only the operations the receipt names), the change journal (`change_journal`), link resolution (`link_resolve`), list translation (`list_resolve`), content variants (`content_variants`), AI calls (`ai_provider`, under the daily cap approved with the artifact, the lower of it and the Owner's cap binding), email (`email`: its declared mails only, from a worker, the Owner panel, an approved call or a system call, with the unsubscribe links the host signs, under the per-recipient and site-wide caps and its own daily cap, the one approved with the artifact or the Owner's lower one, #1735; never a free-form mail), client assets (`client_assets`: reviewed files, build data, deferrals), head contributions with share images (`head_contributions`: hreflang alternates by page id, `og:locale`, sitemap entries), structured data (`structured_data`: typed JSON-LD nodes core joins into the page's graph, #1753), news and video sitemap entries (`sitemap_entries`, #1761) and page addresses (`url_slots`: the `host` and `path-prefix` slots only, as declared tables the host reads while it composes addresses, changed only in an Owner-approved call; `slug-format` and `full-path` need code on the URL path and are not offered) so far.** Their grants are Owner receipts per artifact digest (`plugin_capability_grants`), checked inside every private-file operation and every skill lookup; a plugin's own tables need none. Which capabilities have a broker is one record, `EXTERNAL_CAPABILITY_STATUS` (plugin-sdk `external-capabilities.ts`); a plugin requesting any other is refused at staging and approval with the issue that tracks it (#1729, [docs/dev/external-plugin-brokers.md](docs/dev/external-plugin-brokers.md)), and a CI parity test keeps the record, the host and the broker in step. A runtime-installed plugin cannot declare data imports (`imports`) yet: the sandbox carries no `ctx.imports`, so they are refused at submission, staging, approval and every load (#1810, `EXTERNAL_UNAVAILABLE_DECLARATIONS`). Page data needs no such exception: it is declared, and no plugin code runs while a page is built (§6.1).
- **Shipped plugins run in-process and receive their capabilities at load** rather than through Owner-approved, per-artifact grants; a shipped plugin's `cms_admin` reaches every operation open to plugins (an installed plugin's only those its receipt names, shown by domain and by read or write, #1729) rather than per-domain read/write grants. Since #1267 a shipped plugin whose release asks for a capability the Owner has not approved for it (`plugins.approved_capabilities`) does not run until the Owner approves it at Settings → Plugins, in the admin host or the API gateway. Since #1332 the approval is also bound to the digest of the whole manifest (`plugins.approved_manifest_digest`): a release that changes what the plugin declares — its visitor operations, tables, mails, tools — waits for the Owner too; since #1894 the Owner can approve those changes on Settings → Updates before installing the release, so the plugin runs right after the update. The approval is still not bound to the code itself: a release that changes only a shipped plugin's code, with an unchanged manifest, runs without a new approval. Since #1420 a stopped plugin shows on every admin screen, Live edit included, and the Owner approves it in one dialog that says what each new permission allows and what changed since the approved manifest (`plugins.approved_manifest_json`).
- **Host code still issues SQL directly** for AI cost accounting, the per-operation audit row and plugin registration in the loader. Plugin table storage itself goes through the `plugin_storage.*` / `plugin_public_storage.*` operations. For a table with a draft they follow the branch model: chat writes land on the chat's branch with a `pluginRow` lock, Stage/publish applies them live, `chat.discard_branch` drops them, and main-line writes are snapshotted. A table without a draft is written on main at once, audited (§14.7).

## 15. Provisioning Strategy

### 15.1 Tool — Pulumi with TypeScript

- Infrastructure as code in the same language as the application
- Fully open source (Apache 2.0)
- Supports all major cloud providers

### 15.2 One-Click Provisioning

```bash
bunx cms-provision --provider gcp   # or aws, azure, self-hosted
```

Provisions in a single command: PostgreSQL with HA, API Gateway, static hosting + CDN per domain/subdomain, secrets manager, object storage, SSL/TLS per domain, custom domain configuration.

### 15.3 Provider Adapters

| Component | GCP | AWS | Azure | Self-hosted |
|---|---|---|---|---|
| Database | Cloud SQL (HA) | RDS Multi-AZ | Azure DB zone-redundant | PostgreSQL + pgBackRest |
| Static hosting | Cloud Storage + CDN | S3 + CloudFront | Blob Storage + CDN | Nginx / Caddy |
| Media storage | Cloud Storage | S3 | Azure Blob | Local volume |
| Secrets | Secret Manager | Secrets Manager | Key Vault | Vault / Doppler |
| API Gateway | Cloud Run / API Gateway | API Gateway + Lambda | API Management | Caddy / Kong |

### 15.4 Self-Hosted Path

```bash
bunx cms-provision --provider self-hosted
```

All services via Docker Compose. Single command, no cloud account required.

### 15.5a A/B Testing

- A/B testing is plugin-provided, see epic #676. Core keeps no experiment table, operation, gateway route, AI tool or build step; a release-signed `ab-testing` plugin supplies the feature through generic extension points (plugin dependencies, visitor consent, consent-gated public operations, page alternates).
- Tests run only with the visitor's analytics consent; no assignment, cookie or impression without it.
- Starting and ending a test stays approval-gated (§11.A of CLAUDE.md); the AI can draft and measure tests but cannot start or stop one on its own.

### 15.6 Site Import Wizard (first-run)

- Available during first-run setup *and* as a re-runnable action in admin
- User supplies a URL of their existing site
- The `import-site` skill + a sandboxed scrape tool extract structure, draft modules + template blocks, draft typed content entries, and stage a site snapshot for review
- **Screenshot-based design verification:** the wizard renders every imported page in a headless browser and diffs it visually against a screenshot of the source page. The user sees a side-by-side for each page with a pass/warn/fail indicator; publish is blocked on visual regressions until acknowledged or fixed
- Nothing is published automatically — the import produces a staging snapshot like any other AI change
- Imported assets flow into the media library with usage tracking (§10); SEO fields are populated by `seo-autofill` as per §11

### 15.5 Custom Domain & SSL

- Domains and subdomains configured during provisioning or via admin settings
- SSL/TLS provisioned automatically per domain (Let's Encrypt for self-hosted, provider-native for cloud)
- DNS configuration guidance provided in admin panel per domain

---

## 16. API Security Layers

### 16.1 API Gateway
- Rate limiting, DDoS protection
- Single choke point — static HTML never reaches the database directly
- Sends the mails visitors' writes trigger, inside the request, with its own send-only key per environment (§14.7, CLAUDE.md §11.B)

### 16.2 Write Protection on Public API
- Schema enforcement — only predefined fields accepted
- Rate limiting per endpoint
- CAPTCHA / proof-of-work before writes accepted
- Honeypot fields for bot detection
- `public_role` — writes only the declared visitor columns of a plugin's outside tables (insert; update and delete only where the table declares them), and each table's daily cap holds at the door

### 16.3 Input Validation
All data validated against strict typed schemas (Zod) before reaching the Query API.

### 16.4 Secrets Management
All credentials in provider-appropriate secrets manager. Never in code or environment files.

### 16.5 Environment Separation
- Development
- Staging (AI admin always targets staging until user publishes — noindexed by default, enforced via `X-Robots-Tag: noindex` at the Caddy/CDN layer)
- Production
- **Editor abstraction:** editors see a Draft → Live flow only. The three-environment model is surfaced in a separate Ops view visible to users holding the `ops_view` permission. This keeps the infra mental model out of content workflows while preserving the safety of the staging gate

---

## 17. AI Integration

### 17.1 Provider Abstraction Layer

All AI calls go through a single provider abstraction layer. Configured in the security control panel — never accessible to AI itself. **The AI provider brand never surfaces in the editor chat UI** — editors see "AI"; brand surfaces only in the Owner security panel and the cost dashboard.

```typescript
{ provider: "claude",  baseUrl: "https://api.anthropic.com",  apiKey: "sk-ant-..." }
{ provider: "openai",  baseUrl: "https://api.openai.com/v1",   apiKey: "sk-..." }
{ provider: "gemini",  baseUrl: "https://generativelanguage.googleapis.com", apiKey: "..." }
{ provider: "custom",  baseUrl: "http://localhost:11434/v1",  apiKey: "ollama" }
```

### 17.1a Per-Site AI Memory

A `site_ai_memory` table stores Owner-curated system-prompt snippets — brand voice, tone, banned phrases, recurring instructions. Every AI call prepends the active memory. Owner-only direct edit; changes are versioned in snapshots. This turns the AI from a single-session tool into a collaborator that remembers the site's conventions across sessions.

**AI-authored memory proposals:** the AI can suggest memory additions mid-conversation when it detects repeated patterns — e.g. *"you've asked me three times to use UK spelling; add that to site memory?"*. Proposals go into the same Owner review queue as skill proposals (see §17A). Nothing is written to `site_ai_memory` without explicit Owner confirmation.

### 17.2 Supported Providers

| Type | Provider | Text | Images |
|---|---|---|---|
| Cloud | Claude (Anthropic) | ✓ | — |
| Cloud | OpenAI / DALL-E | ✓ | ✓ |
| Cloud | Gemini / Imagen (Google) | ✓ | ✓ |
| Self-hosted text | Ollama / LM Studio | ✓ | — |
| Self-hosted full | LocalAI | ✓ | ✓ |
| Self-hosted high-perf | vLLM | ✓ | — |

### 17.3 AI Cost Controls

- **Per-session token budget** — configurable max tokens per session
- **Daily spend cap** — optional estimated cost limit per day
- **Operation type limits** — independent budgets/caps for text and image generation (image cap exhaustion never blocks pending text calls, and vice versa)
- **Usage dashboard** — token usage and estimated cost per provider over time, with separate text / image series and per-actor breakdown

### 17.4 AI Restrictions

- AI cannot write raw HTML directly onto pages
- AI cannot inject into `<head>` — only structured SEO fields
- AI cannot write raw SQL or access the database directly
- AI cannot modify authentication, user management, custom-role definitions, or deployment logic
- AI cannot install or activate plugins without user confirmation — activation is always human-gated
- AI cannot grant a plugin any capability — grants are human Owner approvals bound to the exact plugin artifact (§14.5); the AI may only request them
- AI cannot site-wide-activate a newly-created skill — activation is always human-gated (parallel to plugins). AI may *auto-engage* an already-site-active skill in a chat; that is not activation
- AI cannot override a user's manual disengagement of a skill in the current chat
- AI cannot auto-apply behaviour-learned skill proposals — every proposal sits in the Owner's review queue
- AI cannot modify its own provider configuration or cost controls
- AI cannot access media storage directly — only via upload endpoint
- AI cannot apply plugin-owned config whose blast radius spans the site (locale/URL strategy in `international-site`) — such changes are §11.A proposals: AI drafts, a human Owner approves each instance
- AI cannot publish translations without user review and confirmation (behavioural requirement on the `international-site` plugin, §7.3)
- AI cannot change a plugin table that only a person's approval changes (`writes: "approved"`, such as who receives a form's entries) without a human click, and never touches a mail key; it proposes the gateway's mail settings (§14.6, §14.7)
- All AI actions are logged and reversible (visitor and operational data in tables without a draft by another write, not by a snapshot, §14.7)

---

## 17A. Skills System

Claude-style **skills** are a first-class core capability — named, versioned, revertible AI behaviours that extend AI capability without code changes. Skills are the official extension point for teaching the AI new behaviour; new prompt scaffolding must not be hardcoded into tool handlers.

### 17A.1 Skill Model

Stored in `cms_admin.skills`:
- `name` (unique), `version`, `description`
- `trigger_hints` — keywords / regex / semantic tags the matcher uses to select skills per call
- `system_prompt_body` — prepended to the base system prompt when the skill is engaged
- `tool_allowlist` — narrows the callable tool set when the skill is engaged (never widens past the caller's existing permissions)
- `examples` — optional few-shot examples
- `status` — `draft`, `awaiting_activation`, `active`, `disabled` (**site-wide** lifecycle)

### 17A.2 Two Levels of "Activation"

Terminology is precise because both levels exist:

| Level | Who decides | Scope | What it means |
|---|---|---|---|
| **Site-wide activation** | Human Owner (required) | The whole site | Skill moves from `awaiting_activation` to `active` and becomes eligible for engagement in any chat |
| **Per-chat engagement** | AI (auto) + user (manual toggle) | A single chat session | Skill is currently augmenting the AI's system prompt in this chat |

### 17A.3 Auto-Engagement

**AI automatically engages skills when contextually needed** — there is no need for the user to know which skill to pick. Examples:
- User says "create a new pricing page" → AI engages `compose-page`
- User says "why is this page slow?" → AI engages `explain-page`
- User asks to improve search rankings across pages → AI engages `seo-optimize` and `brand-voice-guard`

The matcher runs on every AI call against the site-active skill set, using `trigger_hints` + lightweight semantic scoring on the current user message + chat context. Top-K matches become *engaged*; their `system_prompt_body` is concatenated into the system prompt and the union of their `tool_allowlist` restricts tool availability. Engagements are tracked per chat session so the user can see why the AI is behaving a certain way.

### 17A.4 Manual Engagement / Disengagement

Every chat has an **Engaged Skills panel** showing:
- which skills the AI auto-engaged (with rationale: "matched trigger 'pricing page'")
- which skills the user manually engaged
- which skills the user manually disengaged in this chat

The user can:
- **Manually engage** any site-active skill — forces it on for this chat even if the matcher would not select it
- **Manually disengage** any skill the AI auto-engaged — takes precedence over the matcher for this chat
- **Pin defaults** at the user level (separate UI) so a chosen set always engages in new chats

Manual overrides persist for the life of that chat; a new chat starts with the default matcher behaviour again.

### 17A.5 AI Authorship + Human Gates

- AI can draft and update skills via the standard preview → snapshot → confirm path (like any other AI change)
- **Creating a new skill** additionally requires explicit human Owner site-wide activation — parallel to plugin activation
- **Behaviour-learned proposals:** a background job scans the audit log for repeated user-correction patterns (same rewrite applied 3+ times within N sessions) and emits a `skill_proposals` row. Proposals sit in an Owner review queue; nothing auto-applies

### 17A.6 Base Skills (shipped with core)

All arrive site-wide-active on first install. Each ships with its auto-engagement triggers.

So the AI is useful from day one without hand-authored prompt scaffolding:

- `compose-page` — prompt-first page creation; orchestrates module picks, copy writes, SEO auto-fill, and image requests
- `explain-page` — a11y / SEO / readability audit of any page, returning a structured report
- `brand-voice-guard` — hard-checks AI output against the per-site AI memory (§17.1a); rewrites or flags violations
- `seo-autofill` — fills SEO fields once before the first publish of a page (§11); never auto-overwrites afterwards
- `seo-optimize` — explicit cross-page SEO optimization; takes user-supplied context (e.g. keyword analysis) and `page_ids[]`, produces batched preview
- `summarize-plugin-data` — front-ends the `analyze_plugin_data` tool (§4) with redacted data flows
- `scoped-edit` — auto-engages when element reference chips are present in the chat composer; constrains the AI to act on the referenced elements only (single-click or multi-click selection)
- `import-site` — drives the site-import wizard (§15.6); scrapes an existing URL, proposes a module / typed-content structure, stages a site snapshot for review, uses screenshots for design-fidelity verification
- `site-memory-learner` — detects repeated user corrections / preferences and submits `site_ai_memory` proposals (§17.1a)

Extended built-in plugins (§14.11) each ship matching companion skills (`schedule-publish`, `apply-kit`, `model-content`, `analyse-traffic`).

---

## 18. Technology Stack

| Component | Decision | Status |
|---|---|---|
| Runtime | Bun | Decided |
| Admin Framework | SvelteKit + @sveltejs/adapter-node, served by Bun | Decided (2026-10: replaced svelte-adapter-bun, which does not support SvelteKit 3) |
| Static Output | Astro + Bun | Decided |
| Plugin sandbox runtime | Deno (subprocess) | Decided |
| Plugin frontend | Web Components (native browser) | Decided |
| Plugin static analysis | oxc-parser with custom rule walker | Decided |
| Plugin data in pages | Declared page data over plugin tables, rendered through modules at build time; regions refreshed by the plugin-data build (§6.1); no client fetch | Decided (epic #1893) |
| Visitor data | Collected into the admin within 24 hours; only check values stay in the public databases (§14.6) | Decided (epic #1893) |
| Plugin mail | Declared mails; visitor-triggered mail sent by the gateway with its own key per environment (§14.7) | Decided (epic #1893) |
| Module versioning | Live references + site snapshots include module state | Decided |
| i18n URL strategy | Mixed subdirectory / subdomain / domain per locale — plugin-provided (§7.2) | Decided |
| i18n translation | AI two-mode (new / update with structured diff) — plugin-provided (§7.2) | Decided |
| hreflang | Head/sitemap contribution points; emitted by `international-site` (§7.1) | Decided |
| Missing translations | Clean 404 — no fallback (requirement on `international-site`, §7.2) | Decided |
| Redirect generation | Provider-appropriate file generated at deploy time | Decided |
| SEO fields | Structured fields per page, rendered at deploy | Decided |
| Sitemap / robots.txt | Auto-generated at deploy; language entries + hreflang via contribution points (§7.1) | Decided |
| Media storage | Provider-appropriate object storage via upload endpoint | Decided |
| Image optimization | Auto on upload (resize, compress, WebP) | Decided |
| Database | PostgreSQL — single instance, cms_admin + cms_public | Decided |
| Cloud DB HA (GCP) | Cloud SQL high availability | Decided |
| Cloud DB HA (AWS) | RDS Multi-AZ | Decided |
| Cloud DB HA (Azure) | Azure Database zone-redundant | Decided |
| Self-hosted DB backup | pgBackRest WAL streaming (default) | Decided |
| Self-hosted DB HA | Patroni (opt-in, documented) | Decided |
| Provisioning | Pulumi with TypeScript | Decided |
| Auth library | Arctic (OAuth2) | Decided |
| Path to live | Human Publish live (or Owner-initiated production build) only; no automatic redeploy (#1154) | Decided |
| Self-hosted AI (text) | Ollama / LM Studio via OpenAI-compatible adapter | Decided |
| Self-hosted AI (images) | LocalAI via OpenAI-compatible adapter | Decided |
| SSL/TLS | Let's Encrypt (self-hosted) / provider-native (cloud) | Decided |
| Input validation | Zod | Decided |
| Licence | MPL 2.0 (Mozilla Public License 2.0) | Decided |
| Database RLS | Per-table `ENABLE` + `FORCE ROW LEVEL SECURITY`, per-actor / per-plugin policies via session settings | Decided |
| Plugin frontend isolation | Shadow DOM mandatory on every Web Component | Decided |
| Plugin activation | Human Owner confirmation required; built-ins install one-click via signed manifests | Decided |
| Skills system | Claude-style skills with AI authorship + human activation; behaviour-learned proposal queue | Decided |
| Per-site AI memory | `site_ai_memory` Owner-curated snippets prepended to every AI call | Decided |
| Editor UX | Draft → Live in editor view; three-env model in Ops view | Decided |
| SEO auto-fill | Derived defaults + persisted overrides with reset-to-auto | Decided |
| URL strategy default | Subdirectory; subdomain/domain gated behind Advanced URL routing toggle | Decided |
| Testing | Vitest unit + Vitest-against-real-Postgres integration + Playwright E2E; one Playwright script per verification-table row | Decided |

---

## 19. Non-Functional Requirements

- **Security:** AI and plugin layers fully sandboxed — Deno subprocess, injected API client, oxc-parser validation, auth plugin locked from AI modification
- **Performance:** Static HTML first, no client fetch of page content, managed PostgreSQL with HA, image optimization on upload
- **SEO:** All content and plugin data pre-rendered as static HTML. Sitemap and robots.txt auto-generated; hreflang and language sitemap entries contributed by `international-site` (§7.1). Missing translations return clean 404 (§7.2)
- **Portability:** No lock-in to any cloud provider, database variant, or AI vendor
- **Ease of setup:** Single provisioning command, SSL auto-provisioned per domain, custom domains supported
- **Open Source:** Licensed under **MPL 2.0**. All dependencies must be MPL-2.0-compatible (MPL-2.0, Apache-2.0, MIT, BSD, ISC). GPL/AGPL/SSPL/proprietary dependencies are blockers. Community-friendly, modular codebase
- **Auditability:** All AI actions and database operations logged through single choke points
- **Reliability:** Staging always separate from production, production changes only on a human Publish live, cloud deployments HA by default
- **Cost control:** Per-user AI token budgets and daily spend caps configurable in admin settings
- **i18n:** Language and country/language targeting, mixed URL strategies, AI-assisted translation with change tracking, no untranslated fallbacks — provided by the `international-site` plugin (§7)

---

*All architectural decisions resolved. Ready for technical specification and implementation planning.*