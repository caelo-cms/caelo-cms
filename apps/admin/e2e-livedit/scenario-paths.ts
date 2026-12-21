// SPDX-License-Identifier: MPL-2.0

/**
 * Which repo paths each real-AI scenario covers — the selection manifest for
 * `.github/workflows/e2e-livedit.yml` (the planner is `lib/plan.ts`).
 *
 * The suite costs real money per run (~$5 for all scenarios, measured
 * 2026-10-20..26), so a pull request labelled `real-ai` runs only what its
 * change can break (unlabelled PRs run nothing; `real-ai-full` runs all):
 *
 *   - no AI-relevant file changed (UI-only, docs, CI, provisioning…) →
 *     nothing runs, the required check passes as skipped;
 *   - otherwise the CORE scenario (always) plus every scenario whose
 *     `paths` match a changed file;
 *   - a harness change (`HARNESS_PATHS`) runs every scenario.
 *
 * A scenario whose covered files the PR has not changed since a run of the
 * same PR where it passed keeps that result instead of running again
 * (`lib/plan.ts`, result keys). The release gate uses the same mapping to
 * re-run only the scenarios whose covered files changed since their last
 * green on main (`lib/main-greens.ts`).
 *
 * `lib/plan.test.ts` fails when a file under `AI_RELEVANT_PATHS` is matched
 * by no CI scenario and is not listed in `NO_REAL_AI_COVERAGE` — a new AI
 * area is either mapped to the scenario that exercises it or consciously
 * declared uncovered here, never silently skipped.
 *
 * Globs are `Bun.Glob` patterns relative to the repo root.
 */

/** One scenario spec under `apps/admin/e2e-livedit/`. */
export interface ScenarioCoverage {
  /** Short stable id (used in the per-scenario result keys). */
  readonly id: string;
  /** Spec file name inside `apps/admin/e2e-livedit/`. */
  readonly file: string;
  /**
   * The always-on core: runs on every PR with an AI-relevant change, and its
   * result key covers every AI-relevant file (any such change re-runs it).
   */
  readonly core?: true;
  /**
   * Env flag the spec needs to run at all. CI never sets these, so the
   * planner never selects an opt-in scenario (it would only skip itself).
   */
  readonly optIn?: string;
  /** Repo paths the scenario exercises (beyond its own spec and the harness). */
  readonly paths: readonly string[];
}

const A = "packages/admin-core/src";
const SHARED = "packages/shared/src";
const ADMIN = "apps/admin/src";

/** Plugin runtime: host, SDK, sandbox, component kit, plugin ops + tools. */
const PLUGIN_RUNTIME = [
  "packages/plugin-host/**",
  "packages/plugin-sdk/**",
  "packages/plugin-sandbox/**",
  "packages/plugin-component-kit/**",
  `${A}/ops/plugins/**`,
  `${A}/plugin-data/**`,
  `${A}/ai/plugin-*.ts`,
  `${A}/ai/tools/activate-plugin.ts`,
  `${A}/ai/tools/list-plugins.ts`,
  `${A}/ai/tools/plugin-lifecycle-tools.ts`,
  `${A}/ai/tools/_plugin-write-hints.ts`,
  `${ADMIN}/lib/server/plugin-*.ts`,
  `${SHARED}/plugin-preview.ts`,
  // Epic #1893 — a plugin's tables (constants, region grammar) and the
  // renderer of its page-data regions.
  `${SHARED}/plugin-tables.ts`,
  `${SHARED}/page-data-regions.ts`,
] as const;

/** Lists, list types and page types (epic #1107). */
const LISTS = [
  `${A}/lists/**`,
  `${A}/ops/lists/**`,
  `${A}/ai/tools/_list-tool-*.ts`,
  `${A}/ai/tools/list-type-tools.ts`,
  `${A}/ai/tools/page-type-tools.ts`,
  `${A}/ai/tools/_shared-list-guard.ts`,
  `${SHARED}/lists/**`,
  `${ADMIN}/lib/server/lists.ts`,
] as const;

/** Layout chrome: layouts, template blocks, layout placements. */
const LAYOUTS = [
  `${A}/ops/content/layout*.ts`,
  `${A}/ops/content/template_blocks.ts`,
  `${A}/ai/tools/create-layout.ts`,
  `${A}/ai/tools/list-layouts.ts`,
  `${A}/ai/tools/set-template-layout.ts`,
  `${A}/ai/tools/_layout-module-fields.ts`,
  `${A}/ai/tools/_block-*.ts`,
] as const;

/** Modules, fields, content instances and the template engine that renders them. */
const MODULES = [
  `${A}/ops/content/modules.ts`,
  `${A}/ops/content/module-placements.ts`,
  `${A}/ops/content/content-instance*.ts`,
  // #1269 — the cursor content_instances.list (and pages.list) page by.
  `${A}/ops/keyset-cursor.ts`,
  `${A}/ops/content/shared-content.ts`,
  `${A}/ops/content/page-module-*.ts`,
  `${A}/ops/content/extract-module-*.ts`,
  `${A}/ops/content/preview*.ts`,
  // #1212 — the whole-site view every preview renders against (#1270: and its delta).
  `${A}/site-view*.ts`,
  `${A}/ai/tools/_mint-module.ts`,
  `${A}/ai/tools/_module-fields-schema.ts`,
  `${A}/ai/tools/add-module.ts`,
  `${A}/ai/tools/bulk-pages-modules.ts`,
  `${A}/ai/tools/content-maintenance-tools.ts`,
  `${A}/ai/tools/*content-instance*.ts`,
  `${SHARED}/template-*.ts`,
  // #1818 review — how sections pair, for the engine and the reading of plugin values.
  `${SHARED}/section-pairs.ts`,
  // #1729 — the tokens a plugin's richtext and markup are checked by.
  `${SHARED}/html-tokens.ts`,
  `${SHARED}/nested-module-render.ts`,
  `${SHARED}/preview-compose.ts`,
  // #1876 S3 — the marks the composer puts around the page's own body and its layout parts.
  `${SHARED}/page-parts.ts`,
  // #1875 — a layout module's render kept for the pages that render it alike.
  `${SHARED}/chrome-renders.ts`,
  // #1878 — what a render read, which the list resolver and the composer report.
  `${SHARED}/build-record/*.ts`,
  // #1729 — where the page puts each module, for its plugins' values.
  `${SHARED}/page-reading.ts`,
  // #1822 — a module's rendered HTML read as a browser reads it, for the verification.
  `${SHARED}/rendered-reading.ts`,
  // #1748 — the structure rule for core values, its texts and write walks.
  `${SHARED}/core-value-*.ts`,
  // #1875 D2 — the stored verdicts the checks above consult in a build.
  `${SHARED}/verdict-store.ts`,
] as const;

/**
 * Every scenario spec. A spec file that is not listed here fails
 * `lib/plan.test.ts`.
 */
export const SCENARIOS: readonly ScenarioCoverage[] = [
  {
    // Why the homepage is the core: it is the one scenario that drives the
    // whole loop on every AI surface at once — cold start, theme compose,
    // page + module build through the full tool catalogue and the system
    // prompt, AI Stage, quality audit, human Publish, re-edit, vision
    // verdict — and it carries the token/loop ceilings (lib/metrics-core.ts).
    // Every tool description and schema rides in every request it makes, so
    // a catalogue or prompt regression anywhere shows up here first.
    id: "homepage",
    file: "scenario-homepage.browser.ts",
    core: true,
    paths: [
      // The AI layer: chat-runner, system prompt, providers, the whole tool
      // catalogue (every definition rides in every request).
      `${A}/ai/**`,
      // #1217 — where screenshot_page's server-side renders run (in-process
      // on the CI install; the GCP job shares the protocol and preview hand-over).
      `${A}/capture/**`,
      `${A}/preview-document.ts`,
      // #1853 — Live Edit's loads as composed reads: every scenario opens
      // the editor through them.
      `${A}/editor/**`,
      // What a homepage build → Stage → Publish → re-edit writes and reads.
      `${A}/ops/chat/**`,
      `${A}/ops/content/**`,
      `${A}/ops/themes*.ts`,
      `${A}/ops/theme-font-*.ts`,
      `${A}/ops/quality/**`,
      `${A}/ops/snapshots/**`,
      `${A}/ops/stage_readiness.ts`,
      `${A}/ops/site_defaults*.ts`,
      `${A}/ops/seo*.ts`,
      // Page SEO rides the chat's draft through Stage (#1156): autofill before
      // the first Stage, the staged read, the publish.
      `${A}/seo/**`,
      `${A}/ops/skills/**`,
      `${A}/ops/subagents/**`,
      `${A}/ops/ai/**`,
      `${A}/ops/deploy*.ts`,
      `${A}/ops/page_log.ts`,
      `${A}/ops/tool_approvals.ts`,
      `${A}/ops/pending_proposals.ts`,
      // #1215 — every chat turn's stream forwards the live-refresh topics
      // its commits announce (agents, pending, quality …).
      `${A}/live-events.ts`,
      `${SHARED}/live-events.ts`,
      `${A}/ops/_*.ts`,
      `${A}/ops/links*.ts`,
      `${A}/stage/**`,
      `${A}/quality/**`,
      // #1843 — what the Stage's check and Publish live say while it waits
      // for a plugin re-checking every page.
      `${SHARED}/feed-wait.ts`,
      // The layout check's measurement: the Stage's audit and every
      // screenshot_page result run it (the scenario that found the clipped pill).
      `${SHARED}/clipped-text.ts`,
      // #1359 — the Stage's audit runs as a reporting job (in-process on the
      // CI install; the GCP job shares the protocol, dispatch and lease).
      `${A}/reporting-jobs/**`,
      `${A}/ops/reporting_jobs.ts`,
      // #1776 — every job a Stage starts books its CPU in the capacity ledger first.
      `${A}/job-capacity/**`,
      `${A}/ops/job_capacity.ts`,
      `${A}/ops/job_pieces.ts`,
      // #1574 — the editor's Publish live (and an agent's Stage) run inside
      // the request a build carrier holds open (in-process on the CI install).
      `${A}/build-carrier/**`,
      `${A}/ops/build_orders.ts`,
      // Epic #1872 — where a Stage builds (its caller's request or a carrier).
      `${A}/ops/stage_route.ts`,
      // Epic #1644 — every Stage plans the plugins' search indexes and their
      // content feed (#1843), starts their Stage batches, and Publish live
      // promotes the releases; each step runs on every Stage, a plugin using
      // it or not.
      `${A}/collections/stage.ts`,
      `${A}/collections/promote.ts`,
      `${A}/ops/content_feed*.ts`,
      `${A}/plugin-batches/triggers.ts`,
      // #1654 — the pricing every AI call is reserved and settled with.
      `${SHARED}/ai-cost.ts`,
      `${A}/snapshots/**`,
      `${A}/deploy/**`,
      `${A}/draft.ts`,
      `${A}/branch.ts`,
      `${A}/locks.ts`,
      `${A}/tool-call-version.ts`,
      `${A}/lock-takeover.ts`,
      `${A}/entity-*.ts`,
      `${A}/links/**`,
      `${A}/untrusted/**`,
      `${A}/bug-forwarding/**`,
      `${A}/register.ts`,
      `${A}/index.ts`,
      `${A}/audit.ts`,
      `${A}/permissions.ts`,
      `${A}/sql-helpers.ts`,
      `${A}/tokens.ts`,
      // #1267 — the change journal every write passes through.
      `${A}/ops/change-journal.ts`,
      `${SHARED}/change-journal.ts`,
      // #1288 — what stage_changes and get_quality_audit say about a Stage
      // that outlasts their wait.
      `${SHARED}/stage-status.ts`,
      // #1604 — which render failures a Stage reports and which stop it.
      `${SHARED}/render-failure-markers.ts`,
      `${A}/public-projection.ts`,
      `${A}/theme-document-input.ts`,
      `${A}/rate-limit.ts`,
      // Rendering + composition the published page goes through.
      `${SHARED}/content.ts`,
      `${SHARED}/build-page.ts`,
      `${SHARED}/ai-tools.ts`,
      `${SHARED}/theme*.ts`,
      `${SHARED}/base-css.ts`,
      `${SHARED}/css-*.ts`,
      `${SHARED}/font*.ts`,
      `${SHARED}/seo{,-head}.ts`,
      // #1753, #1761 — every built page's JSON-LD graph and the news and video sitemaps.
      `${SHARED}/{json-ld,schema-org-types,sitemap-extras}.ts`,
      `${SHARED}/url.ts`,
      `${SHARED}/link-refs.ts`,
      `${SHARED}/edit-markers.ts`,
      `${SHARED}/preview-*.ts`,
      `${SHARED}/markup-structure.ts`,
      `${SHARED}/snapshots.ts`,
      `${SHARED}/subagents.ts`,
      `${SHARED}/skills.ts`,
      `${SHARED}/install-ai-mode.ts`,
      `${SHARED}/index.ts`,
      // Plumbing every request and the publish path run through.
      `${SHARED}/{context,logger,result,cap-failures,untrusted-tool-result,run-batched,safe-keys}.ts`,
      `${SHARED}/{raw-text-escape,html-blank,id-safe-truncate,strip-cdata,uuid-diagnose,version}.ts`,
      `${SHARED}/{phase-timer,source-text-transport,escaped-line-breaks,module-id-tag}.ts`,
      `${SHARED}/{link-canonicalise,interactions}.ts`,
      `${SHARED}/{page-log,proposal-status,document-language,database-url,screenshot-capture}.ts`,
      `${SHARED}/{static-cache-policy,static-security-headers,publish-live-parity,staging-gate,staged-site}.ts`,
      `${SHARED}/session-cookie.ts`,
      `${A}/ops/notifications.ts`,
      "packages/query-api/src/**",
      "packages/migrations/**",
      "packages/plugins/**",
      "packages/font-service/src/**",
      "apps/static-generator/**",
      `${ADMIN}/hooks.server.ts`,
      `${ADMIN}/lib/server/**`,
      `${ADMIN}/lib/components/chat/**`,
      `${ADMIN}/lib/components/edit/**`,
      `${ADMIN}/routes/(authed)/edit/**`,
      `${ADMIN}/routes/(authed)/api/chat/**`,
      `${ADMIN}/routes/(authed)/api/agents/**`,
      "bun.lock",
      "package.json",
      "packages/*/package.json",
      "apps/*/package.json",
    ],
  },
  {
    id: "ai-layout-footer",
    file: "scenario-ai-layout-footer.browser.ts",
    // Release gate v0.11.1 (run 40532297620) failed here on module source
    // sent with escaped line breaks: the decode and the js syntax check.
    paths: [
      ...LAYOUTS,
      ...LISTS,
      `${SHARED}/{source-text-transport,escaped-line-breaks}.ts`,
      `${A}/ops/content/module-js-syntax.ts`,
    ],
  },
  {
    id: "lists-mega-menu",
    file: "scenario-lists-mega-menu.browser.ts",
    paths: [...LAYOUTS, ...LISTS],
  },
  {
    id: "lists-blog-categories",
    file: "scenario-lists-blog-categories.browser.ts",
    paths: [...LISTS, `${A}/ops/content/pages.ts`, `${A}/ai/tools/build-page.ts`],
  },
  {
    id: "ai-nested-cta",
    file: "scenario-ai-nested-cta.browser.ts",
    paths: [...MODULES],
  },
  {
    id: "nested-modules",
    file: "scenario-nested-modules.browser.ts",
    paths: [...MODULES],
  },
  {
    id: "extract-fields",
    file: "scenario-extract-fields.browser.ts",
    paths: [...MODULES],
  },
  {
    id: "content-library-shared-edit",
    file: "scenario-content-library-shared-edit.browser.ts",
    paths: [
      ...MODULES,
      `${ADMIN}/routes/(authed)/content/**`,
      `${ADMIN}/lib/components/content/**`,
    ],
  },
  {
    id: "placement-sync-toggle",
    file: "scenario-placement-sync-toggle.browser.ts",
    paths: [
      ...MODULES,
      `${A}/ai/tools/fork-placement-content.ts`,
      `${A}/ai/tools/set-placement-content.ts`,
      `${ADMIN}/routes/(authed)/content/**`,
      `${ADMIN}/lib/components/content/**`,
    ],
  },
  {
    // #1275 — a kept failed write call is patched with retry_tool_call.
    id: "retry-tool-call",
    file: "scenario-retry-tool-call.browser.ts",
    paths: [
      `${A}/ai/tools/retry-tool-call.ts`,
      `${A}/ai/tools/_retry-*.ts`,
      `${A}/ai/tools/dispatch.ts`,
      `${A}/ai/auto-recovery.ts`,
      `${A}/ai/chat-runner/tool-dispatch.ts`,
      `${A}/ops/chat/messages.ts`,
      `${A}/lists/page-type-resolve.ts`,
    ],
  },
  {
    id: "consent",
    file: "scenario-consent.browser.ts",
    paths: [...PLUGIN_RUNTIME, "packages/plugins/consent-manager/**"],
  },
  {
    id: "international-site",
    file: "scenario-international-site.browser.ts",
    paths: [
      ...PLUGIN_RUNTIME,
      "packages/plugins/international-site/**",
      // #1819 — the segments a translation sees, and the rule that lets a
      // translated list text keep its source's markup.
      `${SHARED}/markup-segments.ts`,
      `${A}/ai/chat-runner/approval*.ts`,
      `${A}/ai/chat-runner/e2e-auto-approve.ts`,
      `${A}/ai/queued-tool-approval.ts`,
      `${A}/ai/tools/gated-tools.ts`,
    ],
  },
  {
    id: "image-gen",
    file: "scenario-image-gen.browser.ts",
    paths: [
      `${A}/ai/image-*.ts`,
      `${A}/ai/plugin-image-*.ts`,
      `${A}/ai/providers/gemini.ts`,
      `${A}/ai/tools/generate-image.ts`,
      `${A}/ai/tools/edit-image.ts`,
      `${A}/ai/tools/get-image-capabilities.ts`,
      `${A}/ops/image_requests.ts`,
      `${A}/ops/media*.ts`,
      `${A}/media/**`,
      `${SHARED}/image-capabilities.ts`,
      `${SHARED}/google-models.ts`,
      `${SHARED}/media.ts`,
      `${SHARED}/responsive-images.ts`,
    ],
  },
  // Opt-in: listed so a manual run knows what they cover; never selected in CI.
  {
    id: "consistency",
    file: "scenario-consistency.browser.ts",
    optIn: "CAELO_LIVEDIT_CONSISTENCY",
    paths: [`${A}/ai/theme-guidance.ts`, `${A}/ai/tools/_design-guard.ts`, `${SHARED}/theme-*.ts`],
  },
  {
    id: "genesis",
    file: "scenario-genesis.browser.ts",
    optIn: "CAELO_LIVEDIT_GENESIS",
    paths: [`${A}/ops/genesis.ts`, `${A}/ai/tools/design-draft-tools.ts`, `${SHARED}/genesis*.ts`],
  },
  {
    id: "onboarding",
    file: "scenario-onboarding.browser.ts",
    optIn: "CAELO_LIVEDIT_ONBOARDING",
    paths: [
      `${A}/ai/tools/inspect-external-page.ts`,
      `${A}/ops/imports*.ts`,
      "packages/site-importer/**",
    ],
  },
  {
    id: "migrate",
    file: "scenario-migrate.browser.ts",
    optIn: "CAELO_LIVEDIT_MIGRATE",
    paths: [`${A}/site-import/**`, `${A}/ops/imports*.ts`, "packages/site-importer/**"],
  },
  {
    id: "google-pictbook",
    file: "google-pictbook.browser.ts",
    optIn: "CAELO_LIVE_GOOGLE_PICTBOOK",
    paths: [`${A}/ai/providers/gemini.ts`, `${A}/ai/providers/google-tool-schema.ts`],
  },
];

/**
 * Files whose change can alter what the AI sees or does, or the chat → Stage
 * → Publish loop the suite drives. A PR that touches none of them does not
 * run the suite at all. Excluded below: tests, and `NO_REAL_AI_COVERAGE`.
 */
export const AI_RELEVANT_PATHS: readonly string[] = [
  `${A}/**`,
  `${SHARED}/**`,
  "packages/query-api/src/**",
  "packages/migrations/**",
  "packages/plugins/**",
  "packages/plugin-host/**",
  "packages/plugin-sdk/**",
  "packages/plugin-sandbox/**",
  "packages/plugin-component-kit/**",
  "packages/site-importer/**",
  "packages/font-service/src/**",
  "apps/static-generator/**",
  `${ADMIN}/hooks.server.ts`,
  `${ADMIN}/lib/server/**`,
  `${ADMIN}/lib/components/chat/**`,
  `${ADMIN}/lib/components/edit/**`,
  `${ADMIN}/routes/(authed)/edit/**`,
  `${ADMIN}/routes/(authed)/api/chat/**`,
  `${ADMIN}/routes/(authed)/api/agents/**`,
  "bun.lock",
  "package.json",
  "packages/*/package.json",
  "apps/*/package.json",
];

/** Never AI-relevant: tests and benches change no runtime behaviour. */
export const NON_RUNTIME_PATHS: readonly string[] = [
  "**/*.test.ts",
  "**/*.bench.ts",
  "**/__tests__/**",
  "**/*.md",
];

/**
 * Inside the AI-relevant roots, but no CI scenario exercises them: Owner-only
 * surfaces (users, roles, step-up, platform updates, domains, gateway,
 * email), install-time code. A change here runs nothing — the honest state,
 * since no scenario would reach it. Move an entry into a scenario's `paths`
 * when a scenario starts covering it.
 */
export const NO_REAL_AI_COVERAGE: readonly string[] = [
  // Covered only by opt-in scenarios (genesis, onboarding, migrate), which
  // CI never runs.
  `${A}/ops/genesis.ts`,
  `${SHARED}/genesis*.ts`,
  `${SHARED}/design-draft-shell.ts`,
  `${A}/site-import/**`,
  `${A}/ops/imports*.ts`,
  `${A}/ops/import_media.ts`,
  "packages/site-importer/**",
  // The staging host's old route (#1979): the converge sets it on the
  // MCP-Auth-Proxy, which redirects with it. No AI path reads or writes it.
  `${SHARED}/staging-old-route.ts`,
  // No scenario reaches these ops: redirects, provider setup, theme import,
  // revert proposals, proposal cancel, background GC loops.
  `${A}/ops/redirects.ts`,
  // A redirect to another domain, AI-proposed and Owner-approved (#1358).
  `${A}/ops/redirects_pending.ts`,
  // The live redirects reach the hosting (#1157), pushed by a release.
  `${A}/ops/redirect_sync.ts`,
  `${A}/redirect-sync-worker.ts`,
  `${SHARED}/redirect-plan.ts`,
  `${SHARED}/redirect-target.ts`,
  // Redirects as draft state (#1550): the pending changes, the release plan,
  // Go live now and the release log. No scenario saves or publishes one.
  `${A}/ops/redirects_release.ts`,
  `${A}/redirects/**`,
  `${SHARED}/redirect-release.ts`,
  `${A}/ops/ai_providers_pending.ts`,
  `${SHARED}/theme-importers/**`,
  `${A}/ops/snapshot_pending.ts`,
  `${A}/ops/cancel_proposal.ts`,
  `${A}/*-gc-worker.ts`,
  // The rebuild of the build's stored check verdicts (#1875 D2): a
  // system-only repair op no chat reaches.
  `${A}/ops/check-verdicts.ts`,
  // The scheduler tick (#1140): a system-only endpoint the chat never
  // reaches; it runs the background work above on its cadences.
  `${A}/scheduler/**`,
  `${A}/ops/scheduled_tasks.ts`,
  // The site's security headers (#1454): an approval-gated Owner setting
  // and the policy every build derives; no scenario changes or reads it.
  `${A}/ops/security_headers.ts`,
  `${SHARED}/site-security-headers.ts`,
  // Owner-only and install-time surfaces.
  // The way to a release through stepping stones (#1993) and the roll
  // configuration history it judges stones by: read by the update jobs
  // and Settings → Updates, never by the AI's tools.
  `${SHARED}/update-path.ts`,
  `${SHARED}/roll-config.ts`,
  `${A}/platform-updates/**`,
  `${A}/ops/platform-update*.ts`,
  `${A}/ops/platform_health.ts`,
  `${A}/email/**`,
  `${A}/ops/email_config*.ts`,
  // Epic #1893 (#1896) — declared mails: the site's frame and templates,
  // the gateways' mail settings and deliveries. No scenario sends a mail.
  `${A}/ops/mail/**`,
  `${SHARED}/mail-html.ts`,
  `${SHARED}/mail-release.ts`,
  `${A}/release-check-worker.ts`,
  `${A}/password.ts`,
  `${A}/csrf.ts`,
  `${A}/healthcheck.ts`,
  // Install-time connection budget, read by provisioning (#1254), with its
  // memory half and the scale-out fit (#1772).
  `${SHARED}/pool-budget*.ts`,
  // The gateway's measured memory, read by provisioning and the gateway's
  // index cache (#1745): no AI path.
  `${SHARED}/gateway-memory.ts`,
  // Database TLS rules every process applies at boot (#1338) and the
  // gateway's staging stub for plugin calls (#1326): no AI path.
  `${SHARED}/database-tls.ts`,
  `${SHARED}/staging-plugin-stub.ts`,
  // The install's role and database names (#1689): read once at boot by
  // every process; an install with its own map runs on a shared server no
  // scenario provisions. The keyword list is part of its validation.
  `${SHARED}/install-names.ts`,
  `${SHARED}/postgres-keywords.ts`,
  `${A}/security/**`,
  `${A}/ops/security/**`,
  `${A}/ops/step-up.ts`,
  `${A}/ops/owner-bootstrap-tokens.ts`,
  // #1476 — the Owner setup token the installer hands the admin: install-time.
  `${SHARED}/owner-setup-token.ts`,
  `${A}/ops/provisioning_outputs.ts`,
  `${A}/ops/auth.ts`,
  `${A}/ops/users.ts`,
  `${A}/ops/user_*.ts`,
  `${A}/ops/roles.ts`,
  `${A}/ops/role_pending.ts`,
  `${A}/ops/domains.ts`,
  `${A}/ops/domain_*.ts`,
  // Data imports (docs/data-imports.md): a deterministic pipeline the AI
  // calls with a file it converted; no real-AI scenario imports yet. The
  // pipeline, release rule and kinds are integration tested against
  // Postgres (data-imports.integration.test.ts).
  `${A}/data-imports/**`,
  `${A}/ops/data_imports.ts`,
  `${A}/ops/data_uploads.ts`,
  `${A}/ops/data-import-ops.ts`,
  `${SHARED}/data-import/**`,
  // External data sources of plugins (#1990): the host's request to another
  // website, the operations on a source and the proposal to apply a held
  // result. No scenario installs a plugin with a source, and a real-AI run
  // must not depend on what another website answers. The runs, the tools
  // and the proposal are integration tested against Postgres with a
  // controlled fetcher (plugin-sources.integration.test.ts).
  `${A}/external-sources/**`,
  // #1461 — an Owner-approved file store, no module or page reasoning.
  `${A}/ops/static_files*.ts`,
  `${A}/ai/tools/static-file-tools.ts`,
  `${A}/ops/gateway.ts`,
  // The admin's refresh pings to the gateways after a publish: sent only on
  // Google Cloud, which no CI scenario runs on.
  `${A}/gateway-refresh.ts`,
  `${A}/ops/gateway-refresh.ts`,
  `${SHARED}/gateway-refresh.ts`,
  // The live record per page and the WebSub / IndexNow sends after Publish
  // live (docs/dev/search-engine-feed.md): written by the human's publish,
  // no AI turn reaches them. The AI only reads the outcome (get_site_seo).
  `${A}/search-feed/**`,
  `${A}/ops/search-notifications.ts`,
  `${A}/ops/search-feed.ts`,
  `${SHARED}/search-feed.ts`,
  // #1706 — the robots.txt rules: the AI only proposes them (an approval
  // card no scenario clicks) and they render into robots.txt alone, which
  // no scenario reads. The validation and rendering are unit and
  // integration tested (docs/dev/robots-rules.md).
  `${SHARED}/robots-rules.ts`,
  `${A}/ops/staging_access.ts`,
  `${A}/ops/owner_settings_*.ts`,
  // #1337 — the Owner's mail caps, an owner-settings proposal like the above.
  `${A}/ops/mail_caps.ts`,
  `${A}/ops/mcp_*.ts`,
  // #1375 — the MCP back-pressure gate answers HTTP before any AI turn runs.
  `${A}/mcp-back-pressure.ts`,
  // #1595 — the incident report of a database stall: system-only, filed
  // from adapter failures; no AI turn calls it.
  `${A}/incident/**`,
  `${A}/ops/diagnostics.ts`,
  `${A}/ops/credential_handoffs.ts`,
  `${SHARED}/static-files.ts`,
  `${SHARED}/cloud-shell-install.ts`,
  `${SHARED}/auto-update.ts`,
  `${SHARED}/platform-updates.ts`,
  `${SHARED}/provisioning-command.ts`,
  `${SHARED}/release-manifest.ts`,
  `${SHARED}/release-list.ts`,
  `${SHARED}/google-oauth.ts`,
  `${SHARED}/auth-forms.ts`,
  `${SHARED}/bug-intake.ts`,
  `${SHARED}/mcp-access.ts`,
  `${SHARED}/redirect-emit-*.ts`,
  // #1328 — HTTP plumbing of the public gateway and the MCP-Auth-Proxy;
  // the admin and the AI never run it.
  `${SHARED}/{body-cap,client-address,json-security-headers}.ts`,
  `${ADMIN}/lib/server/google-iap.ts`,
  `${ADMIN}/lib/server/forgot-password.ts`,
  `${ADMIN}/lib/server/operator-access.ts`,
  `${ADMIN}/lib/server/owner-reset-route*.ts`,
  `${ADMIN}/lib/server/step-up.ts`,
  `${ADMIN}/lib/server/upgrader.ts`,
  `${ADMIN}/lib/server/release-check.ts`,
  `${ADMIN}/lib/server/mcp-*.ts`,
  // Epic #1644 — what runs only for a plugin that builds a search index,
  // runs batch jobs or has settings awaiting approval (site-search): the
  // index and batch jobs, collection clean-up, the embedding catalog. No
  // CI scenario activates such a plugin; their integration tests and the
  // site-search browser test drive them.
  `${A}/collections/{gc,index-job,index-job-kind,index-shards,ops,progress}.ts`,
  `${A}/plugin-batches/{job,job-kind,ops,declared}.ts`,
  `${A}/ops/plugin_config_pending.ts`,
  `${SHARED}/embedding-models.ts`,
  // #1654 — the visitor AI's Owner settings and its key, set through an
  // approval card; no CI scenario turns the visitor AI on. Its gateway and
  // admin integration tests drive them.
  `${A}/ops/visitor_ai.ts`,
  `${A}/visitor-ai/**`,
  `${SHARED}/visitor-ai-origin.ts`,
];

/**
 * The suite's own machinery. A change here runs EVERY scenario (the harness
 * is what every verdict rests on) and is part of every result key. Scenario
 * specs, unit tests, this manifest and the known-bugs ledger are excluded: a
 * spec change re-runs that scenario only, a mapping edit changes no test
 * behaviour, and the ledger only re-labels what the bug gate of whatever
 * runs reports.
 */
export const HARNESS_PATHS: readonly string[] = [
  "apps/admin/e2e-livedit/**",
  "apps/admin/playwright.livedit.config.ts",
  ".github/workflows/e2e-livedit.yml",
  ".github/actions/playwright-chromium/**",
  "scripts/ai-provider-preflight.ts",
  "docker-compose.yml",
];

/** Excluded from `HARNESS_PATHS` (see there). */
export const HARNESS_EXCLUDE: readonly string[] = [
  "apps/admin/e2e-livedit/*.browser.ts",
  "apps/admin/e2e-livedit/scenario-paths.ts",
  "apps/admin/e2e-livedit/lib/known-bugs.ts",
  "**/*.test.ts",
  "**/*.md",
];
