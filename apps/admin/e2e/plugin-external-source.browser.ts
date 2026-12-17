// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — a plugin's external data source from the Owner's side. Pins:
 *   - the Owner approves a package that declares a source by granting
 *     `external_data` for it, like any other capability;
 *   - Settings → Plugins then shows the source under "Data from other
 *     websites": what it is, the address Caelo reads, and how its entries
 *     reach the live site;
 *   - Pause stops its scheduled fetches and Resume brings them back, after
 *     a reload too.
 *
 * Nothing here depends on a fetch: the run itself is covered against a
 * database with a controlled fetcher (plugin-sources.integration.test.ts),
 * and a browser test must not depend on what another website answers.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket } from "./helpers.js";

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/edit/, { timeout: 15_000 });
}

test.beforeAll(clearLoginRateBucket);

test("the Owner approves a plugin with an external source, sees it in Settings → Plugins and pauses it", async ({
  page,
}) => {
  const slug = `e2e-source-${Date.now()}`;
  const address = "https://example.org/caelo-e2e/updates.json";
  const manifest = {
    slug,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: {
      updates: {
        description: "One row per update.",
        columns: { entry_id: "string", title: "text" },
        direction: { adminOnly: { draft: false } },
        indexes: [["entry_id"]],
      },
    },
    operations: ["read_updates"],
    requestedCapabilities: ["external_data"],
    capabilityReasons: { external_data: "Show the updates of our public feed" },
    externalSources: [
      {
        name: "updates",
        description: "Updates of our public feed.",
        url: address,
        schedule: "17 * * * *",
        maxBytes: 100_000,
        operation: "read_updates",
        fills: "updates",
        key: "entry_id",
        mode: "mirror",
        maxRows: 100,
      },
    ],
  };
  const source = `export default {slug:"${slug}",version:"1.0.0",tier:2,operations:{read_updates:async ctx=>({rows:JSON.parse(await ctx.source.text()).entries})}};`;

  await login(page);
  await page.goto("/settings/plugins/installations");
  await page.getByLabel("Plugin package (.json, .json.gz or .json.br)").setInputFiles({
    name: "updates.caelo-plugin.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ manifest, source })),
  });
  await page.getByRole("button", { name: "Submit package for review" }).click();
  const review = page.getByTestId(`installation-${slug}`);
  await expect(review).toContainText("Version 1.0.0 waiting for your review");
  // What the Owner approves: the address, how often, and what happens to the table.
  const sources = review.getByTestId(`installation-sources-${slug}`);
  await expect(sources).toContainText(address);
  await expect(sources).toContainText('on the schedule "17 * * * *"');
  await expect(sources).toContainText("entries the document drops are removed");
  await review.getByRole("checkbox", { name: /external_data/ }).check();
  await review.getByRole("button", { name: "Approve selected access and activate" }).click();
  await expect(page.getByRole("status")).toContainText("Approved package is running.");

  await page.goto("/settings/plugins");
  const card = page.getByTestId("plugin-sources");
  await expect(card).toContainText("Data from other websites");
  const row = page.getByTestId(`plugin-source-${slug}-updates`);
  await expect(row).toContainText("Updates of our public feed.");
  await expect(row).toContainText(address);
  await expect(row).toContainText("New entries appear on the live site within minutes.");

  await row.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("main")).toContainText('"updates" is paused.');
  await expect(row).toContainText("Paused: nothing is fetched until you resume it.");
  await page.reload();
  await expect(row).toContainText("Paused: nothing is fetched until you resume it.");

  await row.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(page.getByRole("main")).toContainText('"updates" fetches on its schedule again.');
  await expect(row).not.toContainText("Paused: nothing is fetched");
});
