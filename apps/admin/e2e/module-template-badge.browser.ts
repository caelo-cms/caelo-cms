// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the module library shows where a module was copied
 * from: a module made from a plugin's module template carries a "From
 * <plugin>" badge; a module the site wrote itself carries none.
 *
 * The copy is seeded as `modules.insert_from_plugin_template` leaves it (the
 * `source_*` columns, migration 1051), for a plugin that is no longer
 * installed: no plugin row is added, so the admin under test loads nothing
 * new. No "Update offered" badge shows: that one needs the running
 * plugin's template, which module-templates.integration.test.ts covers.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const COPY = `e2e-copy-${ts}`;
const OWN = `e2e-own-${ts}`;

/** Run SQL as the system actor in a Bun subprocess; returns stdout. */
function seed(body: string): string {
  return runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    const asSystem = (fn) => sql.begin(async (tx) => { await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'"); return fn(tx); });
    const E = process.env;
    ${body}
    await sql.end();
    `,
    { COPY, OWN },
  );
}

test.beforeAll(() => {
  seed(`
    await asSystem(async (tx) => {
      await tx\`INSERT INTO modules (slug, display_name, description, kind, type, html, css, js, fields,
                                    source_plugin_id, source_template, source_version, source_digest)
        VALUES (\${E.COPY}, \${E.COPY}, 'A copied comment list.', 'content', 'comment-list', '<section>Comments</section>', '', '', '[]'::jsonb,
                \${crypto.randomUUID()}::uuid, 'comment-list', '1.0.0', \${"a".repeat(64)})\`;
      await tx\`INSERT INTO modules (slug, display_name, description, kind, type, html, css, js, fields)
        VALUES (\${E.OWN}, \${E.OWN}, 'The site wrote this one.', 'content', 'note', '<p>Own</p>', '', '', '[]'::jsonb)\`;
    });
  `);
});

test.afterAll(() => {
  seed(`
    await asSystem(async (tx) => {
      await tx\`DELETE FROM modules WHERE slug IN (\${E.COPY}, \${E.OWN})\`;
    });
  `);
});

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test("a module copied from a plugin template shows where it came from", async ({ page }) => {
  await login(page);
  await page.goto("/content/modules");
  const copyRow = page.getByRole("row").filter({ hasText: COPY });
  await expect(copyRow.getByText("From an uninstalled plugin")).toBeVisible();
  await expect(copyRow.getByTestId("module-update-offered")).toHaveCount(0);
  const ownRow = page.getByRole("row").filter({ hasText: OWN });
  await expect(ownRow).toBeVisible();
  await expect(ownRow.getByText(/^From /)).toHaveCount(0);
});
