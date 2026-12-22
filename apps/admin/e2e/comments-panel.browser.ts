// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the comments plugin's moderation panel in the admin,
 * rendered by the generic renderer from the plugin's declaration:
 *   1. a comment sent on the live site and a test comment sent on the
 *      staging site both reach the queue (the panel's read collects them
 *      from the two public databases); the staging one reads "Test data",
 *      and the Site filter tells them apart;
 *   2. the team approves the live comment and it leaves the queue.
 *
 * The visitors' comments are written where the gateways write them (each
 * environment's outside twin), so the flow needs no running gateway.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, openActivatedPluginPage, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const LIVE_COMMENT = `A live comment ${ts}`;
const TEST_COMMENT = `A test comment ${ts}`;
const PAGE_ID = "00000000-0000-4000-8000-000000001893";

/** The plugin's state before this spec, restored after it. */
let before = "null";

test.beforeAll(() => {
  clearLoginRateBucket();
  // The Owner activates the comments plugin and approves what it asks for.
  before = runBunInline(`
    import commentsPlugin from "@caelo-cms/plugin-comments";
    import { releaseManifestDigest } from "@caelo-cms/plugin-host";
    import { manifestFromDefinition } from "@caelo-cms/plugin-sdk";
    import { SQL } from "bun";
    const manifest = manifestFromDefinition(commentsPlugin);
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const prev = await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [row] = await tx\`SELECT status, approved_capabilities, approved_manifest_digest
                            FROM plugins WHERE slug = 'comments'\`;
      await tx\`UPDATE plugins SET status = 'active',
        approved_capabilities = ARRAY(SELECT jsonb_array_elements_text(
          (\${JSON.stringify(manifest.requestedCapabilities ?? [])}::text)::jsonb)),
        approved_manifest_digest = \${releaseManifestDigest(manifest)}
        WHERE slug = 'comments'\`;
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
      const [p] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'comments'\`;
      if (p) {
        await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
        await tx\`DELETE FROM plugin_comments.comments WHERE content LIKE \${"%" + process.env.TS}\`;
      }
      const caps = JSON.stringify(prev?.approved_capabilities ?? null);
      await tx\`UPDATE plugins SET status = \${prev?.status ?? "awaiting_activation"},
        approved_capabilities = CASE WHEN (\${caps}::text)::jsonb = 'null'::jsonb THEN NULL
          ELSE ARRAY(SELECT jsonb_array_elements_text((\${caps}::text)::jsonb)) END,
        approved_manifest_digest = \${prev?.approved_manifest_digest ?? null}
        WHERE slug = 'comments'\`;
    });
    await admin.end();
    `,
    { BEFORE: before || "null", TS: String(ts) },
  );
});

/** A visitor's comment where the gateway of `environment` writes it. */
function visitorComments(environment: "live" | "staging", content: string): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    const p = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [row] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'comments'\`;
      return row;
    });
    await admin.end();
    if (!p) throw new Error("the comments plugin has no row: the admin discovers it at boot");
    const url = process.env.ENVIRONMENT === "live"
      ? process.env.PUBLIC_ADMIN_DATABASE_URL
      : process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
    const sql = new SQL(url);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx\`SELECT set_config('caelo.plugin_id', \${p.id}, true)\`;
      await tx\`INSERT INTO plugin_comments.comments (page_id, author_name, content)
               VALUES (\${process.env.PAGE_ID}::uuid, 'Ada', \${process.env.CONTENT})\`;
    });
    await sql.end();
    `,
    { ENVIRONMENT: environment, PAGE_ID, CONTENT: content },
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

test("the queue shows live and test comments apart; the team approves one", async ({ page }) => {
  await login(page);
  // The admin loads the plugin (and its tables) once it sees the activation.
  await openActivatedPluginPage(
    page,
    "/plugins/comments/moderation",
    page.getByRole("heading", { name: "Comments" }),
  );

  visitorComments("live", LIVE_COMMENT);
  visitorComments("staging", TEST_COMMENT);
  await page.reload();

  const queue = page.getByTestId("panel-section-pending");
  const rows = queue.getByTestId("panel-row");
  const live = rows.filter({ hasText: LIVE_COMMENT });
  const staged = rows.filter({ hasText: TEST_COMMENT });
  await expect(live).toHaveCount(1);
  await expect(staged).toHaveCount(1);
  await expect(live.getByTestId("panel-row-test-data")).toHaveCount(0);
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");

  const site = queue.getByRole("navigation", { name: "Site" });
  await site.getByRole("link", { name: "Test data" }).click();
  await expect(page).toHaveURL(/pending\.environment=staging/);
  await expect(rows.filter({ hasText: TEST_COMMENT })).toHaveCount(1);
  await expect(rows.filter({ hasText: LIVE_COMMENT })).toHaveCount(0);
  await site.getByRole("link", { name: "Live", exact: true }).click();
  await expect(rows.filter({ hasText: LIVE_COMMENT })).toHaveCount(1);

  await rows.filter({ hasText: LIVE_COMMENT }).getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Approved." })).toBeVisible();
  await expect(rows.filter({ hasText: LIVE_COMMENT })).toHaveCount(0);
});
