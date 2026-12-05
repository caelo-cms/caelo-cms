// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the consent panel's log (consent-manager, manifest format
 * 2). A decision made on the staging site is collected with the live ones
 * and shown as test data; the Live/Test filter tells them apart, and the
 * CSV export names the site of every record.
 *
 * The decisions are written the way each site's gateway stores them: into
 * the public database, as that site's visitor role. Opening the panel
 * collects them into the admin.
 */

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, openActivatedPluginPage, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const LIVE_ID = crypto.randomUUID();
const STAGING_ID = crypto.randomUUID();
const PANEL_URL = "/plugins/consent-manager/consent";

/** Turns consent-manager on (as consent-site.ts does) and records one decision per site. */
const SEED = `
  import consentPlugin from "@caelo-cms/plugin-consent-manager";
  import { bootstrap } from "@caelo-cms/plugin-host";
  import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
  import { registerAdminOps, stagingPublicAdapter } from "@caelo-cms/admin-core";
  import { SQL } from "bun";
  const env = process.env;
  for (const k of ["ADMIN_DATABASE_URL", "PUBLIC_ADMIN_DATABASE_URL", "PUBLIC_DATABASE_URL",
                   "PUBLIC_STAGING_ADMIN_DATABASE_URL", "PUBLIC_STAGING_DATABASE_URL"])
    if (!env[k]) throw new Error(k + " is required");
  const admin = new SQL(env.ADMIN_DATABASE_URL);
  const before = await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    const rows = await tx\`SELECT status, approved_capabilities FROM plugins WHERE slug = 'consent-manager'\`;
    await tx\`UPDATE plugins SET status = 'active', approved_capabilities = ARRAY(
      SELECT jsonb_array_elements_text(manifest_json -> 'requestedCapabilities'))
      WHERE slug = 'consent-manager'\`;
    return rows[0] ?? null;
  });
  const adapter = new DatabaseAdapter({ adminDatabaseUrl: env.ADMIN_DATABASE_URL, publicDatabaseUrl: env.PUBLIC_ADMIN_DATABASE_URL });
  const staging = stagingPublicAdapter(env.PUBLIC_STAGING_ADMIN_DATABASE_URL);
  const registry = new OperationRegistry(); registerAdminOps(registry);
  const report = await bootstrap({ infra: { adapter, registry, stagingAdapter: staging }, pluginsRoot: "/dev/null/unused",
    systemActorId: "00000000-0000-0000-0000-00000000ffff", testPlugins: [{ definition: consentPlugin }] });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  const pluginId = await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    const [row] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'\`;
    return row.id;
  });
  for (const [url, consentId, granted] of [
    [env.PUBLIC_DATABASE_URL, env.LIVE_ID, ["necessary", "analytics"]],
    [env.PUBLIC_STAGING_DATABASE_URL, env.STAGING_ID, ["necessary", "marketing"]],
  ]) {
    const site = new SQL(url);
    await site.begin(async (tx) => {
      await tx\`SELECT set_config('caelo.plugin_id', \${pluginId}, true)\`;
      await tx\`INSERT INTO plugin_consent_manager.consent_log (consent_id, granted, policy_version)
               VALUES (\${consentId}::uuid, \${granted}::text[], 1)\`;
    });
    await site.end();
  }
  await admin.end(); await adapter.close(); await staging.close();
  console.log(JSON.stringify(before));
`;

let previous: { status: string; approved_capabilities: string[] | null } | null = null;

test.beforeAll(() => {
  clearLoginRateBucket();
  const out = runBunInline(SEED, { LIVE_ID, STAGING_ID }).trim().split("\n").at(-1) ?? "null";
  previous = JSON.parse(out);
});

test.afterAll(() => {
  // Back to how the stack had it, so later specs see no consent banner rules.
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    const prev = JSON.parse(process.env.PREVIOUS);
    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const approved = JSON.stringify(prev?.approved_capabilities ?? null);
      await tx\`UPDATE plugins SET status = \${prev?.status ?? "awaiting_activation"},
        approved_capabilities = CASE WHEN (\${approved}::text)::jsonb = 'null'::jsonb THEN NULL
          ELSE ARRAY(SELECT jsonb_array_elements_text((\${approved}::text)::jsonb)) END
        WHERE slug = 'consent-manager'\`;
    });
    await admin.end();
    `,
    { PREVIOUS: JSON.stringify(previous) },
  );
});

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test("a staging decision is test data in the consent log, the filter and the export", async ({
  page,
}) => {
  await login(page);
  // The admin loads the plugin once it sees the activation.
  await openActivatedPluginPage(
    page,
    PANEL_URL,
    page.getByRole("heading", { name: "Consent", exact: true }),
  );

  const log = page.getByTestId("panel-section-log");
  const rows = log.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE_ID });
  const staged = rows.filter({ hasText: STAGING_ID });
  await expect(live).toHaveCount(1);
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const filter = log.getByRole("navigation", { name: "Site" });
  await filter.getByRole("link", { name: "Test data" }).click();
  await expect(page).toHaveURL(/log\.environment=staging/);
  await expect(rows.filter({ hasText: STAGING_ID })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_ID })).toHaveCount(0);

  await filter.getByRole("link", { name: "Live", exact: true }).click();
  await expect(page).toHaveURL(/log\.environment=live/);
  await expect(rows.filter({ hasText: LIVE_ID })).toHaveCount(1);
  await expect(rows.filter({ hasText: STAGING_ID })).toHaveCount(0);

  // The export carries the filter, and says which site each record comes from.
  const csvOf = async (): Promise<string[]> => {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      log.getByRole("link", { name: "Download CSV" }).click(),
    ]);
    return readFileSync((await download.path()) as string, "utf8").split("\n");
  };
  const liveCsv = await csvOf();
  expect(liveCsv[0]).toBe("recorded_at,environment,consent_id,policy_version,granted");
  expect(liveCsv.find((l) => l.includes(LIVE_ID))).toContain('"live"');
  expect(liveCsv.some((l) => l.includes(STAGING_ID))).toBe(false);

  await filter.getByRole("link", { name: "Live and test" }).click();
  // The export link carries the filter of the page it is on: wait for both rows.
  await expect(rows.filter({ hasText: STAGING_ID })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_ID })).toHaveCount(1);
  const allCsv = await csvOf();
  expect(allCsv.find((l) => l.includes(STAGING_ID))).toContain('"staging"');
});
