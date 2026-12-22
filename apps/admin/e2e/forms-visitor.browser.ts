// SPDX-License-Identifier: MPL-2.0

/**
 * #1829 — a visitor sends a form in a real browser. The site is
 * `apps/api-gateway/e2e/forms-site.ts`: a page built by the real static
 * generator with the form module the forms-setup skill teaches, the
 * plugin's runtime linked as on a live build, and the real gateway on its
 * own database identity holding the message to the fields `save_forms`
 * registered from that module.
 *
 * Before #1829 a placed form showed nothing: the plugin's Web Component
 * never reached a built page (#455) and its fields could not be defined.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIXTURE = resolve(REPO_ROOT, "apps/api-gateway/e2e/forms-site.ts");

// One fixture process owns the shared database.
test.describe.configure({ mode: "serial" });

let proc: ChildProcess | null = null;
let origin = "";
let pagePath = "";

test.beforeAll(async () => {
  // #1812 — the fixture builds the whole site: the pages every earlier spec
  // left, not only its own. In CI that took 2–3 s for 20 pages (the build
  // itself 0.17 s); the fixture's own readiness timer allows 120 s, so the
  // hook may run past the 30 s default up to that.
  test.setTimeout(150_000);
  for (const name of [
    "ADMIN_DATABASE_URL",
    "PUBLIC_ADMIN_DATABASE_URL",
    "PUBLIC_DATABASE_URL",
    "PUBLIC_STAGING_ADMIN_DATABASE_URL",
  ]) {
    if (!process.env[name]) throw new Error(`${name} is required (see ci.yml e2e)`);
  }
  const child = spawn("bun", ["--no-env-file", FIXTURE], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "development",
      ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL,
      PUBLIC_ADMIN_DATABASE_URL: process.env.PUBLIC_ADMIN_DATABASE_URL,
      PUBLIC_DATABASE_URL: process.env.PUBLIC_DATABASE_URL,
      PUBLIC_STAGING_ADMIN_DATABASE_URL: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
      // The browser talks to the fixture directly: no proxy in front.
      CAELO_TRUSTED_PROXY_HOPS: "0",
      // #1812 — the fixture builds the whole site, the media other specs
      // uploaded included: the admin server's media root (`MEDIA_ROOT_DIR`,
      // else `data/media` under apps/admin).
      MEDIA_ROOT_DIR: resolve(REPO_ROOT, "apps/admin", process.env.MEDIA_ROOT_DIR ?? "data/media"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  proc = child;
  const ready = await new Promise<string>((done, fail) => {
    const timer = setTimeout(
      () => fail(new Error("forms site fixture not ready in 120s")),
      120_000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`forms site fixture exited (${code})`));
    });
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      if (!line.startsWith("READY ")) return;
      clearTimeout(timer);
      done(line);
    });
  });
  const [, port, path] = ready.split(" ");
  origin = `http://127.0.0.1:${port}`;
  pagePath = path ?? "/";
});

test.afterAll(async () => {
  const child = proc;
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((done) => {
    child.once("exit", () => done());
    child.kill("SIGTERM");
  });
});

async function inbox(page: Page): Promise<{ form_slug: string; page_id: string; data: unknown }[]> {
  const res = await page.request.get(`${origin}/__e2e/submissions`);
  return res.json();
}

test("a link preselects the topic; the visitor sends the form and reads the thanks", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "warning" || m.type() === "error") warnings.push(m.text());
  });
  await page.goto(`${origin}${pagePath}?type=support`);
  const form = page.locator("form[data-caelo-form]");
  // Shipped hidden; the runtime shows it once it can send it.
  await expect(form).toBeVisible();
  await expect(page.getByLabel("Topic")).toHaveValue("support");
  // The spam trap is there, but out of sight and out of the tab order (off
  // screen and transparent, not display:none, which bots skip).
  const trap = form.locator('input[name="hp_address"]');
  await expect(trap).toHaveAttribute("tabindex", "-1");
  const placed = await trap.evaluate((el) => {
    const style = getComputedStyle(el);
    return { left: el.getBoundingClientRect().right, opacity: style.opacity };
  });
  expect(placed.left).toBeLessThanOrEqual(0);
  expect(placed.opacity).toBe("0");

  await page.getByLabel("Name").fill("Ada Lovelace");
  await page.getByLabel("Email").fill("ada@example.org");
  await page.getByLabel("I agree to the privacy policy").check();
  await page.getByLabel("Message").fill("My order has not arrived yet.");
  // #1864 — a slow answer, so the visitor's wait can be seen.
  await page.route("**/api/plugin/forms/submit", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  const send = page.getByRole("button", { name: "Send" });
  await send.click();
  // While the message is on its way the visitor sees it: the sending text, the button busy.
  await expect(page.getByText("Sending your message…")).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(form).toHaveAttribute("aria-busy", "true");

  await expect(page.getByText("Thanks, we will answer soon.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Sending your message…")).toBeHidden();
  await expect(send).toBeEnabled();
  await expect(page.getByText("Sending failed, please try again.")).toBeHidden();
  await expect(page.getByLabel("Message")).toHaveValue("");
  expect(warnings).toEqual([]);

  const rows = await inbox(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.form_slug).toBe("enquiry");
  expect(rows[0]?.page_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(rows[0]?.data).toEqual({
    name: "Ada Lovelace",
    email: "ada@example.org",
    enquiry_type: "support",
    privacy: true,
    message: "My order has not arrived yet.",
  });
});

test("the browser keeps an incomplete form from being sent", async ({ page }) => {
  await page.goto(`${origin}${pagePath}`);
  await expect(page.locator("form[data-caelo-form]")).toBeVisible();
  await page.getByLabel("Name").fill("Grace");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Thanks, we will answer soon.")).toBeHidden();
  // Still the one message of the first test: nothing was sent.
  expect(await inbox(page)).toHaveLength(1);
});
