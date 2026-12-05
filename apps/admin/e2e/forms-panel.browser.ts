// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1857) — the forms plugin's panel in the admin, rendered by
 * the generic renderer from the plugin's declaration:
 *   1. a message sent on the live site and a test message sent on the
 *      staging site both reach the inbox (the panel's read collects them
 *      from the two public databases); the staging one reads "Test data",
 *      and the Site filter tells them apart;
 *   2. the team marks a message read (`status`, the team's column);
 *   3. the Owner sets who gets a form's mails in the panel, and stops them.
 *
 * The visitors' messages are written where the gateways write them (each
 * environment's outside twin), so the flow needs no running gateway.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, openActivatedPluginPage, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const FORM = `e2e-panel-${ts}`;
const LIVE_MESSAGE = `A live message ${ts}`;
const TEST_MESSAGE = `A test message ${ts}`;
const PAGE_ID = "00000000-0000-4000-8000-000000001857";

/** The plugin's state before this spec, restored after it. */
let before = "null";

test.beforeAll(() => {
  clearLoginRateBucket();
  // The Owner activates the forms plugin and approves what it asks for.
  before = runBunInline(`
    import formsPlugin from "@caelo-cms/plugin-forms";
    import { releaseManifestDigest } from "@caelo-cms/plugin-host";
    import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
    import { SQL } from "bun";
    const manifest = manifestFromDefinition(formsPlugin);
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const prev = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [row] = await tx\`SELECT status, approved_capabilities, approved_manifest_digest
                            FROM plugins WHERE slug = 'forms'\`;
      await tx\`UPDATE plugins SET status = 'active',
        approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
          (\${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
        approved_manifest_digest = \${releaseManifestDigest(manifest)}
        WHERE slug = 'forms'\`;
      return row ?? null;
    });
    await sql.end();
    process.stdout.write(JSON.stringify(prev));
  `).trim();
});

test.afterAll(() => {
  runBunInline(
    `
    import { SQL } from "bun";
    const prev = JSON.parse(process.env.BEFORE);
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [p] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'forms'\`;
      if (p) {
        await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
        await tx.unsafe(\`DELETE FROM plugin_forms.form_submissions WHERE form_slug = '\${process.env.FORM}'\`);
        await tx.unsafe(\`DELETE FROM plugin_forms.form_notifications WHERE form_slug = '\${process.env.FORM}'\`);
      }
      const caps = JSON.stringify(prev?.approved_capabilities ?? null);
      await tx\`UPDATE plugins SET status = \${prev?.status ?? "awaiting_activation"},
        approved_capabilities = CASE WHEN (\${caps}::text)::jsonb = 'null'::jsonb THEN NULL
          ELSE ARRAY(SELECT jsonb_array_elements_text((\${caps}::text)::jsonb)) END,
        approved_manifest_digest = \${prev?.approved_manifest_digest ?? null}
        WHERE slug = 'forms'\`;
    });
    await admin.end();
    `,
    { BEFORE: before || "null", FORM },
  );
});

/** A visitor's message where the gateway of `environment` writes it. */
function visitorSends(environment: "live" | "staging", message: string): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    const p = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [row] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'forms'\`;
      return row;
    });
    await admin.end();
    if (!p) throw new Error("the forms plugin has no row: the admin discovers it at boot");
    const url = process.env.ENVIRONMENT === "live"
      ? process.env.PUBLIC_ADMIN_DATABASE_URL
      : process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
    const sql = new SQL(url);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
      await tx\`INSERT INTO plugin_forms.form_submissions (form_slug, page_id, data)
               VALUES (\${process.env.FORM}, \${process.env.PAGE_ID}::uuid,
                       (\${JSON.stringify({ message: process.env.MESSAGE })}::text)::jsonb)\`;
    });
    await sql.end();
    `,
    { ENVIRONMENT: environment, FORM, PAGE_ID, MESSAGE: message },
  );
}

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test("the inbox shows live and test messages apart; the team marks one read", async ({ page }) => {
  await login(page);
  // The admin loads the plugin (and its tables) once it sees the activation.
  await openActivatedPluginPage(
    page,
    "/plugins/forms/submissions",
    page.getByRole("heading", { name: "Form submissions" }),
  );

  visitorSends("live", LIVE_MESSAGE);
  visitorSends("staging", TEST_MESSAGE);
  await page.reload();

  const inbox = page.getByTestId("panel-section-inbox");
  const rows = inbox.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE_MESSAGE });
  const staged = rows.filter({ hasText: TEST_MESSAGE });
  await expect(live).toHaveCount(1);
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const site = inbox.getByRole("navigation", { name: "Site" });
  await site.getByRole("link", { name: "Test data" }).click();
  await expect(page).toHaveURL(/inbox\.environment=staging/);
  await expect(rows.filter({ hasText: TEST_MESSAGE })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_MESSAGE })).toHaveCount(0);
  await site.getByRole("link", { name: "Live", exact: true }).click();
  await expect(rows.filter({ hasText: LIVE_MESSAGE })).toHaveCount(1);
  await expect(rows.filter({ hasText: TEST_MESSAGE })).toHaveCount(0);

  await rows.filter({ hasText: LIVE_MESSAGE }).getByRole("button", { name: "Mark read" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Marked as read." })).toBeVisible();
  await inbox
    .getByRole("navigation", { name: "Status" })
    .getByRole("link", { name: "Read" })
    .click();
  await expect(rows.filter({ hasText: LIVE_MESSAGE })).toHaveCount(1);
});

test("the Owner sets who gets a form's mails, and stops them", async ({ page }) => {
  await login(page);
  await page.goto("/plugins/forms/submissions");
  const notify = page.getByTestId("panel-section-notify");
  await notify.getByLabel("Form").fill(FORM);
  await notify.getByLabel("Addresses").fill("team@example.com, sales@example.com");
  await notify.getByRole("button", { name: "Save addresses" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Mails go to these addresses from the next Publish live" }),
  ).toBeVisible();

  const table = page.getByTestId("panel-section-notifications");
  const row = table.getByTestId("panel-row").filter({ hasText: FORM });
  await expect(row).toContainText("team@example.com");
  await expect(row).toContainText("sales@example.com");

  await row.getByRole("button", { name: "Stop mails" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "This form's messages are no longer mailed." }),
  ).toBeVisible();
  await expect(table.getByTestId("panel-row").filter({ hasText: FORM })).toHaveCount(0);
});
