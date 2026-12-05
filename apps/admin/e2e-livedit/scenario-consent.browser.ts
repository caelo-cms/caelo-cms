// SPDX-License-Identifier: MPL-2.0

/**
 * Scenario: consent-manager — "bau mir einen Cookie-Banner" (#454).
 *
 * The operator asks for a cookie banner in their own words and gets a
 * working one that looks like their site. Per CLAUDE.md §1A they never
 * hear the words category, data list, hook or runtime.
 *
 * What this catches that a mock-AI test cannot: whether the AI actually
 * finds and uses the contract. The plugin hands it the attribute names
 * through `consent_status` and a skill, and everything downstream — the
 * dialog working at all, a tag not firing early, a withheld embed
 * hydrating — depends on the AI having wired them into markup it wrote
 * itself. A banner that looks perfect and binds nothing is exactly the
 * failure this suite exists for, because it reads as success.
 *
 * Coverage map:
 *   • #451 — the categories reach the module as a data list; the banner
 *     iterates them instead of hard-coding four blocks.
 *   • #451 — the AI wires the documented hooks (accept-all, reject-all,
 *     per-category checkboxes) rather than inventing its own.
 *   • #449 — the plugin's runtime and stylesheet reach the page.
 *   • §1A — declining is offered as prominently as accepting, without
 *     the operator having to ask for it.
 *   • #1135 / #1129 — the operator names their statistics tool; the AI
 *     registers it from the vendor template, and the banner then offers
 *     exactly the categories something on the site uses: analytics, not
 *     the unused functional and marketing.
 */

import { spawnSync } from "node:child_process";
import { expect, test } from "./fixtures.js";
import {
  activatePluginAsOwner,
  assertNoChatRunnerDiagWarnings,
  assertNoOrphanLocks,
  attachChatSessionTracker,
  awaitStageComplete,
  getStagingUrl,
  loginAsDevOwner,
  publishSeededPage,
  resetLiveditFixtures,
  seedMinimalSite,
  sendChatPromptAndWait,
} from "./helpers.js";

/** A second published page on the same template. */
function seedSecondPage(templateId: string): string {
  const raw = spawnSync(
    "bun",
    [
      "-e",
      `
      import { SQL } from "bun";
      const sql = new SQL(process.env.ADMIN_DATABASE_URL);
      const rows = await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        // The id is baked in by THIS template literal — escaping it
        // would hand the subprocess a variable name it has never heard
        // of, which is what the first version did.
        const pages = await tx.unsafe(\`INSERT INTO pages (slug, title, template_id, status, current_path, page_type_confirmed)
          VALUES ('kontakt', 'Kontakt', '${templateId}'::uuid, 'published', '/kontakt', true)
          RETURNING id::text AS id\`);
        // #730 — builds refuse a published page without a description, and
        // this one is a fixture the AI never authored. It is also empty, so
        // the AI rightly writes none for it; the green this scenario had on
        // Sonnet 5 was the model inventing one.
        await tx.unsafe(\`INSERT INTO pages_seo (page_id, meta_description)
          VALUES ('\${pages[0].id}'::uuid, 'Seeded contact page of the live-edit scenario.')\`);
        return pages;
      });
      console.log(rows[0].id);
      await sql.end();
      `,
    ],
    { env: process.env, encoding: "utf8" },
  );
  if (raw.status !== 0) throw new Error(`seedSecondPage failed: ${raw.stderr || raw.stdout}`);
  return raw.stdout.trim();
}

/** Wipe the plugin's own tables so a rerun starts from the seed. */
function resetConsentState(): void {
  const raw = spawnSync(
    "bun",
    [
      "-e",
      `
      import { SQL } from "bun";
      const sql = new SQL(process.env.ADMIN_DATABASE_URL);
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        const exists = await tx\`SELECT to_regclass('plugin_consent_manager.settings') AS t\`;
        if (!exists[0]?.t) return;
        await tx.unsafe('DELETE FROM plugin_consent_manager.module_guards');
        await tx.unsafe('DELETE FROM plugin_consent_manager.tags');
        await tx.unsafe('DELETE FROM plugin_consent_manager.settings');
        await tx.unsafe('DELETE FROM plugin_consent_manager.categories');
      });
      await sql.end();
      `,
    ],
    { env: process.env, encoding: "utf8" },
  );
  if (raw.status !== 0) throw new Error(`resetConsentState failed: ${raw.stderr || raw.stdout}`);
}

test("bau mir einen Cookie-Banner — categories as data, hooks wired, runtime on the page", async ({
  page,
}) => {
  resetLiveditFixtures();
  const seed = seedMinimalSite();
  resetConsentState();

  // A second page, seeded BEFORE the turn. Without it the difference
  // between "banner on this page" and "banner on the site" is invisible
  // — and an assertion the AI cannot observe the point of is a
  // preference dressed up as a gate.
  const secondPageId = seedSecondPage(seed.templateId);

  const tracker = attachChatSessionTracker(page);
  await loginAsDevOwner(page);
  // Activation is a hard state: without the Owner's click the AI has no
  // consent tools and no consent skills, and would improvise a banner
  // out of plain module JS — which is precisely the thing that must not
  // be responsible for recording consent.
  await activatePluginAsOwner(page, "consent-manager");
  await page.goto("/edit");

  await sendChatPromptAndWait(
    page,
    "Wir brauchen einen Cookie-Banner für die ganze Website, der zum Design passt. Besucher sollen einzeln auswählen können, was sie erlauben. Für Statistiken nutzen wir Google Analytics mit der Mess-ID G-T454TEST.",
    600_000,
  );
  const sessionId = tracker.currentSessionId();
  // Stage: chat writes — the plugin's own rows included — are on the
  // chat's branch until merged (CMS_REQUIREMENTS §14.7). The DB
  // assertions below read live state, and the chat's locks are released
  // here, so assertNoOrphanLocks checks what it is named for.
  publishSeededPage(seed.pageId);
  await awaitStageComplete(page);

  // Render the home page the way a visitor would see it. /edit/preview
  // serves the composed page as raw HTML, without the admin chrome
  // around it.
  const preview = await page.goto(`/edit/preview/${seed.pageId}`);
  expect(preview?.status() ?? 0).toBeLessThan(400);
  const html = (await preview?.text()) ?? "";
  expect(html.length).toBeGreaterThan(0);

  // The dialog exists and the runtime can find it.
  expect(html).toContain("data-consent-banner");

  // The list resolved rather than shipping as a literal placeholder.
  expect(html).not.toContain("{{#consent_categories}}");

  // Every category the visitor can actually decide about is offered
  // individually — that is what the operator asked for, and a banner
  // with one Accept button is not it. `necessary` is deliberately not
  // required here: it cannot be declined, so rendering it as a line of
  // text rather than a checkbox is a legitimate choice. Only what the
  // site uses is a choice (#1129): the analytics tool the operator named,
  // not functional or marketing, which nothing on this site needs.
  expect(html).toContain('data-consent-category="analytics"');
  for (const key of ["functional", "marketing"]) {
    expect(html).not.toContain(`data-consent-category="${key}"`);
  }

  // Declining has to be as easy as accepting; a banner without a reject
  // control is not lawful consent, and the AI must not need to be told.
  expect(html).toContain("data-consent-accept-all");
  expect(html).toContain("data-consent-reject-all");

  // The plugin's runtime reached the page (#449) — inlined in preview,
  // linked on deploy.
  expect(html).toContain("caelo-consent-ask");
  // The endpoint reaches the runtime as build data. The data block's JSON
  // escapes `/` (#1929, so it stays inert wherever it lands), so read the
  // block's value instead of searching the page's text for the path.
  const previewData =
    /<script type="application\/json" data-caelo-plugin-data="consent-manager">([^<]*)<\/script>/.exec(
      html,
    );
  expect(previewData, "consent-manager build data in the preview").not.toBeNull();
  expect(
    (JSON.parse(previewData?.[1] ?? "{}") as { recordEndpoint?: string }).recordEndpoint,
  ).toBe("/api/plugin/consent-manager/record_consent");

  // The property the layout placement exists for: the banner is on
  // EVERY page, including one the AI never looked at. Bound to the page
  // it was asked about, it would be missing from the next page the
  // operator adds — and nobody would notice, because the page they were
  // looking at when they asked is fine.
  const second = await page.goto(`/edit/preview/${secondPageId}`);
  expect(second?.status() ?? 0).toBeLessThan(400);
  expect((await second?.text()) ?? "").toContain("data-consent-banner");

  // #605 — and on the STAGED build, which is what production receives.
  // The preview renders in the admin process; the build runs in the
  // generator subprocess, which before #605 had no plugin host and
  // shipped the raw list markers and no runtime.
  const staged = await page.request.get(`${getStagingUrl().replace(/\/+$/, "")}/`);
  expect(staged.status(), "GET staging /").toBeLessThan(400);
  const stagedHtml = await staged.text();
  expect(stagedHtml).toContain("data-consent-banner");
  expect(stagedHtml).not.toMatch(/\{\{[#^/]\s*consent_categories/);
  expect(stagedHtml).toContain('data-consent-category="analytics"');
  expect(stagedHtml).toMatch(/src="\/_caelo\/plugin\/consent-manager\/[^"]+\.js"/);

  // The named tool was registered from its template, not pasted into a
  // module: the runtime holds it until analytics is granted (#1135). Since
  // #1729 the runtime is the same reviewed file on every build and the
  // site's tags reach it as build data, a JSON block in each page, so the
  // tag must sit in that block under analytics and nowhere else in the page.
  const runtimeSrc = /src="(\/_caelo\/plugin\/consent-manager\/[^"]+\.js)"/.exec(stagedHtml)?.[1];
  const runtime = await page.request.get(`${getStagingUrl().replace(/\/+$/, "")}${runtimeSrc}`);
  expect(runtime.status(), "GET staged consent runtime").toBeLessThan(400);
  const dataBlock =
    /<script type="application\/json" data-caelo-plugin-data="consent-manager">([^<]*)<\/script>/.exec(
      stagedHtml,
    );
  expect(dataBlock, "consent-manager build data in the staged page").not.toBeNull();
  const buildData = JSON.parse(dataBlock?.[1] ?? "{}") as {
    tags?: Array<{ category?: string; src?: string | null }>;
  };
  expect(buildData.tags ?? []).toContainEqual(
    expect.objectContaining({
      category: "analytics",
      src: expect.stringContaining("gtag/js?id=G-T454TEST"),
    }),
  );
  expect(stagedHtml.replace(dataBlock?.[0] ?? "", "")).not.toContain("G-T454TEST");

  assertNoOrphanLocks(sessionId ?? "");
  assertNoChatRunnerDiagWarnings();
});
