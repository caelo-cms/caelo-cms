// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the ratings plugin's panel in the admin, rendered by the
 * generic renderer from the plugin's declaration:
 *   1. a vote on the live site and a test vote on the staging site both
 *      show under "Newest votes" (the panel's read collects them from the
 *      two public databases); the staging one reads "Test data";
 *   2. "Refresh now" recounts: the page's rating counts the live vote
 *      only.
 *
 * Ratings requires the consent-manager plugin, so the spec activates both.
 * The votes are written where the gateways write them (each environment's
 * outside twin), so the flow needs no running gateway.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, openActivatedPluginPage, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

// A page id of its own, so the page's rating holds this spec's votes only.
const PAGE_ID = crypto.randomUUID();

/** The plugins' state before this spec, restored after it. */
let before = "[]";

test.beforeAll(() => {
  clearLoginRateBucket();
  before = runBunInline(`
    import consentPlugin from "@caelo-cms/plugin-consent-manager";
    import ratingsPlugin from "@caelo-cms/plugin-ratings";
    import { releaseManifestDigest } from "@caelo-cms/plugin-host";
    import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const prev = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const rows = await tx\`SELECT slug, status, approved_capabilities, approved_manifest_digest
                            FROM plugins WHERE slug IN ('consent-manager', 'ratings')\`;
      for (const plugin of [consentPlugin, ratingsPlugin]) {
        const manifest = manifestFromDefinition(plugin);
        await tx\`UPDATE plugins SET status = 'active',
          approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
            (\${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
          approved_manifest_digest = \${releaseManifestDigest(manifest)}
          WHERE slug = \${plugin.slug}\`;
      }
      return rows;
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
      const [p] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'ratings'\`;
      if (p) {
        await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
        await tx\`DELETE FROM plugin_ratings.ratings WHERE page_id = \${process.env.PAGE_ID}::uuid\`;
        await tx\`DELETE FROM plugin_ratings.rating_aggregates WHERE page_id = \${process.env.PAGE_ID}::uuid\`;
      }
      for (const slug of ["consent-manager", "ratings"]) {
        const row = prev.find((r) => r.slug === slug);
        const caps = JSON.stringify(row?.approved_capabilities ?? null);
        await tx\`UPDATE plugins SET status = \${row?.status ?? "awaiting_activation"},
          approved_capabilities = CASE WHEN (\${caps}::text)::jsonb = 'null'::jsonb THEN NULL
            ELSE ARRAY(SELECT jsonb_array_elements_text((\${caps}::text)::jsonb)) END,
          approved_manifest_digest = \${row?.approved_manifest_digest ?? null}
          WHERE slug = \${slug}\`;
      }
    });
    await admin.end();
    `,
    { BEFORE: before || "[]", PAGE_ID },
  );
});

/** A visitor's vote where the gateway of `environment` writes it. */
function visitorVotes(environment: "live" | "staging", score: number): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    const p = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [row] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'ratings'\`;
      return row;
    });
    await admin.end();
    if (!p) throw new Error("the ratings plugin has no row: the admin discovers it at boot");
    const url = process.env.ENVIRONMENT === "live"
      ? process.env.PUBLIC_ADMIN_DATABASE_URL
      : process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
    const sql = new SQL(url);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
      await tx\`INSERT INTO plugin_ratings.ratings (page_id, visitor_id, score)
               VALUES (\${process.env.PAGE_ID}::uuid, NULL, \${Number(process.env.SCORE)})\`;
    });
    await sql.end();
    `,
    { ENVIRONMENT: environment, PAGE_ID, SCORE: String(score) },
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

test("test votes are marked and never counted; Refresh now recounts the live ones", async ({
  page,
}) => {
  await login(page);
  // The admin loads the plugin (and its tables) once it sees the activation.
  await openActivatedPluginPage(
    page,
    "/plugins/ratings/ratings",
    page.getByRole("heading", { name: "Ratings", exact: true }),
  );

  visitorVotes("live", 4);
  visitorVotes("staging", 1);
  await page.reload();

  const votes = page.getByTestId("panel-section-votes");
  const rows = votes.getByTestId("panel-row");
  await expect(rows.getByTestId("panel-row-test-data")).toHaveCount(1);
  const site = votes.getByRole("navigation", { name: "Site" });
  await site.getByRole("link", { name: "Test data" }).click();
  await expect(page).toHaveURL(/votes\.environment=staging/);
  await expect(rows.getByTestId("panel-row-test-data").first()).toHaveText("Test data");

  const ratings = page.getByTestId("panel-section-aggregates");
  await ratings.getByRole("button", { name: "Refresh now" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Recounted the ratings" })).toBeVisible();
  // The live vote counts (4.00 from one vote); the staging vote does not.
  // A page value shows as its editor link, not as the id.
  const row = ratings
    .getByTestId("panel-row")
    .filter({ has: page.locator(`a[href="/edit?page=${PAGE_ID}"]`) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("4.00");
});
