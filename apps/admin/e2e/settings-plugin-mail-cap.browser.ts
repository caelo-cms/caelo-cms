// SPDX-License-Identifier: MPL-2.0

/**
 * #1735 — Settings → Plugins, "Daily email limits". Pins:
 *   - every plugin that sends email shows the daily limit approved with it
 *     (the newsletter's, from its manifest);
 *   - the Owner holds it to fewer emails a day, and the lower limit is the
 *     one that applies, after a reload too;
 *   - a limit above the approved one is refused by the server with the next
 *     step (a new version the Owner approves), and the stored limit stays;
 *   - removing the Owner's limit brings the approved one back.
 */

import { expect, type Page, test } from "@playwright/test";
import { clearLoginRateBucket, runBunInline } from "./helpers.js";

/** No Owner's limit on the newsletter, as on a fresh install. */
const RESET = `
  import { SQL } from "bun";
  const sql = new SQL(process.env.ADMIN_DATABASE_URL);
  await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    await tx\`DELETE FROM plugin_mail_caps
             WHERE plugin_id = (SELECT id FROM plugins WHERE slug = 'newsletter')\`;
  });
  await sql.end();
`;

/** The page's own message (the layout repeats it as a toast). */
const main = (page: Page) => page.getByRole("main");

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email").fill("dev-owner@example.com");
  await page.getByLabel("Password").fill("dev owner password");
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

test.describe("Settings → Plugins: a plugin's daily email limit (#1735)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeAll(() => clearLoginRateBucket());
  test.beforeEach(() => runBunInline(RESET));
  test.afterAll(() => runBunInline(RESET));

  test("the Owner lowers a plugin's limit, cannot raise it past the approved one, and removes it", async ({
    page,
  }) => {
    await login(page);
    await page.goto("/settings/plugins");
    const row = page.getByTestId("mail-cap-newsletter");
    await expect(row).toBeVisible();
    const approvedText = (await page.getByTestId("mail-cap-granted-newsletter").innerText()).trim();
    const approved = Number.parseInt(approvedText, 10);
    expect(approvedText).toBe(`${approved} a day`);
    expect(approved).toBeGreaterThan(40);
    await expect(page.getByTestId("mail-cap-owner-newsletter")).toHaveText("None");
    await expect(page.getByTestId("mail-cap-effective-newsletter")).toContainText(
      `${approved} a day`,
    );

    await row.getByLabel("Emails a day for newsletter").fill("40");
    await row.getByRole("button", { name: "Set limit" }).click();
    await expect(
      main(page).getByText("newsletter now sends at most 40 emails a day."),
    ).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("mail-cap-owner-newsletter")).toHaveText("40 a day");
    await expect(page.getByTestId("mail-cap-effective-newsletter")).toHaveText(
      /40 a day\s*your limit/,
    );

    // The browser's own range check is bypassed so the server's answer shows.
    const input = row.getByLabel("Emails a day for newsletter");
    await input.evaluate((el) => {
      el.removeAttribute("max");
    });
    await input.fill(String(approved + 1));
    await row.getByRole("button", { name: "Set limit" }).click();
    await expect(
      main(page).getByText(
        `is above the ${approved} mails a day approved with plugin "newsletter"`,
      ),
    ).toBeVisible();
    await expect(main(page).getByText("A higher cap needs a new version")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("mail-cap-owner-newsletter")).toHaveText("40 a day");

    await row.getByRole("button", { name: "Remove your limit" }).click();
    await expect(
      main(page).getByText(
        `newsletter may again send the ${approved} emails a day approved with it.`,
      ),
    ).toBeVisible();
    await expect(page.getByTestId("mail-cap-owner-newsletter")).toHaveText("None");
    await expect(page.getByTestId("mail-cap-effective-newsletter")).toHaveText(
      new RegExp(`${approved} a day\\s*approved`),
    );
  });
});
