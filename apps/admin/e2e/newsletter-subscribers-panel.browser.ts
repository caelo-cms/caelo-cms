// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the newsletter's "Subscribers" panel (manifest format 2).
 * Sign-ups wait in the public databases until the admin collects them;
 * the panel collects when it opens, so:
 *   1. a confirmed live subscriber, an unconfirmed one and a staging
 *      sign-up show, the staging one marked "Test data";
 *   2. Unsubscribe marks a subscriber unsubscribed;
 *   3. Delete removes one (after the confirmation).
 *
 * Subscribers are seeded straight into the outside tables, as the double
 * opt-in leaves them: the address, its hash, the confirmation time.
 */

import { expect, type Page, test } from "@playwright/test";
import { acceptConfirm, clearLoginRateBucket, runBunInline } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const ts = Date.now();
const CONFIRMED = `confirmed-${ts}@example.com`;
const PENDING = `pending-${ts}@example.com`;
const TEST = `test-${ts}@example.com`;

/** Runs `body` (a script using `tx` and `url`) on each listed database as the system, scoped to the newsletter. */
function onPlugin(databases: string, body: string, env: Record<string, string> = {}): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const admin = new SQL(process.env.ADMIN_DATABASE_URL);
    // RLS shows the plugin rows to an actor only.
    const row = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [found] = await tx\`SELECT id::text AS id FROM plugins WHERE slug = 'newsletter'\`;
      return found;
    });
    await admin.end();
    if (!row) throw new Error("the newsletter has no row");
    for (const url of ${databases}) {
      const sql = new SQL(url);
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx\`SELECT set_config('caelo.plugin_id', \${row.id}, true)\`;
        ${body}
      });
      await sql.end();
    }
    `,
    env,
  );
}

function setEmail(transport: "resend" | "none"): void {
  runBunInline(
    `
    import { SQL } from "bun";
    const sql = new SQL(process.env.ADMIN_DATABASE_URL);
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (process.env.TRANSPORT === "resend")
        await tx\`UPDATE email_config SET transport = 'resend', from_address = 'noreply@example.com',
                 config_json = '{"apiKey":"re_test_e2e"}'::jsonb WHERE id = 1\`;
      else
        await tx\`UPDATE email_config SET transport = 'none', from_address = '', config_json = '{}'::jsonb WHERE id = 1\`;
    });
    await sql.end();
    `,
    { TRANSPORT: transport },
  );
}

/** Turns a shipped plugin on (first activation or re-enable) and waits until it runs. */
async function turnOn(page: Page, slug: string): Promise<void> {
  await page.goto("/settings/plugins");
  for (const id of [`activate-${slug}`, `reenable-${slug}`]) {
    const button = page.getByTestId(id);
    if ((await button.count()) > 0) await button.click();
  }
  await expect(page.getByTestId(`disable-${slug}`)).toBeVisible({ timeout: 30_000 });
}

/** Turns a shipped plugin off again, so later specs do not see its panels. */
async function turnOff(page: Page, slug: string): Promise<void> {
  await page.goto("/settings/plugins");
  const button = page.getByTestId(`disable-${slug}`);
  if ((await button.count()) === 0) return;
  await button.click();
  await acceptConfirm(page);
  await expect(page.getByTestId(`disable-${slug}`)).toHaveCount(0, { timeout: 30_000 });
}

async function login(page: Page): Promise<void> {
  clearLoginRateBucket();
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  // A newsletter needs a mail transport to confirm anybody (requires: ["email"]).
  setEmail("resend");
  const page = await browser.newPage();
  await login(page);
  await turnOn(page, "newsletter");
  await page.close();
  onPlugin(
    "[process.env.PUBLIC_ADMIN_DATABASE_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]",
    `
    const hash = (s) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
    const rows = url === process.env.PUBLIC_ADMIN_DATABASE_URL
      ? [[process.env.CONFIRMED, true], [process.env.PENDING, false]]
      : [[process.env.TEST, true]];
    for (const [email, confirmed] of rows)
      await tx\`INSERT INTO plugin_newsletter.subscribers (email, email_hash, confirmed_at)
               VALUES (\${email}, \${hash(email)}, \${confirmed ? new Date().toISOString() : null})\`;
    `,
    { CONFIRMED, PENDING, TEST },
  );
});

test.afterAll(async ({ browser }) => {
  // The mail transport goes back even when a step here fails: later specs
  // (password reset, automatic updates) assert an install without one.
  try {
    const page = await browser.newPage();
    await login(page);
    await turnOff(page, "newsletter");
    await page.close();
    onPlugin(
      "[process.env.ADMIN_DATABASE_URL]",
      `await tx\`DELETE FROM plugin_newsletter.subscribers
                WHERE email IN (\${process.env.CONFIRMED}, \${process.env.PENDING}, \${process.env.TEST})\`;`,
      { CONFIRMED, PENDING, TEST },
    );
  } finally {
    setEmail("none");
  }
});

test("the Subscribers panel collects sign-ups, unsubscribes and deletes", async ({ page }) => {
  await login(page);
  await page.goto("/plugins/newsletter/subscribers");
  await expect(page.getByRole("heading", { level: 1, name: "Subscribers" })).toBeVisible();
  const rows = page.getByTestId("panel-row");
  const confirmed = rows.filter({ hasText: CONFIRMED });
  const pending = rows.filter({ hasText: PENDING });
  const staged = rows.filter({ hasText: TEST });
  await expect(confirmed).toHaveCount(1, { timeout: 15_000 });
  await expect(confirmed).toContainText("confirmed");
  await expect(pending).toContainText("unconfirmed");
  await expect(staged.getByTestId("panel-row-test-data")).toHaveText("Test data");
  await expect(confirmed.getByTestId("panel-row-test-data")).toHaveCount(0);

  await confirmed.getByRole("button", { name: "Unsubscribe", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: `Unsubscribed ${CONFIRMED}` }),
  ).toBeVisible();
  await expect(confirmed).toContainText("unsubscribed");
  await expect(confirmed.getByRole("button", { name: "Unsubscribe", exact: true })).toHaveCount(0);

  await pending.getByRole("button", { name: "Delete", exact: true }).click();
  await acceptConfirm(page);
  await expect(rows.filter({ hasText: PENDING })).toHaveCount(0);
});
