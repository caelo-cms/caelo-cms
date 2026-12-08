// SPDX-License-Identifier: MPL-2.0

import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

/**
 * End-to-end smoke test for the admin shell. Runs against `vite preview`
 * (production build) so the flow exercises the same Bun adapter that ships.
 * One browser (chromium) is enough for the smoke surface; expand in P3+.
 */
const port = process.env.CAELO_E2E_PORT ?? "4173";
const origin = `http://localhost:${port}`;

/** Specs that write a staging build and read the latest one (the `staging-runs` project). */
const STAGING_RUN_SPECS = [
  "**/international-site.browser.ts",
  "**/live-edit-draft-and-publish-review.browser.ts",
  "**/live-edit-stage-again.browser.ts",
  "**/quality-fix-offer.browser.ts",
  "**/quality-page-checks.browser.ts",
];

/**
 * Specs that turn on the install's mail transport for a plugin that needs
 * one (the `mail-transport` project). Next to `main` they took it away from
 * the specs that assert an install without email (password reset, the
 * automatic-updates line), so they run after the others, one at a time.
 */
const MAIL_TRANSPORT_SPECS = [
  "**/auth-accounts-panel.browser.ts",
  "**/newsletter-subscribers-panel.browser.ts",
];

/** Specs that assert which plugin workflow chips a new chat shows (the `workflow-chips` project). */
const WORKFLOW_CHIP_SPECS = [
  "**/live-edit-workflow-chips.browser.ts",
  "**/plugin-author-preview.browser.ts",
];

export default defineConfig({
  testDir: "./e2e",
  // Custom glob — file ends with `.browser.ts` so Bun's default test runner
  // (which matches `*.test.ts` / `*.spec.ts`) doesn't pick these up during
  // `bun test` in the unit/integration job.
  testMatch: "**/*.browser.ts",
  // globalSetup seeds the dev owner and clears the login rate-limit bucket
  // once before any spec runs. Specs no longer need their own beforeAll hooks
  // for either prerequisite.
  globalSetup: "./e2e/global-setup.ts",
  timeout: 30_000,
  // P5.2 #1 — chat fixtures live in process memory now (registered via
  // POST /__test/providers, matched by `x-caelo-test-provider` header),
  // so specs no longer share filesystem state and parallel workers are
  // safe again.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"]],
  projects: [
    {
      name: "main",
      testIgnore: [
        ...STAGING_RUN_SPECS,
        "**/no-ai-key.browser.ts",
        "**/site-search-visitor.browser.ts",
        "**/site-assistant-visitor.browser.ts",
        "**/forms-visitor.browser.ts",
        "**/comments-ratings-visitor.browser.ts",
        "**/consent-visitor-cookie.browser.ts",
        ...MAIL_TRANSPORT_SPECS,
        ...WORKFLOW_CHIP_SPECS,
      ],
    },
    // #1729 — these specs each write a staging build (a `deploy_runs` row)
    // and read the gate or the menu of the latest one. Run side by side,
    // one spec's build replaced another's mid-test (#1240's link notice
    // read as "missing"), so they run after `main`, one file at a time.
    {
      name: "staging-runs",
      testMatch: STAGING_RUN_SPECS,
      dependencies: ["main"],
      workers: 1,
    },
    // Epic #1644 — both visitor sites activate the site search, publish its
    // index (published_collections, the plugin's row) and the plugin
    // registry their gateway attaches from. A spec that republishes the
    // registry (the consent site) detached the site search mid-test, so
    // they run after `main`, one after the other, and the consent site after
    // them.
    {
      name: "site-search-visitor",
      testMatch: "**/site-search-visitor.browser.ts",
      // After the staging specs too: international-site's activation
      // republishes the plugin registry, like the consent site does.
      dependencies: ["staging-runs"],
    },
    {
      name: "site-assistant-visitor",
      testMatch: "**/site-assistant-visitor.browser.ts",
      dependencies: ["site-search-visitor"],
    },
    // #1829 — the forms site releases the plugin registry its gateway
    // attaches from, like the visitor sites above: after them, alone.
    {
      name: "forms-visitor",
      testMatch: "**/forms-visitor.browser.ts",
      dependencies: ["site-assistant-visitor"],
    },
    // Epic #1893 — the comments and ratings site releases the plugin
    // registry too: after the forms site, alone.
    {
      name: "comments-ratings-visitor",
      testMatch: "**/comments-ratings-visitor.browser.ts",
      dependencies: ["forms-visitor"],
    },
    // A new chat offers the workflow chips of the plugins activated most
    // recently, three at most. A spec that asserts a chip of the plugin it
    // just activated lost it whenever a parallel spec activated a plugin
    // with more skills in between, and the long-active case backdates every
    // plugin skill: these run alone, after every spec that activates one.
    // #1812 — the consent site's fixture builds the whole site (a build is
    // never partial), the pages other specs leave included; next to `main`
    // it would build their pages mid-change. After the others, it builds a
    // database nothing else writes. Like the forms and the comments sites
    // above.
    {
      name: "consent-visitor",
      testMatch: "**/consent-visitor-cookie.browser.ts",
      dependencies: ["comments-ratings-visitor"],
    },
    {
      name: "mail-transport",
      testMatch: MAIL_TRANSPORT_SPECS,
      dependencies: ["consent-visitor"],
      workers: 1,
    },
    {
      name: "workflow-chips",
      testMatch: WORKFLOW_CHIP_SPECS,
      // After the mail-transport specs too: they activate plugins.
      dependencies: ["mail-transport"],
      workers: 1,
    },
    // #1460 — takes the AI providers away from the whole install, so it
    // runs alone, after everything else.
    {
      name: "no-ai-key",
      testMatch: "**/no-ai-key.browser.ts",
      dependencies: ["workflow-chips"],
      fullyParallel: false,
    },
  ],
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
  },
  webServer: {
    // `vite preview` runs under Node, which doesn't expose the `bun` built-in
    // we import from in `#lib/server/query.ts`. Instead build once, then start
    // the adapter-node output directly under Bun.
    //
    // ORIGIN is load-bearing at BUILD time: SvelteKit 3 bakes it into
    // `paths.origin` (vite.config.ts). Without it the server assumes https,
    // and the CSRF Origin check 403s every form POST (login, setup, role
    // creation) against this http loopback server. `env` below covers the
    // build step of `command` as well as the server.
    // #400 — the disk loader needs every release-signed plugin's dist/
    // at boot; CI checkouts have none (locally they exist as tsc side
    // effects, which is how this went unnoticed until the first plugin
    // E2E). Build them before the admin build.
    // #1656 — the admin itself builds in production mode, as the release
    // image does: with NODE_ENV=development Vite compiles the browser code
    // under the `development` condition, where SvelteKit's version checks
    // (`updated`) are off, so the suite ran a client no install runs. The
    // server keeps reading NODE_ENV at run time (`env` below).
    command: `bun run plugins:build && NODE_ENV=production bun run build && PORT=${port} ORIGIN=${origin} bun run build/index.js`,
    url: origin,
    reuseExistingServer: !process.env.CI,
    // Cold builds on first run can take longer than 120s when node_modules has
    // just been installed. Bump to 240s — local subsequent runs reuse.
    timeout: 240_000,
    env: {
      ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL ?? "",
      PUBLIC_ADMIN_DATABASE_URL: process.env.PUBLIC_ADMIN_DATABASE_URL ?? "",
      PUBLIC_DATABASE_URL: process.env.PUBLIC_DATABASE_URL ?? "",
      // #1329 — the admin refuses to start without the staging database.
      PUBLIC_STAGING_ADMIN_DATABASE_URL: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "",
      ORIGIN: origin,
      // #551 — the admin seeds site_defaults.site_base_url from this on a
      // fresh database (provisioning sets it on real installs); specs that
      // render canonicals or hreflang need it configured.
      CAELO_SITE_URL: "http://localhost:8082",
      // NODE_ENV must be unset / non-production for the test-provider
      // registry (`/__test/providers`) to accept registrations. The
      // production build runtime sets NODE_ENV=production by default
      // when invoked through `bun run build/index.js`; we override here
      // so Playwright specs can register fixtures.
      NODE_ENV: "development",
      BODY_SIZE_LIMIT: "8M",
      // image-generation.browser.ts — the fake image provider stands in for
      // the real image API (no key, no cost). Test-only, same non-production
      // gate as the AI test-registry above.
      CAELO_FAKE_IMAGE_PROVIDER: "1",
      // #696 — settings-updates.browser.ts seeds the release check's
      // result; the live GitHub poll would race (and overwrite) it.
      CAELO_RELEASE_CHECK: "off",
      // ...and its "Check now" asks a stand-in instead of GitHub
      // (lib/server/release-check.ts). Test-only, ignored when
      // NODE_ENV=production.
      CAELO_E2E_FAKE_RELEASE_CHECK: "1",
      // #696 Phase 5 — the auto-update scheduler would read the live
      // release registry and write update emails into the suite's database;
      // settings-updates.browser.ts drives the policy page itself.
      CAELO_UPDATE_SCHEDULER: "off",
      // docs/dev/search-engine-feed.md — a suite's Publish live must not
      // ping the public WebSub hub or IndexNow.
      CAELO_SEARCH_NOTIFY: "off",
      // #696 — Settings → Updates shows the upgrade command for Google
      // Cloud installs only; the suite runs without a cloud provider.
      // Test-only, ignored when NODE_ENV=production (lib/upgrade-path.ts).
      CAELO_E2E_UPDATES_PROVIDER: "gcp",
      // #696 Phase 2 — "Install update" without a cloud: starting the
      // upgrader job starts nothing (lib/server/upgrader.ts).
      // Test-only, ignored when NODE_ENV=production.
      CAELO_E2E_FAKE_UPGRADER: "1",
      // Epic #901 — settings-bugs-forwarding.browser.ts turns bug forwarding
      // on; the worker must never reach the real Caelo intake from CI. A
      // closed loopback port keeps every send a recorded, retried failure.
      CAELO_BUG_INTAKE_URL: "http://127.0.0.1:9",
      // #806 / #914 — Settings → Google sign-in and Settings → MCP → Remote
      // see a Google Cloud install's env without a cloud; their Google calls fail loudly
      // (lib/server/google-iap.ts). Test-only, ignored when
      // NODE_ENV=production.
      CAELO_E2E_GOOGLE_IAP: "1",
      // Epic #1893 part C — Settings → Email stores the gateways' mail keys
      // in these files, as on a self-hosted install
      // (settings-email-gateway-mail.browser.ts reads them back).
      CAELO_GATEWAY_MAIL_KEY_FILE: join(tmpdir(), "caelo-e2e-gateway-mail-live.json"),
      CAELO_GATEWAY_MAIL_STAGING_KEY_FILE: join(tmpdir(), "caelo-e2e-gateway-mail-staging.json"),
    },
  },
});
